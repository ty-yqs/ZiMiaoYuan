/**
 * 深理猫谱 - 通用工具函数
 */

/**
 * 格式化时间
 * @param {Date|number|string} date
 * @param {string} format - 模板，默认 'YYYY-MM-DD'
 * @returns {string}
 */
function formatDate(date, format = 'YYYY-MM-DD') {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hour = String(d.getHours()).padStart(2, '0');
  const minute = String(d.getMinutes()).padStart(2, '0');

  return format
    .replace('YYYY', String(year))
    .replace('MM', month)
    .replace('DD', day)
    .replace('HH', hour)
    .replace('mm', minute);
}

/**
 * 获取相对时间
 * @param {Date|number|string} date
 * @returns {string}
 */
function getRelativeTime(date) {
  const now = Date.now();
  const target = new Date(date).getTime();
  const diff = now - target;

  const minute = 60 * 1000;
  const hour = 60 * minute;
  const day = 24 * hour;

  if (diff < minute) return '刚刚';
  if (diff < hour) return `${Math.floor(diff / minute)}分钟前`;
  if (diff < day) return `${Math.floor(diff / hour)}小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}天前`;
  return formatDate(date);
}

/**
 * 选择图片
 * @param {number} count
 * @returns {Promise<WechatMiniprogram.ChooseImageSuccessCallbackResult>}
 */
function chooseImage(count = 1) {
  return new Promise((resolve, reject) => {
    wx.chooseImage({
      count,
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success: resolve,
      fail: reject,
    });
  });
}

/**
 * 上传文件到云存储
 * @param {string} filePath
 * @param {string} cloudPath
 * @returns {Promise<WechatMiniprogram.UploadFileSuccessCallbackResult>}
 */
function uploadFile(filePath, cloudPath) {
  return new Promise((resolve, reject) => {
    wx.cloud.uploadFile({
      cloudPath,
      filePath,
      success: resolve,
      fail: reject,
    });
  });
}

/**
 * Toast 提示
 * @param {string} title
 * @param {'success'|'error'|'none'} icon
 */
function showToast(title, icon = 'none') {
  wx.showToast({ title, icon, duration: 2000 });
}

/**
 * 显示加载中
 * @param {string} title
 */
function showLoading(title = '加载中...') {
  wx.showLoading({ title, mask: true });
}

/**
 * 隐藏加载
 */
function hideLoading() {
  wx.hideLoading();
}

/**
 * 确认对话框
 * @param {string} content
 * @param {string} title
 * @returns {Promise<boolean>}
 */
function showConfirm(content, title = '提示') {
  return new Promise((resolve) => {
    wx.showModal({
      title,
      content,
      success: (res) => resolve(res.confirm),
      fail: () => resolve(false),
    });
  });
}

/**
 * 跳转页面
 * @param {string} url
 */
function navigateTo(url) {
  wx.navigateTo({ url });
}

/**
 * 切换到 Tab 页面
 * @param {string} url
 */
function switchTo(url) {
  wx.switchTab({ url });
}

/**
 * 检查用户是否已设置昵称和头像
 * 未设置则跳转到登录引导页，返回 false
 * @returns {boolean} 是否已完成设置
 */
function requireProfile() {
  const app = getApp();
  const user = app.globalData.userInfo;
  if (user && (!user.nickname || !user.avatar)) {
    wx.navigateTo({ url: '/pages/login/login' });
    return false;
  }
  return true;
}

module.exports = {
  formatDate,
  getRelativeTime,
  chooseImage,
  uploadFile,
  showToast,
  showLoading,
  hideLoading,
  showConfirm,
  navigateTo,
  switchTo,
  requireProfile,
};
