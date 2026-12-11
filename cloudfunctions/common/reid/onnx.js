/**
 * ONNX Runtime 会话管理（detector + embedder）
 *
 * 设计要点：
 * - 按 **sha256** 缓存，不按版本号：同一模型版本会随新照片反复换 pack，
 *   只按版本号缓存会读到旧索引。
 * - 不在函数包里打包模型：模型一律从云存储按版本取，换模型不用重新部署。
 * - session 创建失败会清空缓存，下次调用重试（避免一次坏下载永久污染进程）。
 */

const fs = require('fs');
const path = require('path');

let ort = null;
const sessionCache = new Map(); // sha -> Promise<InferenceSession>
let runCount = 0;

function loadOrt() {
  if (ort) return ort;
  // onnxruntime-node 在 CloudBase Node20 可用；不可用时上层会降级/报错
  ort = require('onnxruntime-node');
  return ort;
}

/**
 * 取（或创建）一个 ORT 会话
 * @param {string} filePath 本地 onnx 路径
 * @param {string} sha 用于缓存键
 * @param {{interOpNumThreads?:number,intraOpNumThreads?:number}} [opts]
 */
async function getSession(filePath, sha, opts = {}) {
  const key = `${sha}`;
  if (sessionCache.has(key)) return sessionCache.get(key);

  const promise = (async () => {
    if (!fs.existsSync(filePath)) throw new Error(`模型文件不存在: ${filePath}`);
    const runtime = loadOrt();
    const session = await runtime.InferenceSession.create(filePath, {
      executionProviders: ['cpu'],
      graphOptimizationLevel: 'all',
      interOpNumThreads: Number(opts.interOpNumThreads || 1),
      intraOpNumThreads: Number(opts.intraOpNumThreads || 2),
    });
    return session;
  })();

  sessionCache.set(key, promise);
  try {
    return await promise;
  } catch (err) {
    sessionCache.delete(key);
    throw err;
  }
}

/**
 * 跑一次前向，返回 Float32Array + dims
 * @param {object} session
 * @param {Float32Array} data
 * @param {number[]} dims
 * @param {string} [inputName]
 */
async function run(session, data, dims, inputName) {
  const runtime = loadOrt();
  const name = inputName || session.inputNames[0];
  const tensor = new runtime.Tensor('float32', data, dims);
  const feeds = {};
  feeds[name] = tensor;
  const results = await session.run(feeds);
  const outName = session.outputNames[0];
  const out = results[outName];
  runCount++;
  return { data: out.data, dims: out.dims };
}

/** 清空会话缓存（鉴权/版本切换排查用） */
function clearCache() {
  sessionCache.clear();
}

function stats() {
  return { sessions: sessionCache.size, runs: runCount };
}

/** 确保目录存在 */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 简易互斥：同一进程内同一文件只下载一次 */
const pending = new Map();
async function once(key, fn) {
  if (pending.has(key)) return pending.get(key);
  const p = fn().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

module.exports = {
  getSession, run, clearCache, stats, ensureDir, once, loadOrt,
  cacheDir: path.join('/tmp', 'reid'),
};
