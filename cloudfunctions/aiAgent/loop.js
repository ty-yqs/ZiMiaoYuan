/**
 * ReAct 循环（纯逻辑，不依赖云环境）
 *
 * 独立成文件的原因：这是整个 Agent 最复杂、最容易出错的一段，
 * 但它不该需要部署到云端才能验证。把 chat / executeTool 作为依赖注入，
 * 就能用脚本化的假模型把每条分支跑一遍（见 scripts/test-agent-loop.js）。
 */

/** 汇总单步用量 */
function sumUsage(total, u = {}) {
  total.inputTokens += Number(u.inputTokens || 0);
  total.outputTokens += Number(u.outputTokens || 0);
  total.cacheHitTokens += Number(u.cacheHitTokens || 0);
  total.cacheMissTokens += Number(u.cacheMissTokens || 0);
  return total;
}

/** 达到步数上限时的兜底话术 */
const EXHAUSTED_REPLY = '这个问题的线索有点多，我还没查完。你可以换个更具体的问法，或者告诉我是哪只猫。';

/** 降级后追加的系统提示 */
const DEGRADED_HINT = '工具暂时不可用。请基于已有常识回答，不要编造本校具体数据；查不到就直说查不到。';

/**
 * 运行 ReAct 循环
 *
 * @param {object} opts
 * @param {Function} opts.chat  ({messages, tools, effort, maxTokens}) => {message, usage}
 * @param {Function} opts.executeTool (name, args) => Promise<object>
 * @param {Array} opts.messages 初始消息（会被复制，不改动入参）
 * @param {Array} opts.toolSchemas 工具定义
 * @param {number} [opts.maxSteps]
 * @param {number} [opts.maxTokens]
 * @param {number} [opts.deadlineMs] 整体时间预算；超了就收尾，别把云函数顶到超时
 * @param {Function} [opts.onStep] 每次工具调用后回调（用于日志）
 * @returns {Promise<{messages:Array, reply:string, reasoning:string, toolTrace:Array,
 *   steps:number, usage:object, degraded:boolean, toolsDisabled:boolean, deadlineHit:boolean}>}
 */
async function runAgentLoop(opts = {}) {
  const {
    chat, executeTool, toolSchemas,
    maxSteps = 6, maxTokens = 2500, onStep, deadlineMs = 0,
  } = opts;

  let messages = (opts.messages || []).slice();
  const usageTotal = { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 };
  const toolTrace = [];

  let reply = '';
  let reasoning = '';
  // rounds = 实际发生的模型调用次数（含最后那次作答），比"工具轮数"更贴近用户感知
  let rounds = 0;
  let degraded = false;
  let deadlineHit = false;
  const startedAt = Date.now();
  // 降级开关：工具链一旦被上游拒绝（400），本轮改用纯对话，仍能给用户一个回答
  let toolsDisabled = false;

  while (rounds < maxSteps) {
    // 时间预算：给最终作答留出余量。宁可少查一轮，也不要让用户等到超时
    if (deadlineMs > 0 && rounds > 0 && Date.now() - startedAt > deadlineMs) {
      deadlineHit = true;
      break;
    }
    rounds++;
    const isFirst = rounds === 1;
    let result;

    try {
      result = await chat({
        messages,
        tools: toolsDisabled ? undefined : toolSchemas,
        // 首步轻量判断意图，深挖才用高 effort —— 这是主要省钱手段
        effort: isFirst ? 'low' : 'high',
        // thinking 模式会消耗输出预算，留足余量避免 content 被截空
        maxTokens,
        // 每一步都不能突破整体的时间预算，否则重试会把云函数顶到超时
        deadlineMs: deadlineMs > 0
          ? Math.max(3000, deadlineMs - (Date.now() - startedAt) + 2000)
          : 0,
      });
    } catch (err) {
      const status = err && err.status;
      if (!toolsDisabled && (status === 400 || status === 422)) {
        // 工具调用被拒（常见于 reasoning_content 回传问题）→ 降级为纯对话
        toolsDisabled = true;
        degraded = true;
        // 清掉带 tool_calls 的助手消息与对应 tool 结果，否则再次请求仍会 400
        messages = messages.filter(m => !m.tool_calls && m.role !== 'tool');
        messages.push({ role: 'system', content: DEGRADED_HINT });
        continue;
      }
      throw err;
    }

    sumUsage(usageTotal, result.usage);

    const msg = result.message || {};
    reasoning += (msg.reasoning_content || '');

    // 必须原样带回 reasoning_content（带 tools 时缺了会 400）
    const assistantMsg = { role: 'assistant', content: msg.content || '' };
    if (msg.tool_calls && msg.tool_calls.length) assistantMsg.tool_calls = msg.tool_calls;
    if (msg.reasoning_content) assistantMsg.reasoning_content = msg.reasoning_content;
    messages.push(assistantMsg);

    if (!msg.tool_calls || !msg.tool_calls.length) {
      reply = msg.content || '';
      break;
    }

    for (const call of msg.tool_calls) {
      const name = call.function && call.function.name;
      let args = {};
      try {
        args = JSON.parse((call.function && call.function.arguments) || '{}');
      } catch (e) {
        args = {};
      }

      const out = await executeTool(name, args);
      const outStr = JSON.stringify(out);

      toolTrace.push({
        step: rounds,
        name,
        args,
        ok: !out || !out.error,
        summary: outStr.length > 120 ? outStr.slice(0, 120) + '…' : outStr,
      });

      messages.push({ role: 'tool', tool_call_id: call.id, content: outStr });

      if (typeof onStep === 'function') {
        onStep({ step: rounds, name, args });
      }
    }
  }

  // 达到步数上限仍未收敛 → 判为降级
  if (!reply) {
    degraded = true;
    reply = EXHAUSTED_REPLY;
  }

  return {
    messages, reply, reasoning, toolTrace,
    steps: rounds, usage: usageTotal, degraded, toolsDisabled, deadlineHit,
  };
}

module.exports = { runAgentLoop, sumUsage, EXHAUSTED_REPLY, DEGRADED_HINT };
