/**
 * 分享配置
 *
 * 分享卡片不能直接使用 cloud://，这里统一解析成临时 HTTPS 地址。
 * 首页与「支持我们」页共用同一张图和同一个标题。
 */

const SHARE_IMAGE = 'cloud://cloud2-d1gbjipxm9c21dd8d.636c-cloud2-d1gbjipxm9c21dd8d-1464135428/records/admin_1787041786401_jdp9hj.jpeg';
const SHARE_TITLE = '紫喵园 · 让爱不再流浪';

/**
 * 解析分享卡片图片
 * @returns {Promise<string>} 临时 HTTPS 地址；失败时返回空字符串
 */
async function resolveShareImage() {
  try {
    const res = await wx.cloud.getTempFileURL({ fileList: [SHARE_IMAGE] });
    const file = res.fileList && res.fileList[0];
    return (file && file.tempFileURL) || '';
  } catch (e) {
    console.error('[Share] 分享图片解析失败:', e);
    return '';
  }
}

module.exports = {
  SHARE_IMAGE,
  SHARE_TITLE,
  resolveShareImage,
};
