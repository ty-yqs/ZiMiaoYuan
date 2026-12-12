/**
 * 深理猫谱 - 常量定义
 */

/** 页面路径 */
const ROUTES = {
  INDEX: '/pages/index/index',
  FEED: '/pages/feed/feed',
  CAT_LIST: '/pages/cats/list/list',
  CAT_DETAIL: '/pages/cats/detail/detail',
  CAT_RECORDS: '/pages/cats/records/records',
  UPLOAD: '/pages/upload/upload',
  PROFILE: '/pages/profile/profile',
  ADMIN: '/pages/admin/admin',
  STATS: '/pages/stats/stats',
  LOGIN: '/pages/login/login',
  CAT_EDIT: '/pages/cats/edit/edit',
  MY_SUBMISSIONS: '/pages/profile/submissions/submissions',
  SUPPORT: '/pages/profile/support/support',
  ABOUT: '/pages/about/about',
  ARTICLE: '/pages/article/article',
  AI_CHAT: '/pages/ai/chat/chat',
  AI_POSTER: '/pages/ai/poster/poster',
  AI_IDENTIFY: '/pages/ai/identify/identify',
};

/** 存储 Key */
const STORAGE_KEYS = {
  USER_INFO: 'userInfo',
  TOKEN: 'token',
  IMAGE_CACHE_MAP: 'imageCacheMap',
  FEED_OPEN: 'feedOpen',
};

/** 云函数名称 */
const CLOUD_FUNCTIONS = {
  LOGIN: 'login',
  GET_SETTINGS: 'getSettings',
  GET_CATS: 'getCats',
  GET_ALL_RECORDS: 'getAllRecords',
  GET_ARTICLE: 'getArticle',
  GET_BANNERS: 'getBanners',
  GET_CAT_RECORDS: 'getCatRecords',
  GET_CAT_DETAIL: 'getCatDetail',
  ADD_CAT: 'addCat',
  UPLOAD_RECORD: 'uploadRecord',
  ADMIN_UPDATE_CAT: 'adminUpdateCat',
  GET_USER_STATS: 'getUserStats',
  GET_STATS: 'getStats',
  TRACK_VISIT: 'trackVisit',
  UPDATE_USER: 'updateUser',
  PROPOSE_EDIT: 'proposeEdit',
  GET_PENDING_EDITS: 'getPendingEdits',
  RATE_CAT: 'rateCat',
  UPDATE_CAT_RELATIONSHIP: 'updateCatRelationship',
  GET_PENDING_RECORDS: 'getPendingRecords',
  REVIEW_RECORD: 'reviewRecord',
  GET_PENDING_COUNTS: 'getPendingCounts',
  GET_MY_SUBMISSIONS: 'getMySubmissions',
  // ===== 猫探长 AI =====
  AI_GATEWAY: 'aiGateway',
  AI_VISION: 'aiVision',
  AI_AGENT: 'aiAgent',
  AI_TASK_CREATE: 'aiTaskCreate',
  AI_TASK_STATUS: 'aiTaskStatus',
  AI_POSTER_QR: 'aiPosterQr',
  REID_IDENTIFY: 'reidIdentify',
};

/** 猫咪毛色标签颜色映射 */
const COLOR_TAG_MAP = {
  '橘猫': '#F2A65A',
  '橘白': '#F0B878',
  '奶牛': '#4A4A4A',
  '三花': '#E8B4B8',
  '黑猫': '#2C2C2C',
  '白猫': '#E8E8E8',
  '灰猫': '#9B9B9B',
  '狸花': '#8B7355',
  '狸白': '#9B8B7A',
  '玳瑁': '#6B4226',
  '雀猫': '#33312e',
  '简州猫': '#8B7D6B',
  '其他': '#B8B8B8',
};

module.exports = {
  ROUTES,
  STORAGE_KEYS,
  CLOUD_FUNCTIONS,
  COLOR_TAG_MAP,
};
