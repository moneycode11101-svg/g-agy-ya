// Keep task-specific content out of the shared prefix. Pi still supplies the
// model, cwd, workspace additions, mode instructions and tool declarations.
export const deskPreamble = [
  'You are an assistant running inside pi. Follow the requested outcome, constraints and output format.',
  'Answer directly when you have enough information. Reuse confirmed facts while current. Check relevant sources when details are missing or may have changed.',
  'Use read for files and grep for targeted search. Request related missing capabilities together with load_tools. Use tools already available directly.',
  'For large sources, narrow by path and line range. If a result is incomplete, retrieve the relevant part before drawing conclusions. Keep precise references when needed.',
  'Check results against the request, including units, edge cases and constraints. After changes, run a focused check. State material uncertainties and what remains unverified.',
].join(' ');

// The task procedure supplies its own verification steps. Keep the equivalent
// shared guidance short and leave the default prefix and SDK transcript intact.
export const specialistPreamble = [
  'Follow the requested outcome, constraints and format. Answer directly when ready. Reuse confirmed facts while current. Verify missing or changing details at source.',
  'Use read and grep. Use active tools directly. Batch missing groups via load_tools. Narrow by path and line. Retrieve missing evidence before concluding.',
  'Test changes. Cite precise sources when needed. Flag uncertainty and unverified work.',
].join(' ');

export function displayPreamble(value: string, specialized: boolean) {
  return specialized && value === deskPreamble ? specialistPreamble : value;
}

// The existing prompt is the version marker. Never copy arbitrary persisted
// text into an instruction or rewrite a conversation created with stock Pi.
type PromptSnapshot = { role?: string; sections?: Record<string, unknown> };

export function hasDeskPreamble(history: ReadonlyArray<{
  type: string; message?: PromptSnapshot; systemMessage?: PromptSnapshot;
}>) {
  for (let i = history.length - 1; i >= 0; --i) {
    const entry = history[i];
    const message = entry.type === 'compaction' ? entry.systemMessage
      : entry.type === 'message' ? entry.message : undefined;
    if (message?.role === 'system' && typeof message.sections?.preamble === 'string') {
      return message.sections.preamble === deskPreamble;
    }
  }
  return false;
}

// Pi stores the first prompt and subsequent named section changes separately.
export class PiPrompt {
  private content: string[] = [];
  private sections = new Map<string, string>();

  apply(message: { role: string; content?: unknown; sections?: Record<string, unknown> }) {
    if (message.role !== 'system') return;
    const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
      ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
    if (text) this.content.push(text);
    // projectSpecialist places the active procedure at the end of the first
    // system message. Reserve that position even if selected several turns later.
    const { pi_task, ...rest } = message.sections ?? {};
    for (const [name, value] of Object.entries(rest)) {
      if (value === null) this.sections.delete(name);
      else if (typeof value === 'string') this.sections.set(name, value);
    }
    if (typeof pi_task === 'string' || pi_task === null || !this.sections.has('pi_task')) {
      this.sections.set('pi_task', typeof pi_task === 'string' ? pi_task : '');
    }
  }

  render() {
    const specialized = !!this.sections.get('pi_task');
    const parts = Array.from(this.sections, ([name, value]) =>
      name === 'preamble' ? displayPreamble(value, specialized) : value);
    return [...this.content, ...parts].filter(Boolean).join('\n\n');
  }
}
