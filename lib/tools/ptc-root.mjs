// Mount the official PTC registry and retain its public binding view for this root's lifetime.
// The same program definition can be wrapped by the execution-host registry (origin chain).
import { importHost } from '../core/host.mjs';
import { rememberRoot } from './bindings.mjs';
import { delegatedRegistry } from '../interaction/subagent-sandbox.mjs';

export const name = 'deep-ptc-program-registry';
export const inject = ['tools', 'systemPrompt', 'ptcRuntime'];

const PTC_OUTPUT_SECTION = 'deep-ptc:ptc-output';
const PTC_OUTPUT_TEXT = [
  '## Keep run_code output compact',
  '',
  '- Read freely inside the sandbox, but reduce raw data in JS before calling `inspect(...)`. Keep full `tools.read` bodies, shell `stdout.text`, CSVs, diffs, and multi-file loops in variables; inspect counts, anomalies, or targeted slices instead of dumping whole files or per-item OK logs.',
  '- Target <= 4,000 chars (~100 lines) per `run_code` output. For large files or tables, inspect structure first (line count, headers, match line numbers, short sample), then slice only the needed range.',
  '- For long unstructured docs that require reading rather than filtering, delegate to a subagent (when available) to return a concise summary instead of printing the full text.',
  '- For local changes to an existing file, use `tools.edit` instead of rewriting the whole file with `tools.write`.',
].join('\n');

/** Registry options; no custom description, so the host's program-format flavor stays authoritative. */
export function rootOptions(config) {
  return { name: 'run_code', host: 'bound', config };
}

/** Register the static PTC output guidance immediately after tools:sdk. */
export function registerOutputSection(ctx) {
  return ctx.effect(() => ctx.systemPrompt.section({
    name: PTC_OUTPUT_SECTION,
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') + 1,
    interpolate: false,
    text: PTC_OUTPUT_TEXT,
  }), 'Deep PTC: PTC output guidance');
}

export async function apply(ctx, config) {
  const { PtcToolRegistry } = await importHost('@deepseek-ai/dsh-tool-registry-ptc');
  const Registry = delegatedRegistry(PtcToolRegistry);
  const root = new Registry(ctx, rootOptions(config));
  ctx.effect(() => rememberRoot(root), 'Deep PTC: program bindings');
  root.mountRoot();
  registerOutputSection(ctx);
}
