#!/usr/bin/env node
/**
 * eval-offline.js — 留一交叉验证（Leave-One-Out）
 *
 * 目的：在**不训练、不重跑推理**的前提下，用库里已发布的向量回答两个问题：
 *   1. 跨照片识别到底准不准（Rank-1/Rank-3/mAP）？
 *   2. tauAbs / tauMargin 该定多少？
 *
 * 方法：对每张入库图当 query，在**排除它自己**的其余向量里检索，
 * 看能不能在 Top-K 里找回它所属的猫。这比「用自己搜自己」诚实得多。
 *
 * 用法：
 *   node deploy/reid/scripts/eval-offline.js
 *   node deploy/reid/scripts/eval-offline.js --apply-thresholds   # 按评估结果写回 meta
 */

const path = require('path');

const { loadConfig } = require(path.join(__dirname, '../../reid-worker/lib/env'));
const tcb = require(path.join(__dirname, '../../reid-worker/lib/tcb'));
const { COLLECTIONS, META_ID } = require(path.join(__dirname, '../../reid-worker/lib/reid/config'));
const evalSplit = require(path.join(__dirname, '../../reid-worker/lib/evalSplit'));

const cfg = loadConfig();

function arg(name, fallback = '') {
  // 支持两种写法：--name value 和 --name=value
  // （早期只支持前者，导致 `--mode=loo` 被静默忽略，永远跑 fixed 口径而不自知）
  const eq = process.argv.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((x, y) => x - y);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}

/**
 * 直接从**已发布的 pack** 读取向量（线上真实使用的就是它）
 *
 * 为什么需要这条路：回滚到旧版本后，meta 指向旧 pack，
但 reid_embeddings 里当前 active 的是新版本的向量，
 * 按 modelVersion 过滤会查到 0 条。pack 才是线上真相，评估应优先用它。
 */
async function loadFromPack(meta) {
  const engineMod = require(path.join(__dirname, '../../reid-worker/lib/engine'));
  const { loadConfig } = require(path.join(__dirname, '../../reid-worker/lib/env'));
  const { getEngine } = engineMod;
  const cfg = loadConfig();
  const r = await getEngine(cfg);
  const pack = r && r.engine && r.engine.pack;
  if (!pack) return null;
  const rows = [];
  for (const cat of pack.cats) {
    for (const v of cat.vecs) rows.push({ catId: cat.catId, fileId: '', vec: Array.from(v) });
  }
  return { rows, source: 'pack', pack };
}

async function fetchAllVectors(meta) {
  const out = [];
  const pageSize = 100;
  for (let page = 0; page < 500; page++) {
    const res = await tcb.coll(COLLECTIONS.EMBEDDINGS)
      // 与 indexer 保持一致：按版本过滤，不看 active（见 indexer.loadVectors 注释）
      .where({ modelVersion: meta.modelVersion, detectorVersion: meta.detectorVersion })
      .field({ catId: true, fileId: true, vec: true, dim: true })
      .skip(page * pageSize).limit(pageSize).get();
    const rows = res.data || [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return out;
}

async function main() {
  tcb.init(cfg);
  const db = tcb.getDB();
  const meta = (await db.collection(COLLECTIONS.META).doc(META_ID).get()).data;
  if (!meta) { console.error('meta 未初始化'); process.exit(2); }

  let allRows = await fetchAllVectors(meta);
  let source = 'embeddings';
  if (allRows.length < 5 && meta.packFileId) {
    const fromPack = await loadFromPack(meta);
    if (fromPack && fromPack.rows.length >= 5) {
      allRows = fromPack.rows;
      source = 'pack';
      console.log('注：embeddings 集合里没有当前版本的向量（可能是回滚到了旧版本），改为直接读已发布的 pack。');
    }
  }
  if (allRows.length < 5) { console.error(`向量太少: ${allRows.length}（embeddings 与 pack 都没有）`); process.exit(2); }
  console.log(`向量来源: ${source}`);

  // ===== 两种口径 =====
  // fixed：只拿「固定评估集的照片」当 query（这些照片不在训练集里），跨版本可比 ← 推荐
  // loo  ：留一（query 也在库里），偏乐观，只用于横向看趋势
  // 默认优先 fixed（若评估集存在且覆盖够），可用 --mode=loo 强制
  const split = await evalSplit.loadSplit();
  const forcedMode = String(arg('mode', ''));
  let mode = forcedMode || (split && split.items.length >= 10 ? 'fixed' : 'loo');
  if (forcedMode === 'fixed' && !split) {
    console.error('没有固定评估集，先跑一次训练（会自动创建），或用 --mode=loo');
    process.exit(2);
  }

  let rows = allRows;
  let queryKeys = null;   // null = 留一模式
  if (mode === 'fixed') {
    const want = new Set(split.items.map(i => `${i.catId}|${i.fileId}`));
    queryKeys = want;
    const covered = allRows.filter(r => want.has(`${r.catId}|${r.fileId}`));
    if (covered.length < 10) {
      console.warn(`固定评估集覆盖不足（${covered.length}/${want.size} 张已在索引里），回退留一模式`);
      mode = 'loo';
      queryKeys = null;
    } else {
      console.log(`评估口径: fixed（固定评估集 ${covered.length}/${want.size} 张 query，跨版本可比）`);
    }
  }
  if (mode === 'loo') console.log('评估口径: loo（留一，query 也在库中，偏乐观）');

  const dim = rows[0].vec.length;
  const vecs = rows.map(r => Float32Array.from(r.vec));
  const catIds = rows.map(r => r.catId);
  const fileIds = rows.map(r => r.fileId);

  // 按猫统计，方便看长尾
  const perCat = {};
  for (const c of catIds) perCat[c] = (perCat[c] || 0) + 1;

  const blend = Number(meta.blendMaxCentroid != null ? meta.blendMaxCentroid : 0.8);

  let evalHits = 0;
  const rank1Hits = [];
  const rank3Hits = [];
  const apList = [];
  const correctScores = [];
  const wrongScores = [];
  const top1Margins = [];

  for (let i = 0; i < vecs.length; i++) {
    if (queryKeys && !(fileIds[i] && queryKeys.has(`${catIds[i]}|${fileIds[i]}`))) continue;
    const q = vecs[i];
    const scored = [];
    for (let j = 0; j < vecs.length; j++) {
      if (j === i) continue;
      if (fileIds[j] && fileIds[i] && fileIds[j] === fileIds[i]) continue; // 同一张图不算
      // fixed 模式下 gallery 排除所有评估集照片：模拟「训练时没见过这些图」
      if (queryKeys && fileIds[j] && queryKeys.has(`${catIds[j]}|${fileIds[j]}`)) continue;
      scored.push({ idx: j, s: dot(q, vecs[j]) });
    }
    if (!scored.length) continue;

    // 每猫：max + 质心，按线上同一公式混合
    // （线上 score = blend*maxPhoto + (1-blend)*centroid；
    //   LOO 里质心必须排除 query 自己，否则阈值会被自己的向量抬高）
    const sumPerCat = new Map();
    const cntPerCat = new Map();
    const bestPerCat = new Map();
    for (const { idx, s } of scored) {
      const c = catIds[idx];
      if (!bestPerCat.has(c) || s > bestPerCat.get(c)) bestPerCat.set(c, s);
      sumPerCat.set(c, (sumPerCat.get(c) || 0) + s);
      cntPerCat.set(c, (cntPerCat.get(c) || 0) + 1);
    }
    const ranked = [];
    for (const [c, maxS] of bestPerCat) {
      const centroidSim = sumPerCat.get(c) / (cntPerCat.get(c) || 1);
      ranked.push([c, blend * maxS + (1 - blend) * centroidSim]);
    }
    ranked.sort((a, b) => b[1] - a[1]);
    const trueCat = catIds[i];
    const pos = ranked.findIndex(([c]) => c === trueCat);

    if (pos === 0) { rank1Hits.push(i); if (ranked[0]) correctScores.push(ranked[0][1]); }
    else if (ranked[0]) wrongScores.push(ranked[0][1]);
    // UI 只展示 Top-3，所以统计口径也用 Rank-3（Rank-5 对产品没有意义）
    if (pos >= 0 && pos < 3) rank3Hits.push(i);
    apList.push(pos >= 0 ? 1 / (pos + 1) : 0);
    evalHits++;
    if (ranked.length > 1) top1Margins.push(ranked[0][1] - ranked[1][1]);
  }

  const n = evalHits;
  const rank1 = rank1Hits.length / n;
  const rank3 = rank3Hits.length / n;
  const mAP = apList.reduce((a, b) => a + b, 0) / n;

  console.log(`================ 识别评估（${mode === 'fixed' ? '固定评估集' : '留一交叉验证'}） ================`);
  console.log(`模型        : ${meta.modelVersion}`);
  console.log(`检测器      : ${meta.detectorVersion}`);
  console.log(`库内向量    : ${allRows.length} 条 / ${Object.keys(perCat).length} 只猫`);
  console.log(`评估 query  : ${n} 张${mode === 'fixed' ? `（固定评估集，fingerprint ${String(split.fingerprint).slice(0, 12)}）` : ''}`);
  console.log('');
  console.log(`打分公式    : ${blend}×maxPhoto + ${(1 - blend).toFixed(2)}×centroid（与线上一致）`);
  console.log(`Rank-1      : ${(rank1 * 100).toFixed(1)}%`);
  console.log(`Rank-3      : ${(rank3 * 100).toFixed(1)}%`);
  console.log(`mAP         : ${(mAP * 100).toFixed(1)}%`);
  console.log('');
  console.log(`命中时 Top-1 分数分布 : p5=${percentile(correctScores, 5).toFixed(3)} p25=${percentile(correctScores, 25).toFixed(3)} p50=${percentile(correctScores, 50).toFixed(3)} p75=${percentile(correctScores, 75).toFixed(3)}`);
  console.log(`未命中时 Top-1 分数   : p50=${percentile(wrongScores, 50).toFixed(3)} p90=${percentile(wrongScores, 90).toFixed(3)} p99=${percentile(wrongScores, 99).toFixed(3)}`);
  console.log(`Top1-Top2 margin      : p5=${percentile(top1Margins, 5).toFixed(3)} p25=${percentile(top1Margins, 25).toFixed(3)} p50=${percentile(top1Margins, 50).toFixed(3)}`);
  console.log('');

  // 建议阈值：
  // - tauAbs 取「命中分数」的 p5：保证 95% 的正确匹配不会被拒识
  // - tauMargin 取 margin 的 p5：避免两只分接近时硬判
  const suggTauAbs = Number((percentile(correctScores, 5) - 0.02).toFixed(3));
  const suggTauMargin = Number(Math.max(0.01, percentile(top1Margins, 5) - 0.01).toFixed(3));
  const suggTauHigh = Number((percentile(correctScores, 50)).toFixed(3));
  console.log(`建议阈值    : tauAbs=${suggTauAbs}  tauMargin=${suggTauMargin}  tauHigh=${suggTauHigh}`);
  console.log(`当前阈值    : tauAbs=${meta.tauAbs}  tauMargin=${meta.tauMargin}  tauHigh=${meta.tauHigh}`);
  console.log('');
  console.log('注意：这是「闭集」指标；用于判断「新来的猫」的开集拒识还需要真实未知猫样本。');
  console.log('===============================================================');

  if (process.argv.includes('--apply-thresholds')) {
    const evalFields = {
      evalRank1: Number(rank1.toFixed(4)),
      evalRank3: Number(rank3.toFixed(4)),
      evalMAP: Number(mAP.toFixed(4)),
      evalCount: n,
      evalMode: mode,
      evalSplitFingerprint: mode === 'fixed' ? String(split.fingerprint || '') : '',
      evalAt: new Date(),
    };
    // meta 上只写 eval*，绝不覆盖 val*（门禁用 valMAP 比较，混用会误拒新模型）
    await db.collection(COLLECTIONS.META).doc(META_ID).update({
      tauAbs: suggTauAbs,
      tauMargin: suggTauMargin,
      tauHigh: suggTauHigh,
      ...evalFields,
      updatedAt: new Date(),
    });

    // 同步到当前 active 模型的 metrics，后台「模型版本」表才有值可显示
    try {
      const cur = await db.collection(COLLECTIONS.MODELS)
        .where({ kind: 'reid', version: meta.modelVersion }).limit(1).get();
      const m = (cur.data || [])[0];
      if (m) {
        await db.collection(COLLECTIONS.MODELS).doc(m._id).update({
          metrics: { ...(m.metrics || {}), ...evalFields },
          updateTime: new Date(),
        });
      }
    } catch (e) {
      console.warn('[eval] 同步到模型记录失败（不影响阈值）:', e && e.message);
    }
    console.log(`已写回 meta：tauAbs=${suggTauAbs} tauMargin=${suggTauMargin} tauHigh=${suggTauHigh}`);
    console.log('（线上 30 秒内生效；Worker 下次 build_index 会用新阈值重写 pack）');
  }

  process.exit(0);
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
