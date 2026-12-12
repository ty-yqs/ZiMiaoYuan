/**
 * 登录引导页
 *
 * 首次使用或未设置昵称/头像时弹出，
 * 引导用户设置昵称和头像。
 */
import { ROUTES } from '../../utils/constants';
import { apiUpdateUser } from '../../utils/api';
import { showToast, showLoading, hideLoading } from '../../utils/util';

const app = getApp<IAppOption>();

Page({
  data: {
    avatarUrl: '',
    nickname: '',
    submitting: false,
    canSubmit: false,
    isNewAvatar: false, // 是否选择了新头像（临时文件）
    completed: false, // 是否已成功保存资料
  },

  onLoad() {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    // 预填已有信息
    const user = app.globalData.userInfo;
    if (user) {
      const hasAvatar = !!(user.avatar);
      this.setData({
        avatarUrl: user.avatar || '',
        nickname: user.nickname || '',
        canSubmit: hasAvatar && !!user.nickname,
      });
    }
  },

  /**
   * 页面卸载：如果用户是通过左上角返回离开的，标记本次跳过资料校验。
   * 否则回到「我的」后 onShow 会再次 requireProfile，看起来像“返回没反应”。
   * 成功保存资料时 completed=true，不设置跳过，保证「我的」刷新到新资料。
   */
  onUnload() {
    if (!this.data.completed) {
      app.globalData.skipProfileCheck = true;
    }
  },

  /** 选择头像 */
  onChooseAvatar(e: WechatMiniprogram.CustomEvent) {
    const { avatarUrl } = e.detail;
    this.setData({ avatarUrl, isNewAvatar: true });
    this.checkCanSubmit();
  },

  /** 输入昵称 */
  onNicknameInput(e: WechatMiniprogram.Input) {
    this.setData({ nickname: e.detail.value });
    this.checkCanSubmit();
  },

  /** 昵称输入框失焦时更新 */
  onNicknameBlur(e: WechatMiniprogram.Input) {
    this.setData({ nickname: e.detail.value });
    this.checkCanSubmit();
  },

  /** 检查是否可以提交 */
  checkCanSubmit() {
    const { avatarUrl, nickname } = this.data;
    this.setData({ canSubmit: !!(avatarUrl && nickname.trim()) });
  },

  /** 暂不设置，直接返回个人中心 */
  onSkip() {
    // 标记本次跳过，返回后个人中心不再重新校验登录状态
    app.globalData.skipProfileCheck = true;
    wx.navigateBack({
      fail: () => wx.switchTab({ url: ROUTES.PROFILE }),
    });
  },

  /** 提交 */
  async onSubmit() {
    if (!this.data.canSubmit || this.data.submitting) return;

    this.setData({ submitting: true });
    showLoading('保存中...');

    try {
      const nickname = this.data.nickname.trim();
      let avatar = '';

      // 上传头像到云存储（仅当选择了新头像，临时文件才需要上传）
      if (this.data.avatarUrl) {
        if (this.data.isNewAvatar) {
          // 先压缩头像（减少存储和流量）
          const compressRes = await wx.compressImage({ src: this.data.avatarUrl, quality: 80 });
          const cloudPath = `users/avatars/${Date.now()}.jpg`;
          const uploadRes = await wx.cloud.uploadFile({
            cloudPath,
            filePath: compressRes.tempFilePath,
          });
          avatar = uploadRes.fileID;
        } else {
          // 未更换头像，沿用原有的 cloud:// fileID
          avatar = this.data.avatarUrl;
        }
      }

      // 调用云函数更新用户信息
      const res = await apiUpdateUser({ nickname, avatar });

      hideLoading();

      if (res.code === 0 && res.data) {
        // 更新全局状态
        app.globalData.userInfo = res.data;
        wx.setStorageSync('userInfo', res.data);

        // 标记成功，避免 onUnload 把本次返回当成“跳过”
        this.setData({ completed: true });
        app.globalData.skipProfileCheck = false;

        showToast('设置完成', 'success');
        setTimeout(() => wx.navigateBack(), 1200);
      } else {
        showToast(res.message || '保存失败', 'error');
        this.setData({ submitting: false });
      }
    } catch (err) {
      hideLoading();
      console.error('[Login] 保存失败:', err);
      showToast('网络异常，请重试', 'error');
      this.setData({ submitting: false });
    }
  },

  onShareAppMessage() {
    return { title: '紫喵园 · 让爱不再流浪', path: '/pages/index/index' };
  },
});
