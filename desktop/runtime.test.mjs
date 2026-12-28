import test from 'node:test';
import assert from 'node:assert/strict';
import {
  startDesktopBackend,
  isAllowedAppUrl,
  isExternalHttpUrl,
} from './runtime.mjs';

test('桌面后端使用指定工作区和随机端口启动并支持关闭', async () => {
  let received;
  let closed = false;
  const backend = await startDesktopBackend({
    workspace: 'D:\\团队项目',
    cli: 'D:\\tools\\teamai.exe',
    startServerImpl: async (options) => {
      received = options;
      return {
        url: 'http://127.0.0.1:52123',
        port: 52123,
        server: { close: (callback) => { closed = true; callback(); } },
      };
    },
  });

  assert.deepEqual(received, {
    workspace: 'D:\\团队项目',
    port: 0,
    cli: 'D:\\tools\\teamai.exe',
    syncTimeoutMs: 120_000,
  });
  assert.equal(backend.url, 'http://127.0.0.1:52123');
  await backend.close();
  assert.equal(closed, true);
});

test('桌面窗口只允许停留在当前本机服务来源', () => {
  const origin = 'http://127.0.0.1:52123';

  assert.equal(isAllowedAppUrl('http://127.0.0.1:52123/#/overview', origin), true);
  assert.equal(isAllowedAppUrl('http://127.0.0.1:52124/', origin), false);
  assert.equal(isAllowedAppUrl('https://example.com/', origin), false);
  assert.equal(isAllowedAppUrl('javascript:alert(1)', origin), false);
});

test('仅将 HTTP 和 HTTPS 外部链接交给系统浏览器', () => {
  assert.equal(isExternalHttpUrl('https://github.com/947046599/teamai-assets-client'), true);
  assert.equal(isExternalHttpUrl('http://127.0.0.1:48270/'), true);
  assert.equal(isExternalHttpUrl('file:///C:/Windows/win.ini'), false);
  assert.equal(isExternalHttpUrl('javascript:alert(1)'), false);
});
