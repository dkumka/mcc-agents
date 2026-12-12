// Upload limit (200 MB), streaming save, early 413 rejection, and abort cleanup (apps/agentd/src/uploads.ts).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_MB } from '@mcc-agents/protocol';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-uploads-test-'));
process.env.AGENTD_DATA = tmpDir;

const { handleUpload, MAX_UPLOAD, UPLOADS_DIR, uploadsStats } = await import('../apps/agentd/src/uploads.ts');

const sockPath = path.join(tmpDir, 'upload.sock');
let currentCap: number | undefined;
let srv: http.Server;

before(async () => {
  srv = http.createServer((req, res) => handleUpload(req, res, currentCap));
  await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
});

after(async () => {
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function post(
  body: Buffer,
  headers: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: sockPath,
        path: '/api/upload',
        method: 'POST',
        headers: {
          Host: 'agents.mcc.klemid.ru',
          Origin: 'https://agents.mcc.klemid.ru',
          'X-File-Name': encodeURIComponent('отчёт.pdf'),
          'Content-Type': 'application/pdf',
          'Content-Length': body.length,
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(raw);
          } catch {}
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('upload limit is 200 MiB across protocol and agentd', () => {
  assert.equal(MAX_UPLOAD_MB, 200);
  assert.equal(MAX_UPLOAD_BYTES, 200 * 1024 * 1024);
  assert.equal(MAX_UPLOAD, 200 * 1024 * 1024);
  assert.equal(UPLOADS_DIR, path.join(tmpDir, 'uploads'));
});

test('valid file streams to disk and preserves original name', async () => {
  currentCap = undefined;
  const payload = Buffer.from('PDF test payload 12345');
  const { status, json } = await post(payload);
  assert.equal(status, 200);
  assert.equal(json.name, 'отчёт.pdf');
  assert.equal(json.size, payload.length);
  assert.equal(json.mediaType, 'application/pdf');
  assert.equal(typeof json.path, 'string');
  assert.deepEqual(fs.readFileSync(String(json.path)), payload);
});

test('declared Content-Length above 200 MiB is rejected immediately with 413', async () => {
  currentCap = undefined;
  const { status, json } = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: sockPath,
        path: '/api/upload',
        method: 'POST',
        headers: {
          Host: 'agents.mcc.klemid.ru',
          Origin: 'https://agents.mcc.klemid.ru',
          'X-File-Name': 'huge.bin',
          'Content-Length': 201 * 1024 * 1024,
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(raw) });
        });
      },
    );
    req.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
    });
    req.flushHeaders();
  });
  assert.equal(status, 413);
  assert.equal(json.error, 'Файл больше 200 МБ');
});

test('chunked stream exceeding cap returns 413 and deletes partial file', async () => {
  currentCap = 1024;
  const beforeFiles = uploadsStats().files;
  const { status } = await new Promise<{ status: number }>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: sockPath,
        path: '/api/upload',
        method: 'POST',
        headers: {
          Host: 'agents.mcc.klemid.ru',
          Origin: 'https://agents.mcc.klemid.ru',
          'X-File-Name': 'overflow.bin',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
      },
    );
    req.on('error', reject);
    req.write(Buffer.alloc(700, 1));
    req.end(Buffer.alloc(700, 2));
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(status, 413);
  assert.equal(uploadsStats().files, beforeFiles);
  currentCap = undefined;
});

test('aborted upload deletes incomplete file from uploads directory', async () => {
  currentCap = undefined;
  const beforeFiles = uploadsStats().files;
  await new Promise<void>((resolve) => {
    const req = http.request({
      socketPath: sockPath,
      path: '/api/upload',
      method: 'POST',
      headers: {
        Host: 'agents.mcc.klemid.ru',
        Origin: 'https://agents.mcc.klemid.ru',
        'X-File-Name': 'aborted.bin',
        'Content-Length': 1024 * 1024,
      },
    });
    req.on('error', () => {});
    req.write(Buffer.alloc(4096, 7), () => {
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 20);
    });
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(uploadsStats().files, beforeFiles);
});
