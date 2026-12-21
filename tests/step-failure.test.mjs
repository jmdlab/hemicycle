import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepFailure } from '../server/data/step-failure.mjs';

test('stepFailure keeps the cause whole and the last attempts, not the command path (21/12)', () => {
  const cause = 'téléchargement incomplet à l’échéance (720 s, 25 requêtes) : 19617212 / 32366141 octets (aucun octet depuis 30 s)';
  const e = Object.assign(new Error(`Command failed: /usr/bin/node /home/ubuntu/www/denis.me/hemicycle/scripts/refresh-data.mjs\n✗ scrutin refresh failed: Error: ${cause}`), {
    stderr: `  · Scrutins.json.zip: 18.7 Mo gardés pour la prochaine reprise\n✗ scrutin refresh failed: Error: ${cause}\n    at downloadResumable (file:///x/download.mjs:1:1)\n`,
    stdout: '▸ scrutin refresh\n  · a\n  · Scrutins.json.zip: tentative 24 : coupé à 18.7 Mo\n  · Scrutins.json.zip: tentative 25 : coupé à 18.7 Mo\n',
  });
  const s = stepFailure(e);
  assert.ok(s.includes(cause), s);
  assert.ok(s.includes('tentative 25'), 'last attempt line kept');
  assert.ok(!s.includes('Command failed'), 'no command path');
  assert.ok(!/\bat downloadResumable/.test(s), 'no stack frames');
});

test('stepFailure says when the step was killed, and falls back to the message', () => {
  assert.match(stepFailure(Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM', stdout: '', stderr: '' })), /tué après SIGTERM/);
  assert.equal(stepFailure(new Error('spawn ENOENT')), 'spawn ENOENT');
});
