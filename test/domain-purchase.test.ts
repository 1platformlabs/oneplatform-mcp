/** Buying a domain and creating its site (owner's decision, 2026-12-27). */
import {describe, expect, it} from 'vitest';

import {API_TOOLS} from '../src/generated/tools.js';
import {connect, fakeApi, KEYS} from './helpers.js';

const purchase = {domain: 'example.org', years: 1, expected_total: 9.04, request_id: 'site-2026-12-28'};

async function call(name: string, args: Record<string, unknown>) {
  const api = fakeApi();
  const {client} = await connect({credentials: KEYS, fetch: api.fetch});
  const result = await client.callTool({name, arguments: args});
  return {result, sent: api.calls.filter((c) => !c.url.endsWith('/token'))};
}

describe('registerDomain', () => {
  const tool = API_TOOLS.find((t) => t.name === 'registerDomain')!;

  it('charges only a confirmed price, and a retry carries the same key', async () => {
    const [a, b] = [await call('registerDomain', purchase), await call('registerDomain', purchase)];
    expect(a.sent).toHaveLength(1);
    expect(a.sent[0]).toMatchObject({method: 'POST', url: expect.stringMatching(/\/api\/v1\/domains$/)});
    expect(JSON.parse(a.sent[0]!.body!)).toEqual({domain: 'example.org', years: 1, expected_total: 9.04});
    expect(a.sent[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sent[0]!.headers['idempotency-key']).toBe(a.sent[0]!.headers['idempotency-key']);
    expect(tool.description).toMatch(/BUYS/);
  });

  it.each(['expected_total', 'request_id'])('without %s it never reaches the network', async (field) => {
    const {result, sent} = await call('registerDomain', {...purchase, [field]: undefined});
    expect(result.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });

  it('cannot charge somebody else', async () => {
    expect(Object.keys(tool.inputSchema.properties)).not.toContain('owner_user_id');
    const {sent} = await call('registerDomain', {...purchase, owner_user_id: 'u2'});
    for (const c of sent) expect(c.body).not.toContain('u2');
  });
});

describe('startTenantProvisioning', () => {
  it('only creates a content site, on a domain and for the caller', async () => {
    const {sent} = await call('startTenantProvisioning', {domain: 'example.org', kind: 'content', primary_archetype: 'library'});
    expect(JSON.parse(sent[0]!.body!)).toEqual({domain: 'example.org', kind: 'content', primary_archetype: 'library'});
    for (const bad of [{domain: 'example.org', kind: 'store'}, {domain: 'example.org'}, {kind: 'content'}]) {
      const {result, sent: none} = await call('startTenantProvisioning', bad);
      expect(result.isError, JSON.stringify(bad)).toBe(true);
      expect(none).toHaveLength(0);
    }
  });
});
