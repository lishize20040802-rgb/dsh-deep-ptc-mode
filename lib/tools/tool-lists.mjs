// Normalizers for the tool manager's two configuration lists. A new file on purpose: a live update
// keeps the previous release's modules in memory, so an old module must not import a new name from
// another old module (scripts/check-live-update.mjs).
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;
const ROW_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;
const PROGRAM_ENTRY = 'run_code';

/** The rows a fresh profile keeps unloaded: heavy generated schemas, low measured use. */
export const DEFAULT_DISABLED_TOOL_ROWS = ['tool-schedule', 'tool-todo', 'tool-document'];

/** Row ids the preset publishes as `disabled`; sorted, deduplicated, and bounded. */
export function normalizeDisabledToolRows(value) {
  if (!Array.isArray(value)) return [];
  const ids = new Set();
  for (const entry of value.slice(0, 128)) {
    if (typeof entry === 'string' && ROW_ID.test(entry)) ids.add(entry);
  }
  return [...ids].sort();
}

/** Tool names the preset masks one at a time; sorted, deduplicated, never the program entry. */
export function normalizeDisabledTools(value) {
  if (!Array.isArray(value)) return [];
  const names = new Set();
  for (const entry of value.slice(0, 512)) {
    if (typeof entry !== 'string' || !NAME.test(entry) || entry === PROGRAM_ENTRY) continue;
    names.add(entry);
  }
  return [...names].sort();
}