import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { writeStreamSafely } from '../stdio.mjs';

test('日志管道断开产生 EPIPE 时不会触发未捕获异常', async () => {
  const broken = new Writable({
    write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    },
  });

  assert.equal(writeStreamSafely(broken, '日志\n'), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('输出流已销毁时安全忽略后续写入', () => {
  const stream = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  stream.destroy();

  assert.equal(writeStreamSafely(stream, '日志\n'), false);
});
