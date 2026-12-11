/**
 * 任务协议：原子认领 / 心跳续租 / 幂等完成 / 失败退避 / 过期回收
 *
 * 关键点（都是踩过的坑）：
 * - 认领必须 `where({_id, status:'pending'})` + `stats.updated === 1`，否则双 Worker 会双跑
 * - 长任务靠心跳续 `leaseUntil`；Worker 被杀后租约过期，任务可被重新认领
 * - 「显存不够」不是失败：用 RetryLater 回队，attempts 不增加，避免把任务烧成 failed
 * - 完成操作校验 leaseToken，重复 complete 不会写脏数据
 */

const { COLLECTIONS, TASK_PRIORITY } = require('./reid/config');
const tcb = require('./tcb');
const log = require('./log')('tasks');

const MAX_ATTEMPTS = 3;
const DEFAULT_LEASE_MS = {
  detect_photos: 90 * 1000,
  embed_photos: 90 * 1000,
  build_index: 3 * 60 * 1000,
  train: 60 * 60 * 1000,
  cleanup: 60 * 1000,
};

/** 租约过期回收上限：超过就判失败，避免坏任务无限循环 */
const MAX_REAPS = 5;

function now() { return new Date(); }

/**
 * 取一条可执行任务（带 notBefore 退避过滤）
 * @param {string} workerId
 * @param {string[]} [types] 只认领这些类型（流水线用，避免「认领了又归还」的抖动）
 */
async function claimNext(workerId, types) {
  const db = tcb.getDB();
  const _ = db.command;
  const where = { status: 'pending' };
  if (Array.isArray(types) && types.length) where.type = _.in(types);
  // notBefore 必须下推到查询：只在内存里过滤前 10 条会「饿死」后面的可执行任务
  // （队首全是退避中的任务时，第 11 条明明可执行也拿不到）
  const res = await db.collection(COLLECTIONS.TASKS)
    .where(where)
    .orderBy('priority', 'desc')
    .orderBy('createTime', 'asc')
    .limit(20)
    .get();

  const candidates = (res.data || []).filter(x => !x.notBefore || new Date(x.notBefore).getTime() <= now().getTime());
  if (!candidates.length) return null;

  // CAS 失败（被别的 Worker 抢走）时继续试下一个候选，而不是直接空手而归
  for (const task of candidates) {
  const leaseToken = `${workerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const leaseMs = DEFAULT_LEASE_MS[task.type] || 3 * 60 * 1000;
  const upd = await db.collection(COLLECTIONS.TASKS)
    .where({ _id: task._id, status: 'pending' })
    .update({
      data: {
        status: 'running',
        leaseToken,
        leaseUntil: new Date(Date.now() + leaseMs),
        workerId,
        startedAt: now(),
        progress: 1,
        updateTime: now(),
      },
    });

  const updated = upd && upd.stats ? upd.stats.updated : 0;
  if (updated !== 1) continue;   // 被别人抢了 → 试下一个候选

  return { ...task, leaseToken, leaseUntilMs: leaseMs };
  }   // end for candidates
  return null;
}

/** 续租（返回 false 表示租约已丢，应该中止任务） */
async function heartbeat(task) {
  const db = tcb.getDB();
  const leaseMs = task.leaseUntilMs || DEFAULT_LEASE_MS[task.type] || 60000;
  const upd = await db.collection(COLLECTIONS.TASKS)
    .where({ _id: task._id, status: 'running', leaseToken: task.leaseToken })
    .update({ data: { leaseUntil: new Date(Date.now() + leaseMs), updateTime: now() } });
  return !!(upd && upd.stats && upd.stats.updated === 1);
}

/** 更新进度（失败不影响主流程） */
async function reportProgress(task, progress) {
  try {
    await tcb.getDB().collection(COLLECTIONS.TASKS)
      .where({ _id: task._id, leaseToken: task.leaseToken })
      .update({ data: { progress: Math.max(1, Math.min(99, Math.round(progress))), updateTime: now() } });
  } catch (e) { /* ignore */ }
}

/** 幂等完成：已完成的任务直接返回，不重复写 */
async function complete(task, result = {}) {
  const db = tcb.getDB();
  const upd = await db.collection(COLLECTIONS.TASKS)
    .where({ _id: task._id, status: 'running', leaseToken: task.leaseToken })
    .update({
      data: {
        status: 'done',
        progress: 100,
        result,
        leaseToken: '',
        leaseUntil: null,
        doneTime: now(),
        updateTime: now(),
      },
    });
  const updated = upd && upd.stats ? upd.stats.updated : 0;
  if (!updated) {
    log.warn(`complete 时租约已失效（任务可能被回收）: ${task._id}`);
    return false;
  }
  return true;
}

/**
 * 失败处理
 * @param {object} task
 * @param {Error} err
 */
async function fail(task, err) {
  const db = tcb.getDB();
  const message = String((err && err.message) || err || '未知错误').slice(0, 300);
  const attempts = Number(task.attempts || 0);

  // 瞬时云凭证/网络错误：不消耗尝试次数，回队重试。
  // 实测遇到过 INVALID_CREDENTIALS 一闪而过（同一进程随后读库上传都正常），
  // 如果按失败处理会白白烧掉 attempts，把任务判死。
  const transient = /INVALID_CREDENTIALS|Credentials are invalid|getaddrinfo|ETIMEDOUT|ECONNRESET|socket hang up/i
    .test(String((err && err.message) || ''));
  if (transient && !(err && err.retryLater)) {
    err.retryLater = true;
    err.delayMs = 30000;
    log.warn(`疑似瞬时错误，按回队处理（不计失败）：${String((err && err.message) || '').slice(0, 120)}`);
  }

  // 状态写回必须是 CAS：只允许「我仍然持有这个租约」时改状态。
  // 否则会出现灾难性后果：A 的租约过期被判死 → B 认领并跑完写成 done →
  // A 迟到的 fail() 又把它改回 pending（已完成任务复活），或踩掉 B 的租约导致第三次执行。
  const leaseWhere = { _id: task._id, status: 'running', leaseToken: task.leaseToken };
  const applyState = async (data) => {
    const res = await db.collection(COLLECTIONS.TASKS).where(leaseWhere).update({ data });
    const updated = Number((res && res.stats && res.stats.updated) || 0);
    return updated === 1;
  };

  // 回队次数也要有上限：一个永远超时的任务不能无限低频率重试下去
  const MAX_RETRY_LATER = 60;
  const canRetryLater = Number(task.retryCount || 0) < MAX_RETRY_LATER;

  // 显存不够 / 依赖暂时不可用 → 回队轮巡，不算失败
  if (err && err.retryLater && canRetryLater) {
    const delay = Number(err.delayMs || 60000);
    const ok = await applyState({
      status: 'pending',
      progress: 0,
      attempts,
      retryCount: Number(task.retryCount || 0) + 1,
      notBefore: new Date(Date.now() + delay),
      lastError: message,
      leaseToken: '',
      leaseUntil: null,
      updateTime: now(),
    });
    if (!ok) {
      log.warn(`租约已失效，放弃写回状态（可能有其它 Worker 接手）: ${task.type} ${task._id}`);
      return 'lease_lost';
    }
    log.warn(`任务回队等待（${Math.round(delay / 1000)}s 后重试）: ${task.type} ${task._id} — ${message}`);
    return 'retry_later';
  }

  const nextAttempts = attempts + 1;
  const willRetry = nextAttempts < MAX_ATTEMPTS;
  const backoff = Math.min(30 * 60 * 1000, 60 * 1000 * Math.pow(2, nextAttempts));

  const ok = await applyState({
    status: willRetry ? 'pending' : 'failed',
    progress: willRetry ? 0 : 100,
    attempts: nextAttempts,
    error: message,
    notBefore: willRetry ? new Date(Date.now() + backoff) : null,
    leaseToken: '',
    leaseUntil: null,
    updateTime: now(),
  });
  if (!ok) {
    log.warn(`租约已失效，放弃写回失败状态: ${task.type} ${task._id}`);
    return 'lease_lost';
  }

  log.error(`任务失败(${nextAttempts}/${MAX_ATTEMPTS})${willRetry ? '，稍后重试' : '，已放弃'}: ${task.type} ${task._id} — ${message}`);
  return willRetry ? 'retry' : 'failed';
}

/** 主动放弃当前任务：把租约还回 pending，下次（含其它 Worker）可立即认领 */
async function abandon(task, reason = 'worker 退出') {
  try {
    await tcb.getDB().collection(COLLECTIONS.TASKS)
      .where({ _id: task._id, status: 'running', leaseToken: task.leaseToken })
      .update({
        data: {
          status: 'pending',
          progress: 0,
          notBefore: new Date(Date.now() + 2000),
          leaseToken: '',
          leaseUntil: null,
          lastError: reason,
          updateTime: now(),
        },
      });
    log.warn(`已放弃任务并归还租约: ${task.type} ${task._id}`);
  } catch (e) {
    log.warn(`归还租约失败: ${e.message}`);
  }
}

/** 回收租约过期的任务（Worker 崩溃/被杀） */
async function reapExpired(workerId) {
  const db = tcb.getDB();
  const _ = db.command;
  const res = await db.collection(COLLECTIONS.TASKS)
    .where({ status: 'running', leaseUntil: _.lt(now()) })
    .limit(20)
    .get();
  const rows = res.data || [];
  let reaped = 0;
  for (const t of rows) {
    const reapCount = Number(t.reapCount || 0) + 1;
    const willRetry = reapCount < MAX_REAPS;
    const upd = await db.collection(COLLECTIONS.TASKS)
      .where({ _id: t._id, status: 'running' })
      .update({
        data: {
          status: willRetry ? 'pending' : 'failed',
          progress: willRetry ? 0 : 100,
          // 注意：租约过期不增加 attempts——它通常是「Worker 被重启/被杀」，
          // 不是任务本身有问题。用 reapCount 单独计数并设上限。
          reapCount,
          error: willRetry ? `租约过期回收（${t.workerId || '未知 worker'}）` : '回收次数过多，判定失败',
          leaseToken: '',
          leaseUntil: null,
          notBefore: willRetry ? new Date(Date.now() + 5000) : null,
          updateTime: now(),
        },
      });
    if (upd && upd.stats && upd.stats.updated) reaped++;
  }
  if (reaped) log.warn(`回收了 ${reaped} 个租约过期任务，worker=${workerId}`);
  return reaped;
}

/** 入队（去重由调用方决定） */
async function enqueue({ type, payload = {}, priority, dedupe = false }) {
  const db = tcb.getDB();
  const _ = db.command;
  if (dedupe) {
    const dup = await db.collection(COLLECTIONS.TASKS)
      .where({ type, status: _.in(['pending', 'running']) }).limit(1).get();
    if ((dup.data || []).length) return { taskId: dup.data[0]._id, reused: true };
  }
  const res = await db.collection(COLLECTIONS.TASKS).add({
    data: {
      type,
      status: 'pending',
      priority: priority != null ? priority : (TASK_PRIORITY[type] || 10),
      payload,
      attempts: 0,
      progress: 0,
      notBefore: new Date(0),
      createTime: now(),
      updateTime: now(),
    },
  });
  return { taskId: res._id, reused: false };
}

/** 队列深度（心跳上报用） */
async function queueDepth() {
  const db = tcb.getDB();
  const _ = db.command;
  const [pending, running] = await Promise.all([
    db.collection(COLLECTIONS.TASKS).where({ status: 'pending' }).count().catch(() => ({ total: 0 })),
    db.collection(COLLECTIONS.TASKS).where({ status: 'running' }).count().catch(() => ({ total: 0 })),
  ]);
  return { pending: Number(pending.total || 0), running: Number(running.total || 0) };
}

module.exports = {
  MAX_ATTEMPTS,
  MAX_REAPS,
  abandon,
  claimNext,
  heartbeat,
  reportProgress,
  complete,
  fail,
  reapExpired,
  enqueue,
  queueDepth,
};
