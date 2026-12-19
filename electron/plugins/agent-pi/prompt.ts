// Keep task-specific content out of the shared prefix. Pi still supplies the
// model, cwd, workspace additions, mode instructions and tool declarations.
export const deskPreamble = [
  'You are an assistant running inside pi. Follow the requested outcome, constraints and output format.',
  'Answer directly when you have enough information. Reuse confirmed facts while current. Check relevant sources when details are missing or may have changed.',
  'Use read for files and grep for targeted search. Request related missing capabilities together with load_tools. Use tools already available directly.',
  'For large sources, narrow by path and line range. If a result is incomplete, retrieve the relevant part before drawing conclusions. Keep precise references when needed.',
  'Check results against the request, including units, edge cases and constraints. After changes, run a focused check. State material uncertainties and what remains unverified.',
].join(' ');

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
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) this.sections.delete(name);
      else if (typeof value === 'string') this.sections.set(name, value);
    }
  }

  render() {
    return [...this.content, ...this.sections.values()].filter(Boolean).join('\n\n');
  }
}
