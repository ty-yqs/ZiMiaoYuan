/**
 * 检测 / 提特征流水线（Worker 侧）
 *
 * 与云端用**同一份** common/reid 代码（sync 复制到 lib/reid/），
 * 所以建库特征与查询特征天然同源，不存在「PyTorch 一套、ONNX 一套」的域差。
 */

const crypto = require('crypto');
const { COLLECTIONS, QUALITY, REVIEW, LIMITS } = require('./reid/config');
const engineLib = require('./reid/engine');
const imageProc = require('./reid/image');
const score = require('./reid/score');
const tcb = require('./tcb');
const log = require('./log')('pipeline');

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

function photoId(catId, fileId) {
  return sha1(`photo:${catId}:${fileId}`);
}

/** 框量化（3 位小数），用于 embedding 主键，避免浮点抖动导致重复行 */
function boxHash(box) {
  if (!box) return 'none';
  const q = box.map(v => Math.round(Number(v) * 1000) / 1000);
  return q.join(',');
}

function embeddingId(modelVersion, detectorVersion, catId, fileId, box) {
  return sha1(`emb:${modelVersion}:${detectorVersion}:${catId}:${fileId}:${boxHash(box)}`);
}

/** 向量转可存数组（7 位小数，512×~9B ≈ 5KB，远小于单文档 1MB 限制） */
function vecToArray(vec) {
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = Math.round(vec[i] * 1e7) / 1e7;
  return out;
}

/** 下载并解码一张云存储图片 */
async function fetchImage(fileId) {
  const buf = await tcb.downloadBuffer(fileId);
  if (!buf || !buf.length) throw new Error('图片为空');
  if (buf.length > LIMITS.maxImageBytes * 4) throw new Error(`图片过大(${buf.length}B)`);
  return { buf, image: engineLib.decodeImage(buf) };
}

/**
 * 检测一批照片，写 reid_photos
 * @returns {Promise<{processed:number, ok:number, skipped:number, failed:number, newOk:number}>}
 */
async function detectPhotos(cfg, meta, items, engine, onProgress, opts = {}) {
  const out = { processed: 0, ok: 0, skipped: 0, failed: 0, newOk: 0 };
  const total = items.length;

  for (let i = 0; i < items.length; i++) {
    const { catId, fileId } = items[i];
    try {
      const id = photoId(catId, fileId);
      let existing = null;
      try {
        const res = await tcb.coll(COLLECTIONS.PHOTOS).doc(id).get();
        existing = res.data;
      } catch (e) { /* 不存在 */ }

      // 同一检测器版本已处理过 → 跳过（保留人工复核结论）。
      // 但显式要求重检时要真的重跑：后台「重检」按钮会把 redetect=true 放进 payload，
      // 之前这里一律跳过，导致那个按钮其实没生效。
      const forceRedetect = opts.force === true;
      if (!forceRedetect && existing && existing.detectorVersion === meta.detectorVersion) {
        out.skipped++;
        continue;
      }

      const { image } = await fetchImage(fileId);
      const dets = await engine.detect(image);

      let quality = QUALITY.OK;
      let reviewStatus = REVIEW.PENDING;
      let box = null;
      let dominantBox = null;
      let blurVar = null;

      if (!dets.length) {
        quality = QUALITY.NO_CAT;
      } else if (dets.length === 1) {
        box = dets[0].box;
        const rect = imageProc.cropRect(image.width, image.height, box, Number(meta.cropMargin ?? 0.1));
        const crop = imageProc.cropRgb(image.rgb, image.width, image.height, rect);
        blurVar = Number(imageProc.laplacianVariance(crop, rect.w, rect.h).toFixed(2));
        if (rect.w < 64 || rect.h < 64) quality = QUALITY.TOO_SMALL;
        else if (blurVar < 5) quality = QUALITY.LOW_QUALITY;
        else { quality = QUALITY.OK; reviewStatus = REVIEW.APPROVED; }
      } else {
        const dom = score.pickDominant(dets);
        if (dom) {
          quality = QUALITY.MULTI_CAT;
          dominantBox = dom.box;
          box = dom.box;
        } else {
          quality = QUALITY.AMBIGUOUS;
        }
      }

      const now = new Date();
      const doc = {
        _id: id,
        catId,
        fileId,
        detectorVersion: meta.detectorVersion,
        catCount: dets.length,
        boxes: dets.map(d => ({ box: d.box, score: d.score, area: d.area })),
        box,
        dominantBox,
        quality,
        reviewStatus,
        active: quality === QUALITY.OK,
        blurVar,
        width: image.width,
        height: image.height,
        createTime: (existing && existing.createTime) || now,
        updateTime: now,
      };
      await tcb.coll(COLLECTIONS.PHOTOS).doc(id).set({ data: doc });

      // 同一检测器版本重复跑时，旧的 OK 记录要下线对应向量
      if (existing && existing.box && boxHash(existing.box) !== boxHash(box)) {
        await tcb.coll(COLLECTIONS.EMBEDDINGS)
          .where({ catId, fileId, detectorVersion: existing.detectorVersion })
          .update({ data: { active: false, updateTime: now } }).catch(() => {});
      }

      out.processed++;
      if (quality === QUALITY.OK) { out.ok++; if (!existing || existing.quality !== QUALITY.OK) out.newOk++; }
    } catch (err) {
      out.failed++;
      log.warn(`检测失败 ${catId} ${fileId}: ${err.message}`);
      // 坏图要落一条「占位记录」避免每次全量 diff 重试同一张，
      // 但必须区分「确定性坏图」和「瞬时错误」：
      //   确定性坏图（非 JPEG / 解码失败 / 超大图）→ 写 excluded 占位，永久排除
      //   瞬时错误（下载超时 / 网络 / 5xx）→ **不要覆盖已有记录**，交给下轮扫描重试
      // 早期无条件 set 占位，一次下载超时就把一张正常照片（含人工复核结论）
      // 覆盖成 excluded，照片永久退出训练集，而它的旧向量却还留在索引里。
      const msg = String(err.message || err);
      const transientErr = /timeout|timed out|ECONNRESET|ETIMEDOUT|socket hang up|INVALID_CREDENTIALS|download/i.test(msg);
      try {
        const now = new Date();
        const id = photoId(catId, fileId);
        const exist = await tcb.coll(COLLECTIONS.PHOTOS).doc(id).get().catch(() => null);
        if (exist && exist.data) {
          // 已有记录：只记录错误信息，绝不动 quality / reviewStatus / box
          await tcb.coll(COLLECTIONS.PHOTOS).doc(id).update({
            detectError: msg.slice(0, 200),
            detectErrorAt: now,
            detectErrorTransient: transientErr,
            updateTime: now,
          }).catch(() => {});
        } else if (!transientErr) {
          await tcb.coll(COLLECTIONS.PHOTOS).doc(id).set({
            data: {
              _id: id,
              catId,
              fileId,
              detectorVersion: meta.detectorVersion,
              catCount: 0,
              boxes: [],
              box: null,
              dominantBox: null,
              quality: QUALITY.LOW_QUALITY,
              reviewStatus: REVIEW.EXCLUDED,
              active: false,
              error: msg.slice(0, 200),
              createTime: now,
              updateTime: now,
            },
          });
        }
      } catch (e2) {
        log.warn(`写坏图占位记录失败: ${e2.message}`);
      }
    }
    if (onProgress) onProgress((i + 1) / total);
  }
  return out;
}

/**
 * 提特征一批照片（用 reid_photos 里已确认的 box），写 reid_embeddings
 */
async function embedPhotos(cfg, meta, items, engine, onProgress) {
  const out = { processed: 0, skipped: 0, failed: 0, added: 0, reactivated: 0 };
  const total = items.length;
  const dim = Number(meta.dim || 512);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    try {
      const id = embeddingId(meta.modelVersion, meta.detectorVersion, item.catId, item.fileId, item.box);
      // 已存在同 id 的向量（id 含模型+检测器+文件+框，等价于「同样的输入」）：
      //   已 active → 跳过（无需重算）
      //   已 inactive（被后续训练/回滚置灰）→ **重新激活**，绝不能简单跳过。
      //   之前这里无条件 skip，导致回滚后 active 向量几乎为 0，
      //   build_index 据此发布了一个只有 6 只猫 / 8 张图的残缺索引，直接把线上打挂。
      let existing = null;
      try {
        const res = await tcb.coll(COLLECTIONS.EMBEDDINGS).doc(id).get();
        existing = res.data || null;
      } catch (e) { /* 不存在 */ }
      if (existing) {
        if (existing.active !== true) {
          await tcb.coll(COLLECTIONS.EMBEDDINGS).doc(id).update({ active: true, updateTime: new Date() });
          out.reactivated = (out.reactivated || 0) + 1;
        } else {
          out.skipped++;
        }
        continue;
      }

      const { image } = await fetchImage(item.fileId);
      const crop = engine.crop(image, item.box);
      const vec = await engine.embed(crop);
      if (vec.length !== dim) throw new Error(`维度不符: ${vec.length} != ${dim}`);

      const now = new Date();
      await tcb.coll(COLLECTIONS.EMBEDDINGS).doc(id).set({
        data: {
          _id: id,
          catId: item.catId,
          fileId: item.fileId,
          modelVersion: meta.modelVersion,
          detectorVersion: meta.detectorVersion,
          box: item.box,
          boxHash: boxHash(item.box),
          dim: vec.length,
          vec: vecToArray(vec),
          quality: QUALITY.OK,
          source: 'gallery',
          active: true,
          createTime: now,
          updateTime: now,
        },
      });
      out.processed++;
      out.added++;
    } catch (err) {
      out.failed++;
      const msg = String(err.message || err);
      log.warn(`提特征失败 ${item.catId} ${item.fileId}: ${msg}`);
      // 失败隔离：不记次数的话，一张永远失败的照片会在每次扫描被重新入队，
      // 导致 syncGallery 的「missingAfter」永远 > 0，索引再也不刷新。
      // 达到阈值后标记 embedBlocked，选择批次时跳过（可后台手动 retry）。
      try {
        const id = photoId(item.catId, item.fileId);
        const cur = await tcb.coll(COLLECTIONS.PHOTOS).doc(id).get().catch(() => null);
        const prev = (cur && cur.data && Number(cur.data.embedAttempts || 0)) || 0;
        const next = prev + 1;
        await tcb.coll(COLLECTIONS.PHOTOS).doc(id).update({
          embedError: msg.slice(0, 200),
          embedAttempts: next,
          embedBlocked: next >= 5,
          updateTime: new Date(),
        }).catch(() => {});
      } catch (e2) {
        /* 忽略统计失败 */
      }
    }
    if (onProgress) onProgress((i + 1) / total);
  }
  return out;
}

module.exports = {
  detectPhotos,
  embedPhotos,
  photoId,
  embeddingId,
  boxHash,
  vecToArray,
  fetchImage,
  sha1,
};
