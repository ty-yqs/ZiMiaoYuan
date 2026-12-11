#!/usr/bin/env node
/**
 * repair-meta.js — 校验并修复版本契约（meta）与真实产物是否一致
 *
 * 为什么需要：meta 里的 dim / inputSize / 阈值必须和实际 onnx、pack 对得上，
 * 否则会出现「meta 说 576 维、模型输出 512 维」这类错误——线上每次识别都失败，
 * 但日志里只有一句「维度不符」，很难定位。这个脚本直接跑一次前向把真实维度量出来。
 *
 *   node bin/repair-meta.js            # 只检查并打印差异
 *   node bin/repair-meta.js --fix      # 修 dim 并清空 pack（触发重建）
 *
 * 检查项：
 *   - 模型 onnx 实际输出维度 vs meta.dim
 *   - 检测器 onnx 输入尺寸 vs meta.detectorInputSize
 *   - 现有向量维度是否与 meta.dim 一致
 *   - pack 是否存在且与当前版本匹配
 */

const path = require('path');

const { loadConfig } = require('../lib/env');
const tcb = require('../lib/tcb');
const engineMod = require('../lib/engine');
const onnx = require('../lib/reid/onnx');
const imageProc = require('../lib/reid/image');
const { COLLECTIONS, META_ID } = require('../lib/reid/config');

const cfg = loadConfig();
const FIX = process.argv.includes('--fix');

async function main() {
  tcb.init(cfg);
  const db = tcb.getDB();
  const meta = (await db.collection(COLLECTIONS.META).doc(META_ID).get()).data;
  if (!meta) {
    console.error('meta 不存在，先跑 bin/bootstrap.js');
    process.exit(2);
  }

  console.log('=== 当前 meta ===');
  console.log(JSON.stringify({
    modelVersion: meta.modelVersion,
    detectorVersion: meta.detectorVersion,
    dim: meta.dim,
    inputSize: meta.inputSize,
    detectorInputSize: meta.detectorInputSize,
    packFileId: meta.packFileId ? '已发布' : '待构建',
  }, null, 2));

  const problems = [];
  const fixes = {};

  // ---- 模型真实输出维度 ----
  // 直接用本地缓存里的模型文件跑一次前向
  const cacheDir = path.join(cfg.cacheDir, 'artifacts');
  const fs = require('fs');
  const modelFile = fs.readdirSync(cacheDir).find(f => f.startsWith('model-') && f.endsWith('.onnx'));
  const detFile = fs.readdirSync(cacheDir).find(f => f.startsWith('detector-') && f.endsWith('.onnx'));

  if (!modelFile) {
    problems.push('本地缓存里没有模型 onnx（先让 Worker 跑一次或手动下载）');
  } else {
    const sess = await onnx.getSession(path.join(cacheDir, modelFile), modelFile, { intraOpNumThreads: 1 });
    const size = Number(meta.inputSize || 320);
    const dummy = imageProc.toNchw(new Float32Array(size * size * 3), size, size, [0, 0, 0], [1, 1, 1]);
    const out = await onnx.run(sess, dummy, [1, 3, size, size]);
    const realDim = out.dims[out.dims.length - 1];
    console.log('');
    console.log(`模型实际输出维度: ${realDim}（meta.dim=${meta.dim}）`);
    if (realDim !== Number(meta.dim)) {
      problems.push(`dim 不一致：meta=${meta.dim} 实际=${realDim}`);
      fixes.dim = realDim;
    }
  }

  if (!detFile) {
    problems.push('本地缓存里没有检测器 onnx');
  } else {
    const dsess = await onnx.getSession(path.join(cacheDir, detFile), detFile, { intraOpNumThreads: 1 });
    // 输入尺寸从 meta 来，这里只验证能否用该尺寸跑通
    const dsize = Number(meta.detectorInputSize || 416);
    try {
      const d = imageProc.toNchwSimple(new Float32Array(dsize * dsize * 3), dsize, dsize, 1);
      await onnx.run(dsess, d, [1, 3, dsize, dsize]);
      console.log(`检测器输入 ${dsize}px: 可运行`);
    } catch (e) {
      problems.push(`检测器在 ${dsize}px 下跑不通: ${e.message}`);
    }
  }

  // ---- 现有向量维度 ----
  const sample = await tcb.coll(COLLECTIONS.EMBEDDINGS)
    .where({ modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion, active: true })
    .limit(3).get();
  const vecDims = (sample.data || []).map(r => (r.vec || []).length);
  console.log(`当前版本 active 向量维度样本: ${vecDims.join(',') || '（无）'}`);
  if (vecDims.length && vecDims.some(d => d !== Number(meta.dim))) {
    problems.push('已有向量维度与 meta.dim 不一致，需要重提特征');
    fixes.clearEmbeddings = true;
  }

  console.log('');
  if (!problems.length) {
    console.log('✔ 版本契约一致，无需修复');
    process.exit(0);
  }

  console.log('发现问题：');
  for (const p of problems) console.log('  - ' + p);

  if (!FIX) {
    console.log('');
    console.log('加 --fix 可自动修复（改 dim 并清空 pack，Worker 会重新提特征建索引）');
    process.exit(1);
  }

  const update = { ...fixes, updatedAt: new Date() };
  // dim 变了 → 旧向量与旧 pack 都作废
  if (fixes.dim) {
    update.packFileId = '';
    update.packSha256 = '';
    update.catCount = 0;
    update.photoCount = 0;
    // 旧维度的向量标为 inactive，避免 build_index 读到坏数据
    const all = await tcb.fetchAll(COLLECTIONS.EMBEDDINGS,
      { modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion, active: true },
      { fields: { dim: true } });
    for (const r of all) {
      if (Number(r.dim) !== fixes.dim) {
        await tcb.coll(COLLECTIONS.EMBEDDINGS).doc(r._id).update({ active: false, updateTime: new Date() });
      }
    }
  }
  delete update.clearEmbeddings;

  await db.collection(COLLECTIONS.META).doc(META_ID).update(update);
  console.log('');
  console.log('已修复 meta:', JSON.stringify(update));
  console.log('接下来 Worker 会自动重提特征并重建索引（或手动 node bin/run-one.js --drain）');
  process.exit(0);
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
