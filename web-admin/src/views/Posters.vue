<template>
  <div>
    <el-card shadow="never" class="toolbar">
      <div class="toolbar-inner">
        <span class="title">AI 领养海报（{{ stats.total }}）</span>
        <div class="toolbar-right">
          <span class="hint">近 7 天新增 {{ stats.last7Days }} 张</span>
          <el-button :loading="loading" @click="load">刷新</el-button>
          <el-button type="warning" :loading="cleaning" @click="onClean">清理 90 天前的</el-button>
        </div>
      </div>
    </el-card>

    <el-card shadow="never">
      <div class="desc">
        小程序里为某只猫生成的海报会出现在这里。
        <b>删除后云存储里的图片会一起删掉</b>，且该猫 90 天内的海报缓存失效，下次进入会重新生成（会再花 ¥0.1）。
      </div>

      <el-table
        v-loading="loading"
        :data="list"
        stripe
        @selection-change="onSelectionChange"
      >
        <el-table-column type="selection" width="46" />
        <el-table-column label="海报" width="120">
          <template #default="{ row }">
            <CloudImage :file-id="row.fileId" width="88px" height="128px" fit="cover" />
          </template>
        </el-table-column>
        <el-table-column label="猫咪" min-width="140">
          <template #default="{ row }">
            <div class="cat-name">{{ row.catName }}</div>
            <div class="cat-sub">{{ row.catColor || '-' }}</div>
          </template>
        </el-table-column>
        <el-table-column label="文件路径" min-width="240">
          <template #default="{ row }">
            <span class="mono">{{ row.cloudPath || '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="生成时间" width="170">
          <template #default="{ row }">{{ formatTime(row.doneTime) }}</template>
        </el-table-column>
        <el-table-column label="水印" width="80">
          <template #default="{ row }">
            <el-tag v-if="row.watermark" type="info" size="small">有</el-tag>
            <span v-else>-</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="140" fixed="right">
          <template #default="{ row }">
            <el-button size="small" @click="onPreview(row)">查看</el-button>
            <el-button size="small" type="danger" @click="onDelete(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>

      <div class="footer-bar">
        <el-button
          type="danger"
          plain
          :disabled="!selected.length"
          :loading="deleting"
          @click="onBatchDelete"
        >
          删除选中（{{ selected.length }}）
        </el-button>

        <el-pagination
          v-model:current-page="page"
          v-model:page-size="pageSize"
          :total="total"
          :page-sizes="[10, 20, 50]"
          layout="total, sizes, prev, pager, next"
          @current-change="load"
          @size-change="onSizeChange"
        />
      </div>
    </el-card>

    <!-- 大图预览 -->
    <el-dialog v-model="previewVisible" :title="previewTitle" width="520px">
      <div class="preview-box">
        <CloudImage
          v-if="previewRow"
          :file-id="previewRow.fileId"
          width="460px"
          height="683px"
          fit="contain"
        />
      </div>
      <div class="preview-meta">
        <div><span class="k">文件：</span>{{ previewRow?.cloudPath || '-' }}</div>
        <div><span class="k">生成：</span>{{ formatTime(previewRow?.doneTime) }}</div>
        <div v-if="previewRow?.prompt">
          <span class="k">提示词：</span>
          <div class="prompt">{{ previewRow.prompt }}</div>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { callFunction } from '../api';
import { formatTime } from '../labels';
import CloudImage from '../components/CloudImage.vue';

const list = ref<any[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);

const loading = ref(false);
const deleting = ref(false);
const cleaning = ref(false);

const selected = ref<any[]>([]);
const stats = reactive({ total: 0, last7Days: 0 });

const previewVisible = ref(false);
const previewRow = ref<any>(null);
const previewTitle = ref('海报预览');

async function load() {
  loading.value = true;
  try {
    const [res, st] = await Promise.all([
      callFunction('managePosters', {
        action: 'list',
        page: page.value,
        pageSize: pageSize.value,
      }),
      callFunction('managePosters', { action: 'stats' }),
    ]);

    if (res.code === 0 && res.data) {
      list.value = res.data.list || [];
      total.value = res.data.total || 0;
    } else {
      ElMessage.error(res.message || '加载失败');
    }

    if (st.code === 0 && st.data) {
      stats.total = st.data.total || 0;
      stats.last7Days = st.data.last7Days || 0;
    }
  } catch (err: any) {
    console.error('[Posters] 加载失败:', err);
    ElMessage.error('加载失败');
  } finally {
    loading.value = false;
  }
}

function onSelectionChange(rows: any[]) {
  selected.value = rows;
}

function onSizeChange() {
  page.value = 1;
  load();
}

async function onDelete(row: any) {
  try {
    await ElMessageBox.confirm(
      `确定删除「${row.catName}」的这张海报吗？云存储里的图片会一起删除，无法恢复。`,
      '删除海报',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    );
  } catch (e) {
    return;
  }

  await doDelete([row.taskId]);
}

async function onBatchDelete() {
  if (!selected.value.length) return;
  try {
    await ElMessageBox.confirm(
      `确定删除选中的 ${selected.value.length} 张海报吗？云存储里的图片会一起删除，无法恢复。`,
      '批量删除',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    );
  } catch (e) {
    return;
  }

  await doDelete(selected.value.map((r) => r.taskId));
}

async function doDelete(taskIds: string[]) {
  deleting.value = true;
  try {
    const res = await callFunction('managePosters', { action: 'delete', taskIds });
    if (res.code === 0) {
      const d = res.data || {};
      let msg = `已删除 ${d.removed || 0} 张`;
      if (d.filesFailed) msg += `，${d.filesFailed} 个文件没删掉（记录已清）`;
      ElMessage.success(msg);
      selected.value = [];
      // 删完当前页可能空了，回退一页
      if (list.value.length === taskIds.length && page.value > 1) page.value -= 1;
      await load();
    } else {
      ElMessage.error(res.message || '删除失败');
    }
  } catch (err: any) {
    console.error('[Posters] 删除失败:', err);
    ElMessage.error('删除失败');
  } finally {
    deleting.value = false;
  }
}

async function onClean() {
  try {
    await ElMessageBox.confirm(
      '将删除 90 天前生成的海报（记录和云存储文件）。这个操作不可恢复，确定继续？',
      '清理旧海报',
      { type: 'warning', confirmButtonText: '清理', cancelButtonText: '取消' }
    );
  } catch (e) {
    return;
  }

  cleaning.value = true;
  try {
    const res = await callFunction('managePosters', { action: 'clean', days: 90 });
    if (res.code === 0) {
      ElMessage.success(res.message || '清理完成');
      await load();
    } else {
      ElMessage.error(res.message || '清理失败');
    }
  } finally {
    cleaning.value = false;
  }
}

function onPreview(row: any) {
  previewRow.value = row;
  previewTitle.value = `${row.catName} 的领养海报`;
  previewVisible.value = true;
}

onMounted(load);
</script>

<style scoped>
.toolbar-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 12px;
}
.title {
  font-size: 16px;
  font-weight: 600;
}
.hint {
  color: #909399;
  font-size: 13px;
}
.desc {
  color: #606266;
  font-size: 13px;
  line-height: 1.8;
  margin-bottom: 16px;
}
.cat-name {
  font-weight: 600;
}
.cat-sub {
  color: #909399;
  font-size: 12px;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  color: #606266;
  word-break: break-all;
}
.footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 16px;
}
.preview-box {
  display: flex;
  justify-content: center;
}
.preview-meta {
  margin-top: 12px;
  font-size: 13px;
  color: #606266;
  line-height: 1.9;
}
.preview-meta .k {
  color: #909399;
}
.prompt {
  margin-top: 4px;
  padding: 8px;
  background: #f5f7fa;
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  white-space: pre-wrap;
  max-height: 140px;
  overflow: auto;
}
</style>
