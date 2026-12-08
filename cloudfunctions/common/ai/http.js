/**
 * 猫探长 - 带超时与重试的 HTTP 客户端
 *
 * 运行时差异：fetch 是 Node 18+ 的全局对象，而微信云开发默认创建的函数是
 * **Nodejs16.13**（且运行时不能改），所以这里做一层兜底：
 * 有全局 fetch 就用，没有就退到 undici。
 * 两种运行时跑的是同一份代码，不需要按环境改实现。
 *
 * 所有外部调用必须带超时，否则云函数会被静默掐断。
 */

/** Node 16 兜底库（Node 18+ 用不到，但 package.json 里必须留着） */
function resolveRuntime() {
  if (typeof globalThis.fetch === 'function') {
    return { fetch: globalThis.fetch, source: 'global' };
  }
  // eslint-disable-next-line global-require
  const undici = require('undici');
  return { fetch: undici.fetch, source: 'undici' };
}

const RUNTIME = resolveRuntime();

class AiError extends Error {
  /**
   * @param {string} message 用户可见的错误文案
   * @param {string} code 机器可读错误码
   * @param {number} [status] HTTP 状态码
   * @param {any} [detail] 原始错误详情（仅日志）
   */
  constructor(message, code = 'AI_ERROR', status = 0, detail = null) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * 发起请求
 * @param {string} url
 * @param {object} opts
 * @param {string} [opts.method]
 * @param {object} [opts.headers]
 * @param {string} [opts.body]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.retries]
 * @param {boolean} [opts.binary] 是否返回二进制（音频）
 * @returns {Promise<{status:number, json:any, buffer:Buffer|null, contentType:string}>}
 */
async function request(url, opts = {}) {
  const {
    method = 'POST',
    headers = {},
    body,
    timeoutMs = 30000,
    retries = 2,
    binary = false,
    deadlineMs = 0,
  } = opts;

  let lastErr = null;
  const startedAt = Date.now();

  // 总时限：云函数有自己的执行上限，重试如果不受总时限约束，
  // 3 次 × 25 秒能把 30 秒的函数直接顶死——用户看到的是"函数执行超时"，
  // 而不是我们精心写的"AI 响应超时，请重试"。
  const remaining = () => (deadlineMs > 0 ? deadlineMs - (Date.now() - startedAt) : Infinity);

  for (let attempt = 0; attempt <= retries; attempt++) {
    const left = remaining();
    if (left <= 1500) {
      // 剩余时间不够再发一次请求，直接抛可读的超时
      throw lastErr
        || new AiError('AI 响应超时，请重试', 'TIMEOUT', 0, `deadline ${deadlineMs}ms 已用尽`);
    }

    // 单次请求也不能超过总时限
    const attemptTimeout = Math.min(timeoutMs, left);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeout);
    try {
      const res = await RUNTIME.fetch(url, { method, headers, body, signal: controller.signal });
      clearTimeout(timer);

      const contentType = res.headers.get('content-type') || '';

      // 需要重试的状态：限流与服务端错误
      if (res.status === 429 || res.status >= 500) {
        const text = await res.text().catch(() => '');
        lastErr = new AiError('AI 服务繁忙，请稍后重试', 'UPSTREAM_BUSY', res.status, text.slice(0, 500));
        if (attempt < retries) {
          await sleep(600 * Math.pow(2, attempt));
          continue;
        }
        throw lastErr;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new AiError('AI 服务返回错误', 'UPSTREAM_ERROR', res.status, text.slice(0, 500));
      }

      if (binary) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { status: res.status, json: null, buffer: buf, contentType };
      }

      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (e) {
        throw new AiError('AI 返回格式异常', 'BAD_JSON', res.status, text.slice(0, 500));
      }
      return { status: res.status, json, buffer: null, contentType };
    } catch (err) {
      clearTimeout(timer);

      if (err instanceof AiError && err.code !== 'UPSTREAM_BUSY') throw err;

      // 超时或网络异常
      const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      lastErr = isAbort
        ? new AiError('AI 响应超时，请重试', 'TIMEOUT', 0, String(err))
        : (err instanceof AiError ? err : new AiError('网络异常，请重试', 'NETWORK', 0, String(err)));

      if (attempt < retries) {
        await sleep(600 * Math.pow(2, attempt));
        continue;
      }
    }
  }

  throw lastErr || new AiError('AI 调用失败', 'UNKNOWN');
}

/**
 * 只取 JSON 的便捷方法
 */
async function requestJSON(url, opts = {}) {
  const res = await request(url, opts);
  return res.json;
}

module.exports = { AiError, request, requestJSON, sleep, RUNTIME };
