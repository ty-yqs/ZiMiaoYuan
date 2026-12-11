<template>
  <div>
    <el-card shadow="never" class="toolbar">
      <div class="toolbar-inner">
        <span class="title">功能设置</span>
        <el-button @click="load">刷新</el-button>
      </div>
    </el-card>

    <el-card shadow="never">
      <div class="desc">
        控制小程序端各项内容的浏览开放状态。关闭后，对应功能将不再展示内容，用户无法浏览。
      </div>

      <el-form label-width="200px" class="settings-form">
        <el-form-item label="开放浏览动态页面">
          <el-switch v-model="form.feedOpen" :disabled="loading" />
          <span class="hint">小程序「动态」页的全局发现记录瀑布流</span>
        </el-form-item>
        <el-form-item label="开放浏览用户发现记录">
          <el-switch v-model="form.recordsOpen" :disabled="loading" />
          <span class="hint">猫咪详情页的「发现记录」板块及记录列表</span>
        </el-form-item>
        <el-form-item label="开放浏览便利贴">
          <el-switch v-model="form.notesOpen" :disabled="loading" />
          <span class="hint">猫咪详情页的「便利贴」板块及「写便利贴」入口</span>
        </el-form-item>

        <el-divider content-position="left">游客浏览权限</el-divider>
        <el-form-item label="游客可浏览上述内容">
          <el-switch v-model="form.guestBrowseOpen" :disabled="loading" />
          <span class="hint">关闭后，未设置昵称头像的用户将无法浏览动态页、发现记录和便利贴</span>
        </el-form-item>

        <el-divider content-position="left">详情页显示</el-divider>
        <el-form-item label="显示底部操作按钮">
          <el-switch v-model="form.detailActionsOpen" :disabled="loading" />
          <span class="hint">猫咪详情页底部的「编辑 / 上传猫照 / 写便利贴」操作栏</span>
        </el-form-item>
        <el-form-item label="显示亲人指数">
          <el-switch v-model="form.ratingOpen" :disabled="loading" />
          <span class="hint">猫咪详情页的「亲人指数」评分卡片（默认开启）</span>
        </el-form-item>
        <el-form-item label="开放公开评分">
          <el-switch v-model="form.ratingPublicOpen" :disabled="loading" />
          <span class="hint">开启后允许点击星星进行评分，关闭后星星点击无反应</span>
        </el-form-item>

        <el-divider content-position="left">AI 功能</el-divider>
        <el-form-item label="启用猫探长 AI">
          <el-switch v-model="form.aiOpen" :disabled="loading" />
          <span class="hint">
            关闭后，小程序的「猫探长」对话、拍照建档、语音、领养海报入口全部隐藏，
            云函数也会拒绝调用（已生成的海报仍可查看）
          </span>
        </el-form-item>

        <el-divider content-position="left">拍照识猫</el-divider>
        <el-form-item label="开放拍照识猫">
          <el-switch v-model="form.reidOpen" :disabled="loading" />
          <span class="hint">
            关闭后小程序首页的「拍照识猫」入口隐藏，云函数也会拒绝调用。
            <b>与上面的「猫探长 AI」互不影响</b>：识猫跑在云函数 CPU 上、边际成本≈0，
            关掉付费 AI 不会连带关掉识猫。
          </span>
          <span class="hint" :style="{ marginTop: '4px' }">
            当前索引状态：
            <el-tag v-if="reidReady" type="success" size="small">已就绪</el-tag>
            <el-tag v-else type="warning" size="small">未就绪（校内 Worker 还没建好索引）</el-tag>
            <span v-if="reidMeta" style="margin-left: 8px">
              {{ reidMeta.modelVersion }} · {{ reidMeta.catCount }} 只猫 / {{ reidMeta.photoCount }} 张图
            </span>
          </span>
        </el-form-item>
        <el-form-item label="暂停识猫 Worker">
          <el-switch v-model="form.reidWorkerPaused" :disabled="loading" />
          <span class="hint">
            暂停校内 Worker 的图片检测 / 提特征 / 训练（默认关闭 = 正常运行）。
            暂停后线上识别仍可用，只是新猫和新照片不会进索引。
          </span>
        </el-form-item>

        <el-divider content-position="left">发布入口</el-divider>
        <el-form-item label="显示发现猫咪入口">
          <el-switch v-model="form.uploadOpen" :disabled="loading" />
          <span class="hint">首页快捷入口与档案列表页的「发现猫咪」按钮（默认开启）</span>
        </el-form-item>
      </el-form>

      <div class="actions">
        <el-button type="primary" :loading="saving" :disabled="loading || !loaded" @click="onSave">保存设置</el-button>
        <span v-if="!loaded && !loading" class="hint" style="margin-left:12px;color:#d9534f">
          配置未加载成功，禁止保存（避免用默认值覆盖线上开关）
        </span>
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { callFunction } from '../api';

const loading = ref(false);
const saving = ref(false);
/**
 * 是否成功加载过线上配置。
 *
 * 为什么必须有：表单初值是硬编码默认（reidOpen:false 等），而 onSave 会把全部字段
 * 提交给 manageSettings（后端整份 merge）。加载未完成或加载失败时点保存，
 * 等于用默认值把线上所有开关覆盖掉——可能直接关掉正在用的识猫功能。
 */
const loaded = ref(false);

const form = reactive({
  feedOpen: true,
  recordsOpen: true,
  notesOpen: true,
  guestBrowseOpen: true,
  detailActionsOpen: true,
  ratingOpen: true,
  ratingPublicOpen: true,
  uploadOpen: true,
  aiOpen: true,
  reidOpen: false,
  reidWorkerPaused: false,
});

// 识猫索引就绪度（来自 getSettings 派生值，不落库）
const reidReady = ref(false);
const reidMeta = ref<{ modelVersion: string; catCount: number; photoCount: number } | null>(null);

/** 识猫就绪度：reidIdentify 的 status 会返回 ready 与当前模型/索引规模 */
async function loadReidReady() {
  try {
    const res = await callFunction<any>('reidIdentify', { action: 'status' });
    const d = (res && res.data) || {};
    reidReady.value = d.ready === true;
    reidMeta.value = d.ready
      ? { modelVersion: d.modelVersion || '', catCount: Number(d.catCount || 0), photoCount: Number(d.photoCount || 0) }
      : null;
  } catch (e) {
    // 只用于展示，失败不影响开关本身
    reidReady.value = false;
    reidMeta.value = null;
  }
}

async function load() {
  loading.value = true;
  try {
    const res = await callFunction<{
      feedOpen: boolean;
      recordsOpen: boolean;
      notesOpen: boolean;
      guestBrowseOpen: boolean;
      detailActionsOpen: boolean;
      ratingOpen: boolean;
      ratingPublicOpen: boolean;
      uploadOpen: boolean;
      aiOpen: boolean;
      reidOpen: boolean;
      reidWorkerPaused: boolean;
    }>('manageSettings', { action: 'get' });
    if (res.code === 0 && res.data) {
      form.feedOpen = res.data.feedOpen !== false;
      form.recordsOpen = res.data.recordsOpen !== false;
      form.notesOpen = res.data.notesOpen !== false;
      form.guestBrowseOpen = res.data.guestBrowseOpen !== false;
      form.detailActionsOpen = res.data.detailActionsOpen !== false;
      form.ratingOpen = res.data.ratingOpen !== false;
      form.ratingPublicOpen = res.data.ratingPublicOpen !== false;
      form.uploadOpen = res.data.uploadOpen !== false;
      form.aiOpen = res.data.aiOpen !== false;
      form.reidOpen = res.data.reidOpen === true;
      form.reidWorkerPaused = res.data.reidWorkerPaused === true;
      loaded.value = true;          // 只有加载成功才允许保存
      await loadReidReady();
    } else {
      loaded.value = false;         // 加载失败 → 禁止保存，避免默认值覆盖线上
      ElMessage.error(res.message || '加载失败');
    }
  } catch (err: any) {
    console.error('[Settings] 加载失败:', err);
    loaded.value = false;
    ElMessage.error(err?.message || '网络异常');
  } finally {
    loading.value = false;
  }
}

async function onSave() {
  if (!loaded.value) {
    ElMessage.error('配置尚未加载成功，不能保存（避免覆盖线上开关）');
    return;
  }
  saving.value = true;
  try {
    const res = await callFunction('manageSettings', {
      action: 'update',
      feedOpen: form.feedOpen,
      recordsOpen: form.recordsOpen,
      notesOpen: form.notesOpen,
      guestBrowseOpen: form.guestBrowseOpen,
      detailActionsOpen: form.detailActionsOpen,
      ratingOpen: form.ratingOpen,
      ratingPublicOpen: form.ratingPublicOpen,
      uploadOpen: form.uploadOpen,
      aiOpen: form.aiOpen,
      reidOpen: form.reidOpen,
      reidWorkerPaused: form.reidWorkerPaused,
    });
    if (res.code === 0) {
      ElMessage.success(res.message || '设置已保存');
      await loadReidReady();   // 保存后刷新「索引就绪」展示，避免显示旧状态
    } else {
      ElMessage.error(res.message || '保存失败');
    }
  } catch (err: any) {
    console.error('[Settings] 保存失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    saving.value = false;
  }
}

load();
</script>

<style scoped>
.toolbar-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.title {
  font-size: 16px;
  font-weight: 600;
  color: #333;
}
.desc {
  font-size: 13px;
  color: #999;
  margin-bottom: 20px;
}
.settings-form {
  max-width: 640px;
}
.hint {
  margin-left: 12px;
  font-size: 13px;
  color: #999;
}
.actions {
  margin-top: 8px;
  padding-left: 200px;
}
</style>
