<template>
  <div>
    <el-card shadow="never" class="toolbar">
      <div class="toolbar-inner">
        <span class="title">拍照识猫（Re-ID）</span>
        <span class="hint">模型版本、识别效果与训练数据清洗</span>
      </div>
    </el-card>

    <el-card shadow="never">
      <el-tabs v-model="activeTab" @tab-change="onTabChange">
        <!-- ==================== 概览 ==================== -->
        <el-tab-pane label="概览" name="overview">
          <div v-loading="statusLoading">
            <div class="overview-actions">
              <el-button :loading="statusLoading" @click="loadStatus">刷新</el-button>
              <el-button type="primary" :loading="syncing" @click="onSync">立即同步</el-button>
              <el-button type="warning" :loading="training" @click="onTrain">立即训练</el-button>
            </div>

            <el-row :gutter="16" class="stat-row">
              <el-col :span="6">
                <el-card shadow="hover" class="stat-card">
                  <template #header>Worker 状态</template>
                  <div class="sub">
                    在线 {{ onlineCount }} / 共 {{ workers.length }}
                  </div>
                  <div v-if="!workers.length" class="empty">暂无 Worker 心跳</div>
                  <div v-for="w in workers" :key="w.workerId" class="worker-row">
                    <div class="worker-head">
                      <el-tag size="small" :type="w.online ? 'success' : 'danger'">
                        {{ w.online ? '在线' : '离线' }}
                      </el-tag>
                      <span class="mono worker-id">{{ w.workerId }}</span>
                    </div>
                    <div class="sub">模型 {{ w.modelVersion || '-' }} · 队列 {{ w.queueDepth ?? 0 }}</div>
                    <div class="sub">
                      GPU {{ w.gpuId ?? '-' }} · 心跳 {{ formatTime(w.lastSeen) || '从未' }}
                    </div>
                  </div>
                </el-card>
              </el-col>

              <el-col :span="6">
                <el-card shadow="hover" class="stat-card">
                  <template #header>当前模型</template>
                  <div class="kv">
                    <span class="k">模型版本</span>
                    <span class="mono">{{ meta?.modelVersion || '-' }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">检测器版本</span>
                    <span class="mono">{{ meta?.detectorVersion || '-' }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">索引发布</span>
                    <el-tag size="small" :type="meta?.packFileId ? 'success' : 'danger'">
                      {{ meta?.packFileId ? '已发布' : '未发布' }}
                    </el-tag>
                  </div>
                  <div class="kv">
                    <span class="k">猫咪 / 照片</span>
                    <span>{{ meta?.catCount ?? '-' }} 只 / {{ meta?.photoCount ?? '-' }} 张</span>
                  </div>
                  <div class="sub">
                    {{ meta ? `更新于 ${formatTime(meta.updatedAt) || '-'}` : '尚未发布模型与索引' }}
                  </div>
                </el-card>
              </el-col>

              <el-col :span="6">
                <el-card shadow="hover" class="stat-card">
                  <template #header>今日识别</template>
                  <div class="kv">
                    <span class="k">识别次数</span>
                    <span class="num">{{ today.total ?? 0 }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">Top-1 采纳率</span>
                    <span class="num">{{ pct(today.top1AcceptRate) }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">纠错率</span>
                    <span class="num">{{ pct(today.correctRate) }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">无结果率</span>
                    <span class="num">{{ pct(noResultRate) }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">p95 延迟</span>
                    <span class="num">{{ today.p95LatencyMs ?? '-' }} ms</span>
                  </div>
                </el-card>
              </el-col>

              <el-col :span="6">
                <el-card shadow="hover" class="stat-card">
                  <template #header>数据清洗</template>
                  <div class="kv">
                    <span class="k">可用（ok）</span>
                    <span class="num">{{ cleaning.ok }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">多猫（multi_cat）</span>
                    <span class="num">{{ cleaning.multi_cat }}</span>
                  </div>
                  <div class="kv">
                    <span class="k">无猫（no_cat）</span>
                    <span class="num">{{ cleaning.no_cat }}</span>
                  </div>
                  <div class="sub">向量 {{ embeddings }} 条</div>
                </el-card>
              </el-col>
            </el-row>

            <div class="thresholds">
              <span>
                识猫开关：
                <el-tag size="small" :type="settings.reidOpen ? 'success' : 'info'">
                  {{ settings.reidOpen ? '已开启' : '已关闭' }}
                </el-tag>
              </span>
              <span>
                AI 开关：
                <el-tag size="small" :type="settings.aiOpen ? 'success' : 'info'">
                  {{ settings.aiOpen ? '已开启' : '已关闭' }}
                </el-tag>
              </span>
              <span>
                阈值：tauAbs <b>{{ meta?.tauAbs ?? '-' }}</b> · tauMargin
                <b>{{ meta?.tauMargin ?? '-' }}</b> · tauHigh <b>{{ meta?.tauHigh ?? '-' }}</b>
              </span>
              <span>
                识别队列：待处理 <b>{{ queue.pending }}</b> · 运行中 <b>{{ queue.running }}</b> ·
                失败 <b>{{ queue.failed }}</b>
              </span>
            </div>
          </div>
        </el-tab-pane>

        <!-- ==================== 模型版本 ==================== -->
        <el-tab-pane label="模型版本" name="models">
          <div v-loading="modelsLoading">
            <div class="desc">
              训练产出的新版本若 <b>mAP 优于当前启用版本</b> 会自动启用（线上 30 秒内生效）；更差则<b>只上传、不启用</b>，标为「候选」。
              检测器与无快照的历史版本仅归档、不能在此切换。「使用中」以线上 <code>reid_index_meta</code> 为准，同一类型始终只有一个。
            </div>

            <el-table :data="models" stripe>
              <el-table-column label="类型" width="90">
                <template #default="{ row }">
                  <el-tag size="small" :type="row.kind === 'reid' ? 'primary' : 'info'">
                    {{ row.kind === 'reid' ? 'ReID' : '检测器' }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="版本" min-width="160">
                <template #default="{ row }">
                  <span class="mono">{{ row.version || '-' }}</span>
                </template>
              </el-table-column>
              <el-table-column label="状态" width="90">
                <template #default="{ row }">
                  <el-tag size="small" :type="modelStatus(row.status).type">
                    {{ modelStatus(row.status).text }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="维度 / 输入尺寸" width="150">
                <template #default="{ row }">{{ row.dim ?? '-' }} / {{ row.inputSize ?? '-' }}</template>
              </el-table-column>
              <el-table-column label="sha256" width="150">
                <template #default="{ row }">
                  <span class="mono sha">{{ row.sha256 ? String(row.sha256).slice(0, 12) : '-' }}</span>
                </template>
              </el-table-column>
              <el-table-column label="Rank-1" width="90">
                <template #default="{ row }">{{ fmtMetric(row.metrics?.evalRank1 ?? row.metrics?.rank1) }}</template>
              </el-table-column>
              <el-table-column label="Rank-3" width="90">
                <template #default="{ row }">{{ fmtMetric(row.metrics?.evalRank3 ?? row.metrics?.rank3) }}</template>
              </el-table-column>
              <el-table-column label="mAP" width="90">
                <template #default="{ row }">{{ fmtMetric(row.metrics?.evalMAP ?? row.metrics?.mAP) }}</template>
              </el-table-column>
              <el-table-column label="创建时间" width="170">
                <template #default="{ row }">{{ formatTime(row.createTime) || '-' }}</template>
              </el-table-column>
              <el-table-column label="操作" width="140" fixed="right">
                <template #default="{ row }">
                  <el-tag v-if="row.status === 'active'" type="success" size="small">使用中</el-tag>
                  <el-tag v-else-if="row.kind !== 'reid' || !row.metaSnapshot" type="info" size="small">
                    仅归档
                  </el-tag>
                  <el-button
                    v-else
                    size="small"
                    type="primary"
                    plain
                    :loading="promotingVersion === row.version"
                    @click="onPromote(row)"
                  >
                    切换为当前
                  </el-button>
                </template>
              </el-table-column>
            </el-table>

            <div class="pagination">
              <el-pagination
                v-model:current-page="modelPage"
                v-model:page-size="modelPageSize"
                :total="modelTotal"
                :page-sizes="[10, 20, 50]"
                layout="total, sizes, prev, pager, next"
                @current-change="loadModels"
                @size-change="onModelSizeChange"
              />
            </div>
          </div>
        </el-tab-pane>

        <!-- ==================== 数据清洗 ==================== -->
        <el-tab-pane label="数据清洗" name="cleaning">
          <div v-loading="photosLoading">
            <div class="desc">
              多猫图默认不进训练与索引，需在这里选一只后才用于检索；无猫、太小、模糊的图可直接排除或重检。
            </div>

            <div class="filters">
              <el-select
                v-model="qualityFilter"
                placeholder="质量"
                clearable
                class="filter-select"
                @change="onFilterChange"
              >
                <el-option
                  v-for="opt in QUALITY_OPTIONS"
                  :key="opt.value"
                  :label="opt.label"
                  :value="opt.value"
                />
              </el-select>
              <el-select
                v-model="reviewFilter"
                placeholder="复核状态"
                clearable
                class="filter-select"
                @change="onFilterChange"
              >
                <el-option
                  v-for="opt in REVIEW_OPTIONS"
                  :key="opt.value"
                  :label="opt.label"
                  :value="opt.value"
                />
              </el-select>
              <el-button :loading="photosLoading" @click="loadPhotos">刷新</el-button>
            </div>

            <el-table :data="photos" stripe>
              <el-table-column label="缩略图" width="96">
                <template #default="{ row }">
                  <CloudImage :file-id="row.fileId" width="72px" height="72px" fit="cover" />
                </template>
              </el-table-column>
              <el-table-column label="猫咪" min-width="140">
                <template #default="{ row }">
                  <div class="cat-name">{{ row.catName || '-' }}</div>
                  <div class="cat-sub mono">{{ (row.catId || '').slice(-6) || '-' }}</div>
                </template>
              </el-table-column>
              <el-table-column label="检测" min-width="180">
                <template #default="{ row }">
                  <div class="sub">
                    {{ row.catCount ?? 0 }} 个框
                    <template v-if="row.boxes && row.boxes.length">
                      · 最高分 {{ topScore(row) }}
                    </template>
                  </div>
                  <el-tag size="small" :type="qualityInfo(row.quality).type">
                    {{ qualityInfo(row.quality).text }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="复核状态" width="100">
                <template #default="{ row }">
                  <el-tag size="small" :type="reviewInfo(row.reviewStatus).type">
                    {{ reviewInfo(row.reviewStatus).text }}
                  </el-tag>
                </template>
              </el-table-column>
              <el-table-column label="模糊度" width="90">
                <template #default="{ row }">{{ row.blurVar ?? '-' }}</template>
              </el-table-column>
              <el-table-column label="操作" min-width="340" fixed="right">
                <template #default="{ row }">
                  <div class="op-row">
                    <el-button
                      size="small"
                      type="primary"
                      plain
                      :disabled="!canUseDominant(row)"
                      :loading="photoActing === row._id"
                      @click="onUseDominant(row)"
                    >
                      用主猫
                    </el-button>
                    <el-dropdown
                      v-if="row.boxes && row.boxes.length > 1"
                      trigger="click"
                      @command="(idx) => onPickBox(row, idx)"
                    >
                      <el-button size="small" plain>选第 N 只</el-button>
                      <template #dropdown>
                        <el-dropdown-menu>
                          <el-dropdown-item v-for="(b, i) in row.boxes" :key="i" :command="i">
                            选第 {{ i + 1 }} 只（score {{ Number(b.score || 0).toFixed(3) }}）
                          </el-dropdown-item>
                        </el-dropdown-menu>
                      </template>
                    </el-dropdown>
                    <el-button size="small" type="danger" plain @click="onExclude(row)">
                      排除
                    </el-button>
                    <el-button size="small" @click="onRedetect(row)">重检</el-button>
                  </div>
                </template>
              </el-table-column>
            </el-table>

            <div class="pagination">
              <el-pagination
                v-model:current-page="photoPage"
                v-model:page-size="photoPageSize"
                :total="photoTotal"
                :page-sizes="[10, 20, 50]"
                layout="total, sizes, prev, pager, next"
                @current-change="loadPhotos"
                @size-change="onPhotoSizeChange"
              />
            </div>
          </div>
        </el-tab-pane>
      </el-tabs>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { callFunction } from '../api';
import { formatTime } from '../labels';
import CloudImage from '../components/CloudImage.vue';

/** el-tag 的 type 取值 */
type TagType = 'primary' | 'success' | 'info' | 'warning' | 'danger';

interface ReidMeta {
  modelVersion?: string;
  detectorVersion?: string;
  packFileId?: string;
  catCount?: number;
  photoCount?: number;
  tauAbs?: number;
  tauMargin?: number;
  tauHigh?: number;
  updatedAt?: any;
}

interface ReidSettings {
  aiOpen?: boolean;
  reidOpen?: boolean;
}

interface ReidWorker {
  workerId: string;
  online?: boolean;
  lastSeen?: any;
  gpuId?: string | number;
  modelVersion?: string;
  detectorVersion?: string;
  queueDepth?: number;
  status?: string;
}

interface ReidQueue {
  pending?: number;
  running?: number;
  failed?: number;
}

interface ReidCleaning {
  ok?: number;
  multi_cat?: number;
  no_cat?: number;
}

interface ReidToday {
  total?: number;
  match?: number;
  unknown?: number;
  noCat?: number;
  top1AcceptRate?: number | null;
  correctRate?: number | null;
  reject?: number;
  newCat?: number;
  p95LatencyMs?: number;
}

interface ReidStatusData {
  meta?: ReidMeta | null;
  settings?: ReidSettings | null;
  workers?: ReidWorker[];
  queue?: ReidQueue;
  cleaning?: ReidCleaning;
  embeddings?: number;
  today?: ReidToday | null;
}

interface ReidModelMetrics {
  /** 留一评估（全库互查），最接近线上表现；后台优先显示它 */
  evalRank1?: number;
  evalRank3?: number;
  evalMAP?: number;
  /** 完整 meta 快照：只有带快照的 reid 版本才能被「切换为当前」 */
  metaSnapshot?: any;
  /** 训练时 val 查 train 的指标（门禁用 valMAP） */
  rank1?: number;
  rank3?: number;
  mAP?: number;
  valMAP?: number;
  [key: string]: any;
}

interface ReidModel {
  _id?: string;
  kind?: string;
  version?: string;
  fileId?: string;
  sha256?: string;
  dim?: number;
  inputSize?: number;
  metrics?: ReidModelMetrics;
  status?: string;
  createTime?: any;
}

interface ModelListData {
  list?: ReidModel[];
  total?: number;
  page?: number;
  pageSize?: number;
}

interface ReidBox {
  box?: number[];
  score?: number;
  area?: number;
}

interface ReidPhoto {
  _id: string;
  catId?: string;
  catName?: string;
  fileId: string;
  catCount?: number;
  boxes?: ReidBox[];
  box?: number[] | null;
  dominantBox?: number[] | null;
  quality?: string;
  reviewStatus?: string;
  blurVar?: number | null;
  width?: number;
  height?: number;
  createTime?: any;
}

interface PhotoListData {
  list?: ReidPhoto[];
  total?: number;
  page?: number;
  pageSize?: number;
}

const activeTab = ref('overview');

// ==================== 概览 ====================
const statusLoading = ref(false);
const syncing = ref(false);
const training = ref(false);

const meta = ref<ReidMeta | null>(null);
const settings = reactive<ReidSettings>({ aiOpen: true, reidOpen: false });
const workers = ref<ReidWorker[]>([]);
const queue = reactive<Required<ReidQueue>>({ pending: 0, running: 0, failed: 0 });
const cleaning = reactive<Required<ReidCleaning>>({ ok: 0, multi_cat: 0, no_cat: 0 });
const embeddings = ref(0);
const today = ref<ReidToday>({});

const onlineCount = computed(() => workers.value.filter((w) => w.online).length);

/** 无结果率 =（unknown + no_cat）/ 总次数 */
const noResultRate = computed<number | null>(() => {
  const total = Number(today.value.total || 0);
  if (!total) return null;
  const noResult = Number(today.value.unknown || 0) + Number(today.value.noCat || 0);
  return noResult / total;
});

// ==================== 模型版本 ====================
const modelsLoading = ref(false);
const models = ref<ReidModel[]>([]);
const modelTotal = ref(0);
const modelPage = ref(1);
const modelPageSize = ref(20);
const promotingVersion = ref('');

// ==================== 数据清洗 ====================
const photosLoading = ref(false);
const photos = ref<ReidPhoto[]>([]);
const photoTotal = ref(0);
const photoPage = ref(1);
const photoPageSize = ref(20);
const qualityFilter = ref('');
const reviewFilter = ref('');
const photoActing = ref('');

const QUALITY_OPTIONS = [
  { label: '全部', value: '' },
  { label: 'ok（正常）', value: 'ok' },
  { label: 'multi_cat（多猫）', value: 'multi_cat' },
  { label: 'ambiguous（歧义）', value: 'ambiguous' },
  { label: 'no_cat（无猫）', value: 'no_cat' },
  { label: 'too_small（太小）', value: 'too_small' },
  { label: 'low_quality（模糊）', value: 'low_quality' },
];

const REVIEW_OPTIONS = [
  { label: '全部', value: '' },
  { label: 'pending（待复核）', value: 'pending' },
  { label: 'approved（已采纳）', value: 'approved' },
  { label: 'excluded（已排除）', value: 'excluded' },
  { label: 'provisional（临时）', value: 'provisional' },
];

const QUALITY_LABEL: Record<string, string> = {
  ok: '正常',
  multi_cat: '多猫',
  ambiguous: '歧义',
  no_cat: '无猫',
  too_small: '太小',
  low_quality: '模糊',
};

const REVIEW_LABEL: Record<string, string> = {
  pending: '待复核',
  approved: '已采纳',
  excluded: '已排除',
  provisional: '临时',
};

function qualityInfo(quality?: string): { text: string; type: TagType } {
  if (quality === 'ok') return { text: QUALITY_LABEL.ok, type: 'success' };
  if (quality === 'multi_cat') return { text: QUALITY_LABEL.multi_cat, type: 'warning' };
  if (quality === 'no_cat') return { text: QUALITY_LABEL.no_cat, type: 'danger' };
  return { text: QUALITY_LABEL[quality || ''] || quality || '-', type: 'info' };
}

function reviewInfo(status?: string): { text: string; type: TagType } {
  if (status === 'pending') return { text: REVIEW_LABEL.pending, type: 'warning' };
  if (status === 'approved') return { text: REVIEW_LABEL.approved, type: 'success' };
  if (status === 'excluded') return { text: REVIEW_LABEL.excluded, type: 'info' };
  if (status === 'provisional') return { text: REVIEW_LABEL.provisional, type: 'info' };
  return { text: status || '-', type: 'info' };
}

function modelStatus(status?: string): { text: string; type: TagType } {
  if (status === 'active') return { text: '使用中', type: 'success' };
  if (status === 'candidate') return { text: '候选', type: 'warning' };
  if (status === 'retired') return { text: '已退役', type: 'info' };
  return { text: status || '-', type: 'info' };
}

/** 0~1 的比例格式化为百分比，取不到显示 - */
function pct(v: number | null | undefined): string {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '-';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

/** metrics 里的 Rank-1 / Rank-3 / mAP 都是 0~1 */
function fmtMetric(v: any): string {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '-';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function topScore(row: ReidPhoto): string {
  // 注意：boxes 在 detector.mapBack 里按**面积**降序排，boxes[0] 是最大框、不一定是最高分。
  // 早期取 boxes[0].score，多猫图会显示错的「最高分」。
  const list = (row.boxes || []).map(b => Number(b && b.score)).filter(v => Number.isFinite(v));
  if (!list.length) return '-';
  return Math.max(...list).toFixed(3);
}

function canUseDominant(row: ReidPhoto): boolean {
  return !!(row.dominantBox || (row.boxes && row.boxes.length));
}

// ==================== 数据加载 ====================
async function loadStatus() {
  statusLoading.value = true;
  try {
    const res = await callFunction<ReidStatusData>('reidAdmin', { action: 'status' });
    if (res.code === 0 && res.data) {
      const d = res.data;
      meta.value = d.meta || null;
      settings.aiOpen = d.settings?.aiOpen !== false;
      settings.reidOpen = d.settings?.reidOpen === true;
      workers.value = d.workers || [];
      queue.pending = d.queue?.pending ?? 0;
      queue.running = d.queue?.running ?? 0;
      queue.failed = d.queue?.failed ?? 0;
      cleaning.ok = d.cleaning?.ok ?? 0;
      cleaning.multi_cat = d.cleaning?.multi_cat ?? 0;
      cleaning.no_cat = d.cleaning?.no_cat ?? 0;
      embeddings.value = d.embeddings ?? 0;
      today.value = d.today || {};
    } else {
      ElMessage.error(res.message || '加载失败');
    }
  } catch (err: any) {
    console.error('[Reid] 概览加载失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    statusLoading.value = false;
  }
}

async function loadModels() {
  modelsLoading.value = true;
  try {
    const res = await callFunction<ModelListData>('reidAdmin', {
      action: 'models',
      page: modelPage.value,
      pageSize: modelPageSize.value,
    });
    if (res.code === 0 && res.data) {
      models.value = res.data.list || [];
      modelTotal.value = Number(res.data.total || 0);
    } else {
      ElMessage.error(res.message || '加载失败');
    }
  } catch (err: any) {
    console.error('[Reid] 模型版本加载失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    modelsLoading.value = false;
  }
}

async function loadPhotos() {
  photosLoading.value = true;
  try {
    const params: Record<string, any> = {
      action: 'photos',
      page: photoPage.value,
      pageSize: photoPageSize.value,
    };
    if (qualityFilter.value) params.quality = qualityFilter.value;
    if (reviewFilter.value) params.reviewStatus = reviewFilter.value;

    const res = await callFunction<PhotoListData>('reidAdmin', params);
    if (res.code === 0 && res.data) {
      photos.value = res.data.list || [];
      photoTotal.value = Number(res.data.total || 0);
    } else {
      ElMessage.error(res.message || '加载失败');
    }
  } catch (err: any) {
    console.error('[Reid] 数据清洗加载失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    photosLoading.value = false;
  }
}

function onTabChange(name: string | number) {
  if (name === 'overview') loadStatus();
  else if (name === 'models') loadModels();
  else if (name === 'cleaning') loadPhotos();
}

// ==================== 概览操作 ====================
async function onSync() {
  syncing.value = true;
  try {
    const res = await callFunction('reidAdmin', { action: 'enqueueSync' });
    if (res.code === 0) {
      ElMessage.success(res.message || '已排队');
      await loadStatus();
    } else {
      ElMessage.error(res.message || '同步失败');
    }
  } catch (err: any) {
    console.error('[Reid] 同步失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    syncing.value = false;
  }
}

async function onTrain() {
  try {
    await ElMessageBox.confirm(
      '训练会占用 GPU，完成后会自动重提全库特征、重建索引，可能持续较长时间。确定现在开始训练吗？',
      '立即训练',
      { type: 'warning', confirmButtonText: '开始训练', cancelButtonText: '取消' }
    );
  } catch (e) {
    return;
  }

  training.value = true;
  try {
    const res = await callFunction('reidAdmin', { action: 'enqueueTrain' });
    if (res.code === 0) {
      ElMessage.success(res.message || '已排队');
      await loadStatus();
    } else {
      ElMessage.error(res.message || '训练排队失败');
    }
  } catch (err: any) {
    console.error('[Reid] 训练排队失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    training.value = false;
  }
}

// ==================== 模型版本操作 ====================
function onModelSizeChange() {
  modelPage.value = 1;
  loadModels();
}

async function onPromote(row: ReidModel) {
  try {
    await ElMessageBox.confirm(
      `确定将版本「${row.version || '-'}」切换为当前线上版本吗？切换后识别会立即使用该版本的模型与索引。`,
      '切换模型版本',
      { type: 'warning', confirmButtonText: '切换', cancelButtonText: '取消' }
    );
  } catch (e) {
    return;
  }

  promotingVersion.value = row.version || '';
  try {
    // 带上 kind：后端按 kind 定位版本，避免「ReID 与检测器版本号相同」时切错对象
    const res = await callFunction('reidAdmin', { action: 'promote', version: row.version, kind: row.kind || 'reid' });
    if (res.code === 0) {
      ElMessage.success(res.message || '已切换');
      await Promise.all([loadModels(), loadStatus()]);
    } else {
      ElMessage.error(res.message || '切换失败');
    }
  } catch (err: any) {
    console.error('[Reid] 切换版本失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    promotingVersion.value = '';
  }
}

// ==================== 数据清洗操作 ====================
function onFilterChange() {
  photoPage.value = 1;
  loadPhotos();
}

function onPhotoSizeChange() {
  photoPage.value = 1;
  loadPhotos();
}

async function submitReview(
  row: ReidPhoto,
  decision: 'use_dominant' | 'pick' | 'exclude',
  boxIndex?: number
) {
  if (decision === 'exclude') {
    try {
      await ElMessageBox.confirm(
        `确定排除「${row.catName || '这张'}」的这张照片吗？排除后不会用于训练与检索。`,
        '排除照片',
        { type: 'warning', confirmButtonText: '排除', cancelButtonText: '取消' }
      );
    } catch (e) {
      return;
    }
  }

  photoActing.value = row._id;
  try {
    const payload: Record<string, any> = {
      action: 'reviewPhoto',
      photoId: row._id,
      decision,
    };
    if (decision === 'pick') payload.boxIndex = boxIndex;

    const res = await callFunction('reidAdmin', payload);
    if (res.code === 0) {
      ElMessage.success(res.message || '已提交');
      await loadPhotos();
    } else {
      ElMessage.error(res.message || '操作失败');
    }
  } catch (err: any) {
    console.error('[Reid] 复核失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    photoActing.value = '';
  }
}

function onUseDominant(row: ReidPhoto) {
  submitReview(row, 'use_dominant');
}

function onPickBox(row: ReidPhoto, idx: any) {
  submitReview(row, 'pick', Number(idx));
}

function onExclude(row: ReidPhoto) {
  submitReview(row, 'exclude');
}

async function onRedetect(row: ReidPhoto) {
  photoActing.value = row._id;
  try {
    const res = await callFunction('reidAdmin', { action: 'redetect', photoId: row._id });
    if (res.code === 0) {
      ElMessage.success(res.message || '已重新排队检测');
      await loadPhotos();
    } else {
      ElMessage.error(res.message || '重检失败');
    }
  } catch (err: any) {
    console.error('[Reid] 重检失败:', err);
    ElMessage.error(err?.message || '网络异常');
  } finally {
    photoActing.value = '';
  }
}

onMounted(loadStatus);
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
.overview-actions {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin-bottom: 16px;
}
.stat-row {
  margin-bottom: 16px;
}
.stat-card {
  height: 100%;
}
.stat-card :deep(.el-card__header) {
  padding: 12px 16px;
  font-size: 14px;
  font-weight: 600;
}
.kv {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  color: #606266;
  line-height: 1.9;
}
.kv .k {
  color: #909399;
  flex-shrink: 0;
}
.num {
  font-weight: 600;
  color: #303133;
}
.sub {
  color: #909399;
  font-size: 12px;
  line-height: 1.7;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.worker-row {
  padding: 8px 0;
  border-bottom: 1px dashed #ebeef5;
}
.worker-row:last-child {
  border-bottom: none;
}
.worker-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.worker-id {
  font-size: 12px;
  color: #606266;
  word-break: break-all;
}
.empty {
  color: #c0c4cc;
  font-size: 13px;
  text-align: center;
  padding: 12px 0;
}
.thresholds {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-wrap: wrap;
  color: #909399;
  font-size: 13px;
}
.thresholds b {
  color: #303133;
  font-weight: 600;
}
.filters {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 16px;
}
.filter-select {
  width: 180px;
}
.cat-name {
  font-weight: 600;
}
.cat-sub {
  color: #909399;
  font-size: 12px;
}
.sha {
  color: #606266;
  font-size: 12px;
}
.op-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.op-row :deep(.el-button) {
  margin-left: 0;
}
.pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 16px;
}
</style>
