// Registry membership is the maximum permission surface, never an approval.
export function toolGroups(mode, media, audio, modeTools = [], official = false) {
  const groups = { files: ['read', 'ls', 'grep', 'find'] };
  if (['auto', 'turbo', 'accept-edits'].includes(mode)) {
    groups.edit = ['edit', 'write'];
    groups.shell = ['bash'];
    groups.jobs = ['run_job', 'wait_jobs'];
  }
  if (media) groups.media = audio ? ['video_read', 'audio_read'] : ['video_read'];
  if (media && audio && official) groups.media.unshift('video_view', 'get_metadata');
  if (modeTools.length) groups[modeTools[0].name === 'clock_now' ? 'clock' : 'review'] = modeTools.map(t => t.name);
  groups.skills = ['list_resources', 'read_resource'];
  groups.context = ['manage_context'];
  return groups;
}

export function routerDefinition(groups, legacy = false) {
  // Clock and review tools are already active when supported. Advertising
  // them again as deferred groups rewrites load_tools on every effort change.
  const keys = Object.keys(groups).filter(key => key !== 'clock' && key !== 'review');
  return {
    name: 'load_tools', label: '도구 열기',
    promptSnippet: 'Add missing tools to this conversation.',
    description: (groups.jobs ? 'jobs runs independent commands in parallel and waits for completion without polling. ' : '') + (legacy
      ? 'Enable missing tool groups once. Use active tools directly. files adds text search, skills includes instructions, context folds or restores tool results. Each action still follows workspace permissions.'
      : 'Enable missing groups once. Use active tools directly. skills includes instructions, context folds or restores tool results. Workspace permissions still apply.'),
    parameters: { type: 'object', properties: { groups: { type: 'array', minItems: 1, maxItems: keys.length,
      items: { type: 'string', enum: keys } } }, required: ['groups'], additionalProperties: false },
  };
}

// Keep common declarations in the stable prefix. The SDK appends a prompt change
// and a tool declaration each time a previously removed tool is enabled again.
export function initialTools(groups, legacy = false) {
  return ['load_tools', 'read', 'ls', 'find', ...(groups.shell ?? []),
    ...(!legacy || !groups.shell ? ['grep'] : []),
    ...(groups.clock ?? []), ...(groups.review ?? [])];
}

// Loading a builtin normally replays the entire tools/rules sections. Keep
// Pi's instructions for deferred tools on the new declarations themselves.
export function deferredPrompt(groups, legacy = false) {
  const core = new Set(initialTools(groups, legacy));
  const deferred = [...groups.files, ...(groups.edit ?? [])].filter(name => !core.has(name));
  let supported = false;
  return {
    prepareLoadout({ declared, getPromptGuidelines }) {
      if (typeof getPromptGuidelines !== 'function') return;
      const descriptions = {};
      for (const tool of declared) {
        if (!deferred.includes(tool.name)) continue;
        descriptions[tool.name] = [tool.description, ...getPromptGuidelines(tool.name)].join(' ');
      }
      supported = true;
      return { descriptions };
    },
    apply(options) {
      if (!supported) return;
      for (const name of deferred) {
        options.toolSnippets[name] = '';
        options.toolGuidelines[name] = [];
      }
    },
  };
}

// Replay only names from this branch. Always use the current registry and
// permission policy, never persisted definitions or a previous tool approval.
export function sessionTools(groups, messages, legacy = false) {
  const allowed = new Set(Object.values(groups).flat());
  const restored = new Set();
  for (const message of messages) {
    if (message.role !== 'system') continue;
    for (const tool of message.toolsRemoved ?? []) restored.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) {
      if (allowed.has(tool.name)) restored.add(tool.name);
    }
  }
  return new Set([...initialTools(groups, legacy), ...restored]);
}

// A specialty switch already changes the first system message. At that
// boundary only, drop superseded declarations that no historical call used.
// Never move a tool earlier, edit the SDK transcript, or rebuild on an
// ordinary follow-up. Keep declarations and removal notices for used tools.
export function projectTaskTools(messages, boundary) {
  if (boundary <= 0) return messages;
  const called = new Set();
  for (let i = 0; i <= boundary; i++) {
    const m = messages[i];
    if (m.role === 'toolResult') called.add(m.toolName);
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const part of m.content) if (part.type === 'toolCall') called.add(part.name);
  }
  const seen = new Set();
  let output;
  for (let i = boundary; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'system') continue;
    // Pi represents a changed definition as a remove and add in the same row.
    const added = m.toolsAdded?.filter(t => called.has(t.name) || !seen.has(t.name));
    const removed = m.toolsRemoved?.filter(t => called.has(t.name));
    for (const t of m.toolsAdded ?? []) seen.add(t.name);
    for (const t of m.toolsRemoved ?? []) seen.add(t.name);
    if (added?.length === m.toolsAdded?.length && removed?.length === m.toolsRemoved?.length) continue;
    output ??= messages.slice();
    output[i] = { ...m, toolsAdded: added, toolsRemoved: removed };
  }
  return output ?? messages;
}

// On replay, keep a successful standalone call and its result adjacent and
// end the batch at the tool result (an implicit cache boundary). Otherwise Pi
// sends the new declarations AFTER the result and pays for them again on the
// next request. Only move the matching declaration, never a permission change,
// user message, parallel action, or tool result in the saved transcript.
export function projectToolLoads(messages) {
  let projected;
  for (let i = 2; i < messages.length; i++) {
    const update = messages[i];
    if (update.role !== 'system' || !update.toolsAdded?.length || update.toolsRemoved?.length ||
        update.content?.length || Object.keys(update.sections ?? {}).some(key => key !== 'tools' && key !== 'rules')) continue;
    const result = messages[i - 1];
    if (result.role !== 'toolResult' || (result.isError && !(result.toolName === 'bash' && result.details?.deskResult === 'error'))) continue;
    if (result.toolName === 'load_tools') {
      const names = result.details?.enabledTools;
      if (!Array.isArray(names) || !update.toolsAdded.every(tool => names.includes(tool.name))) continue;
    } else {
      // A preview can itself enable the local page reader. Only anchor the
      // exact declaration activated by this call, never another tool.
      if (result.details?.deskContextAdded !== true || !['match', 'page', 'error'].includes(result.details.deskResult) ||
          update.toolsAdded.length !== 1 || update.toolsAdded[0].name !== 'manage_context') continue;
    }
    const call = messages[i - 2];
    if (call.role !== 'assistant' || !Array.isArray(call.content)) continue;
    const actions = call.content.filter(block => block.type === 'toolCall');
    if (actions.length !== 1 || actions[0].name !== result.toolName || actions[0].id !== result.toolCallId) continue;
    projected ??= messages.slice();
    projected[i - 2] = update;
    projected[i - 1] = call;
    projected[i] = result;
  }
  return projected ?? messages;
}
