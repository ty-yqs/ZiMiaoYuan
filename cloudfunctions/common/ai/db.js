/**
 * 猫探长 - 数据层与用量记账
 *
 * 所有 AI 集合统一走云函数（前端不直连），沿用项目既有模式。
 */

const cloud = require('wx-server-sdk');
const { AI_COLLECTIONS, BUDGET } = require('./config');
const { AiError } = require('./http');
const { startOfToday } = require('./time');

function getDB() {
  return cloud.database();
}

function coll(name) {
  return getDB().collection(name);
}

function success(data = null, message = 'ok') {
  return { code: 0, message, data };
}

function fail(message = 'error', code = -1) {
  return { code, message, data: null };
}

/**
 * 记录一次调用用量（成本与缓存指标的唯一来源）
 * @param {object} rec
 */
async function logUsage(rec = {}) {
  const {
    openid = '',
    scene = 'chat',
    model = '',
    usage = {},
    costCny = 0,
    latencyMs = 0,
    success = true,
    degraded = false,
    extra = {},
  } = rec;

  try {
    await coll(AI_COLLECTIONS.USAGE).add({
      data: {
        _openid: openid,
        scene,
        model,
        inputTokens: Number(usage.inputTokens || 0),
        outputTokens: Number(usage.outputTokens || 0),
        cacheHitTokens: Number(usage.cacheHitTokens || 0),
        cacheMissTokens: Number(usage.cacheMissTokens || 0),
        totalTokens: Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0),
        costCny: Number(costCny || 0),
        latencyMs: Number(latencyMs || 0),
        success: !!success,
        degraded: !!degraded,
        extra: extra || {},
        createTime: new Date(),
      },
    });
  } catch (err) {
    // 记账失败不能影响主流程
    console.error('[ai/db] logUsage 失败:', err && err.message);
  }
}

/**
 * 查询某用户今日用量
 * @param {string} openid
 */
async function getTodayUsage(openid) {
  const _ = getDB().command;
  const where = { _openid: openid, createTime: _.gte(startOfToday()) };

  try {
    const $ = _.aggregate;
    const res = await coll(AI_COLLECTIONS.USAGE)
      .aggregate()
      .match(where)
      .group({
        _id: null,
        tokens: $.sum('$totalTokens'),
        inputTokens: $.sum('$inputTokens'),
        outputTokens: $.sum('$outputTokens'),
        cacheHitTokens: $.sum('$cacheHitTokens'),
        cacheMissTokens: $.sum('$cacheMissTokens'),
        cost: $.sum('$costCny'),
        calls: $.sum(1),
      })
      .end();

    const row = (res.list && res.list[0]) || {};
    const input = Number(row.inputTokens || 0);
    const hit = Number(row.cacheHitTokens || 0);
    return {
      tokens: Number(row.tokens || 0),
      inputTokens: input,
      outputTokens: Number(row.outputTokens || 0),
      cacheHitTokens: hit,
      cacheMissTokens: Number(row.cacheMissTokens || 0),
      // 缓存命中率：命中 token / 总输入 token
      cacheHitRate: input > 0 ? Number((hit / input).toFixed(4)) : 0,
      costCny: Number(Number(row.cost || 0).toFixed(6)),
      calls: Number(row.calls || 0),
    };
  } catch (err) {
    // 聚合不可用时退化为计数，保证不阻塞主流程
    const cnt = await coll(AI_COLLECTIONS.USAGE).where(where).count();
    return {
      tokens: 0, inputTokens: 0, outputTokens: 0,
      cacheHitTokens: 0, cacheMissTokens: 0, cacheHitRate: 0,
      costCny: 0, calls: Number(cnt.total || 0), degraded: true,
    };
  }
}

/**
 * 预算校验：超限抛错，由上层转成友好提示
 * @param {string} openid
 */
/** 全局花费的缓存，避免每次请求都聚合全表（同一实例内 60 秒复用一次结果） */
let globalCostCache = { at: 0, cost: 0 };
const GLOBAL_CACHE_MS = 60 * 1000;

/**
 * 今日全校花费（人民币）
 * 聚合失败时返回 0：宁可漏掉熔断，也不能因为统计不可用把功能全停了
 */
async function getTodayGlobalCost() {
  const now = Date.now();
  if (now - globalCostCache.at < GLOBAL_CACHE_MS) return globalCostCache.cost;

  try {
    const _ = getDB().command;
    const $ = _.aggregate;
    const res = await coll(AI_COLLECTIONS.USAGE)
      .aggregate()
      .match({ createTime: _.gte(startOfToday()) })
      .group({ _id: null, cost: $.sum('$costCny') })
      .end();

    const row = (res.list && res.list[0]) || {};
    const cost = Number(Number(row.cost || 0).toFixed(6));
    globalCostCache = { at: now, cost };
    return cost;
  } catch (err) {
    console.error('[ai/db] 全局花费统计失败:', err && err.message);
    return 0;
  }
}

/** 测试用：清掉全局花费缓存 */
function _resetGlobalCostCache() {
  globalCostCache = { at: 0, cost: 0 };
}

/**
 * 预算闸门
 * 两道：单用户当日 token、全校当日花费（防止被刷爆或密钥泄漏后被刷）
 * @param {string} openid
 */
async function assertBudget(openid) {
  if (!openid) throw new AiError('请先登录', 'NO_LOGIN');
  const usage = await getTodayUsage(openid);
  if (usage.tokens >= BUDGET.perUserDailyTokens) {
    throw new AiError('今日 AI 额度已用完，明天再来找猫吧', 'BUDGET_EXCEEDED');
  }
  const globalCost = await getTodayGlobalCost();
  if (globalCost >= BUDGET.globalDailyCostCny) {
    throw new AiError('今日 AI 服务预算已用完，明天再来吧', 'GLOBAL_BUDGET_EXCEEDED');
  }
  return usage;
}

/** 创建或取回会话 */
async function ensureSession({ openid, sessionId, type = 'chat', catId = '' }) {
  if (sessionId) {
    const res = await coll(AI_COLLECTIONS.SESSIONS).where({ sessionId, _openid: openid }).limit(1).get();
    if (res.data.length) return res.data[0];
  }
  const now = new Date();
  const doc = {
    _openid: openid,
    sessionId: sessionId || `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    type,
    catId,
    summary: '',
    turnCount: 0,
    createTime: now,
    updateTime: now,
  };
  await coll(AI_COLLECTIONS.SESSIONS).add({ data: doc });
  return doc;
}

/** 追加一条消息 */
async function appendMessage({ openid, sessionId, role, content, reasoning = '', toolCalls = [], usage = {}, extra = {} }) {
  await coll(AI_COLLECTIONS.MESSAGES).add({
    data: {
      _openid: openid,
      sessionId,
      role,
      content: content || '',
      reasoning: reasoning || '',
      toolCalls: toolCalls || [],
      usage: usage || {},
      extra: extra || {},
      createTime: new Date(),
    },
  });
}

/** 取最近 N 条消息（升序返回） */
async function recentMessages({ openid, sessionId, limit = 10 }) {
  const res = await coll(AI_COLLECTIONS.MESSAGES)
    .where({ _openid: openid, sessionId })
    .orderBy('createTime', 'desc')
    .limit(limit)
    .get();
  return (res.data || []).reverse();
}

/** 更新会话摘要与轮次 */
async function updateSession({ openid, sessionId, summary, turnDelta = 1 }) {
  const data = { updateTime: new Date() };
  if (typeof summary === 'string') data.summary = summary;
  try {
    const _ = getDB().command;
    await coll(AI_COLLECTIONS.SESSIONS)
      .where({ _openid: openid, sessionId })
      .update({ data: { ...data, turnCount: _.inc(turnDelta) } });
  } catch (err) {
    console.error('[ai/db] updateSession 失败:', err && err.message);
  }
}

module.exports = {
  startOfToday,
  getDB,
  coll,
  success,
  fail,
  logUsage,
  getTodayUsage,
  assertBudget,
  getTodayGlobalCost,
  _resetGlobalCostCache,
  ensureSession,
  appendMessage,
  recentMessages,
  updateSession,
};
