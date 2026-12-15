// A preset row that hides names from the generation it mounts in. The Step 0 gate uses it to
// exercise the real host registry: a later generation restricts, an earlier lease must not change.
export const name = 'deep-ptc-restrict-probe';
export const inject = ['tools'];

export function apply(ctx, config) {
  const deny = Array.isArray(config?.deny) ? config.deny.filter(name => typeof name === 'string') : [];
  if (deny.length === 0) return;
  ctx.effect(() => ctx.tools.restrict({ deny }), 'restrict-probe');
}