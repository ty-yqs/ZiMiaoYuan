/**
 * CloudBase 访问层（Worker 侧）：@cloudbase/node-sdk v4 + CAM 子用户密钥
 *
 * 为什么需要这一层：v4 的 `@cloudbase/node-sdk` 与云函数里的 `wx-server-sdk`
 * 有 **4 处不兼容**，直接混用会写脏数据或读不到（都实测踩过）：
 *
 *   行为            wx-server-sdk（云函数）        node-sdk v4（Worker）
 *   ---------------- ----------------------------- ---------------------------
 *   写操作参数       { data: {...} }               平铺 {...}
 *   doc().set 带 _id  允许                        报「不能更新_id的值」
 *   add 返回值       { _id }                       { id, requestId }
 *   doc().get()      { data: {...} }               { data: [ {...} ] }（数组！）
 *
 * 这里显式实现一层 wx 风格的兼容 API（不用 Proxy，避免破坏 SDK 内部调用），
 * 保证 Worker 与云函数可以共用同一套调用写法与同一份推理代码。
 */

const tcb = require('@cloudbase/node-sdk');

let app = null;
let rawDb = null;

function init(cfg) {
  if (app) return app;
  if (!cfg.secretId || !cfg.secretKey) {
    throw new Error('缺少 SecretId/SecretKey，请检查 ~/.config/reid-worker/env');
  }
  app = tcb.init({
    env: cfg.env,
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    // 13MB 级文件（如换更大的检测器）在弱网下 30s 会超时，默认放宽到 90s
    timeout: Number(process.env.REID_TCB_TIMEOUT_MS || 90000),
  });
  rawDb = app.database();
  return app;
}

function getApp() {
  if (app) return app;
  throw new Error('CloudBase 尚未初始化，请先调用 init(cfg)');
}

function getRawDB() {
  if (rawDb) return rawDb;
  throw new Error('CloudBase 尚未初始化，请先调用 init(cfg)');
}

/** 只有「恰好一个 data 键」的对象才解包，避免误伤正常字段名为 data 的文档 */
function unwrapArg(arg) {
  if (arg && typeof arg === 'object' && !Array.isArray(arg)) {
    const keys = Object.keys(arg);
    if (keys.length === 1 && keys[0] === 'data') return arg.data;
  }
  return arg;
}

/** 剥离 _id（doc(id) 已指定主键；v4 不允许 set/update 里带 _id） */
function stripId(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return doc;
  if (!('_id' in doc)) return doc;
  const clone = { ...doc };
  delete clone._id;
  return clone;
}

/** 包装查询链（where/limit/skip/orderBy/field/get/count/update/remove） */
function makeQuery(rawQuery) {
  return {
    get: () => rawQuery.get(),
    count: async () => {
      const r = await rawQuery.count();
      return { total: Number((r && r.total) || 0) };
    },
    update: async (arg) => {
      const r = await rawQuery.update(unwrapArg(arg));
      // v4 返回 { updated }，wx-server-sdk 返回 { stats: { updated } }；
      // 统一成 wx 形状，调用方（认领/完成/心跳）都用 stats.updated 判断是否抢到。
      const n = Number((r && (r.updated != null ? r.updated : (r.stats && r.stats.updated))) || 0);
      return { ...r, stats: { updated: n } };
    },
    remove: () => rawQuery.remove(),
    limit: (n) => makeQuery(rawQuery.limit(n)),
    skip: (n) => makeQuery(rawQuery.skip(n)),
    orderBy: (field, order) => makeQuery(rawQuery.orderBy(field, order)),
    field: (f) => makeQuery(rawQuery.field(f)),
    where: (cond) => makeQuery(rawQuery.where(cond)),
  };
}

/** 包装单个文档引用 */
function makeDoc(rawColl, id) {
  const ref = rawColl.doc(id);
  return {
    async get() {
      const r = await ref.get();
      const arr = (r && r.data) || [];
      if (!arr.length) {
        const err = new Error('DOC_NOT_FOUND');
        err.notFound = true;
        throw err;
      }
      return { data: arr[0] };
    },
    async set(arg) {
      await ref.set(stripId(unwrapArg(arg)));
      return { stats: { updated: 1 } };
    },
    async update(arg) {
      const r = await ref.update(stripId(unwrapArg(arg)));
      const n = Number((r && (r.updated != null ? r.updated : (r.stats && r.stats.updated))) || 0);
      return { ...r, stats: { updated: n } };
    },
    async remove() {
      return ref.remove();
    },
  };
}

/** 包装集合：wx-server-sdk 风格的 add/doc/where/limit/... */
function makeColl(name) {
  const rawColl = getRawDB().collection(name);
  return {
    async add(arg) {
      const data = unwrapArg(arg);
      const r = await rawColl.add(data);
      return { _id: (r && (r.id || (r.data && r.data.id))) || data._id || '' };
    },
    doc: (id) => makeDoc(rawColl, id),
    where: (cond) => makeQuery(rawColl.where(cond)),
    limit: (n) => makeQuery(rawColl.limit(n)),
    skip: (n) => makeQuery(rawColl.skip(n)),
    orderBy: (f, o) => makeQuery(rawColl.orderBy(f, o)),
    field: (f) => makeQuery(rawColl.field(f)),
    count: async () => {
      const r = await rawColl.count();
      return { total: Number((r && r.total) || 0) };
    },
    aggregate: () => rawColl.aggregate(),
  };
}

/** wx 风格的 db 门面：collection/command/createCollection/RegExp */
function getDB() {
  const raw = getRawDB();
  return {
    collection: (name) => makeColl(name),
    command: raw.command,
    createCollection: (name) => raw.createCollection(name),
    serverDate: raw.serverDate ? raw.serverDate.bind(raw) : undefined,
    RegExp: raw.RegExp ? raw.RegExp.bind(raw) : undefined,
  };
}

function coll(name) {
  return makeColl(name);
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
/**
 * 全量读取（游标分页）
 *
 * 为什么不用 skip：集合被并发插入/删除时（Worker 正在提特征、管理员在审图），
 * skip 分页会重复或漏行，而漏行会静默导致「训练/评估/索引少了数据」——
 * 这类问题不报错、只表现为指标莫名变差。改成按 _id 游标前进。
 *
 * @param {string} collection
 * @param {object} where
 * @param {{pageSize?:number, maxPages?:number, fields?:object}} opts
 * @returns {Promise<Array>}
 */
async function fetchAll(collection, where = {}, { pageSize = 100, maxPages = 500, fields } = {}) {
  const out = [];
  const db = getDB();
  const _ = db.command;
  let lastId = '';
  for (let page = 0; page < maxPages; page++) {
    const w = { ...where };
    if (lastId) w._id = _.gt(lastId);
    let q = coll(collection).where(w).orderBy('_id', 'asc').limit(pageSize);
    if (fields) q = q.field({ ...fields, _id: true });
    const res = await q.get();
    const rows = (res && res.data) || [];
    if (!rows.length) break;
    out.push(...rows);
    lastId = rows[rows.length - 1]._id;
    if (rows.length < pageSize) break;
  }
  if (out.length >= pageSize * maxPages) {
    // tcb.js 是最底层模块，不引入 log（避免循环依赖），直接 console
    console.warn(`[tcb] fetchAll(${collection}) 达到分页上限 ${maxPages} 页，结果可能被截断`);
  }
  return out;
}

module.exports = {
  init,
  getApp,
  getDB,
  getRawDB,
  coll,
  storage,
  uploadBuffer,
  downloadBuffer,
  deleteFiles,
  fetchAll,
  unwrapArg,
  stripId,
};
