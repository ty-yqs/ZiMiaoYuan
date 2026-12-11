/**
 * 图库同步：全量 diff（不依赖 cats.updateTime 水位线）
 *
 * 为什么不用水位线：reviewRecord 审核通过照片记录时只 `photos: _.push(...)`，
 * **不更新 cats.updateTime**，靠时间增量会漏掉新照片。
 * 58 只猫 / 604 张图的全量扫描只要 1–2 秒，天然能处理删除、撤回、重复。
 */

const { COLLECTIONS, QUALITY, REVIEW, TASK_PRIORITY } = require('./reid/config');
const { fileTs } = require('./dataset');
const tcb = require('./tcb');
const tasks = require('./tasks');
const log = require('./log')('gallery');

const PENDING_BATCH_LIMIT = 4;

function key(catId, fileId) {
  return `${catId}|${fileId}`;
}

/**
 * 拉取期望入库的照片清单（approved 猫的 photos ∪ avatar，按猫封顶）
 * @returns {Promise<{cats:number, photos:Array<{catId:string,fileId:string}>}>}
 */
async function loadDesiredPhotos(cfg) {
  const rows = await tcb.fetchAll('cats', { status: 'approved' },
    { fields: { cat_name: true, avatar: true, photos: true } });

  const photos = [];
  const seen = new Set();
  const cap = Math.max(1, Number(cfg.galleryPhotosPerCat || 12));
  for (const cat of rows) {
    // 去重后按时间倒序：avatar 永远保留，其余优先取最新的
    const uniq = [];
    const seenLocal = new Set();
    for (const p of [cat.avatar, ...(cat.photos || [])]) {
      if (!p || seenLocal.has(p)) continue;
      seenLocal.add(p);
      uniq.push(p);
    }
    const newest = uniq
      .filter(f => f !== cat.avatar)
      .map((f, i) => ({ f, i, ts: fileTs(f) }))
      .sort((a, b) => (b.ts - a.ts) || (b.i - a.i))
      .map(o => o.f);
    const list = [cat.avatar, ...newest].filter(Boolean).slice(0, cap);

    for (const fileId of list) {
      const k = key(cat._id, fileId);
      if (seen.has(k)) continue;
      seen.add(k);
      photos.push({ catId: cat._id, fileId });
    }
  }
  return { cats: rows.length, photos };
}

/** 拉已有清洗结果（当前 detectorVersion） */
async function loadDetected(meta) {
  const db = tcb.getDB();
  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, { detectorVersion: meta.detectorVersion },
    { fields: { catId: true, fileId: true, quality: true, reviewStatus: true, box: true, active: true } });
  const map = new Map();
  for (const r of rows) map.set(key(r.catId, r.fileId), r);
  return map;
}

/** 拉已有向量（当前 modelVersion + detectorVersion，只取 active） */
async function loadEmbedded(meta) {
  const rows = await tcb.fetchAll(COLLECTIONS.EMBEDDINGS,
    { modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion, active: true },
    { fields: { catId: true, fileId: true } });
  const set = new Set();
  for (const r of rows) set.add(key(r.catId, r.fileId));
  return set;
}

/** 某类任务当前排队数 */
async function pendingCount(type) {
  const db = tcb.getDB();
  const _ = db.command;
  const res = await db.collection(COLLECTIONS.TASKS)
    .where({ type, status: _.in(['pending', 'running']) }).count().catch(() => ({ total: 0 }));
  return Number(res.total || 0);
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 全量 diff 并排任务
 * @param {object} cfg
 * @param {object} meta
 * @param {{full?:boolean}} opts
 */
async function syncGallery(cfg, meta, opts = {}) {
  const { cats, photos } = await loadDesiredPhotos(cfg);
  const desired = new Map();
  for (const p of photos) desired.set(key(p.catId, p.fileId), p);

  const detected = await loadDetected(meta);
  const embedded = await loadEmbedded(meta);

  // 1) 需要检测：期望里有、但当前检测器版本没有记录
  const toDetect = [];
  for (const [k, p] of desired) {
    const d = detected.get(k);
    if (!d) toDetect.push(p);
    // 注意：不要因为 quality=ambiguous 就往检测队列塞——
    // 重检是确定性的，同检测器再跑一遍结果一样，只会产生「跑了但全 skipped」的空任务。
    // 真要重检请走后台「重检」按钮（payload.redetect=true）。
  }

  // 2) 需要提特征：期望里有、清洗通过（ok/provisional）或人工采纳、但还没有当前版本向量
  const toEmbed = [];
  for (const [k, p] of desired) {
    const d = detected.get(k);
    if (!d) continue;
    const usable = d.quality === QUALITY.OK
      || d.reviewStatus === REVIEW.APPROVED
      || d.reviewStatus === REVIEW.PROVISIONAL;
    if (!usable) continue;
    if (!d.box) continue;
    if (embedded.has(k)) continue;
    toEmbed.push({ ...p, box: d.box });
  }

  // 3) 下线：期望里没有的向量
  let demoted = 0;
  const desiredKeys = new Set(desired.keys());
  const activeRows = await tcb.fetchAll(COLLECTIONS.EMBEDDINGS,
    { modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion, active: true },
    { fields: { catId: true, fileId: true } });
  for (const r of activeRows) {
    if (!desiredKeys.has(key(r.catId, r.fileId))) {
      await tcb.coll(COLLECTIONS.EMBEDDINGS)
        .where({ catId: r.catId, fileId: r.fileId, modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion })
        .update({ data: { active: false, updateTime: new Date() } }).catch(() => {});
      demoted++;
    }
  }

  // 4) 排任务（有总量上限，避免任务表被撑爆）
  let enqueuedDetect = 0;
  let enqueuedEmbed = 0;

  if (toDetect.length) {
    const inflight = await pendingCount('detect_photos');
    if (inflight < PENDING_BATCH_LIMIT) {
      const batches = chunk(toDetect, Math.max(1, cfg.detectBatch)).slice(0, PENDING_BATCH_LIMIT - inflight);
      for (const items of batches) {
        await tasks.enqueue({ type: 'detect_photos', payload: { items }, priority: TASK_PRIORITY.detect_photos });
        enqueuedDetect++;
      }
    }
  }

  if (toEmbed.length) {
    const inflight = await pendingCount('embed_photos');
    if (inflight < PENDING_BATCH_LIMIT) {
      const batches = chunk(toEmbed, Math.max(1, cfg.embedBatch)).slice(0, PENDING_BATCH_LIMIT - inflight);
      for (const items of batches) {
        await tasks.enqueue({
          type: 'embed_photos',
          payload: { items: items.map(x => ({ catId: x.catId, fileId: x.fileId, box: x.box })) },
          priority: TASK_PRIORITY.embed_photos,
        });
        enqueuedEmbed++;
      }
    }
  }

  // 5) 全库覆盖检查：所有期望里的图都有当前版本向量 → 排 build_index
  const missingAfter = toEmbed.length + toDetect.length;
  if (!missingAfter) {
    await tasks.enqueue({ type: 'build_index', payload: { reason: 'sync' }, priority: TASK_PRIORITY.build_index, dedupe: true });
  }

  const stats = {
    cats, desiredPhotos: photos.length,
    toDetect: toDetect.length, toEmbed: toEmbed.length, demoted,
    enqueuedDetect, enqueuedEmbed,
  };
  log.info(`sync: 猫=${cats} 期望=${photos.length} 待检测=${toDetect.length} 待提特征=${toEmbed.length} 下线=${demoted} 入队=${enqueuedDetect}+${enqueuedEmbed}`);
  return stats;
}

/** 取下一批待检测的照片（任务 payload 为空时的兜底） */
async function nextDetectBatch(cfg, meta, limit) {
  const { photos } = await loadDesiredPhotos(cfg);
  const detected = await loadDetected(meta);
  const out = [];
  for (const p of photos) {
    if (!detected.has(key(p.catId, p.fileId))) {
      out.push(p);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** 取下一批待提特征的照片 */
async function nextEmbedBatch(cfg, meta, limit) {
  const { photos } = await loadDesiredPhotos(cfg);
  const detected = await loadDetected(meta);
  const embedded = await loadEmbedded(meta);
  const out = [];
  for (const p of photos) {
    const k = key(p.catId, p.fileId);
    const d = detected.get(k);
    if (!d || !d.box) continue;
    const usable = d.quality === QUALITY.OK
      || d.reviewStatus === REVIEW.APPROVED
      || d.reviewStatus === REVIEW.PROVISIONAL;
    if (!usable || embedded.has(k)) continue;
    out.push({ ...p, box: d.box });
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = {
  syncGallery,
  loadDesiredPhotos,
  nextDetectBatch,
  nextEmbedBatch,
  key,
};
