#!/usr/bin/env node
/**
 * Goals with their own columns (oneplatform-mcp#90) against the local bench: the real binary over stdio and a
 * real API, with two workspaces. In each one `a` is an administrator and `b` a member.
 *
 *   BENCH_UNDICI=… BENCH_API=http://127.0.0.1:8890 node e2e/probe-prospecting.mjs <fixture.json>
 *
 * Exits with 1 if an assertion fails. On main the tools do not exist, so it fails at the first one (control).
 */
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const fx = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const ROOT = new URL('../', import.meta.url).pathname;
let failed = 0;
const check = (id, ok, detail = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${ok ? '' : ` — ${String(detail).slice(0, 400)}`}`);
};

async function session(space, user) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', join(ROOT, 'e2e/bench-fetch.mjs'), process.env.MCP_CLI ?? join(ROOT, 'dist/cli.js')],
    env: {
      PATH: process.env.PATH, BENCH_UNDICI: process.env.BENCH_UNDICI,
      BENCH_FETCH_MAP: JSON.stringify({'https://api-qa.1platform.pro': process.env.BENCH_API}),
      ONEPLATFORM_APP_KEY: fx[space].ak, ONEPLATFORM_USER_KEY: fx[space].users[user].sk,
    },
  });
  const client = new Client({name: 'probe-prospecting', version: '0'});
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({name, arguments: args}).catch((e) => ({isError: true, content: [{text: String(e)}]}));
    const text = r.content?.map((c) => c.text).join('\n') ?? '';
    let data;
    try { data = JSON.parse(text.slice(text.indexOf('{'))).data; } catch { /* not JSON */ }
    return {ok: r.isError !== true, text, data};
  };
  return {call, client};
}

const admin = await session('1', 'a');
const member = await session('1', 'b');
const other = await session('2', 'a');
const {tools} = await admin.client.listTools();
check('the measurements are not a tool', !tools.some((t) => t.name === 'saveProspectingRecordMeasurements'));

const type = await admin.call('createProspectingGoalType', {template: 'search_opportunities', name: 'Searches'});
check('creates a goal type', type.ok && type.data?.id, type.text);
const renamed = await admin.call('updateProspectingGoalType', {type_id: type.data?.id, rev: type.data?.rev, name: 'New sites'});
check('renames it', renamed.ok && renamed.data?.name === 'New sites', renamed.text);
const types = await admin.call('listProspectingGoalTypes');
check('lists it', types.ok && types.data?.items.some((t) => t.name === 'New sites'), types.text);
const goal = await admin.call('createProspectingTrackedGoal', {name: 'Searches to win', type_id: type.data?.id});
check('creates the goal', goal.ok && goal.data?.id, goal.text);
const goal_id = goal.data?.id;

const made = await admin.call('createProspectingRecord', {goal_id, title: 'epubera', contact: 'Ana 5555-1234', next_step: 'Buy it'});
check('adds a card', made.ok && made.data?.created === true, made.text);
check('without giving its contact back', !made.text.includes('5555'), made.text);
const again = await admin.call('createProspectingRecord', {goal_id, title: 'epubera'});
check('adding it again returns the same card', again.data?.created === false && again.data?.record.id === made.data?.record.id, again.text);
const bulk = await admin.call('importProspectingRecords', {goal_id, rows: [{title: 'one'}, {title: 'two'}, {title: 'one'}, {company: 'x'}]});
check('imports: 2 created, 1 repeated, 1 without title', bulk.data?.created === 2 && bulk.data?.skipped === 1 && bulk.data?.rejected.length === 1, bulk.text);

const record_id = made.data?.record.id;
const edit = await admin.call('updateProspectingRecord', {record_id, rev: made.data?.record.rev, notes: 'free domain'});
check('edits the card', edit.ok && edit.data?.notes === 'free domain' && !edit.text.includes('5555'), edit.text);
const stale = await admin.call('updateProspectingRecord', {record_id, rev: made.data?.record.rev, notes: 'old'});
check('an old revision writes nothing', !stale.ok && stale.text.includes('prospecting_record_changed'), stale.text);
const move = await admin.call('moveProspectingRecord', {record_id, from: 'detected', to: 'published'});
check('moves the card', move.ok && move.data?.stage === 'published' && !move.text.includes('5555'), move.text);
const late = await admin.call('moveProspectingRecord', {record_id, from: 'detected', to: 'won'});
check('a move from a column it already left is refused', !late.ok && late.text.includes('prospecting_record_changed'), late.text);

for (const [name, args] of [['getProspectingTrackingBoard', {goal_id}], ['listProspectingRecords', {goal_id}], ['getProspectingRecord', {record_id}]]) {
  const r = await admin.call(name, args);
  check(`${name}: shows the card, not its contact`, r.ok && r.text.includes('epubera') && !r.text.includes('5555'), r.text);
  const m = await member.call(name, args);
  check(`${name}: a member reads it too`, m.ok && m.text.includes('epubera') && !m.text.includes('5555'), m.text);
  const o = await other.call(name, args);
  check(`${name}: another workspace gets 404`, !o.ok && o.text.includes('404') && !o.text.includes('epubera'), o.text);
}
const denied = await member.call('createProspectingRecord', {goal_id, title: 'from a member'});
check('a member cannot add to a goal that is not theirs', !denied.ok && denied.text.includes('403'), denied.text);
const crossMove = await other.call('moveProspectingRecord', {record_id, from: 'published', to: 'won'});
check('another workspace cannot move it', !crossMove.ok && crossMove.text.includes('404'), crossMove.text);
const crossGoal = await other.call('createProspectingRecord', {goal_id, title: 'intruder'});
check('another workspace cannot add to it', !crossGoal.ok && crossGoal.text.includes('404'), crossGoal.text);
const last = await admin.call('getProspectingRecord', {record_id});
check('after all that the card is where it was left', last.data?.stage === 'published' && last.data?.notes === 'free domain', last.text);

await Promise.all([admin, member, other].map((s) => s.client.close()));
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
