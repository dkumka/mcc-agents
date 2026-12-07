import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { allowedPath, config } from './config.ts';
import { check, HttpError } from './fsapi.ts';
import { mimeOf } from './mime.ts';

/**
 * HTML preview («Просмотр» in the file viewer): the page runs with its scripts, but isolated.
 *
 * - Every response carries `Content-Security-Policy: sandbox …` without `allow-same-origin`: the page gets an opaque
 *   origin, so its scripts cannot use our API, cookies or storage, even opened in a tab of its own.
 * - Such a page sends no cookies (opaque origin ⇒ cross-site; mcc_session is SameSite=Lax), so its `style.css`, `app.js`,
 *   images cannot pass the nginx login. Instead the URL carries a signed, expiring token for ONE folder — the HTML's own:
 *   `/api/preview/<scope>.<exp>.<sig>/<path inside the folder>`; relative links resolve inside it. nginx lets
 *   `/api/preview/` through without the login (deploy/nginx-…), the token is checked here.
 * - Inside the folder: no dot-files / dot-folders (.env, .git…), nothing outside, symlinks resolved and checked again.
 *   An HTML right in ~ or /tmp gets that folder without sub-folders (~/secrets stays out).
 */

const KEY_FILE = path.join(config.dataDir, 'preview.key');
const TTL_MS = 24 * 3600_000;

let key: Buffer | null = null;
function secret(): Buffer {
  if (key) return key;
  try {
    key = fs.readFileSync(KEY_FILE);
    if (key.length >= 32) return key;
  } catch {}
  key = randomBytes(32);
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  return key;
}

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const sign = (scope: string, exp: number) => createHmac('sha256', secret()).update(`${scope}\n${exp}`).digest('base64url');

/** Folders whose sub-folders a preview must not reach: only the files right in them. */
function flat(dir: string): boolean {
  return dir === config.home || dir === '/tmp';
}

/** GET /api/preview-link?path=<file.html> (behind the login) → a URL the isolated page can use. */
export function previewLink(q: URLSearchParams): { url: string; expires: number } {
  const abs = check(q.get('path'));
  if (!/\.html?$/i.test(abs)) throw new HttpError(400, 'HTML file required');
  if (!fs.statSync(abs).isFile()) throw new HttpError(400, 'not a file');
  // Uploads from unrelated chats share a daily directory. Sign only this attachment.
  const scope = abs.startsWith(path.join(config.dataDir, 'uploads') + '/') ? abs : path.dirname(abs);
  if (!allowedPath(scope)) throw new HttpError(403, 'path not allowed');
  const exp = Date.now() + TTL_MS;
  const rel = encodeURIComponent(path.basename(abs));
  return { url: `/api/preview/${b64(scope)}.${exp}.${sign(scope, exp)}/${rel}`, expires: exp };
}

const SANDBOX = 'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

/** GET/HEAD /api/preview/<token>/<path> — no login (nginx); the token decides. */
export function servePreview(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  const rest = pathname.slice('/api/preview/'.length);
  const slash = rest.indexOf('/');
  const token = slash < 0 ? rest : rest.slice(0, slash);
  const [scopeB64, expRaw, sig] = token.split('.');
  const exp = Number(expRaw);
  if (!scopeB64 || !sig || !Number.isFinite(exp)) throw new HttpError(404, 'not found');
  const scope = Buffer.from(scopeB64, 'base64url').toString();
  const want = Buffer.from(sign(scope, exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw new HttpError(403, 'bad preview link');
  if (Date.now() > exp) throw new HttpError(410, 'ссылка на просмотр устарела — откройте файл заново');
  let rel: string;
  try {
    rel = decodeURIComponent(slash < 0 ? '' : rest.slice(slash + 1));
  } catch {
    throw new HttpError(400, 'bad path');
  }
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) throw new HttpError(404, 'not found');
  if (flat(scope) && parts.length > 1) throw new HttpError(404, 'not found');
  const attachment = scope.startsWith(path.join(config.dataDir, 'uploads') + '/');
  if (attachment && rel !== path.basename(scope)) throw new HttpError(404, 'not found');
  const abs = attachment ? scope : path.join(scope, ...parts);
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new HttpError(404, 'not found');
  }
  // a symlink must not lead out of the folder
  if (!allowedPath(real) || !(attachment ? real === scope : real.startsWith(scope + '/')) || (flat(scope) && path.dirname(real) !== scope)) throw new HttpError(404, 'not found');
  if (path.relative(scope, real).split(path.sep).some((part) => part.startsWith('.'))) throw new HttpError(404, 'not found');
  const st = fs.statSync(real);
  if (!st.isFile()) throw new HttpError(404, 'not found');
  let type = mimeOf(real);
  if (/^text\/|javascript|json|xml|svg/.test(type) && !/charset=/.test(type)) type += '; charset=utf-8';
  const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers: http.OutgoingHttpHeaders = {
    'content-type': type,
    'content-security-policy': `${SANDBOX}; frame-ancestors 'self'`,
    'x-content-type-options': 'nosniff',
    // the token is in the URL: never hand it to CDNs and other sites the page loads from
    'referrer-policy': 'no-referrer',
    // the page's origin is opaque: its own CSS/JS/images/fetch() are cross-origin requests to us
    'access-control-allow-origin': '*',
    'cross-origin-resource-policy': 'cross-origin',
    'cache-control': 'private, no-cache',
    'last-modified': st.mtime.toUTCString(),
    etag,
    'content-length': st.size,
  };
  if (req.headers['if-none-match'] === etag) {
    delete headers['content-length'];
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  const stream = fs.createReadStream(real);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
