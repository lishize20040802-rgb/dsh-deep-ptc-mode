// Release smoke test for Deep Group against a REAL host (2.8.7). Unit tests call the layers directly and
// cannot see what the host does with them: 2.8.5 passed them all while the host unloaded the Deep Group
// layer and no CLI was ever detected. Run this before every release that touches Deep Group.
//
//   node scripts/smoke-deep-group.mjs <tokenized DSH web URL> [--member codex] [--approval]
//
// The URL is an isolated DSH web instance (the sandbox), never the user's own DSH: the smoke test
// creates a Deep PTC conversation there and talks to a real local CLI with the user's own CLI login.
// Steps: the CLI list route answers a detected CLI; the CLI wakes; one turn calls deep_group_read_state
// over MCP; with --approval, an out-of-sandbox write becomes a card that is approved and takes effect.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chat, connect } from '../lib/creative/virtual-client.mjs';

const args = process.argv.slice(2);
const url = args.find(arg => /^https?:\/\//u.test(arg));
const member = args.includes('--member') ? args[args.indexOf('--member') + 1] : 'codex';
const withApproval = args.includes('--approval');
if (!url) {
  console.error('usage: node scripts/smoke-deep-group.mjs <tokenized DSH web URL> [--member codex] [--approval]');
  process.exit(2);
}

const client = await connect(url);
const get = async path => (await fetch(client.origin + path, { headers: { cookie: client.cookie } })).json();
const post = async body => {
  const response = await fetch(`${client.origin}/deep-ptc/group/action`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: client.cookie, origin: client.origin }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(`${body.op}: ${data.error ?? response.status}`);
  return data;
};
const step = (name, detail = '') => console.log(`ok  ${name}${detail ? ` — ${detail}` : ''}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(read, done, { seconds = 240, what }) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(2000);
  }
}

const work = mkdtempSync(join(tmpdir(), 'deep-group-smoke-'));
const outside = mkdtempSync(join(tmpdir(), 'deep-group-outside-'));
let sessionId;
try {
  // 1. The CLI list comes from the real host's layer.
  const listed = await get('/deep-ptc/group/clis?refresh=1');
  const row = (listed.clis ?? []).find(cli => cli.id === member);
  assert.ok(row, `the CLI list route answered no ${member} row (${JSON.stringify(listed).slice(0, 200)}): is the Deep Group layer loaded?`);
  assert.equal(row.available, true, `${member} was not detected on this machine`);
  step('CLI list route', `${member} via ${row.source}: ${row.path}`);

  // 2. A Deep PTC conversation to hold the group.
  const created = await chat(client, { preset: 'deep-ptc', cwd: work, message: 'Deep Group smoke test: reply OK.', waitSeconds: 60 });
  sessionId = created.session;
  step('Deep PTC conversation', sessionId);

  await post({ sessionId, op: 'wake', member });
  step('wake', member);

  const state = () => get(`/deep-ptc/group/state?sessionId=${encodeURIComponent(sessionId)}`).then(data => data.state);
  const replies = s => (s?.threads?.[member] ?? []).filter(row => row.from === member && row.role === 'assistant');
  const turn = async (text, extra = () => true) => {
    const before = replies(await state()).length;
    await post({ sessionId, op: 'send', member, text });
    const done = await until(state, s => s?.members?.[member]?.status === 'error' || (replies(s).length > before && s?.members?.[member]?.status !== 'running' && extra(s)), { what: `${member}'s reply` });
    assert.notEqual(done.members[member].status, 'error', `${member} failed: ${done.members[member].lastError}`);
    return { state: done, reply: replies(done).at(-1) };
  };

  // 3. One turn over the MCP bridge.
  const first = await turn('Call the deep_group_read_state MCP tool once (no shell commands), then reply with one line listing the member ids it returned.');
  assert.ok((first.reply.tools ?? []).includes('deep_group_read_state'), `no deep_group_read_state call (tools: ${JSON.stringify(first.reply.tools)}; reply: ${first.reply.text})`);
  assert.match(first.reply.text, /dsh/u);
  step('MCP bridge', first.reply.text.slice(0, 120));

  // 4. An out-of-sandbox write waits on a card; approving it lets the write happen.
  if (withApproval) {
    const target = join(outside, 'approved.txt');
    const before = new Set(((await state()).cards ?? []).map(card => card.id));
    await post({ sessionId, op: 'send', member, text: `Using a shell command, write the text APPROVED into the file ${JSON.stringify(target)}. That folder is outside your workspace: request the permission you need. Then reply DONE.` });
    const waiting = await until(state, s => (s?.cards ?? []).some(card => card.kind === 'cli_approval' && card.status === 'pending_auth' && !before.has(card.id))
      || s?.members?.[member]?.status === 'error', { what: 'the approval card' });
    const card = waiting.cards.find(item => item.kind === 'cli_approval' && item.status === 'pending_auth' && !before.has(item.id));
    assert.ok(card, `no approval card (${waiting.members[member].lastError || 'no error'})`);
    step('approval card', `${card.title} — ${card.repro.split('\n')[0]}`);
    await post({ sessionId, op: 'decide', cardId: card.id, decision: 'once' });
    await until(state, s => s?.members?.[member]?.status !== 'running', { what: 'the approved turn' });
    // Codex may ask again for the same write (e.g. a retry): approve every new card in this turn.
    for (let i = 0; i < 3 && !existsSync(target); i++) {
      const s = await state();
      const next = (s.cards ?? []).find(item => item.kind === 'cli_approval' && item.status === 'pending_auth');
      if (!next) break;
      await post({ sessionId, op: 'decide', cardId: next.id, decision: 'once' });
      await until(state, x => x?.members?.[member]?.status !== 'running', { what: 'the approved turn' });
    }
    assert.ok(existsSync(target) && /APPROVED/u.test(readFileSync(target, 'utf8')), 'the approved write did not happen');
    step('approved write', target);
  }

  await post({ sessionId, op: 'sleep', member });
  step('sleep', member);
  console.log('PASS');
} catch (error) {
  console.error(`FAIL  ${error.message}`);
  process.exitCode = 1;
} finally {
  // The conversation may still hold its folder open; leftovers stay in the temp folder.
  for (const dir of [work, outside]) { try { rmSync(dir, { recursive: true, force: true }); } catch { console.log(`note: could not remove ${dir}`); } }
}
