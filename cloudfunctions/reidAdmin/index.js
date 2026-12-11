/**
 * reidAdmin 云函数 — 拍照识猫后台运维（仅管理员）
 *
 * 不加载 ONNX，保持轻量；所有动作走一个 action 分发。
 *
 * 支持：
 *   status                        Worker / 索引 / 今日识别概览
 *   models                        模型与检测器版本列表
 *   promote {version}             把某个已发布版本切回 active（晋级）
 *   rollback {version}            同 promote，语义化为回滚
 *   tasks {status,type,page}      任务列表
 *   retryTask {taskId}            把 failed 任务重置为 pending
 *   cancelTask {taskId}           取消 pending 任务
 *   enqueueTrain {force}          排一个训练任务
 *   enqueueSync {full}            排一次同步（检测+提特征+建索引）
 *   photos {quality,reviewStatus} 数据清洗队列
 *   reviewPhoto {photoId,action,boxIndex} 用主猫/选这只/排除
 *   redetect {photoId}            单张重检
 *   queries {decision,page}       最近查询
 *   feedbackStats                 反馈统计（Top-1 采纳率/纠错率）
 */

const { COLLECTIONS, META_ID, TASK_PRIORITY, QUALITY, REVIEW, LIMITS } = require('./lib/config');
const { success, fail } = require('./lib/response');
const dbx = require('./lib/db');

function nowDate() { return new Date(); }

async function getMeta(db) {
  try {
    const res = await db.collection(COLLECTIONS.META).doc(META_ID).get();
    return res.data || null;
  } catch (e) {
    return null;
  }
}

async function countWhere(db, collection, where) {
  try {
    const res = await db.collection(collection).where(where).count();
    return Number(res.total || 0);
  } catch (e) {
    return 0;
  }
}

/** 今日识别统计：用聚合，失败降级为查最近 500 条 */
async function todayStats(db) {
  const start = dbx.startOfToday();
  const _ = db.command;
  let total = 0;
  let match = 0;
  let unknown = 0;
  let noCat = 0;
  const latencies = [];
  try {
    const $ = _.aggregate;
    const res = await db.collection(COLLECTIONS.QUERIES)
      .aggregate()
      .match({ createTime: _.gte(start) })
      .group({
        _id: '$decision',
        n: $.sum(1),
        avgLatency: $.avg('$latencyMs'),
        p95: $.max('$latencyMs'),
      })
      .end();
    for (const row of res.list || []) {
      const n = Number(row.n || 0);
      total += n;
      if (row._id === 'match') match = n;
      else if (row._id === 'unknown') unknown = n;
      else if (row._id === 'no_cat') noCat = n;
      if (row.p95) latencies.push(Number(row.p95));
    }
  } catch (e) {
    const res = await db.collection(COLLECTIONS.QUERIES)
      .where({ createTime: _.gte(start) }).orderBy('createTime', 'desc').limit(500).get();
    for (const r of res.data || []) {
      total++;
      if (r.decision === 'match') match++;
      else if (r.decision === 'unknown') unknown++;
      else if (r.decision === 'no_cat') noCat++;
      if (r.latencyMs) latencies.push(r.latencyMs);
    }
  }
  latencies.sort((a, b) => a - b);
  const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0;

  // 反馈统计
  let confirm = 0;
  let correct = 0;
  let reject = 0;
  let newCat = 0;
  try {
    const res = await db.collection(COLLECTIONS.FEEDBACK)
      .where({ createTime: _.gte(start) }).limit(1000).get();
    for (const f of res.data || []) {
      if (f.action === 'confirm') confirm++;
      else if (f.action === 'correct') correct++;
      else if (f.action === 'reject') reject++;
      else if (f.action === 'new_cat') newCat++;
    }
  } catch (e) { /* ignore */ }

  const withFeedback = confirm + correct;
  return {
    total, match, unknown, noCat,
    top1AcceptRate: withFeedback > 0 ? Number((confirm / withFeedback).toFixed(4)) : null,
    correctRate: withFeedback > 0 ? Number((correct / withFeedback).toFixed(4)) : null,
    reject, newCat,
    p95LatencyMs: p95,
  };
}

exports.main = async (event = {}) => {
  const admin = await dbx.requireAdmin(event);
  if (!admin) return fail('权限不足，仅管理员可操作', -403);

  const db = dbx.getDB();
  const _ = db.command;
  const action = String(event.action || 'status');

  try {
    switch (action) {
      // ==================== 概览 ====================
      case 'status': {
        const meta = await getMeta(db);
        let workers = [];
        let workerOnlineCount = 0;
        try {
          // 必须按 lastSeen 倒序 + 只看最近心跳：
          // 之前 limit(10) 不带排序，历史残留记录会把真正在线的那条挤出窗口，
          // 后台就显示「全部离线」（其实 Worker 活得好好的）。
          const res = await db.collection(COLLECTIONS.WORKERS)
            .orderBy('lastSeen', 'desc').limit(10).get();
          workerOnlineCount = (res.data || []).filter(w => w.lastSeen
            && (Date.now() - new Date(w.lastSeen).getTime() < 120000)).length;
          workers = (res.data || []).map(w => ({
            workerId: w._id,
            lastSeen: w.lastSeen || null,
            online: w.lastSeen ? (Date.now() - new Date(w.lastSeen).getTime() < 120000) : false,
            gpuId: w.gpuId,
            modelVersion: w.modelVersion,
            detectorVersion: w.detectorVersion,
            queueDepth: w.queueDepth || 0,
            status: w.status || '',
            version: w.version || '',
          }));
        } catch (e) { /* ignore */ }

        const [pending, running, failed, okCount, multiCount, noCatCount, embCount] = await Promise.all([
          countWhere(db, COLLECTIONS.TASKS, { status: 'pending' }),
          countWhere(db, COLLECTIONS.TASKS, { status: 'running' }),
          countWhere(db, COLLECTIONS.TASKS, { status: 'failed' }),
          countWhere(db, COLLECTIONS.PHOTOS, { quality: QUALITY.OK }),
          countWhere(db, COLLECTIONS.PHOTOS, { quality: QUALITY.MULTI_CAT }),
          countWhere(db, COLLECTIONS.PHOTOS, { quality: QUALITY.NO_CAT }),
          countWhere(db, COLLECTIONS.EMBEDDINGS, { active: true }),
        ]);

        const settings = await dbx.readSettings(db);
        const today = await todayStats(db);

        return success({
          meta,
          settings,
          workers: workers.filter(w => w.online).concat(workers.filter(w => !w.online).slice(0, 3)),
          workerOnlineCount,
          queue: { pending, running, failed },
          cleaning: { ok: okCount, multi_cat: multiCount, no_cat: noCatCount },
          embeddings: embCount,
          today,
        });
      }

      // ==================== 版本 ====================
      case 'models': {
        const page = Math.max(1, Number(event.page) || 1);
        const pageSize = Math.min(50, Number(event.pageSize) || 20);
        const where = {};
        if (event.kind) where.kind = event.kind;

        // 状态以 meta 为**唯一真相**，不信任 models 里存的 status：
        // 之前 trainer / switch-detector / bootstrap 各写各的 status，
        // 结果一堆历史模型都写着 active，后台显示「全部使用中」。
        // 现在：与 meta.modelVersion / detectorVersion 相等的才是「使用中」，
        // 其余一律「候选」（被迭代掉的），与线上事实永远一致。
        const meta = await getMeta(db);
        const activeReid = (meta && meta.modelVersion) || '';
        const activeDet = (meta && meta.detectorVersion) || '';

        const res = await db.collection(COLLECTIONS.MODELS)
          .where(where).orderBy('createTime', 'desc')
          .skip((page - 1) * pageSize).limit(pageSize).get();
        const countRes = await db.collection(COLLECTIONS.MODELS).where(where).count();

        const list = (res.data || []).map((m) => {
          const inUse = m.kind === 'detector' ? (m.version === activeDet) : (m.version === activeReid);
          return { ...m, status: inUse ? 'active' : 'candidate' };
        });
        // 使用中的排最前面，方便一眼看到
        list.sort((a, b) => (a.status === 'active' ? -1 : 0) - (b.status === 'active' ? -1 : 0));

        return success({
          list,
          total: Number(countRes.total || 0),
          page,
          pageSize,
          activeVersion: activeReid,
          activeDetectorVersion: activeDet,
        });
      }

      case 'promote':
      case 'rollback': {
        const version = String(event.version || '');
        if (!version) return fail('缺少 version');
        const res = await db.collection(COLLECTIONS.MODELS)
          .where({ version, kind: String(event.kind || 'reid') }).limit(1).get();
        const model = (res.data || [])[0];
        if (!model) return fail('找不到该版本');
        if (!model.metaSnapshot) return fail('该版本缺少可回滚的 meta 快照');
        // 注意：doc(id).set 的 data 里**不能带 _id**（会报 "不能更新_id的值"），
        // 主键由 .doc(META_ID) 指定。之前把 _id 塞进 snapshot，导致切版本/回滚直接失败。
        const snapshot = { ...model.metaSnapshot, updatedAt: nowDate(), promotedBy: admin.username || '' };
        delete snapshot._id;
        await db.collection(COLLECTIONS.META).doc(META_ID).set({ data: snapshot });

        // 清掉「待启用」：管理员已经人工选定版本，不能再让队列里的 pending 之后覆盖掉
        try {
          await db.collection(COLLECTIONS.SYNC_STATE).doc('state').update({
            pendingModel: null,
            pendingClearedReason: `manual_${action}`,
            updateTime: nowDate(),
          });
        } catch (e) { /* 文档不存在就算了 */ }

        // 同步 status：被切到的那一版 active，其它同类型一律 candidate
        try {
          const siblings = await db.collection(COLLECTIONS.MODELS)
            .where({ kind: model.kind }).limit(100).get();
          for (const m of siblings.data || []) {
            const next = m.version === version ? 'active' : 'candidate';
            if (m.status !== next) {
              await db.collection(COLLECTIONS.MODELS).doc(m._id).update({ status: next, updateTime: nowDate() });
            }
          }
        } catch (e) {
          console.warn('[reidAdmin] 同步模型 status 失败（不影响切换）:', e && e.message);
        }
        dbx.getCloud(); // noop，保持引用
        return success({ version, action }, action === 'rollback' ? '已回滚' : '已切换');
      }

      // ==================== 任务 ====================
      case 'tasks': {
        const page = Math.max(1, Number(event.page) || 1);
        const pageSize = Math.min(50, Number(event.pageSize) || 20);
        const where = {};
        if (event.status) where.status = event.status;
        if (event.type) where.type = event.type;
        const res = await db.collection(COLLECTIONS.TASKS)
          .where(where).orderBy('priority', 'desc').orderBy('createTime', 'asc')
          .skip((page - 1) * pageSize).limit(pageSize).get();
        const countRes = await db.collection(COLLECTIONS.TASKS).where(where).count();
        return success({ list: res.data || [], total: Number(countRes.total || 0), page, pageSize });
      }

      case 'retryTask': {
        const taskId = String(event.taskId || '');
        if (!taskId) return fail('缺少 taskId');
        const upd = await db.collection(COLLECTIONS.TASKS)
          .where({ _id: taskId, status: _.in(['failed', 'pending']) })
          .update({ data: { status: 'pending', attempts: 0, error: '', leaseToken: '', progress: 0, updateTime: nowDate() } });
        if (!(upd.stats && upd.stats.updated)) return fail('任务不存在或状态不允许重试');
        return success({ taskId }, '已重新排队');
      }

      case 'cancelTask': {
        const taskId = String(event.taskId || '');
        if (!taskId) return fail('缺少 taskId');
        const upd = await db.collection(COLLECTIONS.TASKS)
          .where({ _id: taskId, status: 'pending' })
          .update({ data: { status: 'failed', error: '管理员取消', updateTime: nowDate() } });
        if (!(upd.stats && upd.stats.updated)) return fail('只能取消 pending 任务');
        return success({ taskId }, '已取消');
      }

      case 'enqueueTrain':
      case 'enqueueSync': {
        const type = action === 'enqueueTrain' ? 'train' : 'detect_photos';
        // 去重：已有 pending 的同类任务就不再重复排队
        const dup = await db.collection(COLLECTIONS.TASKS)
          .where({ type, status: _.in(['pending', 'running']) }).limit(1).get();
        if ((dup.data || []).length) {
          return success({ taskId: dup.data[0]._id, reused: true }, '已有同类任务在排队');
        }
        const res = await db.collection(COLLECTIONS.TASKS).add({
          data: {
            type,
            status: 'pending',
            priority: TASK_PRIORITY[type] || 10,
            payload: { force: event.force === true, full: event.full !== false, by: admin.username || '' },
            attempts: 0,
            progress: 0,
            createTime: nowDate(),
            updateTime: nowDate(),
          },
        });
        return success({ taskId: res._id, reused: false }, '已排队');
      }

      // ==================== 数据清洗 ====================
      case 'photos': {
        const page = Math.max(1, Number(event.page) || 1);
        const pageSize = Math.min(50, Number(event.pageSize) || 20);
        const where = {};
        if (event.quality) where.quality = event.quality;
        if (event.reviewStatus) where.reviewStatus = event.reviewStatus;
        if (!event.quality && !event.reviewStatus) {
          where.quality = _.in([QUALITY.MULTI_CAT, QUALITY.AMBIGUOUS, QUALITY.NO_CAT, QUALITY.TOO_SMALL, QUALITY.LOW_QUALITY]);
        }
        const res = await db.collection(COLLECTIONS.PHOTOS)
          .where(where).orderBy('createTime', 'desc')
          .skip((page - 1) * pageSize).limit(pageSize).get();
        const countRes = await db.collection(COLLECTIONS.PHOTOS).where(where).count();
        const rows = res.data || [];

        // 补猫名
        const catIds = [...new Set(rows.map(r => r.catId).filter(Boolean))];
        const catMap = {};
        if (catIds.length) {
          try {
            const cr = await db.collection('cats').where({ _id: _.in(catIds) })
              .field({ cat_name: true, color: true }).limit(catIds.length).get();
            for (const c of cr.data || []) catMap[c._id] = c;
          } catch (e) { /* ignore */ }
        }
        return success({
          list: rows.map(r => ({ ...r, catName: (catMap[r.catId] || {}).cat_name || '（档案已删除）' })),
          total: Number(countRes.total || 0), page, pageSize,
        });
      }

      case 'reviewPhoto': {
        const photoId = String(event.photoId || '');
        const decision = String(event.decision || ''); // use_dominant | pick | exclude
        if (!photoId) return fail('缺少 photoId');
        // 非法 decision 以前会静默走「采纳」分支（等同于把乱传参数当成确认）
        if (!['use_dominant', 'pick', 'exclude'].includes(decision)) {
          return fail('复核动作不合法（只支持 use_dominant / pick / exclude）');
        }
        const res = await db.collection(COLLECTIONS.PHOTOS).doc(photoId).get();
        const photo = res.data;
        if (!photo) return fail('照片记录不存在');

        if (decision === 'exclude') {
          await db.collection(COLLECTIONS.PHOTOS).doc(photoId).update({
            data: { reviewStatus: REVIEW.EXCLUDED, active: false, updateTime: nowDate() },
          });
          // 必须**删除**向量，不能只标 active=false：
          // indexer 建索引时按 modelVersion+detectorVersion 过滤、刻意不看 active，
          // 只置灰的话坏图会一直参与线上检索，与「排除后不用于检索」的承诺相反。
          let removed = 0;
          try {
            const em = await db.collection(COLLECTIONS.EMBEDDINGS)
              .where({ catId: photo.catId, fileId: photo.fileId }).limit(100).get();
            for (const row of em.data || []) {
              await db.collection(COLLECTIONS.EMBEDDINGS).doc(row._id).remove();
              removed++;
            }
          } catch (e) {
            console.warn('[reidAdmin] 删除向量失败:', e && e.message);
          }
          await enqueueBuild(db, _);
          return success({ photoId, removedVectors: removed }, '已排除');
        }

        const boxes = photo.boxes || [];
        let box = photo.box;
        if (decision === 'use_dominant') {
          box = photo.dominantBox || (boxes[0] && boxes[0].box) || photo.box;
        } else if (decision === 'pick') {
          const idx = Number(event.boxIndex);
          const picked = boxes[idx];
          if (!picked) return fail('框序号不存在');
          box = picked.box;
        }
        if (!box) return fail('没有可用的框');
        // 与 reidIdentify.isValidBox 同口径：坏框会被 worker 拿去裁剪，
        // 产生一张全黑 crop 却仍写进索引（静默污染）
        if (!Array.isArray(box) || box.length !== 4
          || !box.every(v => typeof v === 'number' && Number.isFinite(v))
          || box[2] <= 0 || box[3] <= 0) {
          return fail('框数据不合法');
        }

        await db.collection(COLLECTIONS.PHOTOS).doc(photoId).update({
          data: {
            quality: QUALITY.OK,
            reviewStatus: REVIEW.APPROVED,
            box,
            active: true,
            reviewedBy: admin.username || '',
            updateTime: nowDate(),
          },
        });
        await db.collection(COLLECTIONS.TASKS).add({
          data: {
            type: 'embed_photos', status: 'pending', priority: TASK_PRIORITY.embed_photos,
            // 必须用 items（worker 只认这个字段），并且带上**新的 box**：
            // 改框后旧向量是按旧框裁的，不重算就会一直用错误的裁剪区域。
            payload: { items: [{ catId: photo.catId, fileId: photo.fileId, box }] },
            attempts: 0, progress: 0, createTime: nowDate(), updateTime: nowDate(),
          },
        });
        return success({ photoId, box }, '已采纳，等待提特征');
      }

      case 'redetect': {
        const photoId = String(event.photoId || '');
        if (!photoId) return fail('缺少 photoId');
        const res = await db.collection(COLLECTIONS.PHOTOS).doc(photoId).get();
        const photo = res.data;
        if (!photo) return fail('照片记录不存在');
        // 不要在这里改 quality/reviewStatus：
        // 早期先改成 ambiguous/pending 再排队，而任务 payload 字段名（catIds/fileIds）
        // worker 根本不认（它只认 items）→ 重检从未发生，管理员的复核结论却被清掉了。
        // 现在把 box 一起带上，worker 按 items + redetect 真正重跑。
        await db.collection(COLLECTIONS.TASKS).add({
          data: {
            type: 'detect_photos', status: 'pending', priority: TASK_PRIORITY.detect_photos,
            payload: {
              items: [{ catId: photo.catId, fileId: photo.fileId, box: photo.box || null }],
              redetect: true,
            },
            attempts: 0, progress: 0, createTime: nowDate(), updateTime: nowDate(),
          },
        });
        return success({ photoId }, '已重新排队检测');
      }

      // ==================== 查询与反馈 ====================
      case 'queries': {
        const page = Math.max(1, Number(event.page) || 1);
        const pageSize = Math.min(50, Number(event.pageSize) || 20);
        const where = {};
        if (event.decision) where.decision = event.decision;
        const res = await db.collection(COLLECTIONS.QUERIES)
          .where(where).orderBy('createTime', 'desc')
          .skip((page - 1) * pageSize).limit(pageSize).get();
        const countRes = await db.collection(COLLECTIONS.QUERIES).where(where).count();
        return success({ list: res.data || [], total: Number(countRes.total || 0), page, pageSize });
      }

      case 'feedbackStats': {
        const res = await db.collection(COLLECTIONS.FEEDBACK)
          .orderBy('createTime', 'desc').limit(200).get();
        const rows = res.data || [];
        const byAction = {};
        for (const r of rows) byAction[r.action] = (byAction[r.action] || 0) + 1;
        return success({ recent: rows.slice(0, 50), byAction, sample: rows.length });
      }

      default:
        return fail('无效的操作类型');
    }
  } catch (err) {
    console.error('[reidAdmin] 异常:', err && err.stack ? err.stack : err);
    return fail('操作失败：' + ((err && err.message) || '未知错误'));
  }
};

/** 建索引去重排队 */
async function enqueueBuild(db, _) {
  try {
    const dup = await db.collection(COLLECTIONS.TASKS)
      .where({ type: 'build_index', status: _.in(['pending', 'running']) }).limit(1).get();
    if ((dup.data || []).length) return;
    await db.collection(COLLECTIONS.TASKS).add({
      data: {
        type: 'build_index', status: 'pending', priority: TASK_PRIORITY.build_index,
        payload: {}, attempts: 0, progress: 0, createTime: nowDate(), updateTime: nowDate(),
      },
    });
  } catch (e) { /* ignore */ }
}
