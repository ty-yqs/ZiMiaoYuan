/**
 * 猫探长 - AI 公共配置（单一真源）
 *
 * 注意：本文件位于 cloudfunctions/common/ai/，部署前由
 * scripts/sync-ai-common.js 复制到各 AI 云函数的 lib/ 目录。
 * 修改后务必重新执行同步脚本，避免各函数配置漂移。
 */

/** 模型名（改价/换模型只改这里） */
const MODELS = {
  chat: 'deepseek-flash',      // 文本 + 视觉 + 工具调用 + JSON 输出
  image: 'glm-image',          // 智谱 GLM-Image（仅文生图）
};

/** DeepSeek 接口 */
const DEEPSEEK = {
  baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
  // 单次模型调用超时。必须小于云函数的执行超时（30–60 秒），
  // 否则云函数会被平台直接杀掉，用户看到的是"调用失败"而不是可读的"超时，请重试"
  timeoutMs: Number(process.env.AI_TIMEOUT_MS || 25000),
  maxOutputTokens: 4096,
};

/** 智谱接口（生图） */
const ZHIPU = {
  baseUrl: process.env.ZHIPU_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4',
  timeoutMs: Number(process.env.AI_IMAGE_TIMEOUT_MS || 150000),
  imageCostCny: 0.1,
  sizes: {
    square: '1024x1024',
    poster: '1056x1568',
  },
};

/**
 * 价格表（美元 / 百万 token，deepseek-flash）
 * hit = 缓存命中输入，miss = 缓存未命中输入，out = 输出
 */
const PRICING = {
  'deepseek-flash': { hit: 0.003, miss: 0.15, out: 0.6 },
};

const USD_TO_CNY = Number(process.env.USD_TO_CNY || 7.2);

/** 预算与循环上限 */
const BUDGET = {
  perUserDailyTokens: 60000,
  // 全局熔断：全校当天花费超过这个数就整体停机。
  // 单个用户配额防的是"一个人刷"，这个防的是"很多人一起刷"或密钥被盗。
  globalDailyCostCny: Number(process.env.AI_GLOBAL_DAILY_CNY || 30),
  perSessionTokens: 20000,
  maxAgentSteps: 6,
  // Agent 整体时间预算：超过就收尾作答，避免把云函数顶到 60 秒超时
  agentDeadlineMs: Number(process.env.AI_AGENT_DEADLINE_MS || 20000),
  maxRetries: 2,
  cacheHours: 6,      // 结果缓存的保守有效期
};

/** 视觉两阶段：初筛便宜、复核看清细节 */
const DETAIL = { triage: 'low', verify: 'original' };

/**
 * 视觉两阶段的时间预算（毫秒）
 *
 * 云函数的执行时长是有硬上限的。两阶段意味着两次模型调用，
 * 如果第一次就慢了 20 秒，第二次很可能把函数直接顶到超时——
 * 用户看到的是"识别超时"，而其实初筛结果已经拿到了。
 * 所以进入复核前先看表：剩余时间不够就放弃复核，直接把初筛结果返回。
 */
const VISION = {
  // 用 getter 而不是常量：这样测试可以在不重载模块的情况下改预算
  get budgetMs() { return Number(process.env.AI_VISION_BUDGET_MS || 22000); },
  get verifyMinRemainingMs() { return Number(process.env.AI_VISION_VERIFY_MIN_MS || 9000); },
};

/** AI 专用集合 */
const AI_COLLECTIONS = {
  SESSIONS: 'ai_sessions',
  MESSAGES: 'ai_messages',
  TASKS: 'ai_tasks',
  USAGE: 'ai_usage',
  KNOWLEDGE: 'ai_knowledge',
};

/**
 * 当前是否官方峰值时段（UTC 周一至周五 01:00-04:00、06:00-10:00）
 * 峰值价格是谷时的 2 倍
 */
function isPeakNow(date = new Date()) {
  const day = date.getUTCDay(); // 0=周日
  if (day === 0 || day === 6) return false;
  const h = date.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

/**
 * 估算一次 chat 调用的费用（人民币）
 * @param {{inputTokens:number, outputTokens:number, cacheHitTokens:number, cacheMissTokens:number}} usage
 * @param {string} model
 * @param {Date} [at] 计费时刻（默认现在），用于测试峰谷价差
 */
function estimateChatCost(usage = {}, model = MODELS.chat, at = new Date()) {
  const p = PRICING[model] || PRICING[MODELS.chat];
  const peak = isPeakNow(at);
  const k = peak ? 2 : 1;
  const hit = Number(usage.cacheHitTokens || 0);
  const miss = Number(usage.cacheMissTokens || 0);
  const out = Number(usage.outputTokens || 0);
  const usd = (hit / 1e6) * p.hit * k + (miss / 1e6) * p.miss * k + (out / 1e6) * p.out * k;
  return Number((usd * USD_TO_CNY).toFixed(6));
}

module.exports = {
  MODELS,
  DEEPSEEK,
  ZHIPU,
  PRICING,
  USD_TO_CNY,
  BUDGET,
  DETAIL,
  VISION,
  AI_COLLECTIONS,
  isPeakNow,
  estimateChatCost,
};
