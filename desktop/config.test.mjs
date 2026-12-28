import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDesktopArgs, buildWindowOptions } from './config.mjs';

test('桌面参数默认使用用户主目录与随机端口', () => {
  const options = parseDesktopArgs([], {
    homedir: 'C:\\Users\\测试用户',
    env: {},
  });

  assert.deepEqual(options, {
    workspace: 'C:\\Users\\测试用户',
    port: 0,
    cli: null,
  });
});

test('桌面参数支持工作区、CLI 和端口覆盖', () => {
  const options = parseDesktopArgs([
    '--workspace', 'D:\\团队项目',
    '--cli=D:\\tools\\teamai.exe',
    '--port', '48300',
  ], {
    homedir: 'C:\\Users\\测试用户',
    env: {},
  });

  assert.deepEqual(options, {
    workspace: 'D:\\团队项目',
    port: 48300,
    cli: 'D:\\tools\\teamai.exe',
  });
});

test('桌面参数拒绝无效端口并给出中文定位信息', () => {
  assert.throws(
    () => parseDesktopArgs(['--port', '70000'], { homedir: 'C:\\Users\\测试用户', env: {} }),
    /--port 必须是 0 到 65535 的整数/,
  );
});

test('应用窗口禁用 Node 集成并保持独立上下文', () => {
  const options = buildWindowOptions('D:\\app\\icon.png');

  assert.equal(options.width, 1440);
  assert.equal(options.height, 900);
  assert.equal(options.minWidth, 1100);
  assert.equal(options.minHeight, 700);
  assert.equal(options.icon, 'D:\\app\\icon.png');
  assert.equal(options.webPreferences.nodeIntegration, false);
  assert.equal(options.webPreferences.contextIsolation, true);
  assert.equal(options.webPreferences.sandbox, true);
});
