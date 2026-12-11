# 拍照识猫 · 统一评价标准与质量门禁

> 本文件是「识猫效果好不好」的**唯一判定标准**。训练评估、离线评估、自动启用门禁
> 三处必须完全一致；改动任何一项都要同时改三处，并在 README 记录。

## 一、唯一评价标准

| 项 | 定义 |
|---|---|
| **query（考卷）** | 固定评估集 `reid_eval_split/active` 里的照片，**从未参与训练** |
| **gallery（参考库）** | 训练集照片 = 生产索引 − 固定评估集（保证「模型没见过 query，但 library 里有同猫的其他照片」） |
| **打分公式** | `score = blend × max_photo + (1 − blend) × centroid`，`blend = meta.blendMaxCentroid`（默认 0.8） |
| **向量归一化** | 全部 L2 归一化，余弦相似度 = 点积 |
| **裁剪规则** | `cropRect(box, margin = meta.cropMargin=0.10)`，与线上 `image.js` / Python `preprocess.py` 逐像素一致 |
| **Rank-1** | Top-1 就是正确猫的 query 占比 |
| **Rank-3** | 正确猫出现在前 3 的占比（与小程序 UI 展示 Top-3 一致） |
| **mAP** | `mean(1 / (rank_of_correct + 1))`，即 MRR（每个 query 只有一个正确类） |

### 为什么必须固定评估集

早期每个版本训练时**重新随机切 20% 做验证**，于是两个版本的「val mAP」根本不在同一批照片上。
实测出现过 0.7141 vs 0.681 的「退步」，而两版 val 都只有 58 张、标准误约 0.06，
差值 z=0.39 —— **统计上完全无法区分**。用这种指标做门禁，等于让随机数决定哪个模型上线。

固定评估集规则：
- 每只猫按 `sha1(catId|fileId)` 排序取前 1–2 张（随机但确定，具代表性）
- 生成后**永不改变**（只在新猫出现时追加），保证跨版本可比
- 这些照片**不进训练集**，但**必须在检索库里**（否则算不出 query 向量）

### 为什么用哈希排序而不是「取最早 N 张」

早期按拍摄时间取最早的 1–2 张，实测这批图系统性偏难：中位拍摄日期比训练集早 3 周、
框面积中位数更小（猫更远）。用它算出的 Rank-1 只有 21%，会**低估**线上真实表现。
改用 sha1 排序后，同一模型同一数据 Rank-1 从 21.2% → 50.0%。

---

## 二、质量门禁（自动启用规则）

```
训练结束
  ├─ 上传 model.onnx 到云存储（无论好坏都上传，保留可回滚）
  ├─ 用「当前线上模型的 onnx」在同一批 query/gallery 上算 baseline 指标
  └─ 比较 mAP
       ├─ 新 > 基线 + REID_TRAIN_MIN_MAP_DELTA（默认 0）
       │     → 登记 pending（蓝绿），等新索引就绪后原子切换上线
       └─ 否则
             → 仅上传，标记 candidate，线上继续用旧版本
```

关键点：

1. **同口径比较**：baseline 不是读历史记录里的数字，而是**当场用线上 onnx 重算**。
   这样无论历史记录怎么写、用什么切分，比较永远公平。
2. **先上传后判定**：即使不启用，模型也已上传，后台可随时手动「切换为当前」。
3. **蓝绿切换**：门禁通过后**不立刻改 meta**，线上继续服务旧模型 + 旧 pack。
   等新版本向量齐、新 pack 建好，再一次 update 同时切 `modelVersion + packFileId`。
   这样「每晚自动训练」不会造成任何不可用窗口（早期做法会清空 packFileId，
   导致 10 分钟 NOT_READY）。
4. **硬性前置**：验证集 < 10 张、或拿不到 baseline 指标，一律**不启用**
   （宁可只上传，也不上线一个没被验证过的模型）。
5. **发布闸**：索引覆盖率 < 90%（`REID_INDEX_MIN_COVERAGE`）时拒绝发布，
   防止把只包含少量图的残缺 pack 发上线。

---

## 三、三处实现必须一致

| 位置 | 作用 | 关键文件 |
|---|---|---|
| 训练评估 | 每轮算 val 指标 + 最终指标 + baseline 指标 | `deploy/reid-worker/python/train.py` |
| 离线评估 | 运维手动跑，验证线上效果 | `deploy/reid/scripts/eval-offline.js` |
| 线上检索 | 真实打分 | `cloudfunctions/common/reid/score.js` |

三者共用同一公式（`build_gallery` / `score_matrix` 与 `score.js::search` 对应）、
同一裁剪边距（`meta.cropMargin`）、同一归一化（ImageNet mean/std）。

**历史教训**：训练侧曾只取 `max_photo` 纯余弦，线上是 blend + 质心，
两者 Rank-1 能差 5~8 个百分点 → 「训练说变好了、线上却没变好」。

---

## 四、当前实测（固定评估集 52 张 query / 41 只猫）

| 版本 | 训练图 | Rank-1 | Rank-3 | mAP |
|---|---|---|---|---|
| v20261212-40b94f4（线上） | 303 | 57.7% | 69.2% | 67.3% |

> 门槛说明：55 只猫 / 339 张可用图 / 每猫中位数 3 张，其中 14 只猫只有 1 张照片。
> Re-ID 通常需要每猫 10 张以上才能稳定，所以当前 50~60% Rank-1 属于数据量决定的合理水平，
> 靠调参提升空间有限，**补数据**是最有效的做法。

---

## 五、常用命令

```bash
cd deploy/reid-worker

# 统一口径评估（fixed，跨版本可比）
node ../reid/scripts/eval-offline.js

# 留一口径（query 也在库里，偏乐观，仅看趋势）
node ../reid/scripts/eval-offline.js --mode=loo

# 评估并校准阈值写回 meta
node ../reid/scripts/eval-offline.js --apply-thresholds

# 完整流水线：拉数据 → 训练 → 门禁 → （通过则）建索引并蓝绿切换
node bin/retrain-and-sync.js

# 强制重训（忽略「同一份数据已训过」）
node bin/retrain-and-sync.js --force

# 看门禁判定依据
node bin/check-train-schedule.js --dry-run
```
