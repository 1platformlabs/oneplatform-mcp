import {AsyncLocalStorage} from 'node:async_hooks';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import {digest} from '../auth/hash.js';
import {TokenBroker} from '../auth/token-cache.js';
import {API_TOOLS} from '../generated/tools.js';
import {credentialsFrom, type Credentials, type Env, API_BASES} from '../config.js';
import {bucketKey, buildHops, formatIp, parseIp, resolveClientIp, type Hops} from '../http/client-address.js';
import {WindowLimiter} from '../http/limits.js';
import {createServer} from '../server.js';
import type {Docs} from '../tools/docs.js';
import {parseToolsets, UnknownToolset} from '../toolsets.js';

/**
 * Hosted transport: stateless Streamable HTTP on POST /mcp, GET /healthz.
 *
 * - The environment is fixed when the process starts (one deployment per
 *   host, D-14); nothing in a request can change it.
 * - X-OnePlatform-Toolsets (optional) narrows the listed tools (toolsets.ts).
 * - Keys arrive in X-OnePlatform-App-Key / X-OnePlatform-User-Key on every request,
 *   live only in memory for that request and in the digest-keyed caches; they
 *   are never logged.
 * - Limits run before anything is exchanged: 30/min per client IP, 120/min per
 *   key pair, a 256 KiB body. Over the limit answers 429 with a JSON-RPC error.
 * - A body over 256 KiB is read only for a tool that takes files (base64),
 *   when it declares its length and its keys exchange for a user token (nobody
 *   anonymous makes the server buffer megabytes). One in flight per key pair
 *   (429) and MAX_CONCURRENT_UPLOADS in all (503), both with Retry-After; keys
 *   the API refuses get that answer. The slot is held until the tool call ends.
 * - A large body has UPLOAD_DEADLINE_MS to arrive, in total; past it: 408, the
 *   connection is closed and the slot is free again.
 * - The client IP is resolved behind Cloudflare and the front door with the
 *   port of the Core's resolver (`client-address.ts`, D-12): our hops are the
 *   private ranges plus MCP_TRUSTED_PROXY_CIDRS, and exactly one Cloudflare
 *   edge is skipped. It keys the per-IP limit (IPv6 by /64).
 * - Every call to the API carries `X-Forwarded-For: <that client>` written
 *   FRESH, one entry, never the header the client sent. The API trusts this
 *   container as a private hop, so its own per-IP limits (the 10/min token
 *   exchange) count one bucket per client — measured on the host 2026-10-31.
 * - `apiBase` overrides the public API URL with the internal one of the
 *   deployment (same host, Docker network); it comes from the process
 *   environment, never from a request.
 */
export const MAX_BODY_BYTES = 256 * 1024;
/** Base64 of the largest upload a tool accepts (10 MB, oneplatform-mcp#27) plus the usual room. */
export const MAX_UPLOAD_BODY_BYTES = Math.ceil((10 * 1024 * 1024 * 4) / 3) + MAX_BODY_BYTES;
/**
 * Large bodies read at once. One: the container has 256 MB and, measured in the
 * image (#27), two 10 MB uploads at a time end killed for memory under load.
 */
export const MAX_CONCURRENT_UPLOADS = 1;
export const RETRY_AFTER_SECONDS = 15;
/**
 * Total time to receive a large body. MAX_UPLOAD_BODY_BYTES (about 13.6 MiB) in
 * 60 s is about 1.9 Mbit/s of upload; without it one slow sender keeps the only
 * slot for Node's 300 s request timeout. That timeout stays as it is.
 */
export const UPLOAD_DEADLINE_MS = 60_000;

type Slot = {release: () => void};
type Refusal = {status: number; message: string};
type CallContext = {credentials: Credentials | undefined; toolsets: ReadonlySet<string> | undefined; client: string};

export interface HttpOptions {
  env: Env;
  fetch: typeof fetch;
  docs: Docs;
  broker?: TokenBroker;
  /** Overrides the public API URL for `env` (hosted: the internal address). */
  apiBase?: string;
  /** Our hops for the client-IP walk; defaults to the private ranges only. */
  hops?: Hops;
  /** Test seam: the client's address as text. Defaults to the D-12 walk. */
  clientIp?: (req: IncomingMessage) => string;
  perIp?: WindowLimiter;
  perKeys?: WindowLimiter;
  /** Test seam: defaults to UPLOAD_DEADLINE_MS. */
  uploadDeadlineMs?: number;
  log?: (line: Record<string, unknown>) => void;
}

function rpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, {'content-type': 'application/json'});
  res.end(JSON.stringify({jsonrpc: '2.0', error: {code, message}, id: null}));
}

const UPLOAD_TOOLS = new Set(API_TOOLS.filter((tool) => tool.files).map((tool) => tool.name));

/** Only one tool call of a tool that takes files may be larger than the usual limit. */
function isUploadCall(body: unknown): boolean {
  const message = body as {method?: unknown; params?: {name?: unknown}} | null;
  return message?.method === 'tools/call' && UPLOAD_TOOLS.has(String(message.params?.name));
}

async function readBody(req: IncomingMessage, limit: number): Promise<string | undefined> {
  const declared = Number(header(req, 'content-length'));
  // With a declared length, one buffer: a large body is not held twice (chunks and their concat).
  const whole = declared > 0 && declared <= limit ? Buffer.allocUnsafe(declared) : undefined;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const part = chunk as Buffer;
    if (size + part.length > (whole?.length ?? limit)) return undefined;
    if (whole) part.copy(whole, size);
    else chunks.push(part);
    size += part.length;
  }
  return (whole ? whole.subarray(0, size) : Buffer.concat(chunks)).toString('utf8');
}

/** `readBody`, or `null` when the body did not all arrive within `ms`. */
async function readBodyWithin(req: IncomingMessage, limit: number, ms: number): Promise<string | undefined | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    // The race also handles the later rejection of a read that lost it.
    return await Promise.race([readBody(req, limit), late]);
  } finally {
    clearTimeout(timer);
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Adds the request's client as the ONLY X-Forwarded-For entry on calls to `apiBase`. */
export function forwardingFetch(base: typeof fetch, apiBase: string, current: () => string | undefined): typeof fetch {
  const origin = new URL(apiBase).origin;
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const client = current();
    if (!client || new URL(url).origin !== origin) return base(input, init);
    const headers = new Headers(init?.headers);
    headers.set('x-forwarded-for', client);
    return base(input, {...init, headers});
  }) as typeof fetch;
}

export function createHttpHandler(options: HttpOptions) {
  const apiBase = options.apiBase ?? API_BASES[options.env];
  const store = new AsyncLocalStorage<string>();
  const upstream = forwardingFetch(options.fetch, apiBase, () => store.getStore());
  const broker = options.broker ?? new TokenBroker({apiBase, fetch: upstream});
  const perIp = options.perIp ?? new WindowLimiter(30);
  const perKeys = options.perKeys ?? new WindowLimiter(120);
  const hops = options.hops ?? buildHops([]);
  const uploadDeadlineMs = options.uploadDeadlineMs ?? UPLOAD_DEADLINE_MS;
  const clientIp = options.clientIp ?? ((req: IncomingMessage) => {
    const ip = resolveClientIp(req.socket.remoteAddress, header(req, 'x-forwarded-for'), hops);
    return ip ? formatIp(ip) : 'unknown';
  });
  const limitKey = (ip: string) => {
    const parsed = parseIp(ip);
    return parsed ? bucketKey(parsed) : ip;
  };

  /** Key pairs (digests) with a large body in flight. */
  const uploading = new Set<string>();

  /**
   * Room to read a large body, or why not. `undefined`: the client left while its
   * keys were being exchanged, so no slot is taken and there is nobody to answer.
   */
  async function uploadSlot(res: ServerResponse, credentials: Credentials, client: string): Promise<Slot | Refusal | undefined> {
    const user = await store.run(client, () => broker.userToken(credentials.appKey, credentials.userKey));
    if (res.destroyed) return undefined;
    if (!user.ok) return {status: user.status, message: 'The API did not accept these keys'};
    const pair = digest(credentials.appKey, credentials.userKey);
    if (uploading.has(pair)) return {status: 429, message: 'Another upload with these keys is in progress: retry when it ends'};
    if (uploading.size >= MAX_CONCURRENT_UPLOADS) return {status: 503, message: 'Too many uploads in progress: retry shortly'};
    uploading.add(pair);
    return {release: () => void uploading.delete(pair)};
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mcp.local');
    if (url.pathname === '/healthz' && req.method === 'GET') {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({status: 'ok', env: options.env}));
      return;
    }
    if (url.pathname !== '/mcp') return rpcError(res, 404, -32601, 'Not found');
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      return rpcError(res, 405, -32000, 'Method not allowed');
    }
    const client = clientIp(req);
    if (!perIp.allow(limitKey(client))) return rpcError(res, 429, -32029, 'Too many requests');
    const credentials = credentialsFrom(header(req, 'x-oneplatform-app-key'), header(req, 'x-oneplatform-user-key'));
    if (credentials && !perKeys.allow(digest(credentials.appKey, credentials.userKey))) return rpcError(res, 429, -32029, 'Too many requests');
    let toolsets: ReadonlySet<string> | undefined;
    try {
      toolsets = parseToolsets(header(req, 'x-oneplatform-toolsets'));
    } catch (error) {
      if (error instanceof UnknownToolset) return rpcError(res, 400, -32602, error.message);
      throw error;
    }
    const forwarded = client === 'unknown' ? '' : client;
    const context = {credentials, toolsets, client: forwarded};
    if (!credentials || !(Number(header(req, 'content-length')) > MAX_BODY_BYTES)) return serve(req, res, context, MAX_BODY_BYTES);
    const slot = await uploadSlot(res, credentials, forwarded);
    if (!slot) return;
    if ('status' in slot) {
      if (slot.status === 429 || slot.status === 503) res.setHeader('retry-after', String(RETRY_AFTER_SECONDS));
      return rpcError(res, slot.status, -32029, slot.message);
    }
    try {
      await serve(req, res, context, MAX_UPLOAD_BODY_BYTES);
    } finally {
      slot.release();
    }
  };

  /** Reads and answers one call; returns only when its tool calls have ended. */
  async function serve(req: IncomingMessage, res: ServerResponse, context: CallContext, limit: number): Promise<void> {
    let body: unknown;
    {
      // Its own scope: the text of a large body is not kept while the call runs.
      const raw = limit > MAX_BODY_BYTES ? await readBodyWithin(req, limit, uploadDeadlineMs) : await readBody(req, limit);
      if (raw === null) {
        // Destroying the request stops the read and lets its buffer go.
        res.setHeader('connection', 'close');
        res.once('finish', () => req.destroy());
        return rpcError(res, 408, -32000, 'Request body not received in time');
      }
      if (raw === undefined) return rpcError(res, 413, -32600, 'Request body too large');
      try {
        body = JSON.parse(raw);
      } catch {
        return rpcError(res, 400, -32700, 'Parse error');
      }
      if (Buffer.byteLength(raw) > MAX_BODY_BYTES && !isUploadCall(body)) return rpcError(res, 413, -32600, 'Request body too large');
    }
    if (res.destroyed) return;
    const {credentials, toolsets} = context;
    const calls: Array<Promise<unknown>> = [];
    const onCall = (call: Promise<unknown>) => void calls.push(call);
    const server = createServer({credentials, apiBase, fetch: upstream, broker, docs: options.docs, log: options.log, toolsets, onCall});
    const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    const closed = new Promise<void>((resolve) => void res.once('close', () => resolve()));
    // A client that leaves can leave handleRequest unsettled; the upstream call still runs.
    await Promise.race([store.run(context.client, () => transport.handleRequest(req, res, body)), closed]);
    await Promise.allSettled(calls);
  }
}
