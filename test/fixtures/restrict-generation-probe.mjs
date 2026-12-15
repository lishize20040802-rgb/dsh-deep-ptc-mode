// Real-host probe for test/tool-restrict-generation.test.mjs. Runs in its own process so the host's
// timers and services never keep the test runner alive. Prints one marker line with the measurements.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const modules = process.env.PTC_RUNTIME_MODULES;
if (!modules) throw new Error('PTC_RUNTIME_MODULES is not set');
const fixture = name => pathToFileURL(path.join(import.meta.dirname, name)).href;

const from = createRequire(path.join(modules, 'package.json'));
const yaml = from('js-yaml');
const JsExpr = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar', resolve: data => typeof data === 'string', construct: data => ({ __jsExpr: data }),
});
const schema = yaml.JSON_SCHEMA.extend(JsExpr);
const declared = file => yaml.load(readFileSync(path.join(modules, file), 'utf8'), { schema });
const parentURL = pathToFileURL(path.join(modules, '__tool_probe__.mjs')).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return next(specifier, { ...context, parentURL });
    return next(specifier, context);
  },
});
const load = name => import(pathToFileURL(from.resolve(name)).href);

const home = mkdtempSync(path.join(tmpdir(), 'deep-ptc-restrict-probe-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.DSH_HOME = path.join(home, '.dsh');
const config = path.join(home, 'cordis.yml');
writeFileSync(config, '[]\n');

const base = declared('@deepseek-ai/dsh-base/cordis.patch.yml');
const official = declared('@deepseek-ai/dsh-web-app/presets/ptc.patch.yml');
const presetRow = official.flatMap(patch => patch.insert ?? []).find(row => row.id === 'preset-ptc');
if (!presetRow?.config?.plugins) throw new Error('the installed ptc preset declares no rows');
const officialPlugins = presetRow.config.plugins;

// A preset registered from code has no declaring document, so its `!!js` skill directory cannot
// resolve. Pin the installed path; every other row keeps its official declaration.
const skillsDir = path.join(path.dirname(from.resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills');
const prepare = rows => {
  for (const row of rows) {
    if (row.id === 'skill-filesystem' && row.config) row.config = { ...row.config, customSkillDirs: [skillsDir] };
    if (Array.isArray(row.config)) prepare(row.config);
  }
  return rows;
};

const { boot } = await load('@deepseek-ai/dsh-app-boot');
const ctx = await boot('dsh', config, [
  ...base,
  { insert: [{ id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'ptc-probe' } }] },
  { insert: [{ id: 'global-probe', name: fixture('global-probe.mjs') }] },
], async host => { host.loader.internal = undefined; }, parentURL);
await ctx.get('loader')?.await();
const presets = ctx.get('agentPresets');
const { ToolStep } = await load('@deepseek-ai/dsh-tools/pipeline');

const definition = deny => ({
  id: 'ptc-probe', order: 3,
  plugins: prepare([...structuredClone(officialPlugins), { id: 'restrict-probe', name: fixture('restrict-row.mjs'), config: { deny } }]),
});
const makeAgent = async id => {
  const created = await ctx.agents.create({
    sessionId: id,
    meta: { cwd: home, agentPreset: 'ptc-probe' },
    setup: async agentCtx => { await presets.mount(agentCtx, 'ptc-probe'); },
  });
  return created.agent;
};
const names = agent => [...new Set(ctx.tools.selectBaseRoot(agent).bindings(agent).map(tool => tool.name))].sort();
const sdk = async agent => {
  const assembly = await ctx.systemPrompt.assemble({
    agent, scope: agent, toolStep: ToolStep.capture(ctx.tools, agent), signal: AbortSignal.timeout(30_000),
  });
  return assembly.sections.find(section => section.name === 'tools:sdk')?.text ?? '';
};

const release1 = await presets.register(definition([]));
const old = await makeAgent('restrict-probe-old');
const oldNames = names(old);
const oldSdk = await sdk(old);

await release1();
await presets.register(definition(['web_fetch', 'profile_probe']));
const next = await makeAgent('restrict-probe-next');
const nextNames = names(next);
const nextSdk = await sdk(next);
const refused = await ctx.tools.execute({
  agent: next,
  signal: AbortSignal.timeout(30_000),
  calls: [{ type: 'tool-call', id: 'deny-probe', name: 'web_fetch', arguments: '{"url":"https://example.invalid"}' }],
});
const oldAfter = { names: names(old), sdk: await sdk(old) };
const unscoped = [...new Set(ctx.tools.getAll().map(tool => tool.name))];
const lease = await presets.acquireScope('ptc-probe');
const generationOwn = [...new Set(ctx.tools.selectBaseRoot(lease.key).bindings(lease.key).map(tool => tool.name))];
await lease[Symbol.asyncDispose]();

process.stdout.write('PROBE_JSON ' + JSON.stringify({
  oldNames, oldSdk, oldAfter, nextNames, nextSdk,
  refused: refused.results[0]?.result ?? null,
  unscopedHasProfileProbe: unscoped.includes('profile_probe'),
  generationOwnHasRead: generationOwn.includes('read'),
}) + '\n');
rmSync(home, { recursive: true, force: true });
process.exit(0);