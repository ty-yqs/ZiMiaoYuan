#!/usr/bin/env node
/**
 * experiment-upscale.js — 一次性实验：no_cat 图放大后再检测，判断是「没猫」还是「猫太小」
 *
 *   node deploy/reid/scripts/experiment-upscale.js --limit 40
 *
 * 结论怎么读：
 *   - 放大到 2x/3x 后检出率明显上升 → 是输入分辨率问题（换 640 输入 / 切片推理能救）
 *   - 放大后仍然检不出         → 图里确实没有猫（是数据问题，不是检测器问题）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const tcb = require(path.join(ROOT, 'deploy/reid-worker/lib/tcb'));
const { loadConfig } = require(path.join(ROOT, 'deploy/reid-worker/lib/env'));
const engineMod = require(path.join(ROOT, 'deploy/reid-worker/lib/engine'));
const engineLib = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/engine'));
const imageProc = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/image'));
const { COLLECTIONS } = require(path.join(ROOT, 'deploy/reid-worker/lib/reid/config'));

const cfg = loadConfig();

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

function upscale(img, s) {
  const w = Math.round(img.width * s);
  const h = Math.round(img.height * s);
  const r = imageProc.resizeBilinear(img.rgb, img.width, img.height, w, h);
  const u8 = new Uint8Array(r.length);
  for (let i = 0; i < r.length; i++) u8[i] = Math.max(0, Math.min(255, Math.round(r[i])));
  return { rgb: u8, width: w, height: h };
}

(async () => {
  tcb.init(cfg);
  const limit = Number(arg('limit', 40));
  const { engine } = await engineMod.getEngine(cfg);
  const rows = (await tcb.fetchAll(COLLECTIONS.PHOTOS, { quality: 'no_cat' })).slice(0, limit);

  let base = 0, up2 = 0, up3 = 0, n = 0;
  const samples = [];
  for (const p of rows) {
    try {
      const buf = await withTimeout(tcb.downloadBuffer(p.fileId), 15000);
      const img = engineLib.decodeImage(buf);
      const d0 = await engine.detect(img);
      const d2 = await engine.detect(upscale(img, 2));
      const d3 = await engine.detect(upscale(img, 3));
      n++;
      if (d0.length) base++;
      if (d2.length) up2++;
      if (d3.length) up3++;
      samples.push({ w: img.width, h: img.height, base: d0.length, up2: d2.length, up3: d3.length, s2: d2[0] && d2[0].score });
    } catch (e) {
      console.log(`  跳过一张: ${e.message}`);
    }
    if (n % 10 === 0) console.log(`  …${n} 张：原图检出 ${base}，2x ${up2}，3x ${up3}`);
  }

  console.log('');
  console.log(`no_cat 抽样 ${n} 张（conf=${engine.meta.detectorConf}）`);
  console.log(`  原分辨率检出 : ${base}`);
  console.log(`  2x 放大后检出: ${up2} (${(up2 / n * 100).toFixed(1)}%)`);
  console.log(`  3x 放大后检出: ${up3} (${(up3 / n * 100).toFixed(1)}%)`);
  const rescued = samples.filter(s => s.base === 0 && s.up3 > 0);
  console.log(`  结论: ${rescued.length > n * 0.2 ? '分辨率不足是主因（放大能救）' : '放大也救不回，图里确实没有猫（数据问题）'}`);
  process.exit(0);
})().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
