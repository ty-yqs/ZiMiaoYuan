#!/usr/bin/env node
/**
 * analyze-detector.js — 量化检测器在当前图库上的表现（没有人工框时的近似召回）
 *
 * 这是排查「检测成功率不高」的第一步：先分清到底是
 *   ① 图里真的没有猫（数据问题）
 *   ② 猫太小/太远，416 分辨率看不出来（输入分辨率问题）
 *   ③ 阈值太严（conf 0.35 把低分框滤掉了）
 *   ④ 模型本身弱（换更强的检测器）
 *
 *   node bin/analyze-detector.js                 # 全库，conf 0.35（线上口径）
 *   node bin/analyze-detector.js --limit 80 --conf 0.1
 *   node bin/analyze-detector.js --out /tmp/det.csv
 *
 * 输出：每个质量档的检出率、以及「最高猫分数」的分布（p50/p90/p99），
 * 后者最能说明问题：如果 no_cat 图的最高分普遍在 0.1~0.3，说明模型看得见但不敢报；
 * 如果普遍 < 0.1，那多半真的没有猫。
 */

const fs = require('fs');
const path = require('path');

const engineMod = require('../lib/engine');
const engineLib = require('../lib/reid/engine');
const imageProc = require('../lib/reid/image');
const detector = require('../lib/reid/detector');
const onnx = require('../lib/reid/onnx');
const tcb = require('../lib/tcb');
const { loadConfig } = require('../lib/env');
const { COLLECTIONS } = require('../lib/reid/config');

const cfg = loadConfig();

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
}

async function main() {
  tcb.init(cfg);
  const limit = Number(arg('limit', 0)) || 0;
  const conf = Number(arg('conf', 0.35));
  const outPath = String(arg('out', ''));

  const { meta, engine } = await engineMod.getEngine(cfg);
  if (!engine) throw new Error('引擎未就绪');

  // 用同一份 onnx 自己跑一遍，这样可以自由改 conf 而不影响线上
  const detFile = fs.readdirSync(path.join(cfg.cacheDir, 'artifacts')).find(f => f.startsWith('detector-'));
  const detPath = path.join(cfg.cacheDir, 'artifacts', detFile);
  const session = await onnx.getSession(detPath, detFile, { intraOpNumThreads: 4 });
  const detMeta = { ...meta, detectorConf: 0.05, nmsIou: meta.nmsIou || 0.45 };

  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {});
  const list = limit > 0 ? rows.slice(0, limit) : rows;

  const byQuality = {};
  const csv = ['fileId,quality,catCount,width,height,detAtConf,bestScore'];
  let done = 0;

  for (const p of list) {
    let entry = byQuality[p.quality] || (byQuality[p.quality] = { n: 0, hit: 0, scores: [], dets: 0 });
    entry.n++;
    try {
      const buf = await tcb.downloadBuffer(p.fileId);
      const img = engineLib.decodeImage(buf);
      const lb = imageProc.letterbox(img.rgb, img.width, img.height, Number(meta.detectorInputSize || 416), Number(meta.detectorInputSize || 416));
      const nchw = imageProc.toNchwSimple(lb.data, lb.width, lb.height, 1);
      const out = await onnx.run(session, nchw, [1, 3, lb.width, lb.height]);
      // 用 0.05 的低阈值解码，拿到全量候选后再按目标 conf 过滤
      const all = detector.mapBack(detector.decode({ data: out.data, dims: out.dims }, detMeta), lb, img.width, img.height);
      const best = all.length ? Math.max(...all.map(d => d.score)) : 0;
      const hit = all.filter(d => d.score >= conf).length;
      entry.scores.push(best);
      entry.dets += hit;
      if (hit > 0) entry.hit++;
      csv.push([p.fileId, p.quality, p.catCount, img.width, img.height, hit, best.toFixed(4)].join(','));
    } catch (e) {
      entry.scores.push(-1);
      csv.push([p.fileId, p.quality, p.catCount, '', '', 'ERR', ''].join(','));
    }
    done++;
    if (done % 40 === 0) console.log(`  …${done}/${list.length}`);
  }

  console.log('');
  console.log(`检测器 ${meta.detectorVersion} @ ${meta.detectorInputSize}px，判定阈值 conf=${conf}`);
  console.log('质量档     张数   检出率   最高分 p50 / p90 / p99');
  for (const q of ['ok', 'multi_cat', 'ambiguous', 'no_cat', 'too_small', 'low_quality']) {
    const e = byQuality[q];
    if (!e) continue;
    const valid = e.scores.filter(s => s >= 0);
    console.log(
      `${q.padEnd(11)} ${String(e.n).padStart(4)}  ${((e.hit / e.n) * 100).toFixed(1).padStart(6)}%   ` +
      `${pct(valid, 50).toFixed(3)} / ${pct(valid, 90).toFixed(3)} / ${pct(valid, 99).toFixed(3)}`
    );
  }

  if (outPath) {
    fs.writeFileSync(outPath, csv.join('\n'));
    console.log(`\n明细已写出: ${outPath}`);
  }
  process.exit(0);
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
