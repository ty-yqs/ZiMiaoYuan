/**
 * Re-ID 数据层（云函数侧）
 *
 * 所有 reid_* 集合只在服务端读写，小程序端不直连。
 * 这里同时提供管理后台 token 校验（复用现有 adminTokens 集合口径）。
 */

const { COLLECTIONS, META_ID, SETTINGS_ID, ERROR_CODES, LIMITS, READY_FIELDS } = require('./config');
const { ReIdError } = require('./response');

let cloud = null;

function getCloud() {
  if (cloud) return cloud;
  cloud = require('wx-server-sdk');
  if (!cloud.__reidInited) {
    cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
    cloud.__reidInited = true;
  }
  return cloud;
}

function getDB() {
  return getCloud().database();
}

function coll(name) {
  return getDB().collection(name);
}

const ROLES = { ADMIN: 'admin', STUDENT: 'student' };

function getOpenId() {
  try {
    const ctx = getCloud().getWXContext();
    return (ctx && ctx.OPENID) || '';
  } catch (e) {
    return '';
  }
}

/** settings/global：aiOpen 与 reidOpen 双开关 */
async function readSettings(database = getDB()) {
  try {
    const res = await database.collection('settings').doc(SETTINGS_ID).get();
    const d = (res && res.data) || {};
    return {
      aiOpen: d.aiOpen !== false,
      reidOpen: d.reidOpen === true,
    };
  } catch (e) {
    return { aiOpen: true, reidOpen: false };
  }
}

/**
 * meta 是否就绪（派生 reidReady，不写进 settings）
 *
 * **必须与 engine.readMeta 的判定完全一致**，否则会出现「前端入口已打开、
 * 但真去调用返回 REID_NOT_READY」。唯一真源在 config 里的 READY_FIELDS。
 */
function isReidReady(m) {
  if (!m) return false;
  for (const f of READY_FIELDS) {
    if (!m[f]) return false;
  }
  // engine 还要求两个 sha256 合法，缺了会拒绝加载
  return /^[0-9a-f]{64}$/i.test(String(m.modelSha256 || ''))
    && /^[0-9a-f]{64}$/i.test(String(m.detectorSha256 || ''));
}

async function isReady(database = getDB()) {
  try {
    const res = await database.collection(COLLECTIONS.META).doc(META_ID).get();
    return isReidReady(res && res.data);
  } catch (e) {
    return false;
  }
}

/** 管理后台 token 校验（与 managePosters 同一套 adminTokens） */
async function requireAdmin(event = {}) {
  const db = getDB();
  // 只接受字符串 token：否则对象会被当成查询条件（把用户输入当查询表达式用）
  if (event && typeof event.token === 'string' && event.token) {
    try {
      const res = await db.collection('adminTokens').where({ token: event.token }).limit(1).get();
      const t = (res.data || [])[0];
      if (!t) return null;
      // 过期判断必须 fail-closed：
      // 旧写法 `new Date(undefined).getTime() < now` 为 `NaN < now === false`，
      // 于是「没有 expiresAt 的 token 永不过期」——拿到一个就是永久运维权限。
      const exp = new Date(t.expiresAt).getTime();
      if (!Number.isFinite(exp) || exp <= Date.now()) return null;
      return { username: t.username, via: 'token' };
    } catch (e) {
      return null;
    }
  }
  const openid = getOpenId();
  if (!openid) return null;
  try {
    const res = await db.collection('users').where({ _openid: openid }).limit(1).get();
    const user = (res.data || [])[0];
    if (!user || user.role !== ROLES.ADMIN) return null;
    return { username: user.nickname || user._openid, via: 'openid' };
  } catch (e) {
    return null;
  }
}

/** 北京时间当天 0 点 */
function startOfToday(now = new Date()) {
  const cn = new Date(now.getTime() + 8 * 3600 * 1000);
  cn.setUTCHours(0, 0, 0, 0);
  return new Date(cn.getTime() - 8 * 3600 * 1000);
}

/** 北京时间 YYYYMMDD */
function dayKey(now = new Date()) {
  const d = new Date(now.getTime() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** 写查询日志（失败不影响返回） */
async function logQuery(rec = {}) {
  try {
    const now = new Date();
    await coll(COLLECTIONS.QUERIES).add({
      data: {
        _id: rec.queryId,
        _openid: rec.openid || '',
        topK: (rec.topK || []).map(x => ({ catId: x.catId, score: x.score })),
        decision: rec.decision || '',
        confidence: rec.confidence || '',
        latencyMs: Number(rec.latencyMs || 0),
        modelVersion: rec.modelVersion || '',
        detectorVersion: rec.detectorVersion || '',
        catCount: Number(rec.catCount || 0),
        box: rec.box || null,
        imageFileId: rec.imageFileId || '',
        expireAt: new Date(now.getTime() + LIMITS.queryTtlMs),
        createTime: now,
      },
    });
  } catch (err) {
    console.warn('[reid/db] 写查询日志失败:', err && err.message);
  }
}

/** 写用户反馈 */
async function saveFeedback(rec = {}) {
  const doc = {
    _openid: rec.openid || '',
    queryId: rec.queryId || '',
    action: rec.action || '',
    chosenCatId: rec.chosenCatId || '',
    rejectedCatIds: Array.isArray(rec.rejectedCatIds) ? rec.rejectedCatIds.slice(0, 5) : [],
    modelVersion: rec.modelVersion || '',
    scores: rec.scores || [],
    createTime: new Date(),
  };
  const res = await coll(COLLECTIONS.FEEDBACK).add({ data: doc });
  return res._id;
}

/**
 * 给 Top-K 补猫档案（名称/头像/状态），并按当前 cats 过滤已删除的猫
 * @param {Array} rows [{catId, score, photoScore, photoCount}]
 */
async function attachCats(rows = []) {
  if (!rows.length) return [];
  const db = getDB();
  const _ = db.command;
  const ids = rows.map(r => r.catId).filter(Boolean);
  let map = {};
  try {
    const res = await db.collection('cats')
      .where({ _id: _.in(ids) })
      .field({ cat_name: true, avatar: true, color: true, gender: true, age: true, status: true, adopted: true, passedAway: true, missing: true })
      .limit(ids.length)
      .get();
    for (const c of res.data || []) map[c._id] = c;
  } catch (e) {
    console.warn('[reid/db] 补猫档案失败:', e && e.message);
  }

  const out = [];
  for (const r of rows) {
    const c = map[r.catId];
    if (!c) continue; // 档案已删除 → 不进结果
    if (c.status && c.status !== 'approved') continue;
    let specialStatus = '';
    if (c.missing) specialStatus = 'missing';
    else if (c.passedAway) specialStatus = 'passedAway';
    else if (c.adopted) specialStatus = 'adopted';
    out.push({
      catId: r.catId,
      catName: c.cat_name || '未命名猫咪',
      avatar: c.avatar || '',
      color: c.color || '',
      gender: c.gender || '',
      age: c.age || '',
      score: r.score,
      photoScore: r.photoScore,
      photoCount: r.photoCount || 0,
      specialStatus,
    });
  }
  return out;
}

module.exports = {
  getCloud,
  getDB,
  coll,
  getOpenId,
  readSettings,
  isReady,
  isReidReady,
  requireAdmin,
  logQuery,
  saveFeedback,
  attachCats,
  startOfToday,
  dayKey,
};
