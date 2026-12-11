#!/usr/bin/env node
/**
 * status.js — 一行命令看 Re-ID 当前状态（模型/索引/队列/清洗/Worker）
 *
 *   node bin/status.js
 */
const { loadConfig } = require('../lib/env');
const tcb = require('../lib/tcb');
const { COLLECTIONS, META_ID, QUALITY } = require('../lib/reid/config');

async function count(where) {
  try {
    const r = await tcb.coll(COLLECTIONS.PHOTOS).where(where).count();
    return Number(r.total || 0);
  } catch (e) { return 0; }
}

async function main() {
  const cfg = loadConfig();
  tcb.init(cfg);
  const db = tcb.getDB();

  let meta = null;
  try { meta = (await db.collection(COLLECTIONS.META).doc(META_ID).get()).data; } catch (e) { /* none */ }

  console.log('=== Re-ID 状态 ===');
  if (!meta) {
    console.log('meta: 未初始化（先跑 bin/bootstrap.js）');
  } else {
    console.log(`模型      : ${meta.modelVersion}  dim=${meta.dim}  输入=${meta.inputSize}px`);
    console.log(`检测器    : ${meta.detectorVersion}  ${meta.detectorFormat}  ${meta.detectorInputSize}px`);
    console.log(`索引      : ${meta.packFileId ? '已发布' : '待构建'}  猫=${meta.catCount || 0} 图=${meta.photoCount || 0}`);
    console.log(`阈值      : tauAbs=${meta.tauAbs} tauMargin=${meta.tauMargin} tauHigh=${meta.tauHigh}`);
  }

  const [photos, ok, multi, noCat, ambiguous, embeddings] = await Promise.all([
    db.collection(COLLECTIONS.PHOTOS).count().catch(() => ({ total: 0 })),
    count({ quality: QUALITY.OK }),
    count({ quality: QUALITY.MULTI_CAT }),
    count({ quality: QUALITY.NO_CAT }),
    count({ quality: QUALITY.AMBIGUOUS }),
    db.collection(COLLECTIONS.EMBEDDINGS).where({ active: true }).count().catch(() => ({ total: 0 })),
  ]);
  console.log(`清洗      : 总=${photos.total} ok=${ok} multi=${multi} no_cat=${noCat} ambiguous=${ambiguous}`);
  console.log(`向量      : ${embeddings.total} 条 active`);

  const taskAgg = {};
  for (const st of ['pending', 'running', 'done', 'failed']) {
    const r = await db.collection(COLLECTIONS.TASKS).where({ status: st }).count().catch(() => ({ total: 0 }));
    taskAgg[st] = Number(r.total || 0);
  }
  console.log(`任务      : pending=${taskAgg.pending} running=${taskAgg.running} done=${taskAgg.done} failed=${taskAgg.failed}`);

  try {
    const w = await db.collection(COLLECTIONS.WORKERS).orderBy('lastSeen', 'desc').limit(5).get();
    for (const x of w.data || []) {
      const online = x.lastSeen && (Date.now() - new Date(x.lastSeen).getTime() < 120000);
      console.log(`worker    : ${x._id} ${online ? '在线' : '离线'}  模型=${x.modelVersion || '-'} 队列=${x.queueDepth || 0} 最后心跳=${x.lastSeen || '-'}`);
    }
  } catch (e) { /* none */ }

  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
