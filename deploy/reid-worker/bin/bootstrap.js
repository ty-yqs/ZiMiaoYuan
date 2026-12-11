#!/usr/bin/env node
/**
 * bootstrap.js — 首次部署：建集合 → 上传检测器/Re-ID 模型 → 初始化 reid_index_meta
 *
 * 用法：
 *   node bin/bootstrap.js \
 *     --detector /path/yolox_nano.onnx \
 *     --detector-version d-yoloxnano-v1 \
 *     --detector-format yolox \
 *     --detector-size 416 \
 *     --model /path/model.onnx \
 *     --model-version v0-imagenet \
 *     --dim 576 \
 *     --input-size 320
 *
 * 说明：
 * - 只写 meta 的模型字段，packFileId 留空；Worker 跑完 detect+embed 后由 build_index 补上，
 *   那时 getSettings 的 reidReady 才会变成 true。
 * - 幂等：重复执行会覆盖同版本文件与 meta 的模型字段，不会重复建集合。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { loadConfig } = require('../lib/env');
const tcb = require('../lib/tcb');
const { COLLECTIONS, META_ID } = require('../lib/reid/config');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const ALL_COLLECTIONS = Object.values(COLLECTIONS);

async function ensureCollections() {
  const db = tcb.getDB();
  const created = [];
  const existed = [];
  for (const name of ALL_COLLECTIONS) {
    try {
      const res = await db.collection(name).limit(1).get();
      existed.push(name);
      // eslint-disable-next-line no-unused-expressions
      res;
    } catch (e) {
      try {
        await db.createCollection(name);
        created.push(name);
      } catch (err) {
        console.warn(`[bootstrap] 建集合失败 ${name}: ${err.message}`);
      }
    }
  }
  return { created, existed };
}

async function main() {
  const cfg = loadConfig();
  if (!cfg.secretId || !cfg.secretKey) {
    console.error('缺少 SecretId/SecretKey，请检查 ~/.config/reid-worker/env');
    process.exit(2);
  }
  tcb.init(cfg);

  const detectorPath = String(arg('detector', ''));
  const modelPath = String(arg('model', ''));
  const detectorVersion = String(arg('detector-version', 'd-yoloxnano-v1'));
  const detectorFormat = String(arg('detector-format', 'yolox'));
  const detectorSize = Number(arg('detector-size', 416));
  const detectorConf = Number(arg('detector-conf', 0.35));
  const nmsIou = Number(arg('nms-iou', 0.45));
  const cropMargin = Number(arg('crop-margin', 0.10));
  const modelVersion = String(arg('model-version', 'v0-imagenet'));
  const dim = Number(arg('dim', 0));
  const inputSize = Number(arg('input-size', 320));
  const tauAbs = Number(arg('tau-abs', 0.62));
  const tauMargin = Number(arg('tau-margin', 0.05));
  const tauHigh = Number(arg('tau-high', 0.72));
  const skipCollections = process.argv.includes('--skip-collections');

  if (!detectorPath || !modelPath) {
    console.error('必须提供 --detector 与 --model 两个 onnx 路径');
    process.exit(2);
  }
  for (const p of [detectorPath, modelPath]) {
    if (!fs.existsSync(p)) {
      console.error(`文件不存在: ${p}`);
      process.exit(2);
    }
  }

  if (!skipCollections) {
    const { created, existed } = await ensureCollections();
    console.log(`[bootstrap] 集合：已存在 ${existed.length} 个${created.length ? `，新建 ${created.join(',')}` : ''}`);
  }

  // ===== 版本冲突守卫（必须在任何上传之前！）=====
  //
  // 版本号是人工传入的。若同名版本已存在且内容不同，继续上传会**覆盖**云存储里的模型文件，
  // 而 meta.modelFileId 指向的正是这个路径 → 线上按 sha 校验失败 → 识猫不可用；
  // 「回滚到那个版本」也会回滚到另一个模型。
  // 早期守卫写在 upload 之后，等它报错时文件已经被覆盖了，等于没防住。
  const detShaPre = sha256(fs.readFileSync(detectorPath));
  const modShaPre = sha256(fs.readFileSync(modelPath));
  const allowOverwrite = process.argv.includes('--allow-overwrite');
  for (const [kind, ver, sha] of [['detector', detectorVersion, detShaPre], ['reid', modelVersion, modShaPre]]) {
    const ex = await tcb.coll(COLLECTIONS.MODELS).where({ kind, version: ver }).limit(1).get();
    const prev = (ex.data || [])[0];
    if (!prev) continue;
    if (prev.sha256 === sha) {
      console.log(`[bootstrap] ${kind} ${ver} 已存在且内容一致（幂等，继续）`);
      continue;
    }
    if (!allowOverwrite) {
      console.error(`[bootstrap] 版本号冲突：${kind} ${ver} 已存在但内容不同（旧 ${String(prev.sha256).slice(0, 12)} / 新 ${sha.slice(0, 12)}）`);
      console.error('            继续将覆盖线上正在使用的模型文件。请换一个 --version，或确认后加 --allow-overwrite。');
      process.exit(3);
    }
    console.warn(`[bootstrap] ${kind} ${ver} 内容不同且指定了 --allow-overwrite，将覆盖`);
  }

  // ===== 检测器 =====
  const detBuf = fs.readFileSync(detectorPath);
  const detSha = sha256(detBuf);
  const detCloudPath = `reid/detectors/${detectorVersion}/detector.onnx`;
  const detUp = await tcb.uploadBuffer(detCloudPath, detBuf);
  console.log(`[bootstrap] 检测器已上传 ${detectorVersion} ${(detBuf.length / 1048576).toFixed(2)}MB sha=${detSha.slice(0, 12)}`);

  // ===== Re-ID 模型 =====
  const modelBuf = fs.readFileSync(modelPath);
  const modelSha = sha256(modelBuf);
  const modelCloudPath = `reid/models/${modelVersion}/model.onnx`;
  const modelUp = await tcb.uploadBuffer(modelCloudPath, modelBuf);
  console.log(`[bootstrap] 模型已上传 ${modelVersion} ${(modelBuf.length / 1048576).toFixed(2)}MB sha=${modelSha.slice(0, 12)}`);

  const now = new Date();

  // ===== reid_models 归档 =====
  const models = [
    {
      kind: 'detector',
      version: detectorVersion,
      fileId: detUp.fileID,
      sha256: detSha,
      format: detectorFormat,
      inputSize: detectorSize,
      bytes: detBuf.length,
      status: 'active',
    },
    {
      kind: 'reid',
      version: modelVersion,
      fileId: modelUp.fileID,
      sha256: modelSha,
      dim: dim || 576,
      inputSize,
      bytes: modelBuf.length,
      status: 'active',
    },
  ];
  for (const m of models) {
    const exist = await tcb.coll(COLLECTIONS.MODELS).where({ kind: m.kind, version: m.version }).limit(1).get();
    const doc = { ...m, updateTime: now };
    if ((exist.data || []).length) {
      await tcb.coll(COLLECTIONS.MODELS).doc(exist.data[0]._id).update({ data: doc });
    } else {
      await tcb.coll(COLLECTIONS.MODELS).add({ data: { ...doc, createTime: now } });
    }
  }

  // ===== meta（pack 留空，等 Worker 构建） =====
  const meta = {
    _id: META_ID,
    detectorVersion,
    detectorFileId: detUp.fileID,
    detectorSha256: detSha,
    detectorFormat,
    detectorInputSize: detectorSize,
    detectorConf,
    nmsIou,
    cropMargin,
    modelVersion,
    modelFileId: modelUp.fileID,
    modelSha256: modelSha,
    dim: dim || 576,
    inputSize,
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    colorOrder: 'RGB',
    blendMaxCentroid: 0.8,
    tauAbs,
    tauMargin,
    tauHigh,
    packFileId: '',
    packSha256: '',
    catCount: 0,
    photoCount: 0,
    metrics: {},
    updatedAt: now,
    bootstrappedBy: 'bootstrap.js',
  };
  await tcb.coll(COLLECTIONS.META).doc(META_ID).set({ data: meta });

  // 首次部署：本次上传的模型/检测器默认启用，其它同类版本降为候选
  for (const kind of ['reid', 'detector']) {
    const ver = kind === 'reid' ? modelVersion : detectorVersion;
    try {
      await tcb.coll(COLLECTIONS.MODELS)
        .where({ kind, version: tcb.getDB().command.neq(ver) })
        .update({ status: 'candidate', updateTime: new Date() });
    } catch (e) { /* ignore */ }
  }

  // 清理之前版本的 active 标记，避免后台显示混乱
  try {
    await tcb.coll(COLLECTIONS.MODELS)
      .where({ kind: 'reid', status: 'active', version: tcb.getDB().command.neq(modelVersion) })
      .update({ data: { status: 'retired', updateTime: now } });
  } catch (e) { /* ignore */ }

  console.log('');
  console.log('================ bootstrap 完成 ================');
  console.log(`环境        : ${cfg.env}`);
  console.log(`检测器      : ${detectorVersion} (${detectorFormat}, ${detectorSize}px)`);
  console.log(`Re-ID 模型  : ${modelVersion} (dim=${meta.dim}, ${inputSize}px)`);
  console.log(`meta        : 已写入，pack 待 Worker 构建`);
  console.log('');
  console.log('下一步：启动 Worker，它会自动检测→提特征→建索引。');
  console.log('索引发布后再把后台「识猫开关」打开（reidOpen=true）。');
  console.log('===============================================');
  // @cloudbase/node-sdk 会保持连接不退出，CLI 脚本必须显式结束
  process.exit(0);
}

main().catch(err => {
  console.error('[bootstrap] 失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
