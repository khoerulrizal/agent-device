import * as dns from 'node:dns/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { ResolvedAddress } from './public-network-addresses.ts';

const MAX_HEADERS_BYTES = 16 * 1024;
const MAX_CONNECTIONS_PER_PROXY = 8;
const MAX_CONNECTIONS_TOTAL = 64;
const MAX_PENDING_RESOLUTIONS_PER_PROXY = 8;
const MAX_TUNNEL_BYTES_EACH_WAY = 64 * 1024 * 1024;
const ADMISSION_TIMEOUT_MS = 5_000;
const IDLE_TIMEOUT_MS = 30_000;
let activeConnections = 0;

export type PublicNetworkProxy = Readonly<{
  url: string;
  close(): Promise<void>;
}>;
export type PublicNetworkProxyOptions = Readonly<{
  currentHostInterfaces: () => Parameters<
    typeof import('./public-network-addresses.ts').admitPublicDestinationAddress
  >[2];
}>;
type Admission = {
  currentHostInterfaces: PublicNetworkProxyOptions['currentHostInterfaces'];
  admitPublicDestinationAddress: typeof import('./public-network-addresses.ts').admitPublicDestinationAddress;
  pendingResolutions: number;
};

type Refusal =
  | 'invalid_destination'
  | 'non_public_address'
  | 'local_interface_address'
  | 'capacity_exceeded'
  | 'upstream_unavailable';
type Destination = Readonly<{ hostname: string; port: number; host: string; path?: string }>;

/**
 * A private proxy primitive. Remote browser admission stays closed until its launch and lifecycle
 * own this listener and host-boundary tests prove that Chromium cannot bypass it.
 */
export async function startPublicNetworkProxy(
  options: PublicNetworkProxyOptions,
): Promise<PublicNetworkProxy> {
  const { admitPublicDestinationAddress } = await import('./public-network-addresses.ts');
  const sockets = new Set<net.Socket>();
  const usedHttpSockets = new WeakSet<net.Socket>();
  const admission: Admission = {
    currentHostInterfaces: options.currentHostInterfaces,
    admitPublicDestinationAddress,
    pendingResolutions: 0,
  };
  const server = http.createServer({ maxHeaderSize: MAX_HEADERS_BYTES }, (request, response) => {
    if (usedHttpSockets.has(request.socket)) {
      request.socket.destroy();
      return;
    }
    usedHttpSockets.add(request.socket);
    void forwardHttp(request, response, admission).catch(() => {
      if (!response.headersSent) refuseResponse(response, 502, 'upstream_unavailable');
      else response.destroy();
    });
  });
  server.maxHeadersCount = 64;
  server.headersTimeout = ADMISSION_TIMEOUT_MS;
  server.requestTimeout = ADMISSION_TIMEOUT_MS;
  server.keepAliveTimeout = 1_000;
  server.setTimeout(IDLE_TIMEOUT_MS, (socket) => socket.destroy());
  server.on('connection', (socket) => {
    if (sockets.size >= MAX_CONNECTIONS_PER_PROXY || activeConnections >= MAX_CONNECTIONS_TOTAL) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    activeConnections += 1;
    socket.once('close', () => {
      sockets.delete(socket);
      activeConnections -= 1;
    });
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (_request, socket) =>
    refuseSocket(socket as net.Socket, 400, 'invalid_destination'),
  );
  server.on('connect', (request, client, head) => {
    client.pause();
    void forwardConnect(request, client as net.Socket, head, admission).catch(() => {
      refuseSocket(client as net.Socket, 502, 'upstream_unavailable');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('Public network proxy has no TCP listener.');
  }
  let closing: Promise<void> | undefined;
  return {
    url: 'http://127.0.0.1:' + address.port,
    close() {
      closing ??= new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      });
      return closing;
    },
  };
}

async function forwardConnect(
  request: http.IncomingMessage,
  client: net.Socket,
  head: Buffer,
  admission: Admission,
): Promise<void> {
  const target = connectDestination(request);
  if (target === undefined || head.length !== 0) {
    refuseSocket(client, 400, 'invalid_destination');
    return;
  }
  const admitted = await admit(target.hostname, admission);
  if (!admitted.ok) {
    refuseSocket(client, 403, admitted.reason);
    return;
  }
  if (client.destroyed) return;
  let upstream: net.Socket;
  try {
    upstream = await dial(admitted.address, admitted.family, target.port);
  } catch {
    refuseSocket(client, 502, 'upstream_unavailable');
    return;
  }
  if (client.destroyed) {
    upstream.destroy();
    return;
  }
  const closeBoth = () => {
    client.destroy();
    upstream.destroy();
  };
  client.once('error', closeBoth);
  upstream.once('error', closeBoth);
  client.once('close', () => upstream.destroy());
  upstream.once('close', () => client.destroy());
  client.setTimeout(IDLE_TIMEOUT_MS, closeBoth);
  upstream.setTimeout(IDLE_TIMEOUT_MS, closeBoth);
  let toUpstream = 0;
  let toClient = 0;
  client.on('data', (chunk: Buffer) => {
    toUpstream += chunk.length;
    if (toUpstream > MAX_TUNNEL_BYTES_EACH_WAY) closeBoth();
  });
  upstream.on('data', (chunk: Buffer) => {
    toClient += chunk.length;
    if (toClient > MAX_TUNNEL_BYTES_EACH_WAY) closeBoth();
  });
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  client.pipe(upstream);
  upstream.pipe(client);
  client.resume();
}

async function forwardHttp(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  admission: Admission,
): Promise<void> {
  const target = httpDestination(request);
  if (target === undefined) {
    refuseResponse(response, 400, 'invalid_destination');
    return;
  }
  const admitted = await admit(target.hostname, admission);
  if (!admitted.ok) {
    refuseResponse(response, 403, admitted.reason);
    return;
  }
  if (response.destroyed) return;
  const headers: http.OutgoingHttpHeaders = {
    ...request.headers,
    host: target.host,
    connection: 'close',
  };
  for (const name of [
    'proxy-authorization',
    'proxy-connection',
    'proxy-authenticate',
    'te',
    'trailer',
    'keep-alive',
  ]) {
    delete headers[name];
  }
  const upstream = http.request({
    host: admitted.address,
    family: admitted.family,
    port: target.port,
    method: request.method,
    path: target.path,
    headers,
    agent: false,
    maxHeaderSize: MAX_HEADERS_BYTES,
    timeout: IDLE_TIMEOUT_MS,
  });
  const closeUpstream = () => upstream.destroy();
  const connectTimer = setTimeout(closeUpstream, ADMISSION_TIMEOUT_MS);
  upstream.once('error', () => clearTimeout(connectTimer));
  upstream.once('socket', (socket) => {
    socket.once('connect', () => clearTimeout(connectTimer));
    socket.once('error', () => clearTimeout(connectTimer));
  });
  upstream.once('response', () => clearTimeout(connectTimer));
  request.once('aborted', closeUpstream);
  response.once('close', closeUpstream);
  upstream.once('error', () => {
    if (!response.headersSent) refuseResponse(response, 502, 'upstream_unavailable');
    else response.destroy();
  });
  upstream.once('timeout', closeUpstream);
  upstream.once('response', (answer) => {
    const answerHeaders = { ...answer.headers };
    for (const name of [
      'connection',
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'transfer-encoding',
      'content-length',
      'upgrade',
    ]) {
      delete answerHeaders[name];
    }
    answerHeaders.connection = 'close';
    response.writeHead(answer.statusCode ?? 502, answerHeaders);
    answer.pipe(response);
  });
  upstream.end();
}

function connectDestination(request: http.IncomingMessage): Destination | undefined {
  if (request.method !== 'CONNECT' || ambiguousHeaders(request)) return undefined;
  const authority = request.url;
  if (!authority || /[@/?#%\\\s]/u.test(authority)) return undefined;
  const match = /^(\[[^\]]+\]|[^:]+):([1-9][0-9]{0,4})$/u.exec(authority);
  if (!match) return undefined;
  const port = Number(match[2]);
  if (port > 65_535) return undefined;
  const host = match[1];
  if (!host) return undefined;
  const parsed = parseAuthority(host);
  if (!parsed || distinctHeaderCount(request, 'host') !== 1) return undefined;
  const declared = parseAuthority(request.headers.host ?? '');
  if (!declared || declared.hostname !== parsed.hostname || declared.port !== port)
    return undefined;
  return { hostname: parsed.hostname, port, host: parsed.host };
}

function httpDestination(request: http.IncomingMessage): Destination | undefined {
  if (!['GET', 'HEAD'].includes(request.method ?? '') || ambiguousHeaders(request))
    return undefined;
  const raw = request.url;
  if (!raw || !/^http:\/\//iu.test(raw)) return undefined;
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return undefined;
  }
  if (target.protocol !== 'http:' || target.username || target.password || target.hash) {
    return undefined;
  }
  if (distinctHeaderCount(request, 'host') !== 1) return undefined;
  const declared = parseAuthority(request.headers.host ?? '');
  const targetHostname = target.hostname.startsWith('[')
    ? target.hostname.slice(1, -1)
    : target.hostname;
  if (
    !declared ||
    declared.hostname !== targetHostname ||
    declared.port !== Number(target.port || 80)
  ) {
    return undefined;
  }
  return {
    hostname: targetHostname,
    port: Number(target.port || 80),
    host: target.host,
    path: target.pathname + target.search,
  };
}

function parseAuthority(raw: string): Destination | undefined {
  if (!raw || /[@/?#%\\\s]/u.test(raw)) return undefined;
  const match = /^(\[[^\]]+\]|[^:]+)(?::([1-9][0-9]{0,4}))?$/u.exec(raw);
  if (!match) return undefined;
  const explicitPort = match[2] === undefined ? undefined : Number(match[2]);
  if (explicitPort !== undefined && explicitPort > 65_535) return undefined;
  try {
    const url = new URL('http://' + raw + '/');
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash)
      return undefined;
    return {
      hostname: url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname,
      port: explicitPort ?? 80,
      host: url.host,
    };
  } catch {
    return undefined;
  }
}

function ambiguousHeaders(request: http.IncomingMessage): boolean {
  if (
    distinctHeaderCount(request, 'content-length') ||
    distinctHeaderCount(request, 'transfer-encoding')
  )
    return true;
  if (distinctHeaderCount(request, 'upgrade') || distinctHeaderCount(request, 'expect'))
    return true;
  const connection = request.headers.connection;
  if (connection === undefined) return false;
  if (distinctHeaderCount(request, 'connection') !== 1) return true;
  return connection
    .split(',')
    .some((token) => !['close', 'keep-alive'].includes(token.trim().toLowerCase()));
}

function distinctHeaderCount(request: http.IncomingMessage, name: string): number {
  let count = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === name) count += 1;
  }
  return count;
}

async function admit(hostname: string, admission: Admission) {
  try {
    let answers: readonly ResolvedAddress[] = [];
    if (!net.isIP(hostname)) {
      if (admission.pendingResolutions >= MAX_PENDING_RESOLUTIONS_PER_PROXY) {
        return { ok: false as const, reason: 'capacity_exceeded' as const };
      }
      admission.pendingResolutions += 1;
      try {
        const outcome = await settleWithin(
          () => dns.lookup(hostname, { all: true, verbatim: true }),
          ADMISSION_TIMEOUT_MS,
        );
        if (outcome.kind === 'deadline') {
          return { ok: false as const, reason: 'upstream_unavailable' as const };
        }
        const records = outcome.value;
        if (records.some((record) => record.family !== 4 && record.family !== 6)) {
          return { ok: false as const, reason: 'invalid_destination' as const };
        }
        answers = records as ResolvedAddress[];
      } finally {
        admission.pendingResolutions -= 1;
      }
    }
    return admission.admitPublicDestinationAddress(
      hostname,
      answers,
      admission.currentHostInterfaces(),
    );
  } catch {
    return { ok: false as const, reason: 'upstream_unavailable' as const };
  }
}

async function dial(address: string, family: 4 | 6, port: number): Promise<net.Socket> {
  return await new Promise<net.Socket>((resolve, reject) => {
    const socket = net.connect({ host: address, family, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Public network connection timed out.'));
    }, ADMISSION_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function refuseResponse(response: http.ServerResponse, status: number, reason: Refusal): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    connection: 'close',
    'content-length': '0',
    'x-agent-device-refusal': reason,
  });
  response.end();
}

function refuseSocket(socket: net.Socket, status: number, reason: Refusal): void {
  if (socket.destroyed) return;
  socket.end(
    'HTTP/1.1 ' +
      status +
      ' Refused\r\nConnection: close\r\nContent-Length: 0\r\nx-agent-device-refusal: ' +
      reason +
      '\r\n\r\n',
  );
}
