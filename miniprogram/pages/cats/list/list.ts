/**
 * 猫咪档案列表页
 *
 * 功能：查看所有猫咪，支持搜索和筛选
 */
import { apiGetCats, apiGetSettings } from '../../../utils/api';
const config = require('../../../config/index');

Page({
  data: {
    cats: [] as ICat[],
    total: 0,
    loading: false,
    hasMore: true,
    error: '',

    // 筛选
    searchKeyword: '',
    filterColor: '',
    filterGender: '',
    filterAge: '',
    filterCount: 0,

    // 筛选底部弹层
    showFilterSheet: false,
    tempColor: '',
    tempGender: '',
    tempAge: '',

    // 排序
    sortByRating: false,
    sortOrder: 'desc' as 'desc' | 'asc',

    // 筛选选项
    colorOptions: [
      { text: '全部毛色', value: '' },
      ...config.CAT_COLORS.map(c => ({ text: c, value: c })),
    ],
    genderOptions: [
      { text: '全部性别', value: '' },
      ...config.GENDER_OPTIONS.map(g => ({ text: g.label, value: g.value })),
    ],
    ageOptions: [
      { text: '全部年龄', value: '' },
      ...config.AGE_OPTIONS.map(a => ({ text: a.label, value: a.value })),
    ],

    // 分页
    page: 1,

    // 是否显示「发现新猫」入口（受全局开关控制，默认关闭）
    uploadOpen: false,
  },

  onLoad() {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    this.loadCats(true);
    this.loadSettings();
  },

  /** 加载功能开关，控制「发现新猫」按钮是否显示 */
  async loadSettings() {
    const res = await apiGetSettings();
    if (res.code === 0 && res.data) {
      this.setData({ uploadOpen: res.data.uploadOpen === true });
    }
  },

  onShow() {
    const tabBar = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tabBar && tabBar.data.selected !== 1) {
      tabBar.setData({ selected: 1 });
    }
  },

  /** 加载猫咪列表 */
  async loadCats(reset: boolean = false) {
    if (this.data.loading) return;

    const page = reset ? 1 : this.data.page;

    this.setData({ loading: true, error: '' });

    const res = await apiGetCats({
      keyword: this.data.searchKeyword,
      page,
      pageSize: config.PAGE_SIZE,
      color: this.data.filterColor,
      gender: this.data.filterGender,
      age: this.data.filterAge,
      sortBy: this.data.sortByRating ? 'ratingAvg' : 'createTime',
      sortOrder: this.data.sortOrder,
    });

    if (res.code === 0) {
      const { cats, total } = res.data;
      this.setData({
        cats: reset ? cats : [...this.data.cats, ...cats],
        total,
        page: page + 1,
        hasMore: (reset ? cats : [...this.data.cats, ...cats]).length < total,
        loading: false,
      });
    } else {
      this.setData({
        error: res.message || '加载失败，请重试',
        loading: false,
      });
    }
  },

  /** 搜索 */
  onSearch(e: WechatMiniprogram.CustomEvent) {
    this.setData({ searchKeyword: (e.detail as unknown as string) || '' });
    this.loadCats(true);
  },

  /** 打开筛选弹层，先把当前条件复制到临时值 */
  openFilter() {
    this.setData({
      showFilterSheet: true,
      tempColor: this.data.filterColor,
      tempGender: this.data.filterGender,
      tempAge: this.data.filterAge,
    });
  },

  closeFilter() {
    this.setData({ showFilterSheet: false });
  },

  /** 弹层内选择筛选项（不立即请求） */
  onSheetSelect(e: WechatMiniprogram.TouchEvent) {
    const { type, value } = e.currentTarget.dataset as { type: string; value: string };
    const key = type === 'color' ? 'tempColor' : type === 'gender' ? 'tempGender' : 'tempAge';
    this.setData({ [key]: value || '' } as any);
  },

  /** 重置弹层内临时筛选 */
  resetFilter() {
    this.setData({ tempColor: '', tempGender: '', tempAge: '' });
  },

  /** 应用筛选 */
  applyFilter() {
    const { tempColor, tempGender, tempAge } = this.data;
    const filterCount = (tempColor ? 1 : 0) + (tempGender ? 1 : 0) + (tempAge ? 1 : 0);
    this.setData({
      filterColor: tempColor,
      filterGender: tempGender,
      filterAge: tempAge,
      filterCount,
      showFilterSheet: false,
    });
    this.loadCats(true);
  },

  /** 切换亲人指数排序：默认 → 从高到低 → 从低到高 → 默认 */
  onToggleSort() {
    const { sortByRating, sortOrder } = this.data;
    if (!sortByRating) {
      // 默认 → 亲人指数从高到低
      this.setData({ sortByRating: true, sortOrder: 'desc' });
    } else if (sortOrder === 'desc') {
      // 从高到低 → 从低到高
      this.setData({ sortOrder: 'asc' });
    } else {
      // 从低到高 → 恢复默认（按时间）
      this.setData({ sortByRating: false, sortOrder: 'desc' });
    }
    this.loadCats(true);
  },

  /** 触底加载更多 */
  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) {
      this.loadCats(false);
    }
  },

  /** 下拉刷新 */
  async onPullDownRefresh() {
    await this.loadCats(true);
    wx.stopPullDownRefresh();
  },

  onShareAppMessage() {
    return { title: '猫咪档案', path: '/pages/cats/list/list' };
  },

  /** 跳转上传页面 */
  onTapUpload() {
    wx.navigateTo({ url: '/pages/upload/upload' });
  },


});
