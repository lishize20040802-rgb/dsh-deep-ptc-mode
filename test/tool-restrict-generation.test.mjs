// Step 0 gate: generation-level `ctx.tools.restrict({ deny })` on a real host composition.
//
// A restriction mounted inside one preset generation must remove sibling-row tools and global-layer
// tools from that Agent view's bindings and from `tools:sdk`; `tools.execute()` must refuse a denied
// tool; and a generation leased before the change must keep its tools.
//
// The probe boots the installed official dsh-base and ptc preset in its own process, so the host's
// timers cannot keep the test runner alive. It runs only when PTC_RUNTIME_MODULES points at the host's
// node_modules; `npm test` on a machine without the host runtime skips it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const modules = process.env.PTC_RUNTIME_MODULES;
const probe = fileURLToPath(new URL('./fixtures/restrict-generation-probe.mjs', import.meta.url));

test('a generation restriction hides sibling and global tools from that Agent view only', {
  skip: modules === undefined ? 'set PTC_RUNTIME_MODULES to the host node_modules directory' : false,
  timeout: 180_000,
}, () => {
  let output;
  try {
    output = execFileSync(process.execPath, [probe], {
      env: { ...process.env, PTC_RUNTIME_MODULES: modules },
      encoding: 'utf8',
      timeout: 150_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    assert.fail(`host probe failed: ${error.stderr ?? error.message}`);
  }
  const line = output.split('\n').find(candidate => candidate.startsWith('PROBE_JSON '));
  assert.ok(line, 'the probe prints its measurements');
  const report = JSON.parse(line.slice('PROBE_JSON '.length));

  const oldNames = new Set(report.oldNames);
  const nextNames = new Set(report.nextNames);
  assert.ok(oldNames.has('web_fetch'), 'the sibling official row registers web_fetch');
  assert.ok(oldNames.has('profile_probe'), 'the global-layer probe tool is visible');
  assert.ok(oldNames.has('read'), 'the file row registers read');
  assert.match(report.oldSdk, /\bweb_fetch\b/u, 'tools:sdk lists the sibling official tool');
  assert.match(report.oldSdk, /\bprofile_probe\b/u, 'tools:sdk lists the global tool');
  assert.match(report.oldSdk, /\bread\b/u, 'tools:sdk lists the untouched file tool');

  assert.ok(!nextNames.has('web_fetch'), 'the sibling official tool disappears from the new Agent view');
  assert.ok(!nextNames.has('profile_probe'), 'the global tool disappears from the new Agent view');
  assert.doesNotMatch(report.nextSdk, /\bweb_fetch\b/u, 'tools:sdk drops the denied official tool');
  assert.doesNotMatch(report.nextSdk, /\bprofile_probe\b/u, 'tools:sdk drops the denied global tool');
  assert.ok(nextNames.has('read'), 'an un-denied tool in another row stays visible');
  assert.match(report.nextSdk, /\bread\b/u, 'tools:sdk keeps the un-denied tool');

  assert.equal(report.refused?.isError, true, 'tools.execute refuses the denied tool');
  assert.match(JSON.stringify(report.refused), /UNKNOWN_TOOL/u);

  assert.deepEqual(report.oldAfter.names, report.oldNames, 'the old generation keeps its bindings');
  assert.equal(report.oldAfter.sdk, report.oldSdk, 'the old generation keeps its rendered SDK');

  assert.equal(report.unscopedHasProfileProbe, true, 'the unscoped view still lists the global tool');
  assert.equal(report.generationOwnHasRead, true, 'the generation view lists its direct registrations');
});