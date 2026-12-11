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

    switch (task.type) {
      case 'detect_photos': {
        const items = (task.payload && task.payload.items) || await gallery.nextDetectBatch(cfg, meta, cfg.detectBatch);
        if (!items.length) return { skipped: true, reason: '没有待检测照片' };
        const forceRedetect = !!(task.payload && task.payload.redetect);
        const res = await pipeline.detectPhotos(cfg, meta, items, metaInfo.engine, progress, { force: forceRedetect });

        // 有新 OK 图 → 排索引重建；还有待检测的图 → 继续排下一批
        await tasks.enqueue({ type: 'build_index', payload: { reason: 'detect' }, dedupe: true });
        if (res.ok > 0) {
          const next = await gallery.nextDetectBatch(cfg, meta, cfg.detectBatch);
          if (next.length) await tasks.enqueue({ type: 'detect_photos', payload: { items: next } });
        }
        return res;
      }

      case 'embed_photos': {
        const items = (task.payload && task.payload.items) || await gallery.nextEmbedBatch(cfg, meta, cfg.embedBatch);
        if (!items.length) return { skipped: true, reason: '没有待提特征照片' };
        const res = await pipeline.embedPhotos(cfg, meta, items, metaInfo.engine, progress);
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
        // 门禁未通过时没有切换模型，重建索引没有意义（还会把旧模型的索引重发一遍）
        if (res && res.gated) return res;
        await tasks.enqueue({ type: 'build_index', payload: { reason: 'retrain' }, dedupe: true });
        return res;
      }

      case 'cleanup': {
        if (!deps.cleanupQueries) return { skipped: true, reason: 'cleanup 未注入' };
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
