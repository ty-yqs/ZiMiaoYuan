/**
 * 领养海报页
 *
 * 生图是慢操作（实测约 55 秒），所以走「创建任务 → 轮询状态」的异步链路，
 * 页面全程有进度反馈，用户可以中途退出，任务仍在云端继续跑。
 *
 * 注意「退出去还能回来看到」这件事必须真的做到：页面一旦卸载，内存里的
 * taskId 就没了，所以要把 taskId 按 catId 存进本地缓存，下次进来先续上。
 */

import { aiTaskCreate, aiTaskStatus, aiTaskLatest, aiPosterQr } from '../../../utils/aiApi';
import { markAiPageLoading, checkAiOpen, leaveAiPage } from '../../../utils/aiGate';
import { apiGetCatDetail } from '../../../utils/api';
import { showToast, showLoading, hideLoading } from '../../../utils/util';

const { AGE_LABEL, GENDER_LABEL } = require('../../../config/ai');

const POLL_INTERVAL = 2500;
const POLL_MAX_TRIES = 72; // 3 分钟

/** 画布尺寸：与智谱返回的海报一致（1056×1568），按 1:1 叠字 */
const CANVAS_W = 1056;
const CANVAS_H = 1568;

/** 每只猫记住自己的任务号，页面重进时用来续上 */
const taskKey = (catId: string) => `poster_task_${catId}`;

Page({
  data: {
    catId: '',
    catName: '',
    status: 'idle' as 'idle' | 'queued' | 'running' | 'done' | 'failed',
    taskId: '',
    fileId: '',
    errMsg: '',
    progress: 0,
    elapsed: 0,
    reused: false,

    // 合成后的海报（AI 图 + 文字排版）；失败时为空，页面退回展示原图
    composedPath: '',
    composing: false,
    // 这张海报是不是之前就有的（用来把文案从"刚画好"换成"已有"）
    fromCache: false,
    cat: null as any,

    // 是否还在确认"有没有现成海报 / 有没有在跑的任务"
    // 为 true 时不要露出「生成」按钮：先确认没有，才允许新建，避免白花一次钱
    checking: true,

    // AI 开关校验是否已通过。false 时整页只显示「加载中」，
    // 不露出任何与 AI 相关的标题、按钮或图片
    aiReady: false,
  },

  stopped: false,
  timer: null as any,

  async onLoad(options: Record<string, string>) {
    // 校验没结束前，导航栏标题也只显示「加载中」，页面只渲染加载态
    markAiPageLoading();
    this.setData({ checking: true });

    // AI 开关走 fresh 请求：管理员关掉后立刻生效，不吃会话缓存
    const gate = await checkAiOpen();
    if (!gate.allowed) {
      leaveAiPage(gate.reason || 'closed');
      return;
    }

    const catId = options.catId || '';
    const catName = options.catName ? decodeURIComponent(options.catName) : '';
    this.setData({ catId, catName, aiReady: true });
    wx.setNavigationBarTitle({ title: catName ? `${catName}的领养海报` : '领养海报' });

    this.loadCat(catId);
    await this.resolveInitialState(catId);
  },

  /**
   * 进页面先确认状态，再决定露出哪个按钮
   *
   * 顺序不能反：先查 90 天内有没有画好的海报，再查有没有在跑的任务，
   * 两样都没有才把「生成领养海报」按钮放出来。
   * 否则用户会在查询期间看到按钮、点一下又撞上"已有任务"，或者重复花钱。
   */
  async resolveInitialState(catId: string) {
    try {
      // 90 天内画过就直接展示，不给"生成"按钮——省用户一次等待，也省一次 ¥0.1
      const hasRecent = await this.showLatestIfAny(catId);
      if (hasRecent) return;
      await this.resumeIfAny(catId);
    } catch (err) {
      // 查询本身失败时不要把用户卡在"确认中"，退回到可以主动生成的状态
      console.warn('[Poster] 初始化状态确认失败:', err);
    } finally {
      this.setData({ checking: false });
    }
  },

  /**
   * 有近期海报就直接显示
   * @returns {Promise<boolean>} 是否已经展示出海报
   */
  async showLatestIfAny(catId: string): Promise<boolean> {
    if (!catId) return false;
    try {
      const res = await aiTaskLatest(catId);
      const d = res && res.code === 0 ? res.data : null;
      if (!d || !d.found || !d.result || !d.result.fileId) return false;

      this.setData({
        status: 'done',
        taskId: d.taskId || '',
        fileId: d.result.fileId,
        progress: 100,
        elapsed: 0,
        fromCache: true,
      });
      this.composePoster(d.result.fileId);
      return true;
    } catch (e) {
      return false;
    }
  },

  /** 拉一次档案：海报上的名字/毛色/年龄/性别/绝育都要用 */
  async loadCat(catId: string) {
    if (!catId) return;
    try {
      const res = await apiGetCatDetail(catId);
      if (res.code === 0 && res.data) {
        const d = res.data.cat || res.data;
        this.setData({
          cat: d,
          catName: d.cat_name || this.data.catName,
        });
      }
    } catch (e) {
      // 拿不到档案就只叠名字，不影响看图
    }
  },

  /** 海报上的文案（全部来自档案，不编） */
  buildCaption(): { name: string; line: string; desc: string } {
    const c: any = this.data.cat || {};
    const parts: string[] = [];
    if (c.color) parts.push(c.color);
    const age = AGE_LABEL[c.age];
    if (age && c.age !== 'unknown') parts.push(age);
    const gender = GENDER_LABEL[c.gender];
    if (gender && c.gender !== 'unknown') parts.push(gender);
    if (c.health && c.health.sterilized) parts.push('已绝育');
    return {
      name: c.cat_name || this.data.catName || '待领养的猫',
      line: parts.join(' · '),
      desc: String(c.description || '').replace(/\s+/g, ' ').slice(0, 34),
    };
  },

  /**
   * 取小程序码的本地临时路径
   *
   * 专属码生成不出来时后端会退回静态二维码，前端不需要区分。
   * 拿不到就返回空串——海报少个二维码也要能出。
   */
  async loadQrPath(catId: string): Promise<{ path: string; kind: string }> {
    if (!catId) return { path: '', kind: '' };
    try {
      const res = await aiPosterQr(catId);
      const d = res && res.code === 0 ? res.data : null;
      if (!d || !d.fileId) {
        console.warn('[Poster] 没拿到二维码:', res && res.message);
        return { path: '', kind: '' };
      }
      const dl = await wx.cloud.downloadFile({ fileID: d.fileId });
      return { path: dl.tempFilePath || '', kind: d.kind || '' };
    } catch (err) {
      console.warn('[Poster] 二维码下载失败:', err);
      return { path: '', kind: '' };
    }
  },

  /**
   * 把 AI 图和小程序排版的文字合成一张
   *
   * 为什么在前端做：生图模型写中文必乱码，字必须由我们画。
   * 合成失败不影响看原图——只是少一层文字。
   */
  async composePoster(fileId: string) {
    if (!fileId) return;
    this.setData({ composing: true, composedPath: '' });

    try {
      // 图和小程序码并行拿，少等一会儿
      const [dl, qr] = await Promise.all([
        wx.cloud.downloadFile({ fileID: fileId }),
        this.loadQrPath(this.data.catId),
      ]);
      const qrPath = qr.path;

      const canvas = await new Promise<any>((resolve, reject) => {
        wx.createSelectorQuery()
          .select('#posterCanvas')
          .fields({ node: true, size: true } as any)
          .exec((res: any[]) => {
            const node = res && res[0] && res[0].node;
            node ? resolve(node) : reject(new Error('画布不可用'));
          });
      });

      canvas.width = CANVAS_W;
      canvas.height = CANVAS_H;
      const ctx = canvas.getContext('2d');

      const img = canvas.createImage();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error('图片载入失败'));
        img.src = dl.tempFilePath;
      });

      // 二维码要先 load 完才能同步画进 canvas，
      // 否则 canvasToTempFilePath 会在图片到位前就截屏
      let qrImg: any = null;
      if (qrPath) {
        try {
          qrImg = canvas.createImage();
          await new Promise<void>((resolve) => {
            qrImg.onload = () => resolve();
            qrImg.onerror = () => { qrImg = null; resolve(); };
            qrImg.src = qrPath;
          });
        } catch (e) {
          qrImg = null;
        }
      }

      ctx.drawImage(img, 0, 0, CANVAS_W, CANVAS_H);
      this.drawCaption(ctx, this.buildCaption(), qrImg, qr.kind);

      const out = await new Promise<any>((resolve, reject) => {
        wx.canvasToTempFilePath({
          canvas,
          fileType: 'jpg',
          quality: 0.92,
          success: resolve,
          fail: reject,
        } as any);
      });

      this.setData({ composedPath: out.tempFilePath, composing: false });
    } catch (err) {
      console.warn('[Poster] 叠字失败，退回原图:', err);
      this.setData({ composing: false });
    }
  },

  /**
   * 在画布底部画文字条 + 小程序码
   *
   * 布局（1056×1568）：
   *   左上：猫名（大字）
   *   其下：毛色 · 年龄 · 性别 · 绝育
   *   其下：档案里的一句话介绍
   *   右侧：二维码白底卡片（扫码进这只猫的详情页）
   *   左下：紫喵园署名
   */
  drawCaption(
    ctx: any,
    cap: { name: string; line: string; desc: string },
    qrImg: any,
    qrKind: string
  ) {
    const W = CANVAS_W;
    const H = CANVAS_H;
    const pad = 72;

    // 二维码卡片：右下角，白底不透明，避免贴在海报上糊成一团
    const QR_SIZE = 210;
    const QR_PAD = 24;                      // 白卡内边距
    const QR_BOX = QR_SIZE + QR_PAD * 2;
    const qrX = W - pad - QR_BOX;
    const qrY = H - pad - QR_BOX - 84;      // 上方留出页脚

    // 底部渐变压暗，保证白字可读（海报主体在中间，压底部不挡猫）
    const grad = ctx.createLinearGradient(0, H * 0.58, 0, H);
    grad.addColorStop(0, 'rgba(28, 28, 30, 0)');
    grad.addColorStop(0.5, 'rgba(28, 28, 30, 0.74)');
    grad.addColorStop(1, 'rgba(28, 28, 30, 0.94)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, H * 0.58, W, H * 0.42);

    // 二维码白卡
    if (qrImg) {
      ctx.fillStyle = '#FFFFFF';
      const r = 18;
      ctx.beginPath();
      ctx.moveTo(qrX + r, qrY);
      ctx.lineTo(qrX + QR_BOX - r, qrY);
      ctx.quadraticCurveTo(qrX + QR_BOX, qrY, qrX + QR_BOX, qrY + r);
      ctx.lineTo(qrX + QR_BOX, qrY + QR_BOX - r);
      ctx.quadraticCurveTo(qrX + QR_BOX, qrY + QR_BOX, qrX + QR_BOX - r, qrY + QR_BOX);
      ctx.lineTo(qrX + r, qrY + QR_BOX);
      ctx.quadraticCurveTo(qrX, qrY + QR_BOX, qrX, qrY + QR_BOX - r);
      ctx.lineTo(qrX, qrY + r);
      ctx.quadraticCurveTo(qrX, qrY, qrX + r, qrY);
      ctx.closePath();
      ctx.fill();
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    // 文字可用宽度：给右侧二维码让出位置
    const textMaxW = qrImg ? qrX - pad - 24 : W - pad * 2;
    const fit = (font: string, text: string) => {
      ctx.font = font;
      if (ctx.measureText(text).width <= textMaxW) return text;
      let t = text;
      while (t.length > 1 && ctx.measureText(t + '…').width > textMaxW) t = t.slice(0, -1);
      return t + '…';
    };

    // 名字
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(fit('bold 92px sans-serif', cap.name), pad, H - 336);

    // 基本信息
    if (cap.line) {
      ctx.fillStyle = '#D9F0E4';
      ctx.fillText(fit('42px sans-serif', cap.line), pad, H - 258);
    }

    // 一句话介绍
    if (cap.desc) {
      ctx.fillStyle = 'rgba(255,255,255,0.86)';
      ctx.fillText(fit('34px sans-serif', cap.desc), pad, H - 186);
    }

    // 署名（左下）
    ctx.fillStyle = 'rgba(255,255,255,0.72)';
    ctx.font = '28px sans-serif';
    ctx.fillText('紫喵园 · 校园流浪猫档案', pad, H - 72);

    // 二维码底下的引导语
    if (qrImg) {
      // 专属码能直接落到这只猫的详情页；静态兜底码只能引导进小程序
      const label = qrKind === 'cat' ? '扫码看它的档案' : '扫码进入紫喵园';
      ctx.font = '26px sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.textAlign = 'center';
      ctx.fillText(label, qrX + QR_BOX / 2, qrY + QR_BOX + 34);
    }

    // 画二维码本体（图片已在外面加载好，这里同步画完）
    if (qrImg) {
      ctx.drawImage(qrImg, qrX + QR_PAD, qrY + QR_PAD, QR_SIZE, QR_SIZE);
    }
  },

  /**
   * 上次退出时如果还有任务在跑，这次进来接着轮询；
   * 已经画完的直接显示，不用再花一次钱。
   */
  async resumeIfAny(catId: string) {
    if (!catId) return;
    let taskId = '';
    try {
      taskId = (wx.getStorageSync(taskKey(catId)) || '') as string;
    } catch (e) {
      return;
    }
    if (!taskId) return;

    this.stopped = false;

    // 先自己查一次：任务可能已经完成，也可能早被云端清理掉了。
    // 后者如果直接开始轮询，会空转三分钟才报错。
    let res;
    try {
      res = await aiTaskStatus({ taskId });
    } catch (e) {
      res = { code: -1 } as any;
    }
    if (!res || res.code !== 0 || !res.data) {
      try { wx.removeStorageSync(taskKey(catId)); } catch (e) { /* 忽略 */ }
      this.setData({ taskId: '', status: 'idle' });
      return;
    }

    this.setData({ taskId, status: 'running', elapsed: 0 });
    const finished = await this.refreshOnce(taskId);
    if (finished) return;

    this.poll(taskId);
  },

  onUnload() {
    this.stopped = true;
    this.clearTimer();
  },

  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  },

  async onGenerate(e: WechatMiniprogram.TouchEvent) {
    const force = e && e.currentTarget && e.currentTarget.dataset
      ? e.currentTarget.dataset.force === 'true'
      : false;

    if (!this.data.catId) {
      showToast('缺少猫咪信息');
      return;
    }
    // 还在确认有没有现成海报时不允许新建任务，避免重复花钱
    if (this.data.checking) return;
    if (this.data.status === 'queued' || this.data.status === 'running') return;

    this.stopped = false;
    this.setData({
      status: 'queued', errMsg: '', fileId: '', progress: 0, elapsed: 0,
      composedPath: '', fromCache: false,
    });

    try {
      const res = await aiTaskCreate({ type: 'poster', catId: this.data.catId, force });
      if (res.code !== 0 || !res.data) {
        this.setData({ status: 'failed', errMsg: res.message || '创建任务失败' });
        return;
      }
      const { taskId, status, reused } = res.data;
      this.setData({ taskId, reused: !!reused });
      try { wx.setStorageSync(taskKey(this.data.catId), taskId); } catch (e) { /* 存不下不影响本次生成 */ }

      if (status === 'done') {
        await this.refreshOnce(taskId);
        return;
      }
      this.setData({ status: 'running' });
      this.poll(taskId);
    } catch (err) {
      console.error('[Poster] 创建任务失败:', err);
      this.setData({ status: 'failed', errMsg: '网络不太好，请重试' });
    }
  },

  /** 轮询任务状态直到有结论 */
  poll(taskId: string) {
    let tries = 0;
    const startedAt = Date.now();

    const tick = async () => {
      if (this.stopped) return;
      tries++;
      this.setData({ elapsed: Math.round((Date.now() - startedAt) / 1000) });

      const stop = await this.refreshOnce(taskId);
      if (stop) return;

      if (tries >= POLL_MAX_TRIES) {
        this.setData({
          status: 'failed',
          errMsg: '等了太久还没好，可能是云端排队。稍后回来再点一次。',
        });
        return;
      }
      this.timer = setTimeout(tick, POLL_INTERVAL);
    };

    this.timer = setTimeout(tick, POLL_INTERVAL);
  },

  /** 查一次状态；返回 true 表示已到终态 */
  async refreshOnce(taskId: string): Promise<boolean> {
    try {
      const res = await aiTaskStatus({ taskId });
      if (res.code !== 0 || !res.data) {
        return false;
      }
      const t = res.data;

      if (t.status === 'done' && t.result && t.result.fileId) {
        try { wx.removeStorageSync(taskKey(this.data.catId)); } catch (e) { /* 清不掉也不影响展示 */ }
        this.setData({
          status: 'done',
          fileId: t.result.fileId,
          progress: 100,
          elapsed: Math.round((Date.now() - Number(t.createTime ? new Date(t.createTime).getTime() : Date.now())) / 1000),
        });
        // 图拿到了就叠字；失败不影响看图
        this.composePoster(t.result.fileId);
        return true;
      }
      if (t.status === 'failed') {
        try { wx.removeStorageSync(taskKey(this.data.catId)); } catch (e) { /* 忽略 */ }
        this.setData({ status: 'failed', errMsg: t.error || '生成失败，换一只猫试试？' });
        return true;
      }
      this.setData({ status: 'running', progress: t.progress || 30 });
      return false;
    } catch (err) {
      console.error('[Poster] 查询状态失败:', err);
      return false;
    }
  },

  onPreview() {
    const url = this.data.composedPath || this.data.fileId;
    if (!url) return;
    wx.previewImage({ urls: [url], current: url });
  },

  async onSave() {
    if (!this.data.fileId) return;
    showLoading('保存中…');
    try {
      // 有合成图就存合成图（带名字和基本信息），没有才退回原图
      let filePath = this.data.composedPath;
      if (!filePath) {
        const dl = await wx.cloud.downloadFile({ fileID: this.data.fileId });
        filePath = dl.tempFilePath;
      }
      await new Promise<void>((resolve, reject) => {
        wx.saveImageToPhotosAlbum({
          filePath,
          success: () => resolve(),
          fail: (err: any) => reject(err),
        });
      });
      hideLoading();
      showToast('已保存到相册', 'success');
    } catch (err: any) {
      hideLoading();
      const msg = String((err && (err.errMsg || err.message)) || '');
      if (msg.indexOf('auth deny') >= 0 || msg.indexOf('auth denied') >= 0) {
        showToast('需要相册权限，请在设置里开启');
      } else {
        showToast('保存失败');
      }
    }
  },

  onRegenerate() {
    this.onGenerate({ currentTarget: { dataset: { force: 'true' } } } as any);
  },

  onGoChat() {
    const { catId, catName } = this.data;
    wx.navigateTo({
      url: `/pages/ai/chat/chat?catId=${catId}&catName=${encodeURIComponent(catName)}`,
    });
  },
});
