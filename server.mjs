#!/usr/bin/env node
// TeamAI 资产客户端内部服务，由 Electron 主进程托管，不提供独立网页入口。
// 仅绑定 127.0.0.1 环回地址；写操作需 x-teamai-csrf 令牌；错误响应统一
// { code, message, requestId }（见 assets-client/error-codes.md）。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi } from './api.mjs';
import { writeStderr } from './stdio.mjs';
import {
  newRequestId, newCsrfToken, ClientError,
  assertLoopbackHost, assertLoopbackOrigin, assertWriteToken,
  assertJsonContentType, readBody, logSafe,
} from './security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERSION = '0.1.0';
const UI_DIR = path.join(__dirname, 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-request-id': body.requestId ?? '',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function serveStatic(res, pathname, requestId) {
  let rel;
  try {
    rel = decodeURIComponent(pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
  } catch {
    sendJson(res, 400, { code: 'BAD_REQUEST', message: '请求格式错误', requestId });
    return;
  }
  const file = path.resolve(UI_DIR, rel);
  if (file !== UI_DIR && !file.startsWith(`${UI_DIR}${path.sep}`)) {
    sendJson(res, 404, { code: 'NOT_FOUND', message: '资源不存在', requestId });
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: '资源不存在', requestId });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(buf);
  });
}

export function startServer({ workspace, port: requestedPort, cli, syncTimeoutMs = 120_000 }) {
  const csrfToken = newCsrfToken();
  const api = createApi({ workspace, repoRoot: path.dirname(__dirname), explicitCli: cli, version: VERSION, csrfToken, syncTimeoutMs });
  let actualPort = requestedPort;

  const server = http.createServer((req, res) => {
    const requestId = newRequestId();
    const started = Date.now();
    void (async () => {
      let status = 500;
      let code = null;
      try {
        assertLoopbackHost(req.headers.host, actualPort);

        let url;
        try {
          url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
        } catch {
          throw new ClientError('BAD_REQUEST', '请求格式错误', 400);
        }
        const pathname = url.pathname;

        if (!pathname.startsWith('/api/')) {
          serveStatic(res, pathname, requestId);
          status = 200;
          return;
        }

        if (req.method === 'POST') {
          assertJsonContentType(req.headers['content-type']);
          assertLoopbackOrigin(req.headers.origin, actualPort);
        }
        const bodyText = req.method === 'POST' ? await readBody(req) : '';
        let body = {};
        if (req.method === 'POST' && bodyText.trim() !== '') {
          try {
            body = JSON.parse(bodyText);
          } catch {
            throw new ClientError('BAD_REQUEST', '请求格式错误', 400);
          }
        }
        const isWrite = pathname === '/api/tags/subscribe'
          || pathname === '/api/tags/unsubscribe'
          || pathname === '/api/sync'
          || pathname === '/api/workspace/switch'
          || pathname === '/api/score/run'
          || pathname === '/api/score/drain'
          || pathname === '/api/benchmarks/run'
          || /^\/api\/skills\/[^/]+\/exclude$/.test(pathname);
        if (isWrite) {
          assertWriteToken(req.headers['x-teamai-csrf'] ?? body.csrf, csrfToken);
        }

        const refresh = url.searchParams.get('refresh') === '1';
        let result;
        const route = `${req.method} ${pathname}`;
        switch (route) {
          case 'GET /api/health': result = await api.health(); break;
          case 'GET /api/bootstrap': result = await api.bootstrap(); break;
          case 'GET /api/overview': result = await api.overview({ refresh }); break;
          case 'GET /api/status': result = await api.status({ refresh }); break;
          case 'GET /api/assets': result = await api.assets(url.searchParams.get('type'), { refresh }); break;
          case 'GET /api/skills': result = await api.skills({ refresh }); break;
          case 'GET /api/tags': result = await api.tags({ refresh }); break;
          case 'GET /api/hooks': result = await api.hooks(); break;
          case 'GET /api/mcp': result = await api.mcp(); break;
          case 'GET /api/roles': result = await api.roles({ refresh }); break;
          case 'GET /api/projects': result = await api.projects(); break;
          case 'GET /api/members': result = await api.members(); break;
          case 'GET /api/models': result = await api.models(); break;
          case 'GET /api/doctor': result = await api.doctor(); break;
          case 'GET /api/scorers': result = await api.scorers({ refresh }); break;
          case 'GET /api/benchmarks': result = await api.benchmarks({ refresh }); break;
          case 'GET /api/score/options': result = await api.scoreOptions({ refresh }); break;
          case 'GET /api/jobs': result = await api.jobs(); break;
          case 'GET /api/write-status': result = await api.writeStatus(); break;
          case 'GET /api/workspaces': result = await api.workspaces(); break;
          case 'POST /api/tags/subscribe': result = await api.writeTags('subscribe', body.tags); break;
          case 'POST /api/tags/unsubscribe': result = await api.writeTags('unsubscribe', body.tags); break;
          case 'POST /api/sync': result = await api.sync({ force: body.force === true }); break;
          case 'POST /api/workspace/switch': result = await api.switchWorkspace(body.workspace ?? body.id); break;
          case 'POST /api/score/run': result = await api.submitScore(body); break;
          case 'POST /api/score/drain': result = await api.startDrain(); break;
          case 'POST /api/benchmarks/run': result = await api.submitBenchmark(body); break;
          default: {
            const skillMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
            const excludeMatch = pathname.match(/^\/api\/skills\/([^/]+)\/exclude$/);
            if (req.method === 'GET' && skillMatch) {
              result = await api.skillDetail(decodeURIComponent(skillMatch[1]), { refresh });
            } else if (req.method === 'POST' && excludeMatch) {
              result = await api.writeSkillExclude(decodeURIComponent(excludeMatch[1]), body.excluded === true);
            } else {
              throw new ClientError('NOT_FOUND', '接口不存在', 404);
            }
          }
        }
        status = 200;
        // 数组结果（如 models）不能被对象展开吞掉索引：包装为 { items }。
        const payload = Array.isArray(result) ? { items: result, requestId } : { ...result, requestId };
        sendJson(res, status, payload);
      } catch (e) {
        status = e instanceof ClientError ? e.status : 500;
        code = e instanceof ClientError ? e.code : 'INTERNAL_ERROR';
        const message = e instanceof ClientError ? e.message : '服务器内部错误';
        const details = e instanceof ClientError && e.details ? e.details : undefined;
        sendJson(res, status, { code, message, requestId, ...(details ? { details } : {}) });
      } finally {
        logSafe({ method: req.method, path: req.url, status, ms: Date.now() - started, requestId, code });
      }
    })();
  });

  server.on('error', (err) => {
    writeStderr(`[assets-client] 服务启动失败：${err.message}\n`);
    process.exit(1);
  });

  return new Promise((resolve, reject) => {
    server.listen(requestedPort, '127.0.0.1', () => {
      actualPort = server.address().port;
      const url = `http://127.0.0.1:${actualPort}`;
      writeStderr(`[assets-client] 工作区：${workspace}\n`);
      writeStderr(`[assets-client] 仅监听环回地址 127.0.0.1:${actualPort}\n`);
      resolve({ url, port: actualPort, server, csrfToken });
    });
    server.on('error', reject);
  });
}
