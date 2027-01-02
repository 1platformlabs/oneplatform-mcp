import {readFileSync, existsSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

// @ts-expect-error plain ESM script without types
import {buildTools, deniedBy, leadParagraph, loadSpec, indexOperations, queryDelimiter, sensitiveKeys} from '../scripts/build-tools.mjs';
import {API_TOOLS} from '../src/generated/tools.js';

const manifest = JSON.parse(readFileSync(new URL('../tools.manifest.json', import.meta.url), 'utf8'));
const denylist = JSON.parse(readFileSync(new URL('../denylist.json', import.meta.url), 'utf8'));
const specFile = new URL('../openapi/1platform-api.json', import.meta.url);
const haveSpec = existsSync(specFile);

describe('bower-temas-registro-y-versiones: the looks of a new store are not a tool', () => {
  it('startTenantProvisioning only creates content sites here, so the list would feed nothing', () => {
    expect(denylist.operationIds).toContain('listStorePresets');
    expect(API_TOOLS.map((tool) => tool.name)).not.toContain('listStorePresets');
  });
});

describe('T-8 the manifest is a subset of the spec and does not touch the denylist', () => {
  it.runIf(haveSpec)('every operationId exists and none is denied', () => {
    const {tools, errors} = buildTools(loadSpec(specFile), manifest, denylist);
    expect(errors).toEqual([]);
    expect(tools.map((t: {name: string}) => t.name)).toEqual(manifest.tools.map((t: {operationId: string}) => t.operationId));
  });

  it.runIf(haveSpec)('a denied operation in the manifest fails the build (control)', () => {
    const bad = {tools: [...manifest.tools, {operationId: 'createInvoice', readOnly: false}]};
    expect(buildTools(loadSpec(specFile), bad, denylist).errors).toContainEqual(expect.stringContaining('createInvoice: in the denylist'));
    const byPath = {tools: [{operationId: 'getWebhookConfig', readOnly: true}]};
    const noIds = {...denylist, operationIds: []};
    expect(buildTools(loadSpec(specFile), byPath, noIds).errors).toContainEqual(expect.stringContaining('path prefix /api/v1/webhooks'));
  });

  it.runIf(haveSpec)('an operationId that is not in the spec fails the build (control)', () => {
    expect(buildTools(loadSpec(specFile), {tools: [{operationId: 'inventedOperation', readOnly: true}]}, denylist).errors).toEqual(['inventedOperation: not in the OpenAPI']);
  });

  it('the generated tools are the manifest, nothing more', () => {
    expect(API_TOOLS.map((t) => t.name).sort()).toEqual(manifest.tools.map((t: {operationId: string}) => t.operationId).sort());
    for (const tool of API_TOOLS) {
      expect(denylist.operationIds).not.toContain(tool.name);
      expect(deniedBy(denylist, tool.name, tool.path, tool.method), tool.name).toBeUndefined();
    }
  });

  it.runIf(haveSpec)('the committed src/generated/tools.ts is what the spec produces', async () => {
    // @ts-expect-error plain ESM script without types
    const {render} = await import('../scripts/build-tools.mjs');
    const {tools} = buildTools(loadSpec(specFile), manifest, denylist);
    expect(readFileSync(new URL('../src/generated/tools.ts', import.meta.url), 'utf8')).toBe(render(tools));
  });
});

describe('dominio-nuevo-para-sitio-existente D-15: the domain of a site is read, never changed', () => {
  it('connecting and cancelling a custom domain are denied, reading the site is not', () => {
    for (const id of ['connectWebsiteCustomDomain', 'cancelWebsiteCustomDomain']) {
      expect(denylist.operationIds).toContain(id);
      expect(API_TOOLS.map((t) => t.name)).not.toContain(id);
    }
    expect(API_TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['listMyWebsites', 'getWebsite']));
  });
  it.runIf(haveSpec)('both ids exist in the spec: a renamed operation would leave the denial empty', () => {
    const ops = indexOperations(loadSpec(specFile));
    expect(ops.has('connectWebsiteCustomDomain') && ops.has('cancelWebsiteCustomDomain')).toBe(true);
  });
});

describe('T-9 no header parameter reaches an input schema', () => {
  it('no Authorization, x-user-token or Idempotency-Key', () => {
    for (const tool of API_TOOLS) {
      const names = Object.keys(tool.inputSchema.properties).map((n) => n.toLowerCase());
      expect(names).not.toContain('x-user-token');
      expect(names).not.toContain('authorization');
      expect(names).not.toContain('idempotency-key');
    }
  });

  it.runIf(haveSpec)('every manifest operation declares x-user-token as a header in the spec (the strip is doing work)', () => {
    const ops = indexOperations(loadSpec(specFile));
    for (const tool of API_TOOLS) {
      const params = (ops.get(tool.name).op.parameters ?? []) as Array<{in: string; name: string}>;
      expect(params.some((p) => p.in === 'header' && p.name === 'x-user-token')).toBe(true);
    }
  });
});

describe('T-10 omit', () => {
  it('createPaymentLink does not expose customer_email', () => {
    const tool = API_TOOLS.find((t) => t.name === 'createPaymentLink')!;
    expect(Object.keys(tool.inputSchema.properties)).not.toContain('customer_email');
    expect(tool.bodyParams).not.toContain('customer_email');
    expect(tool.inputSchema.properties).toHaveProperty('amount');
  });
});

describe('T-22 redaction of sensitive response keys', () => {
  it.runIf(haveSpec)('every sensitive-looking response key is redacted or reviewed', () => {
    expect(buildTools(loadSpec(specFile), manifest, denylist).errors).toEqual([]);
  });

  it.runIf(haveSpec)('dropping a redact entry fails the build (control)', () => {
    const bad = {tools: manifest.tools.map((t: {operationId: string; redact?: string[]}) => (t.operationId === 'getWebsite' ? {...t, redact: []} : t))};
    expect(buildTools(loadSpec(specFile), bad, denylist).errors).toContainEqual(expect.stringContaining('getWebsite: response key "token" looks sensitive'));
  });

  it('a new *_secret key in a schema is detected', () => {
    expect([...sensitiveKeys({type: 'object', properties: {data: {type: 'object', properties: {signing_secret: {type: 'string'}}}}})]).toEqual(['signing_secret']);
  });
});


describe('VD-30 resend remains a human-only customer communication', () => {
  it('rejects a sendPaymentLinkAgain manifest entry even when the API exposes it', () => {
    const spec = {paths: {'/api/v1/payment-links/{link_id}/send-again': {
      post: {operationId: 'sendPaymentLinkAgain', responses: {'202': {description: 'Accepted'}}},
    }}};
    const attempted = {tools: [{operationId: 'sendPaymentLinkAgain', readOnly: false, toolset: 'payments'}]};
    expect(buildTools(spec, attempted, denylist).errors)
      .toContain('sendPaymentLinkAgain: in the denylist (operationId sendPaymentLinkAgain)');
    expect(manifest.tools.some((tool: {operationId: string}) => tool.operationId === 'sendPaymentLinkAgain')).toBe(false);
  });

  it('keeps every data operation read-only', () => {
    const dataTools = manifest.tools.filter((tool: {toolset: string}) => tool.toolset === 'data');
    expect(dataTools.length).toBeGreaterThan(0);
    expect(dataTools.every((tool: {readOnly: boolean}) => tool.readOnly)).toBe(true);
  });

  it('denies starter initialization while keeping the dashboard listing read-only', () => {
    const spec = {paths: {'/api/v1/data/dashboards/initialize': {
      post: {operationId: 'initializeDataDashboard', responses: {'200': {description: 'Initialized'}}},
    }}};
    expect(buildTools(spec, {tools: [{operationId: 'initializeDataDashboard', readOnly: false, toolset: 'data'}]}, denylist).errors)
      .toContain('initializeDataDashboard: in the denylist (operationId initializeDataDashboard)');
    expect(API_TOOLS.find((tool) => tool.name === 'listDataDashboards')?.readOnly).toBe(true);
  });

  it('exposes merchant data and creation cohorts through the bounded query tool', () => {
    const query = API_TOOLS.find((tool) => tool.name === 'queryData')!;
    expect(query.inputSchema.properties.dataset).toMatchObject({enum: expect.arrayContaining(['merchants'])});
    expect(query.inputSchema.properties.time_field).toMatchObject({
      enum: ['local_date', 'created_date', 'paid_date'], default: 'local_date',
    });
    expect(query.bodyParams).toContain('time_field');
    expect(query.readOnly).toBe(true);
  });
});

describe('service key renewal and held store articles stay out of the tools', () => {
  const attempt = (path: string, operationId: string) => buildTools(
    {paths: {[path]: {post: {operationId, responses: {'200': {description: 'Done'}}}}}},
    {tools: [{operationId, readOnly: false, toolset: 'sites'}]},
    denylist,
  ).errors;

  it('denies renewServiceKey: server to server, and its answer is a secret', () => {
    expect(attempt('/api/v1/integrations/service-keys/renew', 'renewServiceKey'))
      .toContain('renewServiceKey: in the denylist (path prefix /api/v1/integrations/service-keys)');
  });

  it("denies publishStoreBlogArticle: it spends the owner's balance", () => {
    expect(attempt('/api/v1/users/websites/{website_id}/store-blog/articles/{post_id}/publish', 'publishStoreBlogArticle'))
      .toContain('publishStoreBlogArticle: in the denylist (operationId publishStoreBlogArticle)');
  });

  it.runIf(haveSpec)('both operations exist in the live spec under the denied names', () => {
    const ops = indexOperations(loadSpec(specFile));
    expect(ops.get('renewServiceKey')?.path).toBe('/api/v1/integrations/service-keys/renew');
    expect(ops.get('publishStoreBlogArticle')?.path).toContain('/store-blog/articles/{post_id}/publish');
  });
});

describe('MCP#30 a body field named like a schema annotation survives generation', () => {
  it('createTask, updateTask and createSubtask expose `title`', () => {
    const byName = new Map(API_TOOLS.map((tool) => [tool.name, tool]));
    for (const name of ['createTask', 'updateTask', 'createSubtask']) {
      const tool = byName.get(name)!;
      expect(tool.bodyParams).toContain('title');
      expect(Object.keys(tool.inputSchema.properties ?? {})).toContain('title');
    }
    expect(byName.get('createTask')!.inputSchema.required).toContain('title');
  });

  it('every required body field of the spec reaches the tool input schema', () => {
    if (!existsSync(specFile)) return;
    const spec = loadSpec(specFile);
    const ops = indexOperations(spec);
    for (const tool of API_TOOLS) {
      const found = [...ops.values()].find((op) => op.method === tool.method && op.path === tool.path);
      const ref = found?.op.requestBody?.content?.['application/json']?.schema?.$ref;
      if (!ref) continue;
      const schema = spec.components.schemas[ref.split('/').pop()];
      const omitted = new Set(tool.omit ?? []);
      for (const field of schema.required ?? []) {
        if (omitted.has(field)) continue;
        expect(tool.inputSchema.required ?? [], `${tool.name}.${field}`).toContain(field);
      }
    }
  });

  it('still drops `title` and `example` used as schema annotations', () => {
    const spec = {
      paths: {'/x': {post: {operationId: 'makeX', requestBody: {content: {'application/json': {schema: {
        type: 'object', title: 'XBody', required: ['title', 'example'],
        properties: {title: {type: 'string', title: 'Title'}, example: {type: 'string', examples: ['a']}},
      }}}}}}},
    };
    const {tools: [tool], errors} = buildTools(spec, {tools: [{operationId: 'makeX', toolset: 'tasks'}]}, {operationIds: [], pathPrefixes: [], writePathPrefixes: [], reviewedResponseKeys: []});
    expect(errors).toEqual([]);
    expect(tool.inputSchema).not.toHaveProperty('title');
    expect(tool.inputSchema.properties.title).toEqual({type: 'string'});
    expect(tool.inputSchema.properties.example).toEqual({type: 'string'});
    expect(tool.inputSchema.required).toEqual(['title', 'example']);
  });
});

describe('oneplatform-mcp#29 a description that announces a list keeps the list', () => {
  const updateBranch =
    'Patch a branch. Two independent, optional concerns — send either or both, but not an empty body:\n\n' +
    '- `pickup`: the pickup point.\n- `establishment_code`: the FEL establishment.\n\n' +
    'Additive and optional throughout.\n\n- **Auth:** two tokens';

  it('keeps the paragraph a trailing colon introduces, and stops after it', () => {
    const text = leadParagraph(updateBranch);
    expect(text).toContain('- `pickup`: the pickup point.');
    expect(text).toContain('- `establishment_code`');
    expect(text).not.toContain('Additive and optional');
  });

  it('a first paragraph without a colon is all the tool gets (unchanged)', () => {
    expect(leadParagraph('One line.\n\nSecond paragraph.')).toBe('One line.');
  });

  it('stays within the cap', () => {
    expect(leadParagraph(`Intro:\n\n${'x'.repeat(2000)}`).length).toBe(600);
  });
});

describe('oneplatform-mcp#45 how an array query parameter is serialized', () => {
  const arr = {type: 'array', items: {type: 'string'}};
  it('the OpenAPI default (form, explode) repeats the name: no delimiter', () => {
    expect(queryDelimiter({name: 'domain', in: 'query', schema: arr})).toBeUndefined();
    expect(queryDelimiter({name: 'state', in: 'query', schema: {anyOf: [arr, {type: 'null'}]}})).toBeUndefined();
    expect(queryDelimiter({name: 'x', in: 'query', style: 'form', explode: true, schema: arr})).toBeUndefined();
  });
  it('explode: false joins with the delimiter of its style', () => {
    expect(queryDelimiter({name: 'x', in: 'query', explode: false, schema: arr})).toBe(',');
    expect(queryDelimiter({name: 'x', in: 'query', style: 'pipeDelimited', explode: false, schema: arr})).toBe('|');
    expect(queryDelimiter({name: 'x', in: 'query', style: 'spaceDelimited', schema: arr})).toBe(' ');
  });
  it('a scalar is never joined', () => {
    expect(queryDelimiter({name: 'x', in: 'query', explode: false, schema: {type: 'string'}})).toBeUndefined();
  });
  it('the generator records explode: false and only then', () => {
    const spec = {openapi: '3.1.0', paths: {'/api/v1/x': {get: {operationId: 'listX', parameters: [
      {name: 'a', in: 'query', schema: arr},
      {name: 'b', in: 'query', explode: false, schema: arr},
    ], responses: {}}}}};
    const none = {operationIds: [], pathPrefixes: [], writePathPrefixes: [], reviewedResponseKeys: []};
    const {tools: [tool], errors} = buildTools(spec, {tools: [{operationId: 'listX', readOnly: true, toolset: 'tasks'}]}, none);
    expect(errors).toEqual([]);
    expect(tool.queryDelimiters).toEqual({b: ','});
  });
});

describe('restrict: sólo algunos valores de un enum (oneplatform-mcp#58)', () => {
  const status = {anyOf: [{type: 'string', enum: ['approved', 'rejected']}, {type: 'null'}], default: 'approved', description: 'Decision'};
  const spec = {
    paths: {'/api/v1/things/{thing_id}': {patch: {
      operationId: 'reviewThing',
      parameters: [{name: 'thing_id', in: 'path', required: true, schema: {type: 'string', enum: ['a', 'b']}}],
      requestBody: {content: {'application/json': {schema: {type: 'object', properties: {status, note: {type: 'string'}}}}}},
      responses: {},
    }}},
  };
  const build = (restrict: unknown, extra: Record<string, unknown> = {}) => buildTools(
    spec, {tools: [{operationId: 'reviewThing', readOnly: false, toolset: 'agents', restrict, ...extra}]}, {operationIds: [], pathPrefixes: []});

  it('publica el enum recortado, obligatorio y sin el default del API', () => {
    const {tools, errors} = build({status: ['rejected']});
    expect(errors).toEqual([]);
    expect(tools[0].inputSchema.properties.status).toEqual({type: 'string', enum: ['rejected'], description: 'Decision'});
    expect(tools[0].inputSchema.required).toEqual(['thing_id', 'status']);
    expect(tools[0].restrict).toEqual({status: ['rejected']});
  });
  it.each([
    ['un valor que el API no declara', {status: ['deleted']}, {}, /non-empty list taken from approved, rejected/],
    ['una lista vacía', {status: []}, {}, /non-empty list/],
    ['un campo sin enum', {note: ['x']}, {}, /has no enum/],
    ['un campo que no existe', {state: ['rejected']}, {}, /not a body or query field/],
    ['un parámetro de ruta', {thing_id: ['a']}, {}, /not a body or query field/],
    ['un campo omitido', {status: ['rejected']}, {omit: ['status']}, /not a body or query field/],
  ])('no genera con %s', (_label, restrict, extra, message) => {
    expect(build(restrict, extra).errors.join()).toMatch(message);
  });
});

describe('blog-con-video-del-estudio: a video is placed in a store article only from the panel', () => {
  it('placing it is denied, reading the studio library is not', () => {
    expect(denylist.operationIds).toContain('placeStudioAssetInBlog');
    expect(API_TOOLS.map((t) => t.name)).not.toContain('placeStudioAssetInBlog');
    expect(API_TOOLS.map((t) => t.name)).toContain('listStudioAssets');
  });
});

describe('oneplatform-mcp#75 and #79: the whole public profile of a page', () => {
  it('picture and cover travel as media ids, and reading stays a read', () => {
    const tool = API_TOOLS.find((t) => t.name === 'updateSocialAccountPageProfile')!;
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['about', 'account_id', 'cover_media_id', 'picture_media_id', 'space_owner_id', 'website']);
    expect(tool).toMatchObject({readOnly: false, readFirst: true});
    expect(API_TOOLS.find((t) => t.name === 'getSocialAccountPageProfile')).toMatchObject({readOnly: true, toolset: 'social'});
  });
});

describe('site reputation: the records are kept by the platform, not by an agent', () => {
  const operations = {
    getWebsitesReputation: '/api/v1/users/websites/reputation',
    recordWebsiteReputationScan: '/api/v1/users/websites/reputation/scans',
    recordWebsiteReputationForm: '/api/v1/users/websites/reputation/forms',
  };

  it('none of the three operations is a tool', () => {
    const names = API_TOOLS.map((t) => t.name);
    for (const operation of Object.keys(operations)) {
      expect(denylist.operationIds).toContain(operation);
      expect(names).not.toContain(operation);
    }
  });

  it.runIf(haveSpec)('they exist in the live spec under the denied names', () => {
    const ops = indexOperations(loadSpec(specFile));
    for (const [operation, path] of Object.entries(operations)) {
      expect(ops.get(operation)?.path).toBe(path);
    }
  });
});

describe('revision-de-redes-y-enlaces: the social review', () => {
  const tool = (name: string) => API_TOOLS.find((t) => t.name === name)!;

  it('reading is read-only, the other four ask first, and all honour the portfolio', () => {
    expect(tool('getSocialReview')).toMatchObject({readOnly: true, toolset: 'social', method: 'GET', spaceHeader: true});
    for (const name of ['updateSocialReviewSettings', 'setSocialReviewAccount', 'setSocialReviewNetworkUse', 'runSocialReview']) {
      expect(tool(name)).toMatchObject({readOnly: false, toolset: 'social', spaceHeader: true});
    }
  });

  it('an account decision can be a host, an explicit null or ignored', () => {
    expect(Object.keys(tool('setSocialReviewAccount').inputSchema.properties).sort()).toEqual(['account_id', 'host', 'ignored', 'space_owner_id']);
    expect(tool('setSocialReviewAccount').inputSchema.required).toEqual(['account_id']);
  });
});
