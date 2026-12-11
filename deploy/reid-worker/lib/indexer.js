/**
 * 索引构建：reid_embeddings → pack.json.gz → 云存储 → 更新 reid_index_meta
 *
 * 为什么索引是一个 gzip 包放云存储：
 * - 604 个向量塞不进单个文档（1MB 限制），拆 604 个文档冷启动要查 7 页；
 * - 一个 gzip 包一次下载 + 解析，冷启动最快；
 * - 发布新版本写新路径，旧路径保留供回滚，不覆盖正在被读的文件。
 */

const zlib = require('zlib');
const crypto = require('crypto');
const path = require('path');

const { COLLECTIONS, META_ID, DEFAULTS } = require('./reid/config');
const tcb = require('./tcb');
const log = require('./log')('indexer');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function l2normalizeInPlace(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i] * arr[i];
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) return false;
  for (let i = 0; i < arr.length; i++) arr[i] = arr[i] / norm;
  return true;
}

/** 拉全部 active 向量（分页，带 vec） */
/**
 * 取当前版本的向量
 *
 * 注意：**不要按 active 过滤**。向量 id = hash(modelVersion, detectorVersion, catId, fileId, box)，
 * 也就是说「模型版本 + 检测器版本」已经唯一决定了向量的有效性——
 * 同一 id 的向量就该被用。`active` 只是训练切换时批量打标的辅助字段，
 * 一旦出现「回滚后 active 没同步」这种状态不一致，按它过滤就会漏掉全部向量。
 * 实测事故：回滚后 active 只剩 8 条 → 发布了 6 猫/8 图的残缺索引 → 线上识别不可用。
 * 按版本过滤是「由 id 定义正确性」，天然不会漏。
 */
async function loadVectors(meta) {
  const rows = [];
  const pageSize = 100;
  for (let page = 0; page < 500; page++) {
    const res = await tcb.coll(COLLECTIONS.EMBEDDINGS)
      .where({
        modelVersion: meta.modelVersion,
        detectorVersion: meta.detectorVersion,
      })
      .field({ catId: true, fileId: true, vec: true, dim: true })
      .skip(page * pageSize)
      .limit(pageSize)
      .get();
    const data = res.data || [];
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
}

/**
 * 构建并发布索引
 * @param {object} cfg
 * @param {object} meta 当前 meta
 * @returns {Promise<object>} 发布结果
 */
/**
 * 发布闸：新索引相对「当前线上索引」是否明显残缺
 * @returns {{ok:boolean, reason?:string, prevCats:number, prevPhotos:number}}
 */
async function checkPublishGuard(cfg, meta, cats) {
  const prevCats = Number(meta.catCount || 0);
  const prevPhotos = Number(meta.photoCount || 0);
  const newPhotos = cats.reduce((a, c) => a + c.vecs.length, 0);

  if (String(process.env.REID_INDEX_GUARD || '').toLowerCase() === 'off') {
    return { ok: true, prevCats, prevPhotos };
  }
  // 当前没有已发布索引（首次部署）→ 不做限制
  if (!meta.packFileId || !prevPhotos) return { ok: true, prevCats, prevPhotos };

  if (cats.length < Math.ceil(prevCats / 2)) {
    return { ok: false, reason: '猫数不足线上索引的一半', prevCats, prevPhotos };
  }
  if (newPhotos < Math.ceil(prevPhotos / 2)) {
    return { ok: false, reason: '照片数不足线上索引的一半', prevCats, prevPhotos };
  }
  return { ok: true, prevCats, prevPhotos };
}

async function buildAndPublish(cfg, meta) {
  const startedAt = Date.now();
  const rows = await loadVectors(meta);
  if (!rows.length) {
    // 还没提特征就建索引 = 没有意义；返回 skipped 而不是抛错，避免把任务烧成 failed
    return { skipped: true, reason: '没有可用的特征向量（先跑 detect_photos / embed_photos）' };
  }

  const dim = Number(meta.dim || rows[0].dim || DEFAULTS.dim);
  const byCat = new Map();
  for (const r of rows) {
    if (!Array.isArray(r.vec) || r.vec.length !== dim) {
      log.warn(`跳过维度异常向量: ${r.catId}/${r.fileId} len=${(r.vec || []).length}`);
      continue;
    }
    if (!byCat.has(r.catId)) byCat.set(r.catId, []);
    byCat.get(r.catId).push(r.vec);
  }

  const cats = [];
  for (const [catId, vecs] of byCat) {
    // 质心 = 归一化后的均值
    const centroid = new Array(dim).fill(0);
    for (const v of vecs) {
      for (let i = 0; i < dim; i++) centroid[i] += v[i];
    }
    for (let i = 0; i < dim; i++) centroid[i] /= vecs.length;
    if (!l2normalizeInPlace(centroid)) {
      log.warn(`质心为零向量，跳过该猫: ${catId}`);
      continue;
    }
    cats.push({ catId, centroid, vecs, photoCount: vecs.length });
  }

  if (!cats.length) throw new Error('索引为空：所有向量都不可用');

  // ===== 发布前安全闸：禁止用「明显残缺」的索引覆盖正在服务的好索引 =====
  // 实测事故：回滚模型后 active 向量几乎为 0（被后续训练置灰），
  // build_index 照样发布了一个 6 只猫 / 8 张图的 pack，线上识别直接不可用。
  // 规则：新索引照片数或猫数不足「当前线上索引」的一半 → 拒绝发布。
  const guard = await checkPublishGuard(cfg, meta, cats);
  if (!guard.ok) {
    log.error(`拒绝发布残缺索引：${guard.reason}（当前线上 ${guard.prevCats} 猫 / ${guard.prevPhotos} 图，`
      + `新索引 ${cats.length} 猫 / ${cats.reduce((a, c) => a + c.vecs.length, 0)} 图）。`
      + `确认要强制发布请设 REID_INDEX_GUARD=off`);
    return { skipped: true, reason: 'incomplete_index', detail: guard.reason, prevCats: guard.prevCats, prevPhotos: guard.prevPhotos };
  }

  const pack = {
    format: 1,
    modelVersion: meta.modelVersion,
    detectorVersion: meta.detectorVersion,
    detectorFormat: meta.detectorFormat || DEFAULTS.detectorFormat,
    detectorInputSize: Number(meta.detectorInputSize || DEFAULTS.detectorInputSize),
    detectorConf: Number(meta.detectorConf ?? DEFAULTS.detectorConf),
    nmsIou: Number(meta.nmsIou ?? DEFAULTS.nmsIou),
    cropMargin: Number(meta.cropMargin ?? DEFAULTS.cropMargin),
    dim,
    inputSize: Number(meta.inputSize || DEFAULTS.inputSize),
    mean: meta.mean || DEFAULTS.mean,
    std: meta.std || DEFAULTS.std,
    colorOrder: meta.colorOrder || DEFAULTS.colorOrder,
    blendMaxCentroid: Number(meta.blendMaxCentroid ?? DEFAULTS.blendMaxCentroid),
    tauAbs: Number(meta.tauAbs ?? DEFAULTS.tauAbs),
    tauMargin: Number(meta.tauMargin ?? DEFAULTS.tauMargin),
    tauHigh: Number(meta.tauHigh ?? DEFAULTS.tauHigh),
    catCount: cats.length,
    photoCount: cats.reduce((a, c) => a + c.vecs.length, 0),
    builtAt: new Date().toISOString(),
    cats,
  };

  const json = Buffer.from(JSON.stringify(pack));
  const gz = zlib.gzipSync(json, { level: 9 });
  const packSha256 = sha256(gz);

  const cloudPath = `reid/index/${meta.modelVersion}/pack-${Date.now()}.json.gz`;
  const { fileID } = await tcb.uploadBuffer(cloudPath, gz);

  const now = new Date();
  const nextMeta = {
    ...meta,
    _id: META_ID,
    packFileId: fileID,
    packSha256,
    packBytes: gz.length,
    dim,
    inputSize: pack.inputSize,
    mean: pack.mean,
    std: pack.std,
    colorOrder: pack.colorOrder,
    blendMaxCentroid: pack.blendMaxCentroid,
    tauAbs: pack.tauAbs,
    tauMargin: pack.tauMargin,
    tauHigh: pack.tauHigh,
    catCount: pack.catCount,
    photoCount: pack.photoCount,
    packBuiltAt: now,
    updatedAt: now,
  };

  await tcb.coll(COLLECTIONS.META).doc(META_ID).set({ data: nextMeta });

  // 版本快照（供后台「晋级/回滚」用的完整 meta）
  const snapshot = { ...nextMeta };
  delete snapshot._id;
  try {
    const exist = await tcb.coll(COLLECTIONS.MODELS)
      .where({ kind: 'reid', version: meta.modelVersion }).limit(1).get();
    const doc = {
      kind: 'reid',
      version: meta.modelVersion,
      detectorVersion: meta.detectorVersion,
      status: 'active',
      packFileId: fileID,
      packSha256,
      catCount: pack.catCount,
      photoCount: pack.photoCount,
      metrics: meta.metrics || {},
      metaSnapshot: snapshot,
      updateTime: now,
    };
    if ((exist.data || []).length) {
      await tcb.coll(COLLECTIONS.MODELS).doc(exist.data[0]._id).update({ data: doc });
    } else {
      await tcb.coll(COLLECTIONS.MODELS).add({ data: { ...doc, createTime: now } });
    }
  } catch (e) {
    log.warn(`写版本快照失败（不影响线上）: ${e.message}`);
  }

  const result = {
    modelVersion: meta.modelVersion,
    detectorVersion: meta.detectorVersion,
    packFileId: fileID,
    packSha256,
    packBytes: gz.length,
    rawBytes: json.length,
    catCount: pack.catCount,
    photoCount: pack.photoCount,
    durationMs: Date.now() - startedAt,
  };
  log.info(`索引已发布: ${pack.catCount} 猫 / ${pack.photoCount} 图, gzip=${(gz.length / 1024 / 1024).toFixed(2)}MB, ${result.durationMs}ms`);
  return result;
}

/** 清理 30 天前的旧 pack（保留最近 N 个版本目录） */
async function cleanupOldPacks(cfg, keepDays = 30) {
  // 云存储没有 list API（node-sdk），这里只做本地提示；
  // 旧包由后台「模型管理」按需清理，避免误删正在服务的文件。
  return { skipped: true, reason: 'cloud storage list not supported by node-sdk' };
}

module.exports = { buildAndPublish, loadVectors, cleanupOldPacks, sha256 };
