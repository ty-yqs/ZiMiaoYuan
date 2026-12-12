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
      // 首次挂载时一次性把 selected + feedOpen 定好，避免页面 onShow 再改导致闪动
      const patch = {};

      try {
        const pages = getCurrentPages();
        const current = pages[pages.length - 1];
        const route = current && current.route ? '/' + current.route : '';
        const idx = this.data.list.findIndex((item) => item.pagePath === route);
        if (idx >= 0 && idx !== this.data.selected) {
          patch.selected = idx;
        }
      } catch (e) {
        // 路由拿不到时由页面 onShow 兜底
      }

      const feedOpen = getCachedFeedOpen();
      if (feedOpen !== this.data.feedOpen) {
        patch.feedOpen = feedOpen;
      }

      if (Object.keys(patch).length) {
        this.setData(patch);
      }
    },
  },

  pageLifetimes: {
    show() {
      // 页面显示时再同步一次缓存；值没变就不触发 setData，避免切 tab 闪一下
      this.syncFeedOpen();
    },
  },

  methods: {
    syncFeedOpen() {
      const feedOpen = getCachedFeedOpen();
      if (feedOpen !== this.data.feedOpen) {
        this.setData({ feedOpen });
      }
    },

    switchTab(e) {
      const { path, index } = e.currentTarget.dataset;
      if (this.data.selected === index) return;
      wx.switchTab({ url: path });
    },
  },
});
