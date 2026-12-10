/**
 * 深理猫谱 - 全局配置
 */

// 云开发环境 ID
const ENV_ID = 'cloud2-d1gbjipxm9c21dd8d';

// 猫咪毛色枚举
const CAT_COLORS = [
  '橘猫', '橘白', '奶牛', '三花', '黑猫', '白猫', '灰猫',
  '狸花', '狸白', '玳瑁', '雀猫', '简州猫', '其他'
];

// 性别选项
const GENDER_OPTIONS = [
  { label: '公猫', value: 'male' },
  { label: '母猫', value: 'female' },
  { label: '未知', value: 'unknown' },
];

// 年龄段选项
const AGE_OPTIONS = [
  { label: '幼猫 (<1岁)', value: 'kitten' },
  { label: '成年猫', value: 'adult' },
  { label: '老年猫', value: 'elderly' },
  { label: '未知', value: 'unknown' },
];

// 分页大小
const PAGE_SIZE = 10;

// 云存储路径前缀
const STORAGE_PREFIX = {
  CAT_AVATAR: 'cats/avatars/',
  CAT_PHOTO: 'cats/photos/',
  RECORD_PHOTO: 'records/photos/',
  USER_AVATAR: 'users/avatars/',
};

module.exports = {
  ENV_ID,
  CAT_COLORS,
  GENDER_OPTIONS,
  AGE_OPTIONS,
  PAGE_SIZE,
  STORAGE_PREFIX,
};
