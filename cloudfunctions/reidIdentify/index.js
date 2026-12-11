/**
 * reidIdentify 云函数 — 拍照识猫（查询侧）
 *
 * 入参：
 *   { fileId, box? , allowFullImage? }  识别
 *   { action:'feedback', queryId, action2... } 反馈（见下方）
 *   { action:'status' }                 就绪状态（前端入口/后台自检用）
 *   { action:'ping' }                   连通性自检
 *
 * 出参：{ code, message, reidCode?, data }
 *   data.decision ∈ match | unknown | need_choice | no_cat
 *
 * 设计要点：
 * - 云端只做一次检测 + 一次 Re-ID 前向，**不等 GPU**；
 * - 检测器/模型/索引全部从云存储按 sha 取，函数包里不放模型；
 * - 多猫不猜：返回候选框让用户点一只，第二次调用带 box。
 */

const { COLLECTIONS, LIMITS, ERROR_CODES } = require('./lib/config');
const { success, failWith, fail, ReIdError } = require('./lib/response');
const dbx = require('./lib/db');

/** 当前云环境 ID（用于 fileId 归属校验） */
const CLOUD_ENV_ID = (() => {
  try { return cloud.getWXContext().ENV || ''; } catch (e) { return ''; }
})();
const engineLib = require('./lib/engine');

/** 云存储适配器：wx-server-sdk downloadFile → Buffer */
function makeStorage() {
  const cloud = dbx.getCloud();
  return {
    async downloadFile(fileID) {
      const res = await cloud.downloadFile({ fileID });
      return res.fileContent;
    },
  };
}

/** 框面积（归一化口径） */
function boxArea(b) {
  return Math.abs(Number(b[2]) * Number(b[3]));
}

/**
 * 服务端产出给用户点选的框，必须同样满足 isValidBox 的约束
 *
 * 早期这里不过滤：detector 返回的最小框可能只有 2%~5% 面积（小于 minBoxArea=5%），
 * 用户点了它 → 第二次请求被 isValidBox 判 BAD_BOX → 提示「重新点一下」，
 * 但点同一个框还是失败，形成死路。所以「能展示给用户点的框」== 「能回传的框」。
 */
function pickableDetections(dets) {
  return (dets || []).filter(d => d && Array.isArray(d.box) && isValidBox(d.box));
}

/** 校验前端回传的归一化框 */
function isValidBox(b) {
  if (!Array.isArray(b) || b.length !== 4) return false;
  if (!b.every(v => typeof v === 'number' && Number.isFinite(v))) return false;
  const [x, y, w, h] = b;
  if (x < -0.01 || y < -0.01 || w <= 0 || h <= 0) return false;
  if (x + w > 1.01 || y + h > 1.01) return false;
  if (w * h < LIMITS.minBoxArea) return false;
  return true;
}

/** 反馈是轻操作，不加载模型 */
async function handleFeedback(openid, event) {
  const action = String(event.feedbackAction || event.act || '').trim();
  const allowed = ['confirm', 'correct', 'reject', 'new_cat'];
  if (!allowed.includes(action)) return fail('反馈类型不合法');
  try {
    await dbx.saveFeedback({
      openid,
      queryId: String(event.queryId || ''),
      action,
      chosenCatId: String(event.chosenCatId || ''),
      rejectedCatIds: event.rejectedCatIds,
      modelVersion: String(event.modelVersion || ''),
      scores: event.scores,
    });
    return success({ ok: true });
  } catch (err) {
    console.warn('[reidIdentify] 反馈写入失败:', err && err.message);
    return fail('反馈没保存成功，稍后再试');
  }
}

exports.main = async (event = {}) => {
  const wxOpenid = dbx.getOpenId();

  // 就绪状态（前端入口/后台自检/CLI 健康检查）：不需要登录
  if (event.action === 'status' || event.action === 'ping') {
    const settings = await dbx.readSettings();
    const ready = await dbx.isReady();
    let meta = null;
    try {
      meta = await require('./lib/engine').readMeta(dbx.getDB());
    } catch (e) { /* ignore */ }
    return success({
      ready,
      reidOpen: settings.reidOpen,
      aiOpen: settings.aiOpen,
      modelVersion: meta ? meta.modelVersion : '',
      detectorVersion: meta ? meta.detectorVersion : '',
      catCount: meta ? meta.catCount : 0,
      photoCount: meta ? meta.photoCount : 0,
      engine: 'cpu',
      node: process.version,
    });
  }

  // 管理员预览通道：后台/CLI 没有 OPENID，用 adminTokens 里的 token 也能测
  let admin = null;
  if (!wxOpenid && event.token) {
    admin = await dbx.requireAdmin(event);
    if (!admin) return failWith(ERROR_CODES.FORBIDDEN, '权限不足');
  }
  const openid = wxOpenid || (admin ? `admin:${admin.username}` : '');
  if (!openid) return failWith(ERROR_CODES.NO_LOGIN, '请先登录');

  // 反馈分支：不校验图片、不加载模型
  if (event.action === 'feedback') return handleFeedback(openid, event);

  // 开关：识猫只受 reidOpen 控制。
  // 注意不复用 aiOpen：aiOpen 是「付费 AI（对话/生图/视觉）总闸」，
  // 而识猫跑在云函数 CPU 上、边际成本≈0，混用会导致「想省钱关了 AI，识猫也一起没了」。
  const settings = await dbx.readSettings();
  if (!settings.reidOpen) return failWith(ERROR_CODES.CLOSED, '识猫功能暂未开放');

  const fileId = String(event.fileId || '');
  // 允许的图片路径：
  //   reid/queries/   识猫页自己上传的查询图
  //   records/photos/ 新增猫咪页做「查重」时复用的照片（就是用户即将提交的那张）
  //   cats/photos/·cats/avatars/  档案里已有的图（后台/补图场景）
  // 这些路径都是本应用自己的图片目录；fileID 本身不可猜，且调用者必须已登录，
  // 所以放宽前缀不会让用户读到别人的私密文件（猫咪照片本来就是公开内容）。
  const ALLOWED_PATH_PREFIXES = ['/reid/queries/', '/records/photos/', '/cats/photos/', '/cats/avatars/'];
  // 三个约束：
  //   1) 必须是 cloud:// 文件
  //   2) 目录必须在白名单里，且用 **startsWith 匹配路径段**（indexOf 会匹配到路径中间）
  //   3) 若拿得到本环境 ID，则 fileId 必须属于本环境（防跨环境越权）
  //
  // 注意：环境 ID 只在「小程序/前端上下文」里可用；服务端 node-sdk 调用 callFunction 时
  // getWXContext().ENV 为空。早期强制要求 env 前缀，导致服务端冒烟/后台调用全部被判
  // BAD_IMAGE（线上直接不可用）。所以 env 校验做「有则校验、无则跳过」。
  if (!fileId.startsWith('cloud://')) {
    return failWith(ERROR_CODES.BAD_IMAGE, '图片参数不合法');
  }
  const envOk = !CLOUD_ENV_ID || fileId.startsWith(`cloud://${CLOUD_ENV_ID}.`);
  const pathOk = ALLOWED_PATH_PREFIXES.some(prefix => fileId.indexOf(prefix) >= 0);
  if (!envOk || !pathOk) {
    return failWith(ERROR_CODES.BAD_IMAGE, '图片参数不合法');
  }

  const startedAt = Date.now();
  let engine = null;

  try {
    // 不做次数限制：识猫跑在云函数 CPU 上、边际成本≈0，限额只会误伤正常用户。
    // 防滥用靠「必须登录」+ 后台可随时关 reidOpen 两道闸。
    engine = await engineLib.getEngine({ db: dbx.getDB(), storage: makeStorage() });

    // ===== 取图 =====
    const cloud = dbx.getCloud();
    let buf = null;
    try {
      const dl = await cloud.downloadFile({ fileID: fileId });
      buf = dl.fileContent;
    } catch (e) {
      return failWith(ERROR_CODES.BAD_IMAGE, '图片读取失败，请重新选一张');
    }
    if (!buf || !buf.length) return failWith(ERROR_CODES.BAD_IMAGE, '图片读取失败，请重新选一张');
    if (buf.length > LIMITS.maxImageBytes) return failWith(ERROR_CODES.TOO_LARGE, '图片太大，请重新拍一张');
    if (buf.length < LIMITS.minImageBytes) return failWith(ERROR_CODES.BAD_IMAGE, '图片太小，请重新拍一张');

    let image = null;
    try {
      image = engineLib.decodeImage(buf);
    } catch (e) {
      return failWith(ERROR_CODES.BAD_IMAGE, '图片格式不支持，请用 JPG 重新拍一张');
    }
    if (!image.width || !image.height) return failWith(ERROR_CODES.BAD_IMAGE, '图片解析失败，请重新拍一张');

    // ===== 检测 =====
    const detections = await engine.detect(image);

    if (!detections.length && !event.allowFullImage) {
      await dbx.logQuery({
        queryId: `q_${startedAt}_${Math.random().toString(36).slice(2, 8)}`,
        openid, decision: 'no_cat', confidence: '', latencyMs: Date.now() - startedAt,
        modelVersion: engine.version, detectorVersion: engine.detectorVersion,
        catCount: 0, imageFileId: fileId,
      });
      return success({ decision: 'no_cat', catCount: 0, detections: [] }, '没看到猫，把猫拍全一点再试');
    }

    // ===== 选框 =====
    let box = event.box;
    if (box != null) {
      if (!isValidBox(box)) return failWith(ERROR_CODES.BAD_BOX, '框选区域无效，请重新选择');
    } else if (detections.length === 1) {
      box = detections[0].box;
    } else if (event.allowFullImage) {
      box = detections.length ? detections[0].box : [0, 0, 1, 1];
    } else {
      // 多猫：只返回「可点选」的框；面积过小的框不会给用户，避免点了必失败
      const pickable = pickableDetections(detections);
      if (pickable.length === 1) {
        box = pickable[0].box;   // 只剩一只有效 → 直接识别，不为难用户
      } else {
      const queryId = `q_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;
      await dbx.logQuery({
        queryId, openid, decision: 'need_choice', confidence: '', latencyMs: Date.now() - startedAt,
        modelVersion: engine.version, detectorVersion: engine.detectorVersion,
        catCount: detections.length, imageFileId: fileId,
      });
      return success({
        queryId,
        decision: 'need_choice',
        needChoice: true,
        catCount: pickable.length,
        detections: pickable.map(d => ({ box: d.box, score: d.score })),
        droppedTooSmall: detections.length - pickable.length,
        detectorVersion: engine.detectorVersion,
        modelVersion: engine.version,
      }, `图里有 ${pickable.length} 只猫，点一下要识别的那只`);
      }
    }

    // ===== 裁剪 + 提特征 + 检索 =====
    const crop = engine.crop(image, box);
    const vec = await engine.embed(crop);
    const ranked = engine.search(vec, LIMITS.topK);
    const cats = await dbx.attachCats(ranked.top);

    // 结论必须和「实际展示的猫」一致：
    // attachCats 会过滤已删除/已下架的猫，若判定命中的那只被过滤掉，
    // 前端会出现「找到最像的猫了」却零张卡片，或 top1 不是判定的那只。
    const shownTop1 = cats && cats[0] ? cats[0].catId : null;
    const judgedTop1 = ranked.top && ranked.top[0] ? ranked.top[0].catId : null;
    let finalDecision = ranked.decision;
    let finalConfidence = ranked.confidence;
    if (finalDecision === 'match' && (!shownTop1 || shownTop1 !== judgedTop1)) {
      finalDecision = 'unknown';
      finalConfidence = 'low';
    }

    const queryId = `q_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;
    await dbx.logQuery({
      queryId, openid, topK: cats, decision: finalDecision, confidence: finalConfidence,
      latencyMs: Date.now() - startedAt, modelVersion: engine.version,
      detectorVersion: engine.detectorVersion, catCount: detections.length, box, imageFileId: fileId,
    });

    return success({
      queryId,
      decision: finalDecision,
      confidence: finalConfidence,
      margin: ranked.margin,
      thresholds: ranked.thresholds,
      modelVersion: engine.version,
      detectorVersion: engine.detectorVersion,
      latencyMs: Date.now() - startedAt,
      catCount: detections.length,
      detections: detections.map(d => ({ box: d.box, score: d.score })),
      chosenBox: box,
      topK: cats,
    });
  } catch (err) {
    if (err instanceof ReIdError) {
      return failWith(err.reidCode, err.publicMessage || err.message);
    }
    console.error('[reidIdentify] 未预期异常:', err && err.stack ? err.stack : err);
    const msg = String((err && err.message) || '');
    if (/timeout|timed out/i.test(msg)) {
      return failWith(ERROR_CODES.TIMEOUT, '这次没看清，换一张试试');
    }
    if (/onnxruntime|Cannot find module/i.test(msg)) {
      return failWith(ERROR_CODES.UNAVAILABLE, '识猫服务暂时不可用，请稍后再试');
    }
    return failWith(ERROR_CODES.UNAVAILABLE, '这次没看清，换一张试试');
  }
};
