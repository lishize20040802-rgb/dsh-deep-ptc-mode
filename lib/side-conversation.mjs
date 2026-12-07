// Side conversations (DSH 0.2.3 `/side`): a copy of the conversation that the user opens in the
// sidebar for a question on the side, while the main conversation goes on.
//
// The copy keeps the main conversation's prompt: every section and state part reads as it does
// there, so the provider's prefix cache holds and no constraint reaches the model twice. What
// differs is what it may change. The task brief, the project cards, the cards it inherited and the
// unattended run stay the main conversation's; a side conversation reads them and says where a
// change belongs. The user is present, so asking works as in the main conversation.
//
// A file of its own: after a live update, modules of the previous version may still be in memory
// (scripts/check-live-update.mjs), so new names never join an existing file.
import { isDeepPtcSession } from './session-preset.mjs';
import { isSubagentSession } from './session-kind.mjs';
import { REPORT_TO_PARENT } from './subagent-interaction.mjs';
import { registerPart } from './context-parts.mjs';

export const isSideSession = session => session?.header?.origin === 'side';

/** A conversation whose task belongs to another one: a subagent's or a side conversation. */
export const isBranchSession = session => isSubagentSession(session) || isSideSession(session);

export const SIDE_READ_ONLY = 'This is a side conversation: the task brief, the project cards, the cards from before the fork and deep sleep mode belong to the main conversation and are read-only here. Answer the user here; the user makes the change in the main conversation.';

/** What a click in a side conversation answers: the user reads it, in both languages like every card reply. */
export const SIDE_READ_ONLY_NOTICE = 'Read-only in a side conversation: make the change in the main conversation. / 侧栏对话里只能查看，请回到主对话修改。';

/** Why this conversation may not change its task's state; undefined in the conversation that owns it. */
export const branchRefusal = session => isSubagentSession(session) ? REPORT_TO_PARENT : isSideSession(session) ? SIDE_READ_ONLY : undefined;

/** The same refusal as a command's reply, which the user reads. */
export const commandRefusal = session => isSideSession(session) ? SIDE_READ_ONLY_NOTICE : branchRefusal(session);

/** The one part that tells the model where it is; empty everywhere but a Deep PTC side conversation. */
export function installSideConversation(ctx) {
  registerPart(ctx, { name: 'deep-ptc:side', title: 'Side conversation', order: 121, interpolate: false,
    text: ({ agent }) => isSideSession(agent?.session) && isDeepPtcSession(ctx, agent.session) ? SIDE_READ_ONLY : '' });
}
