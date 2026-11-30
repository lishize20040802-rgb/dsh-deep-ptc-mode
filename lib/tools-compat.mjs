// Dual-version compatibility layer for `@deepseek-ai/dsh-tools`:
// supports both legacy 0.2.2 / 0.2.3-alpha.2 (`tools.definitions`, `tools.executable`,
// `tools.get`, `{ when }`, `toolSet`) and 0.2.3-alpha.3 (`ToolRegistry` roots, `PtcToolRegistry`,
// `tools.registered`, `tools.registrations`, `tools.selectRoot`, `toolStep`).

function isToolStep(value) {
  return value !== null && typeof value === 'object'
    && (typeof value.declares === 'function' || Array.isArray(value.declarations));
}

function selectRootSafe(tools, scope) {
  if (typeof tools?.selectRoot !== 'function') return undefined;
  try {
    return tools.selectRoot(scope);
  } catch {
    return undefined;
  }
}

/**
 * Whether `tools` follows the DSH 0.2.3-alpha.3 `ToolsService` contract
 * (no `definitions()`/`executable()`; uses `registered`/`registrations`/`selectRoot`).
 */
export function isAlpha3Tools(tools) {
  if (!tools || typeof tools !== 'object') return false;
  if (typeof tools.definitions === 'function') return false;
  return typeof tools.registered === 'function'
    || typeof tools.registrations?.getAll === 'function'
    || typeof tools.selectRoot === 'function'
    || typeof tools.include === 'function'
    || typeof tools.getAll === 'function';
}

/**
 * List the tool definitions visible to `scope` (and `toolSet` / `toolStep` when supplied).
 * On alpha.3 PTC roots this reads `root.bindings(scope, toolStep)` so the list matches
 * `PtcToolRegistry.renderSdk(toolStep)` in exact identity and order (excluding `run_code`).
 */
export function toolDefinitions(tools, scope, toolSetOrStep) {
  if (!tools || typeof tools !== 'object') return [];
  if (!isAlpha3Tools(tools)) {
    return typeof tools.definitions === 'function' ? [...(tools.definitions(scope, toolSetOrStep) ?? [])] : [];
  }
  const step = isToolStep(toolSetOrStep) ? toolSetOrStep : undefined;
  const matchedStep = step !== undefined && (scope === undefined || step.agent === scope) ? step : undefined;
  const root = selectRootSafe(tools, scope);
  if (root !== undefined) {
    if (typeof root.bindings === 'function') {
      return [...(root.bindings(scope, matchedStep) ?? [])];
    }
    if (matchedStep !== undefined && Array.isArray(matchedStep.declarations)) {
      return [...matchedStep.declarations];
    }
    if (typeof tools.getAll === 'function') {
      return [...(tools.getAll(scope) ?? [])];
    }
    if (typeof root.getAll === 'function') {
      return [...(root.getAll(scope) ?? [])];
    }
  }
  if (typeof tools.registrations?.getAll === 'function') {
    return [...(tools.registrations.getAll(scope) ?? [])];
  }
  if (typeof tools.getAll === 'function') {
    return [...(tools.getAll(scope) ?? [])];
  }
  return [];
}

/**
 * Look up a registered/bound tool definition by name for `scope` (and `toolSet` / `toolStep`).
 * On alpha.3 PTC sessions, checks `root.binding(...)`, `root.get(...)`, and `tools.registered(...)`
 * because `tools.get(name, scope)` returns `undefined` for program bindings.
 */
export function lookupTool(tools, name, scope, toolSetOrStep) {
  if (!tools || typeof tools !== 'object' || typeof name !== 'string' || name === '') return undefined;
  if (!isAlpha3Tools(tools)) {
    return typeof tools.get === 'function' ? tools.get(name, scope, toolSetOrStep) : undefined;
  }
  const step = isToolStep(toolSetOrStep) ? toolSetOrStep : undefined;
  const matchedStep = step !== undefined && (scope === undefined || step.agent === scope) ? step : undefined;
  const root = selectRootSafe(tools, scope);
  if (root !== undefined) {
    if (typeof root.binding === 'function') {
      const bound = root.binding(name, scope, matchedStep);
      if (bound !== undefined) return bound;
      const entry = typeof root.get === 'function' ? root.get(name, scope) : undefined;
      if (entry !== undefined && (matchedStep === undefined || matchedStep.declares(entry))) return entry;
      if (matchedStep !== undefined) return undefined;
    } else if (matchedStep !== undefined) {
      const entry = typeof tools.get === 'function' ? tools.get(name, scope) : root.get?.(name, scope);
      return entry !== undefined && matchedStep.declares(entry) ? entry : undefined;
    }
  }
  if (typeof tools.registered === 'function') {
    const reg = tools.registered(name, scope);
    if (reg !== undefined) return reg;
  }
  if (typeof tools.registrations?.get === 'function') {
    const reg = tools.registrations.get(name, scope);
    if (reg !== undefined) return reg;
  }
  if (typeof tools.registrations?.getAll === 'function') {
    const found = tools.registrations.getAll(scope)?.find(def => def?.name === name);
    if (found !== undefined) return found;
  }
  return typeof tools.get === 'function' ? tools.get(name, scope) : undefined;
}

/**
 * Resolve the executable tool definition (including `run_code` on PTC roots).
 */
export function executableTool(tools, name, scope, toolSetOrStep) {
  if (!tools || typeof tools !== 'object' || typeof name !== 'string' || name === '') return undefined;
  if (!isAlpha3Tools(tools)) {
    return tools.executable?.(name, scope, toolSetOrStep) ?? tools.get?.(name, scope, toolSetOrStep);
  }
  const step = isToolStep(toolSetOrStep) ? toolSetOrStep : undefined;
  const matchedStep = step !== undefined && (scope === undefined || step.agent === scope) ? step : undefined;
  const root = selectRootSafe(tools, scope);
  if (root !== undefined && typeof root.get === 'function') {
    const entry = root.get(name, scope);
    if (entry !== undefined && (matchedStep === undefined || matchedStep.declares(entry))) {
      return entry;
    }
  }
  return lookupTool(tools, name, scope, toolSetOrStep);
}

/**
 * Register a tool conditionally for agents matching `when({ agent })`.
 * Uses `tools.register(definition, { when })` on legacy DSH, and per-agent scoped
 * `agent.ctx.tools.register(definition)` on alpha.3 where `{ when }` is ignored.
 */
export function registerConditionalTool(ctx, definition, when, label) {
  const tools = ctx?.tools;
  if (!tools || typeof tools.register !== 'function') return () => {};
  if (!isAlpha3Tools(tools)) {
    return typeof when === 'function' ? tools.register(definition, { when }) : tools.register(definition);
  }
  if (typeof when !== 'function') {
    return tools.register(definition);
  }

  const perAgent = new Map();
  let disposed = false;

  const dropAgent = (agent) => {
    const stop = perAgent.get(agent);
    if (stop === undefined) return;
    perAgent.delete(agent);
    try { stop(); } catch { /* agent scope may already be disposed */ }
  };

  const syncAgent = (agent) => {
    if (disposed || !agent) return;
    let matched = false;
    try { matched = Boolean(when({ agent })); } catch { matched = false; }
    if (!matched) {
      dropAgent(agent);
      return;
    }
    if (perAgent.has(agent)) return;
    let targetTools = typeof agent.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined;
    if (targetTools === undefined) {
      try { targetTools = agent.ctx?.tools; } catch { targetTools = undefined; }
    }
    if (typeof targetTools?.register !== 'function') return;
    try {
      const stop = targetTools.register(definition);
      if (typeof stop === 'function') perAgent.set(agent, stop);
    } catch {
      /* agent scope may be inactive or already carry the registration */
    }
  };

  const syncSessionId = (sessionId) => {
    if (sessionId === undefined) return;
    const agent = ctx.get?.('agents')?.get?.(sessionId);
    if (agent) syncAgent(agent);
  };

  const listeners = [];
  if (typeof ctx.on === 'function') {
    listeners.push(ctx.on('agent/created', payload => syncAgent(payload?.agent)));
    listeners.push(ctx.on('agent/disposed', payload => dropAgent(payload?.agent)));
    listeners.push(ctx.on('agent-preset/selected', sessionId => syncSessionId(sessionId)));
    listeners.push(ctx.on('session/event', (session, event) => {
      if (event?.type === 'agent-preset/selected') syncSessionId(session?.id);
    }));
  }

  for (const agent of ctx.get?.('agents')?.list?.() ?? []) {
    syncAgent(agent);
  }

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const off of listeners) {
      try { off?.(); } catch { /* listener already removed */ }
    }
    listeners.length = 0;
    for (const agent of [...perAgent.keys()]) {
      dropAgent(agent);
    }
  };

  return typeof ctx.effect === 'function' ? ctx.effect(() => dispose, label) : dispose;
}
