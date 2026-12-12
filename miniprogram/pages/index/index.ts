/**
 * 首页 — 紫喵园
 *
 * 包含：
 * 1. 轮播头图
 * 2. 今日猫咪推荐
 * 3. 快捷入口
 */
import { apiGetCats, apiGetBanners, apiGetSettings } from '../../utils/api';
import { ROUTES } from '../../utils/constants';
import { getCachedImageUrls } from '../../utils/imageCache';
import { setCachedFeedOpen } from '../../utils/feedGate';
import { SHARE_TITLE, resolveShareImage } from '../../utils/share';

const app = getApp<IAppOption>();

// 5 个 tab 页，跳转时需用 switchTab
const TAB_ROUTES = [ROUTES.INDEX, ROUTES.FEED, ROUTES.CAT_LIST, ROUTES.PROFILE, ROUTES.STATS];

// 快捷入口的视觉映射：只影响图标与配色，不影响入口是否出现
const ENTRY_STYLE: Record<string, { iconSrc: string; tone: string }> = {
  [ROUTES.STATS]: { iconSrc: '/images/icons/soft/quick-stats.png', tone: 'lilac' },
  [ROUTES.AI_CHAT]: { iconSrc: '/images/icons/soft/quick-ai.png', tone: 'sage' },
  [ROUTES.AI_IDENTIFY]: { iconSrc: '/images/icons/soft/quick-reid.png', tone: 'blue' },
  [ROUTES.UPLOAD]: { iconSrc: '/images/icons/soft/quick-upload.png', tone: 'blush' },
};

function entry(label: string, url: string) {
  return { label, url, ...(ENTRY_STYLE[url] || { iconSrc: ENTRY_STYLE[ROUTES.STATS].iconSrc, tone: 'lilac' }) };
}

Page({
  data: {
    // 当前用户头像（已解析为本地路径；没有则显示默认头像）
    userAvatar: '',

    // 分享卡片图片（与「支持我们」页共用）
    shareImage: '',

    // 轮播头图（已解析为本地/临时路径）
    banners: [] as { _id: string; src: string; link: string }[],
    // 头图加载中（显示占位，避免加载完成后内容下移）
    bannersLoading: true,

    // 推荐猫咪
    featuredCats: [] as ICat[],
    loading: true,
    error: '',
    showPoster: true,

    // 问候语按时间切换
    greeting: '早安',

    // 快捷入口（发现新猫入口受全局开关控制，加载设置后动态插入）
    // AI 总开关关闭时，猫探长入口整块消失（默认先不显示，等设置回来再决定）
    aiOpen: false,
    quickEntries: [entry('数据统计', ROUTES.STATS)],
  },

  onLoad() {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    this.updateGreeting();
    this.loadFeaturedCats();
    this.loadBanners();
    this.loadSettings();
    this.loadUserAvatar();
    this.loadShareImage();
  },

  /** 解析分享卡片图片 */
  async loadShareImage() {
    const src = await resolveShareImage();
    if (src) this.setData({ shareImage: src });
  },

  /** 按当前时间切换问候语 */
  updateGreeting() {
    const hour = new Date().getHours();
    let greeting = '晚上好';
    if (hour >= 5 && hour < 11) greeting = '早安';
    else if (hour >= 11 && hour < 13) greeting = '午安';
    else if (hour >= 13 && hour < 18) greeting = '午后好';
    this.setData({ greeting });
  },

  onShow() {
    const tabBar = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tabBar && tabBar.data.selected !== 0) {
      tabBar.setData({ selected: 0 });
    }
    this.loadUserAvatar();
  },

  /** 首页右上角显示用户头像；没有头像就用默认头像 */
  loadUserAvatar() {
    const cached = wx.getStorageSync('userInfo') as IUser | undefined;
    const user = app.globalData.userInfo || cached;
    const avatar = (user && user.avatar) || '';
    // 微信 image 组件可直接加载 cloud:// 文件 ID；加载失败时由 onAvatarError 回退默认头像
    if (avatar !== this.data.userAvatar) {
      this.setData({ userAvatar: avatar });
    }
  },

  /** 头像加载失败时回退到默认头像 */
  onAvatarError() {
    this.setData({ userAvatar: '' });
  },

  /** 加载推荐猫咪（随机推荐2只，仅首次进入时加载） */
  async loadFeaturedCats() {
    this.setData({ loading: true, error: '' });

    // 获取所有已审核猫咪（校园猫数量有限，全量拉取再随机取2只）
    const res = await apiGetCats({ page: 1, pageSize: 50 });

    if (res.code === 0) {
      const cats = (res.data.cats || []).filter(
        (c: ICat) => !c.adopted && !c.passedAway && !c.missing
      );
      // Fisher-Yates 洗牌后取前 2 只
      for (let i = cats.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [cats[i], cats[j]] = [cats[j], cats[i]];
      }
      this.setData({
        featuredCats: cats.slice(0, 2),
        loading: false,
      });
    } else {
      this.setData({
        error: res.message || '加载失败',
        loading: false,
      });
    }
  },

  /** 加载功能开关，控制「发现新猫」快捷入口是否显示 */
  async loadSettings() {
    // 用 fresh 请求：管理员关掉 AI 后，「猫探长」入口要立刻消失，
    // 不能因为会话缓存还留在首页上被人点到
    const res = await apiGetSettings({ fresh: true });
    if (res.code === 0 && res.data) {
      const aiOpen = res.data.aiOpen !== false;
      const base = [entry('数据统计', ROUTES.STATS)];
      let quickEntries = aiOpen ? [entry('猫探长', ROUTES.AI_CHAT), ...base] : base;
      // 拍照识猫：只有「开关打开 + 索引已就绪」才露出入口，
      // 否则点了也是「正在准备中」，不如先不显示
      const reidOpen = res.data.reidOpen === true && res.data.reidReady === true;
      if (reidOpen) {
        quickEntries = [entry('拍照识猫', ROUTES.AI_IDENTIFY), ...quickEntries];
      }
      if (res.data.uploadOpen === true) {
        quickEntries = [entry('发现新猫', ROUTES.UPLOAD), ...quickEntries];
      }
      this.setData({ aiOpen, quickEntries });

      // 每次进入首页时确认一次动态开关，并写入本地；后续 tab 页只读缓存
      const feedOpen = res.data.feedOpen === true;
      setCachedFeedOpen(feedOpen);
      if (typeof this.getTabBar === 'function' && this.getTabBar()) {
        this.getTabBar().setData({ feedOpen });
      }
    }
  },

  /** 加载轮播头图（仅取启用项，解析 cloud:// 图片为本地路径） */
  async loadBanners() {
    // 首次加载（尚无头图）时显示占位；下拉刷新时保留已有头图，避免闪烁
    if (this.data.banners.length === 0) {
      this.setData({ bannersLoading: true });
    }
    try {
      const res = await apiGetBanners();
      if (res.code !== 0 || !Array.isArray(res.data)) return;

      const list: any[] = res.data;
      const fileIds = list.map((b) => b.image).filter(Boolean);
      const urls = await getCachedImageUrls(fileIds);

      this.setData({
        banners: list.map((b, i) => ({ _id: b._id, src: urls[i] || '', link: b.link || '' })),
      });
    } finally {
      this.setData({ bannersLoading: false });
    }
  },

  /** 查看全部猫咪 */
  onTapAllCats() {
    wx.switchTab({ url: ROUTES.CAT_LIST });
  },

  /** 头像入口：去个人中心 */
  onTapProfile() {
    wx.switchTab({ url: ROUTES.PROFILE });
  },

  /** 页面跳转：外部网页用 openOfficialAccountArticle 打开公众号文章，tab 页用 switchTab，其余 navigateTo */
  navigate(url: string) {
    if (!url) return;
    if (/^https?:\/\//i.test(url)) {
      if (typeof (wx as any).openOfficialAccountArticle === 'function') {
        (wx as any).openOfficialAccountArticle({
          url,
          fail: () => {
            wx.setClipboardData({ data: url });
            wx.showToast({ title: '打开失败，链接已复制', icon: 'none' });
          },
        });
      } else {
        wx.setClipboardData({ data: url });
        wx.showToast({ title: '当前微信版本过低，无法打开', icon: 'none' });
      }
      return;
    }
    if (TAB_ROUTES.includes(url)) {
      wx.switchTab({ url });
    } else {
      wx.navigateTo({ url });
    }
  },

  /** 跳转快捷入口 */
  onTapEntry(e: WechatMiniprogram.TouchEvent) {
    const { url } = e.currentTarget.dataset;
    this.navigate(url);
  },

  /** 点击头图跳转（未配置 link 则不跳） */
  onTapBanner(e: WechatMiniprogram.TouchEvent) {
    const { link } = e.currentTarget.dataset;
    if (link) {
      this.navigate(link);
    }
  },

  /** 下拉刷新 */
  async onPullDownRefresh() {
    await Promise.all([this.loadFeaturedCats(), this.loadBanners()]);
    wx.stopPullDownRefresh();
  },

  /** 关闭科普弹窗 */
  onClosePoster() {
    this.setData({ showPoster: false });
  },

  /** 阻止冒泡 */
  noop() {},

  onShareAppMessage() {
    const share: any = {
      title: SHARE_TITLE,
      path: '/pages/index/index',
    };
    if (this.data.shareImage) {
      share.imageUrl = this.data.shareImage;
    }
    return share;
  },
});
