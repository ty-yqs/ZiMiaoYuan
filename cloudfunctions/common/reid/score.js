/**
 * 打分与拒识（纯函数，无云环境依赖）
 *
 * pack 里的向量与查询向量都已 L2 归一化，所以余弦 = 点积。
 * 每只猫取「最像的那张照片」为主分，质心做 tie-break：
 *   score = blend × max_photo + (1 - blend) × centroid
 * 拒识要同时满足绝对阈值和 Top1-Top2 margin，否则新猫会被硬认成旧猫。
 */

const { DEFAULTS } = require('./config');

/** 点积（调用方保证已 L2 归一化） */
function dot(a, b) {
  // 维度不一致必须报错，不能按较短长度截断：
  // 截断后返回的是「前 n 维的点积」，与真实余弦无关，排序和拒识会全部失真却毫无报错。
  if (a.length !== b.length) {
    throw new Error(`向量维度不一致: ${a.length} != ${b.length}`);
  }
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/**
 * 取数值或兜底
 *
 * 注意 `Number(null) === 0` 且 `Number('') === 0`：如果只判 Number.isFinite，
 * null 会被当成 0，而 0 作为阈值等于「拒识永久关闭」（任何分数都 >= 0），
 * 这正是「新猫被硬认成旧猫」的根因。所以 null/空串必须显式视为缺失。
 * @param {*} v
 * @param {number} fallback
 * @param {{min?:number, max?:number}} [range] 超出合理区间也视为非法值
 */
function numOr(v, fallback, range) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (range) {
    if (range.min != null && n < range.min) return fallback;
    if (range.max != null && n > range.max) return fallback;
  }
  return n;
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
  // 打分参数一律兜底：meta 缺字段时 Number(undefined)=NaN → 分数全是 NaN，排序随机；
  // meta 字段为 null 时 Number(null)=0 → 拒识被完全关掉（新猫被硬认成旧猫，最严重的错误）。
  // tauAbs 必须落在 (0,1)：0 或负数等于「全部接受」，比缺失更危险
  const blendW = numOr(meta.blendMaxCentroid, DEFAULTS.blendMaxCentroid, { min: 0, max: 1 });
  const tauAbs = numOr(meta.tauAbs, DEFAULTS.tauAbs, { min: 1e-6, max: 1 });
  const tauMargin = numOr(meta.tauMargin, DEFAULTS.tauMargin, { min: 1e-6, max: 1 });
  const tauHigh = numOr(meta.tauHigh, tauAbs + 0.1, { min: 1e-6, max: 1.5 });
  const rows = [];

  for (const cat of pack.cats) {
    if (!cat.vecs || cat.vecs.length === 0) continue;   // 没有照片的猫不参与（否则分数是 -1 的脏行）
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

  const matched = rows.length > 0 && top1.score >= tauAbs && margin >= tauMargin;

  return {
    decision: matched ? 'match' : 'unknown',
    confidence: confidenceOf(top1.score, margin, meta),
    top: rows.slice(0, k),
    margin,
    score: top1.score,
    // 回传实际生效的阈值，便于排查「调了阈值但线上没变」以及前端展示
    thresholds: { tauAbs, tauMargin, tauHigh, blend: blendW },
  };
}

function confidenceOf(score, margin, meta) {
  const tauAbs = numOr(meta.tauAbs, DEFAULTS.tauAbs, { min: 1e-6, max: 1 });
  const tauMargin = numOr(meta.tauMargin, DEFAULTS.tauMargin, { min: 1e-6, max: 1 });
  const tauHigh = numOr(meta.tauHigh, tauAbs + 0.1, { min: 1e-6, max: 1.5 });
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
