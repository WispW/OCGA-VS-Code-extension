import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateMessageTokens, estimateTextTokens, IncrementalTokenEstimator } from '../src/token-count';

test('incremental estimator matches whole-text estimates across chunks', () => {
  const chunks = ['Hello', ' ', 'world', ' 你好', '世界'];
  const estimator = new IncrementalTokenEstimator();
  assert.equal(estimator.value(), 0);
  let joined = '';
  for (const chunk of chunks) {
    joined += chunk;
    estimator.add(chunk);
  }
  assert.equal(estimator.value(), estimateTextTokens(joined));
  assert.equal(new IncrementalTokenEstimator().add(''), 0);
});

test('estimates token counts for text and messages', () => {
  assert.equal(estimateTextTokens(''), 0);
  assert.ok(estimateTextTokens('hello world') > 0);
  assert.ok(estimateTextTokens('你好世界') >= 4);
  assert.ok(estimateTextTokens('你好') > estimateTextTokens('ab'));

  const messageTokens = estimateMessageTokens({
    role: 1,
    content: [
      { value: 'hello' },
      { callId: 'call_1', name: 'tool', input: { x: 1 } },
      { mimeType: 'image/png', data: Uint8Array.from([1, 2, 3]) },
    ],
  });
  assert.ok(messageTokens > 1024);
  assert.equal(estimateMessageTokens('hello'), estimateTextTokens('hello'));
  assert.equal(estimateMessageTokens(null), 0);
});
