/**
 * Worker 侧引擎封装：把 tcb 存储适配器接到 common/reid/engine.js
 *
 * 与云函数 reidIdentify 用的是同一份 engine.js、同一套预处理，
 * 只是 storage 适配器不同（wx-server-sdk vs @cloudbase/node-sdk）。
 */

const fs = require('fs');
const path = require('path');
const engineLib = require('./reid/engine');
const { COLLECTIONS, META_ID } = require('./reid/config');
const tcb = require('./tcb');

let cachedSignature = '';

/** 读 meta（Worker 每次都直接读库，避免 30s 缓存导致自己刚写完又读到旧值） */
async function readMeta() {
  try {
    const res = await tcb.coll(COLLECTIONS.META).doc(META_ID).get();
    const meta = res && res.data;
    if (!meta || !meta.modelFileId || !meta.detectorFileId) return null;
    return meta;
  } catch (e) {
    return null;
  }
}

/**
 * 取引擎（按 sha 缓存，meta 变了会重建）
 * @param {object} cfg
 */
async function getEngine(cfg) {
  const meta = await readMeta();
  if (!meta) return { meta: null, engine: null };

  engineLib.resetMetaCache();
  const signature = [meta.modelSha256, meta.detectorSha256, meta.packSha256 || ''].join('|');
  if (signature !== cachedSignature) {
    cachedSignature = signature;
  }

  const engine = await engineLib.getEngine({
    db: tcb.getDB(),
    storage: tcb.storage(),
    cacheDir: path.join(cfg.cacheDir),
  });
  return { meta, engine };
}

/** 清本地缓存（换模型后强制重新拉） */
function clearLocalCache(cfg) {
  const dir = path.join(cfg.cacheDir, 'artifacts');
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.onnx') || f.endsWith('.json.gz')) fs.unlinkSync(path.join(dir, f));
    }
  } catch (e) { /* 目录不存在 */ }
}

module.exports = { readMeta, getEngine, clearLocalCache };
