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
    // 选中玻璃胶囊的位置与尺寸（px）
    indicatorStyle: 'opacity: 0;',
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
    ready() {
      this.updateIndicator();
    },
  },

  pageLifetimes: {
    show() {
      // 从后台/其他页面回来时再校验一次，避免关闭动态后 tab 还留着
      this.loadFeedSetting();
    },
  },

  observers: {
    'selected, feedOpen'() {
      wx.nextTick(() => this.updateIndicator());
    },
  },


  methods: {
    /**
     * 把玻璃胶囊移动到当前选中的 tab 上。
     * 自定义 tabBar 的每个页面实例是独立的，但同一实例内会做弹簧过渡。
     */
    updateIndicator() {
      const selected = this.data.selected;
      // 中央「动态」有自己的玻璃圆钮，不再叠加胶囊
      if (selected === 2 && this.data.feedOpen) {
        this.setData({ indicatorStyle: 'opacity: 0;' });
        return;
      }

      wx.nextTick(() => {
        const query = wx.createSelectorQuery().in(this);
        query.select('.tabbar').boundingClientRect();
        query.selectAll('.tab').fields({ rect: true, dataset: true });
        query.exec((res) => {
          const bar = res && res[0];
          const tabs = (res && res[1]) || [];
          if (!bar || !tabs.length) {
            this.setData({ indicatorStyle: 'opacity: 0;' });
            return;
          }
          const active = tabs.find(
            (t) => t && t.dataset && Number(t.dataset.index) === selected
          );
          if (!active) {
            this.setData({ indicatorStyle: 'opacity: 0;' });
            return;
          }

          const sys = wx.getSystemInfoSync();
          const scale = (sys.windowWidth || 375) / 750;
          const width = 88 * scale;
          const height = 64 * scale;
          // 绝对定位子元素以 tabbar 的 padding box 为原点，需扣掉左右 padding
          const paddingLeft = 40 * scale;
          const left = active.left - bar.left - paddingLeft + (active.width - width) / 2;
          const top = (bar.height - height) / 2;

          this.setData({
            indicatorStyle: `left: ${left}px; top: ${top}px; width: ${width}px; height: ${height}px; opacity: 1;`,
          });
        });
      });
    },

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
