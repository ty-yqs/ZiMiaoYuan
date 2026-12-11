/**
 * 固定留出评估集（fixed eval split）
 *
 * 解决什么问题：训练用 `train.py` 里的 `split_items()` **每次按 20% 随机切分**（seed 固定但数据变了
 * 划分就变），所以「上一版的 val mAP」和「这一版的 val mAP」根本不在同一批照片上比。
 * 实测：331 张时 val mAP 0.7141、335 张时 0.681，看着是退步，其实 val 只有 58 张、
 * 标准误 0.06，两版差值 z=0.39 —— 统计上完全无法区分。用这种指标做质量门禁，
 * 等于让随机数决定「哪个模型上线」。
 *
 * 做法：把「评估用照片」固化成一个持久清单（存云数据库 + 本地文件双份）：
 *   1. 每只猫挑 1–2 张作为 query：**永不进入训练**，但**必须进入检索库**
 *   2. 清单一旦生成就不再变（只允许新增猫时追加），保证跨版本可比
 *   3. 训练时把这些照片从训练集里剔除
 *   4. 评估时 gallery 排除这些照片（模拟「没见过这张」，测泛化）
 *
 * 存储：集合 `reid_eval_split`，单文档 `active`：
 *   { version, createdAt, photoIds: [...], byCat: { catId: [fileId, ...] }, items, cats }
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { COLLECTIONS } = require('./reid/config');
const tcb = require('./tcb');
const log = require('./log')('evalsplit');

const SPLIT_ID = 'active';
const COLLECTION = 'reid_eval_split';

/** 每只猫留几张做评估：1–2 张（太少没统计意义，太多训练数据不够） */
const PER_CAT_MIN = 1;
const PER_CAT_MAX = 2;

/**
 * 选样策略：按 sha1(catId|fileId) 排序取前 k 张
 *
 * 为什么不用「按时间取最早 N 张」：实测发现这样选出来的评估照片系统性偏难——
 * 中位拍摄日期比训练集早 3 周、猫在画面里的框面积明显更小（0.113 vs 0.130），
 * 也就是「早期、远、画面小」的样本。用它算出的指标（Rank-1 21%）会**低估**线上真实表现，
 * 而且随着时间推移越来越不具代表性。
 *
 * 用哈希排序的好处：① 对照片新旧/质量完全随机，具有代表性；② 完全确定，
 * 同一批数据永远选出同一批照片，跨版本可比；③ 不依赖随机数种子，加新图也不会打乱老猫的选择。
 */
function pickByHash(list, k) {
  return [...list]
    .sort((a, b) => sha1(`${a.catId}|${a.fileId}`).localeCompare(sha1(`${b.catId}|${b.fileId}`)))
    .slice(0, k);
}

function sha1(s) { return crypto.createHash('sha1').update(s).digest('hex'); }

/** 确保集合存在（首次运行自动建；已存在则忽略） */
async function ensureCollection() {
  try {
    const db = tcb.getDB();
    if (typeof db.createCollection === 'function') await db.createCollection(COLLECTION);
  } catch (e) {
    // 已存在或权限不足，忽略
  }
}

/** 读取已固化的评估集（没有则返回 null） */
async function loadSplit() {
  try {
    const res = await tcb.coll(COLLECTION).doc(SPLIT_ID).get();
    const d = res.data;
    if (!d || !Array.isArray(d.items)) return null;
    return d;
  } catch (e) {
    return null;
  }
}

/**
 * 创建评估集（只在不存在时创建；已存在就直接返回，保证跨版本可比）
 *
 * 选择规则：
 *   - 只从「有 ok 检测记录」的照片里选（否则评估跑不了）
 *   - 每只猫按 sha1(catId|fileId) 排序取前 1–2 张（随机但确定，具代表性、跨版本可比）
 *   - 每只猫至少留 1 张在训练集：若某猫只有 1 张可用，就**不选它**（否则它无法训练）
 */
async function ensureSplit({ force = false } = {}) {
  if (!force) {
    const existed = await loadSplit();
    if (existed) return { split: existed, created: false };
  }

  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {},
    { fields: { catId: true, fileId: true, box: true, quality: true, reviewStatus: true, catCount: true } });

  const usable = rows.filter(r => r.box
    && Number(r.catCount || 0) <= 1
    && r.reviewStatus !== 'excluded'
    && (r.quality === 'ok' || r.reviewStatus === 'approved' || r.reviewStatus === 'provisional'));

  const byCat = new Map();
  for (const r of usable) {
    if (!byCat.has(r.catId)) byCat.set(r.catId, []);
    byCat.get(r.catId).push(r);
  }

  const items = [];
  const picks = {};
  for (const [catId, list] of byCat) {
    // 至少留 2 张才能「1 张评估 + 1 张训练」
    if (list.length < 2) continue;
    const k = Math.min(PER_CAT_MAX, Math.max(PER_CAT_MIN, Math.floor(list.length * 0.2)));
    // 不能把整只猫都抽走：至少给它留 1 张
    const take = Math.min(k, list.length - 1);
    if (take <= 0) continue;
    picks[catId] = pickByHash(list, take).map(r => r.fileId);
    for (const f of picks[catId]) items.push({ catId, fileId: f });
  }

  if (!items.length) {
    log.warn('可用于评估的照片不足，评估集未生成');
    return { split: null, created: false, reason: 'no_data' };
  }

  const doc = {
    _id: SPLIT_ID,
    version: 1,
    createdAt: new Date(),
    strategy: 'per-cat 1-2 photos chosen by sha1(catId|fileId) order (representative & deterministic); never used in training',
    items,
    byCat: picks,
    cats: Object.keys(picks).length,
    photoCount: items.length,
    fingerprint: sha1(items.map(i => `${i.catId}:${i.fileId}`).sort().join('|')),
  };
  await ensureCollection();
  await tcb.coll(COLLECTION).doc(SPLIT_ID).set({ data: doc });
  log.info(`评估集已固化：${doc.photoCount} 张 / ${doc.cats} 只猫  fingerprint=${doc.fingerprint.slice(0, 12)}`);
  return { split: doc, created: true };
}

/** 评估集里的照片 fileId 集合（训练/建库要排除） */
function splitFileIds(split) {
  const set = new Set();
  for (const it of (split && split.items) || []) set.add(it.fileId);
  return set;
}

/** 评估集里某只猫的 fileId 集合 */
function splitFileIdsByCat(split) {
  const m = new Map();
  for (const it of (split && split.items) || []) {
    if (!m.has(it.catId)) m.set(it.catId, new Set());
    m.get(it.catId).add(it.fileId);
  }
  return m;
}

/**
 * 增量补新猫：已有猫的评估照片永不变，只有「新出现、且照片≥2」的猫才追加。
 * 这样既保证老版本可比，又不会让新猫被排除在评估之外。
 */
async function topUpSplit() {
  const existed = await loadSplit();
  if (!existed) return ensureSplit();
  const already = new Set(existed.items.map(i => i.catId));

  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {},
    { fields: { catId: true, fileId: true, box: true, quality: true, reviewStatus: true, catCount: true } });
  const usable = rows.filter(r => r.box
    && Number(r.catCount || 0) <= 1
    && r.reviewStatus !== 'excluded'
    && (r.quality === 'ok' || r.reviewStatus === 'approved' || r.reviewStatus === 'provisional'));

  const byCat = new Map();
  for (const r of usable) {
    if (!byCat.has(r.catId)) byCat.set(r.catId, []);
    byCat.get(r.catId).push(r);
  }

  const added = [];
  for (const [catId, list] of byCat) {
    if (already.has(catId)) continue;
    if (list.length < 2) continue;
    const take = Math.min(PER_CAT_MAX, Math.max(PER_CAT_MIN, Math.floor(list.length * 0.2)), list.length - 1);
    if (take <= 0) continue;
    const chosen = pickByHash(list, take);
    for (const r of chosen) added.push({ catId, fileId: r.fileId });
    existed.byCat[catId] = chosen.map(r => r.fileId);
  }

  if (!added.length) return { split: existed, created: false, added: 0 };

  existed.items = existed.items.concat(added);
  existed.cats = Object.keys(existed.byCat).length;
  existed.photoCount = existed.items.length;
  existed.updatedAt = new Date();
  existed.fingerprint = sha1(existed.items.map(i => `${i.catId}:${i.fileId}`).sort().join('|'));
  // 用 update + push 追加，避免整篇 set 把并发写入（另一个进程刚补的猫）覆盖掉。
  // 评估集一旦「悄悄缩水」，跨版本指标就不可比了，而这正是本模块存在的意义。
  await ensureCollection();
  await tcb.coll(COLLECTION).doc(SPLIT_ID).update({
    items: tcb.getDB().command.push(added),
    byCat: existed.byCat,
    cats: existed.cats,
    photoCount: existed.photoCount,
    fingerprint: existed.fingerprint,
    updatedAt: new Date(),
  }).catch(async () => {
    await tcb.coll(COLLECTION).doc(SPLIT_ID).set({ data: existed });
  });
  log.info(`评估集已补新猫：+${added.length} 张，现共 ${existed.photoCount} 张 / ${existed.cats} 只猫`);
  return { split: existed, created: false, added: added.length };
}

/** 导出到本地（训练脚本可直接读，避免 Python 再连库） */
function writeLocal(cfg, split) {
  const dir = path.join(cfg.dataDir, 'manifests');
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, 'eval-split.json');
  fs.writeFileSync(p, JSON.stringify(split, null, 2));
  return p;
}

module.exports = {
  SPLIT_ID,
  pickByHash,
  COLLECTION,
  ensureCollection,
  loadSplit,
  ensureSplit,
  topUpSplit,
  splitFileIds,
  splitFileIdsByCat,
  writeLocal,
};
