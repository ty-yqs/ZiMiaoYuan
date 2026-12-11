/**
 * 定期清理（被 Worker 主循环与 CLI 共用）
 *
 * 抽成独立模块的原因：原来实现只写在 index.js 里，而 run-one.js / retrain-and-sync.js
 * 创建 runner 时没有注入它，于是 cleanup 任务被标成 done 却什么都没做——
 * 过期查询日志和对应云存储图片就无限增长。
 */

const tcb = require('./tcb');
const log = require('./log')('cleanup');
const { COLLECTIONS } = require('./reid/config');

/**
 * 清理过期查询日志 + 对应查询图
 *
 * 图片必须一起删：识猫每次上传一张 reid/queries/*.jpg，
 * 只删日志不删文件的话云存储会一直涨（而这个目录里的图没有任何其他地方会引用）。
 * @returns {Promise<{deleted:number, filesDeleted:number}>}
 */
async function cleanupQueries() {
  const db = tcb.getDB();
  const _ = db.command;
  let deleted = 0;
  const fileIds = [];

  for (let i = 0; i < 20; i++) {
    const res = await db.collection(COLLECTIONS.QUERIES)
      .where({ expireAt: _.lt(new Date()) }).limit(100).get();
    const rows = res.data || [];
    if (!rows.length) break;
    for (const r of rows) {
      try {
        if (r.imageFileId) fileIds.push(r.imageFileId);
        await db.collection(COLLECTIONS.QUERIES).doc(r._id).remove();
        deleted++;
      } catch (e) { /* ignore */ }
    }
    if (rows.length < 100) break;
  }

  // 删云存储文件（每批 50 个）；失败不影响日志清理结果
  let filesDeleted = 0;
  const app = tcb.getApp();
  for (let i = 0; i < fileIds.length; i += 50) {
    const chunk = fileIds.slice(i, i + 50);
    try {
      await app.deleteFile({ fileList: chunk });
      filesDeleted += chunk.length;
    } catch (e) {
      log.warn(`删除查询图失败（${chunk.length} 个）: ${e.message}`);
    }
  }

  if (deleted) log.info(`清理过期查询日志 ${deleted} 条、查询图 ${filesDeleted} 张`);
  return { deleted, filesDeleted };
}

module.exports = { cleanupQueries };
