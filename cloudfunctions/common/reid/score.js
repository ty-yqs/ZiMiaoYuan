/**
 * 打分与拒识（纯函数，无云环境依赖）
 *
 * pack 里的向量与查询向量都已 L2 归一化，所以余弦 = 点积。
 * 每只猫取「最像的那张照片」为主分，质心做 tie-break：
 *   score = blend × max_photo + (1 - blend) × centroid
 * 拒识要同时满足绝对阈值和 Top1-Top2 margin，否则新猫会被硬认成旧猫。
 */

/** 点积（调用方保证已 L2 归一化） */
function dot(a, b) {
  let s = 0;
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** L2 归一化（原地返回新数组） */
function l2normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (!(norm > 0)) throw new Error('零向量无法归一化');
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

/**
 * 在索引里检索
 * @param {Float32Array} q 查询向量（已归一化）
 * @param {object} pack
 * @param {object} meta
 * @param {number} k
 * @returns {{decision:string, confidence:string, top:Array, margin:number}}
 */
function search(q, pack, meta, k = 3) {
  const blend = Number(meta.blendMaxCentroid);
  const blendW = Number.isFinite(blend) ? blend : 0.8;
  const rows = [];

  for (const cat of pack.cats) {
    let maxPhoto = -1;
    for (let i = 0; i < cat.vecs.length; i++) {
      const s = dot(q, cat.vecs[i]);
      if (s > maxPhoto) maxPhoto = s;
    }
    const centroidScore = cat.centroid ? dot(q, cat.centroid) : maxPhoto;
    const score = blendW * maxPhoto + (1 - blendW) * centroidScore;
    rows.push({
      catId: cat.catId,
      score: Number(score.toFixed(6)),
      photoScore: Number(maxPhoto.toFixed(6)),
      photoCount: cat.photoCount || cat.vecs.length,
    });
  }

  rows.sort((a, b) => b.score - a.score);

  const top1 = rows[0] || { score: -1 };
  const top2 = rows[1] || { score: -1 };
  const margin = Number((top1.score - top2.score).toFixed(6));

  const tauAbs = Number(meta.tauAbs);
  const tauMargin = Number(meta.tauMargin);
  const matched = top1.score >= tauAbs && margin >= tauMargin;

  return {
    decision: matched ? 'match' : 'unknown',
    confidence: confidenceOf(top1.score, margin, meta),
    top: rows.slice(0, k),
    margin,
    score: top1.score,
  };
}

function confidenceOf(score, margin, meta) {
  const tauAbs = Number(meta.tauAbs);
  const tauMargin = Number(meta.tauMargin);
  const tauHigh = Number.isFinite(Number(meta.tauHigh)) ? Number(meta.tauHigh) : tauAbs + 0.1;
  if (score >= tauHigh && margin >= tauMargin * 1.5) return 'high';
  if (score >= tauAbs && margin >= tauMargin) return 'medium';
  return 'low';
}

/**
 * 从一组候选里取主猫（多猫图建库兜底用）
 * 规则：面积 ≥ 第二名 1.5 倍，且框中心落在画面中央 60% 区域
 */
function pickDominant(dets) {
  if (!dets || dets.length === 0) return null;
  if (dets.length === 1) return dets[0];
  const sorted = dets.slice().sort((a, b) => b.area - a.area);
  const first = sorted[0];
  const second = sorted[1];
  const dominantByArea = first.area >= second.area * 1.5;
  const cx = first.box[0] + first.box[2] / 2;
  const cy = first.box[1] + first.box[3] / 2;
  const inCenter = cx >= 0.2 && cx <= 0.8 && cy >= 0.2 && cy <= 0.8;
  if (dominantByArea && inCenter) return first;
  return null;
}

module.exports = { dot, l2normalize, search, confidenceOf, pickDominant };
