import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignoredDirs = new Set(['node_modules', 'dist', '.git']);
const files = collectScripts(root);
const failures = [];

for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) failures.push({ file, output: result.stderr || result.stdout });
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`语法检查失败：${failure.file}\n${failure.output}`);
  }
  process.exit(1);
}

process.stdout.write(`LINT_OK files=${files.length}\n`);

function collectScripts(directory) {
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirs.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...collectScripts(fullPath));
    else if (/\.(?:mjs|js)$/i.test(entry.name)) found.push(fullPath);
  }
  return found;
}
