/**
 * 猫探长 - 小程序端 AI 配置
 *
 * 与 cloudfunctions/common/ai/config.js 保持"同名同义"，
 * 但这里只放前端需要的展示类配置（不要放密钥）。
 */

/** 中文置信度标签 */
const CONFIDENCE_LABEL = {
  high: '高',
  medium: '中',
  low: '低',
};

/** 年龄段/性别展示文案（与 config/index.js 保持一致） */
const AGE_LABEL = {
  kitten: '幼猫',
  adult: '成年猫',
  elderly: '老年猫',
  unknown: '年龄未知',
};

const GENDER_LABEL = {
  male: '公猫',
  female: '母猫',
  unknown: '性别未知',
};

/** 单次会话最多保留的历史条数（前端只做展示，真正的裁剪在服务端） */
const HISTORY_LIMIT = 8;

module.exports = {
  CONFIDENCE_LABEL,
  AGE_LABEL,
  GENDER_LABEL,
  HISTORY_LIMIT,
};
