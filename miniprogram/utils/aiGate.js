/**
 * AI 页面准入校验
 *
 * 所有 AI 页面（猫探长对话、领养海报）在渲染任何内容之前都要先过这一关：
 * - 校验期间只能显示「加载中」，不能露出任何与 AI 相关的标题、气泡、按钮
 * - 只有后台明确返回 aiOpen === true 才放行；接口异常、字段缺失一律按未开放处理
 * - 校验必须走 fresh 请求，管理员关掉 AI 后立刻生效，不吃会话缓存
 */

const { apiGetSettings } = require('./api');
const { ROUTES } = require('./constants');

/** 校验期间的导航栏标题（页面 JSON 里配的标题都是 AI 相关的，要先盖掉） */
const LOADING_TITLE = '加载中';

/** 防止一次失败触发两次退出（onLoad / onShow 可能先后进入） */
let leaving = false;

/**
 * 把导航栏标题临时改成「加载中」
 * 页面 onLoad 第一件事就调用它，避免标题栏先露出「猫探长」「领养海报」
 */
function markAiPageLoading() {
  leaving = false;
  wx.setNavigationBarTitle({ title: LOADING_TITLE });
}

/**
 * 校验 AI 功能是否开放
 *
 * 注意这里是 fail-closed：
 * - 只有 code === 0 且 aiOpen === true 才允许进入
 * - 请求异常 / 返回结构不完整都按未开放处理
 * 这样即使设置接口抖动，也不会把 AI 页面放进去。
 *
 * @returns {Promise<{allowed: boolean, reason: 'closed'|'unknown'|''}>}
 */
async function checkAiOpen() {
  try {
    const res = await apiGetSettings({ fresh: true });
    if (res && res.code === 0 && res.data) {
      if (res.data.aiOpen === true) return { allowed: true, reason: '' };
      return { allowed: false, reason: 'closed' };
    }
    return { allowed: false, reason: 'unknown' };
  } catch (err) {
    console.warn('[aiGate] AI 开关校验失败，按未开放处理:', err);
    return { allowed: false, reason: 'unknown' };
  }
}

/**
 * AI 被关闭时的统一善后：提示 + 退出当前页
 *
 * 直接分享/扫码进来时页面栈只有一页，navigateBack 无处可回，
 * 这时退回首页，否则用户会一直停在「加载中」。
 *
 * @param {'closed'|'unknown'} reason
 */
function leaveAiPage(reason = 'closed') {
  if (leaving) return;
  leaving = true;

  const unknown = reason === 'unknown';

  const exit = () => {
    const stack = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
    if (stack.length > 1) {
      wx.navigateBack({
        delta: 1,
        fail: () => wx.reLaunch({ url: ROUTES.INDEX }),
      });
    } else {
      wx.reLaunch({ url: ROUTES.INDEX });
    }
  };

  wx.showModal({
    title: unknown ? '暂时无法进入' : 'AI 功能未开放',
    content: unknown
      ? '暂时无法确认 AI 功能状态，请检查网络后再试。'
      : '管理员暂未开放 AI 功能，请稍后再来。',
    showCancel: false,
    confirmText: '知道了',
    confirmColor: '#6B5A7A',
    success: exit,
    fail: exit,
  });
}

module.exports = {
  LOADING_TITLE,
  markAiPageLoading,
  checkAiOpen,
  leaveAiPage,
};
