/**
 * GPU 调度：自动挑最空闲的卡 + 全局锁 + 不够显存就回队轮巡
 *
 * 用户要求：「每次训练时自动识别哪一张卡最空闲；如果没有能塞下训练显存的卡，
 * 就自动轮巡排队」。所以：
 * - 每次训练前实时查 nvidia-smi，不用缓存
 * - 候选 = 空闲显存 ≥ 门槛；排序先看利用率低，再看空闲显存大
 * - 一张都不可用时抛 RetryLater（任务回队、attempts 不增加、退避后再试）
 * - 真跑训练时用独占锁，确保 Worker 同时只占一张卡
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const log = require('./log')('gpu');

class RetryLater extends Error {
  /**
   * @param {string} message
   * @param {number} [delayMs] 建议多久后再试
   */
  constructor(message, delayMs = 60000) {
    super(message);
    this.name = 'RetryLater';
    this.retryLater = true;
    this.delayMs = delayMs;
  }
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15000, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stderr }));
      resolve(String(stdout || ''));
    });
  });
}

/**
 * 读取所有 GPU 状态
 * @returns {Promise<Array<{index:number,totalMb:number,usedMb:number,freeMb:number,util:number}>>}
 */
async function listGpus() {
  const out = await execFileAsync('nvidia-smi', [
    '--query-gpu=index,memory.total,memory.used,utilization.gpu',
    '--format=csv,noheader,nounits',
  ]);
  const rows = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(',').map(s => Number(s.trim()));
    if (parts.length < 4 || parts.some(n => !Number.isFinite(n))) continue;
    const [index, totalMb, usedMb, util] = parts;
    rows.push({ index, totalMb, usedMb, freeMb: totalMb - usedMb, util });
  }
  return rows.sort((a, b) => a.index - b.index);
}

/**
 * 挑一张最空闲且显存够的卡
 * @param {number} minFreeMb 需要的空闲显存
 * @param {string|number} prefer 'auto' 或指定卡号
 * @returns {Promise<object|null>}
 */
async function pickGpu(minFreeMb, prefer = 'auto') {
  let gpus = [];
  try {
    gpus = await listGpus();
  } catch (err) {
    throw new RetryLater(`nvidia-smi 不可用: ${err.message}`, 120000);
  }
  if (!gpus.length) throw new RetryLater('没有检测到 GPU', 120000);

  const wanted = String(prefer || 'auto').trim();
  if (wanted !== 'auto' && wanted !== '') {
    const idx = Number(wanted);
    const g = gpus.find(x => x.index === idx);
    if (!g) throw new RetryLater(`指定的 GPU ${idx} 不存在`, 120000);
    if (g.freeMb < minFreeMb) {
      throw new RetryLater(`GPU ${idx} 空闲显存不足（${g.freeMb}MB < ${minFreeMb}MB）`, 60000);
    }
    return g;
  }

  const candidates = gpus.filter(g => g.freeMb >= minFreeMb);
  if (!candidates.length) {
    const summary = gpus.map(g => `#${g.index} ${g.freeMb}MB/${g.util}%`).join(', ');
    throw new RetryLater(`没有可用 GPU（需要 ${minFreeMb}MB 空闲；当前 ${summary}）`, 60000);
  }

  // 先比利用率（越低越闲），再比空闲显存（越多越稳）
  candidates.sort((a, b) => (a.util - b.util) || (b.freeMb - a.freeMb));
  return candidates[0];
}

/**
 * 独占锁（跨进程）：O_EXCL 建文件
 *
 * 陈旧判定有两级：
 *   1. **持有者进程已死** → 立即接管（这是关键：进程被 kill -9 时 finally 不会跑，
 *      锁会一直留着；原来只靠「文件超过 50 分钟」判断，会导致后面最多 50 分钟内
 *      所有训练都被拒「另一个训练任务正占用 GPU 锁」——实测踩到，白丢一次训练）。
 *   2. 进程还活着但超过 staleMs → 认为卡死，也接管。
 */
function lockHolderAlive(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8');
    const info = JSON.parse(raw);
    if (!info || !info.pid) return null;           // 老格式，交给超时判断
    process.kill(info.pid, 0);                      // 不发信号，只探测
    return info;
  } catch (e) {
    if (e && e.code === 'ESRCH') return false;      // 进程不存在
    if (e && e.code === 'EPERM') return true;       // 存在但无权限 → 视为活着
    return null;
  }
}

async function acquireLock(lockFile, staleMs = 30 * 60 * 1000) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;

    const holder = lockHolderAlive(lockFile);
    if (holder === false) {
      log.warn('GPU 锁的持有进程已不存在（多半是被 kill -9），直接接管');
      try { fs.unlinkSync(lockFile); } catch (e) { /* 已被别人删 */ }
      return acquireLock(lockFile, staleMs);
    }
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > staleMs) {
        log.warn(`GPU 锁超过 ${Math.round(staleMs / 60000)} 分钟未释放，强制接管`);
        fs.unlinkSync(lockFile);
        return acquireLock(lockFile, staleMs);
      }
    } catch (e) {
      return acquireLock(lockFile, staleMs);
    }
    return false;
  }
}

function releaseLock(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch (e) { /* 已经不在了 */ }
}

module.exports = {
  RetryLater,
  listGpus,
  pickGpu,
  acquireLock,
  releaseLock,
  execFileAsync,
};
