import assert from 'node:assert/strict';
import test from 'node:test';
import { validateAndNormalizeBaseUrl } from '../src/base-url';

test('validates and normalizes base URLs', () => {
  assert.deepEqual(validateAndNormalizeBaseUrl('  http://127.0.0.1:8787/  '), {
    ok: true,
    normalized: 'http://127.0.0.1:8787',
  });
  assert.deepEqual(validateAndNormalizeBaseUrl('http://127.0.0.1:8787/v1'), {
    ok: true,
    normalized: 'http://127.0.0.1:8787',
  });
  assert.deepEqual(validateAndNormalizeBaseUrl('https://ocga.example.com/v1/chat/completions'), {
    ok: true,
    normalized: 'https://ocga.example.com',
  });
  assert.deepEqual(validateAndNormalizeBaseUrl('https://example.com/ocga/v1/models/'), {
    ok: true,
    normalized: 'https://example.com/ocga',
  });
});

test('rejects invalid base URLs', () => {
  assert.equal(validateAndNormalizeBaseUrl('').ok, false);
  assert.equal(validateAndNormalizeBaseUrl('not a url').ok, false);
  assert.equal(validateAndNormalizeBaseUrl('ftp://example.com').ok, false);
  assert.equal(validateAndNormalizeBaseUrl('https://user:pass@example.com').ok, false);
  assert.equal(validateAndNormalizeBaseUrl('https://example.com/?q=1').ok, false);
  assert.equal(validateAndNormalizeBaseUrl('https://example.com/#frag').ok, false);
});
