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

const { createRunner } = require('../lib/runner');
const { cleanupQueries } = require('../lib/cleanup');

const runTask = createRunner({
  cfg, engineMod, gallery, pipeline, indexer, trainer, tasks, cleanupQueries,
});

async function runOnce(typeFilter) {
  const task = await tasks.claimNext(`${cfg.workerId}-manual`);
  if (!task) return false;
  if (typeFilter && task.type !== typeFilter) {
    await tasks.abandon(task, '类型不符，归还');
    return false;
  }

  mainLog.info(`执行 ${task.type} ${task._id}`);
  try {
    const result = await runTask(task);
    await tasks.complete(task, result);
    mainLog.info(`完成 ${task.type}: ${JSON.stringify(result).slice(0, 400)}`);
  } catch (err) {
    await tasks.fail(task, err);
    throw err;
  }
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
  let emptyStreak = 0;
  do {
    let worked = false;
    try {
      worked = await runOnce(type);
    } catch (e) {
      mainLog.error(`执行失败: ${e && e.stack ? e.stack : e}`);
      await printStatus();
      process.exit(1);
    }
    if (worked) { done++; emptyStreak = 0; continue; }
    // 队列空时必须退出：早期 `do..while(done<200)` 在 runOnce 恒返回 false 时
    // 会零延迟无限循环、反复打云数据库（且 --type 不匹配时永远空转）。
    if (!drain) break;
    emptyStreak++;
    if (emptyStreak >= 3) {
      mainLog.info('队列已空，结束 drain');
      break;
    }
    await new Promise(r => setTimeout(r, 3000));
  } while (done < 500);

  await printStatus();
  console.log(`本次执行 ${done} 个任务`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
