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

module.exports = { heartbeat, gpuSummary };
