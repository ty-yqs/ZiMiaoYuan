/**
 * aiTaskCreate 云函数 — 创建异步任务（生图这类慢操作）
 *
 * 为什么必须异步：智谱 GLM-Image 实测单张约 59 秒，超过同步调用的舒适区。
 * 同步等会撞云函数超时，且用户会以为小程序卡死。
 *
 * 入参：{ type: 'poster', catId }
 * 出参：{ taskId, status, reused }
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { AI_COLLECTIONS } = require('./lib/config');
const { isAiOpen } = require('./lib/settings');
const { success, fail, assertBudget } = require('./lib/db');

const SUPPORTED = ['poster'];
/** 同一只猫的同类任务，在这个时间窗内不重复创建 */
const DEDUPE_MS = 10 * 60 * 1000;

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail('请先登录');
  // 后台把 AI 关了就连云函数也不让调，避免有人绕过界面直接打接口
  if (!(await isAiOpen())) return fail('AI 功能已被管理员关闭');

  const type = String(event.type || 'poster');
  if (!SUPPORTED.includes(type)) return fail('不支持的任务类型');

  const catId = String(event.catId || '');
  if (!catId) return fail('缺少猫咪信息');

  // 用户主动点「重新生成」时跳过复用逻辑
  const force = event.force === true;

  try {
    await assertBudget(OPENID);

    const db = cloud.database();
    const _ = db.command;

    // 确认猫咪存在，顺便把生图需要的字段取出来，避免 Worker 再查一次
    let cat = null;
    try {
      const catRes = await db.collection('cats').doc(catId).get();
      cat = catRes.data;
    } catch (e) {
      return fail('没有找到这只猫的档案');
    }
    if (!cat) return fail('没有找到这只猫的档案');

    // 去重：已有进行中的任务直接复用
    const runningRes = force ? { data: [] } : await db.collection(AI_COLLECTIONS.TASKS)
      .where({
        _openid: OPENID,
        catId,
        type,
        status: _.in(['pending', 'running']),
        createTime: _.gte(new Date(Date.now() - DEDUPE_MS)),
      })
      .limit(1)
      .get();

    if ((runningRes.data || []).length) {
      const t = runningRes.data[0];
      return success({ taskId: t._id, status: t.status, reused: true }, '已有任务在进行中');
    }

    // 最近 10 分钟已成功的也复用，避免重复花 ¥0.1
    const doneRes = force ? { data: [] } : await db.collection(AI_COLLECTIONS.TASKS)
      .where({
        _openid: OPENID,
        catId,
        type,
        status: 'done',
        doneTime: _.gte(new Date(Date.now() - DEDUPE_MS)),
      })
      .orderBy('doneTime', 'desc')
      .limit(1)
      .get();

    if ((doneRes.data || []).length) {
      const t = doneRes.data[0];
      return success({ taskId: t._id, status: 'done', reused: true }, '刚生成过，直接给你');
    }

    const addRes = await db.collection(AI_COLLECTIONS.TASKS).add({
      data: {
        _openid: OPENID,
        type,
        catId,
        status: 'pending',
        progress: 0,
        attempts: 0,
        input: {
          catName: cat.cat_name || '未命名',
          color: cat.color || '',
          age: cat.age || '',
          gender: cat.gender || '',
        },
        createTime: new Date(),
        updateTime: new Date(),
      },
    });

    console.log('[aiTaskCreate] 任务已创建:', addRes._id, type, catId);
    return success({ taskId: addRes._id, status: 'pending', reused: false }, '任务已排队');
  } catch (err) {
    console.error('[aiTaskCreate] 异常:', err && err.message);
    return fail(err && err.message ? err.message : '创建任务失败');
  }
};
