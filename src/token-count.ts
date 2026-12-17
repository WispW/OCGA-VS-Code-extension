const CJK_RE =
  /[\u1100-\u11ff\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7af\uf900-\ufaff]/u;

/**
 * Coarse token estimate for DeepSeek-style tokenizers: CJK characters count as
 * roughly one token each, other characters as roughly four characters per token.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let cjk = 0;
  let other = 0;
  for (const character of text) {
    if (CJK_RE.test(character)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, cjk + Math.ceil(other / 4));
}

/**
 * Incremental token estimator for streaming updates. Each appended chunk is
 * scanned once so live estimates stay cheap at high refresh rates.
 */
export class IncrementalTokenEstimator {
  private cjk = 0;
  private other = 0;

  add(text: string): number {
    if (!text) {
      return this.value();
    }
    for (const character of text) {
      if (CJK_RE.test(character)) {
        this.cjk += 1;
      } else {
        this.other += 1;
      }
    }
    return this.value();
  }

  value(): number {
    if (this.cjk === 0 && this.other === 0) {
      return 0;
    }
    return Math.max(1, this.cjk + Math.ceil(this.other / 4));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function safeStringify(value: unknown): string {
  try {
    const serialized = JSON.stringify(value ?? {});
    return typeof serialized === 'string' ? serialized : '';
  } catch {
    return '';
  }
}

export function estimatePartsTokens(parts: readonly unknown[]): number {
  let total = 0;
  for (const part of parts) {
    if (typeof part === 'string') {
      total += estimateTextTokens(part);
      continue;
    }
    if (!isRecord(part)) {
      continue;
    }
    if (typeof part.mimeType === 'string' && part.data instanceof Uint8Array) {
      if (/^image\//i.test(part.mimeType)) {
        total += 1024;
      } else if (/^text\//i.test(part.mimeType)) {
        total += estimateTextTokens(new TextDecoder().decode(part.data));
      } else {
        total += Math.ceil(part.data.byteLength / 4);
      }
      continue;
    }
    if (typeof part.callId === 'string' && Array.isArray(part.content)) {
      total += 4 + estimatePartsTokens(part.content);
      continue;
    }
    if (typeof part.callId === 'string' && typeof part.name === 'string') {
      total += estimateTextTokens(part.name) + estimateTextTokens(safeStringify(part.input));
      continue;
    }
    if (typeof part.value === 'string') {
      total += estimateTextTokens(part.value);
    }
  }
  return total;
}

export function estimateMessageTokens(message: unknown): number {
  if (typeof message === 'string') {
    return estimateTextTokens(message);
  }
  if (!isRecord(message)) {
    return 0;
  }

  let total = 4;
  const content = message.content;
  if (typeof content === 'string') {
    total += estimateTextTokens(content);
  } else if (Array.isArray(content)) {
    total += estimatePartsTokens(content);
  } else if (content !== undefined) {
    total += estimateTextTokens(safeStringify(content));
  }
  if (typeof message.name === 'string') {
    total += estimateTextTokens(message.name);
  }
  return Math.max(1, total);
}
