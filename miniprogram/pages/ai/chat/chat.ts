/**
 * 猫探长对话页
 *
 * 能力：
 * - 文本提问 → aiAgent（多步工具调用，展示思考过程与工具轨迹）
 * - 顶部只有一个「显示/收起思考过程」开关（用量、成本、命中率都是内部指标，不对用户暴露）
 * - 带 catId 进入时切换为「猫猫人格」模式
 */

import { aiAgentChat } from '../../../utils/aiApi';
import { markAiPageLoading, checkAiOpen, leaveAiPage } from '../../../utils/aiGate';
import { getCachedImageUrls } from '../../../utils/imageCache';
import { parseMarkdown } from '../../../utils/markdown';
import { showToast } from '../../../utils/util';
import { ROUTES } from '../../../utils/constants';

const { AGE_LABEL, GENDER_LABEL } = require('../../../config/ai');

/**
 * 思考过程超过这个字数就折叠
 *
 * 和 wxss 里的 max-height: 320rpx 对应：22rpx 字号 × 1.6 行高 ≈ 35rpx 一行，
 * 一屏约 9 行、每行约 18 字。宁可估小一点，也不要出现"没折叠但内容溢出"。
 */
const REASONING_CLIP_CHARS = 160;

/** 后端返回的卡片原始数据 */
interface CatCardRaw {
  catId: string;
  name: string;
  avatar?: string;
  color?: string;
  age?: string;
  gender?: string;
  missing?: boolean;
  adopted?: boolean;
  passedAway?: boolean;
}

/** 前端加工后用于渲染的卡片 */
interface CatCardItem {
  catId: string;
  name: string;
  avatarUrl: string;
  metaLine: string;
  badge: string;
  badgeType: '' | 'missing' | 'adopted' | 'away';
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /**
   * 助手消息的 Markdown 解析结果（见 utils/markdown.js）
   *
   * 为什么在 JS 侧解析而不在 wxml 里做：小程序模板只能做取值和简单运算，
   * 没法跑正则，所以必须提前把 text 编译成结构化块。
   */
  blocks?: any[];
  /**
   * 这条回答关联的猫咪卡片（由 aiAgent 返回，已在前端补齐头像与展示字段）
   *
   * 为什么由后端决定显示哪些猫：模型自己不知道"我提到了哪几只"，
   * 而工具调用轨迹里是确定的，从那里取比解析回答文本可靠得多。
   */
  cards?: CatCardItem[];
  reasoning?: string;
  /** 思考过程是否超过一屏——超了才显示「展开全部」 */
  reasoningLong?: boolean;
  /** 当前消息的思考过程是否已展开（逐条独立，切换总开关不会丢） */
  reasoningOpen?: boolean;
  tools?: { id: string; name: string; ok: boolean }[];
  degraded?: boolean;
}

Page({
  data: {
    messages: [] as ChatMessage[],
    input: '',
    sending: false,

    // 会话
    sessionId: '',
    mode: 'agent' as 'agent' | 'persona',
    catId: '',
    catName: '',

    showReasoning: false,
    scrollInto: '',

    // AI 开关校验是否已通过。false 时整页只显示「加载中」，
    // 不能露出任何与 AI 相关的标题、气泡或按钮
    aiReady: false,
  },

  msgSeq: 0,

  async onLoad(options: Record<string, string>) {
    // 校验没结束前，导航栏标题也只显示「加载中」，页面只渲染加载态
    markAiPageLoading();

    // AI 开关走 fresh 请求：管理员关掉后立刻生效，不吃会话缓存
    const gate = await checkAiOpen();
    if (!gate.allowed) {
      leaveAiPage(gate.reason || 'closed');
      return;
    }

    // 校验通过后才恢复真正的标题并渲染页面
    this.setData({ aiReady: true });

    if (options.catId) {
      this.setData({
        catId: options.catId,
        mode: 'persona',
        catName: options.catName ? decodeURIComponent(options.catName) : '',
      });
      wx.setNavigationBarTitle({
        title: this.data.catName ? `和${this.data.catName}聊聊` : '和猫猫聊聊',
      });
    } else {
      wx.setNavigationBarTitle({ title: '猫探长' });
    }

    this.greet();
  },

  onShow() {
    // 首次 onShow 发生在 onLoad 校验完成前，此时 aiReady 还是 false，不重复请求；
    // 从详情页/后台回来时再确认一次，管理员刚关掉 AI 就立即退出
    if (!this.data.aiReady) return;
    this.recheckAiOpen();
  },

  async recheckAiOpen() {
    const gate = await checkAiOpen();
    if (!gate.allowed) {
      this.setData({ aiReady: false });
      leaveAiPage(gate.reason || 'closed');
    }
  },

  /** 开场白（本地生成，不花钱） */
  greet() {
    const text = this.data.mode === 'persona'
      ? `喵……${this.data.catName || '我'}在这。想聊什么？`
      : '我是猫探长 🐾 可以帮你查档案、找猫、看统计。你有什么想要问我的吗？';
    this.pushMessage({ role: 'assistant', text });
  },

  // ==================== 数据加载 ====================

  // ==================== 消息渲染 ====================

  pushMessage(msg: Omit<ChatMessage, 'id'>) {
    this.msgSeq += 1;
    const next: ChatMessage = {
      ...msg,
      id: `m${Date.now()}_${this.msgSeq}`,
      // 用户在输入框里打的字不解析：他写 * 就是真的想打个星号
      blocks: msg.role === 'assistant' ? parseMarkdown(msg.text) : [],
    };
    const messages = this.data.messages.concat(next);
    const last = messages[messages.length - 1];
    this.setData({ messages, scrollInto: `msg-${last.id}` });
  },

  /** 替换最后一条助手消息（用于先占位再填充） */
  patchLast(partial: Partial<ChatMessage>) {
    const messages = this.data.messages.slice();
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        const next = { ...messages[i], ...partial };
        // text 变了就要重编译，否则界面上还是旧内容
        if (partial.text !== undefined) next.blocks = parseMarkdown(partial.text);
        if (partial.reasoning !== undefined) {
          next.reasoningLong = String(partial.reasoning).length > REASONING_CLIP_CHARS;
          next.reasoningOpen = false;
        }
        messages[i] = next;
        break;
      }
    }
    this.setData({ messages });
  },

  /**
   * 点链接
   *
   * 小程序不能直接打开任意外部网页（要配业务域名并备案），
   * 所以这里只复制链接——比给一个点了没反应的链接诚实。
   */
  onTapLink(e: WechatMiniprogram.TouchEvent) {
    const { url } = e.currentTarget.dataset;
    // 非链接片段也绑了同一个 tap（小程序不能按条件绑事件），这里直接忽略
    if (!url) return;
    wx.setClipboardData({
      data: url,
      success: () => showToast('链接已复制'),
      fail: () => showToast('复制失败'),
    });
  },

  // ==================== 发送 ====================

  onInput(e: WechatMiniprogram.Input) {
    this.setData({ input: e.detail.value });
  },

  async onSend() {
    if (!this.data.aiReady) return;

    const text = String(this.data.input || '').trim();
    if (!text) {
      showToast('说点什么吧');
      return;
    }
    if (this.data.sending) return;

    this.setData({ sending: true, input: '' });
    this.pushMessage({ role: 'user', text });

    // 先占位，避免用户干等
    this.pushMessage({ role: 'assistant', text: '' });

    try {
      const res = await aiAgentChat({
        text,
        sessionId: this.data.sessionId || undefined,
        catId: this.data.catId || undefined,
      });

      if (res.code !== 0 || !res.data) {
        const message = res.message || '我暂时没法回答，稍后再试试';
        // 用户停留在页面时管理员关掉了 AI：云函数会拒绝，这里直接按未开放退出
        if (message.indexOf('AI 功能已被管理员关闭') >= 0) {
          this.setData({ aiReady: false });
          leaveAiPage('closed');
          return;
        }
        this.patchLast({ text: message, degraded: true });
        return;
      }

      const d = res.data;
      this.patchLast({
        text: d.reply || '（没有返回内容）',
        reasoning: d.reasoning || '',
        cards: await this.decorateCards(d.cards),
        tools: (d.toolTrace || []).map((t: any, i: number) => ({
          id: `${i}_${t.name}`,
          name: t.name,
          ok: !!t.ok,
        })),
        degraded: !!d.degraded,
      });

      if (d.sessionId && d.sessionId !== this.data.sessionId) {
        this.setData({ sessionId: d.sessionId });
      }
    } catch (err) {
      console.error('[AI] 发送失败:', err);
      this.patchLast({ text: '网络不太好，再试一次？', degraded: true });
    } finally {
      this.setData({ sending: false });
    }
  },

  /**
   * 把后端卡片加工成可渲染的样子
   *
   * 头像要单独解析：数据库里存的是 cloud:// fileID，
   * <image> 直接塞 fileID 是显示不出来的。
   * 批量接口返回的数组与输入同序，空头像位置为 null，所以按下标取即可。
   */
  async decorateCards(raw?: CatCardRaw[]): Promise<CatCardItem[]> {
    if (!Array.isArray(raw) || raw.length === 0) return [];

    let urls: string[] = [];
    try {
      urls = await getCachedImageUrls(raw.map((c) => c.avatar || ''));
    } catch (err) {
      // 头像拿不到不影响卡片本身，退化成首字占位
      console.warn('[Chat] 卡片头像解析失败:', err);
    }

    return raw
      // 先把头像按原始下标配上，再过滤：反过来的话下标就错位了
      .map((c, i) => ({ c, url: (urls && urls[i]) || '' }))
      .filter(({ c }) => c && c.catId)
      .map(({ c, url }) => ({
        catId: c.catId,
        name: c.name || '未命名',
        avatarUrl: url,
        metaLine: [c.color, AGE_LABEL[c.age || ''], GENDER_LABEL[c.gender || '']]
          .filter(Boolean)
          .join(' · '),
        // 特殊状态优先展示：失踪/已领养/去喵星的猫不该被当成可领养对象
        badge: c.passedAway ? '去喵星' : c.adopted ? '已领养' : c.missing ? '失踪' : '',
        badgeType: c.passedAway ? 'away' : c.adopted ? 'adopted' : c.missing ? 'missing' : '',
      }));
  },

  /** 点卡片 → 直达这只猫的档案 */
  onTapCat(e: WechatMiniprogram.TouchEvent) {
    const { catid } = e.currentTarget.dataset;
    if (!catid) return;
    const url = `${ROUTES.CAT_DETAIL}?catId=${catid}`;
    wx.navigateTo({
      url,
      fail: () => {
        // 页面栈可能已满（上限 10 层），改用 redirect 至少别让点击没反应
        wx.redirectTo({ url });
      },
    });
  },

  /**
   * 展开/收起某一条消息的思考过程
   *
   * 只改这一条：同时有多条长思考时，用户可能只想看其中一条。
   */
  onToggleReasoningOpen(e: WechatMiniprogram.TouchEvent) {
    const { id } = e.currentTarget.dataset;
    if (!id) return;
    const messages = this.data.messages.map((m) =>
      m.id === id ? { ...m, reasoningOpen: !m.reasoningOpen } : m
    );
    this.setData({ messages });
  },

  onToggleReasoning() {
    this.setData({ showReasoning: !this.data.showReasoning });
  },

  onShareAppMessage() {
    return { title: '猫探长 · 帮你找校园猫', path: '/pages/ai/chat/chat' };
  },
});
