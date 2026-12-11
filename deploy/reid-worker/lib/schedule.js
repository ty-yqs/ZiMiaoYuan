/**
 * 每日定时训练检查
 *
 * 需求：**每天 00:30（服务器本地时间，Asia/Shanghai）准时检查是否有新数据；
 * 如果有，就训练出一个新的模型版本**。
 *
 * 实现要点：
 * - 不依赖系统 cron：Worker 本身就是常驻进程，把它放在 tick 里判断即可（误差 ≤ 一个轮询周期，约 30s）。
 *   好处是无需 sudo、无需额外部署，配置跟着 Worker 走。
 * - **每天只跑一次**：用 reid_sync_state.trainCheckDay 做原子占位，
 *   即使多个 Worker 实例同时在线、或进程频繁重启，也不会重复触发。
 * - 「有没有新数据」用**数据指纹**判断（catId + fileId + box 的 sha1），
 *   指纹和上次成功训练记录一致就跳过，不会白占 GPU。
 * - 还支持「积压兜底」：如果 00:30 那次因为 GPU 忙被回队，任务本身会继续轮巡，不影响。
 */

const { COLLECTIONS, META_ID, SYNC_STATE_ID } = require('./reid/config');
const tcb = require('./tcb');
const log = require('./log')('schedule');
const dataset = require('./dataset');

/** 本地日期串 YYYY-MM-DD（训练计划按服务器本地时区，通常是 Asia/Shanghai） */
function localDay(at = new Date()) {
  const y = at.getFullYear();
  const m = String(at.getMonth() + 1).padStart(2, '0');
  const d = String(at.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 解析 "HH:MM"，非法则回退 00:30 */
function parseSchedule(text) {
  const m = String(text || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: 0, minute: 30, text: '00:30' };
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const minute = Math.min(59, Math.max(0, Number(m[2])));
  return { hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}

/** 今天计划的触发时刻 */
function todayTriggerAt(now, schedule) {
  const t = new Date(now.getTime());
  t.setHours(schedule.hour, schedule.minute, 0, 0);
  return t;
}

/** 读当前线上 meta（只为拿 inputSize 算 configKey；读不到就用默认） */
async function readMeta() {
  try {
    const res = await tcb.coll(COLLECTIONS.META).doc(META_ID).get();
    return res.data || null;
  } catch (e) {
    return null;
  }
}

async function readSyncState() {
  try {
    const res = await tcb.coll(COLLECTIONS.SYNC_STATE).doc(SYNC_STATE_ID).get();
    return res.data || {};
  } catch (e) {
    return {};
  }
}

/**
 * 原子占位：只有把 trainCheckDay 改成今天的那个调用者才继续
 * @returns {Promise<boolean>}
 */
/**
 * 占位「今天已检查过」——必须是真正的 CAS
 *
 * 早期是「先读再写」，两个 Worker 同时跑到 00:30 会都读到旧值、都写成功，
 * 于是各排一个 train 任务（白占两次 GPU）。这里把条件写进 where：
 * 只有 trainCheckDay != 今天的那个请求才能更新成功。
 */
async function claimToday(day) {
  const db = tcb.getDB();
  const _ = db.command;
  try {
    const cas = await tcb.coll(COLLECTIONS.SYNC_STATE)
      .where({ _id: SYNC_STATE_ID, trainCheckDay: _.neq(day) })
      .update({ trainCheckDay: day, trainCheckAt: new Date(), updateTime: new Date() });
    const updated = cas && cas.stats ? cas.stats.updated : 0;
    if (updated === 1) return true;

    // 文档不存在（首次运行）→ 用 add 抢主键，冲突即说明别人已建
    const st = await readSyncState();
    if (!st || !st._id) {
      const ok = await tcb.coll(COLLECTIONS.SYNC_STATE).add({
        _id: SYNC_STATE_ID, trainCheckDay: day, trainCheckAt: new Date(), updateTime: new Date(),
      }).then(() => true).catch(() => false);
      return ok;
    }
    return false;
  } catch (e) {
    log.warn(`占位今日训练检查失败: ${e.message}`);
    return false;
  }
}

/**
 * 释放今日占位（检查过程出错时调用）
 *
 * 早期是「先占位、后干活」：占位成功后任何一步抛错都只返回 skipped:error，
 * 但 trainCheckDay 已经是今天 → 当天不会再检查。自动训练无人值守，
 * 一次网络抖动就等于丢掉一整天的训练机会。
 */
async function releaseToday(day) {
  try {
    const db = tcb.getDB();
    const _ = db.command;
    await tcb.coll(COLLECTIONS.SYNC_STATE)
      .where({ _id: SYNC_STATE_ID, trainCheckDay: day })
      .update({ trainCheckDay: '', trainCheckReleasedAt: new Date(), updateTime: new Date() });
    void _;
  } catch (e) {
    /* 忽略 */
  }
}

/** 是否已有排队中/进行中的训练任务 */
async function hasPendingTrainTask() {
  const db = tcb.getDB();
  const _ = db.command;
  try {
    const res = await db.collection(COLLECTIONS.TASKS)
      .where({ type: 'train', status: _.in(['pending', 'running']) }).limit(1).get();
    return (res.data || []).length > 0;
  } catch (e) {
    return false;
  }
}

/**
 * 每日检查主入口（在 Worker tick 里调用，幂等）
 * @param {object} cfg
 * @param {object} tasks 任务模块（注入以避免循环依赖）
 * @returns {Promise<object>} 本次检查结果（用于日志/测试）
 */
async function maybeRunDailyTrainCheck(cfg, tasks) {
  if (!cfg.trainAutoEnabled) return { skipped: 'disabled' };

  const now = new Date();
  const schedule = parseSchedule(cfg.trainSchedule);
  const triggerAt = todayTriggerAt(now, schedule);
  if (now.getTime() < triggerAt.getTime()) {
    return { skipped: 'too_early', schedule: schedule.text };
  }

  const day = localDay(now);
  const claimed = await claimToday(day);
  if (!claimed) return { skipped: 'already_checked_today', day, schedule: schedule.text };

  // ===== 今天第一次检查 =====
  try {
    const meta = await readMeta();
    // 先补新猫进评估集（老猫的不动），保证这里算的签名与 trainer 完全一致
    try {
      const evalSplit = require('./evalSplit');
      await evalSplit.ensureSplit();
      await evalSplit.topUpSplit();
    } catch (e) {
      log.warn(`评估集补新猫失败（不影响判定）: ${e && e.message}`);
    }

    // 必须与 trainer 同口径（含排除固定评估集），否则签名永远对不上、每天重训
    const set = await dataset.loadTrainingSetWithEvalSplit(cfg);
    const last = await dataset.lastTrainedSignature();

    // 判定要同时看两件事：
    //   ① 数据有没有变（新照片 / 新猫 / 重新检测导致框变）
    //   ② 训练超参有没有变（epochs / 输入尺寸 / backbone / embed-dim）
    // 只看①的话，改了超参也永远不会重训（这是实测发现的漏洞）。
    const configKey = dataset.trainingConfigKey(cfg, meta);

    const result = {
      day,
      schedule: schedule.text,
      items: set.items,
      cats: set.cats,
      multiCatExcluded: set.multiCatExcluded,
      signature: set.signature.slice(0, 12),
      lastSignature: last ? String(last.signature).slice(0, 12) : '',
      configKey,
      lastConfigKey: last ? (last.configKey || '') : '',
      lastVersion: last ? last.version : '',
    };

    if (set.items === 0 || set.cats < 2) {
      log.warn(`每日训练检查：可用数据不足（${set.items} 张 / ${set.cats} 只猫），跳过`);
      return { ...result, action: 'skip_no_data' };
    }

    const dataChanged = !last || last.signature !== set.signature;
    const configChanged = !last || (last.configKey || '') !== configKey;

    if (!dataChanged && !configChanged) {
      log.info(`每日训练检查：数据与超参均无变化（数据 ${result.signature} / 超参 ${configKey}），不训练`);
      return { ...result, action: 'skip_unchanged' };
    }

    const reason = dataChanged && configChanged ? '数据与超参都有变化'
      : dataChanged ? '有新数据' : '训练超参有变化';
    log.info(`每日训练检查：${reason}（数据 ${result.lastSignature || '无'} → ${result.signature}；超参 ${result.lastConfigKey || '无'} → ${configKey}）`);

    if (await hasPendingTrainTask()) {
      log.info('每日训练检查：已有训练任务在排队/执行，本次不重复入队');
      return { ...result, action: 'skip_task_exists' };
    }

    const enq = await tasks.enqueue({
      type: 'train',
      payload: {
        by: 'daily-00:30',
        dataSignature: set.signature,
        configKey,
        changed: { data: dataChanged, config: configChanged },
        auto: true,
      },
    });
    log.info(`每日训练检查：已入队 train ${enq.taskId}（${reason}）`);
    return { ...result, action: 'enqueued', taskId: enq.taskId };
  } catch (err) {
    log.error(`每日训练检查失败: ${err && err.message}`);
    // 释放占位，允许今天再试（否则一次抖动丢一整天）
    await releaseToday(day);
    return { skipped: 'error', error: String(err && err.message), releasedPlaceholder: true };
  }
}

module.exports = {
  readMeta,
  releaseToday,
  localDay,
  parseSchedule,
  todayTriggerAt,
  readSyncState,
  claimToday,
  hasPendingTrainTask,
  maybeRunDailyTrainCheck,
};
