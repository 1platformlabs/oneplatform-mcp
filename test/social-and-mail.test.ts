/** oneplatform-mcp#56, #71, #72, #73, #75: retry keys, media, portfolios, mail and a page's profile. */
import {describe, expect, it, vi} from 'vitest';

import {API_TOOLS} from '../src/generated/tools.js';
import {connect, fakeApi, KEYS, type Responder} from './helpers.js';

const OWNER = 'a'.repeat(24);
const tool = (name: string) => API_TOOLS.find((t) => t.name === name)!;

async function call(name: string, args: Record<string, unknown>, responder?: Responder) {
  const api = fakeApi(responder);
  const {client} = await connect({credentials: KEYS, fetch: api.fetch});
  const result = await client.callTool({name, arguments: args});
  return {result, sent: api.calls.filter((c) => !c.url.endsWith('/token')), text: (result.content as Array<{text: string}>)[0]!.text};
}

const draft = {account_ids: [OWNER], text: 'hello', request_id: 'post-0001'};
const mail = {address_id: OWNER, to: ['person@example.org'], subject: 'Hi', body_text: 'Hello', request_id: 'mail-0001'};

describe('retry keys (#56, #73)', () => {
  it.each([
    ['createSocialPost', draft],
    ['createCoupon', {request_id: 'coupon-0001'}],
    ['createMailThread', mail],
  ])('%s sends the same Idempotency-Key on a retry and none without request_id', async (name, args) => {
    const [a, b] = [await call(name, args), await call(name, args)];
    expect(a.sent[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sent[0]!.headers['idempotency-key']).toBe(a.sent[0]!.headers['idempotency-key']);
    expect(a.sent[0]!.body).not.toContain('request_id');
    const without = await call(name, {...args, request_id: undefined});
    expect(without.sent).toHaveLength(0);
    expect(without.result.isError).toBe(true);
  });
});

describe('social portfolios (#72)', () => {
  it('sends X-Social-Space only when space_owner_id is given, and never in the body', async () => {
    const own = await call('createSocialPost', draft);
    expect(own.sent[0]!.headers['x-social-space']).toBeUndefined();
    const other = await call('createSocialPost', {...draft, space_owner_id: OWNER});
    expect(other.sent[0]!.headers['x-social-space']).toBe(OWNER);
    expect(other.sent[0]!.body).not.toContain('space_owner_id');
  });

  it('refuses a value that is not an id before any request', async () => {
    const {sent, result} = await call('listSocialPosts', {space_owner_id: 'me\r\nx: 1'});
    expect(sent).toHaveLength(0);
    expect(result.isError).toBe(true);
  });

  it('invites editors only, and never into somebody else’s portfolio', async () => {
    const admin = await call('inviteSocialSpaceMember', {email: 'person@example.org', role: 'admin'});
    expect(admin.sent).toHaveLength(0);
    expect(Object.keys(tool('inviteSocialSpaceMember').inputSchema.properties)).not.toContain('space_owner_id');
    for (const name of ['updateSocialSpaceMember', 'removeSocialSpaceMember', 'leaveSocialSpace']) expect(tool(name)).toBeUndefined();
  });
});

describe('e-mail (#73)', () => {
  it('says it sends to other people and offers no hidden copy', () => {
    for (const name of ['createMailThread', 'replyToMailThread']) {
      expect(tool(name).description).toMatch(/SENDS a real e-mail/);
      expect(Object.keys(tool(name).inputSchema.properties)).not.toContain('bcc');
    }
  });
});

describe('page profile (#75)', () => {
  const args = {account_id: OWNER, about: 'new'};

  it('reads first, then writes, and answers with the previous value', async () => {
    const {sent, text} = await call('updateSocialAccountPageProfile', args, (c) => ({status: 200, body: {data: {about: c.method === 'GET' ? 'old' : 'new'}}}));
    expect(sent.map((c) => c.method)).toEqual(['GET', 'PATCH']);
    expect(sent[0]!.body ?? null).toBeNull();
    expect(JSON.parse(sent[1]!.body!)).toEqual({about: 'new'});
    expect(JSON.parse(text.slice(text.indexOf('{')))).toMatchObject({previous: {data: {about: 'old'}}, result: {data: {about: 'new'}}});
  });

  it('sends the picture and the cover as the ids of uploaded images (#79)', async () => {
    const images = {picture_media_id: 'a'.repeat(24), cover_media_id: 'b'.repeat(24)};
    const {sent} = await call('updateSocialAccountPageProfile', {account_id: OWNER, ...images}, () => ({status: 200, body: {data: {}}}));
    expect(JSON.parse(sent[1]!.body!)).toEqual(images);
  });

  it('waits for the network to process an image, and reads with the short limit', async () => {
    const limits: number[] = [];
    const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return new AbortController().signal; });
    await call('updateSocialAccountPageProfile', args, () => ({status: 200, body: {data: {}}}));
    spy.mockRestore();
    expect(limits.slice(-2)).toEqual([15_000, 90_000]);
  });

  it('writes nothing when the profile cannot be read', async () => {
    const {sent, result} = await call('updateSocialAccountPageProfile', args, (c) => ({status: c.url.endsWith('/token') ? 200 : 503, body: {}}));
    expect(sent.map((c) => c.method)).toEqual(['GET']);
    expect(result.isError).toBe(true);
  });
});

describe('social review (revision-de-redes-y-enlaces)', () => {
  it('returns an account to the automatic match by sending host: null', async () => {
    const {sent} = await call('setSocialReviewAccount', {account_id: OWNER, host: null});
    expect(sent.map((c) => c.method)).toEqual(['PUT']);
    expect(JSON.parse(sent[0]!.body!)).toEqual({host: null});
  });

  it('gives the tasks back to the owner with assignee_user_id: null, and drops any other null', async () => {
    const {sent} = await call('updateSocialReviewSettings', {assignee_user_id: null, auto_fix: null});
    expect(JSON.parse(sent[0]!.body!)).toEqual({assignee_user_id: null});
  });
});

describe('videos in parts', () => {
  const ID = 'c'.repeat(24);

  it('always asks for signed addresses and refuses the other way before the network', async () => {
    const {sent} = await call('createSocialMediaUpload', {bytes: 13_000_000, filename: 'short.mp4', send_to: 'storage', space_owner_id: OWNER});
    expect(JSON.parse(sent[0]!.body!)).toEqual({bytes: 13_000_000, filename: 'short.mp4', send_to: 'storage'});
    expect(sent[0]!.headers['x-social-space']).toBe(OWNER);
    for (const send_to of ['api', undefined]) {
      const other = await call('createSocialMediaUpload', {bytes: 1, send_to});
      expect(other.sent).toHaveLength(0);
      expect(other.result.isError).toBe(true);
    }
  });

  it('hands the addresses over whole: sixteen parts fit in the answer', async () => {
    const part_urls = Array.from({length: 16}, (_, i) => ({part: i + 1, bytes: 33_554_432, url: `https://storage.example/${'k'.repeat(900)}?partNumber=${i + 1}`}));
    const {text} = await call('createSocialMediaUpload', {bytes: 500_000_000, send_to: 'storage'}, (c) => c.url.endsWith('/uploads') ? {status: 201, body: {data: {upload_id: ID, part_urls}}} : {status: 200, body: {}});
    expect(JSON.parse(text.slice(text.indexOf('{'))).data.part_urls).toEqual(part_urls);
  });

  it('completes and cancels in the same portfolio', async () => {
    const done = await call('completeSocialMediaUpload', {upload_id: ID, space_owner_id: OWNER});
    expect([done.sent[0]!.method, new URL(done.sent[0]!.url).pathname]).toEqual(['POST', `/api/v1/social/media/uploads/${ID}/complete`]);
    const gone = await call('abortSocialMediaUpload', {upload_id: ID, space_owner_id: OWNER});
    expect([gone.sent[0]!.method, new URL(gone.sent[0]!.url).pathname]).toEqual(['DELETE', `/api/v1/social/media/uploads/${ID}`]);
    for (const r of [done, gone]) expect(r.sent[0]!.headers['x-social-space']).toBe(OWNER);
  });

  it('never offers to send the bytes of a part as an argument', () => expect(tool('putSocialMediaUploadPart')).toBeUndefined());
});

describe('video declarations', () => {
  it('createSocialPost and updateSocialPost take both', () => {
    for (const name of ['createSocialPost', 'updateSocialPost']) {
      const schema = JSON.stringify(tool(name).inputSchema);
      for (const field of ['made_for_kids', 'contains_synthetic_media']) expect(schema).toContain(field);
    }
  });
});
