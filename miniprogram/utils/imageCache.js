/**
 * 深理猫谱 - 图片缓存工具
 *
 * 将 cloud:// 文件 ID 下载到本地持久化存储，
 * 避免每次进入页面都重新加载图片。
 *
 * 流程：
 * 1. 检查本地缓存映射表，如有则直接返回本地路径
 * 2. 否则调用 getTempFileURL 获取临时 HTTPS 链接
 * 3. 下载到 USER_DATA_PATH 持久化目录
 * 4. 保存 cloud:// → 本地路径 映射到 Storage
 */

const CACHE_MAP_KEY = 'imageCacheMap';
const CACHE_DIR = 'imgCache/';

// ==================== 内部工具 ====================

/** 读取缓存映射表 */
function getCacheMap() {
  try {
    return wx.getStorageSync(CACHE_MAP_KEY) || {};
  } catch (e) {
    return {};
  }
}

/** 写入缓存映射表 */
function setCacheMap(map) {
  try {
    wx.setStorageSync(CACHE_MAP_KEY, map);
  } catch (e) {
    console.error('[ImageCache] 写入缓存映射表失败:', e);
  }
}

/** 格式化文件大小 */
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ==================== 公开 API ====================

/**
 * 获取单张图片的缓存 URL
 *
 * @param {string} cloudFileID - cloud:// 格式的文件 ID
 * @returns {Promise<string|null>} 本地文件路径，或 null
 */
async function getCachedImageUrl(cloudFileID) {
  if (!cloudFileID) return null;

  // 非 cloud:// 链接直接返回（本地路径、HTTP 链接等）
  if (!cloudFileID.startsWith('cloud://')) return cloudFileID;

  const cacheMap = getCacheMap();

  // 命中缓存：检查文件是否仍然存在
  if (cacheMap[cloudFileID]) {
    try {
      const fs = wx.getFileSystemManager();
      fs.accessSync(cacheMap[cloudFileID]);
      return cacheMap[cloudFileID];
    } catch (e) {
      // 文件已被清理，移除失效映射
      delete cacheMap[cloudFileID];
      setCacheMap(cacheMap);
    }
  }

  // 未命中：下载并缓存
  try {
    // Step 1: 获取临时 HTTPS 链接
    const tempRes = await wx.cloud.getTempFileURL({
      fileList: [cloudFileID],
    });

    const fileInfo = tempRes.fileList && tempRes.fileList[0];
    if (!fileInfo || !fileInfo.tempFileURL) {
      console.warn('[ImageCache] getTempFileURL 返回空:', cloudFileID);
      return null;
    }

    // 检查是否报错（如文件不存在）
    if (fileInfo.status !== 0) {
      console.warn('[ImageCache] 云文件状态异常:', fileInfo.status, cloudFileID);
      return null;
    }

    // Step 2: 下载到本地
    const downloadRes = await new Promise((resolve, reject) => {
      wx.downloadFile({
        url: fileInfo.tempFileURL,
        success: resolve,
        fail: reject,
      });
    });

    if (downloadRes.statusCode !== 200) {
      console.warn('[ImageCache] 下载失败, statusCode:', downloadRes.statusCode);
      // 降级：返回临时链接（2 小时内有效）
      return fileInfo.tempFileURL;
    }

    // Step 3: 保存到持久化目录
    const fileName = `${CACHE_DIR}${Date.now()}_${Math.random().toString(36).slice(2, 8)}.jpg`;
    const savedPath = await new Promise((resolve, reject) => {
      const fs = wx.getFileSystemManager();
      fs.saveFile({
        tempFilePath: downloadRes.tempFilePath,
        filePath: `${wx.env.USER_DATA_PATH}/${fileName}`,
        success: (res) => resolve(res.savedFilePath),
        fail: reject,
      });
    });

    // Step 4: 更新映射表
    cacheMap[cloudFileID] = savedPath;
    setCacheMap(cacheMap);

    return savedPath;
  } catch (e) {
    console.error('[ImageCache] 缓存图片失败:', cloudFileID, e);
    return null;
  }
}

/**
 * 批量获取图片缓存 URL（更高效）
 *
 * 对 cloud:// 文件 ID 列表进行批量转换和缓存。
 * 已缓存的文件直接返回，未缓存的通过单次 getTempFileURL + 并行下载处理。
 *
 * @param {string[]} cloudFileIDs - cloud:// 格式的文件 ID 列表
 * @returns {Promise<string[]>} 对应的本地路径列表（与输入顺序一致）
 */
async function getCachedImageUrls(cloudFileIDs) {
  if (!cloudFileIDs || cloudFileIDs.length === 0) return [];

  const cacheMap = getCacheMap();
  const fs = wx.getFileSystemManager();

  // 分离已缓存和未缓存
  const results = new Array(cloudFileIDs.length).fill(null);
  const uncachedIndices = [];
  const uncachedIDs = [];

  for (let i = 0; i < cloudFileIDs.length; i++) {
    const id = cloudFileIDs[i];
    if (!id) {
      results[i] = null;
      continue;
    }
    if (!id.startsWith('cloud://')) {
      results[i] = id; // 非 cloud:// 链接直接保留
      continue;
    }

    // 检查缓存
    if (cacheMap[id]) {
      try {
        fs.accessSync(cacheMap[id]);
        results[i] = cacheMap[id];
        continue;
      } catch (e) {
        delete cacheMap[id];
      }
    }

    uncachedIndices.push(i);
    uncachedIDs.push(id);
  }

  if (uncachedIDs.length === 0) {
    setCacheMap(cacheMap); // 可能清理了失效条目
    return results;
  }

  // 批量获取临时链接（每次最多 50 个）
  try {
    const tempRes = await wx.cloud.getTempFileURL({
      fileList: uncachedIDs,
    });

    const downloads = [];

    for (let j = 0; j < tempRes.fileList.length; j++) {
      const fileInfo = tempRes.fileList[j];
      const originalIndex = uncachedIndices[j];

      if (!fileInfo || !fileInfo.tempFileURL || fileInfo.status !== 0) {
        results[originalIndex] = null;
        continue;
      }

      // 并行下载
      downloads.push(
        new Promise((resolve) => {
          wx.downloadFile({
            url: fileInfo.tempFileURL,
            success: (downloadRes) => {
              if (downloadRes.statusCode !== 200) {
                // 降级：使用临时链接
                results[originalIndex] = fileInfo.tempFileURL;
                resolve();
                return;
              }

              const fileName = `${CACHE_DIR}${Date.now()}_${j}_${Math.random().toString(36).slice(2, 6)}.jpg`;
              const fs2 = wx.getFileSystemManager();
              fs2.saveFile({
                tempFilePath: downloadRes.tempFilePath,
                filePath: `${wx.env.USER_DATA_PATH}/${fileName}`,
                success: (saveRes) => {
                  const cloudID = uncachedIDs[j];
                  cacheMap[cloudID] = saveRes.savedFilePath;
                  results[originalIndex] = saveRes.savedFilePath;
                  resolve();
                },
                fail: () => {
                  results[originalIndex] = fileInfo.tempFileURL;
                  resolve();
                },
              });
            },
            fail: () => {
              results[originalIndex] = null;
              resolve();
            },
          });
        })
      );
    }

    await Promise.all(downloads);
    setCacheMap(cacheMap);
  } catch (e) {
    console.error('[ImageCache] 批量缓存失败:', e);
  }

  return results;
}

/**
 * 批量获取 cloud:// 图片的临时 HTTPS 链接（不下载到本地）
 *
 * rich-text 的 <img> 仅支持网络图片，无法渲染本地缓存路径，
 * 所以富文本正文里的图片统一用临时链接（约 2 小时有效）。
 *
 * @param {string[]} cloudFileIDs - cloud:// 文件 ID 列表
 * @returns {Promise<string[]>} 与输入顺序一致的临时链接列表
 */
async function getTempImageUrls(cloudFileIDs) {
  if (!cloudFileIDs || cloudFileIDs.length === 0) return [];

  const results = new Array(cloudFileIDs.length).fill('');
  try {
    const res = await wx.cloud.getTempFileURL({ fileList: cloudFileIDs });
    const byId = {};
    (res.fileList || []).forEach((f) => {
      if (f && f.fileID && f.tempFileURL) byId[f.fileID] = f.tempFileURL;
    });
    cloudFileIDs.forEach((id, i) => {
      results[i] = byId[id] || '';
    });
  } catch (e) {
    console.error('[ImageCache] 获取临时链接失败:', e);
  }
  return results;
}

/**
 * 解析 HTML 字符串里的 cloud:// 图片为临时 HTTPS 链接
 *
 * 用于 rich-text 渲染富文本正文：把 <img src="cloud://..."> 的 src
 * 批量转换成可渲染的临时链接（rich-text 不支持本地路径）。
 *
 * @param {string} html - 含 cloud:// 图片的 HTML 字符串
 * @returns {Promise<string>} 替换后的 HTML 字符串
 */
async function resolveHtmlImages(html) {
  if (!html) return html;

  const re = /cloud:\/\/[^\s"'<>()]+/g;
  const ids = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    ids.push(m[0]);
  }
  if (ids.length === 0) return html;

  const unique = [...new Set(ids)];
  const urls = await getTempImageUrls(unique);

  let result = html;
  unique.forEach((id, i) => {
    const url = urls[i];
    if (url && url !== id) {
      result = result.split(id).join(url);
    }
  });

  return result;
}

/**
 * 获取缓存大小信息
 *
 * @returns {Promise<{count: number, size: number, sizeFormatted: string}>}
 */
async function getCacheSize() {
  const cacheMap = getCacheMap();
  const entries = Object.entries(cacheMap);

  if (entries.length === 0) {
    return { count: 0, size: 0, sizeFormatted: '0 B' };
  }

  let totalSize = 0;
  let validCount = 0;
  const fs = wx.getFileSystemManager();
  const invalidKeys = [];

  for (const [cloudID, localPath] of entries) {
    try {
      const stat = fs.statSync(localPath);
      totalSize += stat.size;
      validCount++;
    } catch (e) {
      invalidKeys.push(cloudID);
    }
  }

  // 清理失效条目
  if (invalidKeys.length > 0) {
    for (const key of invalidKeys) {
      delete cacheMap[key];
    }
    setCacheMap(cacheMap);
  }

  return {
    count: validCount,
    size: totalSize,
    sizeFormatted: formatSize(totalSize),
  };
}

/**
 * 清除所有图片缓存
 *
 * @returns {Promise<{clearedCount: number}>}
 */
async function clearImageCache() {
  const cacheMap = getCacheMap();
  const entries = Object.entries(cacheMap);
  const fs = wx.getFileSystemManager();

  let clearedCount = 0;

  for (const [, localPath] of entries) {
    try {
      fs.unlinkSync(localPath);
      clearedCount++;
    } catch (e) {
      // 文件可能已被删除
    }
  }

  // 尝试删除缓存目录（忽略失败）
  try {
    fs.rmdirSync(`${wx.env.USER_DATA_PATH}/${CACHE_DIR}`);
  } catch (e) {
    // 目录不存在或非空
  }

  // 清除映射表
  try {
    wx.removeStorageSync(CACHE_MAP_KEY);
  } catch (e) {
    // ignore
  }

  return { clearedCount };
}

module.exports = {
  getCachedImageUrl,
  getCachedImageUrls,
  getTempImageUrls,
  resolveHtmlImages,
  getCacheSize,
  clearImageCache,
};
