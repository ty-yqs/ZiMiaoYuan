#!/usr/bin/env node
/**
 * smoke-identify.js — 端到端冒烟测试：拿库里的图当查询图，看能不能认回自己
 *
 *   node deploy/reid/scripts/smoke-identify.js            # 随机抽 5 张 ok 图
 *   node deploy/reid/scripts/smoke-identify.js --n 10
 *   node deploy/reid/scripts/smoke-identify.js --set-open # 顺便把 reidOpen 打开
 *
 * 流程（和真实用户完全一致）：
 *   1. 从 reid_photos 抽 quality=ok 的图
 *   2. 把图上传到 reid/queries/smoke/...（用户上传路径）
 *   3. 写一个短期 adminToken（CLI/后台没有 OPENID，用管理员预览通道）
 *   4. 调用云函数 reidIdentify
 *   5. 校验 Top-1 的 catId 是否等于原图 catId，输出命中率
 *   6. 清理临时 token 与查询图
 *
 * 自匹配期望 score 接近 1.0、命中率 100%；不达标说明预处理/索引有 bug。
 */

const crypto = require('crypto');
const path = require('path');

const { loadConfig } = require(path.join(__dirname, '../../reid-worker/lib/env'));
const imageProc = require(path.join(__dirname, '../../reid-worker/lib/reid/image'));
const tcb = require(path.join(__dirname, '../../reid-worker/lib/tcb'));
const { COLLECTIONS, QUALITY } = require(path.join(__dirname, '../../reid-worker/lib/reid/config'));

const cfg = loadConfig();

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

async function main() {
  tcb.init(cfg);
  const db = tcb.getDB();
  const n = Number(arg('n', 5));
  const setOpen = process.argv.includes('--set-open');
  const fnName = String(arg('fn', 'reidIdentify'));
  const multiMode = process.argv.includes('--multi');
  // --reencode：模拟小程序上传（长边压到 720 + JPEG q60），比「原字节回传」更接近真实用户
  const reencode = process.argv.includes('--reencode');

  if (setOpen) {
    const cur = (await db.collection('settings').doc('global').get()).data;
    await db.collection('settings').doc('global').set({ ...cur, reidOpen: true, updateTime: new Date() });
    console.log('已打开 reidOpen=true');
  }

  const settings = (await db.collection('settings').doc('global').get()).data || {};
  if (settings.reidOpen !== true) {
    console.error('reidOpen 不是 true，云函数会直接拒绝。加 --set-open 或去后台打开。');
    process.exit(2);
  }

  // 抽样：默认 ok 图（自匹配），--multi 时抽多猫图（验证 need_choice 分支）
  const wantQuality = multiMode ? QUALITY.MULTI_CAT : QUALITY.OK;
  const pool = await db.collection(COLLECTIONS.PHOTOS).where({ quality: wantQuality }).limit(200).get();
  const candidates = (pool.data || []).filter(p => p.fileId
    && (multiMode ? (p.boxes || []).length >= 2 : p.box));
  if (candidates.length < n) {
    console.error(`ok 图不足（${candidates.length} 张）`);
    process.exit(2);
  }
  const picked = [];
  const used = new Set();
  while (picked.length < n && picked.length < candidates.length) {
    const idx = Math.floor(Math.random() * candidates.length);
    if (used.has(idx)) continue;
    used.add(idx);
    picked.push(candidates[idx]);
  }

  // 临时管理员 token（1 小时）
  const token = `smoke-${crypto.randomBytes(12).toString('hex')}`;
  await db.collection('adminTokens').add({
    token,
    username: 'smoke-test',
    role: 'admin',
    expiresAt: new Date(Date.now() + 3600 * 1000),
    createTime: new Date(),
  });

  const app = tcb.getApp();
  const uploaded = [];
  let hit1 = 0;
  let hit3 = 0;
  const rows = [];
  let multiOk = 0;

  for (const p of picked) {
    try {
      let buf = await tcb.downloadBuffer(p.fileId);
      if (reencode) {
        const img = imageProc.decodeJpeg(buf);
        const longEdge = Math.max(img.width, img.height);
        const scale = Math.min(1, 720 / longEdge);
        const tw = Math.max(1, Math.round(img.width * scale));
        const th = Math.max(1, Math.round(img.height * scale));
        const resized = imageProc.resizeBilinear(img.rgb, img.width, img.height, tw, th);
        const u8 = new Uint8Array(resized.length);
        for (let i = 0; i < resized.length; i++) u8[i] = Math.max(0, Math.min(255, Math.round(resized[i])));
        buf = imageProc.encodeJpeg(u8, tw, th, 60);
      }
      const cloudPath = `reid/queries/smoke/${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jpg`;
      const up = await app.uploadFile({ cloudPath, fileContent: buf });
      uploaded.push(up.fileID);

      const t0 = Date.now();
      const call = async (payload) => {
        const r = await app.callFunction({ name: fnName, data: { ...payload, token } });
        const o = r && r.result ? r.result : r;
        return o || {};
      };
      let data = (await call({ fileId: up.fileID })).data || {};
      const elapsed = Date.now() - t0;

      if (multiMode) {
        const needChoice = data.decision === 'need_choice' && (data.detections || []).length >= 2;
        if (needChoice) {
          // 第二次调用带第一个框，应进入正常检索
          const d2 = (await call({ fileId: up.fileID, box: data.detections[0].box })).data || {};
          const ok2 = d2.decision === 'match' || d2.decision === 'unknown';
          if (ok2) multiOk++;
          console.log(`  ${ok2 ? 'OK  ' : 'FAIL'} need_choice=${needChoice} dets=${(data.detections || []).length} → 带框后 decision=${d2.decision} top1=${(d2.topK && d2.topK[0] && d2.topK[0].catName) || '-'}`);
          rows.push({ mode: 'multi', dets: (data.detections || []).length, secondDecision: d2.decision, top1: (d2.topK && d2.topK[0]) || null });
        } else {
          console.log(`  FAIL 期望 need_choice，实际 decision=${data.decision} dets=${(data.detections || []).length}`);
          rows.push({ mode: 'multi', decision: data.decision });
        }
        continue;
      }

      const top = (data.topK || []);
      const rank = top.findIndex(x => x.catId === p.catId);
      const top1 = top[0] ? top[0].catId === p.catId : false;
      if (top1) hit1++;
      if (rank >= 0 && rank < 3) hit3++;

      rows.push({
        catId: p.catId,
        top1: top[0] ? top[0].catName : '-',
        expected: p.catName || '',
        score: top[0] ? top[0].score : 0,
        decision: data.decision,
        confidence: data.confidence,
        latencyMs: data.latencyMs,
        hit1: top1,
      });
      console.log(`  ${top1 ? 'HIT ' : 'MISS'} expected=${p.catId.slice(-6)} got=${(top[0] && top[0].catId.slice(-6)) || '-'} score=${(top[0] && top[0].score) || 0} decision=${data.decision} latency=${data.latencyMs}ms (rpc ${elapsed}ms)`);
    } catch (e) {
      console.log(`  ERROR ${String(e.message).slice(0, 200)}`);
    }
  }

  console.log('');
  if (multiMode) {
    console.log(`=== 多猫分支：${multiOk}/${rows.length} 正确进入 need_choice 并可在带框后检索 ===`);
    if (reencode) console.log('（多猫模式下 --reencode 也会生效）');
  } else {
    console.log(`=== 结果：Top-1 ${hit1}/${rows.length}，Top-3 ${hit3}/${rows.length} ===`);
  }
  console.log(JSON.stringify(rows, null, 1).slice(0, 2000));

  // 清理
  try { await db.collection('adminTokens').where({ token }).remove(); } catch (e) { /* ignore */ }
  try {
    if (uploaded.length) await app.deleteFile({ fileList: uploaded });
  } catch (e) { /* ignore */ }
  console.log('已清理临时 token 与查询图');

  process.exit((multiMode ? multiOk === rows.length : hit1 === rows.length) ? 0 : 1);
}

main().catch(e => { console.error(e && e.stack ? e.stack : e); process.exit(1); });
