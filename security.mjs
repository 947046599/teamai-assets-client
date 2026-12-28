// 资产客户端安全层：环回绑定、Host/Origin 校验、写令牌、请求体限制、脱敏与安全日志。
// 新增错误码需同步登记 assets-client/error-codes.md。
import crypto from 'node:crypto';
import { writeStderr } from './stdio.mjs';

export function newRequestId() {
  return `req-${crypto.randomBytes(4).toString('hex')}`;
}

export function newCsrfToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export class ClientError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.name = 'ClientError';
    this.code = code;
    this.message = message;
    this.status = status;
    this.details = details;
  }
}

const ok = (cond, code, message, status) => {
  if (!cond) throw new ClientError(code, message, status);
};

/** Host 头只允许本机回环，防 DNS 重绑定。 */
export function assertLoopbackHost(hostHeader, port) {
  const host = String(hostHeader ?? '').trim();
  const allowed = new Set([
    '127.0.0.1', 'localhost', '::1', '[::1]',
    `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`,
  ]);
  ok(allowed.has(host), 'FORBIDDEN_HOST', '非本机 Host 被拒绝', 403);
}

/** 写请求的 Origin 必须来自本机页面，防跨站请求伪造。 */
export function assertLoopbackOrigin(originHeader, port) {
  const origin = String(originHeader ?? '').trim();
  if (origin === '') return; // 同源 fetch 也可能不带 Origin；令牌校验兜底
  const allowed = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  ok(allowed.has(origin), 'FORBIDDEN_ORIGIN', '非本机来源被拒绝', 403);
}

export function assertWriteToken(actual, expected) {
  ok(actual != null && actual !== '', 'WRITE_TOKEN_REQUIRED', '缺少写操作令牌，请刷新页面后重试', 401);
  ok(actual === expected, 'WRITE_TOKEN_INVALID', '写操作令牌无效，请刷新页面后重试', 403);
}

export function assertJsonContentType(contentType) {
  ok(String(contentType ?? '').toLowerCase().includes('application/json'),
    'UNSUPPORTED_MEDIA_TYPE', '请求体格式不支持，请使用 application/json', 415);
}

export const MAX_BODY_BYTES = 64 * 1024;

/** 读取请求体，限制大小；超限返回 BODY_TOO_LARGE。 */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ClientError('BODY_TOO_LARGE', '请求体过大', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => reject(new ClientError('BAD_REQUEST', '请求格式错误', 400)));
  });
}

/** 脱敏通用文本：常见的令牌/密钥取值形式。 */
export function redactText(text) {
  return String(text ?? '')
    .replace(/sk-[A-Za-z0-9_-]{10,}/g, 'sk-***')
    .replace(/((?:token|key|secret|passwd|password|authorization|apikey|api_key))(=|:)\s*[^\s"',`;]+/gi, '$1$2***');
}

/** 脱敏 MCP endpoint：URL 去掉查询串与片段，stdio 去掉命令行中的令牌形式取值。 */
export function redactEndpoint(endpoint) {
  const text = String(endpoint ?? '').trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      u.search = '';
      u.hash = '';
      if (u.username || u.password) {
        u.username = '***';
        u.password = '***';
      }
      return u.toString();
    } catch {
      return redactText(text);
    }
  }
  return redactText(text);
}

/**
 * 结构化日志：只含错误码与 requestId，绝不记录请求体、请求头、CLI 输出或路径。
 * 新增字段需先经过安全评审并同步本文件注释。
 */
export function logSafe(entry) {
  writeStderr(`[assets-client] ${JSON.stringify({ requestId: entry.requestId, code: entry.code ?? null })}\n`);
}
