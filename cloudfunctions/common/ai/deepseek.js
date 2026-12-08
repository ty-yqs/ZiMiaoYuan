/**
 * 猫探长 - DeepSeek 客户端
 *
 * 覆盖：文本对话（含工具调用/JSON 输出）、视觉理解
 * 要点：带 tools 时，历史 assistant 消息的 reasoning_content 必须原样回传，否则 400
 */

const { MODELS, DEEPSEEK, BUDGET } = require('./config');
const { AiError, request, RUNTIME } = require('./http');

function authHeaders(extra = {}) {
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key) {
    throw new AiError('服务端未配置模型密钥', 'NO_KEY', 0, 'DEEPSEEK_API_KEY missing');
  }
  return {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

/** 把接口返回的 usage 统一成内部结构 */
function normalizeUsage(usage = {}) {
  const hit = Number(usage.prompt_cache_hit_tokens || 0);
  const miss = Number(usage.prompt_cache_miss_tokens || 0);
  return {
    inputTokens: Number(usage.prompt_tokens || 0),
    outputTokens: Number(usage.completion_tokens || 0),
    cacheHitTokens: hit,
    cacheMissTokens: miss,
  };
}

/**
 * 文本对话
 * @param {object} opts
 * @param {Array} opts.messages
 * @param {Array} [opts.tools]
 * @param {'low'|'high'|'max'|'disabled'} [opts.effort]
 * @param {boolean} [opts.jsonMode]
 * @param {number} [opts.maxTokens]
 * @returns {Promise<{message:any, usage:object, finishReason:string, raw:any}>}
 */
async function chat(opts = {}) {
  const {
    messages,
    tools,
    effort = 'low',
    jsonMode = false,
    maxTokens = DEEPSEEK.maxOutputTokens,
  } = opts;

  if (!Array.isArray(messages) || messages.length === 0) {
    throw new AiError('消息为空', 'BAD_INPUT');
  }

  const body = {
    model: MODELS.chat,
    messages,
    max_tokens: maxTokens,
    stream: false,
  };

  // thinking 默认开启；低 effort 用于意图判断等轻量场景，可显著省 token
  if (effort === 'disabled') {
    body.thinking = { type: 'disabled' };
  } else {
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = effort;
  }

  if (tools && tools.length) body.tools = tools;
  if (jsonMode) body.response_format = { type: 'json_object' };

  // 注意：request() 返回的是 { status, json, buffer, contentType } 包装对象
  const { json } = await request(`${DEEPSEEK.baseUrl}/chat/completions`, {
    headers: authHeaders(),
    body: JSON.stringify(body),
    timeoutMs: DEEPSEEK.timeoutMs,
    retries: BUDGET.maxRetries,
    deadlineMs: Number(opts.deadlineMs || 0),
  });

  const choice = json && json.choices && json.choices[0];
  if (!choice) {
    throw new AiError('模型未返回有效结果', 'EMPTY_RESULT', 0, JSON.stringify(json).slice(0, 500));
  }

  return {
    message: choice.message,
    usage: normalizeUsage(json.usage),
    finishReason: choice.finish_reason,
    raw: json,
  };
}

/**
 * 视觉理解（图像 + 文本）
 *
 * 支持多图：`images` 传多张时按顺序放进同一条 user 消息里，用于"是不是同一只猫"这种比对。
 *
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {string} [opts.imageUrl] 公网可访问的 http(s) 链接
 * @param {string[]} [opts.images] 多图（与 imageUrl / imageBase64 二选一）
 * @param {string} [opts.imageBase64] data URL 或纯 base64
 * @param {'low'|'high'|'original'|'auto'} [opts.detail]
 * @param {string} [opts.system] 系统提示词
 * @param {boolean} [opts.jsonMode]
 * @param {string} [opts.effort]
 */
async function chatVision(opts = {}) {
  const {
    prompt,
    imageUrl,
    images,
    imageBase64,
    detail = 'low',
    system,
    jsonMode = true,
    effort = 'low',
  } = opts;

  const urls = [];
  if (Array.isArray(images) && images.length) urls.push(...images.filter(Boolean));
  if (imageUrl) urls.push(imageUrl);
  if (!urls.length && imageBase64) {
    urls.push(imageBase64.startsWith('data:') ? imageBase64 : `data:image/jpeg;base64,${imageBase64}`);
  }
  if (!urls.length) throw new AiError('缺少图片输入', 'BAD_INPUT');

  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      ...urls.map(u => ({ type: 'image_url', image_url: { url: u, detail } })),
    ],
  });

  return chat({ messages, jsonMode, effort, deadlineMs: opts.deadlineMs });
}

module.exports = { chat, chatVision, normalizeUsage };
