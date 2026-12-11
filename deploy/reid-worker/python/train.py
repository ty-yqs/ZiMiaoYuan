"""
训练脚本：清洗后的图库 → ArcFace 度量学习 → 导出 ONNX

用法（由 Worker 调用，也可手动跑）：
  python train.py --manifest /path/manifest.json --out /path/artifacts/v20261211-abc1234 \
      --epochs 40 --input-size 320 --device cuda:0 --backbone mobilenet_v3_small

产出：
  <out>/model.onnx     推理模型（已 L2 归一化输出）
  <out>/metrics.json   Rank-1 / Rank-3 / mAP / 数据统计
  <out>/ckpt.pth       训练权重（便于复现/续训）

设计取舍：
- 数据很少（几十类、几百张），所以全部**从 ImageNet 预训练底座全量重训**，
  不做「在上一版模型上增量微调」——会漂移和遗忘。
- 类别按 catId 固定排序，保证可复现。
- 评估按「每猫留出 20% 图片做 query」的 identity-aware 切分，
  并且 query 不进 gallery，避免自欺欺人。
"""

import argparse
import hashlib
import json
import os
import random
import time

import numpy as np
import torch
import torch.nn as nn
from PIL import Image
from torch.utils.data import Dataset, DataLoader, Sampler
from torchvision import transforms

from model import ReIDNet, InferenceWrapper, GeM  # noqa: F401
from preprocess import crop_by_box, to_nchw, IMAGENET_MEAN, IMAGENET_STD


def set_seed(seed):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


class ManifestDataset(Dataset):
    def __init__(self, items, cat2idx, input_size, train=True, crop_margin=0.10):
        self.items = items
        self.cat2idx = cat2idx
        self.input_size = input_size
        # 裁剪边距必须与线上 meta.cropMargin 一致，否则训练/评估看到的区域
        # 与生产提特征的区域不同，指标不再代表线上表现
        self.crop_margin = crop_margin
        if train:
            self.tf = transforms.Compose([
                transforms.RandomResizedCrop(input_size, scale=(0.7, 1.0), ratio=(0.85, 1.18)),
                transforms.RandomHorizontalFlip(p=0.5),
                transforms.ColorJitter(brightness=0.2, contrast=0.2, saturation=0.15, hue=0.02),
                transforms.ToTensor(),
                transforms.Normalize(IMAGENET_MEAN.tolist(), IMAGENET_STD.tolist()),
                transforms.RandomErasing(p=0.3, scale=(0.02, 0.12)),
            ])
        else:
            # 评估不走 torchvision（它对 BILINEAR 默认 antialias=True），
            # 而是复用 preprocess.to_nchw（PIL 双线性），与基准 ONNX 模型、与线上
            # Node 侧 image.js 的缩放保持同一套几何规则。
            # 否则「候选模型 vs 基准模型」的比较里混入了预处理差异。
            self.tf = None

    def __len__(self):
        return len(self.items)

    def __getitem__(self, idx):
        it = self.items[idx]
        img = Image.open(it["path"]).convert("RGB")
        img = crop_by_box(img, it["box"], margin=self.crop_margin)
        if self.tf is None:
            # 确定性路径：与 OnnxEmbedder 逐像素一致
            img = img.resize((self.input_size, self.input_size), Image.BILINEAR)
            arr = to_nchw(img)
            tensor = torch.from_numpy(arr)
        else:
            tensor = self.tf(img)
        return tensor, self.cat2idx[it["catId"]]


class PKSampler(Sampler):
    """每个 batch 抽 P 个身份 × K 张，保证 ArcFace 每轮都能见到正负样本对"""

    def __init__(self, labels, p=8, k=4, batches_per_epoch=None):
        self.labels = np.array(labels)
        self.p = p
        self.k = k
        self.classes = sorted(set(self.labels.tolist()))
        self.by_class = {c: np.where(self.labels == c)[0].tolist() for c in self.classes}
        self.batches_per_epoch = batches_per_epoch or max(1, len(self.labels) // (p * k))

    def __iter__(self):
        for _ in range(self.batches_per_epoch):
            chosen = random.sample(self.classes, min(self.p, len(self.classes)))
            batch = []
            for c in chosen:
                pool = self.by_class[c]
                take = pool if len(pool) >= self.k else pool
                picks = random.choices(take, k=self.k) if len(pool) < self.k else random.sample(pool, self.k)
                batch.extend(picks)
            random.shuffle(batch)
            yield batch

    def __len__(self):
        return self.batches_per_epoch


def split_items(items, seed=42, val_ratio=0.2):
    """每只猫留出 val_ratio 做 query；至少 1 张、至多 3 张"""
    rng = random.Random(seed)
    by_cat = {}
    for it in items:
        by_cat.setdefault(it["catId"], []).append(it)
    train, val = [], []
    for cat_id, lst in by_cat.items():
        lst = sorted(lst, key=lambda x: x["path"])
        n = len(lst)
        if n <= 2:
            train.extend(lst)
            continue
        k = max(1, min(3, int(round(n * val_ratio))))
        idx = list(range(n))
        rng.shuffle(idx)
        val_idx = set(idx[:k])
        for i, it in enumerate(lst):
            (val if i in val_idx else train).append(it)
    return train, val


def split_by_eval_set(items, eval_split_path):
    """
    用**固定评估集**切分，而不是每次随机 20%。

    为什么必须改：随机切分让每个版本的评估照片都不一样，
    「0.7141 vs 0.681」这种差异可能只是划分不同（val 仅 58 张、标准误 0.06，
    两版差值 z=0.39），完全无法判断模型好坏。固定留出集后，
    所有版本的 Rank-1/3 都算在同一批照片上，指标才可比、门禁才有意义。

    切分依据是 manifest 里的 `eval` 标记（Node 端下载时打的），
    **不靠路径猜**。踩过的坑：Node 端曾把评估照片从清单里整个剔除，
    这里按 fileId 找不到任何一条 → valItems=0、mAP=0，
    而门禁因「口径不可比」被跳过，零验证的模型就这样自动上线了。
    现在若一条都切不出来，直接报错终止，宁可训练失败也不上线哑模型。
    """
    with open(eval_split_path, "r", encoding="utf-8") as f:
        split = json.load(f)

    train_items = [it for it in items if not it.get("eval")]
    eval_items = [it for it in items if it.get("eval")]

    expected = int(split.get("photoCount") or len(split.get("items") or []))
    missing = max(0, expected - len(eval_items))

    if not eval_items:
        raise RuntimeError(
            "固定评估集切分出 0 张 query（manifest 里没有 eval 标记）——"
            "拒绝训练：没有验证集的模型不允许上线。请检查 trainer.prepareDataset 是否下载了评估照片。"
        )
    if missing:
        print(f"[train] WARN 评估集缺 {missing} 张（可能无框/多猫/下载失败），指标覆盖偏小", flush=True)

    return train_items, eval_items, split, missing


def embed_items(model, items, cat2idx, input_size, device, batch_size=16, crop_margin=0.10):
    """批量提特征（eval 模式，已 L2 归一化）"""
    model.eval()
    ds = ManifestDataset(items, cat2idx, input_size, train=False, crop_margin=crop_margin)
    loader = DataLoader(ds, batch_size=batch_size, shuffle=False, num_workers=2)
    feats, labels = [], []
    with torch.no_grad():
        for x, y in loader:
            x = x.to(device)
            f = model(x)
            feats.append(f.cpu().numpy())
            labels.append(y.numpy())
    if not feats:
        return np.zeros((0, 1), dtype=np.float32), np.zeros((0,), dtype=np.int64)
    return np.concatenate(feats, axis=0), np.concatenate(labels, axis=0)


def build_gallery(gf, gl, blend=0.8):
    """把 gallery 向量按 cat 聚合成 {cat: (vecs, centroid)}，与线上 pack 结构一致"""
    cats = np.unique(gl)
    gal = {}
    for c in cats:
        vecs = gf[gl == c]
        centroid = vecs.mean(axis=0)
        nz = np.linalg.norm(centroid)
        if nz > 0:
            centroid = centroid / nz
        gal[int(c)] = (vecs, centroid)
    return gal


def score_matrix(qf, gallery, blend=0.8):
    """
    与生产完全一致的打分：score = blend × max_photo + (1-blend) × centroid

    为什么必须一致：早期这里只取 max_photo（纯余弦），而线上是 blend(0.8) + 质心(0.2)。
    两套公式的 Rank-1 能差 5~8 个百分点，导致「训练时报的指标」和「线上真实表现」对不上，
    门禁的判断也就失去意义。现在训练、评估、线上三处共用同一公式。
    """
    cats = sorted(gallery.keys())
    scores = np.empty((len(qf), len(cats)), dtype=np.float32)
    for j, c in enumerate(cats):
        vecs, centroid = gallery[c]
        maxp = (qf @ vecs.T).max(axis=1)
        cent = qf @ centroid
        scores[:, j] = blend * maxp + (1.0 - blend) * cent
    return scores, cats


def metrics_from_scores(scores, cats, query_cat_ids):
    """给定打分矩阵算 Rank-1 / Rank-3 / mAP（与 eval-offline 同口径）"""
    if scores.size == 0:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0}
    order = np.argsort(-scores, axis=1)
    cat_idx = {int(c): i for i, c in enumerate(cats)}
    rank1 = rank3 = 0
    ap_sum = 0.0
    n = 0
    for i in range(len(query_cat_ids)):
        truth = cat_idx.get(int(query_cat_ids[i]))
        if truth is None:
            continue
        n += 1
        hit = np.where(order[i] == truth)[0]
        if len(hit):
            first = int(hit[0])
            if first < 1:
                rank1 += 1
            if first < 3:
                rank3 += 1
            ap_sum += 1.0 / (first + 1)
    if n == 0:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0}
    return {
        "rank1": round(rank1 / n, 4),
        "rank3": round(rank3 / n, 4),
        "mAP": round(ap_sum / n, 4),
        "count": int(n),
    }


def compute_metrics(model, query_items, gallery_items, cat2idx, input_size, device, blend=0.8, crop_margin=0.10):
    """
    唯一评价标准（训练 / 评估 / 线上三处共用）：

      · query  = 固定评估集照片（从未参与训练）
      · gallery= 训练集照片（= 生产索引去掉评估集）
      · 打分   = blend × max_photo + (1-blend) × centroid（与 pack 检索完全一致）
      · 指标   = Rank-1（Top-1 命中）/ Rank-3（正确猫进前 3，与 UI 一致）/ mAP

    query 与 gallery 无交集，衡量的是「没见过这张照片时能否认出」。
    """
    if not query_items or not gallery_items:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0, "gallery": 0, "galleryCats": 0}
    qf, ql = embed_items(model, query_items, cat2idx, input_size, device, crop_margin=crop_margin)
    gf, gl = embed_items(model, gallery_items, cat2idx, input_size, device, crop_margin=crop_margin)
    if len(qf) == 0 or len(gf) == 0:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0, "gallery": 0, "galleryCats": 0}
    gallery = build_gallery(gf, gl, blend)
    scores, cats = score_matrix(qf, gallery, blend)
    m = metrics_from_scores(scores, cats, ql)
    m["gallery"] = int(len(gl))
    m["galleryCats"] = int(len(cats))
    return m


class OnnxEmbedder:
    """
    用 ONNX 给「当前线上模型」算同一套指标（门禁的比较基准）

    必须用 ONNX 而不是 ckpt：线上跑的就是 onnx，旧版本的 ckpt 也可能已被清理。
    预处理严格复用 preprocess 的 crop_by_box + ImageNet 归一化，与导出 wrapper 一致。
    """

    def __init__(self, onnx_path, input_size=320, crop_margin=0.10):
        import onnxruntime as ort
        so = ort.SessionOptions()
        so.intra_op_num_threads = 2
        so.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(onnx_path, so, providers=["CPUExecutionProvider"])
        self.input_name = self.sess.get_inputs()[0].name
        self.input_size = input_size
        self.crop_margin = crop_margin

    def embed_items(self, items, batch=16):
        from preprocess import crop_by_box, to_nchw
        feats = []
        for i in range(0, len(items), batch):
            chunk = items[i:i + batch]
            arrs = []
            for it in chunk:
                img = Image.open(it["path"]).convert("RGB")
                img = crop_by_box(img, it["box"], margin=self.crop_margin)
                img = img.resize((self.input_size, self.input_size), Image.BILINEAR)
                arrs.append(to_nchw(img))
            x = np.stack(arrs, axis=0).astype(np.float32)
            y = np.asarray(self.sess.run(None, {self.input_name: x})[0], dtype=np.float32)
            nz = np.linalg.norm(y, axis=1, keepdims=True)
            nz[nz == 0] = 1.0
            feats.append(y / nz)
        return np.concatenate(feats, axis=0) if feats else np.zeros((0, 1), dtype=np.float32)


def compute_metrics_onnx(embedder, query_items, gallery_items, query_cat_ids, gallery_cat_ids, blend=0.8):
    """用 ONNX 基准模型算同一套指标（与 compute_metrics 完全同口径）"""
    if not query_items or not gallery_items:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0, "gallery": 0, "galleryCats": 0}

    def enc(ids):
        # 用 sha1 编码成整数，避免依赖训练侧的类索引
        return np.array([int(hashlib.sha1(str(x).encode()).hexdigest()[:8], 16) for x in ids], dtype=np.int64)

    qf = embedder.embed_items(query_items)
    gf = embedder.embed_items(gallery_items)
    if len(qf) == 0 or len(gf) == 0:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0, "gallery": 0, "galleryCats": 0}
    gallery = build_gallery(gf, enc(gallery_cat_ids), blend)
    scores, cats = score_matrix(qf, gallery, blend)
    m = metrics_from_scores(scores, cats, enc(query_cat_ids))
    m["gallery"] = int(len(gf))
    m["galleryCats"] = int(len(cats))
    return m


def export_onnx(model, input_size, out_path):
    # 必须先把模型挪回 CPU：dummy 输入在 CPU，模型若还在 CUDA 会直接报
    # "Input type (torch.FloatTensor) and weight type (torch.cuda.FloatTensor)"
    model = model.cpu()
    model.eval()
    wrapper = InferenceWrapper(model)
    dummy = torch.randn(1, 3, input_size, input_size)
    torch.onnx.export(
        wrapper, dummy, out_path,
        opset_version=17,
        input_names=["input"], output_names=["embedding"],
        dynamic_axes={"input": {0: "batch"}, "embedding": {0: "batch"}},
        do_constant_folding=True,
    )
    return out_path


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--input-size", type=int, default=320)
    ap.add_argument("--device", default="cuda:0")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--backbone", default="mobilenet_v3_small")
    ap.add_argument("--embed-dim", type=int, default=512)
    ap.add_argument("--batch-p", type=int, default=8)
    ap.add_argument("--batch-k", type=int, default=4)
    ap.add_argument("--lr-head", type=float, default=3e-4)
    ap.add_argument("--lr-backbone", type=float, default=3e-5)
    ap.add_argument("--weight-decay", type=float, default=5e-4)
    ap.add_argument("--freeze-epochs", type=int, default=3)
    ap.add_argument("--init-model", default="imagenet", choices=["imagenet", "warm"])
    ap.add_argument("--warm-ckpt", default="")
    ap.add_argument("--eval-split", default="", help="固定评估集 json（不传则回退随机切分）")
    ap.add_argument("--baseline-model", default="",
                    help="当前线上模型的 onnx；给了就在同一批数据上算基准指标，供门禁比较")
    ap.add_argument("--crop-margin", type=float, default=0.10,
                    help="裁框外扩边距，必须与线上 meta.cropMargin 一致")
    ap.add_argument("--blend", type=float, default=0.8, help="打分公式里 max_photo 的权重（与线上 meta.blendMaxCentroid 一致）")
    args = ap.parse_args()

    set_seed(args.seed)
    os.makedirs(args.out, exist_ok=True)
    device = torch.device(args.device if torch.cuda.is_available() else "cpu")

    with open(args.manifest, "r", encoding="utf-8") as f:
        manifest = json.load(f)
    items = manifest["items"]
    cats = sorted({it["catId"] for it in items})
    cat2idx = {c: i for i, c in enumerate(cats)}
    num_classes = len(cats)

    # 清理掉读不到的图（Worker 下载可能部分失败）
    items = [it for it in items if os.path.exists(it["path"])]
    if len(items) < 8 or num_classes < 2:
        raise SystemExit(f"数据不足：items={len(items)} classes={num_classes}")

    eval_meta = {"mode": "random", "fingerprint": "", "missing": 0}
    if args.eval_split and os.path.exists(args.eval_split):
        train_items, val_items, split_doc, missing = split_by_eval_set(items, args.eval_split)
        eval_meta = {
            "mode": "fixed",
            "fingerprint": split_doc.get("fingerprint", ""),
            "missing": missing,
            "splitCats": split_doc.get("cats", 0),
            "splitPhotos": split_doc.get("photoCount", 0),
        }
        print(f"[train] 使用固定评估集: {len(val_items)} 张 query（缺失 {missing} 张）", flush=True)
        if missing:
            print(f"[train] WARN 有 {missing} 张评估照片不在当前数据里（可能被删除/重检失败），指标覆盖会偏小", flush=True)
    else:
        train_items, val_items = split_items(items, seed=args.seed)
        print("[train] WARN 未提供固定评估集，回退到随机切分 —— 本版指标与历史版本不可横向比较", flush=True)
    print(f"[train] items={len(items)} classes={num_classes} train={len(train_items)} val={len(val_items)}", flush=True)

    model = ReIDNet(
        backbone=args.backbone,
        embed_dim=args.embed_dim,
        num_classes=num_classes,
    ).to(device)

    if args.init_model == "warm" and args.warm_ckpt and os.path.exists(args.warm_ckpt):
        state = torch.load(args.warm_ckpt, map_location="cpu")
        missing, unexpected = model.load_state_dict(state, strict=False)
        print(f"[train] warm start: missing={len(missing)} unexpected={len(unexpected)}", flush=True)

    head_params = [p for n, p in model.named_parameters() if n.startswith(("fc", "bn", "classifier", "neck", "pool"))]
    bb_params = [p for n, p in model.named_parameters() if not n.startswith(("fc", "bn", "classifier", "neck", "pool"))]

    optimizer = torch.optim.AdamW(
        [{"params": bb_params, "lr": args.lr_backbone}, {"params": head_params, "lr": args.lr_head}],
        weight_decay=args.weight_decay,
    )
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=max(1, args.epochs))
    criterion = nn.CrossEntropyLoss(label_smoothing=0.1)

    ds = ManifestDataset(train_items, cat2idx, args.input_size, train=True)
    sampler = PKSampler([cat2idx[it["catId"]] for it in train_items], p=args.batch_p, k=args.batch_k)
    loader = DataLoader(ds, batch_sampler=sampler, num_workers=4, pin_memory=True)

    best_map = -1.0
    best_state = None
    t0 = time.time()

    for epoch in range(args.epochs):
        # 前 N 轮冻结 backbone，先把新初始化的头训稳
        frozen = epoch < args.freeze_epochs
        for p in bb_params:
            p.requires_grad = not frozen

        model.train()
        total_loss = 0.0
        total_n = 0
        for x, y in loader:
            x, y = x.to(device, non_blocking=True), y.to(device, non_blocking=True)
            logits = model(x, y)
            loss = criterion(logits, y)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0)
            optimizer.step()
            total_loss += float(loss.item()) * y.size(0)
            total_n += y.size(0)

        scheduler.step()
        avg_loss = total_loss / max(1, total_n)
        metrics = compute_metrics(model, val_items, train_items, cat2idx, args.input_size, device,
                                  args.blend, args.crop_margin)
        print(f"[train] epoch {epoch + 1}/{args.epochs} loss={avg_loss:.4f} rank1={metrics['rank1']} mAP={metrics['mAP']} frozen={frozen}", flush=True)

        if metrics["mAP"] >= best_map:
            best_map = metrics["mAP"]
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    if best_state is not None:
        model.load_state_dict(best_state)

    final_metrics = compute_metrics(model, val_items, train_items, cat2idx, args.input_size, device,
                                    args.blend, args.crop_margin)

    ckpt_path = os.path.join(args.out, "ckpt.pth")
    torch.save(model.state_dict(), ckpt_path)

    onnx_path = os.path.join(args.out, "model.onnx")
    export_onnx(model, args.input_size, onnx_path)

    import onnx
    onnx.checker.check_model(onnx.load(onnx_path))
    onnx_size = os.path.getsize(onnx_path)

    # ===== 基准指标：当前线上模型在同一批 query / gallery 上的表现 =====
    baseline_metrics = None
    if args.baseline_model and os.path.exists(args.baseline_model):
        try:
            emb = OnnxEmbedder(args.baseline_model, args.input_size, args.crop_margin)
            baseline_metrics = compute_metrics_onnx(
                emb, val_items, train_items,
                [it["catId"] for it in val_items],
                [it["catId"] for it in train_items],
                args.blend,
            )
            print(f"[train] 基准模型(线上)指标: rank1={baseline_metrics['rank1']} "
                  f"rank3={baseline_metrics['rank3']} mAP={baseline_metrics['mAP']} "
                  f"n={baseline_metrics['count']}", flush=True)
        except Exception as e:  # 基准算不出来不能挡住训练，但要明确记录
            print(f"[train] WARN 基准模型评估失败（本次不做新旧对比）: {e}", flush=True)
            baseline_metrics = {"error": str(e)[:300]}
    elif args.baseline_model:
        print(f"[train] WARN 找不到基准模型文件 {args.baseline_model}，本次不做新旧对比", flush=True)

    result = {
        "rank1": final_metrics["rank1"],
        "rank3": final_metrics["rank3"],
        "mAP": final_metrics["mAP"],
        "evalCount": final_metrics["count"],
        "items": len(items),
        "classes": num_classes,
        "trainItems": len(train_items),
        "valItems": len(val_items),
        "epochs": args.epochs,
        "inputSize": args.input_size,
        "backbone": args.backbone,
        "embedDim": args.embed_dim,
        "onnxBytes": onnx_size,
        "datasetHash": manifest.get("datasetHash", ""),
        "evalMode": eval_meta["mode"],
        "evalSplitFingerprint": eval_meta["fingerprint"],
        "evalSplitMissing": eval_meta["missing"],
        "blend": args.blend,
        "cropMargin": args.crop_margin,
        "baseline": baseline_metrics,
        "durationSec": round(time.time() - t0, 1),
        "device": str(device),
    }
    with open(os.path.join(args.out, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print("[train] DONE " + json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
