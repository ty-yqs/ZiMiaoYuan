/**
 * 响应与错误
 */

const { ERROR_CODES } = require('./config');

function success(data = null, message = 'ok') {
  return { code: 0, message, data };
}

function fail(message = 'error', codeOrCode = -1) {
  if (typeof codeOrCode === 'string') {
    return { code: -1, reidCode: codeOrCode, message, data: null };
  }
  return { code: codeOrCode, message, data: null };
}

/** 带业务错误码的失败响应（前端按 reidCode 给话术） */
function failWith(reidCode, message) {
  return { code: -1, reidCode, message, data: null };
}

class ReIdError extends Error {
  constructor(message, reidCode = ERROR_CODES.UNAVAILABLE, extra = {}) {
    super(message);
    this.name = 'ReIdError';
    this.reidCode = reidCode;
    this.publicMessage = message;
    this.extra = extra;
    this.retryable = !!extra.retryable;
  }
}

module.exports = { success, fail, failWith, ReIdError };
