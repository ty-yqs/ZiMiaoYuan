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
import { showToast } from '../../../utils/util';

const aiConfig = require('../../../config/ai');

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  reasoning?: string;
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
    const allowed = await checkAiOpen();
    if (!allowed) {
      leaveAiPage();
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

  /** 开场白（本地生成，不花钱） */
  greet() {
    const text = this.data.mode === 'persona'
      ? `喵……${this.data.catName || '我'}在这。想聊什么？`
      : '我是猫探长 🐾 可以帮你查档案、找猫、看统计。点下面的问题试试。';
    this.pushMessage({ role: 'assistant', text });
  },

  // ==================== 数据加载 ====================

  // ==================== 消息渲染 ====================

  pushMessage(msg: Omit<ChatMessage, 'id'>) {
    this.msgSeq += 1;
    const messages = this.data.messages.concat({
      ...msg,
      id: `m${Date.now()}_${this.msgSeq}`,
    } as ChatMessage);
    const last = messages[messages.length - 1];
    this.setData({ messages, scrollInto: `msg-${last.id}` });
  },

  /** 替换最后一条助手消息（用于先占位再填充） */
  patchLast(partial: Partial<ChatMessage>) {
    const messages = this.data.messages.slice();
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        messages[i] = { ...messages[i], ...partial };
        break;
      }
    }
    this.setData({ messages });
  },

  // ==================== 发送 ====================

  onInput(e: WechatMiniprogram.Input) {
    this.setData({ input: e.detail.value });
  },

  async onSend() {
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
        this.patchLast({ text: res.message || '我暂时没法回答，稍后再试试', degraded: true });
        return;
      }

      const d = res.data;
      this.patchLast({
        text: d.reply || '（没有返回内容）',
        reasoning: d.reasoning || '',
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

  onToggleReasoning() {
    this.setData({ showReasoning: !this.data.showReasoning });
  },

  onShareAppMessage() {
    return { title: '猫探长 · 帮你找校园猫', path: '/pages/ai/chat/chat' };
  },
});
