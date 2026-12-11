/**
 * 任务执行器（唯一真源）
 *
 * 为什么抽出来：Worker 主循环（index.js）和命令行工具（bin/run-one.js、bin/retrain-and-sync.js）
 * 都要执行同一批任务类型。之前 run-one 里有一份**复制**的实现，改了一边忘了另一边就会出现
 * 「Worker 这么跑、手动这么跑」两套语义——这类不同步最难查，所以统一到这里。
 *
 * 只负责「执行单个任务」；认领/心跳/完成/失败仍由 lib/tasks.js 管。
 */

const { RetryLater } = require('./gpu');
const activation = require('./activation');
const log = require('./log')('runner');
const { COLLECTIONS } = require('./reid/config');

/**
 * @param {object} deps 依赖注入（避免循环依赖 & 便于测试）
 * @param {object} deps.cfg
 * @param {object} deps.engineMod   lib/engine
 * @param {object} deps.gallery     lib/gallery
 * @param {object} deps.pipeline    lib/pipeline
 * @param {object} deps.indexer     lib/indexer
 * @param {object} deps.trainer     lib/trainer
 * @param {object} deps.tasks       lib/tasks
 * @param {Function} [deps.cleanupQueries]
 * @returns {(task: object) => Promise<object>}
 */
function createRunner(deps) {
  const { cfg, engineMod, gallery, pipeline, indexer, trainer, tasks } = deps;

  return async function runTask(task) {
    const metaInfo = await engineMod.getEngine(cfg);
    const meta = metaInfo.meta;
    if (!meta) throw new RetryLater('reid_index_meta 还没有模型信息，先上传模型', 120000);

    const progress = (p) => tasks.reportProgress(task, p * 100).catch(() => {});

    // 检测/提特征必须按「目标模型版本」算：
    // 训练产出更好模型后，它先进入 pending（线上仍用旧模型服务），
    // 这里要算的是 pending 版本的向量，才能建出可切换的新 pack。
    // build_index 自己会再解析一次目标（它还要做原子切换）。
    const target = await activation.resolveTarget(meta);
    const workMeta = target.meta;

    switch (task.type) {
      case 'detect_photos': {
        const items = (task.payload && task.payload.items)
          || await gallery.nextDetectBatch(cfg, workMeta, cfg.detectBatch);
        if (!items.length) return { skipped: true, reason: '没有待检测照片' };
        const forceRedetect = !!(task.payload && task.payload.redetect);
        const res = await pipeline.detectPhotos(cfg, workMeta, items, metaInfo.engine, progress, { force: forceRedetect });

        // 只有真的产出了新的可用框才需要重建索引（全 skipped 时重建纯属浪费）
        if (res.ok > 0) {
          await tasks.enqueue({ type: 'build_index', payload: { reason: 'detect' }, dedupe: true });
        }
        if (res.ok > 0) {
          const next = await gallery.nextDetectBatch(cfg, meta, cfg.detectBatch);
          if (next.length) await tasks.enqueue({ type: 'detect_photos', payload: { items: next } });
        }
        return res;
      }

      case 'embed_photos': {
        const items = (task.payload && task.payload.items)
          || await gallery.nextEmbedBatch(cfg, workMeta, cfg.embedBatch);
        if (!items.length) return { skipped: true, reason: '没有待提特征照片' };
        // payload 里带的是「后台刚改过的框」，必须用它而不是库里旧的 box。
        // pipeline.embedPhotos 以 item.box 为准，所以这里做一次规范化。
        for (const it of items) {
          if (it && it.box && (!Array.isArray(it.box) || it.box.length !== 4)) {
            log.warn(`忽略非法 box（${JSON.stringify(it.box)}），改为查询当前记录`);
            delete it.box;
          }
        }
        const res = await pipeline.embedPhotos(cfg, workMeta, items, metaInfo.engine, progress);
        if (res.added > 0) {
          await tasks.enqueue({ type: 'build_index', payload: { reason: 'embed' }, dedupe: true });
          const next = await gallery.nextEmbedBatch(cfg, meta, cfg.embedBatch);
          if (next.length) {
            await tasks.enqueue({
              type: 'embed_photos',
              payload: { items: next.map(x => ({ catId: x.catId, fileId: x.fileId, box: x.box })) },
            });
          }
        }
        return res;
      }

      case 'build_index': {
        // 用最新的 meta（训练会改 modelVersion），避免拿旧 meta 建出过时索引
        const metaFresh = await engineMod.readMeta();
        return indexer.buildAndPublish(cfg, metaFresh || meta);
      }

      case 'train': {
        const res = await trainer.runTraining(cfg, meta, progress, {
          force: !!(task.payload && task.payload.force),
          expectConfigKey: (task.payload && task.payload.configKey) || '',
        });
        // 门禁未通过：没有待启用模型，重建索引没有意义（还会把旧索引重发一遍）
        if (res && res.gated) return res;
        // 同一份数据已训过（复用旧版本）：也不需要重建
        if (res && res.skipped) return res;
        // 有 pending（更好模型）→ 立刻按新版本排提特征，避免等下一轮扫描
        if (res && res.pendingActivation) {
          const stats = await gallery.syncGallery(cfg, workMeta, {});
          log.info(`待启用版本 ${res.version} 已排入提特征队列：待检测 ${stats.toDetect} / 待提特征 ${stats.toEmbed}`);
        }
        await tasks.enqueue({ type: 'build_index', payload: { reason: 'retrain' }, dedupe: true });
        return res;
      }

      case 'sync_gallery': {
        // 后台「立即同步」按钮：全量 diff 一次（force=忽略检测器版本缓存，full=全量）
        const stats = await gallery.syncGallery(cfg, workMeta, { full: !!(task.payload && task.payload.full) });
        return { ...stats, forced: !!(task.payload && task.payload.force) };
      }

      case 'cleanup': {
        // 未注入时必须明确失败：以前返回 skipped 但调用方照样 complete()，
        // 任务被标成 done 却什么都没清，过期查询日志无限增长。
        if (!deps.cleanupQueries) throw new Error('cleanup 任务未注入 cleanupQueries 实现');
        return deps.cleanupQueries();
      }

      default:
        throw new Error(`未知任务类型: ${task.type}`);
    }
  };
}

/** 队列里是否还有指定类型的待办 */
async function pendingCount(tasks, types) {
  const db = require('./tcb').getDB();
  const _ = db.command;
  const res = await db.collection(COLLECTIONS.TASKS)
    .where({ status: _.in(['pending', 'running']), type: _.in(types) })
    .count().catch(() => ({ total: 0 }));
  return Number(res.total || 0);
}

module.exports = { createRunner, pendingCount };
