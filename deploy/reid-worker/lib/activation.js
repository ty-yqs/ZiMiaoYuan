/**
 * 蓝绿启用（pending activation）
 *
 * 解决什么问题：训练出一个更好的模型后，如果立刻把 meta.modelVersion 改掉，
 * 就必须把全库照片按新模型重提特征（249~320 张图，CPU 上要 10 分钟），
 * 而新 pack 还建不出来 —— 这期间 meta.packFileId 是空的，
 * 云函数 search 直接抛 NOT_READY，用户看到「识猫正在准备中」。
 * 也就是「每晚自动训练 = 每晚 10 分钟不可用」。
 *
 * 做法：训练通过门禁后**不马上改 meta**，而是把「待启用版本」记到 sync_state，
 * 线上继续用旧模型 + 旧 pack 服务。Worker 按待启用版本提特征、建 pack，
 * 等覆盖率达到要求后，由 indexer **一次性原子切换** modelVersion + packFileId，
 * 全程线上无中断；切换失败也只是继续用旧版本，不影响可用性。
 *
 * 存储：reid_sync_state/state 文档里的 `pendingModel` 字段（不占额外集合）。
 */

const tcb = require('./tcb');
const log = require('./log')('activation');

const SYNC_STATE_COLLECTION = 'reid_sync_state';
const SYNC_STATE_ID = 'state';

async function readState() {
  try {
    const res = await tcb.coll(SYNC_STATE_COLLECTION).doc(SYNC_STATE_ID).get();
    return res.data || {};
  } catch (e) {
    return {};
  }
}

/** 读取待启用模型（没有则 null） */
async function getPending() {
  const st = await readState();
  const p = st.pendingModel;
  if (!p || !p.version || !p.modelFileId) return null;
  // 超过 24 小时还没切换成功 → 视为失败，避免永远卡在 pending
  const at = p.at ? new Date(p.at).getTime() : 0;
  if (at && Date.now() - at > 24 * 3600 * 1000) {
    log.warn(`待启用版本 ${p.version} 已超时 24h，放弃并清理（线上继续用旧版本）`);
    await clearPending('timeout');
    return null;
  }
  return p;
}

/** 登记待启用模型 */
async function setPending(payload) {
  const doc = { ...payload, at: new Date() };
  await tcb.coll(SYNC_STATE_COLLECTION).doc(SYNC_STATE_ID).update({
    pendingModel: doc,
    updateTime: new Date(),
  }).catch(async () => {
    // 文档不存在时补建
    await tcb.coll(SYNC_STATE_COLLECTION).doc(SYNC_STATE_ID).set({
      pendingModel: doc,
      updateTime: new Date(),
    }).catch(() => {});
  });
  log.info(`已登记待启用版本 ${payload.version}：线上继续服务旧版本，等新索引就绪后原子切换`);
  return doc;
}

/** 清理待启用（切换成功 / 放弃） */
async function clearPending(reason = '') {
  try {
    const db = tcb.getDB();
    await db.collection(SYNC_STATE_COLLECTION).doc(SYNC_STATE_ID).update({
      pendingModel: null,
      pendingClearedAt: new Date(),
      pendingClearedReason: reason,
      updateTime: new Date(),
    });
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 目标版本：有 pending 就用 pending，否则用线上 meta
 *
 * 检测/提特征/建索引都必须用「目标模型」而不是「线上模型」：
 * 只有把 pending 版本的向量算出来，才能建出可供切换的新 pack。
 */
async function resolveTarget(meta) {
  const pending = await getPending();
  if (!pending) {
    return { meta, pending: null, isPending: false };
  }
  return {
    pending,
    isPending: true,
    meta: {
      ...meta,
      modelVersion: pending.version,
      modelFileId: pending.modelFileId,
      modelSha256: pending.modelSha256,
      dim: pending.dim != null ? pending.dim : meta.dim,
      inputSize: pending.inputSize != null ? pending.inputSize : meta.inputSize,
    },
  };
}

module.exports = { getPending, setPending, clearPending, resolveTarget, readState };
