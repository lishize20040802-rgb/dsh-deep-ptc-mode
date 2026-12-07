// What kind of conversation a session is, from its immutable header.
//
// A file of its own: after a live update, modules of the previous version may still be in memory
// (scripts/check-live-update.mjs), so new names never join an existing file. subagent-interaction.mjs
// keeps exporting isSubagentSession for code that imports it from there.

/**
 * A subagent's conversation. DSH 0.2.3 names the kind in `origin`; a side conversation also names
 * its source as `parentSession`, so that alone no longer marks a subagent. A header without
 * `origin` (an older host) is a subagent's when it has a parent session or a delegation depth.
 */
export function isSubagentSession(session) {
  const header = session?.header;
  if (header?.origin !== undefined) return header.origin === 'subagent';
  return !!header?.parentSession || header?.delegationDepth > 0;
}
