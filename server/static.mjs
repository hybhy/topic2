// 给样例底图和 P6 网页用的静态文件服务：支持 Range（本地视频拖进度条要用）。
import fs from 'node:fs';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.sdp': 'application/sdp',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};

export function mimeOf(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

/** 解析 Range: bytes=... 只支持单段；没有或无法解析时返回 null。 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    start = size - Number(m[2]);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Number(m[2]);
  }
  if (!Number.isFinite(start) || start < 0 || start >= size) return { unsatisfiable: true };
  return { start, end: Math.min(end, size - 1) };
}

/**
 * 发送一个文件。目录返回 false（交给调用方处理），其他情况都结束响应并返回 true。
 * @param {boolean} options.index  目录不存在时的默认文件，用作 "/"
 */
export function sendFile(req, res, filePath, { cacheControl = 'no-cache' } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return false;

  const headers = {
    'Content-Type': mimeOf(filePath),
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
  };
  const range = parseRange(req.headers.range, stat.size);
  if (range?.unsatisfiable) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
    res.end();
    return true;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size - 1;
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Length': end - start + 1,
    'Last-Modified': stat.mtime.toUTCString(),
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}),
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  if (start > end) {
    res.end();
    return true;
  }
  fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
  return true;
}
