/**
 * 深理猫谱 - 云函数调用封装层
 *
 * 提供统一的云函数调用接口，
 * 未来如需切换到 FastAPI 后端，只需修改此文件即可。
 */

const { CLOUD_FUNCTIONS } = require('./constants');

/**
 * 调用云函数
 * @param {string} name 云函数名称
 * @param {object} data 请求参数
 * @returns {Promise<{code: number, message: string, data: any}>}
 */
async function callCloudFunction(name, data = {}) {
  try {
    const res = await wx.cloud.callFunction({
      name,
      data,
    });
    return res.result;
  } catch (err) {
    console.error('[API] 云函数 ' + name + ' 调用失败:', err);
    return {
      code: -1,
      message: err.errMsg || '网络异常，请重试',
      data: null,
    };
  }
}

// ==================== 用户 ====================

/** 登录 */
function apiLogin() {
  return callCloudFunction(CLOUD_FUNCTIONS.LOGIN);
}

// ==================== 全局设置 ====================

// 缓存设置请求，整个会话内只请求一次
let settingsPromise = null;

/**
 * 获取全局功能开关
 *
 * @param {{fresh?: boolean}} [options]
 *   fresh = true 时绕过会话缓存重新请求（AI 页面准入校验必须用这个：
 *   管理员关掉 AI 后要立刻生效，不能等用户杀进程重进）
 */
function apiGetSettings(options = {}) {
  if (options && options.fresh) {
    const p = callCloudFunction(CLOUD_FUNCTIONS.GET_SETTINGS).then((res) => {
      // 请求成功才刷新缓存，失败不要把坏结果留在缓存里
      if (res && res.code === 0) settingsPromise = Promise.resolve(res);
      return res;
    });
    return p;
  }
  if (!settingsPromise) {
    // 失败结果不进缓存：否则云函数宕机/部署出错的那一次会把
    // 「全 false 的开关」缓存整个会话，用户看到所有入口都不显示（实测踩过）。
    const p = callCloudFunction(CLOUD_FUNCTIONS.GET_SETTINGS).then((res) => {
      if (res && res.code === 0) {
        settingsPromise = Promise.resolve(res);
      } else {
        settingsPromise = null;
      }
      return res;
    });
    settingsPromise = p;
    return p;
  }
  return settingsPromise;
}

// ==================== 猫咪档案 ====================

/** 获取猫咪列表 */
function apiGetCats(params = {}) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_CATS, params);
}

/** 分页获取所有猫咪的已审核发现记录（动态流） */
function apiGetAllRecords(params = {}) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_ALL_RECORDS, params);
}

/** 获取首页轮播头图 */
function apiGetBanners() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_BANNERS);
}

/** 获取文章详情 */
function apiGetArticle(articleId) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_ARTICLE, { articleId });
}

/** 分页获取猫咪的发现记录 */
function apiGetCatRecords(params = {}) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_CAT_RECORDS, params);
}

/** 获取猫咪详情（含记录） */
function apiGetCatDetail(catId) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_CAT_DETAIL, { catId });
}

/** 添加猫咪 */
function apiAddCat(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.ADD_CAT, data);
}

// ==================== 发现记录 ====================

/** 上传发现记录（已有猫咪） */
function apiUploadRecord(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.UPLOAD_RECORD, data);
}

// ==================== 访问统计 ====================

/** 记录小程序访问 */
function apiTrackVisit() {
  return callCloudFunction(CLOUD_FUNCTIONS.TRACK_VISIT);
}

// ==================== 用户信息 ====================

/** 更新用户昵称和头像 */
function apiUpdateUser(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.UPDATE_USER, data);
}

// ==================== 用户统计 ====================

/** 获取用户贡献统计 */
function apiGetUserStats() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_USER_STATS);
}

/** 获取全局统计信息 */
function apiGetStats() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_STATS);
}

// ==================== 管理员 ====================

/** 管理员操作 */
function apiAdminUpdateCat(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.ADMIN_UPDATE_CAT, data);
}

// ==================== 编辑提案 ====================

/** 用户提交编辑提案 */
function apiProposeEdit(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.PROPOSE_EDIT, data);
}

/** 管理员获取待审核编辑 */
function apiGetPendingEdits() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_PENDING_EDITS);
}

/** 猫咪亲人指数评分 */
function apiRateCat(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.RATE_CAT, data);
}

/** 管理猫咪关系（添加/删除） */
function apiUpdateCatRelationship(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.UPDATE_CAT_RELATIONSHIP, data);
}

/** 管理员获取待审核记录 */
function apiGetPendingRecords() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_PENDING_RECORDS);
}

/** 管理员审核记录（通过/拒绝） */
function apiReviewRecord(data) {
  return callCloudFunction(CLOUD_FUNCTIONS.REVIEW_RECORD, data);
}

/** 获取待审核数量（站内角标） */
function apiGetPendingCounts() {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_PENDING_COUNTS);
}

// ==================== 我的提交 ====================

/** 获取当前用户的所有提交记录及审核状态 */
function apiGetMySubmissions(data = {}) {
  return callCloudFunction(CLOUD_FUNCTIONS.GET_MY_SUBMISSIONS, data);
}

module.exports = {
  callCloudFunction,
  apiLogin,
  apiGetSettings,
  apiGetCats,
  apiGetAllRecords,
  apiGetArticle,
  apiGetBanners,
  apiGetCatRecords,
  apiGetCatDetail,
  apiAddCat,
  apiUploadRecord,
  apiGetUserStats,
  apiGetStats,
  apiTrackVisit,
  apiUpdateUser,
  apiAdminUpdateCat,
  apiProposeEdit,
  apiGetPendingEdits,
  apiRateCat,
  apiUpdateCatRelationship,
  apiGetPendingRecords,
  apiReviewRecord,
  apiGetPendingCounts,
  apiGetMySubmissions,
};
