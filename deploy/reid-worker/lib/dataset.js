/**
 * 训练数据集的选择与指纹
 *
 * 抽出来的原因：训练（trainer）和「每天定时检查要不要训练」（schedule）必须用**同一套**
 * 选图规则，否则会出现「检查说没新数据、训练却用到了新数据」或者反过来的错乱。
 *
 * 选择规则（也是用户明确的约束）：
 *  1. 只取 approved 猫的照片（来自 reid_photos）
 *  2. **排除含多只猫的照片**（catCount > 1，即使人工复核成 ok 也不用）
 *  3. 排除被人工排除的、没有框的
 *  4. 每只猫最多 REID_MAX_PHOTOS_PER_CAT 张（默认 20），按 fileId 稳定排序
 *  5. 每猫照片按 fileId 字典序，保证同一份数据每次选出同一批、签名可复现
 */

const crypto = require('crypto');
const path = require('path');

const { COLLECTIONS, QUALITY, REVIEW } = require('./reid/config');
const tcb = require('./tcb');
const log = require('./log')('dataset');

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
}

/**
 * 从 fileId 里取时间戳（fileId 形式：cloud://env.桶-1464135428/cats/photos/1786372452921_xxx.jpg）
 *
 * 必须在**文件名**里找，不能在整串里找：fileId 里带着腾讯云的桶后缀
 * `-1464135428`（10 位数字），直接全文正则会先匹配到它，导致所有文件拿到同一个
 * "时间戳"，排序退化（实测踩到，看起来「有排序」，其实是靠数组逆序偶然生效）。
 *
 * 规则：取最后一个 / 之后的部分，优先 13 位毫秒时间戳，其次 10 位秒级（×1000）。
 * 都取不到就当 0，保证排序稳定。
 */
function fileTs(fileId) {
  const name = String(fileId || '').split('/').pop() || '';
  const ms = name.match(/(\d{13})/);
  if (ms) return Number(ms[1]);
  const sec = name.match(/(\d{10})/);
  if (sec) return Number(sec[1]) * 1000;
  return 0;
}

/**
 * 按猫封顶时**优先保留最新的照片**
 *
 * 为什么必须按时间排序：`cats.photos` 是 push 追加的，直接 slice(0, N) 取的是**最旧的 N 张**。
 * 结果就是「一只猫照片超过 N 张后，用户新传的照片永远不会被建库/训练用到」——
 * 实测袁小牛 37 张，只取前 12 张，新加的图静默丢弃，等于白传。
 */
function pickNewest(list, cap) {
  return list
    .map((x, i) => ({ x, i, ts: fileTs(x.fileId) }))
    .sort((a, b) => (b.ts - a.ts) || (b.i - a.i))
    .slice(0, Math.max(1, cap))
    .map(o => o.x);
}

/** 本地图片文件名（训练时下载到 imagesDir） */
function localImagePath(cfg, fileId) {
  return path.join(cfg.imagesDir, `${sha1(fileId)}.jpg`);
}

/**
 * 从 reid_photos 里选出可用于训练的行
 * @param {Array} rows
 * @param {object} cfg
 * @param {Set<string>} [excludeFileIds] 要排除的照片（固定评估集的 query 照片）
 * @returns {{picked: Array, totalRows: number, multiCatExcluded: number, usable: number, evalExcluded: number}}
 */
function selectRows(rows, cfg, excludeFileIds, desiredSet) {
  const cap = Math.max(1, Number(cfg.maxPhotosPerCat || 20));
  const multiCatExcluded = rows.filter(r => Number(r.catCount || 0) > 1).length;
  const ex = excludeFileIds || new Set();
  const evalExcluded = rows.filter(r => ex.has(r.fileId)).length;

  const usable = rows.filter(r => {
    if (!r.box) return false;
    if (Number(r.catCount || 0) > 1) return false;                 // ← 多猫图不训练
    if (ex.has(r.fileId)) return false;                            // ← 固定评估集的照片不训练
    if (desiredSet && !desiredSet.has(`${r.catId}|${r.fileId}`)) return false; // ← 必须在建库清单里
    if (r.reviewStatus === REVIEW.EXCLUDED) return false;
    return r.quality === QUALITY.OK
      || r.reviewStatus === REVIEW.APPROVED
      || r.reviewStatus === REVIEW.PROVISIONAL;
  });

  const byCat = new Map();
  for (const r of usable) {
    if (!byCat.has(r.catId)) byCat.set(r.catId, []);
    byCat.get(r.catId).push(r);
  }

  const picked = [];
  for (const [catId, list] of byCat) {
    for (const r of pickNewest(list, cap)) picked.push({ catId, fileId: r.fileId, box: r.box });
  }

  return { picked, totalRows: rows.length, multiCatExcluded, usable: usable.length, cats: byCat.size, evalExcluded };
}

/**
 * 训练结构超参指纹（唯一真源）
 *
 * 为什么要有它：只比「数据有没有变」是不够的——
 * 改了 epochs / 输入尺寸 / backbone 之后，同一份数据应该重新训一个新版本。
 * 但「每日定时检查」如果只看数据指纹，就会认为「数据没变 → 不训练」，
 * 于是超参改动永远不生效（这是实测发现的不同步）。
 *
 * 所以 schedule（决定要不要入队）和 trainer（决定要不要复用旧结果）
 * 必须用**同一个** configKey，都由这里产出。
 */
function trainingConfigKey(cfg, meta) {
  return [
    cfg.trainBackbone || 'mobilenet_v3_small',
    Number(cfg.trainEmbedDim || 512),
    Number((meta && meta.inputSize) || 320),
    Number(cfg.trainEpochs || 40),
    'noMultiCat',            // 训练集硬约束：不含多猫图
  ].join('|');
}

/**
 * 数据指纹：只依赖「哪只猫、哪张图、框」，与下载路径/顺序无关
 * 用途：比较「这次的数据」和「上次训练用的数据」是否是同一份。
 */
function computeSignature(picked) {
  const parts = picked
    .map(x => `${x.catId}:${sha1(x.fileId)}:${x.box.map(v => Number(v).toFixed(3)).join(',')}`)
    .sort();
  return sha1(parts.join('|'));
}

/**
 * 拉当前可用于训练的数据并计算指纹（不下载图片）
 *
 * **唯一选图口径**：训练集 = 建库集(gallery.loadDesiredPhotos) ∩ 检测可用 − 固定评估集。
 * 这样三件事自动对齐：
 *   ① 训练用到的照片 = 生产索引里的照片（减去被留出的评估照片）
 *   ② 评估 gallery = 训练集，评估结果可直接反映线上表现
 *   ③ 数据指纹只随「真正会影响训练的数据」变化
 * 早期训练和建库各用一套选图规则（一个按 20 张上限、一个按 12 张上限 + avatar），
 * 导致「训练看到的图」和「线上检索的图」不是同一批，指标和真实效果对不上。
 *
 * @param {object} cfg
 * @param {{excludeFileIds?: Set<string>}} [opts] 传固定评估集照片则从训练集剔除
 */
async function loadTrainingSet(cfg, opts = {}) {
  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {}, {
    fields: { catId: true, fileId: true, box: true, quality: true, reviewStatus: true, catCount: true, active: true },
  });

  // 建库集（同一份选图逻辑）；lazy require 避免与 gallery 循环依赖
  let desired = null;
  try {
    const gallery = require('./gallery');
    const des = await gallery.loadDesiredPhotos(cfg, { evalSplit: opts.evalSplit });
    desired = new Set(des.photos.map(p => `${p.catId}|${p.fileId}`));
  } catch (e) {
    // 不能静默降级：训练集若不再受「建库清单」约束，训练/评估/线上三处口径立刻漂移，
    // 而且没有任何报错，只会表现为「指标莫名变化」。宁可让训练失败。
    throw new Error(`读取建库清单失败，无法保证训练集与线上索引一致: ${e.message}`);
  }

  const sel = selectRows(rows, cfg, opts.excludeFileIds, desired);
  const signature = computeSignature(sel.picked);
  return {
    signature,
    items: sel.picked.length,
    cats: sel.cats,
    totalRows: sel.totalRows,
    multiCatExcluded: sel.multiCatExcluded,
    evalExcluded: sel.evalExcluded,
    picked: sel.picked,
  };
}

/** 上次训练用的是哪份数据（读 reid_train_runs 最近一次成功记录） */
async function lastTrainedSignature() {
  try {
    const db = tcb.getDB();
    const res = await tcb.coll(COLLECTIONS.TRAIN_RUNS)
      .where({ status: db.command.in(['done', 'gated']) })
      .orderBy('createTime', 'desc')
      .limit(5)
      .get();
    for (const r of res.data || []) {
      if (r.dataSignature) {
        return {
          signature: r.dataSignature,
          configKey: r.configKey || '',
          version: r.version,
          at: r.createTime,
          status: r.status,
        };
      }
    }
    return null;
  } catch (e) {
    log.warn(`读上次训练记录失败: ${e.message}`);
    return null;
  }
}

/**
 * 统一的「训练集」入口：自动排除固定评估集
 *
 * 为什么必须统一：训练（trainer）排除了评估集、而每日检查（schedule）没排除，
 * 两边算出的 dataSignature 不同 → 每日检查每天都认为「数据变了」→ **每天重训一次**。
 * 这是实测发现的真 bug。所有需要「训练集指纹」的地方都必须调这个函数。
 *
 * @param {object} cfg
 * @returns {Promise<object>} 同 loadTrainingSet，额外带 evalSplit / evalExcluded
 */
async function loadTrainingSetWithEvalSplit(cfg) {
  let split = null;
  try { split = await require('./evalSplit').loadSplit(); } catch (e) { split = null; }
  const ex = split ? new Set(split.items.map(i => i.fileId)) : new Set();
  const set = await loadTrainingSet(cfg, { excludeFileIds: ex, evalSplit: split });
  return { ...set, evalSplit: split };
}

module.exports = {
  sha1,
  loadTrainingSetWithEvalSplit,
  fileTs,
  pickNewest,
  trainingConfigKey,
  localImagePath,
  selectRows,
  computeSignature,
  loadTrainingSet,
  lastTrainedSignature,
};
