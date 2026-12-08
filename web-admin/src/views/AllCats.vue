<template>
  <div>
    <el-card shadow="never" class="toolbar">
      <div class="toolbar-inner">
        <span class="title">全部猫咪（{{ total }}）</span>
        <el-button @click="load">刷新</el-button>
      </div>
    </el-card>

    <el-card shadow="never">
      <el-table v-loading="loading" :data="list" stripe>
        <el-table-column label="头像" width="90">
          <template #default="{ row }">
            <CloudImage :file-id="row.avatar" width="56px" height="56px" />
          </template>
        </el-table-column>
        <el-table-column label="名字" prop="cat_name" min-width="110">
          <template #default="{ row }">{{ row.cat_name || '未命名猫咪' }}</template>
        </el-table-column>
        <el-table-column label="毛色" prop="color" width="100" />
        <el-table-column label="性别" width="80">
          <template #default="{ row }">{{ GENDER_LABEL[row.gender] || '未知' }}</template>
        </el-table-column>
        <el-table-column label="年龄" width="80">
          <template #default="{ row }">{{ AGE_LABEL[row.age] || '未知' }}</template>
        </el-table-column>
        <el-table-column label="审核状态" width="100">
          <template #default="{ row }">
            <el-tag :type="statusTagType(row.status)" size="small">
              {{ statusText(row.status) }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="特殊状态" width="150">
          <template #default="{ row }">
            <el-tag v-if="row.adopted" size="small" type="success">已领养</el-tag>
            <el-tag v-if="row.passedAway" size="small" type="info">去喵星</el-tag>
            <el-tag v-if="row.missing" size="small" type="warning">失踪</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" min-width="380" fixed="right">
          <template #default="{ row }">
            <el-button size="small" type="primary" @click="onEdit(row)">编辑</el-button>
            <el-button
              size="small"
              :loading="downloadingId === row._id"
              :disabled="!!downloadingId && downloadingId !== row._id"
              @click="onDownloadPhotos(row)"
            >
              下载照片
            </el-button>
            <el-button size="small" @click="toggle(row, 'toggleAdopted')">
              {{ row.adopted ? '取消领养' : '标记领养' }}
            </el-button>
            <el-button size="small" @click="toggle(row, 'togglePassedAway')">
              {{ row.passedAway ? '取消去喵星' : '标记去喵星' }}
            </el-button>
            <el-button size="small" @click="toggle(row, 'toggleMissing')">
              {{ row.missing ? '取消失踪' : '标记失踪' }}
            </el-button>
            <el-button size="small" type="danger" @click="onDelete(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>

      <el-pagination
        class="pagination"
        layout="prev, pager, next, total"
        :total="total"
        :page-size="pageSize"
        :current-page="page"
        @current-change="onPageChange"
      />
    </el-card>

    <!-- 编辑猫咪信息 -->
    <el-dialog v-model="editVisible" :title="`编辑「${editForm.cat_name || '未命名猫咪'}」`" width="520px">
      <el-form :model="editForm" label-width="80px">
        <el-form-item label="名字">
          <el-input v-model="editForm.cat_name" placeholder="猫咪名字" />
        </el-form-item>
        <el-form-item label="毛色">
          <el-select v-model="editForm.color" placeholder="选择毛色" style="width: 100%">
            <el-option v-for="c in COLORS" :key="c" :label="c" :value="c" />
          </el-select>
        </el-form-item>
        <el-form-item label="性别">
          <el-select v-model="editForm.gender" style="width: 100%">
            <el-option label="公猫" value="male" />
            <el-option label="母猫" value="female" />
            <el-option label="未知" value="unknown" />
          </el-select>
        </el-form-item>
        <el-form-item label="年龄">
          <el-select v-model="editForm.age" style="width: 100%">
            <el-option label="幼猫" value="kitten" />
            <el-option label="成年猫" value="adult" />
            <el-option label="老年猫" value="elderly" />
            <el-option label="未知" value="unknown" />
          </el-select>
        </el-form-item>
        <el-form-item label="绝育">
          <el-switch v-model="editForm.sterilized" />
        </el-form-item>
        <el-form-item label="疫苗">
          <el-switch v-model="editForm.vaccinated" />
        </el-form-item>
        <el-form-item label="描述">
          <el-input
            v-model="editForm.description"
            type="textarea"
            :rows="4"
            placeholder="猫咪的性格、故事、出没地点等"
          />
        </el-form-item>
        <el-form-item label="头像">
          <div class="avatar-row">
            <CloudImage
              v-if="editForm.avatar"
              :file-id="editForm.avatar"
              width="72px"
              height="72px"
              fit="cover"
            />
            <div v-else class="avatar-empty">未设置</div>
            <div class="avatar-side">
              <el-button size="small" type="primary" plain @click="openAvatarPicker">
                设置头像
              </el-button>
              <div class="avatar-hint">
                选这张猫的哪张照片作为头像；头像会显示在首页卡片和列表里
              </div>
            </div>
          </div>
        </el-form-item>

        <el-form-item label="照片">
          <div class="photo-grid">
            <div v-for="(p, i) in editForm.photos" :key="p" class="photo-box">
              <CloudImage
                :file-id="p"
                :preview-file-ids="editForm.photos"
                width="80px"
                height="80px"
              />
              <div class="photo-remove" @click="removePhoto(i)">×</div>
            </div>
            <div class="photo-add" @click="triggerUpload">
              <span class="add-plus">+</span>
              <span class="add-text">添加</span>
            </div>
          </div>
          <input
            ref="fileInput"
            type="file"
            accept="image/*"
            multiple
            class="hidden-input"
            @change="onFileChange"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editVisible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="onSaveEdit">保存</el-button>
      </template>
    </el-dialog>

    <!-- 设置头像：从这只猫的照片里挑一张，或者现传一张 -->
    <el-dialog v-model="avatarVisible" title="设置头像" width="560px" append-to-body>
      <div class="avatar-picker-tip">
        点选一张照片作为头像。上传新图片会自动加入照片列表并选中。
      </div>

      <div class="avatar-picker">
        <div
          v-for="p in editForm.photos"
          :key="p"
          class="avatar-candidate"
          :class="{ active: avatarPick === p }"
          @click="avatarPick = p"
        >
          <CloudImage :file-id="p" width="96px" height="96px" fit="cover" />
          <div v-if="avatarPick === p" class="avatar-check">✓</div>
        </div>

        <div class="avatar-upload" @click="triggerAvatarUpload">
          <span class="add-plus">+</span>
          <span class="add-text">上传新图</span>
        </div>
      </div>

      <input
        ref="avatarInput"
        type="file"
        accept="image/*"
        class="hidden-input"
        @change="onAvatarFileChange"
      />

      <template #footer>
        <el-button @click="avatarVisible = false">取消</el-button>
        <el-button type="primary" :disabled="!avatarPick" @click="confirmAvatar">
          设为头像
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive } from 'vue';
import { ElLoading, ElMessage, ElMessageBox } from 'element-plus';
import CloudImage from '../components/CloudImage.vue';
import { callFunction, uploadImage } from '../api';
import { AGE_LABEL, GENDER_LABEL } from '../labels';
import { downloadCatPhotos } from '../downloadCatPhotos';

// 毛色选项（与小程序 constants.js 的 COLOR_TAG_MAP 保持一致）
const COLORS = [
  '橘猫', '橘白', '奶牛', '三花', '黑猫', '白猫', '灰猫',
  '狸花', '狸白', '玳瑁', '雀猫', '简州猫', '其他',
];

const list = ref<any[]>([]);
const loading = ref(false);
const page = ref(1);
const pageSize = 20;
const total = ref(0);
const downloadingId = ref(''); // 正在下载照片的猫咪 _id，防止重复点击

// 编辑弹窗
const editVisible = ref(false);
const saving = ref(false);
const editId = ref('');
const fileInput = ref<HTMLInputElement>();
const editAvatar = ref(''); // 原始头像 fileID，用于判断是否需要同步更新
const avatarVisible = ref(false);
const avatarPick = ref('');
const avatarInput = ref<HTMLInputElement>();
const editForm = reactive({
  avatar: '',
  cat_name: '',
  color: '',
  gender: 'unknown',
  age: 'unknown',
  sterilized: false,
  vaccinated: false,
  description: '',
  photos: [] as string[],
});

function statusText(s: string): string {
  return { pending: '待审核', approved: '已通过', rejected: '已拒绝' }[s] || s || '未知';
}
function statusTagType(s: string): any {
  return { pending: 'warning', approved: 'success', rejected: 'danger' }[s] || 'info';
}

async function load() {
  loading.value = true;
  try {
    const res = await callFunction('getCats', { status: 'all', page: page.value, pageSize });
    if (res.code === 0) {
      list.value = res.data?.cats || [];
      total.value = res.data?.total || 0;
    } else {
      ElMessage.error(res.message || '加载失败');
    }
  } catch (err) {
    console.error('[AllCats] 加载失败:', err);
    ElMessage.error('网络异常');
  } finally {
    loading.value = false;
  }
}

function onPageChange(p: number) {
  page.value = p;
  load();
}

async function toggle(cat: any, action: string) {
  const res = await callFunction('adminUpdateCat', { catId: cat._id, action });
  if (res.code === 0) {
    ElMessage.success('已更新');
    load();
  } else {
    ElMessage.error(res.message || '操作失败');
  }
}

function onEdit(cat: any) {
  editId.value = cat._id;
  editForm.cat_name = cat.cat_name || '';
  editForm.color = cat.color || '';
  editForm.gender = cat.gender || 'unknown';
  editForm.age = cat.age || 'unknown';
  editForm.sterilized = !!cat.health?.sterilized;
  editForm.vaccinated = !!cat.health?.vaccinated;
  editForm.description = cat.description || '';
  editForm.photos = [...(cat.photos || [])];
  editForm.avatar = cat.avatar || '';
  editAvatar.value = cat.avatar || '';
  editVisible.value = true;
}

async function onDownloadPhotos(cat: any) {
  if (downloadingId.value) return;

  downloadingId.value = cat._id;
  const loadingInstance = ElLoading.service({
    lock: true,
    text: '正在获取照片链接…',
    background: 'rgba(0, 0, 0, 0.35)',
  });

  try {
    const result = await downloadCatPhotos(cat, (progress) => {
      if (progress.stage === 'resolve') {
        loadingInstance.setText('正在获取照片链接…');
      } else if (progress.stage === 'download') {
        loadingInstance.setText(`正在下载照片 ${progress.current}/${progress.total}…`);
      } else {
        loadingInstance.setText(`正在打包压缩包 ${Math.min(100, progress.current)}%…`);
      }
    });

    if (result.failedCount > 0) {
      ElMessage.warning(
        `已打包 ${result.photoCount} 张照片，另有 ${result.failedCount} 张下载失败`
      );
    } else {
      ElMessage.success(`已打包 ${result.photoCount} 张照片`);
    }
  } catch (err: any) {
    console.error('[AllCats] 下载照片失败:', err);
    ElMessage.error(err?.message || '下载照片失败');
  } finally {
    loadingInstance.close();
    downloadingId.value = '';
  }
}

function removePhoto(i: number) {
  const removed = editForm.photos[i];
  editForm.photos.splice(i, 1);
  // 删掉的正好是头像 → 头像清空，保存时会回落到第一张
  if (removed && editForm.avatar === removed) editForm.avatar = '';
}

// ==================== 设置头像 ====================

function openAvatarPicker() {
  avatarPick.value = editForm.avatar || editForm.photos[0] || '';
  avatarVisible.value = true;
}

function triggerAvatarUpload() {
  avatarInput.value?.click();
}

async function onAvatarFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = (input.files || [])[0];
  input.value = '';
  if (!file) return;

  try {
    const fileId = await uploadImage(file);
    if (!fileId) {
      ElMessage.error('上传失败：没有拿到文件 ID');
      return;
    }
    // 新图自动进照片列表并选中，保存后一起生效
    editForm.photos.push(fileId);
    avatarPick.value = fileId;
    ElMessage.success('已上传，点「设为头像」生效');
  } catch (err: any) {
    ElMessage.error('上传失败：' + (err?.message || '未知错误'));
  }
}

function confirmAvatar() {
  if (!avatarPick.value) return;
  editForm.avatar = avatarPick.value;
  avatarVisible.value = false;
  ElMessage.success('头像已选中，记得点「保存」');
}

function triggerUpload() {
  fileInput.value?.click();
}

async function onFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  if (files.length === 0) return;

  for (const f of files) {
    try {
      const fileId = await uploadImage(f);
      if (fileId) editForm.photos.push(fileId);
    } catch (err: any) {
      ElMessage.error('上传失败：' + (err?.message || '未知错误'));
    }
  }
  input.value = '';
}

async function onSaveEdit() {
  saving.value = true;
  try {
    const updates: Record<string, any> = {
      cat_name: editForm.cat_name.trim() || '未命名猫咪',
      color: editForm.color.trim(),
      gender: editForm.gender,
      age: editForm.age,
      health: {
        sterilized: editForm.sterilized,
        vaccinated: editForm.vaccinated,
      },
      description: editForm.description.trim(),
      photos: editForm.photos,
    };

    // 头像：显式选过就用选的那张；没选过（或那张被删了）回落到第一张
    const picked = editForm.avatar;
    if (picked && editForm.photos.includes(picked)) {
      updates.avatar = picked;
    } else {
      updates.avatar = editForm.photos[0] || '';
    }

    const res = await callFunction('adminUpdateCat', {
      catId: editId.value,
      action: 'update',
      updates,
    });
    if (res.code === 0) {
      ElMessage.success(res.message || '信息已更新');
      editVisible.value = false;
      load();
    } else {
      ElMessage.error(res.message || '保存失败');
    }
  } catch (err: any) {
    console.error('[AllCats] 保存失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    saving.value = false;
  }
}

async function onDelete(cat: any) {
  const name = cat.cat_name || '未命名猫咪';
  try {
    await ElMessageBox.confirm(
      `确定删除「${name}」吗？将同时删除其关联记录、关系和图片，且不可恢复。`,
      '删除确认',
      { type: 'error', confirmButtonText: '删除', confirmButtonClass: 'el-button--danger' }
    );
  } catch {
    return;
  }
  const res = await callFunction('adminUpdateCat', { catId: cat._id, action: 'delete' });
  if (res.code === 0) {
    ElMessage.success('已删除');
    load();
  } else {
    ElMessage.error(res.message || '删除失败');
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
.pagination {
  margin-top: 16px;
  justify-content: flex-end;
}
.photo-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.photo-box {
  position: relative;
}
.photo-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #f56c6c;
  color: #fff;
  font-size: 14px;
  line-height: 18px;
  text-align: center;
  cursor: pointer;
}
.photo-add {
  width: 80px;
  height: 80px;
  border: 1px dashed #c0c4cc;
  border-radius: 6px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #999;
}
.add-plus {
  font-size: 24px;
  line-height: 1;
}
.add-text {
  font-size: 12px;
}
.hidden-input {
  display: none;
}

/* ==================== 头像设置 ==================== */
.avatar-row {
  display: flex;
  align-items: center;
  gap: 16px;
}
.avatar-empty {
  width: 72px;
  height: 72px;
  border-radius: 6px;
  background: #f5f7fa;
  color: #a8abb2;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.avatar-side {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.avatar-hint {
  color: #909399;
  font-size: 12px;
  line-height: 1.5;
  max-width: 300px;
}
.avatar-picker-tip {
  color: #606266;
  font-size: 13px;
  margin-bottom: 14px;
}
.avatar-picker {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  max-height: 340px;
  overflow-y: auto;
}
.avatar-candidate {
  position: relative;
  border: 2px solid transparent;
  border-radius: 8px;
  cursor: pointer;
  line-height: 0;
  transition: border-color 0.15s;
}
.avatar-candidate:hover {
  border-color: #a0cfff;
}
.avatar-candidate.active {
  border-color: #409eff;
}
.avatar-check {
  position: absolute;
  right: 4px;
  bottom: 4px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #409eff;
  color: #fff;
  font-size: 13px;
  line-height: 20px;
  text-align: center;
}
.avatar-upload {
  width: 96px;
  height: 96px;
  border: 1px dashed #c0c4cc;
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #999;
}
.avatar-upload:hover {
  border-color: #409eff;
  color: #409eff;
}
</style>
