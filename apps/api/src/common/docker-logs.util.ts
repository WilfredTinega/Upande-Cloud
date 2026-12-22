// Docker multiplexes a container's stdout/stderr (when it has no TTY) into
// frames: 8-byte header [stream, 0, 0, 0, size (uint32 big-endian)] then the
// payload. Removing only control bytes left the size byte in the text whenever
// it was printable, so lines began with stray "F", "C", ">", "9"…
// Output that is not framed (a TTY container) is returned as it is.
export function demuxDockerLogs(buf: Buffer): string {
  const parts: string[] = [];
  let i = 0;
  while (i + 8 <= buf.length && buf[i] <= 2 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 0) {
    const size = buf.readUInt32BE(i + 4);
    parts.push(buf.subarray(i + 8, i + 8 + size).toString('utf8'));
    i += 8 + size;
  }
  if (i < buf.length) parts.push(buf.subarray(i).toString('utf8'));
  return parts.join('');
}

/** Log text → clean lines (colour codes and control characters removed). */
export function logLines(text: string): string[] {
  return text
    .split('\n')
    // eslint-disable-next-line no-control-regex
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '').trimEnd())
    .filter(Boolean);
}
