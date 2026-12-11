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
from preprocess import crop_by_box, IMAGENET_MEAN, IMAGENET_STD


def set_seed(seed):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)


class ManifestDataset(Dataset):
    def __init__(self, items, cat2idx, input_size, train=True):
        self.items = items
        self.cat2idx = cat2idx
        self.input_size = input_size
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
            self.tf = transforms.Compose([
                transforms.Resize((input_size, input_size)),
                transforms.ToTensor(),
                transforms.Normalize(IMAGENET_MEAN.tolist(), IMAGENET_STD.tolist()),
            ])

    def __len__(self):
        return len(self.items)

    def __getitem__(self, idx):
        it = self.items[idx]
        img = Image.open(it["path"]).convert("RGB")
        img = crop_by_box(img, it["box"], margin=0.10)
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

    评估集里的照片由 Node 端保证「不在训练清单里」；
    这里再兜一层：清单里没出现的评估照片（数据变了/被删）直接跳过并告警。
    """
    with open(eval_split_path, "r", encoding="utf-8") as f:
        split = json.load(f)

    by_cat = {}
    for it in items:
        by_cat.setdefault(it["catId"], []).append(it)

    # 评估照片 -> 该猫在 items 里的样本（按 fileId 末段匹配 path）
    def path_has(path, file_id):
        tail = file_id.rsplit("/", 1)[-1]
        return tail in path

    eval_items, used_ids = [], set()
    missing = 0
    for row in split.get("items", []):
        cat_id, file_id = row.get("catId"), row.get("fileId")
        lst = by_cat.get(cat_id) or []
        hit = next((it for it in lst if path_has(it["path"], file_id)), None)
        if hit is None:
            missing += 1
            continue
        eval_items.append(hit)
        used_ids.add(id(hit))

    train_items = [it for it in items if id(it) not in used_ids]
    return train_items, eval_items, split, missing


def embed_items(model, items, cat2idx, input_size, device, batch_size=16):
    """批量提特征（eval 模式，已 L2 归一化）"""
    model.eval()
    ds = ManifestDataset(items, cat2idx, input_size, train=False)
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


def compute_metrics(model, query_items, gallery_items, cat2idx, input_size, device):
    """
    query 只和 gallery 比，**同一张图不会出现在两边**，这是唯一有意义的验证口径。

    早期版本让 val 自己当 gallery，但每只猫只留 1 张验证图时，
    gallery 里根本没有同类的第二张，Rank-1 恒为 0，指标完全失真。
    """
    if not query_items or not gallery_items:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0}
    qf, ql = embed_items(model, query_items, cat2idx, input_size, device)
    gf, gl = embed_items(model, gallery_items, cat2idx, input_size, device)
    if len(qf) == 0 or len(gf) == 0:
        return {"rank1": 0.0, "rank3": 0.0, "mAP": 0.0, "count": 0}

    sim = qf @ gf.T
    order = np.argsort(-sim, axis=1)

    rank1 = rank3 = 0
    ap_sum = 0.0
    for i in range(len(ql)):
        ranked = gl[order[i]]
        hit = np.where(ranked == ql[i])[0]
        if len(hit):
            first = int(hit[0])
            if first < 1:
                rank1 += 1
            # UI 只展示 Top-3，统计口径与产品一致
            if first < 3:
                rank3 += 1
            ap_sum += 1.0 / (first + 1)
    n = len(ql)
    return {
        "rank1": round(rank1 / n, 4),
        "rank3": round(rank3 / n, 4),
        "mAP": round(ap_sum / n, 4),
        "count": int(n),
        "gallery": int(len(gl)),
    }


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
        metrics = compute_metrics(model, val_items, train_items, cat2idx, args.input_size, device)
        print(f"[train] epoch {epoch + 1}/{args.epochs} loss={avg_loss:.4f} rank1={metrics['rank1']} mAP={metrics['mAP']} frozen={frozen}", flush=True)

        if metrics["mAP"] >= best_map:
            best_map = metrics["mAP"]
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    if best_state is not None:
        model.load_state_dict(best_state)

    final_metrics = compute_metrics(model, val_items, train_items, cat2idx, args.input_size, device)

    ckpt_path = os.path.join(args.out, "ckpt.pth")
    torch.save(model.state_dict(), ckpt_path)

    onnx_path = os.path.join(args.out, "model.onnx")
    export_onnx(model, args.input_size, onnx_path)

    import onnx
    onnx.checker.check_model(onnx.load(onnx_path))
    onnx_size = os.path.getsize(onnx_path)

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
        "durationSec": round(time.time() - t0, 1),
        "device": str(device),
    }
    with open(os.path.join(args.out, "metrics.json"), "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print("[train] DONE " + json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
