# reid-worker 容器镜像（Docker 优先路径）
#
# 说明：这是「Docker 优先」方案的产物。**当前部署没有用它**，原因见 README §3.1：
#   - 该机器 Docker Hub 不可达（registry-1.docker.io 超时，仅有 daocloud 镜像源）
#   - 没装 NVIDIA Container Toolkit，`--gpus` 起不来，而装它需要 sudo（本机没有）
# 因此实际跑的是用户态直跑（同一份代码、同一个 conda/Node 依赖）。
# 等哪天 Docker Hub 可达 / 管理员装好 nvidia-container-toolkit，可以直接用这个镜像迁过去。
#
# 构建：docker build -t reid-worker:20261211 .
# 运行：见 docker-compose.yml

FROM nvidia/cuda:12.1.1-cudnn8-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    REID_DATA_DIR=/data \
    HOME=/data/home \
    TORCH_HOME=/data/cache/torch

RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip ca-certificates curl util-linux \
    && rm -rf /var/lib/apt/lists/*

# Node 20（与云函数 Nodejs20.19 对齐，减少环境差异）
RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 依赖层单独缓存
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY python/requirements.txt python/requirements.txt
RUN python3 -m pip install --no-cache-dir -r python/requirements.txt \
    && python3 -m pip install --no-cache-dir \
       torch==2.4.1 torchvision==0.19.1 \
       --index-url https://download.pytorch.org/whl/cu121

COPY . .

# 注意：Worker 只需要 CPU 版 ONNX Runtime，镜像里把 CUDA provider 删掉省 663MB
RUN rm -f node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_cuda.so \
          node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_tensorrt.so || true

CMD ["node", "index.js"]
