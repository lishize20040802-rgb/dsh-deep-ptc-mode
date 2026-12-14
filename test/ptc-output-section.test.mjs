import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerOutputSection, rootOptions } from '../lib/tools/ptc-root.mjs';

const EXPECTED = [
  '## Keep run_code output compact',
  '',
  '- Read freely inside the sandbox, but reduce raw data in JS before calling `inspect(...)`. Keep full `tools.read` bodies, shell `stdout.text`, CSVs, diffs, and multi-file loops in variables; inspect counts, anomalies, or targeted slices instead of dumping whole files or per-item OK logs.',
  '- Target <= 4,000 chars (~100 lines) per `run_code` output. For large files or tables, inspect structure first (line count, headers, match line numbers, short sample), then slice only the needed range.',
  '- For long unstructured docs that require reading rather than filtering, delegate to a subagent (when available) to return a concise summary instead of printing the full text.',
  '- For local changes to an existing file, use `tools.edit` instead of rewriting the whole file with `tools.write`.',
].join('\n');

function sectionContext() {
  const rows = [];
  const ctx = {
    systemPrompt: {
      getSectionOrder: name => {
        assert.equal(name, 'TOOLS_SDK');
        return 5000;
      },
      section: row => {
        rows.push(row);
        return () => {};
      },
    },
    effect: fn => fn(),
  };
  return { ctx, rows };
}

test('the PTC output section is static and follows tools:sdk', () => {
  const { ctx, rows } = sectionContext();
  registerOutputSection(ctx);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.name, 'deep-ptc:ptc-output');
  assert.equal(row.order, 5001);
  assert.equal(row.interpolate, false);
  assert.equal(row.text, EXPECTED);
  assert.ok(!row.text.startsWith('\n') && !row.text.endsWith('\n'), 'no extra blank lines');
});

test('the PTC root never sends a custom run_code description', () => {
  const options = rootOptions({ maxSubCallsPerMinute: 10 });
  assert.deepEqual(Object.keys(options).sort(), ['config', 'host', 'name']);
  assert.equal(options.name, 'run_code');
  assert.equal(options.host, 'bound');
  assert.equal(Object.hasOwn(options, 'description'), false);
});

test('the recorded contract carries the section at 5001', () => {
  const contract = JSON.parse(readFileSync(new URL('../scripts/snapshots/contract.json', import.meta.url), 'utf8'));
  const section = contract.sections.find(row => row.name === 'deep-ptc:ptc-output');
  assert.ok(section, 'the contract records the new section');
  assert.equal(section.order, 5001);
  assert.equal(section.interpolate, false);
  assert.equal(section.owner, 'ptc-root');
});