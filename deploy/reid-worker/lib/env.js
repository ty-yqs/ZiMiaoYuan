/**
 * Worker 配置：读环境变量 + ~/.config/reid-worker/env
 *
 * 兼容两种写法：
 *   KEY=value
 *   KEY = value        （TCB CLI 导出的密钥就是这种）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_ENV_FILE = path.join(os.homedir(), '.config', 'reid-worker', 'env');

function parseEnvText(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function loadEnvFile(file = DEFAULT_ENV_FILE) {
  if (!fs.existsSync(file)) return {};
  return parseEnvText(fs.readFileSync(file, 'utf8'));
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/**
 * 解析配置。优先级：真实环境变量 > env 文件 > 默认值
 */
function loadConfig(extra = {}) {
  const fileEnv = loadEnvFile(extra.envFile || process.env.REID_ENV_FILE || DEFAULT_ENV_FILE);
  const merged = { ...fileEnv, ...process.env };

  // 仓库根目录：deploy/reid-worker/lib/env.js → ../../..
  const repoRoot = path.resolve(__dirname, '../../..');

  // 默认把训练/推理产物放**项目目录内**（<repo>/reid-data），而不是 ~/reid-data：
  // 换机器/换用户不会丢，且 .gitignore 已忽略整个目录。
  const dataDir = path.resolve(
    merged.REID_DATA_DIR || path.join(repoRoot, 'reid-data')
  );

  const cfg = {
    env: merged.TCB_ENV || 'cloud2-d1gbjipxm9c21dd8d',
    secretId: merged.TCB_SECRET_ID || merged.SecretId || merged.SECRET_ID || '',
    secretKey: merged.TCB_SECRET_KEY || merged.SecretKey || merged.SECRET_KEY || '',

    // 注意：默认值**不能带 pid**。带 pid 时每次重启都会生成一个新的 worker 记录，
    // reid_workers 里会越积越多历史行，后台按 limit 取前 N 条就会「全是离线」——
    // 实测踩到（11 条历史记录，真正在线的那条被挤出显示窗口）。
    // 一台机器一个 Worker，用主机名做稳定身份；多实例请显式设 REID_WORKER_ID。
    workerId: merged.REID_WORKER_ID || os.hostname(),
    // 'auto' = 每次训练自动挑最空闲的卡
    gpuId: String(merged.REID_GPU_ID || 'auto'),
    gpuMinFreeMb: num(merged.REID_GPU_MIN_FREE_MB, 8000),

    pollMs: num(merged.REID_POLL_MS, 30000),
    scanIntervalMs: num(merged.REID_SCAN_INTERVAL_MS, 300000),
    maxTrainMinutes: num(merged.REID_MAX_TRAIN_MINUTES, 45),
    maxPhotosPerCat: num(merged.REID_MAX_PHOTOS_PER_CAT, 20),
    galleryPhotosPerCat: num(merged.REID_GALLERY_PHOTOS_PER_CAT, 12),
    detectBatch: num(merged.REID_DETECT_BATCH, 25),
    embedBatch: num(merged.REID_EMBED_BATCH, 25),
    logLevel: String(merged.REID_LOG_LEVEL || 'info').toLowerCase(),

    // ===== 每日自动训练 =====
    // 每天在 trainSchedule（服务器本地时间）检查一次「有没有新数据」，有就训练新版本
    trainAutoEnabled: String(merged.REID_TRAIN_AUTO || 'true').toLowerCase() !== 'false',
    trainSchedule: String(merged.REID_TRAIN_SCHEDULE || '00:30'),
    // 新模型要比「当前启用版本」好多少才切换（0 = 必须严格更好）。
    // 与 baseline 在同一批数据上算出来，属于同口径比较，所以容差可以取 0。
    trainGateDelta: num(merged.REID_TRAIN_MIN_MAP_DELTA, 0),

    // ===== 训练结构超参（进入 configKey，改动会触发重训）=====
    trainBackbone: String(merged.REID_TRAIN_BACKBONE || 'mobilenet_v3_small'),
    trainEmbedDim: num(merged.REID_TRAIN_EMBED_DIM, 512),
    trainEpochs: num(merged.REID_TRAIN_EPOCHS, 40),

    dataDir,
    imagesDir: path.join(dataDir, 'images'),
    cacheDir: path.join(dataDir, 'cache'),
    logDir: path.join(dataDir, 'logs'),
    lockFile: path.join(dataDir, 'gpu.lock'),
    stateFile: path.join(dataDir, 'state.json'),

    pythonBin: merged.REID_PYTHON || 'python',
    repoRoot,
  };

  return cfg;
}

module.exports = { loadConfig, loadEnvFile, parseEnvText, DEFAULT_ENV_FILE };
