import { randomUUID } from 'node:crypto';
import { readCardInput } from '../cards/cards.mjs';
import { ledgerRuntime } from '../interaction/ledger.mjs';
import { outboxRuntime } from '../interaction/outbox.mjs';
import { noticeMessage } from '../interaction/sources.mjs';
import { ALL_MEMBER_IDS, CLI_MEMBER_IDS, groupRecords, memberLabel, pairKey } from './group-state.mjs';
import { approvalCard, formatIncomingCardPrompt, buildDelegationUiCard, buildInterAgentUiCard } from './group-card-views.mjs';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function createGroupCards({
  ctx, store, readState, agentOf, emit, snapshotOf, isTurnActive, checkSend, sendToCli, wake, isDisposed,
}) {
  // Codex approval requests waiting for the user, by card id: `{ session, member, resolve }`.
  const pendingApprovals = new Map();

  async function postMainLedgerCard(session, cardBody) {
    if (!cardBody || !ledgerRuntime.store) return undefined;
    try {
      const { version } = await ledgerRuntime.store.post(session, cardBody.id, cardBody);
      return version?.id;
    } catch (error) {
      ctx.logger?.warn?.('Deep Group: could not mirror card to main ledger (%s)', error?.message ?? error);
      return undefined;
    }
  }

  async function notifyDsh(session, text, summary) {
    const agent = agentOf(session.id);
    if (!agent) return false;
    try {
      if (outboxRuntime.notify) return await outboxRuntime.notify(agent, 'notice', text, summary);
      if (typeof agent.steer === 'function') {
        agent.steer(await noticeMessage('notice', text, summary));
        return 'sent';
      }
    } catch (error) {
      ctx.logger?.warn?.('Deep Group: could not notify DSH (%s)', error?.message ?? error);
    }
    return false;
  }

  async function postUiCard(session, from, payload) {
    const parsed = readCardInput({
      id: payload.id || `dg-${Date.now().toString(36)}`,
      title: payload.title,
      subtitle: payload.subtitle || `Deep Group · ${memberLabel(from)}`,
      icon: payload.icon,
      tone: payload.tone || 'info',
      blocks: payload.blocks,
      lines: payload.lines,
      note: payload.note,
      actions: payload.actions,
    });
    if (parsed.issues !== undefined) throw new Error(parsed.issues.join('; '));
    const cardId = `gc-${randomUUID().slice(0, 8)}`;
    let ledgerCardId = '';
    if (payload.showInMain !== false) {
      ledgerCardId = (await postMainLedgerCard(session, { ...parsed.card, id: payload.id || `deep-group-${cardId}` })) ?? '';
    }
    const record = {
      id: cardId,
      kind: 'ui_card',
      from,
      to: 'user',
      priority: 'normal',
      tone: parsed.card.tone ?? 'info',
      title: parsed.card.title,
      subtitle: parsed.card.subtitle ?? '',
      blocks: parsed.card.blocks,
      note: parsed.card.note ?? '',
      status: 'open',
      ledgerCardId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await store.append(session, groupRecords.addCard(record));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return { id: cardId, ledgerCardId, status: 'posted' };
  }

  async function deliverCardToTarget(session, card, target, { autoWake }) {
    if (!autoWake) return 'recorded';
    const markDelivered = async () => {
      await store.append(session, groupRecords.updateCard(card.id, { deliveredTo: [target] }));
      emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    };
    if (target === 'dsh') {
      const result = await notifyDsh(session, formatIncomingCardPrompt(card), `${memberLabel(card.from)} → DSH · ${card.title}`);
      if (result === 'sent') await markDelivered();
      return result || 'unavailable';
    }
    if (!readState(session).members?.[target]?.awake) return 'inactive';
    if (isTurnActive(session.id, target)) return 'busy';

    // Do not block an incoming MCP tool call on another model's entire turn.
    try { checkSend(session, target, card.title); }
    catch (error) {
      ctx.logger?.warn?.('Deep Group: dispatch unavailable (%s)', error.message);
      return 'unavailable';
    }
    const turn = sendToCli(session, target, formatIncomingCardPrompt(card), { role: 'system', from: card.from });
    void turn.then(result => {
      if (!isDisposed() && !result.interrupted) return markDelivered();
    }).catch(error => ctx.logger?.warn?.('Deep Group: delivery to %s failed (%s)', target, error?.message ?? error));
    return 'dispatched';
  }

  async function dispatchDelegation(session, card) {
    if (CLI_MEMBER_IDS.includes(card.to) && !readState(session).members?.[card.to]?.awake) {
      try { await wake(session, card.to); }
      catch (error) {
        ctx.logger?.warn?.('Deep Group: wake failed (%s)', error?.message ?? error);
        return 'unavailable';
      }
    }
    return deliverCardToTarget(session, card, card.to, { autoWake: true });
  }

  async function sendGroupCard(session, from, payload) {
    const kind = ['reminder', 'bug_report', 'handoff', 'question'].includes(payload.kind) ? payload.kind : 'reminder';
    const to = ALL_MEMBER_IDS.includes(payload.to) || payload.to === 'all' ? payload.to : 'all';
    if (to === from) throw new Error('Cannot send an inter-agent card to yourself.');
    const priority = payload.priority === 'high' || kind === 'bug_report' ? 'high' : 'normal';
    const items = Array.isArray(payload.items)
      ? payload.items.map(item => isRecord(item) ? item : { section: kind === 'bug_report' ? 'BUG' : 'NOTE', text: String(item) })
      : [];
    const cardId = `gc-${randomUUID().slice(0, 8)}`;
    const card = {
      id: cardId,
      kind,
      from,
      to,
      priority,
      tone: kind === 'bug_report' ? 'danger' : kind === 'question' ? 'warn' : 'info',
      title: String(payload.title ?? '').trim() || kind,
      subtitle: `${memberLabel(from)} → ${memberLabel(to)}`,
      summary: String(payload.summary ?? '').trim(),
      severity: String(payload.severity ?? '').trim(),
      repro: String(payload.repro ?? '').trim(),
      items,
      status: 'open',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    // High-priority cards (like bug reports) also mirror into the main Deep PTC chat so the user sees them immediately.
    if (priority === 'high' || to === 'dsh' || to === 'all') {
      card.ledgerCardId = (await postMainLedgerCard(session, buildInterAgentUiCard(card))) ?? '';
    }
    await store.append(session, groupRecords.addCard(card));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });

    const targets = to === 'all' ? ALL_MEMBER_IDS.filter(id => id !== from) : [to];
    const delivery = {};
    for (const target of targets) {
      delivery[target] = await deliverCardToTarget(session, card, target, { autoWake: priority === 'high' });
    }
    return {
      id: cardId,
      kind,
      from,
      to,
      priority,
      delivery,
      autoWoke: Object.values(delivery).some(status => status === 'sent' || status === 'dispatched'),
      status: 'sent',
    };
  }

  async function delegateTask(session, from, payload) {
    const to = payload.to;
    if (!ALL_MEMBER_IDS.includes(to)) throw new Error(`Invalid delegation target: ${to}`);
    if (to === from) throw new Error('Cannot delegate a task to yourself.');
    const title = String(payload.title ?? '').trim();
    if (!title) throw new Error('Delegation requires a title.');
    const items = [
      ...(Array.isArray(payload.goals) ? payload.goals : []).map(text => ({ section: 'G', text: String(text) })),
      ...(Array.isArray(payload.constraints) ? payload.constraints : []).map(text => ({ section: 'C', text: String(text) })),
      ...(Array.isArray(payload.acceptance) ? payload.acceptance : []).map(text => ({ section: 'A', text: String(text) })),
    ].filter(item => item.text.trim() !== '');
    if (!items.length) throw new Error('Delegation requires at least one goal.');

    const state = readState(session);
    const preAuthorized = Boolean(state.authorizations?.[pairKey(from, to)]);
    const cardId = `gc-${randomUUID().slice(0, 8)}`;
    const card = {
      id: cardId,
      kind: 'task_delegation',
      from,
      to,
      priority: 'high',
      tone: preAuthorized ? 'success' : 'warn',
      title,
      subtitle: `${memberLabel(from)} → ${memberLabel(to)}`,
      summary: String(payload.summary ?? '').trim(),
      items,
      status: preAuthorized ? 'approved' : 'pending_auth',
      authRule: preAuthorized ? 'session' : '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    card.ledgerCardId = (await postMainLedgerCard(session, buildDelegationUiCard(card))) ?? '';
    await store.append(session, groupRecords.addCard(card));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });

    if (preAuthorized) {
      const status = await dispatchDelegation(session, card);
      return { id: cardId, status, authorizedBy: 'session', to };
    }
    return {
      id: cardId,
      status: 'pending_user_authorization',
      to,
      message: `Task delegation card ${cardId} is waiting for user approval (${memberLabel(from)} → ${memberLabel(to)}).`,
    };
  }

  /** A CLI asks to act outside its sandbox: post the card and wait for the user's decision. */
  async function requestCliApproval(session, member, request) {
    const cardId = `ga-${randomUUID().slice(0, 8)}`;
    const decided = new Promise(resolve => pendingApprovals.set(cardId, { sessionId: session.id, member, resolve }));
    try {
      await store.append(session, groupRecords.addCard(approvalCard(cardId, member, request)));
    } catch (error) {
      pendingApprovals.delete(cardId);
      ctx.logger?.warn?.('Deep Group: could not post the approval card (%s)', error?.message ?? error);
      return 'reject';
    }
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return decided;
  }

  // Approvals that can no longer be answered (stop, sleep, clear, a closing runner) end as cancelled.
  function cancelApprovals(session, member) {
    for (const [cardId, entry] of pendingApprovals) {
      if (entry.sessionId !== session.id || (member !== undefined && entry.member !== member)) continue;
      pendingApprovals.delete(cardId);
      entry.resolve('cancel');
      void Promise.resolve().then(() => store.append(session, groupRecords.updateCard(cardId, { status: 'cancelled' }))).catch(() => {});
    }
  }

  async function decideApproval(session, card, decision) {
    const entry = pendingApprovals.get(card.id);
    if (!entry) {
      // Nothing waits for it any more (the turn ended, or DSH restarted).
      await store.append(session, groupRecords.updateCard(card.id, { status: 'expired' }));
      emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
      throw new Error('This request has expired: that turn is over. / 这个请求已失效：那一轮已经结束。');
    }
    const answer = decision === 'reject' ? 'reject' : decision === 'session' ? 'session' : 'once';
    await store.append(session, groupRecords.updateCard(card.id, answer === 'reject'
      ? { status: 'rejected' } : { status: 'approved', authRule: answer }));
    if (pendingApprovals.get(card.id) !== entry) throw new Error('Request cancelled.');
    pendingApprovals.delete(card.id);
    entry.resolve(answer);
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  const deciding = new Set();
  async function decideDelegation(session, cardId, decision) {
    if (!['once', 'session', 'reject'].includes(decision)) throw new Error('Invalid decision.');
    if (deciding.has(cardId)) throw new Error('Decision in progress.');
    deciding.add(cardId);
    try { return await applyDecision(session, cardId, decision); }
    finally { deciding.delete(cardId); }
  }

  async function applyDecision(session, cardId, decision) {
    const state = readState(session);
    const approval = state.cards.find(item => item.id === cardId && item.kind === 'cli_approval');
    if (approval) {
      if (approval.status !== 'pending_auth') throw new Error(`Card ${cardId} is already ${approval.status}.`);
      return decideApproval(session, approval, decision);
    }
    const card = state.cards.find(item => item.id === cardId && item.kind === 'task_delegation');
    if (!card) throw new Error(`Unknown delegation card: ${cardId}`);
    if (card.status !== 'pending_auth') throw new Error(`Delegation card ${cardId} is already ${card.status}.`);

    if (decision === 'reject') {
      await store.append(session, groupRecords.updateCard(cardId, { status: 'rejected' }));
      const updated = { ...card, status: 'rejected' };
      await postMainLedgerCard(session, buildDelegationUiCard(updated));
      if (card.from === 'dsh') {
        await notifyDsh(session, `User rejected your task delegation [${card.id}] "${card.title}" to ${memberLabel(card.to)}.`, `委派已拒绝 · ${card.title}`);
      }
      emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
      return snapshotOf(session.id);
    }

    const authRule = decision === 'session' ? 'session' : 'once';
    if (authRule === 'session') {
      await store.append(session, groupRecords.setAuth(card.from, card.to, true));
    }
    await store.append(session, groupRecords.updateCard(cardId, { status: 'approved', authRule }));
    const updated = { ...card, status: 'approved', authRule };
    await postMainLedgerCard(session, buildDelegationUiCard(updated));

    const delivery = await dispatchDelegation(session, updated);
    if (card.from === 'dsh') {
      await notifyDsh(session, `User approved your task delegation [${card.id}] "${card.title}" to ${memberLabel(card.to)} (${authRule === 'session' ? 'session auto-allow enabled' : 'approved once'}). Delivery status: ${delivery}.`, `委派已批准 · ${card.title}`);
    }
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  async function replyCard(session, from, { cardId, text, status }) {
    const state = readState(session);
    const card = state.cards.find(item => item.id === cardId);
    if (!card) throw new Error(`Unknown card: ${cardId}`);
    const nextStatus = ['acknowledged', 'completed', 'open'].includes(status) ? status : 'acknowledged';
    const replyText = String(text ?? '').trim();
    if (!replyText) throw new Error('Reply text is required.');
    await store.append(session, groupRecords.updateCard(cardId, {
      status: nextStatus,
      reply: { from, text: replyText, status: nextStatus, at: Date.now() },
    }));
    if (card.from === 'dsh' && from !== 'dsh' && (nextStatus === 'completed' || card.kind === 'bug_report' || card.kind === 'task_delegation')) {
      await notifyDsh(session, `[Deep Group Reply to ${card.id}] ${memberLabel(from)} (${nextStatus}): ${replyText}`, `${memberLabel(from)} 回复了卡片 ${card.id}`);
    }
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return { id: cardId, status: nextStatus, replied: true };
  }

  async function setAuthorization(session, from, to, allow) {
    await store.append(session, groupRecords.setAuth(from, to, allow !== false));
    emit(session.id, { type: 'state', snapshot: snapshotOf(session.id) });
    return snapshotOf(session.id);
  }

  function disposeCards() {
    for (const [cardId, entry] of pendingApprovals) { pendingApprovals.delete(cardId); entry.resolve('cancel'); }
  }

  return { requestCliApproval, cancelApprovals, postUiCard, sendGroupCard, delegateTask,
    decideDelegation, replyCard, setAuthorization, disposeCards };
}
