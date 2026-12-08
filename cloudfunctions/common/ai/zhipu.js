/**
 * 猫探长 - 智谱 GLM-Image 客户端（生图）
 *
 * 实测要点（2026-12-08 验证）：
 * - 端点 POST /api/paas/v4/images/generations，模型名 glm-image
 * - 返回 { created, data:[{url}], id, request_id }，只有 URL 没有二进制
 * - 单张耗时约 59 秒 → 必须走异步任务，不能放同步链路
 * - URL 带签名，约 7 天过期 → 必须下载转存云存储
 * - 默认输出带水印（合规标识），watermark_enabled:false 实测无效
 */

const { MODELS, ZHIPU } = require('./config');
const { AiError, request } = require('./http');

function authHeaders() {
  const key = process.env.ZHIPU_API_KEY;
  if (!key) throw new AiError('服务端未配置生图密钥', 'NO_KEY', 0, 'ZHIPU_API_KEY missing');
  return {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };
}

/**
 * 文生图（仅文本输入，不支持图生图）
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {string} [opts.size] 如 1024x1024 / 1056x1568
 * @returns {Promise<{url:string, requestId:string}>}
 */
async function generateImage(opts = {}) {
  const { prompt, size = ZHIPU.sizes.poster } = opts;
  if (!prompt) throw new AiError('提示词为空', 'BAD_INPUT');

  const res = await request(`${ZHIPU.baseUrl}/images/generations`, {
    headers: authHeaders(),
    body: JSON.stringify({ model: MODELS.image, prompt, size }),
    timeoutMs: ZHIPU.timeoutMs,
    retries: 0, // 出图很慢且按次计费，不做自动重试
  });

  const json = res.json || {};
  const url = json.data && json.data[0] && json.data[0].url;
  if (!url) {
    throw new AiError('生图未返回图片地址', 'EMPTY_RESULT', 0, JSON.stringify(json).slice(0, 500));
  }

  return { url, requestId: json.request_id || json.id || '' };
}

/**
 * 下载生成的图片为 Buffer（URL 会过期，必须转存）
 * @param {string} url
 */
async function download(url) {
  const res = await request(url, { method: 'GET', timeoutMs: 60000, retries: 2, binary: true });
  if (!res.buffer || res.buffer.length === 0) throw new AiError('图片下载失败', 'DOWNLOAD_FAILED');
  return { buffer: res.buffer, contentType: res.contentType || 'image/jpeg' };
}

module.exports = { generateImage, download };
