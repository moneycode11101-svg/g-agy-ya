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
