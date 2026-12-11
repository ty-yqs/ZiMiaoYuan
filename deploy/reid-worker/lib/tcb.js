/**
 * CloudBase 访问层（Worker 侧）：@cloudbase/node-sdk + CAM 子用户密钥
 *
 * 注意一个坑：**node-sdk v4 的写接口是平铺对象**，
 *   coll.add({ v: 1 })        / doc(id).set({ v: 1 })      / query.update({ u: 1 })
 * 而云函数用的 wx-server-sdk 是 `{ data: ... }` 包装：
 *   coll.add({ data: { v: 1 } })
 * 两套写法混用会把整个 {data:...} 当文档字段存进去（实测踩到）。
 *
 * 为了 Worker 侧调用风格与云端一致（便于共享代码/心智），这里加一层 Proxy 适配：
 * 写方法自动把 `{ data: X }` 解包成 X；读方法原样透传。
 */

const tcb = require('@cloudbase/node-sdk');

let app = null;
let db = null;

function init(cfg) {
  if (app) return app;
  if (!cfg.secretId || !cfg.secretKey) {
    throw new Error('缺少 SecretId/SecretKey，请检查 ~/.config/reid-worker/env');
  }
  app = tcb.init({
    env: cfg.env,
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    timeout: 30000,
  });
  db = app.database();
  return app;
}

function getApp() {
  if (app) return app;
  throw new Error('CloudBase 尚未初始化，请先调用 init(cfg)');
}

function getDB() {
  if (db) return db;
  throw new Error('CloudBase 尚未初始化，请先调用 init(cfg)');
}

function unwrapArgs(args) {
  return args.map((arg) => {
    if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
      const keys = Object.keys(arg);
      if (keys.length === 1 && keys[0] === 'data') return arg.data;
    }
    return arg;
  });
}

const WRITE_METHODS = new Set(['add', 'set', 'update']);
const CHAIN_METHODS = new Set(['doc', 'where', 'limit', 'skip', 'orderBy', 'field']);

/** 把 SDK 对象包成「wx-server-sdk 风格」的写接口 */
function wrap(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return obj;
  return new Proxy(obj, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;

      if (WRITE_METHODS.has(prop)) {
        return (...args) => value.apply(target, unwrapArgs(args));
      }
      if (CHAIN_METHODS.has(prop)) {
        return (...args) => wrap(value.apply(target, args), depth + 1);
      }
      return value.bind(target);
    },
  });
}

function coll(name) {
  return wrap(getDB().collection(name));
}

/** 存储适配器：给 common/reid/engine.js 用 */
function storage() {
  return {
    async downloadFile(fileID) {
      const res = await getApp().downloadFile({ fileID });
      if (!res || !res.fileContent) throw new Error(`下载失败: ${fileID}`);
      return res.fileContent;
    },
  };
}

async function uploadBuffer(cloudPath, buffer) {
  const res = await getApp().uploadFile({ cloudPath, fileContent: buffer });
  return { fileID: res.fileID };
}

async function downloadBuffer(fileID) {
  const res = await getApp().downloadFile({ fileID });
  return res.fileContent;
}

async function deleteFiles(fileIDs = []) {
  const list = (fileIDs || []).filter(Boolean);
  if (!list.length) return { deleted: 0, failed: 0 };
  let deleted = 0;
  let failed = 0;
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    try {
      const res = await getApp().deleteFile({ fileList: batch });
      for (const f of res.fileList || []) {
        if (f.code === 'SUCCESS' || f.status === 0) deleted++;
        else failed++;
      }
    } catch (e) {
      failed += batch.length;
    }
  }
  return { deleted, failed };
}

/** 分页拉全量（云数据库单次上限 100） */
async function fetchAll(collection, where = {}, { pageSize = 100, maxPages = 200, fields } = {}) {
  const out = [];
  for (let page = 0; page < maxPages; page++) {
    let q = coll(collection).where(where).skip(page * pageSize).limit(pageSize);
    if (fields) q = q.field(fields);
    const res = await q.get();
    const rows = res.data || [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

module.exports = {
  init,
  getApp,
  getDB,
  coll,
  storage,
  uploadBuffer,
  downloadBuffer,
  deleteFiles,
  fetchAll,
  unwrapArgs,
};
