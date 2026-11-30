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

test('a typed finalize capacity refusal never retries or falls back to legacy', async () => {
  const dir = mkdtempForTestSync('upload-finalize-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const requests: string[] = [];
  const runHeaders: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    runHeaders.push(req.headers['x-agent-device-run-id'] as string | undefined);
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/upload/preflight') {
        res.end(
          JSON.stringify({
            ok: true,
            uploadId: 'ticket-1',
            upload: {
              url: `http://127.0.0.1:${(server.address() as { port: number }).port}/upload/direct/ticket-1`,
              headers: {},
            },
          }),
        );
      } else if (req.url === '/upload/finalize') {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false, reason: 'UPLOAD_CAPACITY_EXCEEDED' }));
      } else {
        res.end(JSON.stringify({ ok: true, uploadId: 'ticket-1' }));
      }
    });
  });
  try {
    const port = await listenOnLoopback(server);
    await assert.rejects(
      uploadArtifact({
        localPath: file,
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'test-token',
        leaseId: 'lease-1',
        runId: 'run-1',
        tenantId: 'tenant-1',
        env: process.env,
      }),
      (error: unknown) =>
        error instanceof Error &&
        'details' in error &&
        (error.details as { reason?: string }).reason === 'UPLOAD_CAPACITY_EXCEEDED',
    );
    assert.deepEqual(requests, [
      'POST /upload/preflight',
      'PUT /upload/direct/ticket-1',
      'POST /upload/finalize',
    ]);
    assert.deepEqual(runHeaders, ['run-1', 'run-1', 'run-1']);
  } finally {
    await closeLoopbackServer(server);
  }
});

test('legacy fallback carries the run scope to the daemon', async () => {
  const dir = mkdtempForTestSync('upload-legacy-run-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'legacy-payload');
  const requests: string[] = [];
  const runHeaders: Array<string | undefined> = [];
  const contentLengths: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    runHeaders.push(req.headers['x-agent-device-run-id'] as string | undefined);
    contentLengths.push(req.headers['content-length']);
    req.resume();
    req.on('end', () => {
      if (req.url === '/upload/preflight') {
        res.statusCode = 404;
        res.end();
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true, uploadId: 'legacy-1' }));
      }
    });
  });
  try {
    const port = await listenOnLoopback(server);
    const uploadId = await uploadArtifact({
      localPath: file,
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'test-token',
      leaseId: 'lease-1',
      runId: 'run-1',
      tenantId: 'tenant-1',
      env: process.env,
    });
    assert.equal(uploadId, 'legacy-1');
    assert.deepEqual(requests, ['POST /upload/preflight', 'POST /upload']);
    assert.deepEqual(runHeaders, ['run-1', 'run-1']);
    assert.equal(contentLengths[1], String(Buffer.byteLength('legacy-payload')));
  } finally {
    await closeLoopbackServer(server);
  }
});

test('legacy capacity refusal retains the typed retriable reason', async () => {
  const dir = mkdtempForTestSync('upload-legacy-capacity-client-');
  const file = path.join(dir, 'app.apk');
  fs.writeFileSync(file, 'capacity-payload');
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      if (req.url === '/upload/preflight') {
        res.statusCode = 404;
        res.end();
        return;
      }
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
        (error.details as { reason?: string; retriable?: boolean }).reason ===
          'UPLOAD_CAPACITY_EXCEEDED' &&
        (error.details as { retriable?: boolean }).retriable === true,
    );
    assert.deepEqual(requests, ['POST /upload/preflight', 'POST /upload']);
  } finally {
    await closeLoopbackServer(server);
  }
});
