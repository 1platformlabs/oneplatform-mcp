#!/usr/bin/env node
/**
 * Generates src/generated/tools.ts from the OpenAPI and tools.manifest.json (D-9).
 *
 * Per tool:
 *  - every `in: header` parameter is DROPPED from the input schema — the server
 *    injects Authorization and x-user-token itself, and a model must never be
 *    able to pass somebody else's token (nor an Idempotency-Key);
 *  - path, query and JSON-body fields are flattened into one object (a name
 *    collision is an error, not a silent overwrite);
 *  - `$ref`s are inlined;
 *  - `omit` fields leave the schema;
 *  - `restrict` leaves only some values of an enum field, and the client
 *    refuses the rest before the network (oneplatform-mcp#58);
 *  - list operations get `limit` defaulting to 20;
 *  - an optional manifest `note` (e.g. the price of a tool that charges per
 *    call) is appended to the description, because the OpenAPI states THAT a
 *    call is charged but not how much.
 *
 * It also enforces the two invariants an allowlist exists for: the manifest is a
 * subset of the spec, and it does not intersect the denylist. And it fails if a
 * 2xx response schema exposes a key that looks sensitive and is neither redacted
 * nor reviewed (T-22).
 *
 *   node scripts/build-tools.mjs          # write src/generated/tools.ts
 *   node scripts/build-tools.mjs --check  # fail if the committed file differs
 */
import {readFileSync, writeFileSync, existsSync} from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const SPEC_FILE = new URL('openapi/1platform-api.json', ROOT);
const OUT = new URL('src/generated/tools.ts', ROOT);
const SENSITIVE = /token|secret|password|api_key|authorization|headers/i;
const DROP_KEYS = new Set(['example', 'examples', 'title']);

/**
 * How an array query parameter is serialized (oneplatform-mcp#45). OpenAPI's
 * default for `in: query` is `style: form` + `explode: true`: the name is
 * repeated (`?domain=a&domain=b`), and that is what the API reads. Only a
 * parameter that declares `explode: false` is joined into one value, with the
 * delimiter of its style. Returns the delimiter, or undefined when the
 * parameter is exploded (the default) or not an array.
 */
const STYLE_DELIMITERS = {form: ',', spaceDelimited: ' ', pipeDelimited: '|'};
export function queryDelimiter(param) {
  const schema = param.schema ?? {};
  const isArray = schema.type === 'array' || [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].some((s) => s?.type === 'array');
  if (!isArray) return undefined;
  const style = param.style ?? 'form';
  const explode = param.explode ?? style === 'form';
  if (explode) return undefined;
  return STYLE_DELIMITERS[style] ?? ',';
}

export function loadSpec(file = SPEC_FILE) {
  if (!existsSync(file)) throw new Error('openapi/1platform-api.json is missing: run `npm run fetch-openapi`');
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function indexOperations(spec) {
  const byId = new Map();
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(ops)) {
      if (op && typeof op === 'object' && op.operationId) byId.set(op.operationId, {method: method.toUpperCase(), path, op});
    }
  }
  return byId;
}

// Keys whose value is a map of NAME -> schema: there a key is a field name (a body field can be
// called `title` or `example`), not a schema annotation, so DROP_KEYS must not apply to it.
const NAME_MAPS = new Set(['properties', 'patternProperties']);

function deref(spec, node, seen = [], namesMap = false) {
  if (Array.isArray(node)) return node.map((item) => deref(spec, item, seen));
  if (!node || typeof node !== 'object') return node;
  if (node.$ref) {
    const name = node.$ref.split('/').pop();
    if (seen.includes(name)) return {type: 'object', description: `(${name}, recursive)`};
    const target = spec.components?.schemas?.[name];
    if (!target) throw new Error(`unresolved $ref ${node.$ref}`);
    return deref(spec, target, [...seen, name]);
  }
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (namesMap) {
      out[key] = deref(spec, value, seen);
      continue;
    }
    if (DROP_KEYS.has(key) || key.startsWith('x-')) continue;
    out[key] = deref(spec, value, seen, NAME_MAPS.has(key));
  }
  return out;
}

export function sensitiveKeys(schema, out = new Set()) {
  if (!schema || typeof schema !== 'object') return out;
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    if (SENSITIVE.test(key)) out.add(key);
    sensitiveKeys(value, out);
  }
  for (const key of ['items', 'additionalProperties']) if (schema[key] && typeof schema[key] === 'object') sensitiveKeys(schema[key], out);
  for (const key of ['anyOf', 'oneOf', 'allOf']) for (const part of schema[key] ?? []) sensitiveKeys(part, out);
  return out;
}

/** Decoded size of all the files of one multipart call, and the only bound the manifest cannot raise. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const isBinary = (schema) => [schema, schema?.items, ...(schema?.anyOf ?? []), ...(schema?.anyOf ?? []).map((s) => s.items)]
  .some((s) => s?.contentMediaType === 'application/octet-stream' || s?.format === 'binary');

/**
 * The request body of an operation. A multipart one is only exposed when the
 * manifest names each of its file fields in `files` (oneplatform-mcp#27): those
 * become a list of base64 strings, never a URL.
 */
export function requestBody(spec, entry, op, errors) {
  const content = op.requestBody?.content ?? {};
  const schema = deref(spec, content['application/json']?.schema ?? content['multipart/form-data']?.schema);
  const files = entry.files ?? {};
  if (!content['multipart/form-data']) {
    if (entry.files) errors.push(`${entry.operationId}: files declared but the operation is not multipart`);
    return schema;
  }
  if (!entry.files) errors.push(`${entry.operationId}: multipart operation without files in the manifest`);
  const properties = {...schema?.properties};
  for (const [name, property] of Object.entries(properties)) {
    if (!isBinary(property)) continue;
    const rule = files[name];
    if (!rule) {
      errors.push(`${entry.operationId}: file field "${name}" is not declared in files`);
      continue;
    }
    if (!(rule.maxTotalBytes <= MAX_UPLOAD_BYTES)) errors.push(`${entry.operationId}: files "${name}" must be bounded to ${MAX_UPLOAD_BYTES} bytes or less`);
    properties[name] = {
      type: 'array',
      minItems: 1,
      maxItems: rule.maxItems,
      items: {type: 'string', contentEncoding: 'base64'},
      description: `${property.description ?? name}. Each one is the file content as base64 text (JPEG, PNG or WebP), never a URL or a path; ${rule.maxTotalBytes / (1024 * 1024)} MB in total.`,
    };
  }
  for (const name of Object.keys(files)) {
    if (!isBinary(schema?.properties?.[name])) errors.push(`${entry.operationId}: files "${name}" is not a file field of the operation`);
  }
  return {...schema, properties};
}

export const TOOLSETS = ['account', 'payments', 'payouts', 'subscriptions', 'terminal', 'invoicing', 'shipping', 'sites', 'analytics', 'email', 'domains', 'telemetry', 'sales', 'agents', 'scheduling', 'social', 'tasks', 'studio', 'prospecting', 'coupons', 'data', 'ads'];

/**
 * POST operations that only READ (vertical-data VD-09). `queryData` takes its
 * widget definition as a body because it does not fit in a query string, but it
 * writes nothing: no document, no balance, no state. `checkDeliveryCodAvailability`
 * (cod-rango-y-margen-por-mensajero RCM-03) asks whether a courier collects an
 * amount on delivery for a shipment that exists only for the question: nothing
 * is created or stored. Closed list, by operationId: any other POST marked
 * readOnly is still an error.
 */
export const READ_ONLY_POSTS = new Set(['queryData', 'checkDeliveryCodAvailability']);

const under = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * `readExceptions` opens single reads under a denied prefix (oneplatform-mcp#52).
 * operationId, exact path and GET must all match, so a write or a new operation
 * under the prefix stays denied; `operationIds` always wins over an exception.
 * `writeExceptions` does the same for single writes under `writePathPrefixes`
 * (registerDomain, owner's decision 2026-12-27), and never under `pathPrefixes`.
 */
export function deniedBy(denylist, operationId, path, method = 'GET') {
  if (denylist.operationIds.includes(operationId)) return `operationId ${operationId}`;
  if (method === 'GET' && (denylist.readExceptions ?? []).some((e) => e.operationId === operationId && e.path === path)) return undefined;
  const prefix = denylist.pathPrefixes.find((p) => under(path, p));
  if (prefix) return `path prefix ${prefix}`;
  if ((denylist.writeExceptions ?? []).some((e) => e.operationId === operationId && e.path === path && e.method === method)) return undefined;
  const writePrefix = method !== 'GET' ? (denylist.writePathPrefixes ?? []).find((p) => under(path, p)) : undefined;
  return writePrefix ? `write under ${writePrefix}` : undefined;
}

/**
 * The part of an operation description that goes into the tool: its first
 * paragraph — plus the paragraphs it introduces. A first paragraph that ends
 * in «:» announces a list, and cutting there left `updateBranch` ending in
 * «send either or both, but not an empty body:» with the two concerns lost
 * (oneplatform-mcp#29). Capped so one long description cannot flood the
 * tool list.
 */
export function leadParagraph(description, cap = 600) {
  const paragraphs = String(description ?? '').trim().split('\n\n');
  const kept = [paragraphs[0]];
  for (let i = 1; i < paragraphs.length && kept.at(-1).trimEnd().endsWith(':'); i += 1) {
    kept.push(paragraphs[i]);
  }
  const text = kept.join('\n\n');
  return text.slice(0, cap);
}

/** A `require`d field stops being nullable in the tool schema. */
function notNull(schema) {
  const {anyOf, ...rest} = schema;
  if (!anyOf) return schema;
  const options = anyOf.filter((option) => option.type !== 'null');
  return options.length === 1 ? {...rest, ...options[0]} : {...rest, anyOf: options};
}

/** The values an operation declares for a field, also when it is optional (`anyOf` with null). */
const enumOf = (schema) => schema?.enum ?? (schema?.anyOf ?? []).find((option) => option.enum)?.enum;

/**
 * `restrict` (oneplatform-mcp#58): exposes only some values of an enum field.
 * The tool publishes the narrowed enum and the client refuses anything else
 * before the network, so an operation that both discards and approves can be
 * exposed for discarding alone. The field becomes mandatory: leaving it out
 * would hand the choice to the API's default. Returns why the rule is invalid.
 */
function restrictField(properties, required, name, allowed, isField) {
  const declared = isField && properties[name] ? enumOf(properties[name]) : undefined;
  if (!isField || !properties[name]) return `restrict "${name}" is not a body or query field of the tool`;
  if (!declared) return `restrict "${name}" has no enum in the OpenAPI`;
  if (!Array.isArray(allowed) || !allowed.length || !allowed.every((value) => declared.includes(value))) {
    return `restrict "${name}" must be a non-empty list taken from ${declared.join(', ')}`;
  }
  properties[name] = {...notNull(properties[name]), enum: [...allowed]};
  // The API's default may be a value the tool does not allow.
  delete properties[name].default;
  required.add(name);
  return undefined;
}

const REQUEST_ID = {
  type: 'string',
  minLength: 8,
  maxLength: 128,
  description: 'An id you make up for one thing the person confirmed (a UUID is fine). Send the SAME one on every retry of it.',
};
const REQUEST_ID_NOTE = 'Retries: after a timeout or an error, send the call again with the SAME request_id and the same content; it returns what was already created instead of creating (charging or sending) a second one. Use a new request_id only for something new the person asked for.';
const SPACE_OWNER_ID = {
  type: 'string',
  pattern: '^[0-9a-f]{24}$',
  description: "Work in somebody else's social portfolio: the owner_user_id listSocialSpaces gives for an active membership. Leave it out for your own.",
};

/**
 * Whether the API reads X-Social-Space on this operation (oneplatform-mcp#72).
 * Not on the list of memberships itself, and writes to the member list are the
 * owner's own.
 */
export function honoursSocialSpace(path, method) {
  if (!under(path, '/api/v1/social') || under(path, '/api/v1/social/spaces')) return false;
  return method === 'GET' || !under(path, '/api/v1/social/space');
}

/** Why a manifest entry cannot become a tool at all; undefined when it can. The first reason wins. */
function rejection(entry, found, denylist) {
  if (!found) return 'not in the OpenAPI';
  const denied = deniedBy(denylist, entry.operationId, found.path, found.method);
  if (denied) return `in the denylist (${denied})`;
  const onlyReads = found.method === 'GET' || (found.method === 'POST' && READ_ONLY_POSTS.has(entry.operationId));
  if (entry.readOnly === true && !onlyReads) return `readOnly but ${found.method}`;
  if (!TOOLSETS.includes(entry.toolset)) return `toolset "${entry.toolset}" is not one of ${TOOLSETS.join(', ')}`;
  if (entry.note !== undefined && (typeof entry.note !== 'string' || !entry.note.trim())) return 'note must be a non-empty string';
  return undefined;
}

/** The input of one tool while it is being assembled. `fail` reports a problem of its manifest entry. */
function newInput(entry, fail) {
  return {
    fail,
    omit: entry.omit ?? [],
    properties: {},
    required: new Set(),
    pathParams: [],
    queryParams: [],
    bodyParams: [],
    pathPatterns: {},
    queryDelimiters: {},
  };
}

function addField(input, name, schema, isRequired, where) {
  if (input.properties[name]) {
    input.fail(`"${name}" collides between ${where} and another location`);
    return;
  }
  if (input.omit.includes(name)) return;
  input.properties[name] = schema;
  if (isRequired) input.required.add(name);
}

function addPathParam(input, param, schema) {
  input.pathParams.push(param.name);
  if (schema.pattern) input.pathPatterns[param.name] = schema.pattern;
}

function addQueryParam(input, param, schema) {
  input.queryParams.push(param.name);
  if (param.name === 'limit') schema.default = 20;
  const delimiter = queryDelimiter(param);
  if (delimiter !== undefined) input.queryDelimiters[param.name] = delimiter;
}

/** Path and query parameters. Headers and cookies never reach the input schema. */
function addParameters(input, parameters) {
  for (const param of parameters) {
    if (param.in === 'header' || param.in === 'cookie') continue;
    const schema = {...(param.schema ?? {type: 'string'})};
    if (param.description) schema.description = param.description;
    if (param.in === 'path') addPathParam(input, param, schema);
    else if (param.in === 'query') addQueryParam(input, param, schema);
    addField(input, param.name, schema, param.required === true || param.in === 'path', param.in);
  }
}

function addBody(input, bodySchema, require) {
  // `require`: fields the API leaves optional and the MCP does not (e.g. the confirmed price).
  const demanded = new Set([...(bodySchema?.required ?? []), ...require]);
  for (const [name, schema] of Object.entries(bodySchema?.properties ?? {})) {
    if (!input.omit.includes(name)) input.bodyParams.push(name);
    addField(input, name, schema, demanded.has(name), 'body');
  }
}

/** Every name in `require` and `omit` must be a field the operation has. */
function checkFieldNames(input, bodySchema, require, entry) {
  for (const name of require) {
    if (!input.bodyParams.includes(name)) input.fail(`require "${name}" is not a body field of the operation`);
  }
  for (const name of entry.sendNull ?? []) {
    if (!input.bodyParams.includes(name)) input.fail(`sendNull "${name}" is not a body field of the operation`);
  }
  for (const name of input.omit) {
    if (!bodySchema?.properties?.[name] && !input.queryParams.includes(name)) input.fail(`omit "${name}" is not a field of the operation`);
  }
}

/** T-22: a sensitive-looking key of a 2xx response is either redacted or reviewed. */
function checkResponses(spec, responses, redact, denylist, fail) {
  const reviewed = new Set(Object.keys(denylist.reviewedResponseKeys ?? {}).filter((k) => !k.startsWith('$')));
  for (const [code, response] of Object.entries(responses ?? {})) {
    if (!code.startsWith('2')) continue;
    const schema = deref(spec, response)?.content?.['application/json']?.schema;
    for (const key of sensitiveKeys(schema)) {
      if (!redact.includes(key) && !reviewed.has(key)) fail(`response key "${key}" looks sensitive; add it to redact[] or to reviewedResponseKeys`);
    }
  }
}

/** What this server narrows on top of the API: `require`, `restrict` and `idempotencyKey`. */
function applyServerRules(input, entry, require, spaceHeader) {
  const {properties, required, bodyParams, queryParams} = input;
  for (const name of require) {
    if (properties[name]) properties[name] = notNull(properties[name]);
  }
  for (const [name, allowed] of Object.entries(entry.restrict ?? {})) {
    const problem = restrictField(properties, required, name, allowed, bodyParams.includes(name) || queryParams.includes(name));
    if (problem) input.fail(problem);
  }
  if (entry.idempotencyKey) addField(input, 'request_id', REQUEST_ID, true, 'idempotency');
  if (spaceHeader) addField(input, 'space_owner_id', SPACE_OWNER_ID, false, 'social space');
}

function describeTool(entry, found) {
  const summary = String(found.op.summary ?? entry.operationId).trim();
  const detail = leadParagraph(found.op.description);
  const notes = [];
  // A restricted tool says first what it does: the OpenAPI text that follows
  // still describes the values this server refuses.
  const limits = entry.restrict && entry.note ? entry.note.trim() : undefined;
  if (entry.note && !limits) notes.push(entry.note.trim());
  if (entry.idempotencyKey) notes.push(REQUEST_ID_NOTE);
  if (found.path.includes('{businessId}')) notes.push('Get the businessId with listBusinessesForUser before calling this tool.');
  notes.push('A 403 with module_disabled means the module is turned off in the workspace, not an MCP server failure.');
  if (!entry.readOnly) notes.push('Writes to the account: confirm with the person before running it.');
  return [limits, summary, detail, ...notes].filter(Boolean).join('\n\n');
}

/** Keys the generated file only carries when they apply, so it does not grow one that is empty on every tool. */
function optionalKeys(entry, queryDelimiters) {
  return {
    // Only when some array query parameter declares explode: false.
    ...(Object.keys(queryDelimiters).length ? {queryDelimiters} : {}),
    ...(entry.files ? {files: entry.files} : {}),
    ...(entry.require ? {require: entry.require} : {}),
    ...(entry.restrict ? {restrict: entry.restrict} : {}),
    ...(entry.idempotencyKey ? {idempotencyKey: true} : {}),
    ...(entry.readFirst ? {readFirst: true} : {}),
    ...(entry.sendNull ? {sendNull: entry.sendNull} : {}),
  };
}

/** One tool from its manifest entry. The order of the steps is the order in which problems are reported. */
function buildTool(spec, entry, found, denylist, errors) {
  const fail = (problem) => errors.push(`${entry.operationId}: ${problem}`);
  const redact = entry.redact ?? [];
  const require = entry.require ?? [];
  const input = newInput(entry, fail);
  addParameters(input, deref(spec, found.op.parameters ?? []));
  const bodySchema = requestBody(spec, entry, found.op, errors);
  addBody(input, bodySchema, require);
  checkFieldNames(input, bodySchema, require, entry);
  checkResponses(spec, found.op.responses, redact, denylist, fail);
  const spaceHeader = honoursSocialSpace(found.path, found.method);
  applyServerRules(input, entry, require, spaceHeader);
  return {
    name: entry.operationId,
    method: found.method,
    path: found.path,
    readOnly: entry.readOnly === true,
    toolset: entry.toolset,
    omit: input.omit,
    redact,
    pathParams: input.pathParams,
    queryParams: input.queryParams,
    bodyParams: input.bodyParams,
    pathPatterns: input.pathPatterns,
    ...optionalKeys(entry, input.queryDelimiters),
    ...(spaceHeader ? {spaceHeader: true} : {}),
    description: describeTool(entry, found),
    inputSchema: {type: 'object', properties: input.properties, required: [...input.required], additionalProperties: false},
  };
}

export function buildTools(spec, manifest, denylist) {
  const ops = indexOperations(spec);
  const errors = [];
  const tools = [];
  for (const entry of manifest.tools) {
    const found = ops.get(entry.operationId);
    const reason = rejection(entry, found, denylist);
    if (reason) errors.push(`${entry.operationId}: ${reason}`);
    else tools.push(buildTool(spec, entry, found, denylist, errors));
  }
  return {tools, errors};
}

export function render(tools) {
  return `// GENERATED by scripts/build-tools.mjs from the OnePlatform OpenAPI and tools.manifest.json.
// Do not edit by hand: change the manifest and run \`npm run build-tools\`.
export interface ApiTool {
  name: string;
  method: string;
  path: string;
  readOnly: boolean;
  toolset: string;
  omit: string[];
  redact: string[];
  pathParams: string[];
  queryParams: string[];
  bodyParams: string[];
  pathPatterns: Record<string, string>;
  /** Array query parameters that declare explode: false, with the delimiter that joins their values. Absent = every array is sent repeated (?a=1&a=2). */
  queryDelimiters?: Record<string, string>;
  /** Multipart tool: the fields that travel as files (base64 in the arguments), with their bounds. */
  files?: Record<string, {maxItems: number; maxTotalBytes: number}>;
  /** Body fields this server demands although the API leaves them optional. */
  require?: string[];
  /** The only values this server accepts for a field, although the API takes more. */
  restrict?: Record<string, string[]>;
  /** The tool takes a request_id argument; the server derives the Idempotency-Key from it and the user key. */
  idempotencyKey?: boolean;
  /** The tool takes space_owner_id, sent as the X-Social-Space header. */
  spaceHeader?: boolean;
  /** The same path is read before writing; a failed read writes nothing and the answer carries the old value. */
  readFirst?: boolean;
  /** Body fields whose explicit null is sent to the API instead of dropped. */
  sendNull?: string[];
  description: string;
  inputSchema: {type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false};
}

export const API_TOOLS: ApiTool[] = ${JSON.stringify(tools, null, 2)};
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const manifest = JSON.parse(readFileSync(new URL('tools.manifest.json', ROOT), 'utf8'));
  const denylist = JSON.parse(readFileSync(new URL('denylist.json', ROOT), 'utf8'));
  const {tools, errors} = buildTools(loadSpec(), manifest, denylist);
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exit(1);
  }
  const text = render(tools);
  if (process.argv.includes('--check')) {
    const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
    if (current !== text) {
      console.error('src/generated/tools.ts is stale against the OpenAPI: run `npm run fetch-openapi && npm run build-tools` and commit it');
      process.exit(1);
    }
    console.log(`build-tools --check: ${tools.length} tools up to date`);
  } else {
    writeFileSync(OUT, text);
    console.log(`build-tools: ${tools.length} tools written`);
  }
}
