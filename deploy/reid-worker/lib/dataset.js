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

/** 本地图片文件名（训练时下载到 imagesDir） */
function localImagePath(cfg, fileId) {
  return path.join(cfg.imagesDir, `${sha1(fileId)}.jpg`);
}

/**
 * 从 reid_photos 里选出可用于训练的行
 * @returns {{picked: Array, totalRows: number, multiCatExcluded: number, usable: number}}
 */
function selectRows(rows, cfg) {
  const cap = Math.max(1, Number(cfg.maxPhotosPerCat || 20));
  const multiCatExcluded = rows.filter(r => Number(r.catCount || 0) > 1).length;

  const usable = rows.filter(r => {
    if (!r.box) return false;
    if (Number(r.catCount || 0) > 1) return false;                 // ← 多猫图不训练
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
    list.sort((a, b) => String(a.fileId).localeCompare(String(b.fileId)));
    for (const r of list.slice(0, cap)) picked.push({ catId, fileId: r.fileId, box: r.box });
  }

  return { picked, totalRows: rows.length, multiCatExcluded, usable: usable.length, cats: byCat.size };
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

/** 拉当前可用于训练的数据并计算指纹（不下载图片） */
async function loadTrainingSet(cfg) {
  const rows = await tcb.fetchAll(COLLECTIONS.PHOTOS, {}, {
    fields: { catId: true, fileId: true, box: true, quality: true, reviewStatus: true, catCount: true, active: true },
  });
  const sel = selectRows(rows, cfg);
  const signature = computeSignature(sel.picked);
  return {
    signature,
    items: sel.picked.length,
    cats: sel.cats,
    totalRows: sel.totalRows,
    multiCatExcluded: sel.multiCatExcluded,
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

module.exports = {
  sha1,
  trainingConfigKey,
  localImagePath,
  selectRows,
  computeSignature,
  loadTrainingSet,
  lastTrainedSignature,
};
