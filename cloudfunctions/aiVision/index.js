/**
 * aiVision 云函数 — 猫咪照片 → 结构化档案草稿（P0 · F1）
 *
 * 入参：{ imageFileId, mode: 'draft'|'checkDup', detail?: 'low'|'original' }
 * 出参：{ fields, confidence, reasons, duplicate, notes, usage, costCny }
 *
 * 设计要点：
 * - 两阶段视觉：默认 low（便宜），health 复核才升 original
 * - 枚举收敛：毛色必须落在 config 的 13 项内，否则归入"其他"
 * - 置信度强制输出，低置信度由前端灰显让用户确认
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { MODELS, DETAIL, VISION, BUDGET, estimateChatCost } = require('./lib/config');
const { isAiOpen } = require('./lib/settings');
const { chatVision } = require('./lib/deepseek');
const { AiError } = require('./lib/http');
const { SYSTEM_VISION, buildVisionPrompt } = require('./lib/prompts');
const { success, fail, assertBudget, logUsage } = require('./lib/db');
const { parseJsonLoose, normalize, mergeVision } = require('./normalize');

/** 把云存储 fileID 换成临时外链（模型只能按 URL 拉图） */
async function toTempUrl(fileID) {
  if (!fileID) return '';
  try {
    const tmp = await cloud.getTempFileURL({ fileList: [fileID] });
    return ((tmp.fileList || [])[0] || {}).tempFileURL || '';
  } catch (err) {
    console.error('[aiVision] 候选图取链接失败:', err && err.message);
    return '';
  }
}

/**
 * 视觉比对：把新照片和候选档案的头像一起给模型，问"是不是同一只猫"
 *
 * 字段比对只能筛出"长得像的那一类"，真正判断是不是同一只还得看图。
 * 一次比对约 ¥0.002、2–5 秒，只在找到候选时才做。
 *
 * @returns {Promise<{same:boolean, seeds:string[], reason:string}|null>} 失败返回 null（不影响主流程）
 */
async function compareSameCat(newImageUrl, candidateAvatar) {
  try {
    const candUrl = await toTempUrl(candidateAvatar);
    if (!newImageUrl || !candUrl) return null;

    const res = await chatVision({
      prompt: '这两张照片里是同一只猫吗？第一张是刚拍的，第二张是档案里已有的。'
        + '注意区分"同毛色的不同猫"和"同一只猫的不同角度"。',
      images: [newImageUrl, candUrl],
      detail: DETAIL.triage,
      system: '你在比对两张校园猫照片是不是同一只猫。只输出 json：'
        + '{"same":true/false,"seeds":["最独特的识别特征，如耳形、疤痕、斑纹位置"],"reason":"一句话说明依据"}，不要解释。',
      jsonMode: true,
      effort: 'low',
    });

    const parsed = parseJsonLoose(res.message && res.message.content);
    if (!parsed || typeof parsed.same !== 'boolean') return null;
    return {
      same: parsed.same,
      seeds: Array.isArray(parsed.seeds) ? parsed.seeds.slice(0, 6) : [],
      reason: String(parsed.reason || '').slice(0, 200),
      usage: res.usage,
    };
  } catch (err) {
    console.warn('[aiVision] 视觉比对失败，退回字段比对:', err && err.message);
    return null;
  }
}

/**
 * 查重：先用字段筛候选，再用图片确认是不是同一只猫
 *
 * 结论只作为参考，不自动合并——把不同猫判成同一只比漏报更伤体验。
 *
 * @param {object} db
 * @param {object} fields 本次识别出的字段
 * @param {string} [imageUrl] 本次上传照片的临时外链
 */
async function findDuplicate(db, fields, imageUrl) {
  try {
    const res = await db
      .collection('cats')
      .where({ status: 'approved', color: fields.color })
      .field({ cat_name: true, color: true, gender: true, age: true, avatar: true })
      .limit(8)
      .get();

    const rows = res.data || [];
    if (!rows.length) return null;

    // 同毛色 + 同性别 + 同年龄段，视为高相似
    let best = null;
    let bestScore = 0;
    for (const c of rows) {
      let score = 1; // 毛色已相同
      if (c.gender && c.gender === fields.gender && fields.gender !== 'unknown') score += 1;
      if (c.age && c.age === fields.age && fields.age !== 'unknown') score += 1;
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (!best || bestScore < 2) return null;

    const fieldReason = `同毛色（${fields.color}）${bestScore >= 3 ? '，且性别与年龄段均一致' : '，且性别一致'}`;

    // 字段只是"像同一类"，再用图确认一次
    const visual = await compareSameCat(imageUrl, best.avatar);
    if (visual && visual.same === false) {
      // 图明确说不是同一只 → 不要拿字段相似去打扰管理员
      return null;
    }

    return {
      catId: best._id,
      catName: best.cat_name || '',
      score: bestScore,
      visual: visual ? { same: visual.same, seeds: visual.seeds } : null,
      reason: visual && visual.same
        ? `${fieldReason}；图片比对也认为可能是同一只：${visual.reason}`
        : `${fieldReason}；图片比对未做或不确定，建议人工核对`,
      usage: visual ? visual.usage : undefined,
    };
  } catch (err) {
    console.error('[aiVision] 查重失败:', err && err.message);
    return null;
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail('请先登录');
  // 后台把 AI 关了就连云函数也不让调，避免有人绕过界面直接打接口
  if (!(await isAiOpen())) return fail('AI 功能已被管理员关闭');

  const { imageFileId, mode = 'draft' } = event;
  if (!imageFileId) return fail('缺少图片');

  // 两阶段：初筛用 low；显式要求复核才用 original
  const detail = event.detail === 'original' ? DETAIL.verify : DETAIL.triage;

  const startedAt = Date.now();

  try {
    await assertBudget(OPENID);

    // 云存储 fileID → 临时外链（模型侧按 URL 拉取，避免 base64 撑爆请求体）
    let imageUrl = '';
    try {
      const tmp = await cloud.getTempFileURL({ fileList: [imageFileId] });
      const item = (tmp.fileList || [])[0] || {};
      imageUrl = item.tempFileURL || '';
    } catch (err) {
      console.error('[aiVision] 取临时链接失败:', err && err.message);
    }

    const prompt = buildVisionPrompt({ mode });
    const input = imageUrl
      ? { imageUrl }
      : {}; // 无外链时由上层报错，不在这里静默 base64

    if (!imageUrl) {
      return fail('图片链接获取失败，请重新选择照片');
    }

    const result = await chatVision({
      prompt,
      imageUrl: input.imageUrl,
      detail,
      system: SYSTEM_VISION,
      jsonMode: true,
      effort: 'low',
      // 初筛至少要给足 20 秒：VISION.budgetMs 是"两次调用合计"的预算，
      // 用它卡第一次会让预算调小时连识别都做不了
      deadlineMs: Math.max(20000, VISION.budgetMs),
    });

    const parsed = parseJsonLoose(result.message && result.message.content);
    if (!parsed) {
      throw new AiError('AI 没能看懂这张照片，请换一张或手动填写', 'PARSE_FAILED');
    }

    let normalized = normalize(parsed);
    let stages = 1;
    let verifiedFields = [];
    let verifySkipped = '';

    // 用量累加器：两阶段时把两次调用的 token 合并记账
    const totalUsage = { ...result.usage };

    // ============ 两阶段：初筛发现低置信度字段 → 用原图再复核一次 ============
    // 只在草稿模式做（建库审核时人工会看），且用户没关掉自动复核
    if (normalized.isCat && detail !== DETAIL.verify && event.autoVerify !== false) {
      // 只复核"有具体判断但没把握"的字段：初筛已经是 unknown 的，说明模型自己承认看不出来，
      // 换原图再问一遍几乎不会改口，白白多花一倍钱。
      // 实测：性别/年龄的弃权确实被排除掉了；但 health 几乎总是低置信度（剪耳缺口太小），
      // 所以实际每张照片仍会走到第二阶段——单张约 13.8 秒、¥0.0097，仍在 22 秒预算内。
      // color 的「其他」是一个明确的判断，不是弃权，仍然值得复核
      const ABSTAIN = { gender: 'unknown', age: 'unknown' };
      const focus = ['color', 'gender', 'age', 'health'].filter(f => {
        if (normalized.confidence[f] !== 'low') return false;
        if (f === 'health') {
          const h = normalized.fields.health || {};
          return h.sterilized !== null || h.vaccinated !== null;
        }
        return normalized.fields[f] !== ABSTAIN[f];
      });

      const elapsed = Date.now() - startedAt;
      const remaining = VISION.budgetMs - elapsed;

      if (focus.length && remaining < VISION.verifyMinRemainingMs) {
        // 时间不够了，宁可少一次复核，也要保证结果能返回
        verifySkipped = 'time';
        console.warn(
          `[aiVision] 跳过复核：已用 ${elapsed}ms，剩余 ${remaining}ms < ${VISION.verifyMinRemainingMs}ms`
        );
      } else if (focus.length) {
        try {
          const second = await chatVision({
            prompt: buildVisionPrompt({ mode: 'verify', focus }),
            imageUrl: input.imageUrl,
            detail: DETAIL.verify,          // 原图，不再降采样
            system: SYSTEM_VISION,
            jsonMode: true,
            effort: 'high',
            deadlineMs: Math.max(4000, remaining),
          });

          const parsed2 = parseJsonLoose(second.message && second.message.content);
          if (parsed2) {
            const merged = mergeVision(normalized, normalize(parsed2), focus);
            normalized = merged.merged;
            verifiedFields = merged.upgraded;
            stages = 2;

            Object.keys(second.usage || {}).forEach(k => {
              totalUsage[k] = Number(totalUsage[k] || 0) + Number(second.usage[k] || 0);
            });
          }
        } catch (e) {
          // 复核失败不影响主结果，只是置信度维持原样
          console.warn('[aiVision] 复核阶段失败，沿用初筛结果:', e && e.message);
        }
      }
    }

    // 不是猫（或识别不到）→ 明确告知，不硬凑字段
    if (!normalized.isCat) {
      const latencyMs = Date.now() - startedAt;
      await logUsage({
        openid: OPENID, scene: 'vision', model: MODELS.chat,
        usage: result.usage, costCny: estimateChatCost(result.usage, MODELS.chat),
        latencyMs, success: false,
      });
      return success({ isCat: false, message: '照片里好像没有看到猫，换一张试试？' });
    }

    // 查重仅在建档模式做
    const db = cloud.database();
    const duplicate = mode === 'draft'
      ? await findDuplicate(db, normalized.fields, imageUrl)
      : null;

    // 视觉比对多花了一次调用，把它的 token 也算进本次记账
    if (duplicate && duplicate.usage) {
      Object.keys(duplicate.usage).forEach(k => {
        totalUsage[k] = Number(totalUsage[k] || 0) + Number(duplicate.usage[k] || 0);
      });
      delete duplicate.usage;
    }

    const latencyMs = Date.now() - startedAt;
    const costCny = estimateChatCost(totalUsage, MODELS.chat);
    await logUsage({
      openid: OPENID, scene: 'vision', model: MODELS.chat,
      usage: totalUsage, costCny, latencyMs,
      extra: { detail, mode, stages, verifiedFields },
    });

    return success({
      ...normalized,
      duplicate,
      detail,
      stages,
      verifiedFields,
      verifySkipped,
      usage: totalUsage,
      costCny,
      latencyMs,
      cacheHitRate: totalUsage.inputTokens > 0
        ? Number((totalUsage.cacheHitTokens / totalUsage.inputTokens).toFixed(4))
        : 0,
    });
  } catch (err) {
    if (err instanceof AiError) {
      const map = {
        NO_KEY: 'AI 服务未配置，请联系管理员',
        BUDGET_EXCEEDED: err.message,
      GLOBAL_BUDGET_EXCEEDED: err.message,
        TIMEOUT: '识别超时了，请再试一次',
        PARSE_FAILED: err.message,
      };
      return fail(map[err.code] || err.message || '识别失败');
    }
    console.error('[aiVision] 未预期错误:', err && err.stack);
    return fail('识别失败，请稍后重试');
  }
};
