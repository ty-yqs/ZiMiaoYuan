/**
 * 页面启动参数解析（小程序码 / 普通二维码 / 分享卡片共用）
 *
 * 为什么需要它：
 * 小程序码（wxacode.getUnlimited）不能带 `?id=xxx` 这种 query，
 * 只能塞一个 32 字符以内的 `scene`。扫码进来时页面拿到的不是
 * `options.catId`，而是 `options.scene`——页面如果只读 catId，
 * 就会显示"缺少猫咪ID"。
 *
 * 支持的三种入口：
 *   1. 直接跳转：            ?catId=xxx
 *   2. 小程序码：            ?scene=<URL 编码的内容>
 *   3. 普通二维码（含 URL）：?q=<URL 编码的完整链接>
 *
 * scene 里允许两种写法：
 *   - 纯 ID：        `3cbc26e2...`
 *   - 键值对：       `catId=3cbc26e2...`（以后要带更多参数时不用改页面）
 */

/**
 * 从 scene 字符串里取猫 ID
 * @param {string} raw scene 原文（可能已被 URL 编码）
 * @returns {string}
 */
function parseScene(raw) {
  if (!raw) return '';

  let text = String(raw);
  // 微信给的是 URL 编码后的，解一次；解不开就用原文
  try {
    text = decodeURIComponent(text);
  } catch (e) {
    // 保持原文
  }

  // 键值对形式：catId=xxx&from=poster
  if (text.indexOf('=') >= 0) {
    const pairs = text.split('&');
    for (const p of pairs) {
      const i = p.indexOf('=');
      if (i < 0) continue;
      const k = p.slice(0, i);
      const v = p.slice(i + 1);
      if (k === 'catId' || k === 'id' || k === 'cat') return decodeSafe(v);
    }
    return '';
  }

  // 纯 ID：只接受字母数字下划线，防止把奇怪内容当 ID 去查库
  return /^[A-Za-z0-9_-]{6,64}$/.test(text) ? text : '';
}

/** 再解一次（scene 里套 scene 的情况） */
function decodeSafe(v) {
  try {
    return decodeURIComponent(v);
  } catch (e) {
    return v;
  }
}

/**
 * 从普通二维码的 URL 里取猫 ID
 * @param {string} q 扫码得到的完整 URL（已 URL 编码）
 * @returns {string}
 */
function parseQrUrl(q) {
  if (!q) return '';
  let url = String(q);
  try {
    url = decodeURIComponent(url);
  } catch (e) {
    // 保持原文
  }
  const m = url.match(/[?&](?:catId|id|cat)=([^&#]+)/);
  return m ? decodeSafe(m[1]) : '';
}

/**
 * 统一解析页面启动参数，按优先级取猫 ID
 *
 * 兼容三种常见写法：?catId=（主用）、?id= / ?cat=（早期或手写的跳转）、
 * 以及小程序码的 scene / 普通二维码的 q。
 *
 * @param {object} options 页面 onLoad 收到的参数
 * @param {string} [key] 取哪个参数（默认 catId）
 * @returns {string}
 */
function resolveCatId(options = {}, key = 'catId') {
  return String(
    options[key]
    || options.id
    || options.cat
    || parseScene(options.scene)
    || parseQrUrl(options.q)
    || ''
  );
}

module.exports = { parseScene, parseQrUrl, resolveCatId };
