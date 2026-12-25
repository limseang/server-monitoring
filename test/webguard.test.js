// Unit tests for "Only allow Cloudflare" (which names go around Cloudflare, the rules, DNS refusals):  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-webguard-test-'));
const { insert, now } = await import('../src/db.js');
const g = await import('../src/ops/webguard.js');

const IP = '203.0.113.7';
const rec = (name, content, proxied, type = 'A') => ({ id: `id-${name}`, name, content, proxied, type });

test('classifyRecords: websites without Cloudflare stop it, other names only warn', () => {
  const r = g.classifyRecords(
    [
      rec('shop.test', IP, true),
      rec('api.shop.test', IP, false),
      rec('mail.shop.test', IP, false),
      rec('old.shop.test', '198.51.100.1', false),
      rec('www.shop.test', 'shop.test', false, 'CNAME'), // follows the orange record: fine
      rec('m.shop.test', 'api.shop.test', false, 'CNAME'), // follows the grey one: exposed
      rec('cdn.shop.test', 'api.shop.test', true, 'CNAME'),
      rec('a.loop.test', 'b.loop.test', false, 'CNAME'),
      rec('b.loop.test', 'a.loop.test', false, 'CNAME'),
    ],
    ['shop.test', 'API.shop.test', 'm.shop.test', 'cdn.shop.test'],
    [IP],
  );
  assert.deepEqual(r, { direct: ['api.shop.test', 'm.shop.test'], other: ['mail.shop.test'], proxied: ['shop.test', 'cdn.shop.test'] });
});

test('classifyRecords: wildcard sites, and a grey project record that points to another server now', () => {
  assert.deepEqual(g.classifyRecords([rec('x.shop.test', IP, false)], ['*.shop.test'], [IP]).direct, ['x.shop.test']);
  assert.deepEqual(g.classifyRecords([rec('shop.test', '198.51.100.1', false)], [], [IP], new Set(['id-shop.test'])).direct, ['shop.test']);
});

test('the scripts are valid shell; only valid IPs get in; the order of servers does not matter', () => {
  const s = g.guardScript(['198.51.100.9', '2001:db8::1', 'x; reboot']);
  for (const script of [s, g.OFF]) {
    const r = spawnSync('sh', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  assert.match(s, /-A SB-WEB -s 198\.51\.100\.9 -j RETURN/);
  assert.match(s, /-A SB-WEB -s 162\.158\.0\.0\/15 -j RETURN/);
  assert.ok(!s.includes('reboot'));
  assert.equal(g.guardScript(['1.1.1.1', '2.2.2.2']), g.guardScript(['2.2.2.2', '1.1.1.1']));
});

test('a protected server refuses "DNS only" records', () => {
  insert('servers', { name: 'Closed', ip: IP, web_guard: JSON.stringify({ at: now() }), created_at: now() });
  assert.match(g.guardDnsProblem('shop.test', IP, false), /must stay on the orange cloud/);
  assert.equal(g.guardDnsProblem('shop.test', IP, true), null);
  assert.equal(g.guardDnsProblem('shop.test', '198.51.100.1', false), null);
});
