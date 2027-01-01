import {digest} from '../auth/hash.js';
import type {TokenBroker} from '../auth/token-cache.js';
import type {Credentials} from '../config.js';
import {buildPath, PathRejected} from './path-guard.js';
import type {ApiTool} from '../generated/tools.js';
import {formData, UploadRejected} from './uploads.js';

/**
 * One call of an allowlisted operation (D-8 · D-10 · D-11).
 *
 * The answer is the API's own body and status, never reshaped: auth errors
 * come as `{detail}`, business errors as `{success, data, msg}`, and an agent
 * that reads the docs must see what the docs describe. Two things are done to
 * it, both declared: keys listed in the tool's `redact` are removed, and the
 * text is cut at 100 KiB with a notice.
 */
export const MAX_RESPONSE_BYTES = 100 * 1024;
export const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_TIMEOUT_MS = 15_000;
/** A multipart call sends megabytes and the API checks and stores each file; a page's picture makes the network fetch and process an image. */
const UPLOAD_TIMEOUT_MS = 90_000;

export interface CallResult {
  status: number;
  body: string;
  truncated: boolean;
}

export class MissingCredentials extends Error {
  constructor() {
    super('This tool needs OnePlatform keys (ONEPLATFORM_APP_KEY and ONEPLATFORM_USER_KEY). How to get and configure them: https://developer.1platform.pro/docs/saas/1platform-api/integrar-con-ia');
  }
}

export interface ApiDeps {
  apiBase: string;
  fetch: typeof fetch;
  broker: TokenBroker;
  log?: (line: Record<string, unknown>) => void;
  timeoutMs?: number;
}

export function redact(value: unknown, keys: readonly string[]): unknown {
  if (!keys.length) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, keys));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (keys.includes(k)) continue;
      out[k] = redact(v, keys);
    }
    return out;
  }
  return value;
}

export function truncate(text: string): {text: string; truncated: boolean} {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= MAX_RESPONSE_BYTES) return {text, truncated: false};
  const cut = bytes.subarray(0, MAX_RESPONSE_BYTES).toString('utf8').replace(/�$/, '');
  return {text: cut, truncated: true};
}

/** An argument the server itself demands is missing or malformed: nothing reaches the network. */
export class ArgumentRejected extends Error {}

const OBJECT_ID = /^[0-9a-f]{24}$/;

const blank = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && !value.trim());

/**
 * The SDK does not validate arguments against the input schema, so what the MCP
 * demands and the API leaves optional (`require`, `request_id`) or accepts wider
 * (`restrict`) is checked here, for stdio and HTTP alike.
 */
export function demand(tool: ApiTool, args: Record<string, unknown>): void {
  for (const name of tool.require ?? []) {
    if (blank(args[name])) throw new ArgumentRejected(`"${name}" is required and cannot be empty. Nothing was sent.`);
  }
  for (const [name, allowed] of Object.entries(tool.restrict ?? {})) {
    const value = args[name];
    if (typeof value !== 'string' || !allowed.includes(value)) {
      const accepted = allowed.map((v) => `"${v}"`).join(' or ');
      throw new ArgumentRejected(`"${name}" only accepts ${accepted} in this tool. Anything else is done by a person in the dashboard. Nothing was sent.`);
    }
  }
  if (tool.idempotencyKey && !(typeof args.request_id === 'string' && args.request_id.trim().length >= 8)) {
    throw new ArgumentRejected('"request_id" is required: a text of at least 8 characters, new for each thing the person confirms and the same on every retry of it. Nothing was sent.');
  }
  const space = args.space_owner_id;
  // It becomes a header: only an id may get there.
  if (tool.spaceHeader && space !== undefined && space !== null && !(typeof space === 'string' && OBJECT_ID.test(space))) {
    throw new ArgumentRejected('"space_owner_id" must be an owner_user_id from listSocialSpaces. Nothing was sent.');
  }
}

/** Only declared arguments survive; `omit`ted ones are dropped even if the model sends them. */
export function prepare(tool: ApiTool, args: Record<string, unknown>): {path: string; query: URLSearchParams; body?: Record<string, unknown>} {
  const known = (name: string) => args[name] !== undefined && args[name] !== null && !tool.omit.includes(name);
  const path = buildPath(tool.path, args, tool.pathPatterns);
  const query = new URLSearchParams();
  for (const name of tool.queryParams) {
    if (!known(name)) continue;
    const value = args[name];
    if (!Array.isArray(value)) {
      query.set(name, String(value));
      continue;
    }
    // An array goes out the way the OpenAPI declares it (oneplatform-mcp#45):
    // repeated by default (`?domain=a&domain=b`), which is what the API reads;
    // `String(array)` sent `?domain=a,b` and the API saw ONE domain.
    const delimiter = tool.queryDelimiters?.[name];
    if (delimiter !== undefined) query.set(name, value.map(String).join(delimiter));
    else for (const item of value) query.append(name, String(item));
  }
  if (tool.queryParams.includes('limit') && !query.has('limit')) query.set('limit', String(DEFAULT_LIST_LIMIT));
  let body: Record<string, unknown> | undefined;
  if (tool.bodyParams.length) {
    body = {};
    for (const name of tool.bodyParams) {
      // `sendNull`: fields where an explicit null is an order («back to automatic»), not an absence.
      if (known(name) || (args[name] === null && tool.sendNull?.includes(name) && !tool.omit.includes(name))) body[name] = args[name];
    }
  }
  return {path, query, body};
}

/**
 * How the body travels: JSON, or multipart for a tool with files. Built once per
 * call, so a rejected file never reaches the network and the retry after a 401
 * sends the same body.
 *
 * The Idempotency-Key is derived from the user key and the caller's
 * `request_id`, never from the content: repeating a call replays the order, and
 * two identical pieces that the person asked for stay two.
 */
function encode(tool: ApiTool, body: Record<string, unknown> | undefined, userKey: string, requestId: unknown): {body?: string | FormData; headers: Record<string, string>} {
  const headers: Record<string, string> = {};
  if (tool.idempotencyKey) headers['idempotency-key'] = digest(userKey, String(requestId).trim());
  if (!body) return {headers};
  if (tool.files) return {body: formData(body, tool.files), headers};
  headers['content-type'] = 'application/json';
  return {body: JSON.stringify(body), headers};
}

function timedOut(tool: ApiTool): string {
  const check = tool.idempotencyKey ? ' The request may have been received: send it again with the SAME request_id and the same content, which returns what was already created instead of creating another.' : '';
  return JSON.stringify({error: `The One Platform API did not respond in time.${check}`});
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

export async function callApi(tool: ApiTool, args: Record<string, unknown>, credentials: Credentials | undefined, deps: ApiDeps): Promise<CallResult> {
  if (!credentials) throw new MissingCredentials();
  demand(tool, args);
  const prepared = prepare(tool, args);
  const {appKey, userKey} = credentials;
  const payload = encode(tool, prepared.body, userKey, args.request_id);
  const started = Date.now();
  const url = `${deps.apiBase}${prepared.path.replace(/^\/api\/v1/, '')}${prepared.query.size ? `?${prepared.query}` : ''}`;

  const spaceHeaders: Record<string, string> = tool.spaceHeader && typeof args.space_owner_id === 'string' ? {'x-social-space': args.space_owner_id} : {};

  const send = async (method = tool.method, body: string | FormData | null | undefined = payload.body): Promise<CallResult> => {
    const user = await deps.broker.userToken(appKey, userKey);
    if (!user.ok) return {status: user.status, body: user.body, truncated: false};
    const app = await deps.broker.appToken(appKey);
    if (!app.ok) return {status: app.status, body: app.body, truncated: false};
    const headers: Record<string, string> = {...(method === tool.method ? payload.headers : {}), ...spaceHeaders, authorization: `Bearer ${app.token}`, 'x-user-token': user.token, accept: 'application/json'};
    try {
      const response = await deps.fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(deps.timeoutMs ?? (tool.files || (tool.readFirst && method === tool.method) ? UPLOAD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)),
      });
      return {status: response.status, body: await response.text(), truncated: false};
    } catch {
      return {status: 504, body: timedOut(tool), truncated: false};
    }
  };

  // A 401 does not say which token failed (the API's texts carry no code), so
  // the user JWT goes first and the app JWT second; at most three exchanges.
  const exchange = async (method?: string, body?: string | FormData | null): Promise<CallResult> => {
    let answer = await send(method, body);
    if (answer.status !== 401) return answer;
    deps.broker.evictUser(appKey, userKey);
    answer = await send(method, body);
    if (answer.status === 401 && deps.broker.evictApp(appKey)) {
      deps.broker.evictUser(appKey, userKey);
      answer = await send(method, body);
    }
    return answer;
  };

  // A public change whose old value the API does not keep: read it first, and
  // write nothing if it cannot be read.
  let previous: CallResult | undefined;
  if (tool.readFirst) {
    // `null`: a GET carries no body.
    previous = await exchange('GET', null);
    if (previous.status >= 300) return previous;
  }
  const result = await exchange();

  let text = previous ? JSON.stringify({previous: parsed(previous.body), result: parsed(result.body)}) : result.body;
  if (tool.redact.length) {
    try {
      text = JSON.stringify(redact(JSON.parse(text), tool.redact));
    } catch {
      // Not JSON: nothing to redact by key.
    }
  }
  const cut = truncate(text);
  deps.log?.({tool: tool.name, status: result.status, duration_ms: Date.now() - started, ak: digest(appKey).slice(0, 8)});
  return {status: result.status, body: cut.text, truncated: cut.truncated};
}

export {PathRejected, UploadRejected};
