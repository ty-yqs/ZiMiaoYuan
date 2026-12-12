/**
 * 「动态」tab 的本地开关缓存
 *
 * 首页每次启动拉一次 getSettings，把 feedOpen 写进本地；
 * 其余页面 tabBar 只读这个缓存，不再逐页联网。
 * 注意：feed 页内容是否展示仍由 getRecords 云函数实时判断，不受这里影响。
 */
const { STORAGE_KEYS } = require('./constants');

function getCachedFeedOpen() {
  try {
    return wx.getStorageSync(STORAGE_KEYS.FEED_OPEN) === true;
  } catch (e) {
    return false;
  }
}

function setCachedFeedOpen(open) {
  try {
    wx.setStorageSync(STORAGE_KEYS.FEED_OPEN, open === true);
  } catch (e) {
    // 本地存储失败时保持默认隐藏，避免误露出已关闭的功能
  }
}

module.exports = {
  getCachedFeedOpen,
  setCachedFeedOpen,
};
