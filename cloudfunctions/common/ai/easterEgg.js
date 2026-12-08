/**
 * 猫探长 - 「老吴」彩蛋
 *
 * 用户如果发的是纯猫叫（"老吴老吴""喵嗷""嗷呜"这类学猫吵架的声音），
 * 说明他不是来问问题的，是在跟猫对吼。
 * 这时候不该一本正经地查档案，而是回敬一句猫叫——但仍然是模型生成的，
 * 不能写死一句"老吴老吴"，否则每只猫都一个腔调，彩蛋就没意思了。
 *
 * 判定口径（宁缺毋滥）：
 * - 只有整条消息都由猫叫构成才算，标题是"有没有叫老吴的猫"这种正常提问不会误伤
 * - 超过 40 个字一律不算：真的吵架也不会打这么长
 */

/** 猫吵架 / 炸毛时的叫声词表（长词在前，避免"喵呜"被"喵"截断） */
const CAT_NOISE_TOKENS = [
  '老吴',
  '喵呜',
  '喵嗷',
  '嗷呜',
  '啊呜',
  '咕噜',
  '哈气',
  '嘶嘶',
  '喵喵',
  '喵',
  '嗷',
  '嘶',
];

/** 纯猫叫消息的最大长度（去掉标点后） */
const MAX_NOISE_LENGTH = 40;

/**
 * 去掉空白、标点与符号（含 emoji），只留下文字本体
 * @param {string} text
 * @returns {string}
 */
function normalizeNoise(text) {
  return String(text || '')
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .toLowerCase();
}

/**
 * 判断这条消息是不是纯猫叫
 *
 * 用"逐词剥离"而不是正则匹配：词表以后要继续加叫声，
 * 改数组就够，不用重写正则。
 *
 * @param {string} text 用户输入
 * @returns {boolean}
 */
function isCatNoise(text) {
  const s = normalizeNoise(text);
  if (!s || s.length > MAX_NOISE_LENGTH) return false;

  let rest = s;
  let tokens = 0;
  while (rest) {
    const hit = CAT_NOISE_TOKENS.find(t => rest.startsWith(t));
    // 有一个字对不上就不是纯叫声（比如"老吴在哪"里的"在"）
    if (!hit) return false;
    rest = rest.slice(hit.length);
    tokens += 1;
  }
  return tokens > 0;
}

/**
 * 彩蛋的系统提示词
 *
 * 两种模式共用同一套要求，区别只在"你是谁"：
 * - persona：你就是这只猫，被挑衅了要吼回去
 * - agent：你是猫探长，被逗了也跟着来一句
 *
 * @param {{mode?: 'persona'|'agent', cat?: object}} opts
 * @returns {string}
 */
function buildEasterEggSystem(opts = {}) {
  const { mode = 'agent', cat } = opts;
  const rules = [
    '- 优先用用户刚才用的那个叫声回敬（他说"老吴"，你也"老吴"），可以越喊越急',
    '- 只用猫吵架/炸毛时的叫声回应，像"老吴老吴！""喵嗷——"这样，可以重复、可以破音',
    '- 可以带一两笔姿态描写（炸毛、哈气、尾巴炸开、退半步），但整段不要超过 40 字',
    '- 不要使用人类语言解释，不要回答问题，不要跳出角色，不要说自己是 AI',
  ].join('\n');

  if (mode === 'persona') {
    const name = (cat && cat.cat_name) || '这只校园流浪猫';
    const color = (cat && cat.color) || '';
    return [
      `你现在扮演紫喵园里的校园流浪猫「${name}」${color ? `（${color}）` : ''}。`,
      '用户刚刚在学猫吵架的叫声挑衅你，你不是在回答问题，而是在跟他对吼。',
      '要求：',
      rules,
    ].join('\n');
  }

  return [
    '你是「猫探长」。用户刚刚在用猫吵架的叫声（比如"老吴"）逗你玩，现在是彩蛋时刻。',
    '要求：',
    rules,
    '- 不要提供任何查档案、找猫、看统计的功能说明',
  ].join('\n');
}

module.exports = {
  CAT_NOISE_TOKENS,
  isCatNoise,
  buildEasterEggSystem,
};
