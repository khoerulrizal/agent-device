import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import http from 'node:http';
import { test } from 'vitest';
import {
  closeLoopbackServer,
  listenOnLoopback,
  skipWhenLoopbackUnavailable,
} from '@agent-device/test-kit';
import { cleanupUploadedArtifact } from '../../resources/artifact-tracking.ts';
import { createDaemonHttpServer } from '../http/http-server.ts';

test('declared legacy upload size admits small artifacts while chunked uploads reserve the ceiling', async (t) => {
  if (await skipWhenLoopbackUnavailable(t, 'upload capacity')) return;
  const env = { ...process.env };
  delete env.AGENT_DEVICE_HTTP_AUTH_HOOK;
  const server = await createDaemonHttpServer({
    token: 'test-token',
    env,
    cwd: process.cwd(),
    handleRequest: async () => ({ ok: true, data: {} }),
  });
  const finalizedIds: string[] = [];
  const tickets: string[] = [];
  try {
    const port = await listenOnLoopback(server);
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: 'Bearer test-token', 'x-agent-device-tenant': 'tenant-a' };
    const emptyHash = createHash('sha256').update('').digest('hex');
    for (let index = 0; index < 31; index += 1) {
      const preflight = await fetch(`${base}/upload/preflight`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: JSON.stringify({
          sha256: emptyHash,
          uploadAttemptId: randomUUID(),
          fileName: `empty-${index}.apk`,
          sizeBytes: 0,
          artifactType: 'file',
        }),
      });
      assert.equal(preflight.status, 200);
      tickets.push(((await preflight.json()) as { uploadId: string }).uploadId);
    }

    const finalize = await fetch(`${base}/upload/finalize`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ uploadId: tickets.shift() }),
    });
    assert.equal(finalize.status, 200);
    const retainedId = ((await finalize.json()) as { uploadId: string }).uploadId;
    finalizedIds.push(retainedId);

    const uploadLegacy = () =>
      fetch(`${base}/upload`, {
        method: 'POST',
        headers: {
          ...auth,
          'x-artifact-type': 'file',
          'x-artifact-filename': 'new.apk',
          'content-length': String(Buffer.byteLength('new-app')),
        },
        body: 'new-app',
      });
    const admittedWithDeclaredLength = await uploadLegacy();
    assert.equal(admittedWithDeclaredLength.status, 200);
    finalizedIds.push(
      ((await admittedWithDeclaredLength.json()) as { uploadId: string }).uploadId,
    );

    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const request = http.request(
        `${base}/upload`,
        {
          method: 'POST',
          headers: {
            ...auth,
            'x-artifact-type': 'file',
            'x-artifact-filename': 'chunked.apk',
            'transfer-encoding': 'chunked',
          },
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.on('error', reject);
      request.end('new-app');
    });
    assert.equal(chunkedStatus, 503);

    cleanupUploadedArtifact(retainedId);
    finalizedIds.pop();
    const admitted = await uploadLegacy();
    assert.equal(admitted.status, 200);
    finalizedIds.push(((await admitted.json()) as { uploadId: string }).uploadId);
  } finally {
    for (const id of tickets) {
      try {
        const port = (server.address() as { port?: number } | null)?.port;
        if (!port) continue;
        const response = await fetch(`http://127.0.0.1:${port}/upload/finalize`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer test-token',
            'x-agent-device-tenant': 'tenant-a',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ uploadId: id }),
        });
        if (response.ok)
          finalizedIds.push(((await response.json()) as { uploadId: string }).uploadId);
      } catch {
        /* Cleanup continues for the remaining tickets. */
      }
    }
    for (const id of finalizedIds) cleanupUploadedArtifact(id);
    await closeLoopbackServer(server);
  }
});
