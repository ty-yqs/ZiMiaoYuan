#!/usr/bin/env node
/**
 * switch-detector.js — 换猫检测器（例如 YOLOX-Nano → YOLOv8n / YOLO11n）
 *
 * 为什么需要这个脚本：检测器是「版本契约」的一部分——换了检测器，裁剪框就变了，
 * 全库特征必须重提、索引必须重建。手工改 meta 很容易漏字段，
 * 所以把「上传 + 归档 + 切 meta + 清 pack + 入队重跑」做成一条命令。
 *
 *   node bin/switch-detector.js \
 *     --onnx /path/yolov8n-640.onnx \
 *     --version d-yolov8n-640-v1 \
 *     --format yolov8 \
 *     --size 640 \
 *     --conf 0.25
 *
 * 支持的 format：
 *   yolox   官方 yolox_nano.onnx（输出 [1,N,85] 原始头，需要 grid/stride 解码）
 *   yolov8  ultralytics 导出的 [1,84,N] 已解码输出（cx,cy,w,h + 80 类）
 *
 * 切换后：Worker 的下一轮全量 diff 会按新 detectorVersion 重新检测所有照片
 * → 重新提特征 → 重建索引。旧版本的检测记录/向量保留（active=false），可回滚。
 *
 * 回滚：把旧 detectorVersion 的 meta 快照写回（后台「模型版本」页可点，或用 --rollback-to）。
 */

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const { loadConfig } = require('../lib/env');
const tcb = require('../lib/tcb');
const log = require('../lib/log')('switch-detector');
const { COLLECTIONS, META_ID, DEFAULTS } = require('../lib/reid/config');

const cfg = loadConfig();

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function main() {
  tcb.init(cfg);
  const db = tcb.getDB();

  // ---------- 回滚到某个已归档的检测器版本 ----------
  const rollbackTo = String(arg('rollback-to', ''));
  if (rollbackTo) {
    const res = await db.collection(COLLECTIONS.MODELS)
      .where({ kind: 'detector', version: rollbackTo }).limit(1).get();
    const m = (res.data || [])[0];
    if (!m) { console.error(`找不到检测器版本 ${rollbackTo}`); process.exit(2); }
    const meta = (await db.collection(COLLECTIONS.META).doc(META_ID).get()).data;
    await db.collection(COLLECTIONS.META).doc(META_ID).update({
      detectorVersion: m.version,
      detectorFileId: m.fileId,
      detectorSha256: m.sha256,
      detectorFormat: m.format || DEFAULTS.detectorFormat,
      detectorInputSize: m.inputSize || DEFAULTS.detectorInputSize,
      packFileId: '',
      packSha256: '',
      catCount: 0,
      photoCount: 0,
      updatedAt: new Date(),
    });
    console.log(`已把检测器回滚到 ${m.version}（pack 已清空，Worker 会自动重跑检测+建索引）`);
    console.log(`当前模型仍是 ${meta.modelVersion}；若维度未变，只需重新提特征。`);
    process.exit(0);
  }

  const onnx = String(arg('onnx', ''));
  const version = String(arg('version', ''));
  const format = String(arg('format', 'yolov8'));
  const size = Number(arg('size', 640));
  const conf = Number(arg('conf', 0.25));
  const nmsIou = Number(arg('nms-iou', 0.45));

  if (!onnx || !version) {
    console.error('用法: node bin/switch-detector.js --onnx <path> --version <d-xxx> [--format yolox|yolov8] [--size 640] [--conf 0.25]');
    process.exit(2);
  }
  if (!fs.existsSync(onnx)) { console.error(`文件不存在: ${onnx}`); process.exit(2); }
  if (!['yolox', 'yolov8'].includes(format)) { console.error('format 只支持 yolox / yolov8'); process.exit(2); }

  const meta = (await db.collection(COLLECTIONS.META).doc(META_ID).get()).data;
  if (!meta) { console.error('meta 不存在，先跑 bin/bootstrap.js'); process.exit(2); }
  if (meta.detectorVersion === version) {
    console.error(`当前已经在用 ${version}；换版本请换一个 --version`);
    process.exit(2);
  }

  // ---------- 版本冲突守卫（必须在上传之前）----------
  // 同名版本内容不同 → 上传会覆盖云存储里的检测器文件，导致线上校验失败、
  // 且「回滚到该版本」会回滚到另一个模型。守卫必须在写云存储之前。
  const bufPre = fs.readFileSync(onnx);
  const shaPre = sha256(bufPre);
  const prevDoc = await db.collection(COLLECTIONS.MODELS)
    .where({ kind: 'detector', version }).limit(1).get();
  const prev = (prevDoc.data || [])[0];
  const allowOverwrite = process.argv.includes('--allow-overwrite');
  if (prev && prev.sha256 !== shaPre) {
    if (!allowOverwrite) {
      console.error(`版本号冲突：检测器 ${version} 已存在但内容不同（旧 ${String(prev.sha256).slice(0, 12)} / 新 ${shaPre.slice(0, 12)}）`);
      console.error('继续会覆盖旧文件、让回滚失效。请换 --version，或确认后加 --allow-overwrite。');
      process.exit(3);
    }
    console.warn('指定了 --allow-overwrite，将覆盖同名检测器版本');
  }

  // ---------- 上传 ----------
  const buf = bufPre;
  const sha = shaPre;
  const cloudPath = `reid/detectors/${version}/detector.onnx`;
  const up = await tcb.uploadBuffer(cloudPath, buf);
  console.log(`已上传 ${version} ${(buf.length / 1048576).toFixed(2)}MB sha=${sha.slice(0, 12)}`);

  const now = new Date();

  // ---------- 归档 ----------
  const exist = await db.collection(COLLECTIONS.MODELS)
    .where({ kind: 'detector', version }).limit(1).get();
  const doc = {
    kind: 'detector', version, fileId: up.fileID, sha256: sha,
    format, inputSize: size, bytes: buf.length, status: 'active', updateTime: now,
  };
  if ((exist.data || []).length) {
    await db.collection(COLLECTIONS.MODELS).doc(exist.data[0]._id).update(doc);
  } else {
    await db.collection(COLLECTIONS.MODELS).add({ ...doc, createTime: now });
  }

  // ---------- 切 meta（清空 pack，强制重建）----------
  await db.collection(COLLECTIONS.META).doc(META_ID).update({
    detectorVersion: version,
    detectorFileId: up.fileID,
    detectorSha256: sha,
    detectorFormat: format,
    detectorInputSize: size,
    detectorConf: conf,
    nmsIou,
    packFileId: '',
    packSha256: '',
    catCount: 0,
    photoCount: 0,
    updatedAt: now,
  });

  // 新检测器默认启用；旧检测器降为候选（后台显示「候选」而不是「使用中」）
  try {
    await db.collection(COLLECTIONS.MODELS)
      .where({ kind: 'detector', version: db.command.neq(version) })
      .update({ status: 'candidate', updateTime: now });
  } catch (e) { log.warn(`同步旧检测器 status 失败: ${e.message}`); }

  // 旧检测器的检测记录不强删（留作对账），但先标 inactive 避免被新流程误用
  try {
    const res = await db.collection(COLLECTIONS.PHOTOS)
      .where({ active: true, detectorVersion: db.command.neq(version) })
      .update({ active: false, updateTime: now });
    console.log(`旧检测器记录标记 inactive: ${JSON.stringify(res.stats || res)}`);
  } catch (e) { log.warn(`标记旧记录失败（不影响）: ${e.message}`); }

  console.log('');
  console.log('================ 检测器已切换 ================');
  console.log(`新检测器 : ${version}（${format}, ${size}px, conf=${conf}）`);
  console.log(`切回旧版 : node bin/switch-detector.js --rollback-to ${meta.detectorVersion}`);
  console.log('下一步   : Worker 下一轮全量 diff 会自动按新检测器重跑检测 → 重提特征 → 重建索引');
  console.log('           想立刻跑：node bin/run-one.js --drain');
  console.log('=============================================');
  process.exit(0);
}

main().catch(e => { console.error('[switch-detector] 失败:', e && e.stack ? e.stack : e); process.exit(1); });
