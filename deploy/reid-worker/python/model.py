"""
Re-ID 模型：backbone + GeM + BNNeck + (可选投影) + (可选 ArcFace)

两种导出形态：
- zero-shot（bootstrap）：不带投影，输出 backbone 特征维度（如 576），仅 L2 归一化。
  用于第一天就把工程链路跑通（效果一般，但能验证检测→裁剪→检索全链路）。
- 训练后：带 Linear(feat→embed_dim=512) + BNNeck，ArcFace 只在训练时用。

输出约定：模型 forward 返回**已 L2 归一化**的向量，云端/Worker 直接点积即可。
"""

import torch
import torch.nn as nn
import torch.nn.functional as F


class GeM(nn.Module):
    """Generalized Mean Pooling：比 GAP 更聚焦纹理/花斑，适合区分同毛色的猫"""

    def __init__(self, p=3.0, eps=1e-6):
        super().__init__()
        self.p = nn.Parameter(torch.ones(1) * p)
        self.eps = eps

    def forward(self, x):
        # x: [B, C, H, W]
        # 用 adaptive_avg_pool2d 而不是 avg_pool2d(x.size())：
        # 后者在动态 batch/尺寸导出 ONNX 时会把 size 变成符号值，torch.jit 追踪直接报错
        x = x.clamp(min=self.eps).pow(self.p)
        x = F.adaptive_avg_pool2d(x, 1)
        return x.pow(1.0 / self.p).flatten(1)


class ArcFace(nn.Module):
    """加角度间隔的分类头（只在训练时使用）"""

    def __init__(self, in_features, num_classes, s=30.0, m=0.30):
        super().__init__()
        self.s = s
        self.m = m
        self.weight = nn.Parameter(torch.randn(num_classes, in_features))
        nn.init.xavier_uniform_(self.weight)

    def forward(self, embeddings, labels):
        # embeddings 未归一化
        cosine = F.linear(F.normalize(embeddings), F.normalize(self.weight))
        theta = torch.acos(cosine.clamp(-1.0 + 1e-7, 1.0 - 1e-7))
        target = torch.cos(theta + self.m)
        onehot = F.one_hot(labels, num_classes=self.weight.size(0)).bool()
        logits = torch.where(onehot, target, cosine)
        return logits * self.s


def build_backbone(name):
    """
    用 torchvision 的 ImageNet 预训练骨干（权重从 download.pytorch.org 拉，已验证可达）
    返回 (features_module, feat_dim)
    """
    import torchvision
    from torchvision import models as tvm

    key = (name or "mobilenet_v3_small").lower()
    if key == "mobilenet_v3_small":
        m = tvm.mobilenet_v3_small(weights=tvm.MobileNet_V3_Small_Weights.IMAGENET1K_V1)
        return m.features, 576
    if key == "mobilenet_v3_large":
        m = tvm.mobilenet_v3_large(weights=tvm.MobileNet_V3_Large_Weights.IMAGENET1K_V1)
        return m.features, 960
    if key == "resnet18":
        m = tvm.resnet18(weights=tvm.ResNet18_Weights.IMAGENET1K_V1)
        # 去掉最后的 avgpool/fc，保留卷积特征
        return nn.Sequential(*(list(m.children())[:-2])), 512
    raise ValueError(f"不支持的 backbone: {name}")


class ReIDNet(nn.Module):
    """
    @param backbone    torchvision 骨干名
    @param embed_dim   投影维度；None 表示 zero-shot 模式（不投影）
    @param num_classes 训练时的类别数；None 表示推理模型
    """

    def __init__(self, backbone="mobilenet_v3_small", embed_dim=None, num_classes=None, arc_margin=0.30, arc_scale=30.0):
        super().__init__()
        self.features, feat_dim = build_backbone(backbone)
        self.feat_dim = feat_dim
        self.pool = GeM()
        self.neck = nn.BatchNorm1d(feat_dim)
        self.embed_dim = embed_dim

        if embed_dim:
            self.fc = nn.Linear(feat_dim, embed_dim, bias=False)
            self.bn = nn.BatchNorm1d(embed_dim)
        else:
            self.fc = None
            self.bn = None

        self.classifier = ArcFace(embed_dim, num_classes, arc_scale, arc_margin) if (num_classes and embed_dim) else None

    def forward(self, x, labels=None):
        f = self.features(x)
        f = self.pool(f)
        f = self.neck(f)
        if self.fc is not None:
            f = self.fc(f)
            f = self.bn(f)
        if self.training and labels is not None and self.classifier is not None:
            return self.classifier(f, labels)
        return F.normalize(f, dim=1)


class InferenceWrapper(nn.Module):
    """导出 ONNX 用：永远只返回归一化向量"""

    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, x):
        return self.net(x, None)
