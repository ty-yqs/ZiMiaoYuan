/**
 * 猫探长 - 输出净化
 *
 * 模型偶尔会把工具返回的内部字段原样复述出来——`catId`、`withId`
 * 这类 32 位十六进制串出现在回答里，用户看到的就是一串无意义的乱码。
 * 提示词里已经明令禁止，但提示词不是编译器，这里做最后一道过滤。
 *
 * 设计原则：宁可少删，也不要删出病句。
 * - 只处理 32 位十六进制（本项目 `_id` 的格式），其它文本一律不碰
 * - 没有命中就直接返回原串，零开销
 * - 连"档案编号：xxx"这种引导词一起删，避免留下"档案 ，"这样的残句
 */

/** 兜底判空用：不带 g，避免 lastIndex 在多次调用间累积 */
const HAS_ID = /[0-9a-f]{32}/i;

/**
 * 去掉回答里泄漏的内部标识
 * @param {string} text 模型返回的正文
 * @returns {string} 清理后的正文
 */
function stripInternalIds(text) {
  const s = String(text || '');
  if (!HAS_ID.test(s)) return s;

  return s
    // 1) 标签和 ID 紧挨着时，连标签一起删：
    //    「档案编号：xxx」「ID: xxx」「catId=xxx」
    //    注意这里不含单独的「档案」——它本身是正常词（"档案里没有这项"）
    .replace(/(?:档案编号|编号|ID|id|catId|withId|cat_id|_id)\s*[:：=]?\s*[0-9a-f]{32}\b/gi, '')
    // 2) 剩下的裸 ID
    .replace(/\b[0-9a-f]{32}\b/gi, '')
    // 3) 收拾残留：空括号、重复标点、行首标点、连续空格
    .replace(/[（(]\s*[)）]/g, '')
    .replace(/[，,]{2,}/g, '，')
    .replace(/^[，,、；：\s]+/gm, '')
    // 行尾也不会留下孤零零的逗号/顿号（句号是正常结尾，不能删）
    .replace(/[，,、；：]+$/gm, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([，。、；：！？])/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+$/gm, '')
    .trim();
}

/**
 * 思考过程里的"规则复述"特征词
 *
 * 模型会把系统提示当成上下文，推理到末尾常常顺势复述一遍规矩：
 * 「注意不要写 catId。回答简体中文，简洁，不用表格。」
 * 这类内容对用户没有任何信息量，但会佔掉半个折叠框。
 */
/** 出现任意一个就基本可以断定是规则复述 */
const STRONG_ECHO = ['catId', 'withId', 'cat_id', '内部标识', 'Markdown'];

/** 单个出现不算（正常的推理里也会说"简洁"），同时命中 2 个以上才算 */
const WEAK_ECHO = ['简体中文', '表格', '简洁', '不要写', '别写', '一律不写', '不要说'];

/**
 * 从思考过程里剔掉规则复述
 *
 * 按空行分段处理：一段里只要命中了强特征、或命中 2 个以上弱特征，
 * 就判定这段是"背规则"而不是"在推理"，整段丢掉。
 *
 * 保守是有意的——推理过程本身有价值，宁可漏删也不要误删。
 *
 * @param {string} text reasoning_content
 * @returns {string} 清理后的思考过程
 */
function stripReasoningNoise(text) {
  const s = String(text || '');
  if (!s.trim()) return s;

  const strongHit = STRONG_ECHO.some((w) => s.includes(w));
  const weakHit = WEAK_ECHO.filter((w) => s.includes(w)).length;
  // 整段都没嫌疑：原样返回，不做任何拆分
  if (!strongHit && weakHit < 2) return s;

  const kept = s
    .split(/\n\s*\n/)
    .filter((para) => {
      const t = para.trim();
      if (!t) return false;
      if (STRONG_ECHO.some((w) => t.includes(w))) return false;
      return WEAK_ECHO.filter((w) => t.includes(w)).length < 2;
    })
    .join('\n\n')
    .trim();

  // 全被删光时给一句兜底，前端靠它判断"有没有思考过程可显示"
  return kept || '（已略去规则复述）';
}

module.exports = { stripInternalIds, stripReasoningNoise };
