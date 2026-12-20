import { createHash } from 'node:crypto';
import {
  createTokenizer,
  getRegexByEncoder,
  getSpecialTokensByEncoder,
  type TikTokenizer,
} from '@microsoft/tiktokenizer';
import type { ChatCompletionRequestBody } from './convert/types';

const IMAGE_DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i;
const IMAGE_MIME_RE = /^image\//i;
const TEXT_MIME_RE = /^text\//i;

const MESSAGE_OVERHEAD_TOKENS = 3;
const SYSTEM_MESSAGE_OVERHEAD_TOKENS = 28;
const TOOL_BASE_OVERHEAD_TOKENS = 16;
const TOOL_ITEM_OVERHEAD_TOKENS = 8;
const TOOL_ESTIMATE_FACTOR = 1.1;
const MAX_OBJECT_DEPTH = 64;
const STREAMING_BATCH_CHARS = 512;
const STREAMING_BATCH_MS = 500;
const TEXT_CACHE_MAX_ENTRIES = 2000;
const TEXT_CACHE_MAX_CHARS = 4_000_000;
const DEFAULT_BASELINE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BASELINE_ENTRIES = 64;
const MAX_IMAGE_HEADER_BASE64_CHARS = Math.ceil((512 * 1024) / 3) * 4;
const IGNORED_DATA_MIME_TYPES = new Set(['cache_control', 'stateful_marker']);

type ImageDetail = 'low' | 'high' | 'auto';

let tokenizerRanksPath: string | undefined;
let cachedTokenizer: TikTokenizer | undefined;
let failedTokenizerRanksPath: string | undefined;
const textTokenCache = new Map<string, number>();
let cachedTextChars = 0;

/**
 * Configures the `o200k_base.tiktoken` ranks file used for token estimation.
 * Pass `undefined` to fall back to the coarse character heuristic.
 */
export function configureTokenizerRanks(ranksPath: string | undefined): void {
  tokenizerRanksPath = ranksPath;
  cachedTokenizer = undefined;
  failedTokenizerRanksPath = undefined;
  textTokenCache.clear();
  cachedTextChars = 0;
}

function getTokenizer(): TikTokenizer | undefined {
  if (cachedTokenizer) {
    return cachedTokenizer;
  }
  const ranksPath = tokenizerRanksPath;
  if (!ranksPath || failedTokenizerRanksPath === ranksPath) {
    return undefined;
  }
  try {
    cachedTokenizer = createTokenizer(
      ranksPath,
      getSpecialTokensByEncoder('o200k_base'),
      getRegexByEncoder('o200k_base'),
    );
    return cachedTokenizer;
  } catch {
    failedTokenizerRanksPath = ranksPath;
    return undefined;
  }
}

function getCachedTextTokens(text: string): number | undefined {
  const cached = textTokenCache.get(text);
  if (cached === undefined) {
    return undefined;
  }
  textTokenCache.delete(text);
  textTokenCache.set(text, cached);
  return cached;
}

function cacheTextTokens(text: string, tokens: number): void {
  if (text.length > TEXT_CACHE_MAX_CHARS) {
    return;
  }
  const previous = textTokenCache.get(text);
  if (previous !== undefined) {
    textTokenCache.delete(text);
    cachedTextChars -= text.length;
  }
  textTokenCache.set(text, tokens);
  cachedTextChars += text.length;
  while (textTokenCache.size > TEXT_CACHE_MAX_ENTRIES || cachedTextChars > TEXT_CACHE_MAX_CHARS) {
    const oldest = textTokenCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    textTokenCache.delete(oldest);
    cachedTextChars -= oldest.length;
  }
}

function estimateTextTokensHeuristic(text: string): number {
  if (!text) {
    return 0;
  }
  let nonAscii = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) {
      nonAscii += 1;
    }
  }
  return Math.max(1, Math.ceil((text.length - nonAscii) / 4) + nonAscii);
}

/**
 * Token estimate backed by the o200k_base tokenizer when its ranks file is
 * configured, falling back to a coarse non-ASCII/ASCII heuristic otherwise.
 */
export function estimateTextTokens(text: string): number {
  if (!text) {
    return 0;
  }
  const cached = getCachedTextTokens(text);
  if (cached !== undefined) {
    return cached;
  }
  let tokens: number;
  const tokenizer = getTokenizer();
  if (tokenizer) {
    try {
      tokens = tokenizer.encode(text).length;
    } catch {
      tokens = estimateTextTokensHeuristic(text);
    }
  } else {
    tokens = estimateTextTokensHeuristic(text);
  }
  cacheTextTokens(text, tokens);
  return tokens;
}

/**
 * Incremental estimator for streaming output. Text is buffered and encoded in
 * batches (token boundaries crossing deltas are minor); pending text uses the
 * cheap heuristic so live progress stays responsive.
 */
export class IncrementalTokenEstimator {
  private tokens = 0;
  private pending = '';
  private lastFlushAt = Date.now();

  constructor(
    private readonly batchChars = STREAMING_BATCH_CHARS,
    private readonly batchMs = STREAMING_BATCH_MS,
  ) {}

  add(text: string): number {
    if (!text) {
      return this.value();
    }
    this.pending += text;
    const now = Date.now();
    if (this.pending.length >= this.batchChars || now - this.lastFlushAt >= this.batchMs) {
      this.flush(now);
    }
    return this.value();
  }

  flush(now = Date.now()): number {
    if (this.pending) {
      this.tokens += estimateTextTokens(this.pending);
      this.pending = '';
    }
    this.lastFlushAt = now;
    return this.value();
  }

  value(): number {
    if (!this.pending) {
      return this.tokens;
    }
    return this.tokens + estimateTextTokensHeuristic(this.pending);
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

function estimateNonImageBinaryTokens(byteLength: number): number {
  if (!byteLength) {
    return 0;
  }
  return Math.min(200, 20 + Math.ceil(byteLength / 16384));
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUInt16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function getImageDimensionsFromBytes(
  bytes: Uint8Array,
  mimeType: string,
): { width: number; height: number } {
  const mt = mimeType.toLowerCase();

  if (mt === 'image/png') {
    if (bytes.length < 24) {
      throw new Error('PNG too small');
    }
    return { width: readUInt32BE(bytes, 16), height: readUInt32BE(bytes, 20) };
  }

  if (mt === 'image/gif') {
    if (bytes.length < 10) {
      throw new Error('GIF too small');
    }
    return { width: readUInt16LE(bytes, 6), height: readUInt16LE(bytes, 8) };
  }

  if (mt === 'image/jpeg' || mt === 'image/jpg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new Error('Invalid JPEG');
    }
    let offset = 2;
    while (offset + 4 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = readUInt16BE(bytes, offset);
      if (marker === 0xffd8 || marker === 0xffd9) {
        offset += 2;
        continue;
      }
      if (offset + 4 >= bytes.length) {
        break;
      }
      const segmentLength = readUInt16BE(bytes, offset + 2);
      if (marker >= 0xffc0 && marker <= 0xffc2) {
        if (offset + 9 >= bytes.length) {
          break;
        }
        return {
          height: readUInt16BE(bytes, offset + 5),
          width: readUInt16BE(bytes, offset + 7),
        };
      }
      offset += 2 + segmentLength;
    }
    throw new Error('JPEG dimensions not found');
  }

  if (mt === 'image/webp') {
    if (bytes.length < 16) {
      throw new Error('WEBP too small');
    }
    const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (riff !== 'RIFF' || webp !== 'WEBP') {
      throw new Error('Invalid WEBP');
    }
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const fourcc = String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
      );
      const size = readUInt32LE(bytes, offset + 4);
      const dataStart = offset + 8;
      if (dataStart + size > bytes.length) {
        break;
      }
      if (fourcc === 'VP8X') {
        if (size < 10) {
          throw new Error('Invalid VP8X');
        }
        return {
          width: 1 + (bytes[dataStart + 4] | (bytes[dataStart + 5] << 8) | (bytes[dataStart + 6] << 16)),
          height: 1 + (bytes[dataStart + 7] | (bytes[dataStart + 8] << 8) | (bytes[dataStart + 9] << 16)),
        };
      }
      if (fourcc === 'VP8 ') {
        if (size >= 10) {
          const width = (readUInt16LE(bytes, dataStart + 6) & 0x3fff) >>> 0;
          const height = (readUInt16LE(bytes, dataStart + 8) & 0x3fff) >>> 0;
          if (width > 0 && height > 0) {
            return { width, height };
          }
        }
      }
      if (fourcc === 'VP8L') {
        if (size >= 5 && bytes[dataStart] === 0x2f) {
          const bits = readUInt32LE(bytes, dataStart + 1);
          return {
            width: (bits & 0x3fff) + 1,
            height: ((bits >> 14) & 0x3fff) + 1,
          };
        }
      }
      offset = dataStart + size + (size % 2);
    }
    throw new Error('WEBP dimensions not found');
  }

  if (mt === 'image/bmp') {
    if (bytes.length < 26) {
      throw new Error('BMP too small');
    }
    const width = readUInt32LE(bytes, 18) | 0;
    const height = Math.abs(readUInt32LE(bytes, 22) | 0);
    if (width <= 0 || height <= 0) {
      throw new Error('Invalid BMP');
    }
    return { width, height };
  }

  throw new Error(`Unsupported image format: ${mimeType}`);
}

function calculateOpenAIVisionImageTokenCost(
  width: number,
  height: number,
  detail: ImageDetail,
): number {
  if (detail === 'low') {
    return 85;
  }
  let resolvedWidth = width;
  let resolvedHeight = height;
  if (resolvedWidth > 2048 || resolvedHeight > 2048) {
    const scale = 2048 / Math.max(resolvedWidth, resolvedHeight);
    resolvedWidth = Math.round(resolvedWidth * scale);
    resolvedHeight = Math.round(resolvedHeight * scale);
  }
  const scale = 768 / Math.min(resolvedWidth, resolvedHeight);
  resolvedWidth = Math.round(resolvedWidth * scale);
  resolvedHeight = Math.round(resolvedHeight * scale);
  const tiles = Math.ceil(resolvedWidth / 512) * Math.ceil(resolvedHeight / 512);
  return tiles * 170 + 85;
}

export function estimateImageTokensFromBytes(
  bytes: Uint8Array,
  mimeType: string,
  detail: ImageDetail = 'auto',
): number {
  try {
    const { width, height } = getImageDimensionsFromBytes(bytes, mimeType);
    if (width > 0 && height > 0) {
      return calculateOpenAIVisionImageTokenCost(width, height, detail);
    }
  } catch {
    // Fall through to the bounded binary estimate for unknown formats.
  }
  return estimateNonImageBinaryTokens(bytes.byteLength);
}

function imageWrapperTokens(mimeType: string): number {
  return estimateTextTokens(`{"type":"image_url","image_url":{"url":"data:${mimeType};base64,"}}`);
}

export function estimateImagePartTokens(
  bytes: Uint8Array,
  mimeType: string,
  detail: ImageDetail = 'auto',
): number {
  return estimateImageTokensFromBytes(bytes, mimeType, detail) + imageWrapperTokens(mimeType);
}

function decodeBase64Bytes(payload: string): Uint8Array {
  try {
    return Buffer.from(payload, 'base64');
  } catch {
    return new Uint8Array();
  }
}

function estimateImageDataUrlTokens(url: string): number | undefined {
  if (!url.startsWith('data:')) {
    return undefined;
  }
  const match = IMAGE_DATA_URL_RE.exec(url);
  if (!match) {
    return undefined;
  }
  const mimeType = match[1];
  const payloadStart = match[0].length;
  const payload = url.slice(payloadStart, payloadStart + MAX_IMAGE_HEADER_BASE64_CHARS);
  return estimateImagePartTokens(decodeBase64Bytes(payload), mimeType);
}

function isBufferJson(value: unknown): value is { type: 'Buffer'; data: number[] } {
  if (!isRecord(value)) {
    return false;
  }
  return value.type === 'Buffer' && Array.isArray(value.data) && value.data.every((item) => typeof item === 'number');
}

function getBinaryByteLength(value: unknown): number {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value.byteLength;
  }
  if (ArrayBuffer.isView(value)) {
    return value.byteLength;
  }
  if (isBufferJson(value)) {
    return value.data.length;
  }
  return 0;
}

function getBinaryUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (isBufferJson(value)) {
    return Uint8Array.from(value.data);
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'number')) {
    return Uint8Array.from(value as number[]);
  }
  return undefined;
}

function isDataPartLike(value: Record<string, unknown>): value is Record<string, unknown> & {
  mimeType: string;
  data: unknown;
} {
  return typeof value.mimeType === 'string' && 'data' in value;
}

function isThinkingPartLike(value: Record<string, unknown>): boolean {
  if (!('value' in value) || !('id' in value || 'metadata' in value)) {
    return false;
  }
  const inner = value.value;
  return (
    typeof inner === 'string' ||
    (Array.isArray(inner) && inner.every((item) => typeof item === 'string'))
  );
}

function decodeTextBytes(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function countDataPartTokens(part: Record<string, unknown>, depth: number): number {
  const mimeType = typeof part.mimeType === 'string' ? part.mimeType : '';
  if (IGNORED_DATA_MIME_TYPES.has(mimeType.toLowerCase())) {
    return 0;
  }
  const bytes = getBinaryUint8Array(part.data);
  if (bytes) {
    if (IMAGE_MIME_RE.test(mimeType)) {
      return estimateImagePartTokens(bytes, mimeType);
    }
    if (TEXT_MIME_RE.test(mimeType)) {
      return estimateTextTokens(decodeTextBytes(bytes));
    }
    return estimateTextTokens(mimeType) + estimateNonImageBinaryTokens(bytes.byteLength);
  }
  if (typeof part.data === 'string') {
    if (IMAGE_MIME_RE.test(mimeType)) {
      const dataUrlTokens = estimateImageDataUrlTokens(part.data);
      if (dataUrlTokens !== undefined) {
        return dataUrlTokens;
      }
      return estimateImagePartTokens(decodeBase64Bytes(part.data), mimeType);
    }
    if (TEXT_MIME_RE.test(mimeType)) {
      return estimateTextTokens(part.data);
    }
    return estimateTextTokens(mimeType) + estimateTextTokens(part.data);
  }
  return estimateTextTokens(mimeType) + countValueTokens(part.data, depth + 1);
}

function estimateStringValueTokens(value: string): number {
  if (value.startsWith('data:')) {
    const imageTokens = estimateImageDataUrlTokens(value);
    if (imageTokens !== undefined) {
      return imageTokens;
    }
  }
  return estimateTextTokens(value);
}

function countValueTokens(value: unknown, depth: number): number {
  if (value === null || value === undefined) {
    return 0;
  }
  if (typeof value === 'string') {
    return estimateStringValueTokens(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return estimateTextTokens(String(value));
  }
  if (typeof value === 'bigint') {
    return estimateTextTokens(value.toString());
  }
  const binaryLength = getBinaryByteLength(value);
  if (binaryLength > 0) {
    return estimateNonImageBinaryTokens(binaryLength);
  }
  if (depth >= MAX_OBJECT_DEPTH) {
    return 0;
  }
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) {
      total += countValueTokens(item, depth + 1);
    }
    return total;
  }
  if (!isRecord(value)) {
    return 0;
  }
  if (isDataPartLike(value)) {
    return countDataPartTokens(value, depth);
  }
  if (isThinkingPartLike(value)) {
    const inner = value.value;
    return estimateTextTokens(
      typeof inner === 'string' ? inner : (inner as readonly string[]).join(''),
    );
  }
  let total = depth === 0 ? MESSAGE_OVERHEAD_TOKENS : 0;
  for (const entry of Object.values(value)) {
    total += countValueTokens(entry, depth + 1);
  }
  return total;
}

export function estimatePartsTokens(parts: readonly unknown[]): number {
  let total = 0;
  for (const part of parts) {
    total += countValueTokens(part, 1);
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
  return countValueTokens(message, 0);
}

function extractSystemText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return content === undefined ? '' : safeStringify(content);
  }
  let text = '';
  for (const part of content) {
    if (typeof part === 'string') {
      text += part;
    } else if (isRecord(part)) {
      if (typeof part.value === 'string') {
        text += part.value;
      } else if (typeof part.text === 'string') {
        text += part.text;
      }
    }
  }
  return text;
}

function estimateToolsTokens(tools: readonly unknown[] | undefined): number {
  if (!tools || tools.length === 0) {
    return 0;
  }
  let total = TOOL_BASE_OVERHEAD_TOKENS;
  for (const tool of tools) {
    total += TOOL_ITEM_OVERHEAD_TOKENS;
    if (!isRecord(tool)) {
      continue;
    }
    const descriptor = isRecord(tool.function) ? tool.function : tool;
    if (typeof descriptor.name === 'string') {
      total += estimateTextTokens(descriptor.name);
    }
    if (typeof descriptor.description === 'string') {
      total += estimateTextTokens(descriptor.description);
    }
    const schema =
      'parameters' in descriptor
        ? descriptor.parameters
        : 'inputSchema' in descriptor
          ? descriptor.inputSchema
          : undefined;
    if (schema !== undefined) {
      total += estimateTextTokens(safeStringify(schema));
    }
  }
  return Math.floor(total * TOOL_ESTIMATE_FACTOR);
}

/**
 * Estimates prompt tokens from the OpenAI-compatible request body that is
 * actually sent upstream (including injected assistant reasoning).
 */
export function estimateChatRequestTokens(
  body: Pick<ChatCompletionRequestBody, 'messages' | 'tools'>,
): number {
  let systemText = '';
  let messageTokens = 0;
  for (const message of body.messages) {
    if (isRecord(message) && message.role === 'system') {
      systemText += extractSystemText(message.content);
      continue;
    }
    messageTokens += countValueTokens(message, 0);
  }
  let total = messageTokens;
  if (systemText) {
    total += estimateTextTokens(systemText) + SYSTEM_MESSAGE_OVERHEAD_TOKENS;
  }
  total += estimateToolsTokens(body.tools);
  return total;
}

export interface PromptEstimateSnapshot {
  readonly signature: string;
  readonly messageCount: number;
  readonly chainHash: string;
}

export interface PromptTokenEstimate {
  readonly tokens: number;
  readonly usedBaseline: boolean;
  readonly snapshot: PromptEstimateSnapshot;
}

interface PromptEstimateEntry extends PromptEstimateSnapshot {
  readonly promptTokens: number;
  readonly recordedAt: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function requestSignature(body: ChatCompletionRequestBody): string {
  return sha256(
    safeStringify({
      model: body.model,
      tools: body.tools ?? [],
      tool_choice: body.tool_choice ?? null,
      reasoning_effort: body.reasoning_effort ?? null,
      thinking: body.thinking ?? null,
    }),
  );
}

function serializeMessage(message: unknown): string {
  try {
    const serialized = JSON.stringify(message);
    return typeof serialized === 'string' ? serialized : String(serialized);
  } catch {
    return String(message);
  }
}

function buildMessageChain(messages: readonly unknown[]): string[] {
  const chain: string[] = [];
  let previous = '';
  for (const message of messages) {
    previous = sha256(`${previous}\u0000${serializeMessage(message)}`);
    chain.push(previous);
  }
  return chain;
}

/**
 * Prompt token estimator aligned with GCMP:
 * - Full estimation re-encodes the wire request with the o200k tokenizer and
 *   applies OpenAI/VS Code message, system prompt and tool definition overheads.
 * - Incremental estimation reuses the previous request's actual `prompt_tokens`
 *   when the message prefix, tools and request options are unchanged, adding
 *   only the newly appended messages.
 */
export class PromptTokenEstimator {
  private readonly entries: PromptEstimateEntry[] = [];

  constructor(
    private readonly maxEntries = DEFAULT_MAX_BASELINE_ENTRIES,
    private readonly ttlMs = DEFAULT_BASELINE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  estimate(body: ChatCompletionRequestBody): PromptTokenEstimate {
    this.prune();
    const messages = body.messages;
    const chain = buildMessageChain(messages);
    const signature = requestSignature(body);
    const snapshot: PromptEstimateSnapshot = {
      signature,
      messageCount: messages.length,
      chainHash: chain[chain.length - 1] ?? '',
    };

    let baseline: PromptEstimateEntry | undefined;
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (
        entry.signature !== signature ||
        entry.messageCount === 0 ||
        entry.messageCount > messages.length
      ) {
        continue;
      }
      if (chain[entry.messageCount - 1] !== entry.chainHash) {
        continue;
      }
      if (!baseline || entry.messageCount > baseline.messageCount) {
        baseline = entry;
      }
    }

    if (baseline) {
      let delta = 0;
      for (let index = baseline.messageCount; index < messages.length; index += 1) {
        delta += countValueTokens(messages[index], 0);
      }
      return { tokens: baseline.promptTokens + delta, usedBaseline: true, snapshot };
    }

    return { tokens: estimateChatRequestTokens(body), usedBaseline: false, snapshot };
  }

  remember(snapshot: PromptEstimateSnapshot, promptTokens: number): void {
    if (snapshot.messageCount <= 0 || !Number.isFinite(promptTokens) || promptTokens <= 0) {
      return;
    }
    const recordedAt = this.now();
    const existingIndex = this.entries.findIndex(
      (entry) =>
        entry.signature === snapshot.signature &&
        entry.messageCount === snapshot.messageCount &&
        entry.chainHash === snapshot.chainHash,
    );
    if (existingIndex >= 0) {
      this.entries.splice(existingIndex, 1);
    }
    this.entries.push({
      ...snapshot,
      promptTokens: Math.round(promptTokens),
      recordedAt,
    });
    this.prune();
    while (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }
  }

  clear(): void {
    this.entries.length = 0;
  }

  private prune(): void {
    const now = this.now();
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      if (now - this.entries[index].recordedAt > this.ttlMs) {
        this.entries.splice(index, 1);
      }
    }
  }
}
