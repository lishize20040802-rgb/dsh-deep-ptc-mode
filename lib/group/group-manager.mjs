// Deep Group runtime manager: coordinates local CLI runners, live streaming over SSE, incremental
// Deep PTC state injection, card-based inter-agent communication, and user-authorized task
// delegation across DSH and awakened external CLIs (Codex, Claude Code, Antigravity).

import { randomUUID } from 'node:crypto';
import { createGroupCards } from './group-cards.mjs';
import { createGroupCatalog } from './group-catalog.mjs';
import { detectClisAsync } from './cli-detect-async.mjs';
import { probeCliOptions, resolveEffectiveSettings, resolveSessionWorkspace } from './cli-options.mjs';
import { createCliRunner } from './cli-runners.mjs';
import { readDeepPtcSnapshot, startGroupBridge } from './group-bridge.mjs';
import { CLI_MEMBER_IDS, blankGroup, groupRecords, groupView, memberLabel } from './group-state.mjs';

const INTERRUPTED_BY_RESTART = 'The previous turn ended when DSH restarted. / 上一轮因 DSH 重启而中断。';
/**
 * Create the profile-level Deep Group manager.
 * @param options - `{ ctx, store, detect, runnerFactory, startBridge, customPaths }`.
 */
export function createGroupManager({
  ctx,
  store,
  detect = detectClisAsync,
  runnerFactory = createCliRunner,
  startBridge = startGroupBridge,
  customPaths = () => ({}),
  probeOptions = probeCliOptions,
} = {}) {
  // sessionId -> Map<member, runner>
  const runners = new Map();
  // sessionId -> Map<member, { id, text, tools, at }> (live in-flight stream buffer)
  const streams = new Map();
  // The UI can send before turn/start returns the native turn id.
  const steering = new Map();
  // sessionId -> Set<listener(event)>
  const listeners = new Map();
  let bridgePromise;
  let bridgeInstance;
  // Turns running in this process, by `sessionId\0member`. The session log's "running" survives a
  // restart; only this map says whether a turn is really in flight (2.8.7).
  const activeTurns = new Map();
  let disposed = false;
  const turnKey = (sessionId, member) => `${sessionId}\u0000${member}`;
  const isTurnActive = (sessionId, member) => activeTurns.has(turnKey(sessionId, member));
  const agentOf = sessionId => {
    try { return ctx.get?.('agents')?.get?.(sessionId); } catch { return undefined; }
  };
  const sessionOf = sessionId => agentOf(sessionId)?.session;
  const readState = session => session ? (store.read(session) ?? blankGroup()) : blankGroup();
  const workspaceOf = session => resolveSessionWorkspace(ctx, session);

  function emit(sessionId, event) {
    const subs = listeners.get(sessionId);
    if (!subs?.size) return;
    for (const fn of subs) {
      try { fn(event); } catch { /* ignore broken client listener */ }
    }
  }

  const { listClis, loadClis, cliRow, getPathDirs, invalidateClis, catalogOf, loadCatalog } = createGroupCatalog({
    detect, customPaths, probeOptions, workspaceOf,
    onChange() {
      for (const sessionId of listeners.keys()) emit(sessionId, { type: 'state', snapshot: snapshotOf(sessionId) });
    },
  });

  function liveStreamsOf(sessionId) {
    const map = streams.get(sessionId);
    if (!map?.size) return {};
    const out = {};
    for (const [member, entry] of map) out[member] = { ...entry };
    return out;
  }

  // A "running" member with no turn in this process is left over from a restart: show it as idle.
  function liveMembers(sessionId, members) {
    const out = { ...members };
    for (const [id, member] of Object.entries(members ?? {})) {
      if (member?.status === 'running' && !isTurnActive(sessionId, id)) out[id] = { ...member, status: 'idle' };
    }
    return out;
  }

  function snapshotOf(sessionId) {
    const session = sessionOf(sessionId);
    const view = groupView(readState(session));
    return {
      sessionId,
      workspace: session ? workspaceOf(session) : '',
      clis: listClis(false),
      ...view,
      members: liveMembers(sessionId, view.members),
      streams: liveStreamsOf(sessionId),
    };
  }

  async function ensureBridge() {
    if (disposed) throw new Error('Deep Group has shut down.');
    if (bridgeInstance) return bridgeInstance;
    bridgePromise ??= startBridge({
      readState: async ({ sessionId, member }) => {
        const session = sessionOf(sessionId);
        if (!session) throw new Error(`Unknown session: ${sessionId}`);
        const state = readState(session);
        const snap = readDeepPtcSnapshot(ctx, session, state, member, state.cursors?.[member]);
        return snap.full;
      },
      listCards: async ({ sessionId, member }) => {
        const session = sessionOf(sessionId);
        if (!session) throw new Error(`Unknown session: ${sessionId}`);
        const state = readState(session);
        return {
          member,
          cards: state.cards,
          authorizations: Object.values(state.authorizations ?? {}),
        };
      },
      postCard: async body => {
        const session = sessionOf(body.sessionId);
        if (!session) throw new Error(`Unknown session: ${body.sessionId}`);
        return postUiCard(session, body.from || body.member || 'dsh', body);
      },
      sendCard: async body => {
        const session = sessionOf(body.sessionId);
        if (!session) throw new Error(`Unknown session: ${body.sessionId}`);
        return sendGroupCard(session, body.from || body.member || 'dsh', body);
      },
      delegateTask: async body => {
        const session = sessionOf(body.sessionId);
        if (!session) throw new Error(`Unknown session: ${body.sessionId}`);
        return delegateTask(session, body.from || body.member || 'dsh', body);
      },
      replyCard: async body => {
        const session = sessionOf(body.sessionId);
        if (!session) throw new Error(`Unknown session: ${body.sessionId}`);
        return replyCard(session, body.from || body.member || 'dsh', body);
      },
    }, { logger: ctx.logger }).then(instance => {
      if (disposed) {
        void instance.close();
        throw new Error('Deep Group has shut down.');
      }
      bridgeInstance = instance;
      return instance;
    }).catch(error => {
      bridgePromise = undefined;
      throw error;
    });
    return bridgePromise;
  }

  function sessionRunners(sessionId) {
    let map = runners.get(sessionId);
    if (!map) runners.set(sessionId, map = new Map());
    return map;
  }

  async function ensureRunner(session, member, signal) {
    const cwd = workspaceOf(session);
    const map = sessionRunners(session.id);
    const existing = map.get(member);
    if (existing && (!existing.cwd || existing.cwd === cwd)) return existing;
    const cli = await cliRow(member);
    if (!cli || !cli.available) {
      throw new Error(cli?.note || `${memberLabel(member)} CLI was not found on this machine.`);
    }
    signal.throwIfAborted();
    const bridge = await ensureBridge();
    signal.throwIfAborted();
    if (map.has(member)) {
      const existing = map.get(member);
      if (!existing.cwd || existing.cwd === cwd) return existing;
      existing.stop?.();
      map.delete(member);
    }
    const state = readState(session);
    const initialSessionId = state.members?.[member]?.nativeSessionId || '';
    const initialSettings = resolveEffectiveSettings(member, state.members?.[member], catalogOf(session, member));
    const runner = runnerFactory(member, { cli, cwd, sessionId: session.id, bridge, initialSessionId, initialSettings, pathDirs: getPathDirs(),
      requestApproval: request => requestCliApproval(session, member, request) });
    map.set(member, runner);
    return runner;
  }

  // A "running" left in the session log by a turn that is not in flight here (DSH quit mid-turn).
  async function settleStaleRunning(session, member) {
    if (isTurnActive(session.id, member) || readState(session).members?.[member]?.status !== 'running') return false;
    await store.append(session, groupRecords.memberState(member, { status: 'idle', lastError: INTERRUPTED_BY_RESTART }));
    return true;
  }

  async function wake(session, member, signal) {
    if (!CLI_MEMBER_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    await settleStaleRunning(session, member);
    const cli = await cliRow(member);
    if (!cli || !cli.available) {
      throw new Error(cli?.note || `${memberLabel(member)} CLI is not installed locally.`);
    }
    signal?.throwIfAborted();
    await store.append(session, groupRecords.wake(member, cli.path));
    signal?.throwIfAborted();
    await ensureBridge();
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  async function sleep(session, member) {
    activeTurns.get(turnKey(session.id, member))?.abort('sleep');
    if (!CLI_MEMBER_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    cancelApprovals(session, member);
    const map = runners.get(session.id);
    const runner = map?.get(member);
    if (runner) {
      runner.stop();
      map.delete(member);
    }
    streams.get(session.id)?.delete(member);
    await store.append(session, groupRecords.sleep(member));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  /** Throws when a message cannot be sent now; synchronous, so the send route can answer with it. */
  function checkSend(session, member, text) {
    if (disposed) throw new Error('Deep Group has shut down.');
    if (!CLI_MEMBER_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    if (catalogOf(session, member)?.permissionBlocked) {
      throw new Error('No compatible permission mode. / 当前限制下没有可用的权限模式。');
    }
    if (!String(text ?? '').trim()) throw new Error('Message text is empty.');
    if (isTurnActive(session.id, member)) throw new Error(`${memberLabel(member)} is already running a turn. Wait or stop it first.`);
  }

  async function steerTurn(session, member, streamId, text) {
    const message = typeof text === 'string' ? text.trim() : '';
    if (!message || member !== 'codex') throw new Error('Invalid Codex follow-up.');
    const key = turnKey(session.id, member);
    const target = steering.get(key);
    const stale = () => disposed || !target || target.id !== streamId ||
      steering.get(key) !== target || target.signal.aborted;
    if (stale()) throw new Error('Codex turn has ended. / 本轮已结束，请重新发送。');
    await target.ready;
    if (stale()) throw new Error('Codex turn has ended. / 本轮已结束，请重新发送。');
    const runner = runners.get(session.id)?.get(member);
    if (!runner?.steer) throw new Error('Codex steering unavailable.');
    await runner.steer(message);
    await store.append(session, groupRecords.message(member, {
      id: 'gm-' + randomUUID().slice(0, 8), role: 'user', from: 'user', to: member, text: message, at: Date.now(),
    }));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
  }

  async function sendToCli(session, member, text, options = {}) {
    checkSend(session, member, text);
    // Taken before the first await, so two sends at once cannot both start a turn.
    const key = turnKey(session.id, member);
    const controller = new AbortController();
    activeTurns.set(key, controller);
    try {
      return await runTurn(session, member, String(text).trim(), options, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return { ok: true, interrupted: true, text: '' };
    } finally {
      try {
        if (!disposed && controller.signal.reason === 'interrupt') {
          await store.append(session, groupRecords.memberState(member, { status: 'idle', lastError: '' }));
          emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
        }
      } finally {
        activeTurns.delete(key);
      }
    }
  }

  async function configureMember(session, member, patch = {}) {
    if (!CLI_MEMBER_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    const current = readState(session).members?.[member] ?? {};
    const merged = {
      ...current,
      ...(typeof patch.model === 'string' ? { model: patch.model.trim() } : {}),
      ...(typeof patch.effort === 'string' ? { effort: patch.effort.trim() } : {}),
      ...(typeof patch.permission === 'string' ? { permission: patch.permission.trim() } : {}),
    };
    const resolved = resolveEffectiveSettings(member, merged, catalogOf(session, member));
    if (Object.keys(resolved).every(key => current[key] === resolved[key])) return snapshotOf(session.id);
    await store.append(session, groupRecords.memberState(member, resolved));
    runners.get(session.id)?.get(member)?.configure?.(resolved);
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  async function runTurn(session, member, trimmed, { role = 'user', from = 'user', settings } = {}, signal) {
    if (!readState(session).members?.[member]?.awake) {
      await wake(session, member, signal);
    }
    signal.throwIfAborted();
    if (settings && (typeof settings.model === 'string' || typeof settings.effort === 'string' || typeof settings.permission === 'string')) {
      await configureMember(session, member, settings);
    }

    signal.throwIfAborted();
    const state = readState(session);
    const effectiveSettings = resolveEffectiveSettings(member, state.members?.[member], catalogOf(session, member));
    if (role === 'user') {
      const userMsgId = `gm-${randomUUID().slice(0, 8)}`;
      await store.append(session, groupRecords.message(member, {
        id: userMsgId, role: 'user', from, to: member, text: trimmed, at: Date.now(),
      }));
    }
    signal.throwIfAborted();
    await store.append(session, groupRecords.memberState(member, { status: 'running', lastError: '' }));

    signal.throwIfAborted();
    const snap = readDeepPtcSnapshot(ctx, session, state, member, state.cursors?.[member]);
    const streamId = `gm-${randomUUID().slice(0, 8)}`;
    let sessionStreams = streams.get(session.id);
    if (!sessionStreams) streams.set(session.id, sessionStreams = new Map());
    const key = turnKey(session.id, member);
    let onTurnReady;
    if (member === 'codex') {
      const ready = new Promise(resolve => { onTurnReady = resolve; });
      steering.set(key, { id: streamId, signal, ready });
      signal.addEventListener('abort', onTurnReady, { once: true });
    }
    sessionStreams.set(member, { id: streamId, text: '', tools: [], at: Date.now() });
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });

    try {
      signal.throwIfAborted();
      const runner = await ensureRunner(session, member, signal);
      signal.throwIfAborted();
      const result = await runner.send(trimmed, {
        signal,
        onTurnReady,
        deltaText: snap.deltaText,
        settings: effectiveSettings,
        onSessionId: nativeSessionId => {
          // The host's record writer may return nothing (not a promise): never chain on its result.
          void Promise.resolve().then(() => !signal.aborted && store.append(session, groupRecords.memberState(member, { nativeSessionId }))).catch(() => {});
        },
        onTool: toolName => {
          const cur = sessionStreams.get(member);
          if (!signal.aborted && cur?.id === streamId) {
            cur.tools = [...cur.tools, toolName].slice(-16);
            emit(session.id, { type: 'stream', member, id: cur.id, text: cur.text, tools: cur.tools });
          }
        },
        onDelta: (_delta, fullText) => {
          const cur = sessionStreams.get(member);
          if (!signal.aborted && cur?.id === streamId) {
            cur.text = fullText;
            emit(session.id, { type: 'stream', member, id: cur.id, text: cur.text, tools: cur.tools });
          }
        },
      });
      sessionStreams.delete(member);
      signal.throwIfAborted();
      if (!result.interrupted) await store.append(session, groupRecords.cursor(member, snap.cursor));
      signal.throwIfAborted();
      if (result.text) {
        await store.append(session, groupRecords.message(member, {
          id: streamId, role: 'assistant', from: member, to: 'user', text: result.text, tools: result.tools, at: Date.now(),
        }));
      }
      signal.throwIfAborted();
      await store.append(session, groupRecords.memberState(member, {
        status: 'idle',
        lastError: '',
        ...(result.nativeSessionId ? { nativeSessionId: result.nativeSessionId } : {}),
      }));
      emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
      return { ok: true, text: result.text, nativeSessionId: result.nativeSessionId, interrupted: result.interrupted === true };
    } catch (error) {
      sessionStreams.delete(member);
      signal.throwIfAborted();
      const message = String(error?.message ?? error);
      await store.append(session, groupRecords.memberState(member, { status: 'error', lastError: message }));
      emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
      throw error;
    } finally {
      if (onTurnReady) {
        steering.delete(key);
        signal.removeEventListener('abort', onTurnReady);
        onTurnReady();
      }
    }
  }

  async function interrupt(session, member) {
    activeTurns.get(turnKey(session.id, member))?.abort('interrupt');
    cancelApprovals(session, member);
    runners.get(session.id)?.get(member)?.interrupt?.();
    await settleStaleRunning(session, member);
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return { ok: true };
  }

  async function clearThread(session, member) {
    activeTurns.get(turnKey(session.id, member))?.abort('clear');
    if (!CLI_MEMBER_IDS.includes(member)) throw new Error(`Unknown CLI member: ${member}`);
    cancelApprovals(session, member);
    const map = runners.get(session.id);
    if (map?.has(member)) {
      map.get(member).stop();
      map.delete(member);
    }
    streams.get(session.id)?.delete(member);
    await store.append(session, groupRecords.clearThread(member));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  const {
    requestCliApproval, cancelApprovals, postUiCard, sendGroupCard, delegateTask,
    decideDelegation, replyCard, setAuthorization, disposeCards,
  } = createGroupCards({
    ctx, store, readState, agentOf, emit, snapshotOf, isTurnActive, checkSend, sendToCli, wake,
    isDisposed: () => disposed,
  });

  function subscribe(sessionId, listener) {
    let set = listeners.get(sessionId);
    if (!set) listeners.set(sessionId, set = new Set());
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size && listeners.get(sessionId) === set) listeners.delete(sessionId);
    };
  }

  function releaseSession(session) {
    for (const member of CLI_MEMBER_IDS) activeTurns.get(turnKey(session.id, member))?.abort('release');
    cancelApprovals(session);
    const map = runners.get(session.id);
    runners.delete(session.id);
    streams.delete(session.id);
    listeners.delete(session.id);
    for (const runner of map?.values() ?? []) {
      try { runner.stop(); } catch (error) { ctx.logger?.warn?.('Deep Group stop failed (%s)', error.message); }
    }
  }

  async function dispose() {
    disposed = true;
    for (const controller of activeTurns.values()) controller.abort('dispose');
    invalidateClis();
    disposeCards();
    for (const map of runners.values()) {
      for (const runner of map.values()) {
        try { runner.stop(); } catch { /* ignore */ }
      }
    }
    runners.clear();
    streams.clear();
    listeners.clear();
    if (bridgeInstance) {
      const current = bridgeInstance;
      bridgeInstance = undefined;
      bridgePromise = undefined;
      await current.close();
    }
  }

  return {
    listClis,
    loadClis,
    loadCatalog,
    configureMember,
    workspaceOf,
    checkSend,
    steerTurn,
    invalidateClis,
    snapshotOf,
    wake,
    sleep,
    sendToCli,
    interrupt,
    clearThread,
    postUiCard,
    sendGroupCard,
    delegateTask,
    decideDelegation,
    replyCard,
    setAuthorization,
    subscribe,
    ensureBridge,
    releaseSession,
    dispose,
  };
}
