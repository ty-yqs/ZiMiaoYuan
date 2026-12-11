#!/usr/bin/env node
/**
 * compare-detectors.js — 两个检测器在同一批图上的检出率与时延对照
 *
 *   node deploy/reid/scripts/compare-detectors.js \
 *     --a /path/yolox_nano.onnx  --a-format yolox  --a-size 416 --a-conf 0.35 \
 *     --b /path/yolov8n.onnx     --b-format yolov8 --b-size 640 --b-conf 0.25 \
 *     --limit 40
 *
 * 取样策略：从 ok（有猫）与 no_cat（应该没猫）各抽一半，
 * 分别看「有猫的图会不会漏」「没猫的图会不会乱报」，以及 CPU 单张时延。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const tcb = require(path.join(ROOT, 'deploy/reid-worker/lib/tcb'));
const { loadConfig } = require(path.join(ROOT, 'deploy/reid-worker/lib/env'));
const imageProc = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/image'));
const detector = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/detector'));
const onnx = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/onnx'));
const { COLLECTIONS } = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/config'));

const cfg = loadConfig();
function arg(n, d = '') {
  const i = process.argv.indexOf(`--${n}`);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

async function loadDetector(file, format, size, conf) {
  const session = await onnx.getSession(file, path.basename(file) + size, { intraOpNumThreads: 4 });
  const meta = { detectorFormat: format, detectorInputSize: size, detectorConf: conf, nmsIou: 0.45 };
  return {
    async run(img) {
      const lb = imageProc.letterbox(img.rgb, img.width, img.height, size, size);
      const scale = format === 'yolov8' ? 1 / 255 : 1;
      const nchw = imageProc.toNchwSimple(lb.data, size, size, scale);
      const t0 = Date.now();
      const out = await onnx.run(session, nchw, [1, 3, size, size]);
      const ms = Date.now() - t0;
      const dets = detector.mapBack(detector.decode({ data: out.data, dims: out.dims }, meta), lb, img.width, img.height);
      return { dets, ms };
    },
  };
}

(async () => {
  tcb.init(cfg);
  const limit = Number(arg('limit', 40));
  const a = await loadDetector(String(arg('a', '')), String(arg('a-format', 'yolox')), Number(arg('a-size', 416)), Number(arg('a-conf', 0.35)));
  const b = await loadDetector(String(arg('b', '')), String(arg('b-format', 'yolov8')), Number(arg('b-size', 640)), Number(arg('b-conf', 0.25)));
  console.log('A:', arg('a'), arg('a-format'), arg('a-size') + 'px', 'conf', arg('a-conf'));
  console.log('B:', arg('b'), arg('b-format'), arg('b-size') + 'px', 'conf', arg('b-conf'));

  const okRows = (await tcb.fetchAll(COLLECTIONS.PHOTOS, { quality: 'ok' })).slice(0, Math.ceil(limit / 2));
  const ncRows = (await tcb.fetchAll(COLLECTIONS.PHOTOS, { quality: 'no_cat' })).slice(0, Math.ceil(limit / 2));

  const stat = { ok: { n: 0, a: 0, b: 0, ams: [], bms: [] }, no_cat: { n: 0, a: 0, b: 0, ams: [], bms: [] } };
  for (const [group, rows] of [['ok', okRows], ['no_cat', ncRows]]) {
    for (const p of rows) {
      let img;
      try { img = imageProc.decodeJpeg(await withTimeout(tcb.downloadBuffer(p.fileId), 15000)); } catch (e) { continue; }
      const ra = await a.run(img);
      const rb = await b.run(img);
      const s = stat[group];
      s.n++;
      if (ra.dets.length) s.a++;
      if (rb.dets.length) s.b++;
      s.ams.push(ra.ms); s.bms.push(rb.ms);
      if (s.n % 10 === 0) console.log(`  ${group} ${s.n} 张: A 检出 ${s.a} / B 检出 ${s.b}`);
    }
  }

  const avg = arr => arr.length ? (arr.reduce((x, y) => x + y, 0) / arr.length).toFixed(0) : '-';
  console.log('');
  console.log('分组      张数   A 检出率   B 检出率   A 平均耗时   B 平均耗时');
  for (const g of ['ok', 'no_cat']) {
    const s = stat[g];
    if (!s.n) continue;
    console.log(`${g.padEnd(9)} ${String(s.n).padStart(4)}   ${((s.a / s.n) * 100).toFixed(1).padStart(6)}%    ${((s.b / s.n) * 100).toFixed(1).padStart(6)}%     ${avg(s.ams).padStart(6)}ms      ${avg(s.bms).padStart(6)}ms`);
  }
  process.exit(0);
})().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
