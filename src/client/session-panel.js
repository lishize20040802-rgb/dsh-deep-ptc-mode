// Deep PTC in the host's session panel (DSH 0.2.3 and later).
//
// In a Deep PTC conversation the panel's sections join the host's panel: the execution environment as
// a row of its 环境 section, the others as sections the user can drag among the host's. The subagent
// and background job sections keep Deep PTC's look and stand in for the host's sections of the same
// data, which the stylesheet hides through the marker the environment row draws. Conversations in
// other modes see the host's panel unchanged.
export function createSessionPanel({ h, projectionValue, panelSections }) {
  // [key, order, title]: between the host's forge (100), subagents (200) and jobs (300).
  const SECTIONS = [
    ['sleep', 110, 'sleepSection'], ['creative', 120, 'creativeSwitch'], ['project', 130, 'projectTab'],
    ['agents', 201, 'agentsTitle'], ['jobs', 301, 'jobsTitle'],
    ['outputs', 310, 'outputsTitle'], ['ssh', 320, 'sshTitle'], ['tools', 330, 'toolsSection'],
  ];

  const deepPtc = props => projectionValue(props.useProjection, 'agentPreset') === 'deep-ptc';

  function sectionNode(props, key) {
    return deepPtc(props) ? panelSections(props).find(section => section.key === key)?.node ?? null : null;
  }

  function Section({ sectionKey, ...props }) {
    const node = sectionNode(props, sectionKey);
    return node ? h('div', { className: 'dpt-in-panel' }, node) : null;
  }

  // The marker stands for the conversation's mode, so it is drawn even while the settings still load.
  function EnvironmentRow(props) {
    return deepPtc(props) ? h('div', { className: 'dpt-in-panel', 'data-dpt-panel': '' }, sectionNode(props, 'environment')) : null;
  }

  /**
   * Register the sections and the environment row.
   * @param register - `(spec, component, extra)`: registers one entry of the panel's slots.
   */
  function installSessionPanel(register, t) {
    register({ name: 'conversation.session.panel.environment.row', id: 'deep-ptc-environment', order: 10 }, EnvironmentRow);
    for (const [key, order, title] of SECTIONS) {
      register({ name: 'conversation.session.panel.section', id: `deep-ptc-${key}`, order, label: () => t(title) }, Section, { sectionKey: key });
    }
  }

  return { installSessionPanel };
}
