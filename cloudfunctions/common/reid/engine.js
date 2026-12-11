/**
 * 推理引擎：meta → 模型/pack 下载校验 → 检测 → 裁剪 → 提特征 → 检索
 *
 * 只依赖传入的 storage 适配器（云函数用 wx-server-sdk，Worker 用 @cloudbase/node-sdk），
 * 保证两边跑的是**同一份代码、同一个 onnx、同一套预处理**。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const imageProc = require('./image');
const detector = require('./detector');
const onnx = require('./onnx');
const score = require('./score');
const { COLLECTIONS, META_ID, ERROR_CODES, DEFAULTS } = require('./config');
const { ReIdError } = require('./response');

const META_TTL_MS = 30 * 1000;

let metaCache = { at: 0, meta: null };
let engineCache = { signature: '', promise: null };

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 读 meta（进程内 30s 缓存；换模型/索引后最多 30s 生效）
 * @param {object} db cloudbase/wx database 实例
 */
async function readMeta(db, { force = false } = {}) {
  const now = Date.now();
  if (!force && metaCache.meta && now - metaCache.at < META_TTL_MS) return metaCache.meta;
  try {
    const res = await db.collection(COLLECTIONS.META).doc(META_ID).get();
    const meta = res && res.data;
    // 注意：packFileId 允许为空（首次 bootstrap 后、Worker 建索引前），
    // 只要模型和检测器就位就能跑检测/提特征；search 会单独校验 pack。
    if (!meta || !meta.modelFileId || !meta.detectorFileId) {
      metaCache = { at: now, meta: null };
      return null;
    }
    metaCache = { at: now, meta };
    return meta;
  } catch (e) {
    metaCache = { at: now, meta: null };
    return null;
  }
}

function resetMetaCache() {
  metaCache = { at: 0, meta: null };
  engineCache = { signature: '', promise: null };
}

/** 本地缓存路径：按 sha 命名 */
function localPath(cacheDir, kind, sha, ext) {
  const dir = path.join(cacheDir, 'artifacts');
  onnx.ensureDir(dir);
  return path.join(dir, `${kind}-${sha}${ext}`);
}

/**
 * 确保某个云存储文件已在本地且 sha 正确
 * @param {object} storage { downloadFile(fileID): Promise<Buffer> }
 */
async function ensureLocalFile(storage, cacheDir, { kind, fileId, sha, ext }) {
  const target = localPath(cacheDir, kind, sha, ext);
  if (fs.existsSync(target)) {
    return target;
  }
  await onnx.once(`${kind}-${sha}`, async () => {
    if (fs.existsSync(target)) return;
    const buf = await storage.downloadFile(fileId);
    if (!buf || !buf.length) throw new ReIdError('模型文件下载为空', ERROR_CODES.UNAVAILABLE, { retryable: true });
    const actual = sha256(buf);
    if (sha && actual !== sha) {
      throw new ReIdError(`模型文件校验失败(${kind})`, ERROR_CODES.UNAVAILABLE, { retryable: true });
    }
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
  });
  return target;
}

/** 下载并解析索引包（gzip JSON） */
async function ensurePack(storage, cacheDir, meta) {
  const file = await ensureLocalFile(storage, cacheDir, {
    kind: 'pack', fileId: meta.packFileId, sha: meta.packSha256, ext: '.json.gz',
  });
  const raw = fs.readFileSync(file);
  const json = zlib.gunzipSync(raw).toString('utf8');
  const pack = JSON.parse(json);

  if (!pack.cats || !Array.isArray(pack.cats)) throw new Error('索引包格式错误: 缺少 cats');
  if (pack.modelVersion !== meta.modelVersion) {
    throw new ReIdError('索引包与模型版本不一致', ERROR_CODES.UNAVAILABLE, { retryable: true });
  }
  if (pack.detectorVersion !== meta.detectorVersion) {
    throw new ReIdError('索引包与检测器版本不一致', ERROR_CODES.UNAVAILABLE, { retryable: true });
  }
  // 转成 Float32Array，避免 JSON 数组对象开销（几千张图时差别很大）
  for (const cat of pack.cats) {
    cat.vecs = (cat.vecs || []).map(v => (v instanceof Float32Array ? v : Float32Array.from(v)));
    if (cat.centroid) cat.centroid = cat.centroid instanceof Float32Array ? cat.centroid : Float32Array.from(cat.centroid);
  }
  return pack;
}

/** 由 meta + storage 构建（或复用）引擎 */
async function getEngine({ db, storage, cacheDir = onnx.cacheDir }) {
  const meta = await readMeta(db);
  if (!meta) throw new ReIdError('识猫功能正在准备中', ERROR_CODES.NOT_READY);

  const signature = [
    meta.modelVersion, meta.modelSha256,
    meta.detectorVersion, meta.detectorSha256,
    meta.packSha256 || '',
    meta.packFileId || '',
  ].join('|');

  if (engineCache.signature === signature && engineCache.promise) {
    return engineCache.promise;
  }

  const promise = (async () => {
    const detPath = await ensureLocalFile(storage, cacheDir, {
      kind: 'detector', fileId: meta.detectorFileId, sha: meta.detectorSha256, ext: '.onnx',
    });
    const modelPath = await ensureLocalFile(storage, cacheDir, {
      kind: 'model', fileId: meta.modelFileId, sha: meta.modelSha256, ext: '.onnx',
    });
    // pack 可能还没构建（首次 bootstrap 后、Worker 建索引前）：检测/提特征不受影响，
    // 只有 search 需要它。所以这里做成可选，避免「没索引」把整条流水线卡死。
    let pack = null;
    if (meta.packFileId) {
      pack = await ensurePack(storage, cacheDir, meta);
    }

    const detSession = await onnx.getSession(detPath, meta.detectorSha256, { intraOpNumThreads: 2 });
    const embSession = await onnx.getSession(modelPath, meta.modelSha256, { intraOpNumThreads: 2 });

    return createEngine({ meta, pack, detSession, embSession });
  })();

  engineCache = { signature, promise };
  try {
    return await promise;
  } catch (err) {
    engineCache = { signature: '', promise: null };
    throw err;
  }
}

/** 组装引擎对象（纯函数式，便于测试注入假 session） */
function createEngine({ meta, pack, detSession, embSession }) {
  const detInput = Number(meta.detectorInputSize || DEFAULTS.detectorInputSize);
  const detFormat = meta.detectorFormat || DEFAULTS.detectorFormat;
  const detScale = detFormat === 'yolov8' ? 1 / 255 : 1;
  const inputSize = Number(meta.inputSize || DEFAULTS.inputSize);
  const mean = meta.mean || DEFAULTS.mean;
  const std = meta.std || DEFAULTS.std;
  const cropMargin = Number(meta.cropMargin != null ? meta.cropMargin : DEFAULTS.cropMargin);

  return {
    version: meta.modelVersion,
    detectorVersion: meta.detectorVersion,
    meta,
    pack,
    hasPack: !!pack,

    /** 检测：返回原图归一化坐标 [{box:[x,y,w,h],score,area}] */
    async detect(image) {
      const lb = imageProc.letterbox(image.rgb, image.width, image.height, detInput, detInput);
      const nchw = imageProc.toNchwSimple(lb.data, detInput, detInput, detScale);
      const out = await onnx.run(detSession, nchw, [1, 3, detInput, detInput]);
      const decoded = detector.decode({ data: out.data, dims: out.dims }, meta);
      return detector.mapBack(decoded, lb, image.width, image.height)
        .slice(0, Number(meta.maxDetections || 5));
    },

    /** 裁剪：检测框 → 方形裁剪区（与离线同一规则） */
    crop(image, box) {
      const rect = imageProc.cropRect(image.width, image.height, box, cropMargin);
      const rgb = imageProc.cropRgb(image.rgb, image.width, image.height, rect);
      return { rgb, width: rect.w, height: rect.h, rect };
    },

    /** 提特征：裁剪图 → L2 归一化 512 维 */
    async embed(crop) {
      const resized = imageProc.resizeBilinear(crop.rgb, crop.width, crop.height, inputSize, inputSize);
      const nchw = imageProc.toNchw(resized, inputSize, inputSize, mean, std);
      const out = await onnx.run(embSession, nchw, [1, 3, inputSize, inputSize]);
      return score.l2normalize(out.data);
    },

    /** 检索 Top-K + 拒识（需要索引已发布） */
    search(vec, k = 3) {
      if (!pack) throw new ReIdError('识猫功能正在准备中', ERROR_CODES.NOT_READY);
      return score.search(vec, pack, meta, k);
    },
  };
}

/** 解码图片（供上层复用） */
function decodeImage(buf) {
  return imageProc.decodeJpeg(buf);
}

module.exports = {
  getEngine,
  createEngine,
  readMeta,
  resetMetaCache,
  decodeImage,
  ensureLocalFile,
  ensurePack,
  sha256,
  META_TTL_MS,
};
