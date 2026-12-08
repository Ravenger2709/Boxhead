import path from 'node:path';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.swf', 'application/x-shockwave-flash'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.mp3', 'audio/mpeg'],
  ['.ogg', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.woff2', 'font/woff2'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

export function within(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

export function reply(response, status, body, head = false, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  response.end(head ? undefined : body);
}

export function rejectUpgrade(socket, status, label) {
  socket.end(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function isAllowedUpgradeOrigin(originHeader, hostHeader) {
  if (originHeader === undefined) return true;
  try {
    const origin = new URL(originHeader);
    return ['http:', 'https:'].includes(origin.protocol)
      && !origin.username && !origin.password && origin.pathname === '/'
      && !origin.search && !origin.hash
      && origin.host.toLowerCase() === String(hostHeader ?? '').toLowerCase();
  } catch {
    return false;
  }
}

export function createStaticHttpHandler({ getCanonicalRoot, isReady, isStopping }) {
  return async function handleHttp(request, response) {
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) {
      request.resume();
      response.setHeader('Allow', 'GET, HEAD');
      return reply(response, 405, 'method_not_allowed', head);
    }
    const target = request.url ?? '';
    if (!target.startsWith('/') || target.startsWith('//') || target.includes('#')) {
      return reply(response, 400, 'bad_request', head);
    }
    let pathname;
    try {
      pathname = decodeURIComponent(target.split('?')[0]);
    } catch {
      return reply(response, 400, 'bad_request', head);
    }
    const segments = pathname.split('/');
    if (pathname.includes('\u0000') || pathname.includes('\\')
      || segments.some((part) => part === '..' || part === '.')) {
      return reply(response, 400, 'bad_request', head);
    }
    if (pathname === '/healthz' || pathname === '/readyz') {
      const healthy = pathname === '/healthz' || (isReady() && !isStopping());
      return reply(response, healthy ? 200 : 503, JSON.stringify({
        ok: healthy, service: 'original-lockstep',
      }), head, 'application/json; charset=utf-8');
    }
    if (isStopping()) return reply(response, 503, 'shutting_down', head);
    if (segments.some((part) => part.startsWith('.'))) return reply(response, 403, 'forbidden', head);
    const canonicalRoot = getCanonicalRoot();
    const candidate = path.resolve(canonicalRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!within(canonicalRoot, candidate)) return reply(response, 403, 'forbidden', head);
    try {
      const file = await realpath(candidate);
      if (!within(canonicalRoot, file)) return reply(response, 403, 'forbidden', head);
      const info = await stat(file);
      if (!info.isFile()) return reply(response, 404, 'not_found', head);
      response.writeHead(200, {
        'Content-Type': MIME.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      if (head) return response.end();
      await pipeline(createReadStream(file), response);
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        response.destroy();
        return;
      }
      const status = ['ENOENT', 'ENOTDIR'].includes(error.code) ? 404 : error.code === 'EACCES' ? 403 : 500;
      reply(response, status, status === 404 ? 'not_found' : status === 403 ? 'forbidden' : 'internal_error', head);
    }
  };
}
