/**
 * managePosters 云函数 — 管理员管理 AI 领养海报
 *
 * 支持：
 * - list:   分页列出已生成的海报（按完成时间倒序），带猫名与文件信息
 * - stats:  总览（总数 / 总大小 / 最近 7 天数量）
 * - delete: 删除一条海报（任务记录 + 云存储文件），可批量
 * - clean:  批量清理超过 N 天的海报（默认 90 天，和前端复用窗口一致）
 *
 * 设计要点：
 * - 只删 status='done' 且有 result.fileId 的任务；进行中的任务不能在这里删，
 *   否则 Worker 会拿到一个空壳任务。
 * - 删任务和删文件是两个动作：文件删失败也要把任务标记掉，
 *   否则列表里会一直挂着一条"看不到图"的记录。
 */
const cloud = require('wx-server-sdk');
const {
  COLLECTIONS, success, fail, getCollection, requireAdmin,
} = require('./db');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const ACTIONS = ['list', 'stats', 'delete', 'clean'];

/** 云存储单次最多删 50 个 */
const DELETE_BATCH = 50;

/**
 * 批量删除云存储文件
 * @param {string[]} fileIds
 * @returns {Promise<{deleted:number, failed:number}>}
 */
async function deleteCloudFiles(fileIds = []) {
  const ids = [...new Set((fileIds || []).filter(id => id && String(id).startsWith('cloud://')))];
  if (!ids.length) return { deleted: 0, failed: 0 };

  let deleted = 0;
  let failed = 0;

  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const batch = ids.slice(i, i + DELETE_BATCH);
    try {
      const res = await cloud.deleteFile({ fileList: batch });
      const list = (res && res.fileList) || [];
      deleted += list.filter(f => f.status === 0).length;
      failed += list.filter(f => f.status !== 0).length;
    } catch (e) {
      failed += batch.length;
      console.warn('[managePosters] 批量删除文件失败:', e && e.message);
    }
  }

  return { deleted, failed };
}

/** 从 fileID 里取云存储路径（cloud://env.bucket/path → path） */
function filePath(fileId = '') {
  const m = String(fileId).match(/^cloud:\/\/[^/]+\/(.+)$/);
  return m ? m[1] : '';
}

exports.main = async (event = {}) => {
  const admin = await requireAdmin(event);
  if (!admin) {
    return fail('权限不足，仅管理员可操作', -403);
  }

  const { action } = event;
  if (!ACTIONS.includes(action)) {
    return fail('无效的操作类型，支持：' + ACTIONS.join(' / '));
  }

  const db = cloud.database();
  const _ = db.command;
  const tasks = () => getCollection(COLLECTIONS.AI_TASKS);

  try {
    // ============ 列表 ============
    if (action === 'list') {
      const page = Math.max(1, Number(event.page) || 1);
      const pageSize = Math.min(50, Math.max(1, Number(event.pageSize) || 20));

      const where = { type: 'poster', status: 'done' };
      const countRes = await tasks().where(where).count();
      const total = Number(countRes.total || 0);

      const res = await tasks()
        .where(where)
        .orderBy('doneTime', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get();

      const rows = res.data || [];

      // 补猫名：海报列表里只有 catId 看不出是谁
      const catIds = [...new Set(rows.map(r => r.catId).filter(Boolean))];
      const catMap = {};
      if (catIds.length) {
        try {
          const catRes = await getCollection(COLLECTIONS.CATS)
            .where({ _id: _.in(catIds) })
            .field({ cat_name: true, color: true, avatar: true })
            .limit(catIds.length)
            .get();
          (catRes.data || []).forEach(c => { catMap[c._id] = c; });
        } catch (e) {
          console.warn('[managePosters] 补猫名失败:', e && e.message);
        }
      }

      const list = rows.map(r => {
        const cat = catMap[r.catId] || {};
        const fileId = (r.result && r.result.fileId) || '';
        return {
          taskId: r._id,
          catId: r.catId,
          catName: cat.cat_name || '（档案已删除）',
          catColor: cat.color || '',
          fileId,
          cloudPath: filePath(fileId),
          prompt: (r.result && r.result.prompt) || '',
          doneTime: r.doneTime || r.updateTime || r.createTime || null,
          openid: r._openid || '',
          watermark: !!(r.result && r.result.watermark),
        };
      });

      return success({ list, total, page, pageSize });
    }

    // ============ 总览 ============
    if (action === 'stats') {
      const tone = { type: 'poster', status: 'done' };
      const totalRes = await tasks().where(tone).count();
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const weekRes = await tasks()
        .where({ ...tone, doneTime: _.gte(weekAgo) })
        .count();

      return success({
        total: Number(totalRes.total || 0),
        last7Days: Number(weekRes.total || 0),
      });
    }

    // ============ 删除 ============
    if (action === 'delete') {
      const ids = Array.isArray(event.taskIds)
        ? event.taskIds.filter(Boolean).map(String)
        : (event.taskId ? [String(event.taskId)] : []);
      if (!ids.length) return fail('缺少要删除的任务 ID');

      const found = await tasks()
        .where({ _id: _.in(ids), type: 'poster' })
        .limit(ids.length)
        .get();
      const rows = found.data || [];
      if (!rows.length) return fail('这些海报已经不存在了');

      // 进行中的任务不给删：Worker 拿到空壳任务会报「猫咪档案已不存在」之类的错
      const running = rows.filter(r => r.status === 'pending' || r.status === 'running');
      if (running.length) {
        return fail(`有 ${running.length} 张还在生成中，等它画完再删`);
      }

      const fileIds = rows
        .map(r => (r.result && r.result.fileId) || '')
        .filter(Boolean);
      const fileResult = await deleteCloudFiles(fileIds);

      // 先删记录，再返回：即使文件删失败，列表里也不该再出现这张图
      let removed = 0;
      for (const r of rows) {
        try {
          await tasks().doc(r._id).remove();
          removed++;
        } catch (e) {
          console.warn('[managePosters] 删除记录失败:', r._id, e && e.message);
        }
      }

      return success({
        removed,
        filesDeleted: fileResult.deleted,
        filesFailed: fileResult.failed,
      }, `已删除 ${removed} 张海报`);
    }

    // ============ 批量清理旧海报 ============
    if (action === 'clean') {
      const days = Math.max(1, Number(event.days) || 90);
      const before = new Date(Date.now() - days * 24 * 3600 * 1000);

      const res = await tasks()
        .where({ type: 'poster', status: 'done', doneTime: _.lt(before) })
        .limit(100)
        .get();
      const rows = res.data || [];
      if (!rows.length) return success({ removed: 0, filesDeleted: 0 }, '没有需要清理的海报');

      const fileResult = await deleteCloudFiles(rows.map(r => (r.result && r.result.fileId) || ''));

      let removed = 0;
      for (const r of rows) {
        try {
          await tasks().doc(r._id).remove();
          removed++;
        } catch (e) {
          console.warn('[managePosters] 清理记录失败:', r._id, e && e.message);
        }
      }

      return success({
        removed,
        filesDeleted: fileResult.deleted,
        filesFailed: fileResult.failed,
      }, `已清理 ${removed} 张 ${days} 天前的海报`);
    }

    return fail('未处理的操作');
  } catch (err) {
    console.error('[managePosters] 异常:', err && err.message);
    return fail('操作失败：' + (err && err.message ? String(err.message).slice(0, 100) : '未知错误'));
  }
};
