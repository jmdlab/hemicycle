import test from 'node:test';
import assert from 'node:assert/strict';
import { isChanged, failureSummary } from '../scripts/poll.mjs';

test('same ETag → unchanged', () => {
  assert.equal(isChanged({ etag: '"a"', lastModified: 'x' }, { etag: '"a"', lastModified: 'y' }), false);
});
test('same Last-Modified, no ETag → unchanged', () => {
  assert.equal(isChanged({ etag: null, lastModified: 'x' }, { etag: '"a"', lastModified: 'x' }), false);
});
test('new ETag and new Last-Modified → changed', () => {
  assert.equal(isChanged({ etag: '"b"', lastModified: 'z' }, { etag: '"a"', lastModified: 'y' }), true);
});
test('HEAD failed → not treated as a change', () => {
  assert.equal(isChanged(null, { etag: '"a"' }), false);
});
test('never downloaded → changed', () => {
  assert.equal(isChanged({ etag: '"a"' }, undefined), true);
});
test('stale cache node (older Last-Modified, other ETag) → not a change', () => {
  const ours = { etag: '"new"', lastModified: 'Fri, 30 Oct 2026 23:25:29 GMT' };
  assert.equal(isChanged({ etag: '"old"', lastModified: 'Fri, 30 Oct 2026 17:25:51 GMT' }, ours), false);
});
test('newer Last-Modified → change', () => {
  const ours = { etag: '"a"', lastModified: 'Fri, 30 Oct 2026 17:25:51 GMT' };
  assert.equal(isChanged({ etag: '"b"', lastModified: 'Fri, 30 Oct 2026 23:25:29 GMT' }, ours), true);
});

test('failureSummary puts the error first and keeps it whole', () => {
  const err = `✗ scrutin refresh failed: Error: téléchargement incomplet à l’échéance (720 s, 31 requêtes) : 7897100 / 32355079 octets (aucun octet depuis 30 s)`;
  const out = ['· Scrutins.json.zip: reprise de 7.5 Mo', '  · Scrutins.json.zip: 7.5 Mo gardés pour la prochaine reprise', err, '2026-12-18T05:17:12.339Z ✗ arrêt : sans données à jour'].join('\n');
  const s = failureSummary(out);
  assert.ok(s.startsWith(err), s);
  assert.match(s, /aucun octet depuis 30 s/);
  assert.equal(failureSummary(''), '');
});
