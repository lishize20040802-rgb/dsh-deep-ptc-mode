// The tool manager's read-only discovery route: /deep-ptc/tools/list.
//
// Nothing here writes configuration. The page writes the two lists through the settings form; this
// route only answers what the current host composes:
//   - official preset rows, with the tools each module declares and the descriptions the live
//     generation gives them;
//   - third-party plugin tools and MCP server tools from the unscoped registry, which survives a
//     generation's restrictions;
//   - the current disabled lists, for a first paint before the form subscription is ready.
import { loadCurrentPreset } from '../preset/upstream.mjs';
import { resolveEnvironment, walkRows } from '../preset/model.mjs';
import { settingsOf } from '../core/settings.mjs';
import { isDeepPtcSession } from '../core/session-preset.mjs';
import { toolDirectory } from './official-names.mjs';
import { bindingsOf } from './bindings.mjs';
import { sendJson as json } from '../core/http-json.mjs';

export const PREFIX = '/deep-ptc/tools';

/** Rows that register no tool of their own, or that the page never lists. */
const EXCLUDED_ROWS = new Set([
  'persona', 'agent-instructions', 'time-context', 'skill-filesystem', 'command-goal',
  'compaction-basic', 'command-compact', 'tool-result-pruner', 'workflow-ptc',
  'tool-registry-ptc', 'tool-skill', 'tool-workflow', 'tool-plugin-market',
]);
const SHELL_ROWS = new Set(['tool-bash', 'tool-pwsh']);
const CORE_ROWS = new Set(['tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh', 'tool-jobs']);
/** Rows whose module owns an independent prompt section, so a partial hide leaves text behind. */
const SECTION_ROWS = new Set(['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-goal', 'tool-web', 'plan-mode']);

/** Deep PTC's own tools never appear on this page. */
export const OWN_TOOLS = new Set([
  'ui_card', 'project_cards', 'task', 'ask_user', 'answer_subagent', 'skill',
  'deep_ptc_tools', 'deep_group', 'virtual_dsh', 'run_code',
]);

/** The current platform shell row id for the selected environment. */
export function shellRowFor(environment, platform = process.platform) {
  let resolved;
  try { resolved = resolveEnvironment(environment, platform); }
  catch { resolved = resolveEnvironment('auto', platform); }
  return resolved === 'powershell' ? 'tool-pwsh' : 'tool-bash';
}

function localized(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  return value.zh ?? value.en ?? Object.values(value).find(entry => typeof entry === 'string') ?? '';
}

/** One line for a switch row; official descriptions are instructions, not UI copy. */
function shortText(value, limit = 160) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\s+/gu, ' ').trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。 '), cut.lastIndexOf('; '), cut.lastIndexOf('； '));
  return (end > 60 ? cut.slice(0, end + 1) : cut).trimEnd() + '…';
}

function rowNames(row, scan, attachments) {
  const names = new Set(scan(row.name));
  const config = row.config ?? {};
  // A configured toolName is the real name; the source also names a default the row may not use.
  if (typeof config.toolName === 'string') {
    names.clear();
    names.add(config.toolName);
    // Model discovery registers a second tool beside the configured name.
    if (config.modelDiscovery === true) names.add('list_subagent_models');
  }
  if (config.interrupt === false) names.delete('interrupt_agent');
  if (config.modelDiscovery !== true) names.delete('list_subagent_models');
  if (attachments !== true) names.delete('read_image');
  return [...names].sort();
}

/**
 * Build the page's groups from already-read inputs. Pure, so a test can drive it without a host.
 * @param rows - Flat official preset rows in composition order.
 * @param definitions - Live generation bindings, used for descriptions and to verify names.
 * @param allTools - Unscoped registry definitions (third-party and MCP tools survive restrictions).
 * @param metadata - `entryId -> PluginLocalizedMeta` from the host plugin inventory.
 * @param entries - Host plugin inventory entries, for third-party display names.
 * @param statuses - `mcpManager.list()` rows, for server state.
 */
export function buildToolInventory({
  rows, definitions = [], allTools = [], metadata = new Map(), entries = [], statuses = [],
  scan = () => [], providerOf = () => 'profile', shellRowId = 'tool-pwsh', disabledToolRows = [], disabledTools = [],
  attachments = false, questions = true, tasks = true,
}) {
  const disabledRows = new Set(disabledToolRows);
  const allOfficialNames = new Set();
  for (const row of rows) for (const name of rowNames(row, scan, attachments)) allOfficialNames.add(name);

  const descriptionOf = new Map(definitions.map(tool => [tool.name, tool.description]));
  const official = [];
  for (const row of rows) {
    if (typeof row.id !== 'string' || EXCLUDED_ROWS.has(row.id)) continue;
    if (row.disabled === true) continue;
    if (SHELL_ROWS.has(row.id) && row.id !== shellRowId) continue;
    if (row.id === 'tool-ask-user' && questions) continue;
    if (row.id === 'tool-goal' && tasks) continue;
    const names = rowNames(row, scan, attachments);
    const meta = metadata.get(row.id);
    official.push({
      id: row.id,
      module: row.name,
      title: localized(meta?.title) || row.id,
      description: shortText(localized(meta?.description), 220),
      core: CORE_ROWS.has(row.id),
      disabled: disabledRows.has(row.id),
      promptHint: SECTION_ROWS.has(row.id) && names.length > 1,
      tools: names.map(name => ({ name, description: shortText(descriptionOf.get(name)) })),
    });
  }

  const entryMeta = new Map(entries.filter(entry => entry?.meta).map(entry => [entry.moduleName, entry.meta]));
  const thirdParty = new Map();
  for (const tool of allTools) {
    const name = tool.name;
    if (typeof name !== 'string' || OWN_TOOLS.has(name) || allOfficialNames.has(name)) continue;
    if (name.startsWith('mcp__')) continue;
    const provider = providerOf(name) || 'profile';
    if (!thirdParty.has(provider)) {
      thirdParty.set(provider, { id: 'plugin:' + provider, provider, title: localized(entryMeta.get(provider)?.title) || provider,
        description: shortText(localized(entryMeta.get(provider)?.description), 220), tools: [] });
    }
    thirdParty.get(provider).tools.push({ name, description: shortText(tool.description) });
  }

  const servers = new Map(statuses.map(row => [row.name, row.status?.state ?? 'unknown']));
  const mcp = new Map();
  for (const tool of allTools) {
    const match = typeof tool.name === 'string' ? /^mcp__([A-Za-z0-9_-]{1,32})__(.+)$/u.exec(tool.name) : null;
    if (match === null) continue;
    const server = match[1];
    if (!mcp.has(server)) mcp.set(server, { id: 'mcp:' + server, server, title: server,
      status: servers.get(server) ?? 'unknown', onDemand: false, tools: [] });
    mcp.get(server).tools.push({ name: tool.name, raw: match[2], description: shortText(tool.description) });
  }
  for (const group of mcp.values()) {
    // An on-demand server exposes only its loader globally; loaded tools live in an Agent's own layer,
    // where a generation restriction cannot mask them.
    if (group.tools.some(tool => tool.raw === 'load_tools')) {
      group.onDemand = true;
      group.tools = group.tools.filter(tool => tool.raw === 'load_tools');
    }
    group.tools.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  }

  const byTitle = (left, right) => left.title.localeCompare(right.title);
  return {
    official,
    thirdParty: [...thirdParty.values()].sort(byTitle),
    mcp: [...mcp.values()].sort((left, right) => left.server.localeCompare(right.server)),
    state: { disabledToolRows: [...disabledToolRows].sort(), disabledTools: [...disabledTools].sort() },
  };
}

/** Read every input the builder needs from the running host, without touching MCP connections. */
export async function readToolInventory(ctx, settings = {}) {
  const presets = ctx.get?.('agentPresets');
  const official = await loadCurrentPreset(presets);
  const rows = [];
  walkRows(official.preset.plugins, row => { if (row.group !== true) rows.push(row); });
  const platform = settings.hostPlatform ?? process.platform;
  const shellRowId = shellRowFor(settings.environment ?? 'auto', platform);

  const directory = toolDirectory(() => ctx.get?.('loader'), { modules: [], base: ctx.baseUrl });
  const scan = module => {
    try { return [...directory.namesOf(module)]; } catch { return []; }
  };
  const tools = ctx.get?.('tools');
  const definitions = [];
  let lease;
  try {
    // A live conversation sees tools its generation includes per Agent (the web tools); without one,
    // the generation view still describes every direct registration.
    const agents = ctx.get?.('agents');
    const live = typeof agents?.list === 'function'
      ? agents.list().find(candidate => candidate?.session && isDeepPtcSession(ctx, candidate.session))
      : undefined;
    const scope = live ?? (presets !== undefined ? (lease = await presets.acquireScope('deep-ptc')).key : undefined);
    if (tools !== undefined && scope !== undefined) definitions.push(...bindingsOf(tools, scope));
  } catch { /* not published yet: names come from the source scan */ }
  finally { if (lease !== undefined) await lease[Symbol.asyncDispose](); }

  const inventory = await ctx.get?.('pluginInventory')?.list?.();
  const group = inventory?.agentPresets?.find(candidate => candidate.id === 'ptc')
    ?? inventory?.agentPresets?.find(candidate => candidate.id === 'deep-ptc');
  const metadata = new Map((group?.rows ?? []).filter(row => row.entryId && row.meta).map(row => [row.entryId, row.meta]));
  let statuses = [];
  try { statuses = ctx.get?.('mcpManager')?.list?.() ?? []; } catch { statuses = []; }

  return buildToolInventory({
    rows,
    definitions,
    allTools: tools?.getAll?.() ?? [],
    metadata,
    entries: inventory?.entries ?? [],
    statuses,
    scan,
    providerOf: name => directory.providerOf(name) ?? 'profile',
    shellRowId,
    disabledToolRows: settings.disabledToolRows ?? [],
    disabledTools: settings.disabledTools ?? [],
    attachments: ctx.get?.('attachments') !== undefined,
    questions: settings.questionCards !== false,
    tasks: settings.taskSystem !== false,
  });
}

async function serve(ctx, config, req, res, url) {
  const path = url.pathname.slice(PREFIX.length) || '/';
  if (req.method !== 'GET' || path !== '/list') return json(res, 404, { error: 'not found' });
  const settings = settingsOf(ctx, config);
  return json(res, 200, await readToolInventory(ctx, settings));
}

export function installToolRoutes(ctx, config, { logger = ctx.logger } = {}) {
  const server = ctx.get?.('webServer');
  if (typeof server?.register !== 'function') return () => {};
  const handler = (req, res) => {
    serve(ctx, config, req, res, new URL(req.url ?? '/', 'http://localhost')).catch(error => {
      logger?.warn?.('Deep PTC: tool route failed (%s)', error.message);
      if (!res.headersSent) json(res, 500, { error: 'tool route failed' });
      else res.destroy();
    });
  };
  return server.register({ kind: 'prefix', path: PREFIX, handler });
}