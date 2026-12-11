/**
 * 猫检测后处理（纯 JS）
 *
 * 支持两种 ONNX 输出格式：
 * - `yolox`  : 官方 yolox_nano.onnx，输出 [1, N, 85] 原始头（4 box + 1 obj + 80 cls），
 *              需要按 stride [8,16,32] 做 grid/stride 解码
 * - `yolov8` : ultralytics 导出，输出 [1, 84, N] 已解码（cx,cy,w,h + 80 cls，像素坐标）
 *
 * 两种都在 letterbox 后的输入坐标系里算，最后统一映射回原图并归一化。
 */

const { COCO_CAT_CLASS } = require('./config');

/** 解析输出维度里「锚点数」与「每锚点字段数」 */
function anchorLayout(dims, format) {
  // dims 去掉 batch
  const d = dims.length === 3 ? dims.slice(1) : dims;
  if (format === 'yolov8') {
    // [84, N] 或 [N, 84]
    if (d[0] <= 200 && d[1] > 200) return { rows: d[1], cols: d[0], transposed: true };
    return { rows: d[0], cols: d[1], transposed: false };
  }
  // yolox: [N, 85]
  return { rows: d[0], cols: d[1], transposed: false };
}

/** YOLOX 官方 demo_postprocess：grid + stride 解码 */
function yoloxStrides(inputSize) {
  const candidates = [[8, 16, 32], [8, 16, 32, 64]];
  for (const strides of candidates) {
    const total = strides.reduce((acc, s) => {
      const hs = Math.floor(inputSize / s);
      return acc + hs * hs;
    }, 0);
    if (total) {
      // 由调用方用 total 校验
      return { strides, total };
    }
  }
  return { strides: [8, 16, 32], total: 0 };
}

function buildGrid(inputSize, strides) {
  const grids = [];
  const expanded = [];
  for (const stride of strides) {
    const hsize = Math.floor(inputSize / stride);
    const wsize = Math.floor(inputSize / stride);
    for (let y = 0; y < hsize; y++) {
      for (let x = 0; x < wsize; x++) {
        grids.push(x, y);
        expanded.push(stride);
      }
    }
  }
  return { grids, expanded, n: expanded.length };
}

/**
 * 解码检测结果（letterbox 坐标系）
 * @param {{data:Float32Array|Float32Array[],dims:number[]}} output
 * @param {object} meta
 * @returns {Array<{box:number[], score:number}>} box 为 letterbox 像素坐标 xyxy
 */
function decode(output, meta) {
  const format = meta.detectorFormat || 'yolox';
  const conf = Number(meta.detectorConf || 0.35);
  const inputSize = Number(meta.detectorInputSize || 416);
  const data = output.data;
  const layout = anchorLayout(output.dims, format);

  let out = [];
  if (format === 'yolov8') out = decodeYolov8(data, layout, conf);
  else out = decodeYolox(data, layout, conf, inputSize);

  return nms(out, Number(meta.nmsIou || 0.45)).slice(0, 20);
}

function decodeYolov8(data, layout, conf) {
  const { rows, cols, transposed } = layout;
  const out = [];
  const get = transposed
    ? (row, col) => data[col * rows + row]
    : (row, col) => data[row * cols + col];

  for (let i = 0; i < rows; i++) {
    let best = -1;
    let bestCls = -1;
    for (let c = 0; c < 80; c++) {
      const s = get(i, 4 + c);
      if (s > best) { best = s; bestCls = c; }
    }
    if (bestCls !== COCO_CAT_CLASS || best < conf) continue;
    const cx = get(i, 0);
    const cy = get(i, 1);
    const w = get(i, 2);
    const h = get(i, 3);
    out.push({
      box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
      score: best,
    });
  }
  return out;
}

function decodeYolox(data, layout, conf, inputSize) {
  const { rows, cols } = layout;
  const { strides } = yoloxStrides(inputSize);
  const { grids, expanded, n } = buildGrid(inputSize, strides);
  if (n !== rows) {
    // 维度对不上时尝试 p6
    const p6 = buildGrid(inputSize, [8, 16, 32, 64]);
    if (p6.n === rows) return decodeYoloxWithGrid(data, rows, cols, conf, p6);
    throw new Error(`YOLOX 输出维度不匹配: rows=${rows}, n=${n}`);
  }
  return decodeYoloxWithGrid(data, rows, cols, conf, { grids, expanded, n });
}

function decodeYoloxWithGrid(data, rows, cols, conf, grid) {
  const out = [];
  const { grids, expanded } = grid;
  for (let i = 0; i < rows; i++) {
    const base = i * cols;
    const obj = data[base + 4];
    if (obj < conf) continue;
    let best = -1;
    let bestCls = -1;
    for (let c = 0; c < 80; c++) {
      const s = data[base + 5 + c];
      if (s > best) { best = s; bestCls = c; }
    }
    if (bestCls !== COCO_CAT_CLASS) continue;
    const score = obj * best;
    if (score < conf) continue;

    const stride = expanded[i];
    const cx = (data[base] + grids[i * 2]) * stride;
    const cy = (data[base + 1] + grids[i * 2 + 1]) * stride;
    const w = Math.exp(data[base + 2]) * stride;
    const h = Math.exp(data[base + 3]) * stride;
    out.push({
      box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2],
      score,
    });
  }
  return out;
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const iw = Math.max(0, x2 - x1);
  const ih = Math.max(0, y2 - y1);
  const inter = iw * ih;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union <= 0 ? 0 : inter / union;
}

function nms(dets, iouThresh) {
  const sorted = dets.slice().sort((x, y) => y.score - x.score);
  const keep = [];
  const suppressed = new Array(sorted.length).fill(false);
  for (let i = 0; i < sorted.length; i++) {
    if (suppressed[i]) continue;
    keep.push(sorted[i]);
    for (let j = i + 1; j < sorted.length; j++) {
      if (suppressed[j]) continue;
      if (iou(sorted[i].box, sorted[j].box) > iouThresh) suppressed[j] = true;
    }
  }
  return keep;
}

/**
 * letterbox 坐标 → 原图归一化坐标 [x,y,w,h]
 * 反向映射：(x - padX) / scale
 */
function mapBack(dets, lb, imgW, imgH) {
  const out = [];
  for (const d of dets) {
    const x1 = (d.box[0] - lb.padX) / lb.scale;
    const y1 = (d.box[1] - lb.padY) / lb.scale;
    const x2 = (d.box[2] - lb.padX) / lb.scale;
    const y2 = (d.box[3] - lb.padY) / lb.scale;

    const cx1 = Math.max(0, Math.min(imgW, x1));
    const cy1 = Math.max(0, Math.min(imgH, y1));
    const cx2 = Math.max(0, Math.min(imgW, x2));
    const cy2 = Math.max(0, Math.min(imgH, y2));
    const w = cx2 - cx1;
    const h = cy2 - cy1;
    if (w < 2 || h < 2) continue;

    out.push({
      box: [
        Number((cx1 / imgW).toFixed(6)),
        Number((cy1 / imgH).toFixed(6)),
        Number((w / imgW).toFixed(6)),
        Number((h / imgH).toFixed(6)),
      ],
      score: Number(d.score.toFixed(4)),
      area: (w / imgW) * (h / imgH),
    });
  }
  // 面积大的在前（多猫时「主猫」基本是大的）
  out.sort((a, b) => b.area - a.area);
  return out;
}

module.exports = { decode, nms, iou, mapBack, anchorLayout };
