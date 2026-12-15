// Pure transitions for the tool manager's two configuration lists. The settings page owns the
// switches; this module owns the rules that keep a row switch and its tool switches consistent.
const strings = value => new Set(Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : []);
const sorted = set => [...set].sort();

export function createToolToggles() {
  /** A new state with the row loaded or unloaded; its tool entries are cleared either way. */
  function toggleRow(state, rowId, toolNames, on) {
    const rows = strings(state?.disabledToolRows);
    const tools = strings(state?.disabledTools);
    if (on) rows.delete(rowId);
    else rows.add(rowId);
    for (const name of toolNames) tools.delete(name);
    return { disabledToolRows: sorted(rows), disabledTools: sorted(tools) };
  }

  /**
   * A new state after one tool's switch. Turning a tool on inside a disabled row loads the row and
   * hides its siblings; turning the last visible tool off unloads the whole row.
   */
  function toggleTool(state, { rowId, toolName, rowToolNames, on }) {
    const rows = strings(state?.disabledToolRows);
    const tools = strings(state?.disabledTools);
    const rowOff = rows.has(rowId);
    if (on) {
      if (rowOff) {
        rows.delete(rowId);
        for (const name of rowToolNames) if (name !== toolName) tools.add(name);
      }
      tools.delete(toolName);
    } else if (!rowOff) {
      const visibleSiblings = rowToolNames.filter(name => name !== toolName && !tools.has(name));
      if (visibleSiblings.length === 0) {
        rows.add(rowId);
        for (const name of rowToolNames) tools.delete(name);
      } else {
        tools.add(toolName);
      }
    }
    return { disabledToolRows: sorted(rows), disabledTools: sorted(tools) };
  }

  /** Whether both lists hold nothing, which is the official state with every tool loaded. */
  function isOfficialDefault(state) {
    return strings(state?.disabledToolRows).size === 0 && strings(state?.disabledTools).size === 0;
  }

  /** The official all-on state. Both keys are written as empty arrays; removing a key would restore
   * the plugin's token-saving defaults instead. */
  function officialDefaults() {
    return { disabledToolRows: [], disabledTools: [] };
  }

  /** A new state after a group switch (third-party provider or MCP server): only tool names change. */
  function toggleTools(state, toolNames, on) {
    const tools = strings(state?.disabledTools);
    for (const name of toolNames) {
      if (on) tools.delete(name);
      else tools.add(name);
    }
    return { disabledToolRows: sorted(strings(state?.disabledToolRows)), disabledTools: sorted(tools) };
  }

  return { toggleRow, toggleTool, toggleTools, isOfficialDefault, officialDefaults };
}