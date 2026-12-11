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
/**
 * 期望进检索库的照片清单
 *
 * 选图规则（三部分，缺一不可）：
 *   1. avatar —— 猫的头像，永远保留
 *   2. **最新的 N 张** —— 猫的外貌会变（毛色/体型/有没有戴项圈），新的更有代表性
 *   3. **固定评估集里的照片** —— 必须进库，否则算不出 query 向量、评估直接失效
 *
 * 第 3 点是被实测发现的坑：评估集取的是「每猫最早 1–2 张」，而第 2 点取最新，
 * 一只猫照片多了以后，评估照片会被上限挤出库 → 52 张评估 query 里只有 39 张可算，
 * 而且随照片增长越来越少，等于评估集在「悄悄缩水」，跨版本又不可比了。
 * 评估集照片进库不影响评估的公正性：评估打分时会把它们从 gallery 里排除，
 * 衡量的仍然是「没见过这张图，能否从其余照片认出」。
 *
 * @param {object} cfg
 * @param {{evalSplit?: object}} [opts] 传评估集则额外保留其照片
 */
async function loadDesiredPhotos(cfg, opts = {}) {
  const rows = await tcb.fetchAll('cats', { status: 'approved' },
    { fields: { cat_name: true, avatar: true, photos: true } });

  const photos = [];
  const seen = new Set();
  const cap = Math.max(1, Number(cfg.galleryPhotosPerCat || 12));

  // 评估集照片按猫索引，稍后强制加入
  const evalByCat = new Map();
  for (const it of (opts.evalSplit && opts.evalSplit.items) || []) {
    if (!evalByCat.has(it.catId)) evalByCat.set(it.catId, []);
    evalByCat.get(it.catId).push(it.fileId);
  }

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
    // 组合：avatar + 最新 N 张（占满 cap）+ 评估集照片（额外追加，不占 cap 名额）
    const pickedNewest = [cat.avatar, ...newest].filter(Boolean).slice(0, cap);
    const pickedSet = new Set(pickedNewest);
    const extra = (evalByCat.get(cat._id) || []).filter(f => !pickedSet.has(f) && uniq.includes(f));
    const list = [...pickedNewest, ...extra];

    for (const fileId of list) {
      const k = key(cat._id, fileId);
      if (seen.has(k)) continue;
      seen.add(k);
      photos.push({ catId: cat._id, fileId });
    }
  }
  return { cats: rows.length, photos, evalExtra: photos.filter(p => (evalByCat.get(p.catId) || []).includes(p.fileId)).length };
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
/**
 * 索引指纹：决定「是否需要重建索引」
 *
 * 组成：模型版本 + 检测器版本 + 建库照片集合 + 影响打分的参数。
 * 任何一项变了才需要重建；否则线上已经有正确的 pack，重复重建纯属浪费。
 */
function computeIndexSignature(meta, embeddedKeys, desired) {
  const keys = [];
  for (const k of desired.keys()) if (embeddedKeys.has(k)) keys.push(k);
  keys.sort();
  const parts = [
    meta.modelVersion,
    meta.detectorVersion,
    meta.dim,
    meta.tauAbs, meta.tauMargin, meta.tauHigh, meta.blendMaxCentroid,
    keys.join(','),
  ];
  return require('./dataset').sha1(parts.join('|'));
}

async function syncGallery(cfg, meta, opts = {}) {
  // 自动加载固定评估集：保证评估照片始终在检索库里（否则评估 query 会渐渐算不出来）
  let split = opts.evalSplit;
  if (split === undefined) {
    try { split = await require('./evalSplit').loadSplit(); } catch (e) { split = null; }
  }
  const { cats, photos } = await loadDesiredPhotos(cfg, { evalSplit: split });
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
    // 失败隔离：连续失败 5 次的照片不再自动重排，避免「永远失败 → 每次扫描重试 → 索引永不刷新」
    if (d.embedBlocked) continue;
    toEmbed.push({ ...p, box: d.box });
  }

  // 3) 下线：期望里没有的向量
  let demoted = 0;
  const desiredKeys = new Set(desired.keys());
  const activeRows = await tcb.fetchAll(COLLECTIONS.EMBEDDINGS,
    { modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion },
    { fields: { catId: true, fileId: true } });
  const staleIds = activeRows
    .filter(r => !desiredKeys.has(key(r.catId, r.fileId)))
    .map(r => r._id)
    .filter(Boolean);
  // 批量置灰（每批 100 个），避免 N+1 写把同步拖成几分钟，并如实统计成功数
  for (let i = 0; i < staleIds.length; i += 100) {
    const chunkIds = staleIds.slice(i, i + 100);
    try {
      const res = await tcb.coll(COLLECTIONS.EMBEDDINGS)
        .where({ _id: tcb.getDB().command.in(chunkIds) })
        .update({ data: { active: false, updateTime: new Date() } });
      demoted += Number((res && res.stats && res.stats.updated) || 0);
    } catch (e) {
      log.warn(`置灰过期向量失败（${chunkIds.length} 条）: ${e.message}`);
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

  // 5) 索引是否需要重建？
  //
  // 早期这里是「没有待处理图片就排 build_index」——而稳态下永远没有待处理图片，
  // 于是每 5 分钟扫描一次就重建一次：重新 gzip + 上传 9MB + 写 meta + 打穿云函数 30s 缓存，
  // 云存储和本地缓存无限增长。现在改成比对「索引指纹」：
  // 只有 (模型版本, 检测器版本, 向量集合, 阈值) 与线上已发布的不一致时才重建。
  const indexSignature = computeIndexSignature(meta, embedded, desired);
  const missingAfter = toEmbed.length + toDetect.length;
  let buildIndexQueued = false;
  if (!missingAfter && indexSignature !== String(meta.indexSignature || '')) {
    await tasks.enqueue({ type: 'build_index', payload: { reason: 'sync', indexSignature }, priority: TASK_PRIORITY.build_index, dedupe: true });
    buildIndexQueued = true;
  } else if (!missingAfter && indexSignature !== String(meta.indexSignature || '')) {
    // 理论上不会到这里，保留分支便于排查
    buildIndexQueued = false;
  }

  const stats = {
    cats, desiredPhotos: photos.length,
    toDetect: toDetect.length, toEmbed: toEmbed.length, demoted,
    enqueuedDetect, enqueuedEmbed,
    indexSignature: indexSignature.slice(0, 12),
    indexUpToDate: !buildIndexQueued && !missingAfter,
    buildIndexQueued,
  };
  log.info(`sync: 猫=${cats} 期望=${photos.length} 待检测=${toDetect.length} 待提特征=${toEmbed.length} 下线=${demoted} 入队=${enqueuedDetect}+${enqueuedEmbed}`);
  return stats;
}

/** 兜底批次也要把评估集照片算进建库清单（否则评估 query 会渐渐取不到向量） */
async function loadSplitSafe() {
  try { return await require('./evalSplit').loadSplit(); } catch (e) { return null; }
}

/** 取下一批待检测的照片（任务 payload 为空时的兜底） */
async function nextDetectBatch(cfg, meta, limit) {
  const split = await loadSplitSafe();
  const { photos } = await loadDesiredPhotos(cfg, { evalSplit: split });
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
  const split = await loadSplitSafe();
  const { photos } = await loadDesiredPhotos(cfg, { evalSplit: split });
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
    if (d.embedBlocked) continue;
    out.push({ ...p, box: d.box });
    if (out.length >= limit) break;
  }
  return out;
}

module.exports = {
  syncGallery,
  computeIndexSignature,
  loadDesiredPhotos,
  nextDetectBatch,
  nextEmbedBatch,
  key,
};
