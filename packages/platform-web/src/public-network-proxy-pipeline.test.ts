import assert from 'node:assert/strict';
import * as net from 'node:net';
import { test, vi } from 'vitest';

const resolver = vi.hoisted(() => ({
  calls: 0,
  forceDeadline: false,
  finish: undefined as undefined | ((answers: { address: string; family: number }[]) => void),
}));

vi.mock('@agent-device/host-kit/settle-within', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/settle-within')>();
  return {
    settleWithin: (work: () => Promise<unknown>, timeoutMs: number) => {
      if (!resolver.forceDeadline) return actual.settleWithin(work, timeoutMs);
      void work().catch(() => {});
      return Promise.resolve({ kind: 'deadline' as const });
    },
  };
});

vi.mock('node:dns/promises', () => ({
  lookup: () => {
    resolver.calls += 1;
    return new Promise<{ address: string; family: number }[]>((resolve) => {
      resolver.finish = resolve;
    });
  },
}));

import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('one socket cannot pipeline admissions while its first DNS lookup stalls', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const socket = net.connect(Number(url.port), url.hostname);
  socket.on('error', () => {});
  socket.setTimeout(2_000, () => socket.destroy(new Error('Pipelined socket was not retired.')));
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  try {
    await new Promise<void>((resolve) => socket.once('connect', resolve));
    const request = 'GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n';
    socket.write(request + request);
    await closed;
    assert.equal(resolver.calls, 1);
  } finally {
    resolver.finish?.([{ address: '8.8.8.8', family: 4 }]);
    socket.destroy();
    await proxy.close();
  }
});

test('a timed-out lookup releases its admission slot even when DNS never settles', async () => {
  resolver.calls = 0;
  resolver.forceDeadline = true;
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    for (let index = 0; index < 65; index += 1) {
      const answer = await rawRequest(proxy.url);
      assert.match(answer, /x-agent-device-refusal: upstream_unavailable/iu);
    }
    assert.equal(resolver.calls, 65);
  } finally {
    resolver.forceDeadline = false;
    await proxy.close();
  }
});

async function rawRequest(proxyUrl: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy response timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () =>
      socket.write('GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n'),
    );
  });
}
