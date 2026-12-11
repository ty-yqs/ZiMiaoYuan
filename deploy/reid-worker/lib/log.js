/**
 * 极简日志：带时间/级别/模块前缀；日志里禁止出现密钥与完整 openid。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

let currentLevel = LEVELS.info;

function setLevel(level) {
  currentLevel = LEVELS[String(level || 'info').toLowerCase()] || LEVELS.info;
}

function ts() {
  return new Date().toISOString();
}

function emit(level, scope, args) {
  if (LEVELS[level] < currentLevel) return;
  const prefix = `[${ts()}] ${level.toUpperCase()} ${scope ? `[${scope}]` : ''}`;
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(prefix, ...args);
}

/** 脱敏：把疑似密钥/长 token 打码 */
function scrub(value) {
  if (typeof value === 'string') {
    return value
      .replace(/(Secret(Id|Key)\s*[:=]\s*)\S+/gi, '$1***')
      .replace(/\b(AKID[A-Za-z0-9]{10,})\b/g, 'AKID***');
  }
  return value;
}

function create(scope) {
  const wrap = (level) => (...args) => emit(level, scope, args.map(scrub));
  return {
    debug: wrap('debug'),
    info: wrap('info'),
    warn: wrap('warn'),
    error: wrap('error'),
  };
}

// 同时支持 `require('./log')('scope')` 与 `require('./log').create('scope')`
module.exports = create;
module.exports.create = create;
module.exports.setLevel = setLevel;
module.exports.scrub = scrub;
module.exports.LEVELS = LEVELS;
