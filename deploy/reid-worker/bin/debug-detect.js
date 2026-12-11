#!/usr/bin/env node
/**
 * debug-detect.js — 把检测结果画成一张拼图，用于肉眼验证「框对不对」
 *
 *   node bin/debug-detect.js --limit 12 --out /tmp/detect-check.jpg
 *   node bin/debug-detect.js --quality no_cat --limit 8
 *
 * 每格 320×320：原图中心裁方的缩略图 + 红框（检测到的猫）。
 * 格子外框颜色：绿=ok 单猫、黄=多猫、红=无猫、灰=其它。
 * 没有文字（避免引入字体依赖），靠颜色和框判断。
 */

const fs = require('fs');

const { loadConfig } = require('../lib/env');
const tcb = require('../lib/tcb');
const engineMod = require('../lib/engine');
const imageProc = require('../lib/reid/image');
const { COLLECTIONS } = require('../lib/reid/config');

const cfg = loadConfig();
const CELL = 320;

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

/** 在大图上画矩形（绝对像素坐标） */
function drawRectPx(sheet, sheetW, sheetH, x0, y0, x1, y1, color, thickness = 3) {
  const put = (x, y) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= sheetW || y >= sheetH) return;
    const i = (y * sheetW + x) * 3;
    sheet[i] = color[0]; sheet[i + 1] = color[1]; sheet[i + 2] = color[2];
  };
  x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0));
  x1 = Math.min(sheetW - 1, Math.round(x1)); y1 = Math.min(sheetH - 1, Math.round(y1));
  for (let t = 0; t < thickness; t++) {
    for (let x = x0; x <= x1; x++) { put(x, y0 + t); put(x, y1 - t); }
    for (let y = y0; y <= y1; y++) { put(x0 + t, y); put(x1 - t, y); }
  }
}

/** 中心裁正方形 + 缩放到 CELL */
function thumbSquare(rgb, w, h) {
  const side = Math.min(w, h);
  const rect = { x: Math.floor((w - side) / 2), y: Math.floor((h - side) / 2), w: side, h: side };
  const crop = imageProc.cropRgb(rgb, w, h, rect);
  const resized = imageProc.resizeBilinear(crop, rect.w, rect.h, CELL, CELL);
  const out = new Uint8Array(CELL * CELL * 3);
  for (let i = 0; i < out.length; i++) {
    const v = Math.round(resized[i]);
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

function statusColor(quality) {
  if (quality === 'ok') return [40, 200, 90];
  if (quality === 'multi_cat') return [240, 200, 40];
  if (quality === 'no_cat') return [230, 60, 60];
  if (quality === 'ambiguous') return [230, 140, 40];
  return [140, 140, 140];
}

async function main() {
  tcb.init(cfg);
  const limit = Number(arg('limit', 12));
  const quality = String(arg('quality', ''));
  const outPath = String(arg('out', '/tmp/detect-check.jpg'));

  const db = tcb.getDB();
  const rows = await db.collection(COLLECTIONS.PHOTOS)
    .where(quality ? { quality } : {}).limit(limit).get();
  const photos = rows.data || [];
  if (!photos.length) { console.log('没有匹配记录'); process.exit(0); }

  const { engine, meta } = await engineMod.getEngine(cfg);
  console.log(`模型 ${meta.modelVersion} / 检测器 ${meta.detectorVersion} / 抽样 ${photos.length}`);

  const COLS = Math.min(4, photos.length);
  const ROWS = Math.ceil(photos.length / COLS);
  const sheetW = CELL * COLS;
  const sheetH = CELL * ROWS;
  const sheet = new Uint8Array(sheetW * sheetH * 3).fill(32);

  for (let idx = 0; idx < photos.length; idx++) {
    const p = photos[idx];
    const cx = (idx % COLS) * CELL;
    const cy = Math.floor(idx / COLS) * CELL;
    let dets = [];
    let thumb;
    try {
      const buf = await tcb.downloadBuffer(p.fileId);
      const img = imageProc.decodeJpeg(buf);
      dets = await engine.detect(img);
      thumb = thumbSquare(img.rgb, img.width, img.height);

      // 原图归一化坐标 → 中心裁正方形后的归一化坐标
      const sW = Math.min(img.width, img.height) / img.width;
      const sH = Math.min(img.width, img.height) / img.height;
      for (const det of dets) {
        const b = det.box;
        const nx = (b[0] - (1 - sW) / 2) / sW;
        const ny = (b[1] - (1 - sH) / 2) / sH;
        const nw = b[2] / sW;
        const nh = b[3] / sH;
        drawRectPx(sheet, sheetW, sheetH,
          cx + nx * CELL, cy + ny * CELL,
          cx + (nx + nw) * CELL, cy + (ny + nh) * CELL,
          [255, 40, 40], 3);
      }
    } catch (e) {
      thumb = new Uint8Array(CELL * CELL * 3).fill(70);
      console.log(`[${idx}] ERROR ${e.message}`);
    }

    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) {
        const s = (y * CELL + x) * 3;
        const d = ((cy + y) * sheetW + cx + x) * 3;
        sheet[d] = thumb[s]; sheet[d + 1] = thumb[s + 1]; sheet[d + 2] = thumb[s + 2];
      }
    }
    const c = statusColor(p.quality);
    drawRectPx(sheet, sheetW, sheetH, cx, cy, cx + CELL - 1, cy + CELL - 1, c, 2);

    console.log(`[${idx}] quality=${p.quality} catCount=${p.catCount} detNow=${dets.length} ${String(p.fileId).split('/').pop()}`);
  }

  const jpg = imageProc.encodeJpeg(sheet, sheetW, sheetH, 88);
  fs.writeFileSync(outPath, jpg);
  console.log(`拼图: ${outPath} (${(jpg.length / 1024).toFixed(0)}KB, ${sheetW}x${sheetH})`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
