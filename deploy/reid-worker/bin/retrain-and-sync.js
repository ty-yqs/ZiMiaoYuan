#!/usr/bin/env node
/**
 * retrain-and-sync.js — 一条命令：拉取最新数据 → 重新训练 → 全量重提特征 → 重建索引 → 同步上线
 *
 *   node bin/retrain-and-sync.js                 # 默认：有变化才训（数据/超参没变则跳过训练，只补齐索引）
 *   node bin/retrain-and-sync.js --force         # 强制重训（忽略「同一份数据已训过」）
 *   node bin/retrain-and-sync.js --skip-train    # 只同步数据与索引，不训练（补图后快速刷新检索）
 *   node bin/retrain-and-sync.js --eval          # 结束后跑留一评估并按结果校准阈值
 *   node bin/retrain-and-sync.js --keep-worker   # 不动常驻 Worker（默认会临时停掉，避免抢任务）
 *
 * 完整链路（每一步都写库，中途 Ctrl-C 也能被常驻 Worker 接手继续跑）：
 *   1. 停掉常驻 Worker（默认）——避免两个消费者抢同一批任务，让输出可预期
 *   2. 全量 diff：发现新照片 / 新猫 / 被删图 → 排 detect_photos
 *   3. 排空检测任务（YOLOv8n 检测 + 清洗，写 reid_photos）
 *   4. 对清洗通过的图提特征（ONNX CPU，写 reid_embeddings）
 *   5. 入队 train 并执行（自动挑最空闲 GPU；门禁不过则保留旧模型）
 *   6. 训练切了模型 → 全库按新模型重提特征（维度/权重都变了）
 *   7. 生成 pack.json.gz → 上传云存储 → 更新 reid_index_meta/active（线上 30 秒内生效）
 *   8. 可选：留一评估 + 阈值校准
 *   9. 重新拉起 Worker
 *
 * 注意：**不需要重新部署云函数**。模型/索引都存在云存储，云函数按 meta 里的 sha 动态加载，
 *       所以这一步的「同步腾讯云」= 上传模型与索引 + 切 meta 指针。
 */

const fs = require('fs');
const path = require('path');

const { loadConfig } = require('../lib/env');
const log = require('../lib/log');
const tcb = require('../lib/tcb');
const tasks = require('../lib/tasks');
const gallery = require('../lib/gallery');
const pipeline = require('../lib/pipeline');
const indexer = require('../lib/indexer');
const trainer = require('../lib/trainer');
const engineMod = require('../lib/engine');
const dataset = require('../lib/dataset');
const { createRunner, pendingCount } = require('../lib/runner');
const { cleanupQueries } = require('../lib/cleanup');
const { TASK_PRIORITY } = require('../lib/reid/config');

const cfg = loadConfig();
log.setLevel(cfg.logLevel);
const mainLog = log.create('pipeline');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const FORCE = has('--force');
const SKIP_TRAIN = has('--skip-train');
const DO_EVAL = has('--eval');
const KEEP_WORKER = has('--keep-worker');
const MAX_ROUNDS = 400;          // 排空任务的安全上限，防止死循环

const runner = createRunner({ cfg, engineMod, gallery, pipeline, indexer, trainer, tasks, cleanupQueries });

/** 调 run.sh 启停常驻 Worker（与它共用 pidfile，避免误杀同机其它 node 进程） */
function workerCtl(action) {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('bash', [path.join(__dirname, '..', 'run.sh'), action],
      { encoding: 'utf8', timeout: 120000 });
    return String(out || '').trim();
  } catch (e) {
    return `（run.sh ${action} 失败：${e.message}）`;
  }
}

function workerRunning() {
  const out = workerCtl('status');
  return /运行中/.test(out);
}

/**
 * 排空指定类型的任务
 * @returns {Promise<{processed:number, rounds:number}>}
 */
const failures = [];   // 全程收集失败，最后决定退出码

async function drain(types, label) {
  let processed = 0;
  let rounds = 0;
  let idleStreak = 0;

  while (rounds < MAX_ROUNDS) {
    rounds++;
    const task = await tasks.claimNext(`${cfg.workerId}-pipeline`, types);
    if (!task) {
      // 没有任务可认领：可能都在退避中（backoff），稍等一下再看
      const still = await pendingCount(tasks, types);
      if (still === 0) break;
      idleStreak++;
      if (idleStreak > 5) break;      // 连续 5 次拿不到 → 认为都在退避，交给常驻 Worker
      await new Promise(r => setTimeout(r, 3000));
      continue;
    }
    idleStreak = 0;

    if (!types.includes(task.type)) {
      await tasks.abandon(task, '不在本次流水线范围，归还');
      continue;
    }

    try {
      const res = await runner(task);
      await tasks.complete(task, res);
      processed++;
      void 0;
      const brief = JSON.stringify(res).slice(0, 160);
      mainLog.info(`[${label}] ${task.type} 完成 (${processed}) ${brief}`);
    } catch (err) {
      const outcome = await tasks.fail(task, err);
      failures.push({ type: task.type, message: String((err && err.message) || '').slice(0, 160), outcome });
      mainLog.warn(`[${label}] ${task.type} 失败(${outcome})：${err && err.message}`);
    }
  }
  return { processed, rounds };
}

/** 保证队列里存在待处理的检测/提特征任务（全量 diff 之后调用） */
async function ensureSyncQueue({ full }) {
  const meta = await engineMod.readMeta();
  if (!meta) throw new Error('reid_index_meta 不存在，先跑 bin/bootstrap.js 上传模型');
  const stats = await gallery.syncGallery(cfg, meta, { full });
  mainLog.info(`同步扫描：猫=${stats.cats} 期望图=${stats.desiredPhotos} 待检测=${stats.toDetect} 待提特征=${stats.toEmbed} 入队=${stats.enqueuedDetect}+${stats.enqueuedEmbed}`);
  return { meta, stats };
}

async function main() {
  const startedAt = Date.now();
  tcb.init(cfg);
  log.setLevel(cfg.logLevel === 'debug' ? 'debug' : 'info');

  mainLog.info('============ 开始：拉数据 → 训练 → 重建索引 → 同步腾讯云 ============');
  mainLog.info(`环境=${cfg.env} 数据目录=${cfg.dataDir} 强制重训=${FORCE} 跳过训练=${SKIP_TRAIN}`);

  // ---------- 1) 停 Worker ----------
  let needRestart = false;
  if (!KEEP_WORKER) {
    if (workerRunning()) {
      mainLog.info('临时停止常驻 Worker（避免抢任务）…');
      mainLog.info('  ' + workerCtl('stop'));
      needRestart = true;
    }
  } else {
    mainLog.warn('--keep-worker：Worker 仍在跑，可能与本次流水线抢任务（结果仍正确，只是输出不完整）');
  }

  try {
    // ---------- 2~4) 数据同步（检测 + 提特征）----------
    const before = await ensureSyncQueue({ full: true });
    const detect = await drain(['detect_photos', 'embed_photos'], '同步');
    mainLog.info(`数据同步完成：处理 ${detect.processed} 个任务`);

    // ---------- 5) 训练 ----------
    let trainResult = null;
    if (SKIP_TRAIN) {
      mainLog.info('--skip-train：跳过训练，仅同步数据与索引');
    } else {
      const set = await dataset.loadTrainingSetWithEvalSplit(cfg);
      const last = await dataset.lastTrainedSignature();
      const meta = await engineMod.readMeta();
      const configKey = dataset.trainingConfigKey(cfg, meta);
      const dataChanged = !last || last.signature !== set.signature;
      const configChanged = !last || (last.configKey || '') !== configKey;

      if (!FORCE && !dataChanged && !configChanged) {
        mainLog.info(`训练跳过：数据与超参都没变（数据 ${set.signature.slice(0, 12)} / 超参 ${configKey}）。要强制重训加 --force`);
      } else {
        const why = FORCE ? '--force' : (dataChanged && configChanged ? '数据+超参都变了' : dataChanged ? '有新数据' : '超参变了');
        mainLog.info(`开始训练（${why}）：${set.items} 张 / ${set.cats} 只猫，已排除多猫图 ${set.multiCatExcluded} 张`);
        const enq = await tasks.enqueue({ type: 'train', payload: { force: FORCE, configKey, by: 'retrain-and-sync' } });
        await drain(['train'], '训练');
        trainResult = { enqueued: enq.taskId };
      }
    }

    // ---------- 6~7) 新模型 → 全库重提特征 → 重建索引 ----------
    // 训练切了模型后 modelVersion 变了，所有向量都要按新模型重算；
    // 门禁没过则 meta 没变，这一步只是确保索引是最新的。
    const after = await ensureSyncQueue({ full: false });
    mainLog.info(`重提特征：待处理 ${after.stats.toDetect} 检测 + ${after.stats.toEmbed} 提特征`);
    const emb = await drain(['detect_photos', 'embed_photos'], '重提特征');
    mainLog.info(`重提特征完成：处理 ${emb.processed} 个任务`);

    // 强制把索引重建一次，确保发布的是最新完整索引
    // dedupe：前面 detect/embed 很可能已经排过 build_index，别重复建两次（每次要 9s+9MB 上传）
    await tasks.enqueue({ type: 'build_index', payload: { reason: 'retrain-and-sync' }, priority: TASK_PRIORITY.build_index, dedupe: true });
    await drain(['build_index'], '索引');

    // ---------- 8) 可选评估 ----------
    let evalOut = null;
    if (DO_EVAL) {
      mainLog.info('跑留一评估并按结果校准阈值…');
      const { execFileSync } = require('child_process');
      const out = execFileSync(process.execPath,
        [path.join(__dirname, '..', '..', 'reid', 'scripts', 'eval-offline.js'), '--apply-thresholds'],
        { encoding: 'utf8', timeout: 600000 });
      evalOut = String(out).split('\n').filter(l => /Rank-1|Rank-3|mAP|已写回/.test(l)).join(' | ');
      mainLog.info('评估：' + evalOut);
    }

    // ---------- 汇总 ----------
    const finalMeta = await engineMod.readMeta();
    const photos = await tcb.coll('reid_photos').count().catch(() => ({ total: 0 }));
    const embeddings = await tcb.coll('reid_embeddings').count().catch(() => ({ total: 0 }));
    const activeEmb = await tcb.coll('reid_embeddings').where({ active: true }).count().catch(() => ({ total: 0 }));
    const dur = ((Date.now() - startedAt) / 1000).toFixed(1);

    console.log('');
    console.log('================ 完成 ================');
    console.log(`耗时        : ${dur}s`);
    console.log(`模型版本    : ${finalMeta ? finalMeta.modelVersion : '-'}`);
    console.log(`检测器      : ${finalMeta ? finalMeta.detectorVersion : '-'}`);
    console.log(`索引        : ${finalMeta && finalMeta.packFileId ? '已发布' : '未发布'}  ${finalMeta ? finalMeta.catCount + ' 猫 / ' + finalMeta.photoCount + ' 图' : ''}`);
    console.log(`阈值        : tauAbs=${finalMeta && finalMeta.tauAbs} tauMargin=${finalMeta && finalMeta.tauMargin} tauHigh=${finalMeta && finalMeta.tauHigh}`);
    console.log(`数据量      : reid_photos ${photos.total} 条 / 向量 ${activeEmb.total} 条 active（历史累计 ${embeddings.total} 条）`);
    if (evalOut) console.log(`评估        : ${evalOut}`);
    console.log('线上生效    : 云函数按 sha 加载，meta 更新后约 30 秒内生效；无需重新部署云函数');
    if (failures.length) {
      console.log(`失败任务    : ${failures.length} 个（已回队或判死，详见上方 WARN）`);
      for (const f of failures.slice(0, 5)) console.log(`  - ${f.type} [${f.outcome}] ${f.message}`);
    }
    console.log('======================================');
    if (failures.length && finalMeta && !finalMeta.packFileId) {
      console.log('⚠ 注意：索引未发布（packFileId 为空），此刻线上识猫不可用，请重跑本命令补齐。');
    }
  } finally {
    if (needRestart) {
      mainLog.info('重新拉起常驻 Worker…');
      mainLog.info('  ' + workerCtl('start'));
    }
  }

  process.exit(failures.length ? 2 : 0);
}

main().catch((err) => {
  console.error('[retrain-and-sync] 失败:', err && err.stack ? err.stack : err);
  // 失败也要把 Worker 拉回来，别让它一直停着
  if (!KEEP_WORKER) {
    try {
      if (!workerRunning()) workerCtl('start');
    } catch (e) { /* ignore */ }
  }
  process.exit(1);
});
