import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCli } from '../cli.mjs';

test('Windows 下优先在 PATH 中寻找 teamai.exe 而不是无扩展名脚本', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-cli-'));
  const scriptDir = path.join(root, 'script');
  const exeDir = path.join(root, 'exe');
  fs.mkdirSync(scriptDir);
  fs.mkdirSync(exeDir);
  fs.writeFileSync(path.join(scriptDir, 'teamai'), '');
  fs.writeFileSync(path.join(scriptDir, 'teamai.cmd'), '');
  fs.writeFileSync(path.join(exeDir, 'teamai.exe'), '');

  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = [scriptDir, exeDir].join(path.delimiter);

  const resolved = resolveCli({ explicitCli: null, repoRoot: root });
  assert.equal(resolved.kind, 'global');
  assert.equal(resolved.path, path.join(exeDir, 'teamai.exe'));
});
