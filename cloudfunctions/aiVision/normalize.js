/**
 * 视觉识别结果的解析与归一化（纯函数，可离线测试）
 *
 * 独立成文件的原因：不依赖 wx-server-sdk，便于 scripts/selftest.js 离线验证。
 */

/** 与小程序 config/index.js 的 CAT_COLORS 保持一致 */
const CAT_COLORS = [
  '橘猫', '橘白', '奶牛', '三花', '黑猫', '白猫', '灰猫',
  '狸花', '狸白', '玳瑁', '雀猫', '简州猫', '其他',
];
const GENDERS = ['male', 'female', 'unknown'];
const AGES = ['kitten', 'adult', 'elderly', 'unknown'];
const CONFIDENCE = ['high', 'medium', 'low'];

/** 从模型输出里抠出 json（容忍 ```json 包裹与前后废话） */
function parseJsonLoose(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(s.slice(start, end + 1));
      } catch (e2) {
        return null;
      }
    }
    return null;
  }
}

function pickEnum(value, allowed, fallback) {
  const v = String(value == null ? '' : value).trim();
  return allowed.includes(v) ? v : fallback;
}

function pickBool(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return null; // 无法判断
}

function pickConfidence(obj, key) {
  const v = obj && obj[key];
  return CONFIDENCE.includes(v) ? v : 'low';
}

/** 字段归一化：任何异常输入都收敛到合法值，绝不抛错 */
function normalize(raw = {}) {
  const f = raw.fields || {};
  const health = f.health || {};
  const conf = raw.confidence || {};
  const reasons = raw.reasons || {};

  return {
    isCat: raw.isCat !== false,
    catCount: Number(raw.catCount || 1),
    fields: {
      color: pickEnum(f.color, CAT_COLORS, '其他'),
      gender: pickEnum(f.gender, GENDERS, 'unknown'),
      age: pickEnum(f.age, AGES, 'unknown'),
      health: {
        sterilized: pickBool(health.sterilized),
        vaccinated: pickBool(health.vaccinated),
      },
    },
    confidence: {
      color: pickConfidence(conf, 'color'),
      gender: pickConfidence(conf, 'gender'),
      age: pickConfidence(conf, 'age'),
      health: pickConfidence(conf, 'health'),
    },
    reasons: {
      color: String(reasons.color || ''),
      health: String(reasons.health || ''),
    },
    notes: String(raw.notes || ''),
  };
}

/** 置信度排序，用于两阶段合并时"谁更可信" */
const CONF_RANK = { low: 1, medium: 2, high: 3 };

/**
 * 两阶段合并：初筛（低精度）与复核（高精度）结果按置信度择优
 *
 * 规则：复核置信度严格更高才覆盖，避免同分时把初筛结果洗掉；
 *      其中 health 是嵌套对象，单独比较 health 字段的置信度。
 *
 * @param {object} base 初筛结果（已 normalize）
 * @param {object} extra 复核结果（已 normalize）
 * @param {string[]} [fields] 需要复核的字段
 * @returns {{merged: object, upgraded: string[]}}
 */
function mergeVision(base, extra, fields = ['color', 'gender', 'age', 'health']) {
  const merged = JSON.parse(JSON.stringify(base));
  const upgraded = [];

  fields.forEach(f => {
    if (!extra || !extra.fields) return;
    const baseRank = CONF_RANK[base.confidence[f]] || 0;
    const extraRank = CONF_RANK[extra.confidence[f]] || 0;
    if (extraRank <= baseRank) return;

    merged.fields[f] = extra.fields[f];
    merged.confidence[f] = extra.confidence[f];
    if (extra.reasons && extra.reasons[f]) merged.reasons[f] = extra.reasons[f];
    upgraded.push(f);
  });

  if (extra && extra.notes) merged.notes = extra.notes;
  return { merged, upgraded };
}

module.exports = {
  CAT_COLORS, GENDERS, AGES, CONFIDENCE, CONF_RANK,
  parseJsonLoose, normalize, pickEnum, pickBool, pickConfidence,
  mergeVision,
};
