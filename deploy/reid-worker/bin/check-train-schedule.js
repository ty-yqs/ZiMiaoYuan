#!/usr/bin/env node
/**
 * check-train-schedule.js — 查看/演练「每日 00:30 自动训练」的判定逻辑
 *
 *   node bin/check-train-schedule.js            # 看当前状态与配置（不发任何写操作）
 *   node bin/check-train-schedule.js --dry-run  # 只算指纹与差异，不占位、不入队
 *   node bin/check-train-schedule.js --run-now  # 立刻走一遍真实判定（相当于把此刻当成 00:30）
 *
 * 说明：Worker 常驻时会自己每天做一次同样的检查，这个脚本用于运维排查与手工演练。
 */

const { loadConfig } = require('../lib/env');
const log = require('../lib/log');
const tcb = require('../lib/tcb');
const tasks = require('../lib/tasks');
const dataset = require('../lib/dataset');
const engineMod = require('../lib/engine');
const schedule = require('../lib/schedule');
const { COLLECTIONS, SYNC_STATE_ID } = require('../lib/reid/config');

const cfg = loadConfig();
log.setLevel('info');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

async function main() {
  tcb.init(cfg);

  const sched = schedule.parseSchedule(cfg.trainSchedule);
  const now = new Date();
  const triggerAt = schedule.todayTriggerAt(now, sched);
  const state = await schedule.readSyncState();

  console.log('================ 每日自动训练状态 ================');
  console.log(`当前时间      : ${now.toLocaleString('zh-CN', { hour12: false })}（服务器本地时区）`);
  console.log(`自动训练      : ${cfg.trainAutoEnabled ? '开启' : '关闭'}（REID_TRAIN_AUTO）`);
  console.log(`每日触发时刻  : ${sched.text}（今天 ${triggerAt.toLocaleString('zh-CN', { hour12: false })}）`);
  console.log(`今天是否已检查: ${state.trainCheckDay === schedule.localDay(now) ? '是' : '否'}（记于 ${state.trainCheckDay || '-'}）`);
  console.log(`质量门禁      : 新模型 val mAP 低于上一版超过 ${cfg.trainGateDelta} 就只存 candidate，不切线上`);
  console.log(`上次训练      : ${state.lastTrainVersion || '-'} @ ${state.lastTrainAt ? new Date(state.lastTrainAt).toLocaleString('zh-CN', { hour12: false }) : '-'}`);

  const pending = await schedule.hasPendingTrainTask();
  console.log(`训练任务      : ${pending ? '有排队/执行中' : '无'}`);
  console.log('');

  console.log('================ 判定依据对照 ================');
  const meta = await engineMod.readMeta();
  const set = await dataset.loadTrainingSetWithEvalSplit(cfg);
  const last = await dataset.lastTrainedSignature();
  const configKey = dataset.trainingConfigKey(cfg, meta);

  console.log(`当前可用数据  : ${set.items} 张 / ${set.cats} 只猫（已排除多猫图 ${set.multiCatExcluded} 张）`);
  console.log('');
  console.log(`当前数据指纹  : ${set.signature.slice(0, 16)}`);
  console.log(`上次数据指纹  : ${last ? String(last.signature).slice(0, 16) + `（${last.version}，状态 ${last.status}）` : '（无记录）'}`);
  const dataChanged = !last || last.signature !== set.signature;
  console.log(`  → 数据      : ${dataChanged ? '有变化' : '无变化'}`);
  console.log('');
  console.log(`当前超参指纹  : ${configKey}`);
  console.log(`上次超参指纹  : ${last && last.configKey ? last.configKey : '（无记录）'}`);
  const configChanged = !last || (last.configKey || '') !== configKey;
  console.log(`  → 超参      : ${configChanged ? '有变化' : '无变化'}`);
  console.log('');
  console.log(`结论          : ${(dataChanged || configChanged) ? '会训练新版本' : '跳过（数据与超参都没变）'}`);
  console.log('');

  if (process.argv.includes('--dry-run')) {
    console.log('（--dry-run：只展示，不占位、不入队）');
    process.exit(0);
  }

  if (process.argv.includes('--run-now')) {
    console.log('================ 立即执行一次判定 ================');
    // 把「今天已检查过」的占位清掉，让判定逻辑真的跑一遍
    try {
      await tcb.coll(COLLECTIONS.SYNC_STATE).doc(SYNC_STATE_ID).update({ trainCheckDay: '' });
    } catch (e) { /* ignore */ }
    const res = await schedule.maybeRunDailyTrainCheck(cfg, tasks);
    console.log('判定结果:', JSON.stringify(res, null, 1));
    process.exit(0);
  }

  const queue = await tasks.queueDepth().catch(() => ({ pending: 0 }));
  console.log(`当前队列      : pending=${queue.pending}`);
  console.log('提示：想看「如果现在是 00:30 会怎样」，用 --run-now；只想看不写用 --dry-run。');
  process.exit(0);
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
