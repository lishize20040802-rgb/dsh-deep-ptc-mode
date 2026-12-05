// The tools an agent's programs can call.
//
// Since DSH 0.2.3 a tool executor is a root registry: under the PTC root `ctx.tools.get()` and
// `getAll()` offer only `run_code`, and the tools programs call are bindings, the registrations the
// agent's scope sees. The tools service hands exactly that view to every root it selects
// (`registrations`, resolved one name at a time by `registered()`), but has no public accessor for
// it, so this module is the one place that reads it. A host without it (a native root) offers the
// tools directly.

/** Every binding visible to `scope`, one definition per name; a name with several definitions is not callable and is left out. */
export function bindingsOf(tools, scope) {
  const listed = typeof tools?.registrations?.getAll === 'function' ? tools.registrations.getAll(scope) : tools?.getAll?.(scope) ?? [];
  const counts = new Map();
  for (const definition of listed) counts.set(definition.name, (counts.get(definition.name) ?? 0) + 1);
  return listed.filter(definition => counts.get(definition.name) === 1);
}

/** The binding `name` resolves to for `scope`, or undefined. */
export function bindingOf(tools, name, scope) {
  if (typeof tools?.registered !== 'function') return tools?.get?.(name, scope);
  try { return tools.registered(name, scope); } catch { return undefined; }
}

/** A `{ definitions, get }` view of the bindings, the shape Deep PTC's tool layers read. */
export function bindingView(tools) {
  return { definitions: scope => bindingsOf(tools, scope), get: (name, scope) => bindingOf(tools, name, scope) };
}

/**
 * Offer one tool only to the agents `offered(agent)` admits, decided again before every model step.
 * This is the host's per-agent registry; DSH 0.2.3 dropped `register(tool, { when })`.
 * @param AgentToolRegistry - the class from `@deepseek-ai/dsh-tools/pipeline`.
 * @returns the disposer.
 */
export function offerPerAgent(ctx, AgentToolRegistry, definition, offered) {
  const registry = new AgentToolRegistry();
  const removeTool = registry.register(definition);
  const removeInclusion = ctx.tools.include(registry);
  const removeHook = ctx.on('agent/pre-step', (payload, next) => {
    const agent = payload?.agent;
    if (agent) {
      let on = false;
      try { on = offered(agent) === true; } catch { /* an unreadable state offers nothing */ }
      registry.set(agent, on ? [definition.name] : []);
    }
    return next();
  });
  return () => { removeHook(); removeInclusion(); removeTool(); };
}

/**
 * Run tool calls outside a model step through the host's policy pipeline (approval, guards, hooks),
 * resolving each name as a binding. One call runs at a time.
 */
export async function executeBindings(ctx, { agent, signal, calls }, { ToolExecutionPipeline, executeToolBatch }) {
  const pipeline = new ToolExecutionPipeline(ctx, { get: (name, scope) => bindingOf(ctx.tools, name, scope) });
  return executeToolBatch({ agent, signal, calls, maxParallelToolCalls: 1 }, pipeline);
}
