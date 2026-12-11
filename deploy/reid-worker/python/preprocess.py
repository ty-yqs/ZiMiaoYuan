"""
预处理：与 JS 侧 cloudfunctions/common/reid/image.js 保持同一套几何规则

为什么重要：建库向量由 Worker（Node）算，查询向量由云函数（Node）算，
两边的裁剪框必须完全一致；这里实现同样的 cropRect 供训练/评估使用，
否则训练看到的图和线上看到的图不是同一块区域。
"""

import numpy as np
from PIL import Image

IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def box_to_pixels(box, img_w, img_h):
    """归一化 [x,y,w,h] → 像素整数框（与 JS boxToPixels 一致）"""
    x = int(np.floor(box[0] * img_w + 0.5))
    y = int(np.floor(box[1] * img_h + 0.5))
    w = int(np.floor(box[2] * img_w + 0.5))
    h = int(np.floor(box[3] * img_h + 0.5))
    x = max(0, x)
    y = max(0, y)
    w = max(1, w)
    h = max(1, h)
    if x + w > img_w:
        w = img_w - x
    if y + h > img_h:
        h = img_h - y
    return x, y, max(1, w), max(1, h)


def crop_rect(img_w, img_h, box, margin=0.10):
    """检测框 → 正方形裁剪区（与 JS cropRect 一致）"""
    px, py, pw, ph = box_to_pixels(box, img_w, img_h)
    side = int(np.floor(max(pw, ph) * (1 + 2 * margin) + 0.5))
    side = max(1, min(side, img_w, img_h))

    cx = px + pw / 2.0
    cy = py + ph / 2.0
    x = int(np.floor(cx - side / 2.0 + 0.5))
    y = int(np.floor(cy - side / 2.0 + 0.5))

    if x < 0:
        x = 0
    if y < 0:
        y = 0
    if x + side > img_w:
        x = img_w - side
    if y + side > img_h:
        y = img_h - side
    return max(0, x), max(0, y), side, side


def crop_by_box(pil_img, box, margin=0.10):
    """按检测框裁正方形（PIL）"""
    w, h = pil_img.size
    x, y, cw, ch = crop_rect(w, h, box, margin)
    return pil_img.crop((x, y, x + cw, y + ch))


def to_nchw(pil_resized):
    """PIL(RGB) → 归一化 NCHW float32（与 JS toNchw 一致）"""
    arr = np.asarray(pil_resized.convert("RGB"), dtype=np.float32) / 255.0
    arr = (arr - IMAGENET_MEAN) / IMAGENET_STD
    arr = np.transpose(arr, (2, 0, 1))
    return np.ascontiguousarray(arr, dtype=np.float32)


def load_rgb(path):
    return Image.open(path).convert("RGB")
