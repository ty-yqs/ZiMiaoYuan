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
        iconPath: '/images/icons/house@4x.png',
        selectedIconPath: '/images/icons/house.fill@4x.png',
      },
      {
        pagePath: '/pages/cats/list/list',
        text: '档案',
        iconPath: '/images/icons/list.clipboard@4x.png',
        selectedIconPath: '/images/icons/list.clipboard.fill@4x.png',
      },
      {
        pagePath: '/pages/feed/feed',
        text: '动态',
        iconPath: '/images/icons/camera.aperture@4x.png',
        selectedIconPath: '/images/icons/camera.aperture.fill@4x.png',
      },
      {
        pagePath: '/pages/stats/stats',
        text: '统计',
        iconPath: '/images/icons/chart.bar@4x.png',
        selectedIconPath: '/images/icons/chart.bar.fill@4x.png',
      },
      {
        pagePath: '/pages/profile/profile',
        text: '我的',
        iconPath: '/images/icons/person@4x.png',
        selectedIconPath: '/images/icons/person.fill@4x.png',
      },
    ],
  },

  lifetimes: {
    attached() {
      this.loadFeedSetting();
    },
  },

  methods: {
    loadFeedSetting() {
      apiGetSettings()
        .then((res) => {
          if (res && res.code === 0 && res.data) {
            // 仅在确认开放时才显示「动态」标签
            this.setData({ feedOpen: res.data.feedOpen === true });
          }
        })
        .catch(() => {});
    },

    switchTab(e) {
      const { path, index } = e.currentTarget.dataset;
      if (this.data.selected === index) return;
      wx.switchTab({ url: path });
    },
  },
});
