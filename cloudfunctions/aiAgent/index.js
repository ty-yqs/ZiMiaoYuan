/**
 * aiAgent 云函数 — 猫探长 Agent（ReAct + 工具调用）
 *
 * 与 aiGateway 的分工：
 *   aiGateway = 单次模型调用（无工具），轻、快、便宜
 *   aiAgent   = 多步推理 + 工具，用于"找猫 / 统计 / 查档案"这类需要真实数据的任务
 *
 * 入参：
 *   { action: 'chat', text, sessionId?, catId?, maxSteps? }
 *   catId 存在时进入「猫猫人格」模式（不带工具，注入档案人格）
 * 出参：
 *   { reply, reasoning, toolTrace, steps, usage, costCny, latencyMs, sessionId, degraded }
 *
 * ⚠️ 关键坑：请求带 tools 时，历史 assistant 消息的 reasoning_content 必须回传，
 *    否则接口返回 400。因此带工具模式下不直接回放历史消息，而用摘要注入（见 buildHistoryDigest）。
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { MODELS, BUDGET, estimateChatCost } = require('./lib/config');
const { isAiOpen } = require('./lib/settings');
const { chat } = require('./lib/deepseek');
const { AiError } = require('./lib/http');
const { SYSTEM_CHAT, buildPersonaSystem } = require('./lib/prompts');
const { isCatNoise, buildEasterEggSystem } = require('./lib/easterEgg');
const {
  success, fail, assertBudget, logUsage, ensureSession,
  appendMessage, recentMessages, updateSession,
} = require('./lib/db');
const { TOOL_SCHEMAS, createExecutor } = require('./tools');
const { buildContext, buildHistoryDigest } = require('./lib/context');
const {
  summarize, shouldSummarize, SUMMARY_SOURCE_LIMIT,
} = require('./lib/summarize');
const { runAgentLoop } = require('./loop');

const executeTool = createExecutor(cloud);

function toFail(err) {
  if (err instanceof AiError) {
    const map = {
      NO_KEY: 'AI 服务未配置，请联系管理员',
      BUDGET_EXCEEDED: err.message,
      GLOBAL_BUDGET_EXCEEDED: err.message,
      TIMEOUT: '我想太久了，换个问法再试试？',
      UPSTREAM_BUSY: '现在有点忙，稍等一下',
    };
    return fail(map[err.code] || err.message || 'AI 调用失败');
  }
  console.error('[aiAgent] 未预期错误:', err && err.stack);
  return fail('AI 调用失败，请稍后重试');
}

/** 猫猫人格模式：不带工具，一次性回答 */
async function runPersona(openid, event, session) {
  const catId = event.catId;
  let cat = null;
  let affinity = null;
  let notes = [];

  try {
    const db = cloud.database();
    const catRes = await db.collection('cats').doc(catId).get();
    cat = catRes.data;
    if (cat && typeof cat.ratingAvg === 'number') affinity = cat.ratingAvg;

    const noteRes = await db.collection('records')
      .where({ catId, status: 'approved', type: 'note' })
      .orderBy('createTime', 'desc')
      .limit(5)
      .field({ description: true })
      .get();
    notes = (noteRes.data || []).map(n => n.description).filter(Boolean);
  } catch (e) {
    console.error('[aiAgent] 读取人格数据失败:', e && e.message);
  }

  if (!cat) throw new AiError('没有找到这只猫的档案', 'NO_CAT');

  // 「老吴」彩蛋：用户只发了猫叫，这只猫要吼回去，而不是回答问题
  const easterEgg = isCatNoise(String(event.text || ''));

  const digest = buildHistoryDigest(await recentMessages({
    openid, sessionId: session.sessionId, limit: 6,
  }));
  const ctx = buildContext({
    system: easterEgg
      ? buildEasterEggSystem({ mode: 'persona', cat })
      : buildPersonaSystem(cat, { affinity, notes }),
    digest,
    userText: String(event.text || '').slice(0, 500),
    budget: BUDGET.perSessionTokens,
  });
  const messages = ctx.messages;

  const result = await chat({ messages, effort: 'low', maxTokens: 400 });
  return {
    reply: (result.message && result.message.content) || '',
    reasoning: (result.message && result.message.reasoning_content) || '',
    toolTrace: [],
    steps: 1,
    usage: result.usage,
    catId,
    easterEgg,
    context: { estimatedTokens: ctx.estimatedTokens, trimmed: ctx.trimmed },
  };
}

/**
 * 「老吴」彩蛋（猫探长模式）
 *
 * 用户只发猫叫时不查档案也不调工具，直接回敬一句猫叫。
 * 仍然走模型生成：写死一句"老吴老吴"的话，每只猫、每次都一个腔调，就没意思了。
 */
async function runAgentEasterEgg(text) {
  const result = await chat({
    messages: [
      { role: 'system', content: buildEasterEggSystem({ mode: 'agent' }) },
      { role: 'user', content: String(text || '').slice(0, 200) },
    ],
    effort: 'low',
    maxTokens: 200,
  });
  const reply = String((result.message && result.message.content) || '').trim();
  return {
    // 模型空返回时兜一句，别让用户看到空气
    reply: reply || '老吴老吴！',
    reasoning: (result.message && result.message.reasoning_content) || '',
    usage: result.usage,
  };
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail('请先登录');
  // 后台把 AI 关了就连云函数也不让调，避免有人绕过界面直接打接口
  if (!(await isAiOpen())) return fail('AI 功能已被管理员关闭');

  const action = event.action || 'chat';

  if (action === 'ping') {
    return success({
      pong: true,
      tools: TOOL_SCHEMAS.map(t => t.function.name),
      maxSteps: BUDGET.maxAgentSteps,
    });
  }
  if (action !== 'chat') return fail('不支持的操作');

  const text = String(event.text || '').trim();
  if (!text) return fail('说点什么吧');
  if (text.length > 1000) return fail('问题太长了，缩短一点再问');

  const startedAt = Date.now();

  try {
    await assertBudget(OPENID);

    const session = await ensureSession({
      openid: OPENID,
      sessionId: event.sessionId,
      type: event.catId ? 'catPersona' : 'chat',
      catId: event.catId || '',
    });

    // ============ 人格模式 ============
    if (event.catId) {
      const r = await runPersona(OPENID, event, session);
      const latencyMs = Date.now() - startedAt;
      const costCny = estimateChatCost(r.usage, MODELS.chat);

      await appendMessage({ openid: OPENID, sessionId: session.sessionId, role: 'user', content: text });
      await appendMessage({
        openid: OPENID, sessionId: session.sessionId, role: 'assistant',
        content: r.reply, reasoning: r.reasoning, usage: r.usage,
        extra: { mode: 'persona', catId: r.catId },
      });
      await updateSession({ openid: OPENID, sessionId: session.sessionId });
      await logUsage({
        openid: OPENID, scene: r.easterEgg ? 'easterEgg' : 'persona', model: MODELS.chat,
        usage: r.usage, costCny, latencyMs,
      });

      return success({
        sessionId: session.sessionId, mode: 'persona',
        reply: r.reply, reasoning: r.reasoning, toolTrace: [],
        steps: 1, usage: r.usage, costCny, latencyMs,
        easterEgg: r.easterEgg ? 'catNoise' : undefined,
        context: r.context,
      });
    }

    // ============ 彩蛋：整条消息都是猫叫（"老吴老吴"） ============
    // 放在摘要/工具循环之前：这类消息没有查数据的需求，
    // 让模型正经跑一遍 Agent 纯属浪费钱，回敬一句猫叫就够了
    if (isCatNoise(text)) {
      const egg = await runAgentEasterEgg(text);
      const latencyMs = Date.now() - startedAt;
      const costCny = estimateChatCost(egg.usage, MODELS.chat);

      await appendMessage({ openid: OPENID, sessionId: session.sessionId, role: 'user', content: text });
      await appendMessage({
        openid: OPENID, sessionId: session.sessionId, role: 'assistant',
        content: egg.reply, reasoning: egg.reasoning, usage: egg.usage,
        extra: { mode: 'agent', easterEgg: 'catNoise' },
      });
      await updateSession({ openid: OPENID, sessionId: session.sessionId });
      await logUsage({
        openid: OPENID, scene: 'easterEgg', model: MODELS.chat,
        usage: egg.usage, costCny, latencyMs, extra: { easterEgg: 'catNoise' },
      });

      return success({
        sessionId: session.sessionId,
        mode: 'agent',
        reply: egg.reply,
        reasoning: egg.reasoning,
        toolTrace: [],
        steps: 1,
        easterEgg: 'catNoise',
        usage: egg.usage,
        costCny,
        latencyMs,
      });
    }

    // ============ Agent 模式 ============
    // 轮次够多了就先刷新一次长期摘要：只做一次便宜的调用，失败不影响本轮回答
    let sessionSummary = session.summary || '';
    if (shouldSummarize(session)) {
      try {
        const forSummary = await recentMessages({
          openid: OPENID, sessionId: session.sessionId, limit: SUMMARY_SOURCE_LIMIT,
        });
        const next = await summarize({ messages: forSummary, previous: sessionSummary });
        if (next) {
          sessionSummary = next;
          // turnDelta 传 0：轮次由下面的 updateSession 统一 +1，别重复计
          await updateSession({ openid: OPENID, sessionId: session.sessionId, summary: next, turnDelta: 0 });
        }
      } catch (e) {
        console.warn('[aiAgent] 会话摘要失败，沿用旧摘要:', e && e.message);
      }
    }

    const digest = buildHistoryDigest(await recentMessages({
      openid: OPENID, sessionId: session.sessionId, limit: 6,
    }));

    // 上下文按预算组装：系统提示词永不裁剪，历史与摘要按固定顺序压缩
    const ctx = buildContext({
      system: SYSTEM_CHAT,
      summary: sessionSummary,
      digest,
      userText: text,
      budget: BUDGET.perSessionTokens,
    });
    let messages = ctx.messages;

    const maxSteps = Math.min(Number(event.maxSteps) || BUDGET.maxAgentSteps, 8);

    const loop = await runAgentLoop({
      chat,
      executeTool,
      messages,
      maxSteps,
      toolSchemas: TOOL_SCHEMAS,
      maxTokens: 2500,
      deadlineMs: BUDGET.agentDeadlineMs,
      onStep: ({ step: s2, name }) => console.log('[aiAgent] 工具调用', s2, name),
    });

    messages = loop.messages;
    const { reply, reasoning, toolTrace, usage: usageTotal, degraded, deadlineHit } = loop;
    const step = loop.steps;

    const latencyMs = Date.now() - startedAt;
    const costCny = estimateChatCost(usageTotal, MODELS.chat);

    await appendMessage({ openid: OPENID, sessionId: session.sessionId, role: 'user', content: text });
    await appendMessage({
      openid: OPENID, sessionId: session.sessionId, role: 'assistant',
      content: reply, reasoning, usage: usageTotal,
      toolCalls: toolTrace.map(t => ({ name: t.name, ok: t.ok })),
    });
    await updateSession({ openid: OPENID, sessionId: session.sessionId });
    await logUsage({
      openid: OPENID, scene: 'agent', model: MODELS.chat,
      usage: usageTotal, costCny, latencyMs, degraded,
      extra: { tools: toolTrace.map(t => t.name), steps: step, deadlineHit },
    });

    return success({
      sessionId: session.sessionId,
      mode: 'agent',
      reply,
      reasoning,
      toolTrace,
      steps: step,
      degraded,
      context: { estimatedTokens: ctx.estimatedTokens, trimmed: ctx.trimmed },
      usage: usageTotal,
      costCny,
      latencyMs,
      cacheHitRate: usageTotal.inputTokens > 0
        ? Number((usageTotal.cacheHitTokens / usageTotal.inputTokens).toFixed(4))
        : 0,
    });
  } catch (err) {
    return toFail(err);
  }
};
