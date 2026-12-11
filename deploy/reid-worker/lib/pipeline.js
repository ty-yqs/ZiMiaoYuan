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
      // 坏图/超大图/非 JPEG 也要落一条记录，否则每次全量 diff 都会重试同一张
      try {
        const now = new Date();
        await tcb.coll(COLLECTIONS.PHOTOS).doc(photoId(catId, fileId)).set({
          data: {
            _id: photoId(catId, fileId),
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
            error: String(err.message || err).slice(0, 200),
            createTime: now,
            updateTime: now,
          },
        });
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
      log.warn(`提特征失败 ${item.catId} ${item.fileId}: ${err.message}`);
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
