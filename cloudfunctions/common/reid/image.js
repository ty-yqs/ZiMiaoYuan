/**
 * 纯 JS 图像处理（无原生依赖，只依赖 jpeg-js）
 *
 * 这里所有几何/采样算法必须与 Python 侧 deploy/reid-worker/python/reid/preprocess.py
 * **逐像素一致**（scripts/golden-preprocess 会断言）。所以：
 * - 不用 canvas / sharp（缩放算法不可控）
 * - 双线性用半像素中心对齐 + 边缘 clamp，输入输出都保持 float，直到归一化才做除法
 * - 不用 Math.round（Python 的 np.round 是银行家舍入），需要取整处统一 Math.floor(v+0.5)
 */

const jpeg = require('jpeg-js');

/**
 * 解码 JPEG → RGB
 * @param {Buffer} buf
 * @returns {{width:number,height:number,rgb:Uint8Array}}
 */
function decodeJpeg(buf) {
  if (!buf || buf.length < 4) throw new Error('图片为空');
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) {
    throw new Error('不是 JPEG 图片');
  }
  const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
  const { width, height, data } = decoded;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    rgb[j] = data[i];
    rgb[j + 1] = data[i + 1];
    rgb[j + 2] = data[i + 2];
  }
  return { width, height, rgb };
}

/** 编码 RGB → JPEG（调试用） */
function encodeJpeg(rgb, width, height, quality = 90) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0, k = 0; i < width * height; i++, j += 3, k += 4) {
    rgba[k] = rgb[j];
    rgba[k + 1] = rgb[j + 1];
    rgba[k + 2] = rgb[j + 2];
    rgba[k + 3] = 255;
  }
  return jpeg.encode({ data: rgba, width, height }, quality).data;
}

/**
 * 保持长宽比缩放 + 居中填充（letterbox，填充值 114，与 YOLOX 官方一致）
 * @returns {{data:Float32Array,width:number,height:number,scale:number,padX:number,padY:number}}
 */
function letterbox(rgb, width, height, inW, inH, fill = 114) {
  const scale = Math.min(inW / width, inH / height);
  const newW = Math.max(1, Math.floor(width * scale + 0.5));
  const newH = Math.max(1, Math.floor(height * scale + 0.5));
  const resized = resizeBilinear(rgb, width, height, newW, newH);

  const padX = Math.floor((inW - newW) / 2);
  const padY = Math.floor((inH - newH) / 2);
  const out = new Float32Array(inW * inH * 3);
  out.fill(fill);

  for (let y = 0; y < newH; y++) {
    const dy = y + padY;
    if (dy < 0 || dy >= inH) continue;
    for (let x = 0; x < newW; x++) {
      const dx = x + padX;
      if (dx < 0 || dx >= inW) continue;
      const s = (y * newW + x) * 3;
      const d = (dy * inW + dx) * 3;
      out[d] = resized[s];
      out[d + 1] = resized[s + 1];
      out[d + 2] = resized[s + 2];
    }
  }
  return { data: out, width: inW, height: inH, scale, padX, padY };
}

/**
 * 双线性缩放（半像素中心 + 边缘 clamp），输出保持 0–255 浮点
 * @returns {Float32Array} HWC RGB
 */
function resizeBilinear(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh * 3);
  if (sw === dw && sh === dh) {
    for (let i = 0; i < out.length; i++) out[i] = src[i];
    return out;
  }

  const x0s = new Int32Array(dw);
  const x1s = new Int32Array(dw);
  const wxs = new Float64Array(dw);
  const xRatio = sw / dw;
  for (let dx = 0; dx < dw; dx++) {
    let sx = (dx + 0.5) * xRatio - 0.5;
    if (sx < 0) sx = 0;
    if (sx > sw - 1) sx = sw - 1;
    const x0 = Math.floor(sx);
    const x1 = x0 + 1 > sw - 1 ? sw - 1 : x0 + 1;
    x0s[dx] = x0;
    x1s[dx] = x1;
    wxs[dx] = sx - x0;
  }

  const yRatio = sh / dh;
  for (let dy = 0; dy < dh; dy++) {
    let sy = (dy + 0.5) * yRatio - 0.5;
    if (sy < 0) sy = 0;
    if (sy > sh - 1) sy = sh - 1;
    const y0 = Math.floor(sy);
    const y1 = y0 + 1 > sh - 1 ? sh - 1 : y0 + 1;
    const wy = sy - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;

    for (let dx = 0; dx < dw; dx++) {
      const x0 = x0s[dx];
      const x1 = x1s[dx];
      const wx = wxs[dx];
      const i00 = (row0 + x0) * 3;
      const i01 = (row0 + x1) * 3;
      const i10 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const w00 = (1 - wx) * (1 - wy);
      const w01 = wx * (1 - wy);
      const w10 = (1 - wx) * wy;
      const w11 = wx * wy;
      const o = (dy * dw + dx) * 3;
      out[o] = src[i00] * w00 + src[i01] * w01 + src[i10] * w10 + src[i11] * w11;
      out[o + 1] = src[i00 + 1] * w00 + src[i01 + 1] * w01 + src[i10 + 1] * w10 + src[i11 + 1] * w11;
      out[o + 2] = src[i00 + 2] * w00 + src[i01 + 2] * w01 + src[i10 + 2] * w10 + src[i11 + 2] * w11;
    }
  }
  return out;
}

/**
 * 归一化坐标框 → 像素整数框
 * @param {number[]} box [x,y,w,h] 归一化
 * @returns {{x:number,y:number,w:number,h:number}}
 */
function boxToPixels(box, imgW, imgH) {
  let x = Math.floor(box[0] * imgW + 0.5);
  let y = Math.floor(box[1] * imgH + 0.5);
  let w = Math.floor(box[2] * imgW + 0.5);
  let h = Math.floor(box[3] * imgH + 0.5);
  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  if (x + w > imgW) w = imgW - x;
  if (y + h > imgH) h = imgH - y;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  return { x, y, w, h };
}

/**
 * 检测框 → 正方形裁剪区（目标导向，不是中心裁剪）
 *
 * 边长 = max(w,h) × (1 + 2×margin)，以框中心为中心；
 * 越界时整体平移回图内（不缩小），图本身比边长小则退化为整图。
 *
 * @param {number} imgW
 * @param {number} imgH
 * @param {number[]} box 归一化 [x,y,w,h]
 * @param {number} margin 例如 0.10
 * @returns {{x:number,y:number,w:number,h:number}} 整数像素
 */
function cropRect(imgW, imgH, box, margin = 0.10) {
  const px = boxToPixels(box, imgW, imgH);
  let side = Math.floor(Math.max(px.w, px.h) * (1 + 2 * margin) + 0.5);
  if (side < 1) side = 1;
  if (side > imgW) side = imgW;
  if (side > imgH) side = imgH;

  const cx = px.x + px.w / 2;
  const cy = px.y + px.h / 2;
  let x = Math.floor(cx - side / 2 + 0.5);
  let y = Math.floor(cy - side / 2 + 0.5);

  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + side > imgW) x = imgW - side;
  if (y + side > imgH) y = imgH - side;
  if (x < 0) x = 0;
  if (y < 0) y = 0;

  return { x, y, w: side, h: side };
}

/** 从 RGB 图里裁一块（整数像素，无插值） */
function cropRgb(rgb, imgW, imgH, rect) {
  const out = new Uint8Array(rect.w * rect.h * 3);
  for (let y = 0; y < rect.h; y++) {
    const sy = rect.y + y;
    if (sy < 0 || sy >= imgH) continue;
    const srcRow = (sy * imgW + rect.x) * 3;
    const dstRow = y * rect.w * 3;
    for (let x = 0; x < rect.w; x++) {
      const sx = rect.x + x;
      if (sx < 0 || sx >= imgW) continue;
      out[dstRow + x * 3] = rgb[srcRow + x * 3];
      out[dstRow + x * 3 + 1] = rgb[srcRow + x * 3 + 1];
      out[dstRow + x * 3 + 2] = rgb[srcRow + x * 3 + 2];
    }
  }
  return out;
}

/** 把 0–255 的 HWC RGB 浮点转成归一化 NCHW Float32 */
function toNchw(hwc, width, height, mean, std) {
  const n = width * height;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const r = hwc[i * 3];
    const g = hwc[i * 3 + 1];
    const b = hwc[i * 3 + 2];
    out[i] = (r / 255 - mean[0]) / std[0];
    out[n + i] = (g / 255 - mean[1]) / std[1];
    out[2 * n + i] = (b / 255 - mean[2]) / std[2];
  }
  return out;
}

/**
 * 只做 HWC→NCHW 转置并按系数缩放（检测器输入用）
 * - YOLOX 要 0–255：scale = 1
 * - YOLOv8 要 0–1：scale = 1/255
 */
function toNchwSimple(hwc, width, height, scale = 1) {
  const n = width * height;
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    out[i] = hwc[i * 3] * scale;
    out[n + i] = hwc[i * 3 + 1] * scale;
    out[2 * n + i] = hwc[i * 3 + 2] * scale;
  }
  return out;
}


/** 拉普拉斯方差（模糊检测），灰度近似 */
function laplacianVariance(rgb, width, height) {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = (y * width + x) * 3;
      const gray = (v) => (rgb[v] * 299 + rgb[v + 1] * 587 + rgb[v + 2] * 114) / 1000;
      const lap = -4 * gray(i)
        + gray(i - 3) + gray(i + 3)
        + gray(i - width * 3) + gray(i + width * 3);
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (!count) return 0;
  const mean = sum / count;
  return sumSq / count - mean * mean;
}

module.exports = {
  decodeJpeg,
  encodeJpeg,
  letterbox,
  resizeBilinear,
  boxToPixels,
  cropRect,
  cropRgb,
  toNchw,
  toNchwSimple,
  laplacianVariance,
};
