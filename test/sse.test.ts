import assert from 'node:assert/strict';
import test from 'node:test';
import { SseParser, type SseEvent } from '../src/ocga/sse';

test('parses SSE events across chunks, CRLF and comments', () => {
  const events: SseEvent[] = [];
  const parser = new SseParser((event) => events.push(event));

  parser.feed('event: message\r\ndata: {"a":');
  parser.feed('1}\r\n\r\n: keep-alive\n\n');
  parser.feed('data: line1\ndata: line2\n');
  parser.feed('\n');
  parser.feed('data: tail');
  parser.end();

  assert.deepEqual(events, [
    { event: 'message', data: '{"a":1}' },
    { event: undefined, data: 'line1\nline2' },
    { event: undefined, data: 'tail' },
  ]);
});

test('dispatches multiple events in one chunk', () => {
  const events: SseEvent[] = [];
  const parser = new SseParser((event) => events.push(event));
  parser.feed('data: [DONE]\n\ndata: second\n\n');
  parser.end();

  assert.deepEqual(
    events.map((event) => event.data),
    ['[DONE]', 'second'],
  );
});
