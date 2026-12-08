/**
 * aiTaskStatus 云函数 — 查询异步任务状态
 *
 * 入参：
 *   { taskId }                    查某个任务
 *   { action: 'latest', catId }   查这只猫最近一次成功的海报（90 天内）
 * 出参：{ taskId, status, progress, result, error } / { found, taskId, result }
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { AI_COLLECTIONS } = require('./lib/config');
const { success, fail } = require('./lib/db');

/** 海报复用的有效期：90 天内画过就直接拿来看，不必再花一次钱 */
const POSTER_TTL_MS = 90 * 24 * 3600 * 1000;

/**
 * 查这只猫 90 天内最近一次成功的海报
 *
 * 注意这里**不按 openid 过滤**：海报是这只猫的公共产物，
 * 别人画过的图直接复用能省钱；档案本身也是公开内容，不存在隐私问题。
 *
 * @param {object} db
 * @param {string} catId
 */
async function findLatestPoster(db, catId) {
  const _ = db.command;
  const res = await db.collection(AI_COLLECTIONS.TASKS)
    .where({
      catId,
      type: 'poster',
      status: 'done',
      doneTime: _.gte(new Date(Date.now() - POSTER_TTL_MS)),
    })
    .orderBy('doneTime', 'desc')
    .limit(1)
    .get();

  const task = (res.data || [])[0];
  if (!task || !task.result || !task.result.fileId) return null;
  return task;
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail('请先登录');

  // ============ 查这只猫最近的海报 ============
  if (event.action === 'latest') {
    const catId = String(event.catId || '');
    if (!catId) return fail('缺少猫咪信息');
    try {
      const task = await findLatestPoster(cloud.database(), catId);
      if (!task) return success({ found: false });
      return success({
        found: true,
        taskId: task._id,
        status: 'done',
        result: task.result,
        doneTime: task.doneTime || null,
        createTime: task.createTime || null,
      });
    } catch (err) {
      console.error('[aiTaskStatus] 查最近海报失败:', err && err.message);
      return success({ found: false });
    }
  }

  const taskId = String(event.taskId || '');
  if (!taskId) return fail('缺少任务 ID');

  try {
    const res = await cloud.database()
      .collection(AI_COLLECTIONS.TASKS)
      .doc(taskId)
      .get();

    const task = res.data;
    if (!task) return fail('任务不存在');

    // 只允许看自己的任务
    if (task._openid && task._openid !== OPENID) return fail('任务不存在');

    return success({
      taskId,
      status: task.status,
      progress: task.progress || 0,
      result: task.result || null,
      error: task.error || '',
      type: task.type,
      createTime: task.createTime,
      doneTime: task.doneTime || null,
    });
  } catch (err) {
    console.error('[aiTaskStatus] 异常:', err && err.message);
    return fail('查询任务失败');
  }
};
