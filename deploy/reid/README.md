# 拍照识猫（Cat Re-ID）· 部署与运维手册

> 目标：小程序拍一张照 → 云端 1–2 秒内返回「最像的 3 只猫」→ 用户确认/纠错/去建档。
> 设计文档见 `docs/proposal-拍照识猫.md`（不在仓库内）；本文件是**落地版**，记录实际实现与踩过的坑。
>
> **效果好不好、新模型该不该上线 → 见 [`EVALUATION.md`](./EVALUATION.md)（唯一评价标准）**。

---

## 1. 它是怎么跑起来的

```
小程序拍照
  → 压到 720px 上传到云存储 reid/queries/
  → 调用云函数 reidIdentify（Node20 + ONNX Runtime CPU）
       读 reid_index_meta/active（模型/检测器/索引/阈值，30s 缓存）
       下载 detector.onnx + model.onnx + pack.json.gz（按 sha256 缓存到 /tmp）
       解码 → YOLOX 检测猫 → 方形裁剪（外扩 10%）→ MobileNetV3 提特征
       → 与 pack 里的向量做余弦 → 每猫 max + 质心混合 → 阈值/拒识 → Top-K
  → 返回 Top-K（或多猫候选框，让用户点一只）

校内 GPU 机器（Worker，出站轮询，无公网入口）
  每 30s 拉 reid_tasks → 原子认领
    detect_photos : 下载图 → 检测 → 写 reid_photos（ok / multi_cat / no_cat / ...）
    embed_photos  : 按确认的框裁剪 → ONNX CPU 提特征 → 写 reid_embeddings
    build_index   : 汇总向量 → pack.json.gz → 上传 → 更新 reid_index_meta/active
    train         : 自动挑最空闲 GPU → 训练 → 导出 onnx → 切 meta（pack 置空等待重建）
    cleanup       : 清过期查询日志
```

**三条纪律**

1. **查询不等 GPU**：GPU 只训练；建库提特征与线上查询都用同一份 ONNX（CPU），保证特征同源。
2. **版本契约只有一个文档**：模型/检测器/预处理参数/阈值全在 `reid_index_meta/active`，换版本一次原子切换，30 秒内全量生效，可一键回滚。
3. **多猫不猜**：一张图 ≥2 只猫时返回候选框让用户点选；多猫图默认不进训练、不进索引。

---

## 2. 目录

| 路径 | 作用 |
|---|---|
| `cloudfunctions/common/reid/` | **唯一真源**：预处理、检测后处理、打分、引擎、DB/鉴权 |
| `cloudfunctions/reidIdentify/` | 查询云函数（`lib/` 是同步生成的副本） |
| `cloudfunctions/reidAdmin/` | 后台运维云函数（不加载 ONNX） |
| `deploy/reid-worker/` | 校内 Worker（Node）+ Dockerfile/compose（备用路径） |
| `deploy/reid-worker/python/` | 训练 / 导出 / 预处理（PyTorch） |
| `deploy/reid/scripts/` | 同步、打包、bootstrap、评估、冒烟测试 |
| `deploy/reid-worker/bin/` | 运维命令（status / run-one / repair-meta / debug-detect …） |
| `reid-data/` | 训练与推理产物（**已 gitignore**，默认在项目根下） |
| `miniprogram/pages/ai/identify/` | 小程序识猫页 |
| `web-admin/src/views/Reid.vue` | 网页后台「拍照识猫」面板 |

---

## 3. 一次性部署

### 3.1 环境与「为什么当前不是 Docker」

**设计上 Docker 优先**（`deploy/reid-worker/Dockerfile` + `docker-compose.yml` 都已备好），
但**当前这台机器实际跑的是用户态直跑**，原因只有两个，都是环境限制：

1. **Docker Hub 不可达**：`registry-1.docker.io` 连接超时（只有 daocloud 镜像源，且认证失败），
   拉不到 `nvidia/cuda` 基础镜像；
2. **没装 NVIDIA Container Toolkit**：`docker run --gpus all ... nvidia-smi` 会报
   `could not select device driver`，而安装它需要 sudo（本机没有）。

所以改成用户态：Node 直接用系统的 v24，Python 用 conda 环境 `reid`，
PyTorch 的 CUDA wheel 自带 CUDA/cuDNN，只依赖宿主驱动——**同一份代码、同一套依赖，不需要 root**。
等哪天 Docker Hub 可达 / 管理员装好 nvidia-container-toolkit，用 `docker compose up -d` 即可平滑迁过去，
`run.sh` 与容器内的启动命令完全等价。

- 服务器：Ubuntu 24.04，**无 sudo**，能出站访问腾讯云 / PyPI / PyTorch 源；Docker Hub 不可达。
- Node ≥ 18（实测 v24.22.2）；Python 3.10（conda 环境 `reid`）。
- 4×4090，训练时**自动挑最空闲的一张**，没有足够显存就回队轮巡。

```bash
# Python 环境（conda，默认路径）
conda create -y -n reid python=3.10
conda activate reid
pip install torch==2.4.1 torchvision==0.19.1 --index-url https://download.pytorch.org/whl/cu121
pip install -r deploy/reid-worker/python/requirements.txt
# huggingface_hub 仅在用 timm 权重时需要；本项目用 torchvision 预训练，可不装
```

> 预训练权重的坑：`download.pytorch.org` 的模型文件用 Python urllib 可能 SSL 失败，
> 但 `curl -L` 可以。先手动下到 `~/.cache/torch/hub/checkpoints/`：
> `mobilenet_v3_small-047dcff4.pth`

### 3.2 凭证

```bash
mkdir -p ~/.config/reid-worker
cat > ~/.config/reid-worker/env <<'EOF'
TCB_ENV=cloud2-d1gbjipxm9c21dd8d
SecretId=你的子用户 SecretId
SecretKey=你的子用户 SecretKey
REID_WORKER_ID=reid-gpu-01
REID_GPU_ID=auto
REID_GPU_MIN_FREE_MB=8000
REID_PYTHON=/path/to/miniconda3/envs/reid/bin/python
EOF
chmod 600 ~/.config/reid-worker/env
```

支持 `KEY=value` 与 TCB CLI 的 `KEY = value` 两种写法。

### 3.3 初始化 CloudBase

```bash
cd <repo>
node deploy/reid/scripts/sync-reid-common.js          # 生成各函数 lib/
cd deploy/reid-worker && npm ci --omit=dev
# 只保留 CPU 版 ORT（省 ~663MB CUDA provider）
rm -f node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_{cuda,tensorrt}.so
rm -rf node_modules/onnxruntime-node/bin/napi-v3/{darwin,win32} node_modules/onnxruntime-node/bin/napi-v3/linux/arm64

# 上传检测器 + Re-ID 模型，建集合并初始化 meta（重复执行幂等）
node bin/run-one.js --status >/dev/null 2>&1 || true
node bin/bootstrap.js \
  --detector ~/artifacts/detector/yolox_nano.onnx --detector-version d-yoloxnano-v1 \
  --detector-format yolox --detector-size 416 \
  --model ~/artifacts/v0/model.onnx --model-version v0-imagenet \
  --dim 576 --input-size 320
```

> 检测器：YOLOX-Nano 官方 ONNX（Apache-2.0，3.5MB）
> `https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_nano.onnx`
> v0 模型可用 `python export_onnx.py --out model.onnx` 从 ImageNet 权重零样本导出（dim=576）。

### 3.4 部署云函数

> ⚠️ **部署 AI 函数（aiVision 等）前必须先同步它的 `lib/`**
> `cloudfunctions/*/lib/` 是 `scripts/sync-ai-common.js` 生成的副本、已被 gitignore，
> 而 `scripts/` 本身也不进仓库（里面混有本地评估产物）。
> 所以**在服务器上直接 `tcb fn deploy aiVision` 会把函数打成缺依赖的坏包**
> （报 `Cannot find module './lib/config'`）。正确做法二选一：
>
> ```bash
> # 本机生成，再同步到服务器
> node scripts/sync-ai-common.js
> rsync -az cloudfunctions/aiVision/lib/ <server>:<repo>/cloudfunctions/aiVision/lib/
> # 然后才能在服务器上 deploy（或直接从本机 deploy）
> ```
>
> 识猫的两个函数（`reidIdentify`/`reidAdmin`）不受影响：它们的 `lib/` 由
> `deploy/reid/scripts/sync-reid-common.js` 生成，这个脚本在仓库里。


```bash
node deploy/reid/scripts/build-function.js     # 打包（复用已裁剪 ORT，约 16s）
# 依赖已打进包 → installDependency 必须 false
tcb fn deploy reidIdentify --force --install-dependency false -e <envId>
tcb fn deploy reidAdmin    --force --install-dependency false -e <envId>
# 开关字段需要这两个函数（平台自动装依赖即可）
tcb fn deploy getSettings    --force --install-dependency true  -e <envId>
tcb fn deploy manageSettings --force --install-dependency true  -e <envId>
```

**为什么自己打包**：`onnxruntime-node` 默认带 CUDA provider（解压 844MB）。裁掉后函数包约 **40MB**，
实测 CloudBase Nodejs20.19 冷启动 33ms、内存 12MB、YOLOX 前向 133–267ms。

### 3.5 构建索引并开门

```bash
cd deploy/reid-worker
./run.sh start                 # 后台常驻
./run.sh logs                  # 看进度

node bin/status.js             # 观察 清洗/向量/索引
node ../reid/scripts/eval-offline.js    # 留一交叉验证（Rank-1/Rank-3、阈值建议）
```

当 `reid_index_meta/active.packFileId` 非空（`bin/status.js` 显示「索引已发布」）后，
在网页后台「功能设置」打开 **识猫开关（reidOpen）**，小程序首页就会出现「拍照识猫」入口。

---

## 4. 日常运维

### 4.1 Worker

```bash
./run.sh start|stop|restart|status|logs|foreground
node bin/status.js                    # 模型/索引/清洗/向量/队列/Worker 心跳
node bin/run-one.js --drain           # 手动把队列跑空（调试用）
node bin/run-one.js --reset           # 把卡在 running 的任务强制回 pending
node bin/repair-meta.js [--fix]       # 校验 meta 与实际 onnx 是否一致（维度/输入尺寸）
node bin/debug-detect.js --limit 12   # 生成检测结果拼图，肉眼验证框准不准
```

### 4.2 训练

#### 每天 00:30 自动检查（默认开启）

Worker 常驻进程里内置了日程，**每天 00:30（服务器本地时间）自动检查一次数据有没有变化，
有变化就训练出一个新模型版本并自动重建索引**。不需要系统 cron、不需要 sudo。

判定逻辑（见 `lib/schedule.js`）：

| 步骤 | 行为 |
|---|---|
| 时间 | 未到 00:30 直接返回，零 DB 操作 |
| 每天一次 | 用 `reid_sync_state.trainCheckDay` 原子占位；多 Worker 或频繁重启也只跑一次 |
| 要不要训练？ | **双判据**，任一变化就训练：① 数据指纹 `sha1(catId + sha1(fileId) + box)` vs 上次 `dataSignature`；② 超参指纹 `backbone\|embedDim\|inputSize\|epochs\|noMultiCat` vs 上次 `configKey` |
| **选哪些照片** | 按猫封顶时**优先取最新**的照片（avatar 始终保留）。早期实现取最旧的 N 张，导致「照片多的猫，用户新传的图永远用不上」——实测袁小牛 37 张只用前 12 张，且全是最旧的 |
| 去重 | 已有排队/执行中的 `train` 任务就不再入队 |
| 训练 | 自动挑最空闲 GPU；显存不够则任务回队轮巡 |
| 质量门禁 | **先上传**模型，再用「当前线上模型的 onnx」在同一批 query/gallery 上重算 baseline，新模型 mAP **严格更高**（`REID_TRAIN_MIN_MAP_DELTA`，默认 0）才启用；更差则只留 candidate |
| 通过后（蓝绿） | 登记 `pendingModel`，**线上继续服务旧模型+旧索引**；Worker 按新版本提特征、建 pack，覆盖率达标后一次 update 同时切 `modelVersion + packFileId`，全程无不可用窗口 |
| 硬性前置 | 验证集 < 10 张、或拿不到 baseline 指标 → 一律不启用 |

配置（`~/.config/reid-worker/env`）：

```bash
REID_TRAIN_AUTO=true              # 关掉就只保留手动训练
REID_TRAIN_SCHEDULE=00:30         # 每天触发时刻（服务器本地时间）
REID_TRAIN_MIN_MAP_DELTA=0.05     # 门禁：允许的 val mAP 下降幅度
```

> **一致性纪律**：`trainingConfigKey()` 是唯一真源（`lib/dataset.js`），
> 定时检查（`lib/schedule.js`）与训练（`lib/trainer.js`）都必须调用它。
> 曾经两边口径不同步，导致「改了 epochs 却永远不触发重训」——改这块时务必保持共用。
>
> `gated`（门禁拦下）算「这份数据已训过」：定时检查与训练复用它，避免同一份数据反复白训。

查状态 / 演练（不写库 / 立刻按 00:30 判定一次）：

```bash
node bin/check-train-schedule.js             # 看当前状态与数据指纹对比
node bin/check-train-schedule.js --dry-run   # 只算差异，不占位、不入队
node bin/check-train-schedule.js --run-now   # 把此刻当成 00:30 走一遍真实判定
```

实测日志（数据没变化时）：

```
[schedule] 每日训练检查：数据无变化（指纹 6e4d14ce59bf），不训练
```

#### 手动训练

```bash
node bin/run-one.js --enqueue train      # 入队（等 Worker 认领）
node bin/run-one.js --type train         # 立即执行
node bin/run-one.js --type train --force # 同一份数据也强制重训（跳过「已训过」复用）
```

- **进程管理**：`./run.sh start|stop|restart|status|logs`，用 pidfile 而不是 pkill
  （这台机器上还有 vscode-server / openclaw 等一堆 node 进程，按名字杀会误伤）。
  已加用户级 `crontab @reboot` 开机自启。
- **GPU 自动选卡**：每次训练前实时查 `nvidia-smi`，挑「空闲显存够 + 利用率最低」的一张；
  一张都不够就抛出 `RetryLater`，任务回队、不增加失败次数、60 秒后重试（轮巡排队）。
- **同数据集不重复训练**：`datasetHash + 超参` 相同直接复用已有版本；要强制重训加 `force=true`。
- **训练集硬约束**：**不使用含多只猫的照片**（`catCount > 1` 一律排除，即使人工复核成 ok）。
- 训练产物（onnx/ckpt/metrics/log）都在 `reid-data/`，不进仓库。

### 4.3 换检测器（提升检测召回）

检测器是版本契约的一部分：换了检测器，裁剪框就变，**全库必须重检 + 重提特征 + 重建索引**。
用脚本一条命令完成，不用手工改 meta：

```bash
cd deploy/reid-worker
node bin/switch-detector.js \
  --onnx /path/yolov8n.onnx \
  --version d-yolov8n-640-v1 \
  --format yolov8 \        # yolox | yolov8
  --size 640 \
  --conf 0.30

# 回滚到旧检测器（一条命令）
node bin/switch-detector.js --rollback-to d-yoloxnano-v1
```

切换后 Worker 会自动重跑：检测 337 张 → 重提特征 → 重建索引（约 15–20 分钟）。
用 `bin/status.js` 观察 `清洗` 与 `索引` 变化。

**实测对照（同批 40 张抽样）**

| 检测器 | ok 图检出率 | no_cat 图检出率 | 单张耗时（4 核） |
|---|---|---|---|
| YOLOX-Nano 416, conf 0.35 | 100% | 0% | 29ms |
| YOLOv8n 640, conf 0.25 | 100% | **65%** | 57ms |

> 结论：之前 `no_cat` 高达 40% **不是分辨率问题**（放大 2x/3x 复测仍几乎检不出），
> 而是 YOLOX-Nano 这个模型对校园猫照片（远、小、遮挡）召回不足。换 YOLOv8n 后
> 检出率 59% → 83%，可用图 189 → 248，Rank-1 41.8% → 57.7%。

**内存与延迟（实测）**

| 项 | 数值 |
|---|---|
| 每日次数限制 | **无**（曾为 30 次/人/天，已取消；防滥用靠必须登录 + `reidOpen` 开关） |
| 云函数内存配置 | **1024MB**（`tcb config update fn reidIdentify --memory 1024 --timeout 20`） |
| 实测峰值内存 | 160–168MB（512MB 其实够用；给 1024MB 主要是买 CPU 配额，推理更快） |
| 暖态延迟 | 函数内 700–1000ms（换 YOLOv8n 前是 1200–2100ms） |
| 冷启动最坏 | 约 11s（要下载 13MB 检测器 + 4.7MB 模型 + 索引），超时设 20s |

**许可证提醒**：YOLOv8n 是 **AGPL-3.0**。若项目要商用/闭源分发，建议换
YOLOX-S（Apache-2.0，需自行导出，解码格式 `yolox` 直接兼容）或 YOLOv6（Apache-2.0）。
公益/校内用途一般无碍，但需要自己确认。

### 4.4 评估口径（重要：跨版本必须同口径）

**问题**：早期训练用 `train.py` 的 `split_items()` **每次按 20% 随机切分**（seed 固定但数据一变划分就变），
所以「上一版的 val mAP」和「这一版的 val mAP」根本不在同一批照片上。实测出现过
「331 张时 val mAP 0.7141、335 张时 0.681」——看着是退步，但 val 只有 58 张、标准误 0.06，
两版差值 **z=0.39**，统计上完全无法区分。用这种指标做门禁，等于让随机数决定哪个模型上线。

**现在**：固定留出评估集（`reid_eval_split/active`）

| 项 | 说明 |
|---|---|
| 生成 | 每只猫按 `sha1(catId\|fileId)` 排序取**前 1–2 张**作为 query，至少给训练留 1 张 |
| 不变 | 一旦生成就不再变（只在新猫出现时追加），保证跨版本可比 |
| 训练 | 评估集照片**永不进训练集** |
| 评估 | gallery 排除全部评估照片 → 衡量「模型没见过这张图，能否从剩下的库里认出」 |
| 门禁 | **只在两边都是 `evalMode=fixed` 时比较**；口径不一致直接跳过，避免误拒 |

```bash
node deploy/reid/scripts/eval-offline.js              # 默认 fixed（跨版本可比）
node deploy/reid/scripts/eval-offline.js --mode=loo   # 留一（query 也在库里，偏乐观，仅看趋势）
```

同一固定评估集（52 张 / 41 猫）下的历史版本对照：

| 版本 | 训练图 | Rank-1 | Rank-3 | mAP |
|---|---|---|---|---|
| v20261211-d59cf64 | 331 | 69.2% | 79.5% | 76.0% |
| v20261211-c682201 | 335 | 66.7% | 79.5% | 75.1% |
| v20261211-fdf90b0 | 248 | 51.9% | 78.8% | 67.4% |
| v20261211-0eb3e9c | 189 | 28.8% | 61.5% | 47.2% |
| v0-imagenet（零样本） | - | 22.0% | 48.8% | 39.4% |

> 注：`d59cf64` 与 `c682201` 差距仅 2.5pp，而 39 张 query 的标准误约 7.4pp —— 两者**无统计差异**。
> 「留一」口径会明显偏乐观（eval query 本身也在检索库里），不要用它跟别的版本比。

**踩过的坑（指标为什么会"突然变低"）**

| 原因 | 现象 | 处理 |
|---|---|---|
| **泄题** | 早期模型训练时见过评估照片，固定集指标虚高（59.6% vs 真实 50%） | 评估照片永不进训练集 |
| **选样偏差** | 原来按时间取"最早 1–2 张"，中位拍摄日期比训练集早 3 周、框面积更小 → 指标偏悲观（21.2%） | 改为 `sha1(catId\|fileId)` 排序，随机但确定 |
| **索引上限太小** | `REID_GALLERY_PHOTOS_PER_CAT=12`，339 张可用图只进库 276 张 | 提到 20 → 进库 320 张，同一模型固定集 Rank-1 从 21.2% → **50.0%** |
| **评估照片没下载** | 训练时 val 切出 0 张、mAP=0，门禁又因"口径不可比"跳过 → 零验证模型被自动上线 | 评估照片进 manifest 打 `eval` 标记；val < 10 张一律不切线上 |
| **`--mode=loo` 被忽略** | 参数解析只认 `--mode loo`，`--mode=loo` 静默失效 → 看到的其实是 fixed 结果 | 支持两种写法 |

### 4.5 评估与冒烟

```bash
node deploy/reid/scripts/eval-offline.js               # 留一交叉验证（闭集指标）
node deploy/reid/scripts/eval-offline.js --apply-thresholds  # 按评估结果写回阈值
node deploy/reid/scripts/smoke-identify.js --n 8       # 端到端：拿库里的图当查询图
node deploy/reid/scripts/smoke-identify.js --multi --n 3  # 验证多猫点选分支
```

`smoke-identify.js --set-open` 可顺手把 `reidOpen` 打开（灰度时用）。

### 4.6 数据清洗

后台「拍照识猫 → 数据清洗」：

- `ok`：单猫、框够大、不太糊 → 自动进索引与训练
- `multi_cat` / `ambiguous`：多猫或主猫不明显 → **用主猫 / 选第 N 只 / 排除**
- `no_cat`：没检测到猫（也可能是检测漏）→ 排除或重检
- `low_quality`：坏图/非 JPEG/太小/太糊 → 已自动排除

只有 `ok`（或被人工采纳）才进索引；多猫图即便采纳也**不进训练**（见 4.2）。

---

## 5. 版本契约与回滚

`reid_index_meta/active` 是线上唯一入口，字段包含：
`detectorVersion/detectorFileId/detectorSha256/detectorFormat/detectorInputSize/detectorConf/nmsIou/cropMargin`
`modelVersion/modelFileId/modelSha256/dim/inputSize/mean/std/colorOrder`
`tauAbs/tauMargin/tauHigh/blendMaxCentroid`
`packFileId/packSha256/catCount/photoCount/metrics`

**改动这些字段的任何一项都必须整库重提特征并重建 pack**（改 `cropMargin`、`detectorConf` 也算）。
后台「模型版本」页可对任一保留版本点「切换为当前」（回滚），30 秒内生效，无需重新部署。

`bin/repair-meta.js` 会真实跑一次前向，核对 `meta.dim` 与模型输出维度是否一致——这是最容易出错、
又最难从日志看出来的地方（曾出现 meta=576 / 模型=512，导致全库提特征全部失败）。

---

## 6. 指标现状（v0 实测）

| 项目 | 数值 | 说明 |
|---|---|---|
| 索引规模 | **55 猫 / 248 图** | 337 张候选里可用 248（no_cat 53、多猫 18、ambiguous 14） |
| 检测器 | **YOLOv8n @640, conf 0.30** | 检出率 59% → **83%**（YOLOX-Nano 漏检 82 张） |
| 留一交叉验证 Rank-1 | **57.7%** | 换检测器 + 重训后，比上一版 41.8% 提升 16 个百分点 |
| Rank-3 | **78.6%** | 与 UI 展示的 Top-3 同口径（原口径 Rank-5 对产品无意义，已改） |
| mAP | 69.2% | |
| 端到端自匹配 | 8/8 命中，score 0.91–1.0 | 验证链路正确性（原字节回传） |
| 端到端「模拟真实上传」 | **9/10 命中** | 原图重压缩为 720px JPEG q60 再上传，最接近手机实拍 |
| 查询延迟 | 暖 1.0–1.5s / 冷 5–8s | 含检测 + 冷启动时下载模型与索引 |
| 云函数内存 | 约 170MB | 512MB 配置足够 |

**已知短板（数据决定，不是 bug）**

- 平均 3.6 张/猫，且相当一部分档案图里猫很小或不清晰 —— 这是 Rank-1 只有 42% 的主因。
- `no_cat` 占 39%（133/337）不是检测器弱：抽样 10 张放大 2× 后再检测，**仍然是 0 张检出**，
  这些图本身就不是猫图（含 2038×4524 的手机长截图、海报等）。已自动排除，不进索引也不进训练。
- 正确/错误的 Top-1 分数重叠明显（正确 p50 0.478 vs 错误 p50 0.447），因此**开集拒识很弱**：
  阈值只能做到「很低的分数才说没认出」，不能可靠区分新猫。
- 当前阈值 `tauAbs=0.30 / tauMargin=0.005 / tauHigh=0.50` 是按留一评估校准的，
  优先保证「正确的别被判成不认识」，代价是新猫可能被硬认成某只旧猫。

**继续提升的路径**：用户「是它/不是」反馈闭环 → 管理员审核后补图 → 每猫 ≥5 张后重训；
这是设计上预留的主动学习链路，比换更大模型更有效。

---

## 7. 踩坑记录（都是实际发生过的）

| 现象 | 根因 | 处理 |
|---|---|---|
| 集合写进去多出一层 `data` 字段 | `@cloudbase/node-sdk` v4 写接口是**平铺对象**，不是 wx 的 `{data:...}` | `lib/tcb.js` 做兼容层统一成 wx 风格 |
| `不能更新_id的值` | v4 `doc(id).set()` 不允许文档里带 `_id` | 兼容层自动剥离 |
| 任务被认领却判失败、卡在 running | v4 `update()` 返回 `{updated}`，代码读的是 `stats.updated` | 兼容层统一成 `{stats:{updated}}` |
| `doc().get()` 取不到字段 | v4 返回 `{data:[...]}`（数组），wx 返回 `{data:{...}}` | 兼容层拍平 |
| `Cannot find module 'onnxruntime-node'` | 平台装依赖会拉 CUDA 版，且体积超限 | 自己打包 + `installDependency:false` |
| 全库提特征报「维度不符: 512 != 576」 | trainer 沿用了旧 `meta.dim` | 用新模型真实维度写 meta；`repair-meta.js` 兜底 |
| Worker 不动、日志空白 | 早期版本被 `aiOpen`（付费 AI 总闸）挡住 | 识猫与付费 AI 解耦，只受 `reidOpen` / `reidWorkerPaused` 控制 |
| 训练导出报 `FloatTensor vs cuda.FloatTensor` | 导出时 dummy 在 CPU、模型在 GPU | 导出前 `model.cpu()` |
| 训练验证指标恒为 0.057 | val 自己当 gallery，但每猫只有 1 张验证图 | 改成 query-vs-train-gallery |
| 历史模型向量仍算 active | 切模型没有下线旧版本向量 | 切 meta 时批量 `active=false` |
| `no_cat` 占 39% 看着像 bug | 实际是数据：这些图最高猫置信度只有 0.15–0.34 | 用 Python 官方 YOLOX 解码交叉验证，JS 与之一致 |

---

## 8. 故障排查

| 现象 | 先看什么 |
|---|---|
| 小程序入口不出现 | `getSettings` 是否返回 `reidOpen:true, reidReady:true`；meta 是否有 `packFileId` |
| 识别一直「正在准备中」 | `node bin/status.js`；`reid_index_meta` 是否缺少 model/detector |
| 识别报「服务暂时不可用」 | 云函数日志里是否有 ORT 加载失败；模型 sha256 是否与 meta 一致 |
| 分数普遍偏高但认错 | `repair-meta.js` 查版本是否错配；阈值是否被改坏 |
| Worker 不消费 | `reid_workerPaused` 是否为 true；`bin/status.js` 队列；`run.sh logs` |
| **后台开了开关、小程序端全部不显示** | 先 `bash deploy/reid/scripts/deploy-functions.sh --check`。典型原因：`getSettings` 部署时用了 `--install-dependency false`，运行时报 `Cannot find module 'wx-server-sdk'`，前端拿不到任何开关 → 所有入口隐藏（而 tcb 仍显示「部署成功」）。必须用 `--install-dependency true` 重部 |
| **后台显示 Worker 全部离线** | 先 `run.sh status` 看进程在不在。若在，多半是 `reid_workers` 有历史残留：早期 `workerId` 带 PID，每次重启都新增一条，后台按 limit 取前 N 条就把在线那条挤掉了。已修：workerId 默认用稳定主机名（或设 `REID_WORKER_ID`）、心跳自动清理 3 天前记录、查询按 `lastSeen` 倒序 |
| 任务卡 running | `node bin/run-one.js --reset`（会把 running 全部回 pending） |
| 训练一直不开始 | `nvidia-smi` 是否所有卡都忙；`REID_GPU_MIN_FREE_MB` 是否设太高 |
| 训练报显存不够并回队 | 正常轮巡行为，日志里是「任务回队等待」而不是「失败」 |
| 检测框明显偏 | `node bin/debug-detect.js --quality no_cat --limit 8` 看拼图；或调 `detectorConf` |

常用云函数日志：

```bash
tcb logs search --query 'function_name:"reidIdentify"' -e <envId>
tcb fn invoke reidIdentify --params '{"action":"status"}' -e <envId>
```

---

## 9. 开关一览

| 设置项 | 位置 | 作用 |
|---|---|---|
| `reidOpen` | 网页后台 → 功能设置 | 识猫总开关（前端入口 + 云函数双重校验） |
| `reidWorkerPaused` | 同上 | 暂停 Worker 的检测/提特征/训练（默认 false） |
| `aiOpen` | 同上 | **只管付费 AI**（对话/生图/视觉），不影响识猫 |

> 刻意不复用 `aiOpen`：识猫跑在云函数 CPU 上、边际成本≈0。
> 混用会导致「想省钱关掉 AI，结果识猫也一起没了」，也会让「先把索引准备好再上线」这件事做不到。
