import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('仓库不再提供独立网页启动脚本', () => {
  assert.equal(fs.existsSync(path.join(root, 'start-web.cmd')), false);
});

test('直接运行 server.mjs 不再启动网页服务', () => {
  const result = spawnSync(process.execPath, ['server.mjs', '--port', '0'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 2000,
    windowsHide: true,
  });

  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /TEAMAI_CLIENT_READY/);
});
