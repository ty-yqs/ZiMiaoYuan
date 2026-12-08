/**
 * 猫探长 - 会话摘要
 *
 * 为什么需要它：上下文里能塞的历史有限（`ai_sessions.summary` 就是给这件事准备的），
 * 但摘要如果没人生成，这个字段永远是空的，四级压缩里的三级就成了摆设。
 *
 * 策略：
 * - 到一定轮次才做（每轮都做等于每轮多花一次钱）
 * - 用低 effort、短输出，一次约 ¥0.001
 * - 失败绝不影响主流程：摘要只是"锦上添花"，不能让用户因此收不到回答
 */

const { chat } = require('./deepseek');
const { MODELS } = require('./config');

/** 超过这个轮次才开始做摘要 */
const SUMMARY_AFTER_TURNS = 6;
/** 每隔几轮刷新一次 */
const SUMMARY_EVERY_TURNS = 3;
/** 摘要正文上限（字），太长会污染下一轮前缀 */
const SUMMARY_MAX_CHARS = 200;
/** 生成摘要时回看多少条消息 */
const SUMMARY_SOURCE_LIMIT = 20;

const SYSTEM_SUMMARY = `你是对话摘要器。把给定的多轮对话压缩成一段给"下一轮模型"看的背景摘要。

要求：
- 不超过 200 字
- 只写三件事：用户想做什么、提到过哪些猫（名字或编号）、已经给出过什么结论
- 不写客套话，不写"用户问了…助手回答了…"这种流水账
- 没有信息可写就返回空字符串
- 只输出摘要本身`;

/**
 * 这一轮要不要重新生成摘要
 * @param {{turnCount?:number}} session
 * @returns {boolean}
 */
function shouldSummarize(session = {}) {
  const turns = Number(session.turnCount || 0);
  if (turns < SUMMARY_AFTER_TURNS) return false;
  return turns % SUMMARY_EVERY_TURNS === 0;
}

/**
 * 把消息列表压成给摘要模型看的纯文本
 * @param {Array<{role:string, content:string}>} messages
 * @returns {string}
 */
function formatForSummary(messages = []) {
  return messages
    .filter(m => m && m.content && (m.role === 'user' || m.role === 'assistant'))
    .map(m => `${m.role === 'user' ? '用户' : '助手'}：${String(m.content).replace(/\s+/g, ' ').slice(0, 300)}`)
    .join('\n');
}

/**
 * 生成会话摘要
 *
 * @param {object} opts
 * @param {Array} opts.messages 最近的消息（按时间正序）
 * @param {string} [opts.previous] 上一版摘要，作为增量背景
 * @returns {Promise<string>} 摘要正文；失败时抛错，由调用方决定怎么处理
 */
async function summarize({ messages = [], previous = '' } = {}) {
  const source = formatForSummary(messages);
  if (!source.trim()) return '';

  const parts = [];
  if (previous) parts.push(`此前的摘要（可以在此基础上更新）：\n${previous}`);
  parts.push(`这次的对话：\n${source}`);

  const res = await chat({
    messages: [
      { role: 'system', content: SYSTEM_SUMMARY },
      { role: 'user', content: parts.join('\n\n') },
    ],
    maxTokens: 400,
    effort: 'low',
  });

  const text = String((res.message && res.message.content) || '').trim();
  return text.slice(0, SUMMARY_MAX_CHARS);
}

module.exports = {
  summarize,
  shouldSummarize,
  formatForSummary,
  SYSTEM_SUMMARY,
  SUMMARY_AFTER_TURNS,
  SUMMARY_EVERY_TURNS,
  SUMMARY_MAX_CHARS,
  SUMMARY_SOURCE_LIMIT,
  MODELS,
};
