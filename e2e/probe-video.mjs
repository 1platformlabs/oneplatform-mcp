#!/usr/bin/env node
/**
 * A video from a file to a published post, through the real binary and the local bench:
 * createSocialMediaUpload → one `curl` per part, as the tool's note says → completeSocialMediaUpload →
 * createSocialPost. The bench is the one of 1platform-api (`seed_youtube.py` + `seed_social_keys.py` +
 * `run_bench_api_youtube.py`, real S3-compatible store).
 *
 *   BENCH_UNDICI=… BENCH_API=http://127.0.0.1:8610 node e2e/probe-video.mjs <keys.json> <account_id> <video.mp4>
 *
 * Exit 1 if an assertion fails; against origin/main of either repository it must fail.
 */
import {execFileSync} from 'node:child_process';
import {readFileSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const [keysFile, account, file] = process.argv.slice(2);
const keys = JSON.parse(readFileSync(keysFile, 'utf8'));
const ROOT = process.env.MCP_ROOT ?? new URL('../', import.meta.url).pathname;
const HERE = new URL('./', import.meta.url).pathname;
const size = statSync(file).size;
let failed = 0;
const check = (name, ok, detail = '') => { if (!ok) failed += 1; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` -> ${String(detail).slice(0, 300)}`}`); };

async function session(who) {
  const client = new Client({name: 'video-probe', version: '0'});
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', join(HERE, 'bench-fetch.mjs'), join(ROOT, 'dist/cli.js')], stderr: 'ignore',
    env: {PATH: process.env.PATH, BENCH_UNDICI: process.env.BENCH_UNDICI, BENCH_FETCH_MAP: JSON.stringify({'https://api-qa.1platform.pro': process.env.BENCH_API}),
      ONEPLATFORM_APP_KEY: keys[who].app_key, ONEPLATFORM_USER_KEY: keys[who].user_key},
  }));
  const call = async (name, args) => {
    const r = await client.callTool({name, arguments: args});
    const text = r.content?.[0]?.text ?? '';
    let body = {};
    try { body = JSON.parse(text.slice(text.indexOf('{'))); } catch { /* not JSON */ }
    return {error: r.isError === true, text, data: body.data ?? {}};
  };
  return {client, call};
}

const sendPart = (p, partBytes) => execFileSync('bash', ['-c',
  'tail -c +"$OFFSET" "$FILE" | head -c "$BYTES" > "$TMP" && curl -fsS -o /dev/null -w "%{http_code}" -T "$TMP" -H "Expect:" "$URL"; rc=$?; rm -f "$TMP"; exit $rc'],
{encoding: 'utf8', env: {PATH: process.env.PATH, FILE: file, URL: p.url, BYTES: String(p.bytes), OFFSET: String((p.part - 1) * partBytes + 1), TMP: join(process.env.TMPDIR ?? '/tmp', `mcp-part-${process.pid}-${p.part}`)}});

const {client, call} = await session('owner');
const names = (await client.listTools()).tools.map((t) => t.name);
check('the three tools are offered', ['createSocialMediaUpload', 'completeSocialMediaUpload', 'abortSocialMediaUpload'].every((n) => names.includes(n)));
const up = (await call('createSocialMediaUpload', {bytes: size, filename: 'video.mp4', send_to: 'storage'}));
check('one address per part', up.data.part_urls?.length === up.data.parts && up.data.parts > 1, up.text);
if (up.data.part_urls) {
  const upload_id = up.data.upload_id;
  const [last, ...rest] = [...up.data.part_urls].reverse();
  check('each part goes with the command of the note', rest.every((p) => sendPart(p, up.data.part_bytes) === '200'));
  const early = await call('completeSocialMediaUpload', {upload_id});
  check('before the last part it says which one is missing', early.error && JSON.stringify(early.data.missing) === `[${last.part}]`, early.text);
  const stranger = await session('client_a');
  const theirs = await stranger.call('completeSocialMediaUpload', {upload_id});
  check('another person of the panel cannot finish it', theirs.error && /404/.test(theirs.text), theirs.text);
  await stranger.client.close();
  sendPart(last, up.data.part_bytes);
  const done = await call('completeSocialMediaUpload', {upload_id});
  check('the video is ready, with its measures', !done.error && done.data.id === upload_id && done.data.width > 0, done.text);
  const post = await call('createSocialPost', {request_id: `video-${upload_id}`, account_ids: [account], media_ids: [done.data.id], text: 'From the MCP',
    network_options: {youtube: {title: 'From the MCP', privacy: 'unlisted', made_for_kids: false, contains_synthetic_media: true}}});
  check('a post takes it, with both declarations', !post.error && post.data.media?.[0]?.id === done.data.id, post.text);
  const other = (await call('createSocialMediaUpload', {bytes: size, send_to: 'storage'})).data;
  const gone = await call('abortSocialMediaUpload', {upload_id: other.upload_id});
  let refused = false;
  try { sendPart(other.part_urls[0], other.part_bytes); } catch { refused = true; }
  check('a cancelled upload takes no more parts', !gone.error && refused, gone.text);
}
await client.close();
console.log(failed ? `${failed} FAIL` : 'ALL PASS');
process.exit(failed ? 1 : 0);
