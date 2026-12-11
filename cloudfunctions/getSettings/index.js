/**
 * getSettings 云函数 — 获取全局功能开关（公开读）
 *
 * 返回针对当前调用者生效的开关：
 * - 对已设置昵称头像的用户：返回全局开关原值
 * - 对未设置昵称头像的游客：仅在 guestBrowseOpen 开放时才可见
 *
 * 返回 { feedOpen, recordsOpen, notesOpen, uploadOpen, aiOpen }（均为生效值）。
 */
const cloud = require('wx-server-sdk');
const { COLLECTIONS, success, getCollection, isGuestUser } = require('./db');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const DEFAULTS = { feedOpen: true, recordsOpen: true, notesOpen: true, guestBrowseOpen: true, uploadOpen: true, aiOpen: true, reidOpen: false };

/**
 * 识猫是否「已就绪」：由 reid_index_meta/active 派生，不落库。
 * 不写进 settings 的原因：manageSettings 是整文档 set，
 * 把派生值塞进去会被任何一次开关保存覆盖。
 */
/** 识猫就绪所需的 meta 字段（与 cloudfunctions/common/reid/config.js 的 READY_FIELDS 保持一致） */
const REID_META_COLLECTION = 'reid_index_meta';
const REID_META_ID = 'active';
const REID_READY_FIELDS = ['modelFileId', 'detectorFileId', 'packFileId'];
const SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * 识猫是否就绪
 *
 * 判定必须与 cloudfunctions/common/reid 的 engine.readMeta + db.isReidReady 完全一致：
 * 早期这里只判 modelFileId + packFileId（漏了 detector、也没校验 sha），
 * 导致「前端入口已开、真调用却返回 REID_NOT_READY」。
 */
async function isReidReady() {
  try {
    const res = await getCollection(REID_META_COLLECTION).doc(REID_META_ID).get();
    const m = res && res.data;
    if (!m) return false;
    for (const f of REID_READY_FIELDS) if (!m[f]) return false;
    return SHA256_RE.test(String(m.modelSha256 || '')) && SHA256_RE.test(String(m.detectorSha256 || ''));
  } catch (e) {
    return false;
  }
}

async function readSettings() {
  try {
    const res = await getCollection(COLLECTIONS.SETTINGS).doc('global').get();
    if (res && res.data) {
      return {
        feedOpen: res.data.feedOpen !== false,
        recordsOpen: res.data.recordsOpen !== false,
        notesOpen: res.data.notesOpen !== false,
        guestBrowseOpen: res.data.guestBrowseOpen !== false,
        uploadOpen: res.data.uploadOpen !== false,
        aiOpen: res.data.aiOpen !== false,
        reidOpen: res.data.reidOpen === true,
      };
    }
  } catch (e) {
    // 集合/文档不存在或读取失败时走默认值
  }
  return { ...DEFAULTS };
}

exports.main = async () => {
  try {
    const raw = await readSettings();
    const { OPENID } = cloud.getWXContext();
    const isGuest = await isGuestUser(OPENID);
    const guestAllowed = !isGuest || raw.guestBrowseOpen;

    return success({
      feedOpen: raw.feedOpen && guestAllowed,
      recordsOpen: raw.recordsOpen && guestAllowed,
      notesOpen: raw.notesOpen && guestAllowed,
      uploadOpen: raw.uploadOpen !== false,
      aiOpen: raw.aiOpen !== false,
      reidOpen: raw.reidOpen === true,
      reidReady: await isReidReady(),
    });
  } catch (err) {
    return success({ feedOpen: true, recordsOpen: true, notesOpen: true, uploadOpen: true, aiOpen: true, reidOpen: false, reidReady: false });
  }
};
