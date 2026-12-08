/**
 * aiTaskWorker 云函数 — 异步任务执行器（定时触发）
 *
 * 触发：config.json 里的 timer，每分钟一次。
 * 策略：每次只处理 1 个生图任务 —— 单张约 59 秒，再多就会撞超时，
 *      宁可多轮几次，也不要一次超时把任务烧成 failed。
 *
 * 入参：{} 或 { taskId }（手动指定重跑某个任务）
 * 出参：{ processed, succeeded, failed, details }
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const { AI_COLLECTIONS, ZHIPU } = require('./lib/config');
const { isAiOpen } = require('./lib/settings');
const { generateImage, download } = require('./lib/zhipu');
const { chatVision } = require('./lib/deepseek');
const {
  buildPosterPrompt, buildAppearancePrompt, SYSTEM_APPEARANCE,
} = require('./lib/prompts');
const { AiError } = require('./lib/http');

/** 单次最多处理几个任务（生图任务只处理 1 个） */
const MAX_POSTER_PER_RUN = 1;
/** 失败重试上限 */
const MAX_ATTEMPTS = 2;

/** 原子认领：只有把 pending 改成 running 成功的那次调用才执行 */
async function claim(db, taskId) {
  const res = await db.collection(AI_COLLECTIONS.TASKS)
    .where({ _id: taskId, status: 'pending' })
    .update({
      data: {
        status: 'running',
        progress: 10,
        startedAt: new Date(),
        updateTime: new Date(),
      },
    });
  const updated = res && res.stats ? res.stats.updated : 0;
  return updated > 0;
}

async function markDone(db, taskId, result) {
  await db.collection(AI_COLLECTIONS.TASKS).doc(taskId).update({
    data: {
      status: 'done',
      progress: 100,
      result,
      doneTime: new Date(),
      updateTime: new Date(),
    },
  });
}

async function markFailed(db, taskId, err, attempts) {
  const willRetry = attempts < MAX_ATTEMPTS;
  await db.collection(AI_COLLECTIONS.TASKS).doc(taskId).update({
    data: {
      status: willRetry ? 'pending' : 'failed',
      progress: willRetry ? 0 : 100,
      attempts,
      error: String((err && err.message) || err || '未知错误').slice(0, 300),
      updateTime: new Date(),
    },
  });
  return willRetry;
}

/**
 * 判断图片真实格式
 *
 * 不能只信 HTTP 的 content-type：实测智谱 CDN 会用 image/png 的响应头
 * 返回 JPEG 字节。所以要嗅探文件头（sniffing），content-type 只作兜底。
 *
 * @param {Buffer} buffer
 * @param {string} [contentType]
 * @returns {'jpg'|'png'}
 */
function imageExt(buffer, contentType = '') {
  const b = buffer || [];
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';   // JPEG SOI
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png'; // PNG
  return /png/i.test(contentType) ? 'png' : 'jpg';
}

/** 外形描述最多留多少字：太长会把绘图模型的注意力带偏 */
const APPEARANCE_MAX_CHARS = 160;

/**
 * 云存储 fileID → 临时外链（视觉模型只能按 URL 拉图）
 * @param {string} fileID
 * @returns {Promise<string>}
 */
async function tempUrl(fileID) {
  if (!fileID) return '';
  try {
    const res = await cloud.getTempFileURL({ fileList: [fileID] });
    const item = (res.fileList || [])[0] || {};
    return item.tempFileURL || '';
  } catch (err) {
    console.warn('[aiTaskWorker] 取封面链接失败:', err && err.message);
    return '';
  }
}

/**
 * 先让 DeepSeek 看照片，写一段外形描述
 *
 * 为什么要多这一步：档案里的颜色字段是枚举（"狸白"），
 * 画出来的猫和真实那只对不上——白袜子在哪、脸上有没有黑斑，这些只有照片知道。
 *
 * 失败不阻塞出图：拿不到描述就按原来的档案字段画，海报照样能出。
 *
 * @param {object} cat
 * @returns {Promise<{appearance:string, photoUsed:string, usage:object|null}>}
 */
async function describeCat(cat) {
  const photo = (cat.photos && cat.photos[0]) || cat.avatar || '';
  if (!photo) return { appearance: '', photoUsed: '', usage: null };

  const url = await tempUrl(photo);
  if (!url) return { appearance: '', photoUsed: '', usage: null };

  try {
    const res = await chatVision({
      prompt: buildAppearancePrompt(cat),
      imageUrl: url,
      detail: 'low',
      system: SYSTEM_APPEARANCE,
      jsonMode: false,
      effort: 'low',
      deadlineMs: 20000,
    });

    const text = String((res.message && res.message.content) || '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text || text.includes('无法识别')) {
      return { appearance: '', photoUsed: photo, usage: res.usage || null };
    }

    return {
      appearance: text.slice(0, APPEARANCE_MAX_CHARS),
      photoUsed: photo,
      usage: res.usage || null,
    };
  } catch (err) {
    console.warn('[aiTaskWorker] 外形描述失败，按档案字段画:', err && err.message);
    return { appearance: '', photoUsed: photo, usage: null };
  }
}

/** 执行生图任务 */
async function runPoster(db, task) {
  const catRes = await db.collection('cats').doc(task.catId).get();
  const cat = catRes.data;
  if (!cat) throw new AiError('猫咪档案已不存在', 'NO_CAT');

  await db.collection(AI_COLLECTIONS.TASKS).doc(task._id).update({
    data: { progress: 20, updateTime: new Date() },
  });

  // 第一步：DeepSeek 先看照片，写一段外形描述（约 5–10 秒）
  const look = await describeCat(cat);

  await db.collection(AI_COLLECTIONS.TASKS).doc(task._id).update({
    data: { progress: 40, updateTime: new Date() },
  });

  // 第二步：档案字段 + 外形描述 + 原始风格要求，合成一段提示词给 GLM-Image
  const prompt = buildPosterPrompt(cat, look.appearance);
  const img = await generateImage({ prompt, size: ZHIPU.sizes.poster });

  await db.collection(AI_COLLECTIONS.TASKS).doc(task._id).update({
    data: { progress: 80, updateTime: new Date() },
  });

  // 智谱只返回 7 天有效的签名 URL，必须转存到自己的云存储
  // download() 返回 { buffer, contentType }，别把整个对象丢给 uploadFile
  const { buffer, contentType } = await download(img.url);
  // 扩展名必须跟真实字节一致：智谱回的是 JPEG，但响应头写的是 image/png，
  // 只看 content-type 会存出「.png 里装着 JPEG」，本地打开和二次处理都会踩坑
  const cloudPath = `ai/poster/${task._id}.${imageExt(buffer, contentType)}`;
  const up = await cloud.uploadFile({ cloudPath, fileContent: buffer });

  return {
    fileId: up.fileID,
    prompt,
    // 把中间产物也存下来，方便回溯"为什么画成这样"
    appearance: look.appearance || '',
    photoUsed: look.photoUsed || '',
    requestId: img.requestId || '',
    // 如实标注：当前模型默认带水印，前端要显示"AI 生成"
    aiGenerated: true,
    watermark: true,
    provider: 'zhipu-glm-image',
  };
}

exports.main = async (event = {}) => {
  // AI 关掉时不消费队列，省下生图费用；任务留在待处理状态，重新打开后继续
  if (!(await isAiOpen())) {
    console.log('[aiTaskWorker] AI 功能已关闭，跳过本次消费');
    return { skipped: true };
  }

  const db = cloud.database();
  const _ = db.command;
  const details = [];
  let succeeded = 0;
  let failed = 0;

  try {
    let tasks = [];

    if (event.taskId) {
      const one = await db.collection(AI_COLLECTIONS.TASKS).doc(event.taskId).get();
      if (one.data) tasks = [{ ...one.data, _id: event.taskId }];
    } else {
      const res = await db.collection(AI_COLLECTIONS.TASKS)
        .where({ status: 'pending', type: 'poster' })
        .orderBy('createTime', 'asc')
        .limit(MAX_POSTER_PER_RUN)
        .get();
      tasks = res.data || [];
    }

    for (const task of tasks) {
      const ok = await claim(db, task._id);
      if (!ok) {
        details.push({ taskId: task._id, skipped: '已被其他实例认领' });
        continue;
      }

      try {
        const result = await runPoster(db, task);
        await markDone(db, task._id, result);
        succeeded++;
        details.push({ taskId: task._id, status: 'done' });
      } catch (err) {
        const attempts = Number(task.attempts || 0) + 1;
        const willRetry = await markFailed(db, task._id, err, attempts);
        failed++;
        details.push({
          taskId: task._id,
          status: willRetry ? 'retry' : 'failed',
          error: String((err && err.message) || err),
        });
        console.error('[aiTaskWorker] 任务失败:', task._id, err && err.message);
      }
    }

    // 顺便清理 3 天前已完成的记录，避免集合无限增长
    try {
      await db.collection(AI_COLLECTIONS.TASKS)
        .where({
          status: _.in(['done', 'failed']),
          updateTime: _.lt(new Date(Date.now() - 3 * 24 * 3600 * 1000)),
        })
        .remove();
    } catch (e) {
      // 清理失败不影响主流程
    }

    return {
      code: 0,
      message: 'ok',
      data: { processed: tasks.length, succeeded, failed, details },
    };
  } catch (err) {
    console.error('[aiTaskWorker] 异常:', err && err.stack);
    return { code: -1, message: 'worker 异常：' + (err && err.message), data: { details } };
  }
};
