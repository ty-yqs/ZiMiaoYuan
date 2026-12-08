/**
 * 猫探长 - 上下文预算管理（纯函数，可离线测试）
 *
 * 为什么需要它：上下文不是"能塞多少塞多少"，而是"按用途分配额度"。
 * 超限时的压缩顺序固定为：丢最旧历史 → 重写摘要 → 降检索条数 → 降视觉精度。
 * 顺序固定是为了让行为可预测、可测试。
 */

const { BUDGET } = require('./config');

/**
 * 粗略 token 估算（不调用 tokenizer，够用且零成本）
 * 经验值：汉字约 1 token/字，英文数字约 1 token/4 字符
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  if (!text) return 0;
  const s = String(text);
  let hanzi = 0;
  let other = 0;
  for (const ch of s) {
    if (/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(ch)) hanzi++;
    else other++;
  }
  return Math.ceil(hanzi + other / 4);
}

/** messages 数组的总估算 token */
function estimateMessagesTokens(messages = []) {
  return messages.reduce((sum, m) => {
    if (typeof m.content === 'string') return sum + estimateTokens(m.content);
    if (Array.isArray(m.content)) {
      return sum + m.content.reduce((s2, part) => {
        if (part.type === 'text') return s2 + estimateTokens(part.text);
        if (part.type === 'image_url') return s2 + 1024; // 单图视觉 token 上限
        return s2;
      }, 0);
    }
    return sum;
  }, 0);
}

/**
 * 组装带预算控制的上下文
 *
 * @param {object} opts
 * @param {string} opts.system 系统提示词（最稳定，永不裁剪）
 * @param {string} [opts.summary] 会话摘要
 * @param {string} [opts.digest] 最近对话摘要（易变）
 * @param {string} opts.userText 本轮输入
 * @param {number} [opts.budget] 预算 token
 * @returns {{messages:Array, estimatedTokens:number, trimmed:string[]}}
 */
function buildContext(opts = {}) {
  const budget = Number(opts.budget || BUDGET.perSessionTokens);
  const trimmed = [];

  let system = String(opts.system || '');
  let summary = String(opts.summary || '');
  let digest = String(opts.digest || '');
  const userText = String(opts.userText || '');

  const build = () => {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    if (summary) messages.push({ role: 'system', content: `此前对话摘要：${summary}` });
    if (digest) messages.push({ role: 'system', content: `最近的对话记录（供参考，不要重复回答旧问题）：\n${digest}` });
    messages.push({ role: 'user', content: userText });
    return messages;
  };

  let messages = build();
  let tokens = estimateMessagesTokens(messages);

  // 压缩顺序 1：砍对话摘要（保留最近一半）
  if (tokens > budget && digest) {
    digest = digest.slice(-Math.floor(digest.length / 2));
    trimmed.push('digest');
    messages = build();
    tokens = estimateMessagesTokens(messages);
  }

  // 压缩顺序 2：更狠地砍摘要
  if (tokens > budget && digest) {
    digest = digest.slice(-400);
    trimmed.push('digest-shrink');
    messages = build();
    tokens = estimateMessagesTokens(messages);
  }

  // 压缩顺序 3：丢掉长期摘要
  if (tokens > budget && summary) {
    summary = summary.slice(0, 300);
    trimmed.push('summary');
    messages = build();
    tokens = estimateMessagesTokens(messages);
  }

  // 压缩顺序 4：本轮输入自身过长 → 截断（不改语义，只截尾）
  if (tokens > budget) {
    const keep = Math.max(200, Math.floor(userText.length * 0.6));
    messages = build();
    messages[messages.length - 1] = {
      role: 'user',
      content: userText.slice(0, keep) + '\n（内容较长，已截断）',
    };
    trimmed.push('userText');
    tokens = estimateMessagesTokens(messages);
  }

  return { messages, estimatedTokens: tokens, trimmed };
}

/**
 * 把历史消息压成摘要文本
 * @param {Array} rows 数据库消息记录
 * @param {number} maxChars
 */
function buildHistoryDigest(rows = [], maxChars = 1500) {
  if (!rows.length) return '';
  const lines = rows
    .filter(r => r.role === 'user' || r.role === 'assistant')
    .map(r => `${r.role === 'user' ? '用户' : '你'}：${String(r.content || '').slice(0, 200)}`);
  const text = lines.join('\n');
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

module.exports = {
  estimateTokens,
  estimateMessagesTokens,
  buildContext,
  buildHistoryDigest,
};
