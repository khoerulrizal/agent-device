import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'vitest';
import { closeLoopbackServer, listenOnLoopback, mkdtempForTestSync } from '@agent-device/test-kit';
import { uploadArtifact } from '../upload-client.ts';

test('a typed preflight capacity refusal never falls back to the legacy route', async () => {
  const dir = mkdtempForTestSync('upload-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, reason: 'UPLOAD_CAPACITY_EXCEEDED' }));
    });
  });
  try {
    const port = await listenOnLoopback(server);
    await assert.rejects(
      uploadArtifact({
        localPath: file,
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
        env: process.env,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'details' in error &&
        (error.details as { reason?: string }).reason === 'UPLOAD_CAPACITY_EXCEEDED',
    );
    assert.deepEqual(requests, ['POST /upload/preflight']);
  } finally {
    await closeLoopbackServer(server);
  }
});
