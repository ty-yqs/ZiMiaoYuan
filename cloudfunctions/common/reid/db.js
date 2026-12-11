/**
 * Re-ID 数据层（云函数侧）
 *
 * 所有 reid_* 集合只在服务端读写，小程序端不直连。
 * 这里同时提供管理后台 token 校验（复用现有 adminTokens 集合口径）。
 */

const { COLLECTIONS, META_ID, SETTINGS_ID, ERROR_CODES, LIMITS } = require('./config');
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

/** meta 是否就绪（派生 reidReady，不写进 settings） */
async function isReady(database = getDB()) {
  try {
    const res = await database.collection(COLLECTIONS.META).doc(META_ID).get();
    const m = res && res.data;
    return !!(m && m.modelFileId && m.packFileId);
  } catch (e) {
    return false;
  }
}

/** 管理后台 token 校验（与 managePosters 同一套 adminTokens） */
async function requireAdmin(event = {}) {
  const db = getDB();
  if (event && event.token) {
    try {
      const res = await db.collection('adminTokens').where({ token: event.token }).limit(1).get();
      const t = (res.data || [])[0];
      if (!t) return null;
      if (new Date(t.expiresAt).getTime() < Date.now()) return null;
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

/**
 * 每日次数限流（原子 inc，首次 add）
 * @param {string} openid
 * @param {number} limit
 */
async function checkRate(openid, limit = LIMITS.dailyQueries) {
  if (!openid) throw new ReIdError('请先登录', ERROR_CODES.NO_LOGIN);
  const db = getDB();
  const _ = db.command;
  const id = `${openid}_${dayKey()}`;
  try {
    const res = await db.collection(COLLECTIONS.USAGE).doc(id).update({ data: { count: _.inc(1), updateTime: new Date() } });
    const updated = res && res.stats ? res.stats.updated : 0;
    if (!updated) {
      await db.collection(COLLECTIONS.USAGE).add({
        data: { _id: id, _openid: openid, count: 1, day: dayKey(), createTime: new Date(), updateTime: new Date() },
      });
      return { count: 1, limit, remaining: limit - 1 };
    }
    const got = await db.collection(COLLECTIONS.USAGE).doc(id).get();
    const count = Number((got.data && got.data.count) || 1);
    if (count > limit) {
      throw new ReIdError(`今天已经识别 ${limit} 次啦，明天再来`, ERROR_CODES.RATE_LIMITED);
    }
    return { count, limit, remaining: Math.max(0, limit - count) };
  } catch (err) {
    if (err instanceof ReIdError) throw err;
    // 限流集合异常不阻塞主流程
    console.warn('[reid/db] 限流统计失败:', err && err.message);
    return { count: 0, limit, remaining: limit };
  }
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
  requireAdmin,
  checkRate,
  logQuery,
  saveFeedback,
  attachCats,
  startOfToday,
  dayKey,
};
