import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as net from 'node:net';
import { test } from 'vitest';
import { startPublicNetworkProxy } from './public-network-proxy.ts';

test('refuses private CONNECT and absolute HTTP before reaching the service', async () => {
  let arrivals = 0;
  const target = http.createServer((_request, response) => {
    arrivals += 1;
    response.end('private');
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const address = target.address();
  assert.ok(address && typeof address !== 'string');
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    const authority = '127.0.0.1:' + address.port;
    const tunnel = await rawRequest(
      proxy.url,
      'CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n',
    );
    assert.match(tunnel, /^HTTP\/1\.1 403 /u);
    assert.match(tunnel, /x-agent-device-refusal: non_public_address/iu);

    const ordinary = await rawRequest(
      proxy.url,
      'GET http://' +
        authority +
        '/private HTTP/1.1\r\nHost: ' +
        authority +
        '\r\nConnection: keep-alive, close\r\n\r\n',
    );
    assert.match(ordinary, /^HTTP\/1\.1 403 /u);
    assert.equal(arrivals, 0);
  } finally {
    await proxy.close();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('rejects ambiguous authorities and body framing before a socket is opened', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  try {
    for (const request of [
      'CONNECT 127.0.0.1:00080 HTTP/1.1\r\nHost: 127.0.0.1:80\r\n\r\n',
      'CONNECT user@127.0.0.1:80 HTTP/1.1\r\nHost: user@127.0.0.1:80\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: other.test\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n',
      'GET http://127.0.0.1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive, upgrade\r\n\r\n',
    ]) {
      const answer = await rawRequest(proxy.url, request);
      assert.match(answer, /^HTTP\/1\.1 400 /u, request);
    }
  } finally {
    await proxy.close();
  }
});

test('closing the proxy retires an open client connection', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const socket = net.connect(Number(url.port), url.hostname);
  socket.on('error', () => {});
  await new Promise<void>((resolve) => socket.once('connect', resolve));
  const closed = new Promise<void>((resolve) => socket.once('close', resolve));
  await proxy.close();
  await closed;
  assert.equal(socket.destroyed, true);
});

test('limits idle client sockets before parsing another request', async () => {
  const proxy = await startPublicNetworkProxy({ currentHostInterfaces: () => ({}) });
  const url = new URL(proxy.url);
  const clients: net.Socket[] = [];
  try {
    for (let index = 0; index < 8; index += 1) {
      const socket = net.connect(Number(url.port), url.hostname);
      socket.on('error', () => {});
      await new Promise<void>((resolve) => socket.once('connect', resolve));
      clients.push(socket);
    }
    const excess = net.connect(Number(url.port), url.hostname);
    excess.on('error', () => {});
    const closed = new Promise<void>((resolve) => excess.once('close', resolve));
    await closed;
    assert.equal(excess.destroyed, true);
  } finally {
    await proxy.close();
    for (const client of clients) client.destroy();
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
