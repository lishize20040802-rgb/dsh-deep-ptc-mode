import z from '@deepseek-ai/schemastery';
import { environmentText } from './model.mjs';
export const name = 'deep-ptc-execution-instructions';
export const CARD_SHELL_SERVICE = 'deepPtcCardShell';
export const inject = ['systemPrompt'];
export const Config = z.object({
  environment: z.union(['wsl', 'powershell', 'zsh', 'bash']).required(),
  wslDistribution: z.string().default(''),
  shellNote: z.string().default(''),
  // The shell tool row is disabled (disabledShellTools, #23); tell the model which tool to use.
  shellToolHidden: z.boolean().default(false),
  // SSH guidance for this environment (lib/ssh.mjs); empty omits the section.
  ssh: z.string().default(''),
});
// With the host's execution environments (the experimental environment bundle) the user can run a
// conversation's tools on another host. The host's own runtime context names it; the local shell and
// SSH guidance step aside while one is selected.
const REMOTE = 'Your tool calls run on the execution environment the user selected (the runtime context names it), not on this machine: the local shell notes do not apply there. Check the remote system and shell before relying on either.';
const remote = (ctx, agent) => { try { return ctx.get('toolEnvironments')?.selectionOf?.(agent?.session) !== undefined; } catch { return false; } };

export function apply(ctx, config) {
  const shell = config.environment === 'powershell' ? 'pwsh' : config.environment === 'zsh' ? 'zsh' : 'bash';
  ctx.provide(CARD_SHELL_SERVICE, { name: shell, disabled: config.shellToolHidden });
  const local = environmentText(config.environment, config.wslDistribution, config.shellNote, process.platform, config.shellToolHidden);
  ctx.systemPrompt.section({
    name: 'deep-ptc:execution-environment', order: 10190,
    text: ({ agent }) => remote(ctx, agent) ? REMOTE : local,
  });
  if (config.ssh) ctx.systemPrompt.section({ name: 'deep-ptc:ssh', order: 10191, text: ({ agent }) => remote(ctx, agent) ? '' : config.ssh });
}
