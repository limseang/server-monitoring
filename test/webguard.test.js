// Unit tests for "Only allow Cloudflare" (which names go around Cloudflare, the rules, DNS refusals):  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-webguard-test-'));
const { insert, now } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { setSetting } = await import('../src/settings.js');
const { pointDnsTo } = await import('../src/ops/dns.js');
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
  assert.deepEqual(r, { direct: ['api.shop.test', 'm.shop.test'], other: ['mail.shop.test'], db: [], proxied: ['shop.test', 'cdn.shop.test'] });
});

test('classifyRecords: wildcard sites, and a grey project record that points to another server now', () => {
  assert.deepEqual(g.classifyRecords([rec('x.shop.test', IP, false)], ['*.shop.test'], [IP]).direct, ['x.shop.test']);
  assert.deepEqual(g.classifyRecords([rec('shop.test', '198.51.100.1', false)], ['shop.test'], [IP], new Set(['id-shop.test'])).direct, ['shop.test']);
});

test('classifyRecords: a database address is not a website; another linked grey name is only a question', () => {
  const recs = [rec('db.shop.test', IP, false), rec('sql.shop.test', IP, false), rec('cdn.shop.test', '198.51.100.1', true)];
  const r = g.classifyRecords(recs, ['shop.test'], [IP], new Set(recs.map((x) => x.id)), ['DB.shop.test']);
  assert.deepEqual(r, { direct: [], other: ['sql.shop.test'], db: ['db.shop.test'], proxied: ['cdn.shop.test'] });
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
  insert('servers', { name: 'Closed', ip: IP, web_guard: JSON.stringify({ at: now(), direct: ['mail.shop.test'] }), created_at: now() });
  assert.match(g.guardDnsProblem('shop.test', IP, false), /must stay on the orange cloud/);
  assert.equal(g.guardDnsProblem('shop.test', IP, true), null);
  assert.equal(g.guardDnsProblem('shop.test', '198.51.100.1', false), null);
  assert.equal(g.guardDnsProblem('mail.shop.test', IP, false), null, 'accepted when it was turned on');
});

test('switching to a protected server moves the database address along', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      const db = req.url.endsWith('/rdb');
      if (req.method === 'PATCH') seen.push([db ? 'db' : 'web', JSON.parse(body).content]);
      res.end(JSON.stringify({ success: true, result: { id: 'x', name: db ? 'db.shop.test' : 'shop.test', type: 'A', content: '198.51.100.1', proxied: !db, ttl: 60 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  config.cfApiBase = `http://127.0.0.1:${srv.address().port}`;
  setSetting('cf_token', 'x');
  const project = { name: 'Shop', dns_records: JSON.stringify([{ zone_id: 'z', id: 'rweb', name: 'shop.test', type: 'A' }, { zone_id: 'z', id: 'rdb', name: 'db.shop.test', type: 'A' }]) };
  await assert.rejects(pointDnsTo(null, project, { server_ip: IP, server_name: 'Closed' }), /db\.shop\.test must stay/);
  seen.length = 0;
  insert('projects', { name: 'Shop', slug: 'shop', db_access: JSON.stringify({ enabled: true, host: 'db.shop.test' }), created_at: now() });
  await pointDnsTo(null, project, { server_ip: IP, server_name: 'Closed' });
  srv.close();
  assert.deepEqual(seen, [['web', IP], ['db', IP]]);
});
