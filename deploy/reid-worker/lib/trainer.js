/**
 * 训练调度：自动选卡 → 准备数据集 → spawn Python → 上传新模型 → 切 meta
 *
 * 用户要求：
 * - 每次训练自动挑最空闲的卡
 * - 没有能塞下训练显存的卡就自动轮巡排队（RetryLater，回队不算失败）
 * - 只有抓到新图才占卡（由 §task 触发条件 + GPU 空闲共同决定）
 *
 * 依赖纪律：GPU 只在训练时占用；提特征走 ONNX CPU，不占卡。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const { COLLECTIONS, QUALITY, REVIEW } = require('./reid/config');
const tcb = require('./tcb');
const dataset = require('./dataset');
const evalSplit = require('./evalSplit');
const activation = require('./activation');
const log = require('./log')('trainer');
const gpu = require('./gpu');

function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex'); }

function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function shortGitSha(repoRoot) {
  try {
    const head = fs.readFileSync(path.join(repoRoot, '.git', 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim();
      const refPath = path.join(repoRoot, '.git', ref);
      if (fs.existsSync(refPath)) return fs.readFileSync(refPath, 'utf8').trim().slice(0, 7);
    } else {
      return head.slice(0, 7);
    }
  } catch (e) { /* ignore */ }
  return 'nogit';
}

/**
 * 本地运行目录名（与最终版本号分开）
 *
 * 为什么分开：最终版本号要带**模型内容哈希**，而哈希只有训练导出之后才知道；
 * 运行目录必须在训练开始前就定下来。所以目录用「时刻」，版本号后补。
 */
function makeRunId(repoRoot) {
  const cn = new Date(Date.now() + 8 * 3600 * 1000);
  const stamp = `${cn.getUTCFullYear()}${String(cn.getUTCMonth() + 1).padStart(2, '0')}${String(cn.getUTCDate()).padStart(2, '0')}`;
  const hms = `${String(cn.getUTCHours()).padStart(2, '0')}${String(cn.getUTCMinutes()).padStart(2, '0')}${String(cn.getUTCSeconds()).padStart(2, '0')}`;
  return `${stamp}-${hms}-${shortGitSha(repoRoot)}`;
}

/**
 * 版本号：v<YYYYMMDD>-<gitsha7>-<HHMMSS>-<onnx内容哈希8>
 *
 * 早期只有 `v<日期>-<gitsha7>`，**同一天、仓库又没有新提交时，两次强制重训会得到
 * 完全相同的版本号**，后果很严重：
 *   - 云存储 `reid/models/<version>/model.onnx` 被覆盖 → 旧模型权重丢失，无法回滚
 *   - `reid_models` 出现两条同 version 文档 → 后台「切换为当前」取到哪条不确定
 *   - meta 里的 modelVersion 无法区分两个模型 → 回滚可能回错
 * 加入时刻（区分并发/同日多次）+ 内容哈希（内容相同则天然幂等），彻底杜绝重叠。
 */
function makeVersion(repoRoot, modelSha256, at = new Date()) {
  const cn = new Date(at.getTime() + 8 * 3600 * 1000);
  const stamp = `${cn.getUTCFullYear()}${String(cn.getUTCMonth() + 1).padStart(2, '0')}${String(cn.getUTCDate()).padStart(2, '0')}`;
  const hms = `${String(cn.getUTCHours()).padStart(2, '0')}${String(cn.getUTCMinutes()).padStart(2, '0')}${String(cn.getUTCSeconds()).padStart(2, '0')}`;
  const contentHash = String(modelSha256 || '').slice(0, 8) || 'nohash';
  return `v${stamp}-${shortGitSha(repoRoot)}-${hms}-${contentHash}`;
}

/**
 * 准备训练集：把清洗通过的图下载到本地并写 manifest
 * @returns {Promise<{manifestPath:string, items:number, cats:number, datasetHash:string}>}
 */
async function prepareDataset(cfg, meta, onProgress, opts = {}) {
  // 固定评估集的照片**永不进训练**：否则下一版的「评估」其实是在训练集上打分，
  // 指标会虚高且跨版本不可比（实测踩到：val 每次重新随机切分，0.714 vs 0.681 无法解释）。
  const split = opts.evalSplit || await evalSplit.loadSplit();
  const exclude = evalSplit.splitFileIds(split);

  // 选图规则统一在 lib/dataset.js（训练与每日检查共用同一套，避免口径漂移）
  const set = await dataset.loadTrainingSet(cfg, { excludeFileIds: exclude });
  const picked = set.picked;
  const multiCatExcluded = set.multiCatExcluded;
  const byCat = new Map();
  for (const r of picked) {
    if (!byCat.has(r.catId)) byCat.set(r.catId, []);
    byCat.get(r.catId).push(r);
  }

  fs.mkdirSync(cfg.imagesDir, { recursive: true });
  const items = [];
  let downloaded = 0;

  /** 下载单张图（已存在则复用本地缓存） */
  async function pull(fileId) {
    const local = dataset.localImagePath(cfg, fileId);
    if (!fs.existsSync(local)) {
      try {
        const buf = await tcb.downloadBuffer(fileId);
        fs.writeFileSync(local, buf);
        downloaded++;
      } catch (e) {
        log.warn(`下载训练图失败 ${fileId}: ${e.message}`);
        return null;
      }
    }
    return local;
  }

  for (let i = 0; i < picked.length; i++) {
    const r = picked[i];
    const local = await pull(r.fileId);
    if (!local) continue;
    items.push({ path: local, catId: r.catId, box: r.box, eval: false });
    if (onProgress && i % 20 === 0) onProgress(0.05 + 0.25 * (i / picked.length));
  }

  // ===== 评估照片也必须下载，但只用它算指标、不参与梯度 =====
  // 之前的实现把这些照片从选图阶段就排除了，导致 Python 侧「找不到任何 query」→
  // valItems=0、mAP=0，而且门禁因为「口径不可比」被跳过，一个**没有任何验证**的模型
  // 就这样被自动上线了。必须把 eval 照片带进 manifest（标 eval:true），由 Python 按标记切分。
  const evalRows = [];
  if (split) {
    const photoRows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {},
      { fields: { catId: true, fileId: true, box: true, quality: true, reviewStatus: true, catCount: true } });
    const pmap = new Map();
    for (const r of photoRows) pmap.set(`${r.catId}|${r.fileId}`, r);
    for (const it of split.items) {
      const row = pmap.get(`${it.catId}|${it.fileId}`);
      if (!row || !row.box) continue;                       // 没有框就没法裁图
      if (Number(row.catCount || 0) > 1) continue;           // 多猫图不参与
      evalRows.push(row);
    }
    for (const r of evalRows) {
      const local = await pull(r.fileId);
      if (!local) continue;
      items.push({ path: local, catId: r.catId, box: r.box, eval: true });
    }
    log.info(`评估集照片已就绪: ${evalRows.length} 张（不参与训练，只用评估）`);
  }

  const datasetHash = sha1(items.map(x => `${x.catId}:${path.basename(x.path)}:${x.box.map(v => v.toFixed(3)).join(',')}`).join('|'));
  const manifest = {
    version: 1,
    datasetHash,
    dataSignature: set.signature,
    // 评估集指纹一起写进清单：同一份清单 = 同一批训练图 + 同一批评估图，结果才可复现
    evalSplitFingerprint: split ? split.fingerprint : '',
    evalPhotoCount: split ? split.items.length : 0,
    createdAt: new Date().toISOString(),
    baseModelVersion: meta.modelVersion,
    detectorVersion: meta.detectorVersion,
    items,
  };
  const manifestPath = path.join(cfg.dataDir, 'manifests', `train-${datasetHash.slice(0, 12)}.json`);
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  log.info(`数据集就绪: ${items.length} 张 / ${byCat.size} 只猫（新下载 ${downloaded}；已排除多猫图 ${multiCatExcluded} 张），hash=${datasetHash.slice(0, 12)}`);
  return {
    manifestPath, items: items.length, cats: byCat.size, datasetHash,
    dataSignature: set.signature, multiCatExcluded,
    evalExcluded: set.evalExcluded,
    evalSplitFingerprint: split ? split.fingerprint : '',
  };
}

/** 跑 Python 训练子进程（带超时） */
/** 当前正在跑的 Python 训练进程（供 shutdown 时杀进程组用） */
let activeTrainChild = null;
let currentKillTrain = null;

/** 外部（Worker 优雅退出）调用：杀掉训练进程组，避免留下孤儿占 GPU */
function killActiveTraining() {
  if (currentKillTrain) {
    log.warn('收到退出信号：正在终止训练进程组');
    currentKillTrain();
    return true;
  }
  return false;
}

function runPython(cfg, args, { gpuIndex, timeoutMs }) {
  const script = path.join(__dirname, '..', 'python', 'train.py');
  const env = {
    ...process.env,
    CUDA_VISIBLE_DEVICES: String(gpuIndex),
    PYTHONUNBUFFERED: '1',
  };
  const rel = path.relative(process.cwd(), script);
  const logPath = path.join(cfg.logDir, `train-${Date.now()}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });

  log.info(`启动训练: gpu=${gpuIndex} script=${rel} log=${logPath}`);

  return new Promise((resolve, reject) => {
    // detached: 建独立进程组，这样能一次性杀掉 Python 及其子进程（DataLoader worker 等）。
    // 不这么做时 Worker 被 SIGKILL 后 Python 训练进程会变成孤儿继续占 GPU，
    // 而 GPU 锁文件里只剩死 pid → 下一次训练「接管」锁 → 同一张卡上两个训练并发。
    const child = spawn(cfg.pythonBin || 'python', [script, ...args], {
      env, cwd: cfg.repoRoot, detached: true,
    });
    activeTrainChild = child;

    /** 杀整个进程组（先 TERM 给机会清理，2 秒后 KILL） */
    const killTree = (signal = 'SIGTERM') => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (e) {
        try { child.kill(signal); } catch (e2) { /* ignore */ }
      }
    };
    const killTreeHard = () => {
      killTree('SIGTERM');
      setTimeout(() => { killTree('SIGKILL'); }, 2000).unref();
    };
    // 暴露给外部（Worker 收到 SIGTERM 时调用），避免留下孤儿训练
    currentKillTrain = killTreeHard;

    let settled = false;
    const finish = () => { activeTrainChild = null; currentKillTrain = null; };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      finish();
      killTreeHard();
      reject(new Error(`训练超时（>${Math.round(timeoutMs / 60000)} 分钟）`));
    }, timeoutMs);

    child.stdout.on('data', d => { logStream.write(d); const s = String(d).trim(); if (s) log.info(s.slice(0, 500)); });
    child.stderr.on('data', d => { logStream.write(d); const s = String(d).trim(); if (s) log.warn(s.slice(0, 500)); });
    child.on('error', err => {
      if (settled) return;
      settled = true; clearTimeout(timer); finish();
      try { logStream.end(); } catch (e) { /* ignore */ }
      reject(err);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true; clearTimeout(timer); finish();
      logStream.end();
      if (code === 0) resolve({ logPath });
      else reject(new Error(`训练进程退出码 ${code}，详见 ${logPath}`));
    });
  });
}

/**
 * 同一份数据 + 同一套超参是否已经训过？
 *
 * 目的：避免「点一下重训」就在 4090 上空跑 3 分钟、再把全库 189 张图重提一遍特征。
 * 判据用 datasetHash + 结构参数；代码改动不参与判断，所以要强制重训请带 force。
 */
async function findReusableRun(cfg, datasetHash, configKey) {
  try {
    const rows = await tcb.fetchAll(COLLECTIONS.TRAIN_RUNS, {}, { pageSize: 50, maxPages: 10 });
    // 认 done 和 gated：gated 表示「这份数据+这套超参已经训过，只是没通过门禁」，
    // 再训一遍结果一样（固定 seed），没必要白占一次 GPU。
    const hit = rows
      .filter(r => (r.status === 'done' || r.status === 'gated')
        && r.datasetHash === datasetHash && r.configKey === configKey)
      .sort((a, b) => new Date(b.createTime || 0) - new Date(a.createTime || 0))[0];
    if (!hit) return null;
    const m = await tcb.coll(COLLECTIONS.MODELS).where({ kind: 'reid', version: hit.version }).limit(1).get();
    if (!(m.data || []).length) return null;
    return { version: hit.version, metrics: hit.metrics || {}, runId: hit.runId };
  } catch (e) {
    return null;
  }
}

/**
 * 执行一次训练
 * @param {object} opts { force?:boolean }
 * @returns {Promise<object>} 发布结果
 */
async function runTraining(cfg, meta, onProgress, opts = {}) {
  const startedAt = Date.now();
  const gpuInfo = await gpu.pickGpu(cfg.gpuMinFreeMb, cfg.gpuId);

  const gotLock = await gpu.acquireLock(cfg.lockFile, cfg.maxTrainMinutes * 60 * 1000 + 5 * 60 * 1000);
  if (!gotLock) {
    throw new gpu.RetryLater('另一个训练任务正占用 GPU 锁', 120000);
  }

  try {
    log.info(`选用 GPU #${gpuInfo.index}（空闲 ${gpuInfo.freeMb}MB, 利用率 ${gpuInfo.util}%）`);

    // 固定评估集：没有就创建；已有则**只补新猫**（老猫的评估照片永不变，保证跨版本可比）
    await evalSplit.ensureSplit();
    const splitInfo = await evalSplit.topUpSplit();
    const split = splitInfo.split;
    if (split) {
      log.info(`固定评估集：${split.items.length} 张 / ${split.cats} 只猫  fingerprint=${String(split.fingerprint).slice(0, 12)}`
        + (splitInfo.created ? '（本次新建）' : '（复用）'));
      evalSplit.writeLocal(cfg, split);
    } else {
      log.warn('固定评估集不可用（照片不足），本版指标与历史版本不可比');
    }

    const ds = await prepareDataset(cfg, meta, onProgress, { evalSplit: split });
    if (!ds.items) throw new Error('清洗后没有可训练的图（先去后台处理清洗队列）');
    if (ds.cats < 2) throw new Error(`类别太少（${ds.cats} 只猫），无法训练度量学习模型`);

    const epochsCfg = Number(cfg.trainEpochs || 40);
    // 必须与「每日检查」（lib/schedule.js）用同一个 key，否则会出现
    // 「检查说不用训练 / 训练又说该重训」两套口径打架。
    const configKey = dataset.trainingConfigKey(cfg, meta);

    // 入队时若带了 configKey，说明是「按那一刻的超参」决定要训练的。
    // 正常情况下 schedule 与 Worker 是同一个进程、同一个 cfg，必然相等；
    // 不相等只可能是「用 CLI 换了一套 env 入队」，这时要明确告警，
    // 不能悄悄按 Worker 的配置训出另一个版本。
    if (opts.expectConfigKey && opts.expectConfigKey !== configKey) {
      log.warn(`任务里的超参与当前 Worker 配置不一致：入队=${opts.expectConfigKey} 当前=${configKey}；`
        + '将按当前 Worker 配置执行。用 CLI 入队时请确保 env 与 Worker 一致。');
    }

    if (!opts.force) {
      const reusable = await findReusableRun(cfg, ds.datasetHash, configKey);
      if (reusable) {
        log.info(`同一份数据已训练过（${reusable.version}），跳过训练直接复用；要强制重训加 force=true`);
        return {
          skipped: true,
          reason: 'same_dataset',
          version: reusable.version,
          metrics: reusable.metrics,
          datasetHash: ds.datasetHash,
        };
      }
    }

    const runId = makeRunId(cfg.repoRoot);
    const outDir = path.join(cfg.dataDir, 'artifacts', runId);
    fs.mkdirSync(outDir, { recursive: true });

    const epochs = epochsCfg;
    const inputSize = Number(meta.inputSize || 320);

    // 下载「当前正在启用的模型」用于同口径对比（门禁的基准）
    let baselinePath = '';
    if (meta.modelFileId) {
      try {
        const basePath = path.join(outDir, 'baseline.onnx');
        if (!fs.existsSync(basePath)) {
          const buf = await tcb.downloadBuffer(meta.modelFileId);
          // 校验 sha：截断/错误响应会让「基准模型」变成垃圾，
          // 而门禁是拿基准做比较的，基准错了会误拒好模型（或误放差模型）
          const gotSha = crypto.createHash('sha256').update(buf).digest('hex');
          if (meta.modelSha256 && gotSha !== meta.modelSha256) {
            throw new Error(`基准模型 sha 校验失败（期望 ${String(meta.modelSha256).slice(0, 12)} 实际 ${gotSha.slice(0, 12)}）`);
          }
          const tmp = `${basePath}.tmp-${process.pid}`;
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, basePath);
        }
        baselinePath = basePath;
        log.info(`已下载当前线上模型作基准：${meta.modelVersion}（${(fs.statSync(basePath).size / 1048576).toFixed(2)}MB）`);
      } catch (e) {
        log.warn(`下载基准模型失败（本次无法与线上版本比较）: ${e.message}`);
      }
    }

    const splitJson = split ? evalSplit.writeLocal(cfg, split) : '';
    await runPython(
      cfg,
      [
        '--manifest', ds.manifestPath,
        ...(splitJson ? ['--eval-split', splitJson] : []),
        ...(baselinePath ? ['--baseline-model', baselinePath] : []),
        // 打分公式里 max_photo 的权重，必须与线上 meta.blendMaxCentroid 一致
        '--blend', String(Number(meta.blendMaxCentroid ?? 0.8)),
        // 裁剪外扩边距必须与线上 meta.cropMargin 一致，否则训练/评估看到的区域
        // 与生产提特征的区域不同，门禁指标就不代表线上表现
        '--crop-margin', String(Number(meta.cropMargin ?? 0.10)),
        '--out', outDir,
        '--epochs', String(epochs),
        '--input-size', String(inputSize),
        // backbone / embed-dim 必须显式传：否则 configKey 变了、实际训练却还是默认值，
        // 会出现「配置说换了 backbone，模型结构其实没变」的假重训。
        '--backbone', String(cfg.trainBackbone || 'mobilenet_v3_small'),
        '--embed-dim', String(Number(cfg.trainEmbedDim || 512)),
        '--device', 'cuda:0',
        '--seed', '42',
        '--init-model', meta.modelFileId ? 'warm' : 'imagenet',
      ],
      { gpuIndex: gpuInfo.index, timeoutMs: cfg.maxTrainMinutes * 60 * 1000 }
    );

    const onnxPath = path.join(outDir, 'model.onnx');
    if (!fs.existsSync(onnxPath)) throw new Error('训练完成但没有产出 model.onnx');
    const modelBuf = fs.readFileSync(onnxPath);
    const modelSha256 = sha256Buf(modelBuf);

    const metricsPath = path.join(outDir, 'metrics.json');
    let metrics = {};
    if (fs.existsSync(metricsPath)) {
      try { metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8')); } catch (e) { /* ignore */ }
    }

    // ===== 维度必须用「新模型自己」的输出维度 =====
    // 零样本 v0 是 backbone 原生维度（576），训练后带投影是 512。
    // 早期版本写成 `meta.dim || 512`，结果 meta 说 576、模型输出 512，全库提特征全部失败。
    const newDim = Number(metrics.embedDim || 512);

    // 导出完成才能算最终版本号（含内容哈希），避免同日多次重训撞号
    const version = makeVersion(cfg.repoRoot, modelSha256);
    const cloudPath = `reid/models/${version}/model.onnx`;
    const { fileID } = await tcb.uploadBuffer(cloudPath, modelBuf);
    log.info(`新模型已上传: ${version} ${(modelBuf.length / 1024 / 1024).toFixed(2)}MB sha=${modelSha256.slice(0, 12)}`);

    const now = new Date();

    // ===== 质量门禁（无人值守训练的安全网）=====
    // 每天自动训练意味着没人盯着：新模型必须**在同一批数据上**比当前启用版本更好才切换，
    // 否则只上传、留在 candidate 供人工晋级。容差由 REID_TRAIN_MIN_MAP_DELTA 控制（默认 0）。
    // 门禁必须「同口径比较」：
    //   metrics.mAP      可能是留一评估（全库互查）写的 0.692
    //   metrics.valMAP   是训练时「val 查 train」的 0.624
    // 两者差 0.07，混用会让好好的模型被误判成「退化」而拒绝上线（实测踩到）。
    // 所以训练侧一律记 val*，门禁只认 valMAP；没有 valMAP（老记录）就跳过门禁。
    const valMRank1 = metrics.rank1 != null ? Number(metrics.rank1) : null;
    const valMRank3 = metrics.rank3 != null ? Number(metrics.rank3) : null;
    const valMAP = metrics.mAP != null ? Number(metrics.mAP) : null;

    // ===== 质量门禁：与「当前正在启用的版本」在同一批数据上直接对比 =====
    //
    // 以前的判定靠「比较两份历史记录里的 mAP」，但那两份 mAP 来自不同批次的数据切分，
    // 根本不可比（实测 0.714 vs 0.681 全是噪声），只能用「口径不一致就跳过」糊过去，
    // 结果等于不做门禁、新模型一律上线。
    //
    // 现在改成：本次训练**同时**用当前线上模型的 onnx 在同一批 query / gallery 上打分，
    // 得到 baseline 指标，再和本次新模型逐项比较。这样无论历史记录怎么写，
    // 比较永远是同口径的。
    const baseline = metrics.baseline && !metrics.baseline.error ? metrics.baseline : null;
    const newMAP = valMAP;
    const baseMAP = baseline && baseline.mAP != null ? Number(baseline.mAP) : null;
    // 允许的退步容差：默认 0 → 必须「更好」才启用（用户要求：更好才切，差则仅上传）
    const gateDelta = Number(cfg.trainGateDelta || 0);

    const valCount = Number(metrics.evalCount || metrics.valItems || 0);
    const MIN_VAL = 10;

    let gatePassed = true;
    let gateReason = '';

    if (!valCount || valCount < MIN_VAL) {
      // 硬性前置：没有验证集绝不允许上线（曾出现 val=0、mAP=0 的模型被自动切上线）
      gatePassed = false;
      gateReason = `验证集样本不足（${valCount} < ${MIN_VAL}），无法评估质量，不切线上`;
      log.error(`质量门禁不通过：${gateReason}`);
    } else if (baseMAP == null) {
      // 拿不到当前线上模型的基准指标（首次部署 / 下载失败 / 结构不兼容）
      // → 宁可保守：只上传不启用，等人看一眼再手动切
      gatePassed = false;
      gateReason = metrics.baseline && metrics.baseline.error
        ? `无法评估当前线上模型，无法比较：${metrics.baseline.error}`
        : '没有可比较的线上基准模型（首次训练请用 bootstrap 或手动启用）';
      log.warn(`质量门禁不通过：${gateReason}`);
    } else if (newMAP != null && newMAP > baseMAP + gateDelta) {
      gateReason = `mAP ${baseMAP.toFixed(4)} → ${newMAP.toFixed(4)}（+${(newMAP - baseMAP).toFixed(4)}），优于当前版本`;
    } else {
      gatePassed = false;
      gateReason = `mAP ${baseMAP.toFixed(4)} → ${newMAP == null ? '-' : newMAP.toFixed(4)}`
        + `${newMAP != null ? `（${(newMAP - baseMAP) >= 0 ? '+' : ''}${(newMAP - baseMAP).toFixed(4)}）` : ''}`
        + `，未优于当前版本（要求 > ${gateDelta}），仅上传不启用`;
      log.warn(`质量门禁不通过：${gateReason}`);
    }

    const gateInfo = {
      passed: gatePassed,
      reason: gateReason,
      metric: 'mAP',
      standard: 'fixed-eval-split + blend(0.8*max+0.2*centroid)',
      newMAP: newMAP != null ? Number(newMAP.toFixed(6)) : null,
      baselineMAP: baseMAP != null ? Number(baseMAP.toFixed(6)) : null,
      delta: newMAP != null && baseMAP != null ? Number((newMAP - baseMAP).toFixed(6)) : null,
      minDelta: gateDelta,
      baselineVersion: (meta && meta.modelVersion) || '',
      evalCount: valCount,
      evalSplitFingerprint: ds.evalSplitFingerprint || '',
      baselineRank1: baseline && baseline.rank1 != null ? baseline.rank1 : null,
      baselineRank3: baseline && baseline.rank3 != null ? baseline.rank3 : null,
    };

    // 记录候选版本（同 version 已存在则更新，绝不允许出现两条同版本记录）
    const existing = await tcb.coll(COLLECTIONS.MODELS)
      .where({ kind: 'reid', version }).limit(1).get();
    const modelDoc = {
        kind: 'reid',
        version,
        fileId: fileID,
        sha256: modelSha256,
        dim: newDim,
        inputSize,
        mean: meta.mean,
        std: meta.std,
        metrics: {
          ...metrics,
          valRank1: valMRank1,
          valRank3: valMRank3,
          valMAP,
          evalMode: 'fixed',
          gate: gateInfo,
        },
        status: gatePassed ? 'active' : 'candidate',
        trainRunId: `run-${startedAt}`,
        datasetHash: ds.datasetHash,
        dataSignature: ds.dataSignature,
        createTime: now,
        updateTime: now,
    };
    if ((existing.data || []).length) {
      const prev = existing.data[0];
      await tcb.coll(COLLECTIONS.MODELS).doc(prev._id).update({ ...modelDoc, updateTime: now });
      log.warn(`版本 ${version} 已存在，已更新而非新增（正常不该发生，说明有并发训练）`);
    } else {
      await tcb.coll(COLLECTIONS.MODELS).add({ data: modelDoc });
    }

    if (gatePassed) {
      // ===== 蓝绿：只登记「待启用」，不立刻改 meta =====
      //
      // 早期做法是当场改 meta.modelVersion 并把 packFileId 清空，
      // 于是「训练完成」到「新 pack 建好」这 10 分钟里线上 search 抛 NOT_READY，
      // 每晚自动训练都等于每晚停服 10 分钟。
      // 现在线上继续用旧模型+旧 pack，等新索引就绪后由 indexer 一次性原子切换。
      await activation.setPending({
        version,
        modelFileId: fileID,
        modelSha256,
        dim: newDim,
        inputSize,
        detectorVersion: meta.detectorVersion,
        detectorFileId: meta.detectorFileId,
        detectorSha256: meta.detectorSha256,
        metrics: { ...metrics, valRank1: valMRank1, valRank3: valMRank3, valMAP, evalMode: 'fixed', gate: gateInfo },
        gate: gateInfo,
        fromVersion: (meta && meta.modelVersion) || '',
      });
      log.info(`质量门禁通过：${version} 已上传并排入启用队列（线上继续服务 ${meta.modelVersion}，无中断）`);
    } else {
      log.warn(`质量门禁未通过，仅上传不启用，新版本 ${version} 标记为 candidate：${gateReason}`);
    }

    // 记录训练 run
    try {
      await tcb.coll(COLLECTIONS.TRAIN_RUNS).add({
        data: {
          runId: `run-${startedAt}`,
          version,
          datasetHash: ds.datasetHash,
          dataSignature: ds.dataSignature,
          configKey,
          items: ds.items,
          cats: ds.cats,
          multiCatExcluded: ds.multiCatExcluded,
          config: { epochs, inputSize },
          metrics,
          gate: gateInfo,
          gpu: { index: gpuInfo.index, freeMb: gpuInfo.freeMb, util: gpuInfo.util },
          durationMs: Date.now() - startedAt,
          status: gatePassed ? 'done' : 'gated',
          createTime: now,
        },
      });
    } catch (e) { log.warn(`写 train_runs 失败: ${e.message}`); }

    await tcb.coll(COLLECTIONS.SYNC_STATE).doc('state').update({
      lastTrainAt: now,
      lastTrainVersion: version,
      lastTrainSignature: ds.dataSignature,
      updateTime: now,
    }).catch(() => {});

    if (gatePassed) {
      log.info(`训练完成: ${version}，接下来会自动重提全库特征并重建索引`);
    }
    return {
      version, modelFileId: fileID, modelSha256, metrics,
      datasetHash: ds.datasetHash, dataSignature: ds.dataSignature,
      gated: !gatePassed,
      // 门禁通过 = 已登记待启用（蓝绿），此时线上仍是旧版本
      pendingActivation: gatePassed,
      gateReason,
      gpu: gpuInfo.index, durationMs: Date.now() - startedAt,
    };
  } finally {
    gpu.releaseLock(cfg.lockFile);
  }
}

module.exports = {
  runTraining, prepareDataset, makeVersion, makeRunId, shortGitSha, killActiveTraining,
};
