/**
 * 猫探长 - 时间窗（纯函数，无云环境依赖）
 *
 * 抽出来的原因很实际：额度按"北京时间当天"结算，云函数运行时是 UTC。
 * 用 setHours(0,0,0,0) 会让额度在北京时间早上 8 点才重置——
 * 用户白天刷爆额度、晚上又"恢复"，是最难解释的那类 bug。
 * 所以这段必须能单测，不能埋在需要 wx-server-sdk 的 db.js 里。
 */

/**
 * 当天 0 点（北京时间 UTC+8）
 * @param {Date} [now]
 * @returns {Date}
 */
function startOfToday(now = new Date()) {
  const cn = new Date(now.getTime() + 8 * 3600 * 1000);
  cn.setUTCHours(0, 0, 0, 0);
  return new Date(cn.getTime() - 8 * 3600 * 1000);
}

/**
 * 北京时间的日期串（YYYY-MM-DD）
 *
 * 统计面板按天分组时用这个，别用 new Date().getDate()：
 * 云函数跑在 UTC，北京时间凌晨 0–8 点的调用会被算到"昨天"，
 * 于是「今日用量」卡片和 7 天趋势的最后一根柱子对不上。
 *
 * @param {Date|string|number} at
 * @returns {string}
 */
function formatDay(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at);
  const cn = new Date(d.getTime() + 8 * 3600 * 1000);
  const y = cn.getUTCFullYear();
  const m = String(cn.getUTCMonth() + 1).padStart(2, '0');
  const day = String(cn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

module.exports = { startOfToday, formatDay };
