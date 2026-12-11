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
async function isReidReady() {
  try {
    const res = await getCollection('reid_index_meta').doc('active').get();
    const m = res && res.data;
    return !!(m && m.modelFileId && m.packFileId);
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
