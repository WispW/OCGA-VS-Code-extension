import assert from 'node:assert/strict';
import test from 'node:test';
import { ReasoningCache } from '../src/reasoning';

test('remembers reasoning for multiple tool call ids and evicts LRU entries', () => {
  const cache = new ReasoningCache(2, 1000);
  cache.remember(['call_1', 'call_2'], 'r1');
  cache.remember(['call_3'], 'r3');

  // call_1 is the oldest entry and is evicted when call_3 is inserted.
  assert.equal(cache.get('call_1'), undefined);
  // Reading call_2 refreshes it, so inserting call_4 evicts call_3 instead.
  assert.equal(cache.get('call_2'), 'r1');
  cache.remember(['call_4'], 'r4');
  assert.equal(cache.get('call_2'), 'r1');
  assert.equal(cache.get('call_3'), undefined);
  assert.equal(cache.get('call_4'), 'r4');
});

test('enforces total character budget and supports clearing', () => {
  const cache = new ReasoningCache(10, 5);
  cache.remember(['a'], '12345');
  assert.equal(cache.get('a'), '12345');
  cache.remember(['b'], '12');
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('b'), '12');

  cache.clear();
  assert.equal(cache.get('b'), undefined);
});
