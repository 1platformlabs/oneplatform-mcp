/**
 * oneplatform-mcp#27: ordering a studio piece. Photos travel as base64, are
 * checked by their bytes and bounded; the server never downloads anything.
 */
import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {connect as tcp, type AddressInfo} from 'node:net';
import {afterEach, describe, expect, it, vi} from 'vitest';

// @ts-expect-error plain ESM script without types
import {buildTools, MAX_UPLOAD_BYTES} from '../scripts/build-tools.mjs';
import {API_TOOLS} from '../src/generated/tools.js';
import {Docs} from '../src/tools/docs.js';
import {createHttpHandler, MAX_BODY_BYTES} from '../src/transports/http.js';
import {connect, DOCS, fakeApi, KEYS, type Call} from './helpers.js';

const png = (size = 16) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size)]).toString('base64');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64');
const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ').toString('base64');

const order = (photos: unknown) => ({template_id: 't1', prompt: 'on a table', expected_amount: '7.05', request_id: 'piece-0001', photos});

/** The fake API plus the multipart body and headers of the order it received. */
function studioApi(status = 201) {
  const sent: Array<{form: FormData; headers: Headers}> = [];
  // The token exchanges go through the same responder: only the order gets `status`.
  const api = fakeApi((c) => (c.url.endsWith('/studio/orders') ? {status, body: {success: status < 400, data: {}, msg: 'studio_payer_debt'}} : {status: 200, body: {}}));
  const spy = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('/studio/orders')) sent.push({form: init!.body as FormData, headers: new Headers(init!.headers)});
    return api.fetch(input, init);
  }) as typeof fetch;
  return {api, fetch: spy, sent};
}

async function call(args: Record<string, unknown>, status?: number) {
  const studio = studioApi(status);
  const {client} = await connect({credentials: KEYS, fetch: studio.fetch});
  const result = await client.callTool({name: 'createStudioOrder', arguments: args});
  return {...studio, result, text: (result.content as Array<{text: string}>)[0]!.text};
}

describe('createStudioOrder', () => {
  const tool = API_TOOLS.find((t) => t.name === 'createStudioOrder')!;

  it('is a write of the studio toolset that demands the confirmed price and says when it charges', () => {
    expect(tool).toMatchObject({toolset: 'studio', readOnly: false, idempotencyKey: true});
    expect(tool.inputSchema.required).toEqual(expect.arrayContaining(['template_id', 'expected_amount']));
    expect(tool.inputSchema.properties.photos).toMatchObject({type: 'array', maxItems: 5, items: {type: 'string', contentEncoding: 'base64'}});
    expect(tool.description).toMatch(/Confirm the price with the person first/);
    expect(tool.description).toMatch(/charged from the balance when the piece is delivered/);
    expect(Object.keys(tool.inputSchema.properties).map((n) => n.toLowerCase())).not.toContain('idempotency-key');
  });

  it('sends multipart with the type read from the bytes and a derived Idempotency-Key', async () => {
    const {sent, result} = await call(order([png(), jpeg, webp]));
    expect(result.isError).toBeFalsy();
    const {form, headers} = sent[0]!;
    expect(form.get('expected_amount')).toBe('7.05');
    expect((form.getAll('photos') as File[]).map((f) => [f.name, f.type])).toEqual([
      ['photos-1.png', 'image/png'], ['photos-2.jpg', 'image/jpeg'], ['photos-3.webp', 'image/webp'],
    ]);
    expect(headers.get('idempotency-key')).toBe(createHash('sha256').update('sk-test-user\0piece-0001').digest('hex'));
    expect(headers.get('content-type')).toBeNull();
  });

  it('a retry with the same request_id sends the same key, and a new piece another one', async () => {
    const studio = studioApi();
    const {client} = await connect({credentials: KEYS, fetch: studio.fetch});
    for (const id of ['piece-0001', 'piece-0001', 'piece-0002']) await client.callTool({name: 'createStudioOrder', arguments: {...order([png()]), request_id: id}});
    const keys = studio.sent.map((s) => s.headers.get('idempotency-key'));
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(tool.inputSchema.required).toContain('request_id');
    expect(tool.description).toMatch(/SAME request_id/);
  });

  it.each(['expected_amount', 'request_id'])('refuses a missing, null or empty %s without touching the network', async (field) => {
    for (const value of [undefined, null, '', '   ']) {
      const {api, result, text} = await call({...order([png()]), [field]: value});
      expect(result.isError).toBe(true);
      expect(text).toContain(`"${field}" is required`);
      expect(api.calls).toHaveLength(0);
    }
  });

  it('the schema of the confirmed price does not admit null', () => {
    expect(tool.inputSchema.properties.expected_amount).toMatchObject({type: 'string'});
    expect(JSON.stringify(tool.inputSchema.properties.expected_amount)).not.toContain('null');
  });

  it.each([
    ['a URL', ['https://example.com/a.png'], /not base64 text/],
    ['a path', ['/etc/passwd'], /not base64 text|not a JPEG/],
    ['a data: prefix', [`data:image/png;base64,${png()}`], /not base64 text/],
    ['another type', [Buffer.from('%PDF-1.7 hello').toString('base64')], /not a JPEG, PNG or WebP/],
    ['six files', Array.from({length: 6}, () => png()), /1 to 5 files/],
    ['no files in the list', [], /1 to 5 files/],
    ['over 10 MB in total', [png(6 * 1024 * 1024), png(5 * 1024 * 1024)], /over 10 MB in total/],
  ])('refuses %s without touching the network', async (_label, photos, message) => {
    const {api, result, text} = await call(order(photos));
    expect(result.isError).toBe(true);
    expect(text).toMatch(message);
    expect(api.calls).toHaveLength(0);
  });

  it.each([402, 409])('an API %s reaches the client as it came', async (status) => {
    const {text, result} = await call(order([png()]), status);
    expect(result.isError).toBe(true);
    expect(text).toContain(`HTTP ${status}`);
    expect(text).toContain('studio_payer_debt');
  });

  it('a multipart operation the manifest does not describe fails the build (control)', () => {
    const spec = {paths: {'/api/v1/x': {post: {operationId: 'sendX', requestBody: {content: {'multipart/form-data': {schema: {
      type: 'object', properties: {file: {type: 'string', contentMediaType: 'application/octet-stream'}},
    }}}}}}}};
    const none = {operationIds: [], pathPrefixes: [], writePathPrefixes: [], reviewedResponseKeys: []};
    const build = (extra: object) => buildTools(spec, {tools: [{operationId: 'sendX', toolset: 'studio', ...extra}]}, none).errors;
    expect(build({})).toContainEqual(expect.stringContaining('without files in the manifest'));
    expect(build({files: {}})).toContainEqual(expect.stringContaining('file field "file" is not declared'));
    expect(build({files: {file: {maxItems: 1, maxTotalBytes: MAX_UPLOAD_BYTES + 1}}})).toContainEqual(expect.stringContaining('must be bounded'));
  });
});

const open: Array<() => Promise<void>> = [];
afterEach(async () => { while (open.length) await open.pop()!(); });

describe('hosted transport and large bodies', () => {
  async function start(exchange?: (call: Call) => {status: number; body: unknown}) {
    const api = fakeApi(exchange);
    const handler = createHttpHandler({env: 'qa', fetch: api.fetch, docs: new Docs({docsBase: DOCS, fetch: api.fetch})});
    const server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    open.push(() => new Promise((r) => server.close(() => r())));
    const rpc = (name: string, args: unknown, keys = true) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, {
      method: 'POST',
      headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(keys ? {'x-oneplatform-app-key': 'ak-a', 'x-oneplatform-user-key': 'sk-a'} : {})},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}}),
    });
    return {api, rpc};
  }
  const big = order([png(MAX_BODY_BYTES)]);

  it('takes a large order with valid keys, one after another', async () => {
    const {rpc, api} = await start();
    for (let i = 0; i < 3; i += 1) expect((await rpc('createStudioOrder', big)).status).toBe(200);
    expect(api.count('/studio/orders')).toBe(3);
  });

  it('is 413 without keys or for another tool, and the real 401 for keys the API refuses', async () => {
    expect((await (await start()).rpc('createStudioOrder', big, false)).status).toBe(413);
    const refused = await start(() => ({status: 401, body: {detail: 'no'}}));
    expect((await refused.rpc('createStudioOrder', big)).status).toBe(401);
    const other = await start();
    expect((await other.rpc('createTask', {title: 'x'.repeat(MAX_BODY_BYTES)})).status).toBe(413);
    expect(other.api.count('/tasks')).toBe(0);
  });

  /** A fake API whose user token exchange and order can be held open. */
  async function gated(uploadDeadlineMs?: number) {
    const gate = {exchange: Promise.resolve(), order: Promise.resolve()};
    const api = fakeApi(async (c) => {
      if (c.url.endsWith('/users/token')) await gate.exchange;
      if (c.url.endsWith('/studio/orders')) await gate.order;
      return {status: 200, body: {success: true}};
    });
    const handler = createHttpHandler({env: 'qa', fetch: api.fetch, docs: new Docs({docsBase: DOCS, fetch: api.fetch}), uploadDeadlineMs});
    const server = createServer((req, res) => void handler(req, res).catch(() => res.destroy()));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    open.push(() => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))));
    const {port} = server.address() as AddressInfo;
    const headers = (user: string) => ({'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-oneplatform-app-key': 'ak-a', 'x-oneplatform-user-key': user});
    const body = JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'createStudioOrder', arguments: big}});
    const rpc = (user: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${port}/mcp`, {method: 'POST', headers: headers(user), body, signal});
    /** Declares a large body and hangs up while its keys are being exchanged. */
    const abandon = async (user: string) => {
      const socket = tcp(port, '127.0.0.1');
      await new Promise((r) => socket.once('connect', r));
      socket.write(`POST /mcp HTTP/1.1\r\nHost: x\r\n${Object.entries(headers(user)).map(([k, v]) => `${k}: ${v}\r\n`).join('')}content-length: 400000\r\n\r\n{`);
      await sleep(50);
      socket.destroy();
    };
    /** Declares a large body and keeps sending it a byte at a time, until the server closes. */
    const trickle = (user: string) => {
      const socket = tcp(port, '127.0.0.1');
      let answer = '';
      let drip: NodeJS.Timeout | undefined;
      socket.on('data', (d) => (answer += d));
      socket.on('error', () => undefined);
      const closed = new Promise<string>((r) => socket.once('close', () => (clearInterval(drip), r(answer))));
      socket.once('connect', () => {
        socket.write(`POST /mcp HTTP/1.1\r\nHost: x\r\n${Object.entries(headers(user)).map(([k, v]) => `${k}: ${v}\r\n`).join('')}content-length: 400000\r\n\r\n{`);
        drip = setInterval(() => socket.write(' '), 20);
      });
      open.push(async () => (clearInterval(drip), void socket.destroy()));
      return {closed};
    };
    return {api, gate, rpc, abandon, trickle};
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const hold = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => (release = r));
    return {promise, release};
  };

  it('frees the slot of a client that hangs up while its keys are exchanged', async () => {
    const {gate, rpc, abandon} = await gated();
    const exchange = hold();
    gate.exchange = exchange.promise;
    await abandon('sk-1');
    await abandon('sk-2');
    exchange.release();
    await sleep(100);
    expect((await rpc('sk-3')).status).toBe(200);
    expect((await rpc('sk-4')).status).toBe(200);
  });

  it('gives a slow large body a total deadline: 408, connection closed, slot free', async () => {
    const {rpc, trickle} = await gated(300);
    const slow = trickle('sk-slow');
    await sleep(100);
    expect((await rpc('sk-2')).status).toBe(503);
    const answer = await Promise.race([slow.closed, sleep(2000).then(() => 'still open')]);
    expect(answer).toMatch(/^HTTP\/1\.1 408 [\s\S]*connection: close[\s\S]*not received in time/i);
    expect((await rpc('sk-2')).status).toBe(200);
  });

  it('answers busy with Retry-After (429 same keys, 503 others) and holds the slot until the call ends', async () => {
    const {gate, rpc, api} = await gated();
    const order = hold();
    gate.order = order.promise;
    const leaving = new AbortController();
    const first = rpc('sk-1', leaving.signal).catch(() => undefined);
    await vi.waitFor(() => expect(api.count('/studio/orders')).toBe(1));
    const same = await rpc('sk-1');
    expect([same.status, same.headers.get('retry-after')]).toEqual([429, '15']);
    const other = await rpc('sk-2');
    expect([other.status, other.headers.get('retry-after')]).toEqual([503, '15']);
    // The client leaves, but the call to the API (and its memory) goes on: still busy.
    leaving.abort();
    await first;
    await sleep(100);
    expect((await rpc('sk-1')).status).toBe(429);
    order.release();
    await sleep(100);
    expect((await rpc('sk-2')).status).toBe(200);
  });
});
