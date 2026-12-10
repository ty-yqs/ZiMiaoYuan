/**
 * AI 页面准入校验
 *
 * 所有 AI 页面（猫探长对话、领养海报）在渲染任何内容之前都要先过这一关：
 * - 校验期间只能显示「加载中」，不能露出任何与 AI 相关的标题、气泡、按钮
 * - 管理员关掉 AI 后要立刻生效，所以这里强制走 fresh 请求，不吃会话缓存
 *
 * 为什么不能在页面里各自写一遍：
 * 两个页面的判断口径必须一致（均为"明确返回 false 才拦截"），
 * 复制两份早晚会漂移。
 */

const { apiGetSettings } = require('./api');
const { ROUTES } = require('./constants');

/** 校验期间的导航栏标题（页面 JSON 里配的标题都是 AI 相关的，要先盖掉） */
const LOADING_TITLE = '加载中';

/**
 * 把导航栏标题临时改成「加载中」
 * 页面 onLoad 第一件事就调用它，避免标题栏先露出「猫探长」「领养海报」
 */
function markAiPageLoading() {
  wx.setNavigationBarTitle({ title: LOADING_TITLE });
}

/**
 * 校验 AI 功能是否开放
 *
 * 只有后台明确返回 aiOpen === false 才拦截；
 * 网络异常时放行，由云函数侧自己的开关做最后一道兜底，
 * 避免一次抖动把用户永久卡在加载页。
 *
 * @returns {Promise<boolean>} 是否允许进入 AI 页面
 */
async function checkAiOpen() {
  try {
    const res = await apiGetSettings({ fresh: true });
    if (res && res.code === 0 && res.data && res.data.aiOpen === false) return false;
    return true;
  } catch (err) {
    console.warn('[aiGate] AI 开关校验失败，按允许处理:', err);
    return true;
  }
}

/**
 * AI 被关闭时的统一善后：提示 + 退出当前页
 *
 * 直接分享/扫码进来时页面栈只有一页，navigateBack 无处可回，
 * 这时退回首页，否则用户会一直停在「加载中」。
 */
function leaveAiPage() {
  wx.showToast({ title: 'AI 功能已关闭', icon: 'none' });
  setTimeout(() => {
    const stack = getCurrentPages ? getCurrentPages() : [];
    if (stack.length > 1) {
      wx.navigateBack({ delta: 1 });
    } else {
      wx.reLaunch({ url: ROUTES.INDEX });
    }
  }, 800);
}

module.exports = {
  LOADING_TITLE,
  markAiPageLoading,
  checkAiOpen,
  leaveAiPage,
};
