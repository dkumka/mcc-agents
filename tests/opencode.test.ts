// Exercise ACP startup without any provider credentials or model requests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Hub } from '../apps/agentd/src/hub.ts';

test('OpenCode reports a missing CLI promptly and retries after installation', { timeout: 5000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcc-opencode-'));
  process.env.OPENCODE_BIN = path.join(dir, 'opencode');
  process.env.AGENTD_DATA = dir;
  const { OpenCodeAdapter } = await import('../apps/agentd/src/opencode/index.ts');
  const adapter = new OpenCodeAdapter({ peek() {} } as unknown as Hub);
  t.after(() => {
    adapter.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const missing = await adapter.capabilities();
  assert.equal(missing.available, false);
  assert.match(missing.error ?? '', /CLI OpenCode не установлен/);
  fs.writeFileSync(process.env.OPENCODE_BIN, `#!/usr/bin/env node
    if (process.argv[2] === 'models') {
      console.log('opencode-go/deepseek-v4.1-flash');
    } else {
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        const result = method === 'session/new' ? { sessionId: 'example' } : {};
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
    }
  `, { mode: 0o700 });
  const caps = await adapter.capabilities();
  assert.equal(caps.available, true);
  assert.deepEqual(caps.defaults, { model: 'opencode-go/deepseek-v4.1-flash', effort: 'high', permissionMode: 'build' });
  assert.equal(await adapter.prepare(dir, {}), 'example');
});
