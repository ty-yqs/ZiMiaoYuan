/**
 * 自定义底部标签栏组件
 *
 * 微信原生 tabBar 无法调节图标大小，使用自定义组件实现更小的图标。
 * 根据全局设置 feedOpen 决定是否隐藏「动态」标签。
 */
const { getCachedFeedOpen } = require('../utils/feedGate');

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
      // 只读首页写入的本地缓存，不在每个页面重复联网
      this.setData({ feedOpen: getCachedFeedOpen() });
    },
  },

  pageLifetimes: {
    show() {
      // 页面显示时再同步一次缓存；首页校验完成后切换过来即可拿到新值
      this.setData({ feedOpen: getCachedFeedOpen() });
    },
  },

  methods: {
    switchTab(e) {
      const { path, index } = e.currentTarget.dataset;
      if (this.data.selected === index) return;
      wx.switchTab({ url: path });
    },
  },
});
