/**
 * 猫探长 - 轻量 Markdown 解析器（小程序端）
 *
 * 为什么自己写而不引第三方：
 * 1. towxml 这类库体积大，且小程序端没有 DOM，很多能力用不上；
 * 2. 项目已有约定：utils/ 下的工具都自研，npm 产物不进仓库（miniprogram_npm 已 gitignore）；
 * 3. 模型输出用到的语法其实很有限——粗体、列表、代码、引用，够用就行。
 *
 * 输出不是 HTML，而是"结构化块"，由 chat.wxml 用模板渲染：
 * - 不用 rich-text：它对 class / 链接点击支持很差，样式只能写内联；
 * - 用 wxml 模板 + wxss：样式与其它页面统一，链接还能点。
 *
 * 支持的块：p / h1~h3 / ul / ol / quote / code / hr
 * 支持的行内：**粗体** __粗体__ *斜体* _斜体_ `代码` [文字](链接)
 * 明确不支持：表格、图片、嵌套列表（AI 不是排版工具，这些语法的收益很低）
 */

/**
 * 行内解析：把一行文字切成若干片段
 *
 * 顺序很重要：先匹配 ``` 和 **，再匹配单个 *，
 * 否则 "**粗**" 会被当成两个斜体处理。
 *
 * @param {string} text
 * @returns {Array<{t: string, v: string, k: number, url?: string}>}
 */
function parseInline(text) {
  const s = String(text || '');
  const out = [];
  let buf = '';
  let i = 0;

  const flush = () => {
    if (buf) {
      out.push({ t: 'text', v: buf });
      buf = '';
    }
  };

  while (i < s.length) {
    // ---- 行内代码 ----
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i) {
        flush();
        out.push({ t: 'code', v: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // ---- 粗体（** 或 __）----
    if (s.startsWith('**', i) || s.startsWith('__', i)) {
      const mark = s.slice(i, i + 2);
      const end = s.indexOf(mark, i + 2);
      if (end > i + 2) {
        flush();
        // 粗体内部若还有反引号，直接去掉符号保留文字，避免页面上出现裸符号
        out.push({ t: 'bold', v: s.slice(i + 2, end).replace(/`/g, '') });
        i = end + 2;
        continue;
      }
    }

    // ---- 斜体（单个 * 或 _）----
    if ((s[i] === '*' || s[i] === '_') && s[i + 1] !== s[i]) {
      const end = s.indexOf(s[i], i + 1);
      if (end > i + 1) {
        flush();
        out.push({ t: 'italic', v: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // ---- 链接 [文字](地址) ----
    if (s[i] === '[') {
      const close = s.indexOf(']', i + 1);
      if (close > i && s[close + 1] === '(') {
        const paren = s.indexOf(')', close + 2);
        if (paren > close) {
          flush();
          out.push({
            t: 'link',
            v: s.slice(i + 1, close),
            url: s.slice(close + 2, paren).trim(),
          });
          i = paren + 1;
          continue;
        }
      }
    }

    buf += s[i];
    i++;
  }

  flush();

  // 给每个片段编号，wxml 的 wx:key 需要
  return out.map((f, k) => ({ ...f, k }));
}

/** 有序列表项的行首标记：1. / 1) */
const OL_RE = /^\s*(\d+)[.)]\s+(.*)$/;
/** 无序列表项的行首标记：- / * / + */
const UL_RE = /^\s*[-*+]\s+(.*)$/;
/** 标题：1~4 个 # */
const H_RE = /^\s*(#{1,4})\s+(.*)$/;
/** 代码块围栏 */
const FENCE_RE = /^\s*```/;
/** 引用 */
const QUOTE_RE = /^\s*>/;
/** 分割线 */
const HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;

/**
 * 解析整段 Markdown
 *
 * @param {string} text 模型返回的原文
 * @returns {Array<object>} 块数组，每块带 k（序号）
 */
function parseMarkdown(text) {
  const src = String(text || '');
  if (!src.trim()) return [];

  const lines = src.split(/\r?\n/);
  const blocks = [];
  let i = 0;

  /** 入栈，自动补序号 */
  const push = (b) => {
    blocks.push({ ...b, k: blocks.length });
  };

  /** 当前行是否是"块级标记行"（段落扫描时遇到就停下） */
  const isBlockStart = (ln) =>
    FENCE_RE.test(ln) || H_RE.test(ln) || QUOTE_RE.test(ln)
    || UL_RE.test(ln) || OL_RE.test(ln) || HR_RE.test(ln);

  while (i < lines.length) {
    const line = lines[i];

    // ---- 代码块：整体吃掉，内部不再解析 ----
    if (FENCE_RE.test(line)) {
      const lang = line.trim().slice(3).trim();
      const buf = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过结束围栏
      push({ type: 'code', lang, code: buf.join('\n') });
      continue;
    }

    // ---- 空行：块分隔符 ----
    if (!line.trim()) {
      i++;
      continue;
    }

    // ---- 分割线 ----
    if (HR_RE.test(line)) {
      push({ type: 'hr' });
      i++;
      continue;
    }

    // ---- 标题 ----
    const h = line.match(H_RE);
    if (h) {
      // 小程序里 h4 和正文几乎没差别，统一收到 h3
      const level = Math.min(h[1].length, 3);
      push({ type: 'h' + level, inlines: parseInline(h[2]) });
      i++;
      continue;
    }

    // ---- 引用：连续的 > 行合为一段 ----
    if (QUOTE_RE.test(line)) {
      const buf = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      push({ type: 'quote', inlines: parseInline(buf.join(' ')) });
      continue;
    }

    // ---- 无序列表 ----
    if (UL_RE.test(line)) {
      const items = [];
      while (i < lines.length && UL_RE.test(lines[i])) {
        const m = lines[i].match(UL_RE);
        items.push({ k: items.length, inlines: parseInline(m[1]) });
        i++;
      }
      push({ type: 'ul', items });
      continue;
    }

    // ---- 有序列表 ----
    if (OL_RE.test(line)) {
      const items = [];
      let start = 1;
      while (i < lines.length && OL_RE.test(lines[i])) {
        const m = lines[i].match(OL_RE);
        if (!items.length) start = Number(m[1]) || 1;
        items.push({ k: items.length, inlines: parseInline(m[2]) });
        i++;
      }
      push({ type: 'ol', start, items });
      continue;
    }

    // ---- 段落：连续普通行合并成一段 ----
    const buf = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      buf.push(lines[i].trim());
      i++;
    }
    if (buf.length) {
      push({ type: 'p', inlines: parseInline(buf.join(' ')) });
    }
  }

  return blocks;
}

module.exports = { parseMarkdown, parseInline };
