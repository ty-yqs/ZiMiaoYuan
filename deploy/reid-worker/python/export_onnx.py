"""
导出 ONNX（两条路径）

1) zero-shot bootstrap（不训练，ImageNet 特征）：
     python export_onnx.py --out /path/model.onnx --backbone mobilenet_v3_small --input-size 320
   输出维度 = backbone 特征维度（如 576）。用于第一天把工程链路跑通，
   效果一般但可验证「检测→裁剪→检索」全链路；之后用 train.py 换成微调模型。

2) 从训练 checkpoint 导出：
     python export_onnx.py --out /path/model.onnx --ckpt /path/ckpt.pth \
        --backbone mobilenet_v3_small --embed-dim 512 --input-size 320

产出的 onnx 会打印 output dim，调用方据此写 reid_index_meta.dim。
"""

import argparse
import json
import os

import numpy as np
import onnx
import torch

from model import ReIDNet
from preprocess import IMAGENET_MEAN, IMAGENET_STD


def verify_parity(model, onnx_path, input_size, device):
    """PyTorch 与 ONNX 输出一致性校验（余弦应 > 0.9999）"""
    try:
        import onnxruntime as ort
    except ImportError:
        return {"checked": False, "reason": "onnxruntime not installed"}

    model.eval()
    x = torch.randn(2, 3, input_size, input_size)
    with torch.no_grad():
        torch_out = model(x).cpu().numpy()

    sess = ort.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])
    ort_out = sess.run(None, {sess.get_inputs()[0].name: x.numpy()})[0]

    cos = (torch_out * ort_out).sum(axis=1) / (
        np.linalg.norm(torch_out, axis=1) * np.linalg.norm(ort_out, axis=1) + 1e-12
    )
    return {"checked": True, "minCosine": float(np.min(cos)), "dim": int(ort_out.shape[1])}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--backbone", default="mobilenet_v3_small")
    ap.add_argument("--input-size", type=int, default=320)
    ap.add_argument("--embed-dim", type=int, default=0, help="0 = zero-shot（不投影）")
    ap.add_argument("--ckpt", default="")
    ap.add_argument("--device", default="cpu")
    args = ap.parse_args()

    os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
    device = torch.device(args.device)

    embed_dim = args.embed_dim if args.embed_dim > 0 else None
    model = ReIDNet(backbone=args.backbone, embed_dim=embed_dim, num_classes=None)

    if args.ckpt:
        if not os.path.exists(args.ckpt):
            raise SystemExit(f"checkpoint 不存在: {args.ckpt}")
        state = torch.load(args.ckpt, map_location="cpu")
        missing, unexpected = model.load_state_dict(state, strict=False)
        print(f"[export] loaded ckpt, missing={len(missing)} unexpected={len(unexpected)}", flush=True)

    model = model.to(device).eval()

    # 用包装器确保导出图为「只输出归一化向量」
    class Wrapper(torch.nn.Module):
        def __init__(self, net):
            super().__init__()
            self.net = net

        def forward(self, x):
            return self.net(x, None)

    wrapper = Wrapper(model)
    # 与 train.py 一致：导出前确保模型与 dummy 同设备（CPU），避免 CUDA/CPU 混用报错
    wrapper = wrapper.cpu()
    model = model.cpu()
    dummy = torch.randn(1, 3, args.input_size, args.input_size)

    with torch.no_grad():
        out = wrapper(dummy)
    dim = int(out.shape[1])

    torch.onnx.export(
        wrapper, dummy, args.out,
        opset_version=17,
        input_names=["input"], output_names=["embedding"],
        dynamic_axes={"input": {0: "batch"}, "embedding": {0: "batch"}},
        do_constant_folding=True,
    )

    onnx.checker.check_model(onnx.load(args.out))
    size = os.path.getsize(args.out)
    parity = verify_parity(model, args.out, args.input_size, device)

    info = {
        "out": args.out,
        "dim": dim,
        "inputSize": args.input_size,
        "backbone": args.backbone,
        "embedDim": embed_dim,
        "onnxBytes": size,
        "mean": IMAGENET_MEAN.tolist(),
        "std": IMAGENET_STD.tolist(),
        "parity": parity,
    }
    print("[export] " + json.dumps(info, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
