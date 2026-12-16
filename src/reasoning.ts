/**
 * Small in-memory LRU cache for upstream `reasoning_content`.
 *
 * DeepSeek-style reasoning models require the previous assistant message's
 * `reasoning_content` to be sent back during multi-turn tool-calling requests.
 * The stable VS Code provider API does not expose thinking parts, so we keep
 * the content keyed by tool call id and re-inject it on the next request.
 */
export class ReasoningCache {
  private readonly entries = new Map<string, string>();
  private totalChars = 0;

  constructor(
    private readonly maxEntries = 500,
    private readonly maxChars = 4_000_000,
  ) {}

  get(callId: string): string | undefined {
    const value = this.entries.get(callId);
    if (value === undefined) {
      return undefined;
    }
    this.entries.delete(callId);
    this.entries.set(callId, value);
    return value;
  }

  remember(callIds: Iterable<string>, reasoning: string): void {
    if (!reasoning) {
      return;
    }
    for (const callId of callIds) {
      if (!callId) {
        continue;
      }
      const previous = this.entries.get(callId);
      if (previous !== undefined) {
        this.totalChars -= previous.length;
        this.entries.delete(callId);
      }
      this.entries.set(callId, reasoning);
      this.totalChars += reasoning.length;
    }
    this.evict();
  }

  clear(): void {
    this.entries.clear();
    this.totalChars = 0;
  }

  private evict(): void {
    while ((this.entries.size > this.maxEntries || this.totalChars > this.maxChars) && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const value = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (value !== undefined) {
        this.totalChars -= value.length;
      }
    }
  }
}
