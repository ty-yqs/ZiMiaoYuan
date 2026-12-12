/**
 * 自定义底部标签栏组件
 *
 * 微信原生 tabBar 无法调节图标大小，使用自定义组件实现更小的图标。
 * 根据全局设置 feedOpen 决定是否隐藏「动态」标签。
 */
const { apiGetSettings } = require('../utils/api');

Component({
  data: {
    selected: 0,
    color: '#999999',
    selectedColor: '#7EC8A8',
    feedOpen: false,
    list: [
      {
        pagePath: '/pages/index/index',
        text: '首页',
        iconPath: '/images/icons/soft/home.png',
        selectedIconPath: '/images/icons/soft/home-active.png',
      },
      {
        pagePath: '/pages/cats/list/list',
        text: '档案',
        iconPath: '/images/icons/soft/archive.png',
        selectedIconPath: '/images/icons/soft/archive-active.png',
      },
      {
        pagePath: '/pages/feed/feed',
        text: '动态',
        iconPath: '/images/icons/soft/feed-white.png',
        selectedIconPath: '/images/icons/soft/feed-white.png',
      },
      {
        pagePath: '/pages/stats/stats',
        text: '统计',
        iconPath: '/images/icons/soft/stats.png',
        selectedIconPath: '/images/icons/soft/stats-active.png',
      },
      {
        pagePath: '/pages/profile/profile',
        text: '我的',
        iconPath: '/images/icons/soft/profile.png',
        selectedIconPath: '/images/icons/soft/profile-active.png',
      },
    ],
  },

  lifetimes: {
    attached() {
      // 首次挂载强制拉最新设置，不能吃会话里的旧缓存
      this.loadFeedSetting(true);
    },
  },

  pageLifetimes: {
    show() {
      // 从后台/其他页面回来时再校验一次，避免关闭动态后 tab 还留着
      this.loadFeedSetting();
    },
  },

  methods: {
    /**
     * 校验「动态」是否开放
     * @param {boolean} force 绕过本地节流，强制请求最新设置
     */
    loadFeedSetting(force = false) {
      const now = Date.now();
      // 2 秒内不重复请求；正常切 tab 时每次都会重新校验
      if (!force && this._feedCheckedAt && now - this._feedCheckedAt < 2000) return;
      this._feedCheckedAt = now;

      apiGetSettings({ fresh: true })
        .then((res) => {
          if (res && res.code === 0 && res.data) {
            // 只有后台明确返回 feedOpen === true 才显示「动态」
            this.setData({ feedOpen: res.data.feedOpen === true });
          } else {
            // 拿不到可靠设置时宁可不展示，避免误露出已关闭的功能
            this.setData({ feedOpen: false });
          }
        })
        .catch(() => {
          this.setData({ feedOpen: false });
        });
    },

    switchTab(e) {
      const { path, index } = e.currentTarget.dataset;
      if (this.data.selected === index) return;
      wx.switchTab({ url: path });
    },
  },
});
