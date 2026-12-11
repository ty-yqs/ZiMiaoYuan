/**
 * 拍照识猫页
 *
 * 链路：拍照/选图 → 压到 720px 上传云存储 → 云函数检测 → （多猫时点选）→ 提特征检索 → Top-K
 *
 * 三个必须做对的地方：
 * 1. **多猫不猜**：need_choice 时把检测框画在图上让用户点一只，第二次调用带 box，
 *    不重复上传图片（fileId 复用）。
 * 2. **框要贴准图**：显示图必须是上传图本身（方向已纠正），且用 widthFix 保持比例，
 *    不能用 aspectFill 裁切，否则归一化框会错位。
 * 3. **反馈要落库**：是它/不是/去建档 三种都写 reid_feedback，这是模型迭代的燃料。
 */

import { aiIdentify, aiIdentifyFeedback, aiIdentifyStatus } from '../../../utils/aiApi';
import { apiGetSettings } from '../../../utils/api';
import { getCachedImageUrls } from '../../../utils/imageCache';
import { chooseImage, uploadFile } from '../../../utils/util';
import { ROUTES } from '../../../utils/constants';

const MAX_EDGE = 720;

Page({
  data: {
    // checking | idle | uploading | detecting | choose_cat | identifying | result | no_cat | error
    stage: 'checking',
    loadText: '加载中…',

    photoPath: '',
    photoFileId: '',
    imgRatio: 0,          // 高/宽，用于给图片容器定高
    stageHeight: 0,

    detections: [] as Array<{ box: number[]; left: number; top: number; width: number; height: number; score: number }>,
    selectedIndex: -1,

    decision: '',
    confidence: '',
    topK: [] as Array<any>,
    queryId: '',
    modelVersion: '',
    latencyMs: 0,
    catCount: 0,

    errMsg: '',
    feedbackDone: false,
    knownCats: 0,
  },

  onLoad() {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    this.bootstrap();
  },

  async bootstrap() {
    const res = await apiGetSettings({ fresh: true });
    if (res.code === 0 && res.data) {
      if (res.data.reidOpen !== true) {
        this.setData({ stage: 'error', errMsg: '识猫功能暂未开放' });
        return;
      }
    } else {
      this.setData({ stage: 'error', errMsg: '加载失败，请下拉重试' });
      return;
    }

    const st = await aiIdentifyStatus();
    if (st.code !== 0 || !st.data || st.data.ready !== true) {
      this.setData({ stage: 'error', errMsg: '识猫功能正在准备中，请稍后再来' });
      return;
    }
    this.setData({ stage: 'idle', knownCats: Number(st.data.catCount || 0) });
  },

  onRetryBootstrap() {
    this.setData({ stage: 'checking' });
    this.bootstrap();
  },

  /** 选图 */
  async onChoose() {
    if (this.data.stage === 'uploading' || this.data.stage === 'detecting' || this.data.stage === 'identifying') return;
    try {
      const picked = await chooseImage(1);
      const path = picked.tempFilePaths[0];
      if (!path) return;
      await this.startWithPhoto(path);
    } catch (e) {
      // 用户取消
    }
  },

  /** 重新拍一张 */
  onReset() {
    this.setData({
      stage: 'idle', photoPath: '', photoFileId: '', imgRatio: 0, stageHeight: 0,
      detections: [], selectedIndex: -1, topK: [], decision: '', confidence: '',
      queryId: '', errMsg: '', feedbackDone: false, catCount: 0,
    });
  },

  /** 压图 + 上传 + 首次识别 */
  async startWithPhoto(path: string) {
    try {
      this.setData({ stage: 'uploading', loadText: '正在上传…', photoPath: path, detections: [], selectedIndex: -1, topK: [], errMsg: '', feedbackDone: false });
      await this.measureImage(path);

      let compressed = path;
      try {
        const c = await wx.compressImage({ src: path, quality: 80 });
        compressed = c.tempFilePath || path;
      } catch (e) { /* 用原图 */ }

      const cloudPath = `reid/queries/${this.datePrefix()}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`;
      // utils/util.js 的 uploadFile 复用的是 wx.uploadFile 的返回类型，拿不到 fileID，这里转 any
      const up: any = await uploadFile(compressed, cloudPath);
      const fileId = up.fileID || (up.fileId as string);
      this.setData({ photoFileId: fileId, stage: 'detecting', loadText: '正在找猫…' });

      await this.callIdentify({ fileId });
    } catch (err: any) {
      const msg = (err && (err.message || err.errMsg)) || '上传失败';
      if (/cancel/i.test(msg)) { this.onReset(); return; }
      this.setData({ stage: 'error', errMsg: `上传失败：${msg}` });
    }
  },

  datePrefix() {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  },

  /** 读图片尺寸，算出容器高度，保证检测框百分比坐标贴合图片 */
  measureImage(path: string) {
    return new Promise<void>((resolve) => {
      wx.getImageInfo({
        src: path,
        success: (info) => {
          const ratio = info.height / info.width;
          const sys = wx.getSystemInfoSync();
          const width = sys.windowWidth - 48; // 页面左右 padding
          this.setData({ imgRatio: ratio, stageHeight: Math.round(width * ratio) });
          resolve();
        },
        fail: () => resolve(),
      });
    });
  },

  /** 把归一化框转成百分比样式 */
  buildBoxes(detections: Array<{ box: number[]; score: number }>) {
    return (detections || []).map((d, i) => ({
      box: d.box,
      score: d.score,
      index: i,
      left: d.box[0] * 100,
      top: d.box[1] * 100,
      width: d.box[2] * 100,
      height: d.box[3] * 100,
    }));
  },

  /**
   * 调用识别
   * @param {{fileId:string, box?:number[]}} payload
   */
  async callIdentify(payload: { fileId: string; box?: number[] }) {
    // 兜底：没有 fileId 就别打云函数（否则云函数会返回 BAD_IMAGE，用户只看到「识别失败」）
    const fileId = payload.fileId || this.data.photoFileId;
    if (!fileId) {
      this.setData({ stage: 'idle' });
      return;
    }
    payload = { ...payload, fileId };

    this.setData({ stage: payload.box ? 'identifying' : 'detecting', loadText: payload.box ? '正在比对全库…' : '正在找猫…' });
    const res = await aiIdentify(payload);

    if (res.code !== 0) {
      const code = (res as any).reidCode || '';
      const map: Record<string, string> = {
        RATE_LIMITED: '今天识别次数用完啦，明天再来',
        REID_CLOSED: '识猫功能暂未开放',
        REID_NOT_READY: '识猫功能正在准备中',
        BAD_IMAGE: '这张图读不了，换一张试试',
        TOO_LARGE: '图片太大，换一张试试',
        BAD_BOX: '框选区域无效，重新点一下',
        TIMEOUT: '这次没看清，换一张试试',
        NO_LOGIN: '请先登录',
      };
      this.setData({ stage: 'error', errMsg: map[code] || res.message || '识别失败' });
      return;
    }

    const d = res.data || {};
    if (d.decision === 'no_cat') {
      this.setData({ stage: 'no_cat', detections: [], catCount: 0, queryId: d.queryId || '' });
      return;
    }

    if (d.decision === 'need_choice') {
      const boxes = this.buildBoxes(d.detections || []);
      this.setData({
        stage: 'choose_cat',
        detections: boxes,
        catCount: d.catCount || boxes.length,
        queryId: d.queryId || '',
      });
      return;
    }

    // match / unknown
    const topK = await this.resolveAvatars(d.topK || []);
    this.setData({
      stage: 'result',
      decision: d.decision || 'unknown',
      confidence: d.confidence || 'low',
      topK,
      queryId: d.queryId || '',
      modelVersion: d.modelVersion || '',
      latencyMs: d.latencyMs || 0,
      catCount: d.catCount || 1,
      detections: this.buildBoxes(d.detections || []),
      selectedIndex: 0,
    });
  },

  /** 头像 fileID → 本地可渲染路径 */
  async resolveAvatars(topK: Array<any>) {
    const fileIds = topK.map(x => x.avatar).filter(Boolean);
    if (!fileIds.length) return topK;
    let map: Record<string, string> = {};
    try {
      const urls = await getCachedImageUrls(fileIds);
      // getCachedImageUrls 返回数组，顺序与入参一致
      (fileIds as string[]).forEach((id, i) => { map[id] = urls[i] || ''; });
    } catch (e) { /* 头像失败不影响主流程 */ }
    return topK.map(x => ({ ...x, avatarLocal: map[x.avatar] || '' }));
  },

  /**
   * 多猫：点框即识别（少一次「确认」点击）
   */
  async onPickBox(e: WechatMiniprogram.TouchEvent) {
    const index = Number(e.currentTarget.dataset.index);
    const box = this.data.detections[index] && this.data.detections[index].box;
    if (!box) return;
    if (!this.data.photoFileId) {
      // 正常情况下这里一定有值（上传成功后才会进入 choose_cat）；没有就退回重新选图
      this.onReset();
      return;
    }
    this.setData({ selectedIndex: index });
    await this.callIdentify({ fileId: this.data.photoFileId, box });
  },

  /**
   * 点结果卡片：直接进这只猫的档案
   *
   * 点第一张 = 确认（confirm），点第二/三张 = 纠错（correct）——
   * 两者都是最有价值的反馈，不用额外再点一次「是它」。
   */
  onTapCard(e: WechatMiniprogram.TouchEvent) {
    const catId = String(e.currentTarget.dataset.catid || '');
    const rank = Number(e.currentTarget.dataset.rank || 0);
    if (!catId) return;
    this.sendFeedback(rank === 0 ? 'confirm' : 'correct', catId, rank);
    wx.navigateTo({ url: `${ROUTES.CAT_DETAIL}?catId=${catId}` });
  },

  /** 建档：记录「都不是」并带着这张图去新建档案 */
  onCreateNew() {
    this.sendFeedback('new_cat', '', 0);
    if (this.data.photoFileId) {
      wx.navigateTo({ url: `${ROUTES.UPLOAD}?fromReid=1&photoFileId=${encodeURIComponent(this.data.photoFileId)}` });
    } else {
      wx.navigateTo({ url: ROUTES.UPLOAD });
    }
  },

  /** 整图兜底（检测没找到猫但用户确信有） */
  async onAllowFullImage() {
    if (!this.data.photoFileId) return;
    await this.callIdentify({ fileId: this.data.photoFileId, allowFullImage: true } as any);
  },

  sendFeedback(action: string, chosenCatId: string, rank: number, rejectedCatIds: string[] = []) {
    if (this.data.feedbackDone) return;
    this.setData({ feedbackDone: true });
    const scores = this.data.topK.map(x => x.score);
    aiIdentifyFeedback({
      queryId: this.data.queryId,
      feedbackAction: action,
      chosenCatId,
      rejectedCatIds,
      modelVersion: this.data.modelVersion,
      scores,
    }).catch(() => { /* 反馈失败不影响用户 */ });
  },

  /** 只让流程中的按钮响应，避免连点 */
  isBusy() {
    const s = this.data.stage;
    return s === 'uploading' || s === 'detecting' || s === 'identifying';
  },

  onShareAppMessage() {
    return { title: '紫喵园 · 拍照识猫', path: ROUTES.INDEX };
  },
});
