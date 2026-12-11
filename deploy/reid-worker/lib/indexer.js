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
  // 用 _id 游标分页而不是 skip：
  // skip 在并发插入/删除（另一个 Worker 正在提特征）时会重复或漏行，
  // 漏行会让 pack 少了向量却不报错（猫数看着正常，检索结果变差）。
  let lastId = '';
  for (let page = 0; page < 5000; page++) {
    const db = tcb.getDB();
    const _ = db.command;
    const where = {
      modelVersion: meta.modelVersion,
      detectorVersion: meta.detectorVersion,
    };
    if (lastId) where._id = _.gt(lastId);
    const res = await tcb.coll(COLLECTIONS.EMBEDDINGS)
      .where(where)
      .orderBy('_id', 'asc')
      .field({ _id: true, catId: true, fileId: true, vec: true, dim: true })
      .limit(pageSize)
      .get();
    const data = res.data || [];
    if (!data.length) break;
    rows.push(...data);
    lastId = data[data.length - 1]._id;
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

  // 覆盖面闸（最重要）：以「当前应该建库的照片数」为基准。
  // 不能用 meta.photoCount 当基准——切换模型时它会被清零，
  // 于是「切换后第一次 build_index」完全没有闸门，会把只embed了少量图的残缺 pack 发上线
  // （实测事故：6 只猫 / 8 张图）。这里改用期望建库数，与 meta 计数无关。
  let expected = 0;
  try {
    // 分母必须是「**应该有向量**的照片数」：有检测框、单猫、质量通过、未被隔离。
    // 不能用建库清单总数——里面混着 no_cat / multi_cat / low_quality 的照片，
    // 它们永远不会有向量，用它们当分母会让正常索引被误判成「残缺」并拒绝发布。
    const db = tcb.getDB();
    const _ = db.command;
    const gallery = require('./gallery');
    const split = await require('./evalSplit').loadSplit();
    const des = await gallery.loadDesiredPhotos(cfg, { evalSplit: split });
    const desiredKeys = new Set(des.photos.map(p => `${p.catId}|${p.fileId}`));

    const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {
      box: _.neq(null),
      catCount: _.lte(1),
    }, { fields: { catId: true, fileId: true, quality: true, reviewStatus: true, embedBlocked: true } });
    expected = rows.filter(r => {
      // 必须同时在「建库清单」里：清单按每猫上限截断，
      // 被截掉的图本来就该没有向量，拿它们当分母会误判成残缺
      if (!desiredKeys.has(`${r.catId}|${r.fileId}`)) return false;
      const ok = r.quality === 'ok' || r.reviewStatus === 'approved' || r.reviewStatus === 'provisional';
      return ok && !r.embedBlocked;
    }).length;
  } catch (e) {
    log.warn(`计算应有向量数失败，跳过覆盖面闸: ${e.message}`);
  }
  const MIN_COVERAGE = Number(process.env.REID_INDEX_MIN_COVERAGE || 0.9);
  if (expected > 0) {
    const coverage = newPhotos / expected;
    if (coverage < MIN_COVERAGE) {
      return {
        ok: false,
        reason: `索引覆盖不足（${newPhotos}/${expected} = ${(coverage * 100).toFixed(1)}% < ${(MIN_COVERAGE * 100).toFixed(0)}%）`,
        prevCats, prevPhotos, expected, newPhotos,
      };
    }
  }

  // 相对闸：不允许比线上已发布的索引明显缩水（防止把好索引换成残缺索引）
  if (meta.packFileId && prevPhotos) {
    if (cats.length < Math.ceil(prevCats / 2)) {
      return { ok: false, reason: '猫数不足线上索引的一半', prevCats, prevPhotos, expected, newPhotos };
    }
    if (newPhotos < Math.ceil(prevPhotos / 2)) {
      return { ok: false, reason: '照片数不足线上索引的一半', prevCats, prevPhotos, expected, newPhotos };
    }
  }
  return { ok: true, prevCats, prevPhotos, expected, newPhotos };
}

async function buildAndPublish(cfg, metaCurrent) {
  const startedAt = Date.now();

  // ===== 目标版本 =====
  // 有 pending（训练产出的更好模型）就按 pending 建索引，建成后原子切换；
  // 否则就是刷新线上版本的索引。
  const activation = require('./activation');
  const { meta: targetMeta, pending, isPending } = await activation.resolveTarget(metaCurrent);
  const meta = targetMeta;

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
  // 只写「索引相关字段」，且用 update + CAS：
  // 以前是 `set({...meta})` 整篇覆盖，而 meta 是任务开始时读的快照。
  // 建索引要几十秒，期间若有并发写（另一个 Worker 训练激活、后台校准阈值、switch-detector），
  // 会被这份旧快照整体回滚：已经上线的新模型被静默降级、校准好的阈值丢失。
  let indexSignature = '';
  try {
    const gallery = require('./gallery');
    const split = await require('./evalSplit').loadSplit();
    const des = await gallery.loadDesiredPhotos(cfg, { evalSplit: split });
    const embeddedKeys = new Set(rows.map(r => `${r.catId}|${r.fileId}`));
    indexSignature = gallery.computeIndexSignature(meta, embeddedKeys, new Map(des.photos.map(p => [`${p.catId}|${p.fileId}`, p])));
  } catch (e) {
    log.warn(`计算索引指纹失败（下次扫描会重建一次）: ${e.message}`);
  }

  const packFields = {
    indexSignature,
    packFileId: fileID,
    packSha256,
    packBytes: gz.length,
    catCount: pack.catCount,
    photoCount: pack.photoCount,
    packBuiltAt: now,
    updatedAt: now,
  };

  // 待启用版本：这一次 update 同时切「模型」+「索引」，
  // 云函数下一次读 meta（30s 缓存）就整体生效，中间不存在「新模型 + 旧索引」的空窗。
  const switchFields = isPending ? {
    modelVersion: meta.modelVersion,
    modelFileId: meta.modelFileId,
    modelSha256: meta.modelSha256,
    dim,
    inputSize: pack.inputSize,
    mean: pack.mean,
    std: pack.std,
    colorOrder: pack.colorOrder,
    metrics: (pending && pending.metrics) || {},
    ...packFields,
  } : packFields;

  // CAS：只有当 meta 仍是我们读到的那个线上版本时才写。
  // 防止「建索引期间别人已经切了模型」导致把旧 pack 挂到新版本上。
  const casWhere = isPending
    ? { _id: META_ID, modelVersion: pending.fromVersion || metaCurrent.modelVersion, detectorVersion: meta.detectorVersion }
    : { _id: META_ID, modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion };
  const cas = await tcb.coll(COLLECTIONS.META).where(casWhere).update({ data: switchFields });
  const casUpdated = Number((cas && cas.stats && cas.stats.updated) || 0);
  if (casUpdated !== 1) {
    log.warn(`索引发布作废：meta 的 modelVersion/detectorVersion 已被并发修改（期望 ${meta.modelVersion}/${meta.detectorVersion}），`
      + '本次 pack 未挂到线上，稍后会按新版本重新建索引');
    return { skipped: true, reason: 'meta_changed_concurrently', modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion };
  }
  const nextMeta = { ...metaCurrent, ...switchFields };

  // 切换成功后：标记新版本 active、旧版本降级、清掉 pending
  if (isPending) {
    try {
      const db = tcb.getDB();
      await db.collection(COLLECTIONS.MODELS)
        .where({ kind: 'reid', version: db.command.neq(meta.modelVersion) })
        .update({ status: 'candidate', updateTime: now });
      await db.collection(COLLECTIONS.MODELS)
        .where({ kind: 'reid', version: meta.modelVersion })
        .update({ status: 'active', updateTime: now });
    } catch (e) {
      log.warn(`切换后同步模型状态失败（不影响线上）: ${e.message}`);
    }
    await activation.clearPending('switched');
    log.info(`蓝绿切换完成：线上模型 ${metaCurrent.modelVersion} → ${meta.modelVersion}（索引同步切换，无中断）`);
  }

  // 版本快照（供后台「晋级/回滚」用的完整 meta）
  const snapshot = { ...nextMeta };
  delete snapshot._id;
  try {
    const exist = await tcb.coll(COLLECTIONS.MODELS)
      .where({ kind: 'reid', version: meta.modelVersion }).limit(1).get();
    // 注意：不在这里改 status。active 只能由「切换 meta 的那次操作」决定，
    // 否则一个迟到的旧版本 build_index 会把已被替换的模型重新标成 active，
    // 出现两个 active、后台显示与实际不符。
    const doc = {
      kind: 'reid',
      version: meta.modelVersion,
      detectorVersion: meta.detectorVersion,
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
