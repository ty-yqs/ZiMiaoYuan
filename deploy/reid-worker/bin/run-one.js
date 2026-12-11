#!/usr/bin/env node
/**
 * run-one.js — 手动跑一个任务（调试 / 一次性回填用）
 *
 *   node bin/run-one.js                 # 认领并执行一个待办任务
 *   node bin/run-one.js --type embed_photos
 *   node bin/run-one.js --drain         # 一直跑到队列空
 *   node bin/run-one.js --reset         # 把所有 running 任务强制回 pending（处理卡死）
 *   node bin/run-one.js --status        # 只打印任务分布
 *
 * 注意：和常驻 Worker 抢任务是安全的——走的是同一套原子认领。
 */

const { loadConfig } = require('../lib/env');
const log = require('../lib/log');
const tcb = require('../lib/tcb');
const tasks = require('../lib/tasks');
const gallery = require('../lib/gallery');
const pipeline = require('../lib/pipeline');
const indexer = require('../lib/indexer');
const trainer = require('../lib/trainer');
const engineMod = require('../lib/engine');
const { COLLECTIONS, TASK_TYPES } = require('../lib/reid/config');

const cfg = loadConfig();
log.setLevel(cfg.logLevel === 'info' ? 'info' : cfg.logLevel);
const mainLog = log.create('run-one');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

async function printStatus() {
  const db = tcb.getDB();
  const rows = [];
  for (const st of ['pending', 'running', 'done', 'failed']) {
    const r = await db.collection(COLLECTIONS.TASKS).where({ status: st }).count();
    rows.push(`${st}=${r.total}`);
  }
  console.log('任务分布:', rows.join(' '));
}

async function resetRunning() {
  const db = tcb.getDB();
  const _ = db.command;
  const res = await db.collection(COLLECTIONS.TASKS)
    .where({ status: 'running' }).update({
      status: 'pending',
      progress: 0,
      attempts: 0,
      reapCount: 0,
      leaseToken: '',
      leaseUntil: null,
      notBefore: new Date(0),
      updateTime: new Date(),
    });
  console.log('已重置 running 任务:', JSON.stringify(res));
}

async function runOnce(typeFilter) {
  const task = await tasks.claimNext(`${cfg.workerId}-manual`);
  if (!task) return false;
  if (typeFilter && task.type !== typeFilter) {
    await tasks.abandon(task, '类型不符，归还');
    return false;
  }

  mainLog.info(`执行 ${task.type} ${task._id}`);
  const metaInfo = await engineMod.getEngine(cfg);
  const meta = metaInfo.meta;
  if (!meta) throw new Error('meta 未初始化，先跑 bin/bootstrap.js');

  const progress = (p) => tasks.reportProgress(task, p * 100).catch(() => {});

  let result;
  switch (task.type) {
    case 'detect_photos': {
      const items = (task.payload && task.payload.items) || await gallery.nextDetectBatch(cfg, meta, cfg.detectBatch);
      result = await pipeline.detectPhotos(cfg, meta, items, metaInfo.engine, progress);
      await tasks.enqueue({ type: 'build_index', payload: { reason: 'detect' }, dedupe: true });
      break;
    }
    case 'embed_photos': {
      const items = (task.payload && task.payload.items) || await gallery.nextEmbedBatch(cfg, meta, cfg.embedBatch);
      result = await pipeline.embedPhotos(cfg, meta, items, metaInfo.engine, progress);
      await tasks.enqueue({ type: 'build_index', payload: { reason: 'embed' }, dedupe: true });
      break;
    }
    case 'build_index':
      result = await indexer.buildAndPublish(cfg, meta);
      break;
    case 'train':
      result = await trainer.runTraining(cfg, meta, progress, {
        force: !!(task.payload && task.payload.force),
        expectConfigKey: (task.payload && task.payload.configKey) || '',
      });
      break;
    default:
      throw new Error(`run-one 不支持的任务类型: ${task.type}`);
  }

  await tasks.complete(task, result);
  mainLog.info(`完成 ${task.type}: ${JSON.stringify(result).slice(0, 400)}`);
  return true;
}

async function main() {
  tcb.init(cfg);

  if (process.argv.includes('--status')) { await printStatus(); process.exit(0); }
  if (process.argv.includes('--reset')) { await resetRunning(); await printStatus(); process.exit(0); }

  const type = typeof arg('type') === 'string' ? arg('type') : '';
  if (type && !TASK_TYPES.includes(type)) {
    console.error(`未知任务类型: ${type}，可选 ${TASK_TYPES.join('/')}`);
    process.exit(2);
  }

  // --enqueue train|detect_photos|embed_photos|build_index：只入队不执行
  const enq = arg('enqueue', '');
  if (typeof enq === 'string' && enq) {
    const { TASK_PRIORITY } = require('../lib/reid/config');
    const res = await tasks.enqueue({ type: enq, payload: { by: 'run-one' }, priority: TASK_PRIORITY[enq] });
    console.log('已入队:', enq, JSON.stringify(res));
    await printStatus();
    process.exit(0);
  }

  const drain = process.argv.includes('--drain');
  let done = 0;
  do {
    let worked = false;
    try {
      worked = await runOnce(type);
    } catch (e) {
      mainLog.error(`执行失败: ${e && e.stack ? e.stack : e}`);
      await printStatus();
      process.exit(1);
    }
    if (worked) done++;
    if (!drain) break;
  } while (done < 200);

  await printStatus();
  console.log(`本次执行 ${done} 个任务`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
