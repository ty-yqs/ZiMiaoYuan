#!/usr/bin/env node
/**
 * reid-worker — 校内 Worker 主进程
 *
 * 职责（全部出站，云端永不反连）：
 *   1. 每 REID_POLL_MS 轮询 reid_tasks，原子认领并执行
 *   2. 空闲时做图库全量 diff（每 REID_SCAN_INTERVAL_MS 或 dirty 信号）
 *   3. 检测裁猫 / ONNX CPU 提特征 / 建索引发布
 *   4. 训练任务：自动挑最空闲 GPU，显存不够就回队轮巡
 *
 * 设计纪律：
 *   - GPU 只在训练时占用；提特征走 CPU
 *   - 任务可重入、可重试、幂等；租约过期可被回收
 *   - Worker 离线时云端仍可用（读最后一次发布的索引）
 */

const fs = require('fs');
const path = require('path');

const { loadConfig } = require('./lib/env');
const log = require('./lib/log');
const tcb = require('./lib/tcb');
const tasks = require('./lib/tasks');
const gallery = require('./lib/gallery');
const pipeline = require('./lib/pipeline');
const indexer = require('./lib/indexer');
const trainer = require('./lib/trainer');
const schedule = require('./lib/schedule');
const { createRunner } = require('./lib/runner');
const activation = require('./lib/activation');
const engineMod = require('./lib/engine');
const health = require('./lib/health');
const { RetryLater } = require('./lib/gpu');
const { COLLECTIONS, QUALITY } = require('./lib/reid/config');

const cfg = loadConfig();
log.setLevel(cfg.logLevel);
const mainLog = log.create('worker');

let running = true;
let lastScanAt = 0;
let lastHeartbeatAt = 0;
let currentTask = null;

function ensureDirs() {
  for (const d of [cfg.dataDir, cfg.imagesDir, cfg.cacheDir, cfg.logDir,
    path.join(cfg.dataDir, 'manifests'), path.join(cfg.dataDir, 'artifacts')]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Worker 是否被管理员显式暂停
 *
 * 刻意**不看 aiOpen**：aiOpen 是「付费 AI（对话/生图）总闸」，
 * 而 Worker 做的是检测/提特征/建索引——不花钱、不对外暴露。
 * 若跟着 aiOpen 一起停，就会出现「想把索引准备好再上线」却怎么也准备不了。
 */
async function isWorkerPaused() {
  try {
    const res = await tcb.coll('settings').doc('global').get();
    return !!(res && res.data && res.data.reidWorkerPaused === true);
  } catch (e) {
    return false;
  }
}

/** 图库同步节流：dirtyAt 优先，其次时间间隔 */
async function shouldScan() {
  const now = Date.now();
  try {
    const res = await tcb.coll(COLLECTIONS.SYNC_STATE).doc('state').get();
    const st = (res && res.data) || {};
    const lastScan = st.lastScanAt ? new Date(st.lastScanAt).getTime() : 0;
    const dirtyAt = st.dirtyAt ? new Date(st.dirtyAt).getTime() : 0;
    if (dirtyAt > lastScan) return true;
  } catch (e) { /* 没有 state 文档 */ }
  return now - lastScanAt > cfg.scanIntervalMs;
}

async function doScan(meta) {
  try {
    // 按「目标版本」扫描：若存在待启用模型，要提的是它的特征（线上仍用旧模型服务）
  const { meta: targetMeta } = await activation.resolveTarget(meta);
  const stats = await gallery.syncGallery(cfg, targetMeta, { full: false });
    lastScanAt = Date.now();
    // 注意：这里必须用 update 而不是 set。
    // 同一个 state 文档里还有 lastTrainAt / lastTrainVersion / trainCheckDay，
    // 一旦用整文档 set，这些字段会被冲掉（曾导致「上次训练」永远显示为空）。
    const patch = {
      lastScanAt: new Date(lastScanAt),
      photoCount: stats.desiredPhotos,
      catCount: stats.cats,
      updateTime: new Date(),
    };
    try {
      const upd = await tcb.coll(COLLECTIONS.SYNC_STATE).doc('state').update(patch);
      if (!(upd && upd.stats && upd.stats.updated)) {
        await tcb.coll(COLLECTIONS.SYNC_STATE).add({ _id: 'state', ...patch });
      }
    } catch (e) {
      // 文档不存在时 add
      try { await tcb.coll(COLLECTIONS.SYNC_STATE).add({ _id: 'state', ...patch }); } catch (e2) { /* ignore */ }
    }
    return stats;
  } catch (err) {
    mainLog.error(`图库同步失败: ${err.message}`);
    return null;
  }
}

/** 清理过期查询日志（云数据库没有自动 TTL） */
async function cleanupQueries() {
  const db = tcb.getDB();
  const _ = db.command;
  let deleted = 0;
  for (let i = 0; i < 20; i++) {
    const res = await db.collection(COLLECTIONS.QUERIES)
      .where({ expireAt: _.lt(new Date()) }).limit(100).get();
    const rows = res.data || [];
    if (!rows.length) break;
    for (const r of rows) {
      try {
        await db.collection(COLLECTIONS.QUERIES).doc(r._id).remove();
        deleted++;
      } catch (e) { /* ignore */ }
    }
    if (rows.length < 100) break;
  }
  return { deleted };
}

/** 单次 tick */
let runTask = null;   // 由 main() 用 createRunner 注入

async function tick() {
  mainLog.debug('tick: reap');
  await tasks.reapExpired(cfg.workerId);
  mainLog.debug('tick: queue');

  const queue = await tasks.queueDepth().catch(() => ({ pending: 0, running: 0 }));
  mainLog.debug(`tick: queue=${JSON.stringify(queue)}`);
  if (Date.now() - lastHeartbeatAt > 20000) {
    lastHeartbeatAt = Date.now();
    await health.heartbeat(cfg, { meta: await engineMod.readMeta(), queue, status: 'ok' });
  }

  if (await isWorkerPaused()) {
    mainLog.debug('管理员暂停了 Worker（reidWorkerPaused=true）');
    return false;
  }

  // ===== 每日定时训练检查（默认 00:30）=====
  // 幂等：每天只做一次（reid_sync_state.trainCheckDay 原子占位）；
  // 数据指纹没变就跳过，有变化才入队 train。
  try {
    const chk = await schedule.maybeRunDailyTrainCheck(cfg, tasks);
    if (chk && chk.action) {
      mainLog.info(`每日训练检查: ${chk.action}${chk.taskId ? '(' + chk.taskId + ')' : ''}${chk.signature ? ' sig=' + chk.signature : ''}`);
    }
  } catch (e) {
    mainLog.warn(`每日训练检查异常: ${e && e.message}`);
  }

  mainLog.debug('tick: claim');
  const task = await tasks.claimNext(cfg.workerId);
  mainLog.debug(`tick: task=${task ? task.type : 'none'}`);
  if (!task) {
    mainLog.debug('tick: getEngine');
    let metaInfo = { meta: null, engine: null };
    try {
      metaInfo = await engineMod.getEngine(cfg);
    } catch (e) {
      mainLog.warn(`加载引擎失败（跳过本轮扫描）: ${e && e.message}`);
    }
    mainLog.debug(`tick: meta=${metaInfo.meta ? metaInfo.meta.modelVersion : 'null'}`);
    if (metaInfo.meta && await shouldScan()) {
      mainLog.debug('tick: doScan');
      await doScan(metaInfo.meta);
      return true;
    }
    return false;
  }

  mainLog.info(`认领任务 ${task.type} ${task._id} (attempts=${task.attempts || 0})`);

  currentTask = task;
  // 租约丢失要立即中止：继续跑等于「和新持有者并发执行同一个任务」
  // （训练会撞 GPU、建索引会重复上传并覆盖 meta），而且结果也写不回去。
  let leaseLost = false;
  const hbTimer = setInterval(() => {
    tasks.heartbeat(task).then(ok => {
      if (!ok) {
        leaseLost = true;
        mainLog.warn(`租约已失效，本次执行结果将作废: ${task._id}`);
      }
    }).catch(() => {});
  }, 15000);

  try {
    const result = await runTask(task);
    if (leaseLost) {
      mainLog.warn(`任务 ${task.type} ${task._id} 租约已失效，不写回结果（由新持有者完成）`);
    } else {
      const done = await tasks.complete(task, result);
      if (done === false) {
        mainLog.error(`任务完成写回失败（租约可能已被回收）: ${task.type} ${task._id}`);
        incompleteResults.push({ taskId: task._id, type: task.type, result });
      } else {
        mainLog.info(`任务完成 ${task.type} ${task._id}: ${JSON.stringify(result).slice(0, 300)}`);
      }
    }
  } catch (err) {
    // RetryLater（显存不够/依赖暂不可用）与真实失败都走 fail()，由它决定回队还是判失败
    await tasks.fail(task, err);
  } finally {
    clearInterval(hbTimer);
    currentTask = null;
  }
  return true;
}

/** 写回失败的结果暂存（仅日志用，避免「看起来成功其实没写库」） */
const incompleteResults = [];

function shutdown(signal) {
  mainLog.warn(`收到 ${signal}，准备退出`);
  running = false;
  // 正在训练时必须杀掉进程组：run.sh stop 等 30 秒就会 SIGKILL，
  // 留着 Python 孤儿会一直占着 GPU，而下一次训练会「接管」已死的锁文件 → 同卡并发。
  try {
    const killed = trainer.killActiveTraining();
    if (killed) mainLog.warn('已向训练进程组发送终止信号');
  } catch (e) { /* ignore */ }
  // 把执行中的任务主动还回队列（否则要等租约过期才能被其它 Worker 接手）
  if (currentTask) {
    const t = currentTask;
    tasks.abandon(t, `worker 退出(${signal})`).catch(() => {});
    mainLog.warn(`已归还执行中任务 ${t.type} ${t._id}`);
  }
}

async function main() {
  ensureDirs();
  if (!cfg.secretId || !cfg.secretKey) {
    mainLog.error('缺少 TCB 凭证。请在 ~/.config/reid-worker/env 里配置 SecretId/SecretKey');
    process.exit(2);
  }
  tcb.init(cfg);

  mainLog.info(`启动 worker=${cfg.workerId} env=${cfg.env} dataDir=${cfg.dataDir}`);
  try {
    const gpus = await health.gpuSummary();
    mainLog.info(`GPU: ${gpus.map(g => `#${g.index} ${g.freeMb}MB/${g.util}%`).join(', ') || '不可见'}`);
  } catch (e) { /* ignore */ }

  runTask = createRunner({
    cfg, engineMod, gallery, pipeline, indexer, trainer, tasks, cleanupQueries,
  });

  const meta = await engineMod.readMeta();
  if (!meta) {
    mainLog.warn('reid_index_meta 还没有模型信息；请先执行 deploy/reid/scripts/bootstrap-artifacts.js 上传模型');
  } else {
    mainLog.info(`当前模型: ${meta.modelVersion} / 检测器 ${meta.detectorVersion} / pack=${meta.packFileId ? '已发布' : '待构建'}`);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  while (running) {
    let didWork = false;
    try {
      didWork = await tick();
    } catch (err) {
      mainLog.error(`tick 异常: ${err && err.stack ? err.stack : err}`);
    }
    if (!running) break;
    if (didWork) {
      // 有积压就接着干，只歇一小会儿；避免首次全库导入要等几十个 30s 轮询
      await sleep(1000);
    } else {
      // 空闲时 30s ± 5s 抖动，避免多实例同频
      await sleep(cfg.pollMs + Math.floor(Math.random() * 5000));
    }
  }

  // 退出前把还没跑完的任务租约还回去，别让下次启动白等一个租约周期
  if (currentTask) {
    await tasks.abandon(currentTask, 'worker 退出');
    currentTask = null;
  }

  const queue = await tasks.queueDepth().catch(() => ({ pending: 0, running: 0 }));
  await health.heartbeat(cfg, { meta: await engineMod.readMeta(), queue, status: 'stopped' });
  mainLog.info('已退出');
  process.exit(0);
}

main().catch(err => {
  // eslint-disable-next-line no-console
  console.error('[worker] 启动失败:', err && err.stack ? err.stack : err);
  process.exit(1);
});
