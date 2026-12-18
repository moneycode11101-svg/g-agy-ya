// Registry membership is the maximum permission surface, never an approval.
export function toolGroups(mode, media, audio, modeTools = [], official = false) {
  const groups = { files: ['read', 'ls', 'grep', 'find'] };
  if (['auto', 'turbo', 'accept-edits'].includes(mode)) {
    groups.edit = ['edit', 'write'];
    groups.shell = ['bash'];
  }
  if (media) groups.media = audio ? ['video_read', 'audio_read'] : ['video_read'];
  if (media && audio && official) groups.media.unshift('video_view', 'get_metadata');
  if (modeTools.length) groups[modeTools[0].name === 'clock_now' ? 'clock' : 'review'] = modeTools.map(t => t.name);
  groups.skills = ['list_resources', 'read_resource'];
  groups.context = ['manage_context'];
  return groups;
}

export function routerDefinition(groups) {
  return {
    name: 'load_tools', label: '도구 열기',
    promptSnippet: 'Enable the tool groups needed for this turn.',
    description: 'Enable groups for this turn, including later steps. files reads and searches, skills includes instructions, context folds or restores tool results. Load only what is needed.',
    parameters: { type: 'object', properties: { groups: { type: 'array', minItems: 1, maxItems: Object.keys(groups).length,
      items: { type: 'string', enum: Object.keys(groups) } } }, required: ['groups'], additionalProperties: false },
  };
}
