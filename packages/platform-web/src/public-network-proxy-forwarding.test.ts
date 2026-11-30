import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { test, vi } from 'vitest';

vi.mock('./public-network-addresses.ts', () => ({
  admitPublicDestinationAddress: (hostname: string) => ({
    ok: true,
    hostname,
    address: '127.0.0.1',
    family: 4,
  }),
}));

import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('absolute HTTP dials the admitted numeric address and strips proxy credentials', async () => {
  const received: { host?: string; authorization?: string; connection?: string; url?: string } = {};
  const target = http.createServer((request, response) => {
    received.host = request.headers.host;
    received.authorization = request.headers['proxy-authorization'];
    received.connection = request.headers.connection;
    received.url = request.url;
    response.end('public response');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '8.8.8.8:' + address.port;
    const answer = await rawRequest(
      proxy.url,
      'GET http://' +
        authority +
        '/path?q=1 HTTP/1.1\r\nHost: ' +
        authority +
        '\r\nProxy-Authorization: Basic secret\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n',
    );
    assert.match(answer, /^HTTP\/1\.1 200 /u);
    assert.match(answer, /public response/u);
    assert.deepEqual(received, {
      host: authority,
      authorization: undefined,
      connection: 'close',
      url: '/path?q=1',
    });
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('CONNECT tunnels only to the admitted numeric address', async () => {
  const target = net.createServer((socket) => {
    socket.once('data', (chunk) => {
      assert.equal(chunk.toString(), 'ping');
      socket.end('pong');
    });
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '8.8.8.8:' + address.port;
    const answer = await rawTunnel(
      proxy.url,
      'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n',
      'ping',
    );
    assert.match(answer, /^HTTP\/1\.1 200 Connection Established/u);
    assert.match(answer, /pong/u);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

async function rawRequest(proxyUrl: string, request: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy response timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () => socket.write(request));
  });
}

async function rawTunnel(proxyUrl: string, request: string, payload: string): Promise<string> {
  const url = new URL(proxyUrl);
  return await new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), url.hostname);
    const chunks: Buffer[] = [];
    socket.setTimeout(2_000, () => socket.destroy(new Error('Proxy tunnel timed out.')));
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (Buffer.concat(chunks).includes(Buffer.from('\r\n\r\n')) && chunks.length === 1) {
        socket.write(payload);
      }
    });
    socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.once('connect', () => socket.write(request));
  });
}
