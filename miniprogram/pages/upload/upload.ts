/**
 * 上传发现新猫页
 *
 * 用户可以：
 * - 选择图片
 * - 填写猫咪信息
 * - 上传到云存储
 * - 保存到数据库
 */
import { apiAddCat, apiUploadRecord, apiGetSettings } from '../../utils/api';
import { aiVisionPrefill, aiIdentify } from '../../utils/aiApi';
import { showToast, showLoading, hideLoading, chooseImage, requireProfile } from '../../utils/util';
const config = require('../../config/index');
const { buildPrefillPatch } = require('../../utils/aiPrefill');
const { ROUTES } = require('../../utils/constants');
const app = getApp<IAppOption>();

// 审核结果通知模板ID
const SUBSCRIBE_TMPL_ID = 'ImPQfyZeWGBqwauOUmFfI7SiCXfiNgrgb_CDt7v7U-Q';

Page({
  data: {
    // 是否为已有猫咪添加记录
    targetCatId: '',
    maxPhotos: 3,

    // ===== 猫探长 AI 预填 =====
    aiLoading: false,        // 识别进行中
    aiApplied: false,        // 本次是否已成功填入
    aiOpen: false,           // AI 总开关（关闭时整张卡片隐藏）
    aiError: '',             // 失败/非猫提示
    aiDup: null as null | {
      catId?: string;
      catName?: string;
      reason: string;
      score?: number;
      strong?: boolean;
      topK?: Array<{ catId: string; catName: string; scoreText: string; color?: string }>;
    },
    aiDupChecking: false,
    // 查重走 Re-ID，与「付费 AI 总开关 aiOpen」解耦：只要识猫开放且索引就绪就能用
    reidOpen: false,
    reidReady: false,
    aiHint: {} as Record<string, string>,   // 置信度与理由（展示用）
    aiPrefillFileId: '',     // 已上传的图（复用以避免重复上传）
    aiPrefillSource: '',     // 对应本地临时路径

    // 表单数据
    photos: [] as string[],           // 临时文件路径
    cat_name: '',
    color: '',
    gender: '',
    age: '',
    description: '',
    health: {
      sterilized: false,
      vaccinated: false,
    },

    // 选项
    colorOptions: config.CAT_COLORS.map(c => ({ text: c, value: c })),
    genderOptions: config.GENDER_OPTIONS,
    ageOptions: config.AGE_OPTIONS,

    // UI 状态
    submitting: false,
    showColorPicker: false,
    showGenderPicker: false,
    showAgePicker: false,

    // 提交开关（进入页面时再次校验，关闭则禁止提交）
    submitDisabled: false,
    submitDisabledTip: '',
  },

  onLoad(options: Record<string, string>) {
    wx.showShareMenu({ withShareTicket: false, menus: ['shareAppMessage'] });
    if (options.catId) {
      this.setData({ targetCatId: options.catId, maxPhotos: 3 });
      wx.setNavigationBarTitle({ title: '记录发现' });
    }
    // 从「拍照识猫」跳过来：把刚才那张图带进表单，省得用户再选一次
    if (options.fromReid && options.photoFileId) {
      this.prefillFromReid(decodeURIComponent(options.photoFileId));
    }
    this.checkSubmitPermission();
  },

  /** 把识猫页上传的查询图下载到本地，作为第一个照片槽 */
  async prefillFromReid(fileId: string) {
    try {
      const res = await wx.cloud.downloadFile({ fileID: fileId });
      if (res && res.tempFilePath) {
        this.setData({ photos: [res.tempFilePath] });
      }
    } catch (e) {
      // 下载失败就让用户自己重选，不打断流程
      console.warn('[upload] 识猫图预填失败:', e);
    }
  },

  /** 进入提交页时再次校验提交开关（新增猫咪→uploadOpen，发现记录→recordsOpen） */
  async checkSubmitPermission() {
    const res = await apiGetSettings();
    if (res.code !== 0 || !res.data) return;
    this.setData({
      aiOpen: res.data.aiOpen !== false,
      reidOpen: res.data.reidOpen === true,
      reidReady: res.data.reidReady === true,
    });
    const isRecord = !!this.data.targetCatId;
    const allowed = isRecord
      ? res.data.recordsOpen === true
      : res.data.uploadOpen === true;
    if (!allowed) {
      this.setData({
        submitDisabled: true,
        submitDisabledTip: isRecord ? '当前暂不开放提交发现记录' : '当前暂不开放提交新猫咪',
      });
    }
  },

  /** 表单输入 */
  onFieldChange(e: WechatMiniprogram.CustomEvent) {
    const { field } = e.currentTarget.dataset;
    if (field) {
      this.setData({ [field]: e.detail });
    }
  },

  /**
   * 把本地图传到云存储并返回 fileID（同一张图只传一次）
   * 预填与查重共用，避免用户点两下就传两遍。
   */
  async ensureUploaded(source: string): Promise<string> {
    if (this.data.aiPrefillSource === source && this.data.aiPrefillFileId) {
      return this.data.aiPrefillFileId;
    }
    let localPath = source;
    try {
      const compressed = await wx.compressImage({ src: source, quality: 80 });
      localPath = compressed.tempFilePath;
    } catch (e) { /* 压缩失败用原图 */ }
    const cloudPath = `${config.STORAGE_PREFIX.RECORD_PHOTO}ai_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`;
    const up = await wx.cloud.uploadFile({ cloudPath, filePath: localPath });
    this.setData({ aiPrefillFileId: up.fileID, aiPrefillSource: source });
    return up.fileID;
  },

  /** 选到第一张图就自动查重（不等用户点 AI 按钮） */
  async autoCheckDuplicate() {
    if (this.data.targetCatId) return;              // 给已有猫加记录，不需要查重
    if (!this.data.reidOpen || !this.data.reidReady) return;
    const source = this.data.photos[0];
    if (!source) return;
    try {
      const fileId = await this.ensureUploaded(source);
      await this.checkDuplicate(fileId);
    } catch (e) {
      console.warn('[Upload] 自动查重失败:', e);
    }
  },

  /** 选择图片 */
  async onChooseImage() {
    try {
      const maxCount = this.data.maxPhotos;
      const remaining = maxCount - this.data.photos.length;
      if (remaining <= 0) {
        showToast(`最多上传${maxCount}张图片`, 'error');
        return;
      }
      const res = await chooseImage(remaining);
      const before = this.data.photos.length;
      this.setData({
        photos: [...this.data.photos, ...res.tempFilePaths],
      });
      // 第一次加图就顺手查重：用户拍完立刻知道「是不是已经建过档」
      if (before === 0) this.autoCheckDuplicate();
    } catch (err) {
      // 用户取消选择
    }
  },

  /** 删除图片 */
  onDeleteImage(e: WechatMiniprogram.TouchEvent) {
    const { index } = e.currentTarget.dataset;
    const photos = [...this.data.photos];
    photos.splice(index, 1);
    // 照片变了，之前的查重结论就不成立了，清掉避免误导
    this.setData({ photos, aiDup: null, aiDupChecking: false });
  },

  /** 压缩图片列表，返回压缩后的临时文件路径 */
  compressImages(filePaths: string[]): Promise<string[]> {
    return Promise.all(
      filePaths.map(path =>
        wx.compressImage({ src: path, quality: 80 }).then(res => res.tempFilePath)
      )
    );
  },

  /** 提交表单 */
  async onSubmit() {
    // 检查是否已设置昵称和头像
    if (!requireProfile()) return;

    // 提交开关已关闭则拦截
    if (this.data.submitDisabled) {
      showToast(this.data.submitDisabledTip);
      return;
    }

    // 验证：图片始终必填
    if (this.data.photos.length === 0) {
      showToast('请至少选择一张图片', 'error');
      return;
    }

    // 新建猫咪模式：除备注外均必填
    if (!this.data.targetCatId) {
      if (!this.data.color) {
        showToast('请选择猫咪毛色', 'error');
        return;
      }
      if (!this.data.gender) {
        showToast('请选择猫咪性别', 'error');
        return;
      }
      if (!this.data.age) {
        showToast('请选择猫咪年龄', 'error');
        return;
      }
    }

    if (this.data.submitting) return;

    // 必须在 tap 手势回调中直接调用，不能等异步完成后
    this.requestSubscribe();

    this.setData({ submitting: true });
    showLoading('压缩中...');

    try {
      // Step 1: 压缩图片（减少上行流量和存储占用）
      const compressedPaths = await this.compressImages(this.data.photos);

      // Step 2: 上传图片到云存储
      showLoading('上传中...');
      const cloudFileIds: string[] = [];
      for (const filePath of compressedPaths) {
        const cloudPath = `${config.STORAGE_PREFIX.CAT_PHOTO}${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`;
        const uploadRes = await wx.cloud.uploadFile({ cloudPath, filePath });
        cloudFileIds.push(uploadRes.fileID);
      }

      // Step 3: 如果是为已有猫咪添加记录
      if (this.data.targetCatId) {
        const res = await apiUploadRecord({
          catId: this.data.targetCatId,
          photos: cloudFileIds,
        });

        hideLoading();

        if (res.code === 0) {
          showToast('记录成功，等待管理员审核', 'success');
          setTimeout(() => wx.navigateBack(), 1500);
        } else {
          showToast(res.message || '提交失败', 'error');
        }
      } else {
        // Step 4: 新建猫咪 + 记录
        const res = await apiAddCat({
          cat_name: this.data.cat_name,
          photos: cloudFileIds,
          avatar: cloudFileIds[0], // 第一张作为头像
          gender: this.data.gender || 'unknown',
          age: this.data.age || 'unknown',
          color: this.data.color,
          description: this.data.description,
          health: this.data.health,
        });

        // 先隐藏 loading，再显示结果 toast（两者共享原生组件，否则 hideLoading 会关掉 toast）
        hideLoading();

        if (res.code === 0) {
          showToast('提交成功，等待审核', 'success');
          setTimeout(() => wx.navigateBack(), 2500);
        } else {
          showToast(res.message || '提交失败', 'error');
        }
      }

    } catch (err: any) {
      console.error('[Upload] 提交失败:', err);
      hideLoading();
      showToast('网络异常，请重试', 'error');
    } finally {
      this.setData({ submitting: false });
    }
  },

  // ============ 猫探长 AI 预填 ============

  /** 调用 AI 识别第一张照片并回填表单 */
  async onAiPrefill() {
    if (this.data.aiLoading) return;

    if (!this.data.photos.length) {
      showToast('请先选择一张猫咪照片');
      return;
    }

    const source = this.data.photos[0];
    this.setData({ aiLoading: true, aiError: '' });
    showLoading('猫探长识别中…');

    try {
      // 同一张图复用已上传的 fileID，避免重复占用存储
      const fileId = await this.ensureUploaded(source);

      const res = await aiVisionPrefill({ imageFileId: fileId, mode: 'draft' });

      if (res.code !== 0 || !res.data) {
        this.setData({ aiError: res.message || '识别失败，请手动填写' });
        return;
      }

      const data = res.data;

      // 明确识别不到猫
      if (data.isCat === false) {
        this.setData({ aiError: data.message || '照片里好像没有猫' });
        return;
      }

      // 映射逻辑抽在 utils/aiPrefill.js：可单测，且不会因为页面改动而悄悄变
      const patch = {
        ...buildPrefillPatch(data),
        aiPrefillFileId: fileId,
        aiPrefillSource: source,
      };

      this.setData(patch);

      // 查重交给 Re-ID（全库特征检索，云函数 CPU，边际成本≈0）；
      // 不 await，先把字段填好让用户开始核对，查重结果回来了再更新卡片。
      this.checkDuplicate(fileId);

      const low: string[] = patch.lowFields || [];
      // 低置信度的字段现在不会自动填，所以要明确告诉用户"没帮你填"，
      // 否则他会以为 AI 漏了或者自己漏看了
      if (low.length) {
        showToast(`已填好有把握的字段；${low.join('、')}没帮我填，请自己选`);
      } else {
        showToast('已自动填入，请核对');
      }
    } catch (err: any) {
      console.error('[Upload] AI 预填失败:', err);
      this.setData({ aiError: '识别失败，先手动填一下也可以' });
    } finally {
      hideLoading();
      this.setData({ aiLoading: false });
    }
  },

  /**
   * 用拍照识猫（Re-ID）做查重
   *
   * 为什么不用视觉模型比对：Re-ID 是全库特征检索，能跟所有已建档的猫比、
   * 结果带可解释的相似度，而且跑在云函数 CPU 上不额外花钱。
   * 视觉模型只保留「填表字段」这一件事。
   */
  async checkDuplicate(fileId: string) {
    // 分数 ≥ 这个值才提示「很可能是同一只」。
    // 依据是留一验证：同一只猫不同照片的相似度中位数约 0.48、p75 约 0.54；
    // 0.55 以上基本可以放心提示"高度相似"，以下只说"最像的是谁"。
    const STRONG_SCORE = 0.55;
    this.setData({ aiDupChecking: true, aiDup: null });
    try {
      const res = await aiIdentify({ fileId });
      if (res.code !== 0 || !res.data) {
        this.setData({ aiDupChecking: false });
        return;
      }
      const d = res.data;
      // 多猫图（need_choice）/ 没检测到猫：没有明确的单只候选，不做查重提示
      if (d.decision === 'need_choice' || d.decision === 'no_cat') {
        this.setData({ aiDupChecking: false });
        return;
      }
      const topK = (d.topK || []).filter((x: any) => x && x.catId);
      if (!topK.length) {
        this.setData({ aiDupChecking: false });
        return;
      }
      const top = topK[0];
      const pct = (v: number) => `${Math.round(Number(v || 0) * 100)}%`;
      const strong = Number(top.score) >= STRONG_SCORE;

      this.setData({
        aiDupChecking: false,
        // 注意：这里**绝不能**改 reidOpen/reidReady。
        // 它们决定「自动查重是否可用」，一旦被写成 false，
        // autoCheckDuplicate 的守卫会直接 return，查重卡片从此再不出现（用户会重复建档）。
        aiDup: {
          catId: top.catId,
          catName: top.catName || '未命名猫咪',
          score: top.score,
          strong,
          reason: strong
            ? `照片和「${top.catName || '该档案'}」高度相似（${pct(top.score)}），大概率已经建过档`
            : `最像的是「${top.catName || '该档案'}」（${pct(top.score)}），但不太确定是同一只`,
          topK: topK.slice(0, 3).map((x: any) => ({
            catId: x.catId,
            catName: x.catName || '未命名',
            scoreText: pct(x.score),
            color: x.color || '',
          })),
        },
      });
    } catch (err) {
      console.warn('[Upload] Re-ID 查重失败（不影响填表）:', err);
      this.setData({ aiDupChecking: false });
    }
  },

  /** 查看 AI 提示的疑似重复档案 */
  onOpenDupCat(e: WechatMiniprogram.TouchEvent) {
    const { catid } = e.currentTarget.dataset;
    if (!catid) return;
    // 详情页读的是 catId（小程序码走 scene），这里必须用同名参数，
    // 传 ?id= 会被当成"没带猫咪信息"，直接落到「猫咪不存在」
    wx.navigateTo({ url: `${ROUTES.CAT_DETAIL}?catId=${catid}` });
  },

  // ============ 健康状态 ============
  onToggleSterilized() {
    this.setData({ 'health.sterilized': !this.data.health.sterilized });
  },
  onToggleVaccinated() {
    this.setData({ 'health.vaccinated': !this.data.health.vaccinated });
  },

  /** 请求订阅审核结果通知 */
  requestSubscribe() {
    wx.requestSubscribeMessage({
      tmplIds: [SUBSCRIBE_TMPL_ID],
      success: (res: any) => {
        console.log('[Upload] 订阅结果:', res);
      },
      fail: (err: any) => {
        console.log('[Upload] 订阅失败:', err);
      },
    });
  },

  onShareAppMessage() {
    return { title: '发现新猫', path: '/pages/upload/upload' };
  },

  // ============ 选择器 ============
  onShowColorPicker() {
    this.setData({ showColorPicker: true });
  },
  onCloseColorPicker() {
    this.setData({ showColorPicker: false });
  },
  onSelectColor(e: WechatMiniprogram.TouchEvent) {
    const { value } = e.currentTarget.dataset;
    this.setData({ color: value, showColorPicker: false });
  },
  onShowGenderPicker() {
    this.setData({ showGenderPicker: true });
  },
  onCloseGenderPicker() {
    this.setData({ showGenderPicker: false });
  },
  onSelectGender(e: WechatMiniprogram.TouchEvent) {
    const { value } = e.currentTarget.dataset;
    this.setData({ gender: value, showGenderPicker: false });
  },
  onShowAgePicker() {
    this.setData({ showAgePicker: true });
  },
  onCloseAgePicker() {
    this.setData({ showAgePicker: false });
  },
  onSelectAge(e: WechatMiniprogram.TouchEvent) {
    const { value } = e.currentTarget.dataset;
    this.setData({ age: value, showAgePicker: false });
  },
});
