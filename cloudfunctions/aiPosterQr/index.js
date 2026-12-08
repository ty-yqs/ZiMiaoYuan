/**
 * aiPosterQr 云函数 — 给领养海报生成小程序码
 *
 * 为什么要单独一个函数：
 * - 生成小程序码要 openapi 权限（config.json 里的 wxacode.get / wxacode.getUnlimited），
 *   单独放一个最小权限的函数比给每个函数都开这个权限安全；
 * - 生成失败必须能降级：拿不到专属码就用根目录那张静态二维码，
 *   不能让"二维码挂了"导致整张海报出不来。
 *
 * 扫码兼容性（重要）：
 * - 早期版本用 getUnlimited + scene，详情页必须解析 options.scene；
 *   如果线上小程序还是旧版，只读 options.catId，就会显示「猫咪不存在」。
 * - 现在优先用 wxacode.get，把 catId 放在页面 path 的 query 里：
 *   新旧版本的详情页都能直接拿到 options.catId。
 * - get 有 10 万张的累计限额，失败时再退回 getUnlimited + scene，
 *   最后才用静态二维码兜底。
 *
 * 入参：{ catId }
 * 出参：{ fileId, kind: 'cat' | 'static', scene? }
 */

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const ENV_ID = process.env.TCB_ENV || 'cloud2-d1gbjipxm9c21dd8d';
/** 云存储桶：形如 636c-<envId>-<appid>，换环境时用环境变量覆盖 */
const BUCKET = process.env.POSTER_QR_BUCKET || '636c-cloud2-d1gbjipxm9c21dd8d-1464135428';

/** 根目录的静态二维码（用户提供的兜底图，258×258） */
const STATIC_QR_PATH = 'gh_2c83e8739f75_258.jpg';

/** 专属码落在云存储的位置（v2：改用 ?catId= 的 path，旧码不再复用） */
const QR_VERSION = 'v2';
const qrPath = (catId) => `ai/qrcode/${QR_VERSION}/${catId}.jpg`;

/** 扫码后跳到猫咪详情页 */
const QR_PAGE = 'pages/cats/detail/detail';

/**
 * 云存储路径 → fileID
 *
 * 云开发 SDK 的 getTempFileURL 只认 fileID 不认路径，
 * 所以这里按 cloud://<envId>.<bucket>/<path> 拼出来。
 */
function fileIdOf(path) {
  return `cloud://${ENV_ID}.${BUCKET}/${path}`;
}

/** 路径对应的文件是否已存在 */
async function exists(fileId) {
  try {
    const res = await cloud.getTempFileURL({ fileList: [fileId] });
    const item = (res.fileList || [])[0] || {};
    return !!(item.tempFileURL && item.status === 0);
  } catch (e) {
    return false;
  }
}

/**
 * 上传小程序码到云存储
 * @param {string} catId
 * @param {{buffer?: Buffer}} res
 * @returns {Promise<string>} fileID
 */
async function uploadCode(catId, res) {
  const buffer = res && res.buffer;
  if (!buffer || !buffer.length) throw new Error('小程序码返回为空');

  const up = await cloud.uploadFile({
    cloudPath: qrPath(catId),
    fileContent: buffer,
  });
  return up.fileID;
}

/**
 * 方案 A：wxacode.get + ?catId=
 * 新旧版本的详情页都只读 options.catId，扫码即可直接进对应猫咪。
 * @param {string} catId
 * @returns {Promise<string>} fileID
 */
async function createCodeWithQuery(catId) {
  const res = await cloud.openapi.wxacode.get({
    path: `${QR_PAGE}?catId=${encodeURIComponent(catId)}`,
    width: 430,
    autoColor: false,
    lineColor: { r: 0, g: 0, b: 0 },
    isHyaline: false,   // 白底不透明，贴在海报上不会透出插画
  });
  return uploadCode(catId, res);
}

/**
 * 方案 B：wxacode.getUnlimited + scene
 * get 达到限额或不可用时使用；需要详情页支持解析 options.scene。
 * @param {string} catId
 * @returns {Promise<string>} fileID
 */
async function createCodeWithScene(catId) {
  const res = await cloud.openapi.wxacode.getUnlimited({
    scene: catId.slice(0, 32),
    page: QR_PAGE,
    width: 430,
    autoColor: false,
    lineColor: { r: 0, g: 0, b: 0 },
    isHyaline: false,
  });
  return uploadCode(catId, res);
}

/**
 * 生成专属小程序码并转存云存储
 * @param {string} catId
 * @returns {Promise<string>} fileID
 */
async function createCatCode(catId) {
  try {
    return await createCodeWithQuery(catId);
  } catch (err) {
    console.warn(
      '[aiPosterQr] wxacode.get 失败，尝试 getUnlimited:',
      err && (err.errMsg || err.message)
    );
    return await createCodeWithScene(catId);
  }
}

exports.main = async (event = {}) => {
  // 只有打开海报页的人会调它，拿不到 openid 说明不是小程序端
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { code: -1, message: '请先登录', data: null };

  const catId = String(event.catId || '').trim();
  // catId 会拼进云存储路径和页面 path，只允许字母数字下划线短横线
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(catId)) {
    return { code: -1, message: '缺少猫咪信息', data: null };
  }

  // 1) 专属码已经生成过就直接复用
  const catFileId = fileIdOf(qrPath(catId));
  if (await exists(catFileId)) {
    return { code: 0, message: 'ok', data: { fileId: catFileId, kind: 'cat', scene: catId } };
  }

  // 2) 现场生成
  try {
    const fileId = await createCatCode(catId);
    return { code: 0, message: 'ok', data: { fileId, kind: 'cat', scene: catId } };
  } catch (err) {
    console.warn('[aiPosterQr] 生成专属小程序码失败，退回静态二维码:', err && (err.errMsg || err.message));

    // 3) 降级：根目录的静态二维码
    const staticFileId = fileIdOf(STATIC_QR_PATH);
    if (await exists(staticFileId)) {
      return {
        code: 0,
        message: 'ok',
        data: {
          fileId: staticFileId,
          kind: 'static',
          fallbackReason: String((err && (err.errMsg || err.message)) || '').slice(0, 120),
        },
      };
    }

    console.error('[aiPosterQr] 静态二维码也取不到:', staticFileId);
    return { code: -1, message: '二维码暂不可用', data: null };
  }
};
