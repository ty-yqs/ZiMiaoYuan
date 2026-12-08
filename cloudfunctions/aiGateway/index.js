/**
 * aiGateway 云函数 — 对小程序暴露的 AI 对话入口
 *
 * 职责：鉴权 → 预算校验 → 组装上下文 → 调模型 → 记账 → 返回
 * 不做工具循环（那是 aiAgent 的事），保证单次调用可控、可缓存。
 *
 * 入参：{ action: 'ping' | 'health' | 'usage' | 'stats' | 'chat', text?, sessionId?, historyLimit? }
 * 出参：{ code, message, data }
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { MODELS, BUDGET, AI_COLLECTIONS, estimateChatCost } = require('./lib/config');
const { isAiOpen } = require('./lib/settings');
const { chat } = require('./lib/deepseek');
const { AiError } = require('./lib/http');
const { SYSTEM_CHAT } = require('./lib/prompts');
const { isCatNoise, buildEasterEggSystem } = require('./lib/easterEgg');
const {
  success, fail, assertBudget, logUsage, getTodayUsage,
  ensureSession, appendMessage, recentMessages, updateSession,
} = require('./lib/db');
const { formatDay } = require('./lib/time');

/** 体检时临时携带的 openid（避免把 openid 透传给每个子检查） */
let OPENID_FOR_HEALTH = '';

/** 单条历史消息的最大字符数，防止个别长消息挤占上下文 */
const MAX_HISTORY_CHARS = 1200;

/** 把可预期错误转成人话 */
function toFail(err) {
  if (err instanceof AiError) {
    const map = {
      NO_KEY: 'AI 服务未配置，请联系管理员',
      NO_LOGIN: '请先登录',
      BUDGET_EXCEEDED: err.message,
      GLOBAL_BUDGET_EXCEEDED: err.message,
      TIMEOUT: 'AI 思考超时了，请再试一次',
      UPSTREAM_BUSY: 'AI 有点忙，稍等一下再试',
    };
    return fail(map[err.code] || err.message || 'AI 调用失败');
  }
  console.error('[aiGateway] 未预期错误:', err && err.stack);
  return fail('AI 调用失败，请稍后重试');
}

/** 历史消息 → 模型 messages（不含 reasoning，本函数不带 tools） */
function mapHistory(rows = []) {
  return rows
    .filter(r => r.role === 'user' || r.role === 'assistant')
    .map(r => ({
      role: r.role,
      content: String(r.content || '').slice(0, MAX_HISTORY_CHARS),
    }))
    .filter(r => r.content);
}

async function handleChat(openid, event) {
  const text = String(event.text || '').trim();
  if (!text) throw new AiError('说点什么吧', 'BAD_INPUT');
  if (text.length > 2000) throw new AiError('内容太长了，请分段发送', 'BAD_INPUT');

  const startedAt = Date.now();

  // 1. 预算闸门（超出直接拒绝，不烧钱）
  await assertBudget(openid);

  // 2. 会话与历史
  const session = await ensureSession({
    openid,
    sessionId: event.sessionId,
    type: 'chat',
  });

  const rows = await recentMessages({
    openid,
    sessionId: session.sessionId,
    limit: Number(event.historyLimit || 8),
  });

  // 3. 组装消息：系统提示词（稳定前缀）→ 会话摘要 → 历史 → 本轮输入
  // 「老吴」彩蛋：用户只发猫叫时不带历史，也不查任何数据，直接回敬一句猫叫
  const easterEgg = isCatNoise(text);
  const messages = easterEgg
    ? [
        { role: 'system', content: buildEasterEggSystem({ mode: 'agent' }) },
        { role: 'user', content: text },
      ]
    : [{ role: 'system', content: SYSTEM_CHAT }];
  if (!easterEgg) {
    if (session.summary) {
      messages.push({ role: 'system', content: `此前对话摘要：${session.summary}` });
    }
    messages.push(...mapHistory(rows));
    messages.push({ role: 'user', content: text });
  }

  // 4. 调用模型（低 effort：日常问答不需要深思）
  const result = await chat({
    messages,
    effort: event.effort || 'low',
    jsonMode: false,
    maxTokens: easterEgg ? 200 : Number(event.maxTokens || 1200),
    // 云函数 30 秒上限，给收尾留 4 秒；超过就让 HTTP 层抛可读的超时
    deadlineMs: 26000,
  });

  const latencyMs = Date.now() - startedAt;
  const usage = result.usage;
  const costCny = estimateChatCost(usage, MODELS.chat);

  // 5. 落库与记账（失败不影响返回）
  const reply = (result.message && result.message.content) || (easterEgg ? '老吴老吴！' : '');
  await appendMessage({
    openid,
    sessionId: session.sessionId,
    role: 'user',
    content: text,
  });
  await appendMessage({
    openid,
    sessionId: session.sessionId,
    role: 'assistant',
    content: reply,
    reasoning: (result.message && result.message.reasoning_content) || '',
    usage,
    extra: easterEgg ? { easterEgg: 'catNoise' } : undefined,
  });
  await updateSession({ openid, sessionId: session.sessionId });
  await logUsage({
    openid, scene: easterEgg ? 'easterEgg' : 'chat', model: MODELS.chat,
    usage, costCny, latencyMs,
  });

  return {
    sessionId: session.sessionId,
    easterEgg: easterEgg ? 'catNoise' : undefined,
    reply,
    reasoning: (result.message && result.message.reasoning_content) || '',
    usage,
    costCny,
    latencyMs,
    finishReason: result.finishReason,
    cacheHitRate: usage.inputTokens > 0
      ? Number((usage.cacheHitTokens / usage.inputTokens).toFixed(4))
      : 0,
  };
}

/**
 * 近 7 天用量明细（给「AI 面板」用）
 * 云数据库的日期聚合在部分环境不可用，这里取文档在本地聚合，样本量很小（< 1000）
 */
async function handleStats(openid) {
  const db = cloud.database();
  const _ = db.command;
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);

  let rows = [];
  try {
    const res = await db.collection(AI_COLLECTIONS.USAGE)
      .where({ _openid: openid, createTime: _.gte(since) })
      .orderBy('createTime', 'desc')
      .limit(1000)
      .field({
        scene: true, costCny: true, inputTokens: true, outputTokens: true,
        cacheHitTokens: true, cacheMissTokens: true, createTime: true, latencyMs: true,
      })
      .get();
    rows = res.data || [];
  } catch (e) {
    console.error('[aiGateway] stats 查询失败:', e && e.message);
  }

  const byDay = {};
  const byScene = {};
  let cost = 0;
  let tokens = 0;
  let hit = 0;
  let latency = 0;

  rows.forEach(r => {
    // 按北京时间分天：云函数是 UTC，直接取本地日期会让凌晨的调用落到前一天，
    // 与「今日用量」（用 startOfToday，北京时间）对不上
    const day = r.createTime ? formatDay(r.createTime) : 'unknown';

    const c = Number(r.costCny || 0);
    const t = Number(r.inputTokens || 0) + Number(r.outputTokens || 0);

    cost += c;
    tokens += t;
    hit += Number(r.cacheHitTokens || 0);
    latency += Number(r.latencyMs || 0);

    if (!byDay[day]) byDay[day] = { day, calls: 0, costCny: 0, tokens: 0, cacheHitTokens: 0, inputTokens: 0 };
    byDay[day].calls += 1;
    byDay[day].costCny += c;
    byDay[day].tokens += t;
    byDay[day].cacheHitTokens += Number(r.cacheHitTokens || 0);
    byDay[day].inputTokens += Number(r.inputTokens || 0);

    const scene = r.scene || 'chat';
    if (!byScene[scene]) byScene[scene] = { scene, calls: 0, costCny: 0 };
    byScene[scene].calls += 1;
    byScene[scene].costCny += c;
  });

  const days = Object.values(byDay)
    .map(d => ({
      day: d.day,
      calls: d.calls,
      costCny: Number(d.costCny.toFixed(4)),
      tokens: d.tokens,
      cacheHitRate: d.inputTokens > 0 ? Number((d.cacheHitTokens / d.inputTokens).toFixed(3)) : 0,
    }))
    .sort((a, b) => (a.day < b.day ? 1 : -1));

  const scenes = Object.values(byScene)
    .map(s2 => ({ scene: s2.scene, calls: s2.calls, costCny: Number(s2.costCny.toFixed(4)) }))
    .sort((a, b) => b.costCny - a.costCny);

  return {
    days: days.slice(0, 7),
    scenes,
    total: {
      calls: rows.length,
      costCny: Number(cost.toFixed(4)),
      tokens,
      cacheHitRate: tokens > 0 ? Number((hit / Math.max(hit + rows.reduce((s3, r) => s3 + Number(r.cacheMissTokens || 0), 0), 1)).toFixed(3)) : 0,
      avgLatencyMs: rows.length ? Math.round(latency / rows.length) : 0,
    },
    today: await getTodayUsage(openid),
  };
}

/**
 * 部署体检：一次性回答"我的云函数到底配好了没有"
 *
 * 为什么要它：部署时最容易错的是"环境变量只配了部分函数""某个集合忘了建"，
 * 这些都不会报出明确错误，只会表现为某个功能静默不工作。
 * 一条命令把 6 个集合、2 个密钥、知识库条数、待处理任务、今日用量全查一遍。
 */
async function handleHealth() {
  const checks = [];
  const _ = cloud.database().command;

  // 1. 环境变量
  [
    ['DEEPSEEK_API_KEY', 'DeepSeek 密钥'],
    ['ZHIPU_API_KEY', '智谱密钥'],
  ].forEach(([key, label]) => {
    checks.push({
      name: label,
      ok: !!process.env[key],
      detail: process.env[key] ? '已配置' : '缺失，去控制台「配置 → 环境变量」添加',
    });
  });

  // 2. 集合
  const db = cloud.database();
  const expect = [
    AI_COLLECTIONS.SESSIONS, AI_COLLECTIONS.MESSAGES, AI_COLLECTIONS.USAGE,
    AI_COLLECTIONS.TASKS, AI_COLLECTIONS.KNOWLEDGE,
  ];
  let knowledgeCount = 0;

  for (const name of expect) {
    try {
      const r = await db.collection(name).count();
      const total = Number(r.total || 0);
      if (name === AI_COLLECTIONS.KNOWLEDGE) knowledgeCount = total;
      checks.push({ name: `集合 ${name}`, ok: true, detail: `${total} 条` });
    } catch (e) {
      checks.push({ name: `集合 ${name}`, ok: false, detail: '不存在或无权限，去控制台新建' });
    }
  }

  // 3. 知识库是否为空（不阻止上线，但会让科普问答答"查不到"）
  checks.push({
    name: '知识库内容',
    ok: knowledgeCount > 0,
    detail: knowledgeCount > 0
      ? `${knowledgeCount} 条`
      : '为空，导入 docs/seed/ai_knowledge.jsonl 后才有科普答案',
  });

  // 4. 任务队列
  try {
    const pending = await db.collection(AI_COLLECTIONS.TASKS)
      .where({ status: _.in(['pending', 'running']) })
      .count();
    checks.push({
      name: '任务队列',
      ok: true,
      detail: `${pending.total || 0} 个进行中`,
    });
  } catch (e) {
    checks.push({ name: '任务队列', ok: false, detail: '查询失败' });
  }

  // 5. 今日用量（控制台体检没有 openid，跳过）
  if (!OPENID_FOR_HEALTH) {
    checks.push({ name: '今日用量', ok: true, detail: '控制台体检，跳过个人用量' });
  } else try {
    const today = await getTodayUsage(OPENID_FOR_HEALTH);
    checks.push({
      name: '今日用量',
      ok: true,
      detail: `${today.calls} 次 · ¥${today.costCny}`,
    });
  } catch (e) {
    checks.push({ name: '今日用量', ok: true, detail: '查询失败（不影响使用）' });
  }

  const failed = checks.filter(c => !c.ok);
  return {
    ok: failed.length === 0,
    summary: failed.length === 0
      ? '全部就绪，可以开始演示'
      : `${failed.length} 项待处理：${failed.map(c => c.name).join('、')}`,
    checks,
    functions: ['aiGateway', 'aiVision', 'aiAgent', 'aiTaskCreate', 'aiTaskStatus', 'aiTaskWorker'],
  };
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  const action = event.action || 'chat';

  // 体检要能在云开发控制台 / CLI 里跑（那里没有微信登录态），
  // 它只返回布尔值和计数，不含密钥也不含他人数据；其余动作一律要求登录。
  if (!OPENID && action !== 'health') return fail('请先登录');

  // 后台关掉 AI 后，除体检外的动作一律拒绝
  if (action !== 'health' && !(await isAiOpen())) {
    return fail('AI 功能已被管理员关闭');
  }

  try {
    if (action === 'ping') {
      return success({ pong: true, model: MODELS.chat, hasKey: !!process.env.DEEPSEEK_API_KEY });
    }
    if (action === 'usage') {
      return success(await getTodayUsage(OPENID));
    }
    if (action === 'stats') {
      return success(await handleStats(OPENID));
    }
    if (action === 'health') {
      OPENID_FOR_HEALTH = OPENID;
      return success(await handleHealth());
    }
    if (action === 'chat') {
      return success(await handleChat(OPENID, event));
    }
    return fail('不支持的操作');
  } catch (err) {
    return toFail(err);
  }
};
