/**
 * 猫探长 - 把识别结果翻译成表单补丁
 *
 * 单独抽出来是为了能测：这段映射决定"用户看到的表单填成什么样"，
 * 而它最容易出的错是静默覆盖——比如把用户手选的毛色改成「其他」。
 */

/** 置信度中文标签 */
const CONF_LABEL = { high: '高', medium: '中', low: '低' };

/** 毛色枚举里的兜底值，等同于"没识别出来" */
const UNKNOWN_COLOR = '其他';
/** 性别/年龄枚举里的兜底值 */
const UNKNOWN = 'unknown';

/**
 * @param {object} data aiVision 的返回（含 fields / confidence / reasons / notes）
 * @param {object} [current] 当前表单值（保留参数以兼容调用方；描述已不再自动填）
 * @returns {object} 可直接交给 setData 的补丁
 */
function buildPrefillPatch(data, current = {}) {
  const d = data || {};
  const f = d.fields || {};
  const conf = d.confidence || {};
  const reasons = d.reasons || {};
  const label = k => CONF_LABEL[conf[k]] || '低';

  const patch = {
    aiApplied: true,
    aiDup: d.duplicate || null,
    aiHint: {
      color: `毛色「${f.color || '未知'}」·置信度${label('color')}`,
      gender: `性别·置信度${label('gender')}`,
      age: `年龄·置信度${label('age')}`,
      health: `健康·置信度${label('health')}`,
      healthReason: reasons.health || '',
    },
  };

  // 只填有把握的字段：
  // 1) 兜底值（未知/其他）不算判断，不填；
  // 2) 置信度 low 的也不填——实测毛色 low 时错误率明显更高，
  //    填错了用户往往不会改，宁可在提示里写出来让他自己选。
  const sure = k => conf[k] !== 'low';

  if (f.color && f.color !== UNKNOWN_COLOR && sure('color')) patch.color = f.color;
  if (f.gender && f.gender !== UNKNOWN && sure('gender')) patch.gender = f.gender;
  if (f.age && f.age !== UNKNOWN && sure('age')) patch.age = f.age;

  const health = f.health || {};
  if (health.sterilized === true || health.sterilized === false) {
    patch['health.sterilized'] = health.sterilized;
  }
  if (health.vaccinated === true || health.vaccinated === false) {
    patch['health.vaccinated'] = health.vaccinated;
  }

  // 刻意**不自动填写「猫咪情况描述」**：
  // 这一栏是用户自己的观察和语气（"它今天主动蹭我了"这种），
  // 用模型生成的话术去填，会让人以为是自己写过又忘了，也会让描述千篇一律。
  // 所以 AI 的 notes 一律不落到表单，这一栏永远留空给用户自己写。

  // 低置信度字段，提示用户核对
  const lowFields = [];
  if (conf.color === 'low') lowFields.push('毛色');
  if (conf.gender === 'low') lowFields.push('性别');
  if (conf.age === 'low') lowFields.push('年龄');
  patch.lowFields = lowFields;

  return patch;
}

module.exports = { buildPrefillPatch, CONF_LABEL, UNKNOWN_COLOR };
