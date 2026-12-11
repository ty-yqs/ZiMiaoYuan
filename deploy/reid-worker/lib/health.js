/**
 * Worker 心跳：写 reid_workers 集合，后台据此显示在线/离线与队列深度
 */

const { COLLECTIONS } = require('./reid/config');
const tcb = require('./tcb');
const gpu = require('./gpu');
const log = require('./log')('health');

let lastGpu = null;
let lastGpuAt = 0;

/** 缓存 GPU 摘要 30s，避免心跳把 nvidia-smi 打爆 */
async function gpuSummary() {
  if (Date.now() - lastGpuAt < 30000 && lastGpu) return lastGpu;
  try {
    const list = await gpu.listGpus();
    lastGpu = list.map(g => ({ index: g.index, freeMb: g.freeMb, util: g.util }));
  } catch (e) {
    lastGpu = [];
  }
  lastGpuAt = Date.now();
  return lastGpu;
}

async function heartbeat(cfg, { meta, queue, status = 'ok' } = {}) {
  try {
    const now = new Date();
    const gpus = await gpuSummary();
    await sweepStaleWorkers(cfg).catch(() => {});
    await tcb.coll(COLLECTIONS.WORKERS).doc(cfg.workerId).set({
      data: {
        _id: cfg.workerId,
        lastSeen: now,
        status,
        host: require('os').hostname(),
        pid: process.pid,
        nodeVersion: process.version,
        modelVersion: (meta && meta.modelVersion) || '',
        detectorVersion: (meta && meta.detectorVersion) || '',
        packReady: !!(meta && meta.packFileId),
        queueDepth: queue ? queue.pending : 0,
        queueRunning: queue ? queue.running : 0,
        gpus,
        version: '1.0.0',
        updateTime: now,
      },
    });
  } catch (err) {
    log.warn(`心跳写入失败: ${err.message}`);
  }
}

/**
 * 清掉长期不在线的历史 Worker 记录
 *
 * 每 20 次心跳跑一次（约 7 分钟），最多删 20 条，避免心跳把写配额吃掉。
 * 这些记录是「同一台机器重启后残留」的，留着只会让后台显示一堆离线。
 */
let sweepTick = 0;
async function sweepStaleWorkers(cfg, maxAgeMs = 3 * 24 * 3600 * 1000) {
  sweepTick++;
  if (sweepTick % 20 !== 0) return 0;
  try {
    const db = tcb.getDB();
    const _ = db.command;
    const cutoff = new Date(Date.now() - maxAgeMs);
    const res = await db.collection(COLLECTIONS.WORKERS)
      .where({ _id: _.neq(cfg.workerId), lastSeen: _.lt(cutoff) })
      .limit(20).get();
    let n = 0;
    for (const w of res.data || []) {
      await db.collection(COLLECTIONS.WORKERS).doc(w._id).remove().catch(() => {});
      n++;
    }
    if (n) log.info(`清理历史 Worker 记录 ${n} 条（>3 天未心跳）`);
    return n;
  } catch (e) {
    return 0;
  }
}

module.exports = { heartbeat, gpuSummary, sweepStaleWorkers };
