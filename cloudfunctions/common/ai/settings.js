/**
 * 猫探长 - AI 总开关
 *
 * 后台「功能设置」里的 aiOpen 决定整套 AI 能力是否可用：
 * 前端靠它隐藏入口，云函数靠它拒绝调用（双保险，不能只信前端）。
 *
 * 读取失败时按"开启"处理：设置集合读不到属于基础设施问题，
 * 不该让用户因此认为是自己把 AI 关了。
 */

/** settings 集合里只有这一份文档 */
const SETTINGS_ID = 'global';

/**
 * AI 功能是否开启
 * @param {object} [database] 可注入的数据库实例（测试用）
 * @returns {Promise<boolean>}
 */
async function isAiOpen(database) {
  try {
    const db = database || require('./db').getDB();
    const res = await db.collection('settings').doc(SETTINGS_ID).get();
    if (res && res.data) return res.data.aiOpen !== false;
  } catch (e) {
    // 集合或文档不存在 → 走默认值
  }
  return true;
}

module.exports = { isAiOpen, SETTINGS_ID };
