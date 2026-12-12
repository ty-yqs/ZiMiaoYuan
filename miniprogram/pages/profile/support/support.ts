/**
 * 支持我们
 *
 * 页面里使用微信官方赞赏组件 <reward />，组件自身负责跳转贴图页；
 * 这里只提供分享文案，作为另一种支持方式。
 */
import { SHARE_TITLE, resolveShareImage } from '../../../utils/share';

Page({
  data: {
    // 分享卡片使用的临时网络地址（share 卡片不能直接使用 cloud://）
    shareImage: '',
  },

  onLoad() {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    this.loadShareImage();
  },

  /** 把 cloud:// 图片解析成临时网络地址，供分享卡片使用 */
  async loadShareImage() {
    const src = await resolveShareImage();
    if (src) this.setData({ shareImage: src });
  },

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
