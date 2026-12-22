/**
 * oneplatform-mcp#27: ordering a studio piece. Photos travel as base64, are
 * checked by their bytes and bounded; the server never downloads anything.
 */
import type {AddressInfo} from 'node:net';
import {createServer} from 'node:http';
import {afterEach, describe, expect, it} from 'vitest';

// @ts-expect-error plain ESM script without types
import {buildTools, MAX_UPLOAD_BYTES} from '../scripts/build-tools.mjs';
import {API_TOOLS} from '../src/generated/tools.js';
import {Docs} from '../src/tools/docs.js';
import {createHttpHandler, MAX_BODY_BYTES} from '../src/transports/http.js';
import {connect, DOCS, fakeApi, KEYS, type Call} from './helpers.js';

const png = (size = 16) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size)]).toString('base64');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString('base64');
const webp = Buffer.from('RIFF\0\0\0\0WEBPVP8 ').toString('base64');

const order = (photos: unknown) => ({template_id: 't1', prompt: 'on a table', expected_amount: '7.05', photos});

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

  it('sends multipart with the type read from the bytes and its own Idempotency-Key', async () => {
    const {sent, result} = await call(order([png(), jpeg, webp]));
    expect(result.isError).toBeFalsy();
    const {form, headers} = sent[0]!;
    expect(form.get('expected_amount')).toBe('7.05');
    expect((form.getAll('photos') as File[]).map((f) => [f.name, f.type])).toEqual([
      ['photos-1.png', 'image/png'], ['photos-2.jpg', 'image/jpeg'], ['photos-3.webp', 'image/webp'],
    ]);
    expect(headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get('content-type')).toBeNull();
  });

  it('uses a different key for each call', async () => {
    const studio = studioApi();
    const {client} = await connect({credentials: KEYS, fetch: studio.fetch});
    for (let i = 0; i < 2; i += 1) await client.callTool({name: 'createStudioOrder', arguments: order([png()])});
    expect(new Set(studio.sent.map((s) => s.headers.get('idempotency-key'))).size).toBe(2);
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

  it('is 413 for a large body without keys, with keys the API refuses, or for another tool', async () => {
    expect((await (await start()).rpc('createStudioOrder', big, false)).status).toBe(413);
    const refused = await start(() => ({status: 401, body: {detail: 'no'}}));
    expect((await refused.rpc('createStudioOrder', big)).status).toBe(413);
    const other = await start();
    expect((await other.rpc('createTask', {title: 'x'.repeat(MAX_BODY_BYTES)})).status).toBe(413);
    expect(other.api.count('/tasks')).toBe(0);
  });
});
