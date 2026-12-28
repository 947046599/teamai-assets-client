const guardedStreams = new WeakSet();

export function writeStreamSafely(stream, text) {
  if (!stream || typeof stream.write !== 'function') return false;
  if (!guardedStreams.has(stream) && typeof stream.on === 'function') {
    guardedStreams.add(stream);
    stream.on('error', () => {});
  }
  if (stream.destroyed || stream.writableEnded) return false;
  try {
    stream.write(String(text));
    return true;
  } catch {
    return false;
  }
}

export function writeStdout(text) {
  return writeStreamSafely(process.stdout, text);
}

export function writeStderr(text) {
  return writeStreamSafely(process.stderr, text);
}
