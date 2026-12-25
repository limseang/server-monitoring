// Unit tests for "who is this IP?" and the history of blocks:  npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-iplog-test-'));
process.env.DATA_DIR = tmp;
const { get, insert, run, now } = await import('../src/db.js');
const g = await import('../src/ops/iplog.js');

const line = (ip, req, status, ua = 'curl/8', at = '26/Dec/2026:01:02:03 +0700') => `${ip} - - [${at}] "${req}" ${status} 10 "-" "${ua}"`;

test('cleanIp: IPv6 as nginx writes it, nothing else gets into the shell', () => {
  assert.equal(g.cleanIp(' 1.2.3.4 '), '1.2.3.4');
  assert.equal(g.cleanIp('2001:DB8:0:0::5'), '2001:db8::5');
  for (const bad of ['', '1.2.3', '1.2.3.4; reboot', 'fe80::1%eth0', "1.2.3.4'"]) assert.throws(() => g.cleanIp(bad), /Not an IP/);
});

test('parseReport: counts everything, explains, hides secrets', () => {
  const out = [
    '@@log /var/log/nginx/access.log',
    line('1.2.3.4', 'GET /.env HTTP/1.1', 404, 'Mozilla/5.0 (compatible; CriminalIP/1.0)'),
    line('1.2.3.4', 'GET /a?x=1&api_token=abc123&password=hunter2 HTTP/1.1', 444),
    'cut in half" 200 5 "-" "x"',
    `@@n 9000 ${line('1.2.3.4', 'GET / HTTP/1.1', 200, 'x', '20/Dec/2026:00:00:00 +0000')}`,
    '@@log /var/log/nginx/access.log.1',
  ].join('\n');
  const r = g.parseReport(out);
  assert.deepEqual([r.total, r.read, r.probes, r.logs.length, r.logs_read], [9000, 2, 1, 1, 2]);
  assert.equal(r.first_at, '2026-12-20T00:00:00.000Z');
  assert.equal(r.last_at, '2026-12-25T18:02:03.000Z');
  assert.ok(!JSON.stringify(r).match(/abc123|hunter2/));
  assert.match(r.recent.map((e) => e.path).join(), /x=1&api_token=•••/);
  const notes = r.notes.map((n) => n.text).join('\n');
  assert.match(notes, /scanner: .*CriminalIP/);
  assert.match(notes, /weak spots/);
  assert.match(notes, /50% of its requests were already refused/);
  assert.equal(g.parseReport(`${line('1.2.3.4', 'GET / HTTP/1.1', 200)}\n@@n 1 ${line('1.2.3.4', 'GET / HTTP/1.1', 200)}`).notes[0].level, 'ok');
});

test('the shell script is valid', () => {
  for (const ip of ['1.2.3.4', '2001:db8::5']) execFileSync('sh', ['-n', '-c', g.ipScript(ip)]);
});

test('overview: exact IP only, all servers', () => {
  const a = insert('servers', { name: 'A', ip: '198.51.100.1', created_at: now() });
  const b = insert('servers', { name: 'B', ip: '198.51.100.2', created_at: now() });
  for (const [s, i] of [[a, { '1.2.3.4': 7, '11.2.3.4': 100 }], [b, { '1.2.3.4': 5 }]]) run('INSERT INTO traffic (server_id, minute, req, s2, s3, s4, s5, bytes, rt_sum, rt_n, ssh_fail, top) VALUES (?, ?, 1, 1, 0, 0, 0, 0, 0, 0, 0, ?)', s, now().slice(0, 16), JSON.stringify({ i }));
  const o = g.ipOverview(a, '1.2.3.4', 1440);
  assert.deepEqual(o.count, { 5: 7, 60: 7, 1440: 7, 10080: 7 });
  assert.deepEqual(o.servers.map((s) => [s.name, s.requests]), [['A', 7], ['B', 5]]);
  assert.equal(o.series.reduce((n, x) => n + x.req, 0), 7);
});

test('history pages, and stays when the server is deleted', () => {
  const s = insert('servers', { name: 'Gone', ip: '198.51.100.3', created_at: now() });
  for (let i = 1; i <= 5; i++) insert('ip_blocks', { ip: `9.9.9.${i}`, server_id: s, server_name: 'Gone', zones: '["shop.test"]', blocked_at: now() });
  run('DELETE FROM servers WHERE id = ?', s);
  const first = g.listBlocks({ limit: 3 });
  assert.deepEqual(first.map((x) => x.ip), ['9.9.9.5', '9.9.9.4', '9.9.9.3']);
  assert.deepEqual(g.listBlocks({ before: first[2].id }).map((x) => x.ip), ['9.9.9.2', '9.9.9.1']);
  assert.deepEqual(g.listBlocks({ ip: '9.9.9.1' }).map((x) => [x.server_name, x.server_id, x.zones]), [['Gone', null, ['shop.test']]]);
  assert.equal(g.countBlocks().n, 5);
  assert.equal(get('SELECT COUNT(*) AS n FROM ip_blocks').n, 5);
});
