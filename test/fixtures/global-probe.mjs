// A profile-level (global layer) tool, standing in for a third-party plugin or an eager MCP server.
export const name = 'deep-ptc-global-probe';
export const inject = ['tools'];

const render = (_args, value) => [{ type: 'text', text: String(value) }];

export function apply(ctx) {
  ctx.tools.register({
    name: 'profile_probe',
    description: 'Profile-level probe tool registered outside every preset generation.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render },
    execute: () => 'profile probe',
  });
}