/**
 * 猫探长 - AI 云函数调用封装
 *
 * 与 utils/api.js 同风格：统一走 callCloudFunction，
 * 未来若要换成 HTTP 后端，只改这一层。
 */

const { callCloudFunction } = require('./api');
const { CLOUD_FUNCTIONS } = require('./constants');

/** 连通性自检 */
function aiPing() {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_GATEWAY, { action: 'ping' });
}

/**
 * 普通对话（不调工具）
 * @param {{text: string, sessionId?: string}} data
 */
function aiChat(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_GATEWAY, {
    action: 'chat',
    ...data,
  });
}

/**
 * 拍照建档：图像 → 结构化字段
 * @param {{imageFileId: string, mode?: 'draft'|'checkDup', detail?: 'low'|'original'}} data
 */
function aiVisionPrefill(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_VISION, data);
}

/**
 * Agent 对话（带工具调用）
 * @param {{text: string, sessionId?: string, catId?: string, maxSteps?: number}} data
 */
function aiAgentChat(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_AGENT, {
    action: 'chat',
    ...data,
  });
}

/**
 * 近 7 天用量明细（管理面板用）
 */
function aiStats() {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_GATEWAY, { action: 'stats' });
}

/**
 * 创建异步任务（生图海报）
 * @param {{type: string, catId: string, force?: boolean}} data
 */
function aiTaskCreate(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_TASK_CREATE, data);
}

/**
 * 查询异步任务状态
 * @param {{taskId: string}} data
 */
function aiTaskStatus(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_TASK_STATUS, data);
}

/**
 * 查这只猫 90 天内最近一次成功的海报（有就不用再生成）
 * @param {{catId: string}} data
 */
function aiTaskLatest(catId) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_TASK_STATUS, { action: 'latest', catId });
}

/**
 * 取海报用的小程序码（专属码生成不出来时后端会退回静态二维码）
 * @param {string} catId
 */
function aiPosterQr(catId) {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_POSTER_QR, { catId });
}

/**
 * 拍照识猫：检测 + 裁剪 + Top-K 检索
 *
 * @param {{fileId:string, box?:number[], allowFullImage?:boolean}} data
 *   box 为归一化 [x,y,w,h]；多猫时先不带 box 调用一次，拿到 need_choice 后再带 box 调一次
 */
function aiIdentify(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.REID_IDENTIFY, data);
}

/**
 * 识猫就绪状态（入口显示用）
 */
function aiIdentifyStatus() {
  return callCloudFunction(CLOUD_FUNCTIONS.REID_IDENTIFY, { action: 'status' });
}

/**
 * 识猫反馈：confirm / correct / reject / new_cat
 * @param {{queryId:string, feedbackAction:string, chosenCatId?:string, rejectedCatIds?:string[], modelVersion?:string, scores?:number[]}} data
 */
function aiIdentifyFeedback(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.REID_IDENTIFY, { action: 'feedback', ...data });
}

/**
 * 部署体检：一次查完密钥、集合、知识库、任务队列、今日用量
 * @returns {Promise<{code:number,message:string,data:any}>}
 */
function aiHealth() {
  return callCloudFunction(CLOUD_FUNCTIONS.AI_GATEWAY, { action: 'health' });
}

module.exports = {
  aiHealth,
  aiIdentify,
  aiIdentifyStatus,
  aiIdentifyFeedback,
  aiPing,
  aiChat,
  aiVisionPrefill,
  aiAgentChat,
  aiTaskCreate,
  aiTaskStatus,
  aiTaskLatest,
  aiPosterQr,
  aiStats,
};
