import assert from 'node:assert/strict';
import * as net from 'node:net';
import { test, vi } from 'vitest';

const resolver = vi.hoisted(() => ({
  calls: 0,
  finish: undefined as undefined | ((answers: { address: string; family: number }[]) => void),
}));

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
