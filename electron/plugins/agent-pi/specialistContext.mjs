import { specialistInstructions, specialistCheck } from './specialists.mjs';
import { deskPreamble, displayPreamble } from './prompt.ts';
import { projectTaskTools } from './router.mjs';

// Pi persists system section changes. Keep the original timeline on disk but
// expose a single current specialty, including when returning to efficiency.
// Workspace and permission instructions stay in their original positions.
export function projectSpecialist(messages, harness, canEdit) {
  const procedure = specialistInstructions(harness);
  const check = canEdit && specialistCheck(harness);
  const task = messages.findLastIndex(m => m.role === 'system' && Object.hasOwn(m.sections ?? {}, 'pi_task'));
  if (!procedure && task < 0 && !messages.some(m => m.role === 'system' && Object.hasOwn(m.sections ?? {}, 'pi_check'))) {
    return messages;
  }
  const output = [];
  let head = true;
  let pending = false;
  // Switching specialty or revoking editing starts a new scope. Keep at most
  // one check in this scope, even if the tab later regains write access.
  const boundary = Math.max(task, messages.findLastIndex(m => m.role === 'system' &&
    m.toolsRemoved?.some(t => t.name === 'edit' || t.name === 'write')));
  if (messages[0]?.sections?.preamble === deskPreamble) messages = projectTaskTools(messages, task);
  let checked = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'system') {
      const { pi_task, pi_check, ...sections } = message.sections ?? {};
      const changed = pi_task !== undefined || pi_check !== undefined;
      if (head && typeof sections.preamble === 'string') {
        sections.preamble = displayPreamble(sections.preamble, !!procedure);
      }
      if (head && procedure) sections.pi_task = '<pi_task>\n' + procedure + '\n</pi_task>';
      // An update consisting only of the old task section has no other effect.
      if (!head && changed && !Object.keys(sections).length && !message.content?.length &&
          !message.toolsAdded?.length && !message.toolsRemoved?.length) continue;
      output.push(changed || (head && procedure) ? { ...message, sections } : message);
      head = false;
      continue;
    }
    output.push(message);
    if (message.role !== 'toolResult') continue;
    if (check && !checked && i > boundary && message.details?.deskCheck === harness && !message.isError &&
        (message.toolName === 'edit' || message.toolName === 'write')) pending = true;
    if (pending && messages[i + 1]?.role !== 'toolResult') {
      // Only trusted static text can be elevated. Never split a batch of tool
      // results or request a new inference solely to perform the check.
      output.push({ role: 'system', content: '', sections: { pi_check: '<pi_check>\n' + check + '\n</pi_check>' },
        timestamp: message.timestamp });
      checked = true;
      pending = false;
    }
  }
  return output;
}
