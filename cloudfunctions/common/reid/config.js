/**
 * 拍照识猫（Re-ID）- 公共配置（单一真源）
 *
 * 本文件位于 cloudfunctions/common/reid/，由 deploy/reid/scripts/sync-reid-common.js
 * 复制到 reidIdentify / reidAdmin 的 lib/ 目录。改真源后必须重新同步再部署。
 *
 * 这里的每个「版本契约」字段都会同时写进 reid_index_meta/active：
 * 线上只认那一份文档，模型/检测器/索引/阈值必须一起切换。
 */

/** 集合名（统一 reid_ 前缀，与现有 ai_* 分开） */
const COLLECTIONS = {
  PHOTOS: 'reid_photos',
  EMBEDDINGS: 'reid_embeddings',
  MODELS: 'reid_models',
  META: 'reid_index_meta',
  TASKS: 'reid_tasks',
  QUERIES: 'reid_queries',
  FEEDBACK: 'reid_feedback',
  WORKERS: 'reid_workers',
  SYNC_STATE: 'reid_sync_state',
  // 历史遗留：reid_usage 曾用于「每人每天 30 次」限流，限额已取消。
  // 集合保留不删（里面是历史计数，删了对账没意义也没收益），但代码不再读写。
  TRAIN_RUNS: 'reid_train_runs',
};

const META_ID = 'active';

/**
 * 「一个可用的识猫索引」必须齐备的 meta 字段（唯一真源）
 *
 * db.isReady / getSettings.reidReady / engine.readMeta 三处必须共用这一份，
 * 否则会出现「前端入口已开、调用却报 NOT_READY」这类自相矛盾。
 */
const READY_FIELDS = ['modelFileId', 'detectorFileId', 'packFileId'];

const SYNC_STATE_ID = 'state';
const SETTINGS_ID = 'global';

/** 默认版本契约（没有 meta 时仅用于建索引，不会被线上读取） */
const DEFAULTS = {
  // 检测器
  detectorFormat: 'yolox',      // 'yolox' | 'yolov8'
  detectorInputSize: 416,
  detectorConf: 0.35,
  nmsIou: 0.45,
  cropMargin: 0.10,

  // Re-ID
  dim: 512,
  inputSize: 320,
  mean: [0.485, 0.456, 0.406],
  std: [0.229, 0.224, 0.225],
  colorOrder: 'RGB',

  // 打分 / 拒识
  blendMaxCentroid: 0.8,
  tauAbs: 0.62,
  tauMargin: 0.05,
  tauHigh: 0.72,
};

/**
 * 硬限制
 *
 * 注意：这里**没有**「每人每天识别次数」了。
 * 识猫跑在云函数 CPU 上、边际成本≈0，限额只会拦住正常用户而挡不住真要刷的人；
 * 滥用防护改由「必须登录 + 全局 AI 开关可随时关闭」承担。
 */
const LIMITS = {
  maxImageBytes: 2 * 1024 * 1024,      // 查询图 ≤ 2MB
  minImageBytes: 1024,                 // 太小多半是坏图
  maxDetections: 5,                    // 单图最多返回几个框
  minBoxArea: 0.05,                    // 框面积 < 5% 视为「猫太小」
  topK: 3,
  queryTtlMs: 7 * 24 * 3600 * 1000,    // 查询日志 7 天 TTL
};

/** 业务错误码（前端据此给话术，不暴露堆栈） */
const ERROR_CODES = {
  NOT_READY: 'REID_NOT_READY',
  CLOSED: 'REID_CLOSED',
  NO_LOGIN: 'NO_LOGIN',
  BAD_IMAGE: 'BAD_IMAGE',
  TOO_LARGE: 'TOO_LARGE',
  NO_CAT: 'NO_CAT',
  NEED_CHOICE: 'NEED_CHOICE',
  BAD_BOX: 'BAD_BOX',
  TIMEOUT: 'TIMEOUT',
  UNAVAILABLE: 'UNAVAILABLE',
  FORBIDDEN: 'FORBIDDEN',
};

/** 清洗结果枚举（写进 reid_photos.quality） */
const QUALITY = {
  OK: 'ok',
  MULTI_CAT: 'multi_cat',
  AMBIGUOUS: 'ambiguous',
  NO_CAT: 'no_cat',
  TOO_SMALL: 'too_small',
  LOW_QUALITY: 'low_quality',
};

/** 复核状态 */
const REVIEW = {
  PENDING: 'pending',
  APPROVED: 'approved',
  EXCLUDED: 'excluded',
  PROVISIONAL: 'provisional',
};

/** 任务类型与优先级（数值越大越先） */
const TASK_TYPES = ['detect_photos', 'embed_photos', 'build_index', 'train', 'cleanup'];
const TASK_PRIORITY = {
  embed_photos: 100,
  detect_photos: 90,
  build_index: 50,
  train: 10,
  cleanup: 1,
};

/** COCO 里 cat 的类别下标（YOLO 系列通用） */
const COCO_CAT_CLASS = 15;

/** 训练排队的默认显存门槛：不够就回队重试，不算失败 */
const TRAIN_MIN_FREE_MB = Number(process.env.REID_TRAIN_MIN_MEM_MB || 8000);

/** 各集合的 TTL 字段（cleanup 用） */
const TTL_FIELDS = {
  [COLLECTIONS.QUERIES]: 'expireAt',
};

module.exports = {
  READY_FIELDS,
  COLLECTIONS,
  META_ID,
  SYNC_STATE_ID,
  SETTINGS_ID,
  DEFAULTS,
  LIMITS,
  ERROR_CODES,
  QUALITY,
  REVIEW,
  TASK_TYPES,
  TASK_PRIORITY,
  COCO_CAT_CLASS,
  TRAIN_MIN_FREE_MB,
  TTL_FIELDS,
};
