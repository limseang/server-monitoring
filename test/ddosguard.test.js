// Unit tests for flood protection (whose IP it is, blocking in Cloudflare, Under Attack mode, the alert):  npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ddos-test-'));

// Fake Cloudflare: IP access rules + the security level of a zone.
const cf = { rules: new Map(), level: 'medium', deny: false, seq: 0 };
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const send = (code, o) => (res.writeHead(code), res.end(JSON.stringify(o)));
    const ok = (result) => send(200, { success: true, result });
    const fail = (code, message) => send(403, { success: false, errors: [{ code, message }] });
    if (cf.deny) return fail(10000, 'Authentication error');
    if (req.url.endsWith('/settings/security_level')) {
      if (req.method === 'PATCH') cf.level = JSON.parse(body).value;
      return ok({ value: cf.level });
    }
    if (req.method === 'POST') {
      const id = `r${++cf.seq}`;
      cf.rules.set(id, JSON.parse(body));
      return ok({ id });
    }
    const id = req.url.split('/').pop();
    return cf.rules.delete(id) ? ok({ id }) : fail(10001, 'firewallaccessrules.api.not_found');
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
process.env.CF_API_BASE = `http://127.0.0.1:${srv.address().port}`;
after(() => srv.close());

const { all, get, insert, run, update, now } = await import('../src/db.js');
const { setSetting } = await import('../src/settings.js');
const { getServer } = await import('../src/models.js');
const g = await import('../src/ops/ddosguard.js');
const { checkUnusual } = await import('../src/ops/traffic.js');

setSetting('cf_token', 'x');
setSetting('ddos_auto_suspicious', 0); // has its own tests
let n = 0;
/** A server that is live for a project in zone z1. */
function liveServer(name) {
  const ip = `198.51.100.${++n}`;
  const id = insert('servers', { name, ip, created_at: now() });
  const p = insert('projects', { name: `App ${n}`, slug: `app-${n}`, dns_records: JSON.stringify([{ zone_id: 'z1', zone_name: 'shop.test', id: 'r', name: 'shop.test', type: 'A' }]), created_at: now() });
  const d = insert('deployments', { project_id: p, server_id: id, created_at: now() });
  update('projects', p, { active_deployment_id: d });
  return getServer(id);
}
const traffic = (s, ips) => {
  const req = Object.values(ips).reduce((a, b) => a + b, 0);
  run('INSERT INTO traffic (server_id, minute, req, s2, s3, s4, s5, bytes, rt_sum, rt_n, ssh_fail, top) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?)', s.id, now().slice(0, 16), req, req, JSON.stringify({ i: ips }));
};
const lastEvent = (s) => get('SELECT * FROM events WHERE server_id = ? ORDER BY id DESC LIMIT 1', s.id);
const settle = () => new Promise((r) => setTimeout(r, 100));

test('ipKind: Cloudflare, own, allow-list, visitor', () => {
  liveServer('kinds');
  setSetting('ddos_allow_ips', '203.0.113.0/24');
  assert.equal(g.ipKind('162.159.102.29'), 'cloudflare');
  assert.equal(g.ipKind('2606:4700::1'), 'cloudflare');
  assert.equal(g.ipKind('10.1.2.3'), 'own');
  assert.equal(g.ipKind('198.51.100.1'), 'own');
  assert.equal(g.ipKind('203.0.113.9'), 'allowed');
  assert.equal(g.ipKind('8.8.8.8'), null);
  setSetting('ddos_allow_ips', '');
  for (const bad of ['1.2.3', '1.2.3.4/99', '1.2.3.4/0', 'x; rm -rf /']) assert.throws(() => g.parseIpList(bad), /not an IP/);
});

test('the reported alert: 162.159.102.29 is Cloudflare — never advised or allowed to block', async () => {
  const s = liveServer('Backup 2');
  setSetting('ddos_auto_block', 1);
  setSetting('ddos_auto_requests', 300);
  traffic(s, { '162.159.102.29': 412 });
  assert.deepEqual(checkUnusual(s).map((f) => f.kind), ['cf-ips']);
  await settle();
  setSetting('ddos_auto_block', 0);
  assert.equal(cf.rules.size, 0);
  assert.match(lastEvent(s).message, /Don't block those addresses/);
  await assert.rejects(g.blockIp(s, '162.159.102.29'), /is Cloudflare itself/);
});

test('a real visitor: alert only while automatic blocking is off, blocked when on', async () => {
  const s = liveServer('flooded');
  traffic(s, { '8.8.8.8': 5000, '9.9.9.9': 10 });
  assert.deepEqual(checkUnusual(s).map((f) => f.kind), ['ip:8.8.8.8']);
  await settle();
  assert.equal(cf.rules.size, 0);

  setSetting('ddos_auto_block', 1);
  setSetting('ddos_auto_requests', 3000);
  checkUnusual(s);
  checkUnusual(s);
  for (const end = Date.now() + 10000; Date.now() < end && !/blocked automatically/.test(lastEvent(s).message); ) await settle();
  await settle(); // a second block would show up now
  setSetting('ddos_auto_block', 0);
  assert.deepEqual([...cf.rules.values()].map((r) => [r.mode, r.configuration.value]), [['block', '8.8.8.8']]);
  assert.match(lastEvent(s).message, /blocked automatically/);
});

test('blocking twice makes one rule; the sweep removes it when its time is over', async () => {
  const s = getServer(get("SELECT id FROM servers WHERE name = 'flooded'").id);
  assert.equal((await g.blockIp(s, '8.8.8.8')).added, 0);
  assert.equal(cf.rules.size, 1);
  await g.sweepShields();
  assert.equal(cf.rules.size, 1, 'not over yet');
  run('UPDATE shields SET expires_at = ?', new Date(Date.now() - 1000).toISOString());

  cf.deny = true; // Cloudflare refuses: keep it listed, tell once, try again
  await g.sweepShields();
  await g.sweepShields();
  assert.equal(g.listShields().length, 1);
  assert.equal(all("SELECT id FROM events WHERE message LIKE 'Could not undo%'").length, 1);
  cf.deny = false;
  await g.sweepShields();
  assert.equal(cf.rules.size, 0);
  assert.equal(g.listShields().length, 0);
  // The history keeps it: one block, ended by time.
  assert.deepEqual(all("SELECT ended_how, server_name, reason FROM ip_blocks WHERE ip = '8.8.8.8'").map((b) => ({ ...b })), [{ ended_how: 'time', server_name: 'flooded', reason: '5000 requests in 5 minutes on flooded' }]);
  // Blocked again and unblocked by hand: a second entry.
  await g.blockIp(s, '8.8.8.8', { user: 'admin' });
  await g.removeShield(g.listShields()[0].id, { user: 'admin' });
  assert.deepEqual(all("SELECT ended_how, ended_by FROM ip_blocks WHERE ip = '8.8.8.8' ORDER BY id").map((b) => ({ ...b })), [{ ended_how: 'time', ended_by: null }, { ended_how: 'user', ended_by: 'admin' }]);
});

test('a rule already deleted in Cloudflare can still be removed here', async () => {
  const s = liveServer('gone');
  await g.blockIp(s, '2001:db8::5', { minutes: 0 });
  assert.equal([...cf.rules.values()][0].configuration.target, 'ip6');
  assert.equal(g.listShields()[0].expires_at, null);
  cf.rules.clear();
  await g.removeShield(g.listShields()[0].id);
  assert.equal(g.listShields().length, 0);
});

test('missing token permission is explained', async () => {
  cf.deny = true;
  await assert.rejects(g.blockIp(liveServer('noperm'), '8.8.4.4'), /Firewall Services · Edit/);
  cf.deny = false;
  assert.equal(g.listShields().length, 0);
});

test('Under Attack mode puts the old level back, but not over a change made in Cloudflare', async () => {
  const s = liveServer('attacked');
  cf.level = 'high';
  await g.attackMode(s, 'z1');
  assert.equal(cf.level, 'under_attack');
  await assert.rejects(g.attackMode(s, 'z1'), /already on/);
  await assert.rejects(g.attackMode(s, 'other'), /does not belong/);
  await g.removeShield(g.listShields()[0].id);
  assert.equal(cf.level, 'high');

  await g.attackMode(s, 'z1');
  cf.level = 'low';
  await g.removeShield(g.listShields()[0].id);
  assert.equal(cf.level, 'low');
});

test('cloudflareOnlyRules: allow lines stop it, geo lists are found where they can be fixed', () => {
  const dump = (...files) => ['@@found nginx', ...files.flatMap(([p, t]) => [`# configuration file ${p}:`, t])].join('\n');
  const r = g.cloudflareOnlyRules(
    dump(
      ['/etc/nginx/nginx.conf', '# allow 173.245.48.0/20;\ngeo $remote_addr $a {\n default 0;\n 162.158.0.0/15 1;\n}\ngeo $realip_remote_addr $ok { 162.158.0.0/15 1; }\ngeo $office { 198.51.100.0/24 1; }'],
      ['/etc/nginx/conf.d/m.conf', 'geo $b\n{ include /etc/nginx/cf.list; }\nserver { allow 10.0.0.0/8; }'],
      ['/etc/nginx/cf.list', '173.245.48.0/20 1;'],
    ),
  );
  assert.deepEqual(r.allow, []);
  assert.deepEqual(r.geo.map((x) => [x.path, x.name]), [['/etc/nginx/nginx.conf', 'a'], ['/etc/nginx/conf.d/m.conf', 'b']]);
  assert.equal(g.cloudflareOnlyRules(dump(['/x', 'location / { allow 173.245.48.0/20; deny all; }'])).allow.length, 1);
});

test('a short block becomes longer, forever, or shorter; the history says who changed it', async () => {
  const s = liveServer('longer');
  cf.rules.clear();
  await g.blockIp(s, '8.8.8.1', { minutes: 10, auto: true });
  const id = g.listShields()[0].id;
  const end = () => get('SELECT s.expires_at, b.until_at, b.changed_by FROM shields s JOIN ip_blocks b ON b.ip = s.target AND b.ended_at IS NULL WHERE s.id = ?', id);
  const inMinutes = (t) => Math.round((Date.parse(t) - Date.now()) / 60000);

  await g.changeBlock(id, { minutes: 10080, user: 'admin' });
  assert.equal(inMinutes(end().expires_at), 10080);
  assert.equal(end().until_at, end().expires_at);
  assert.equal(end().changed_by, 'admin');
  assert.match(lastEvent(s).message, /8\.8\.8\.1 changed: for 7 days from now/);

  await g.changeBlock(id, { minutes: 0, user: 'admin' });
  assert.equal(end().until_at, null);
  await g.blockIp(s, '8.8.8.1', { minutes: 10, auto: true }); // an automatic block never makes it shorter
  assert.equal(end().expires_at, null);
  await g.sweepShields();
  assert.equal(cf.rules.size, 1, 'one rule all the time');

  await g.changeBlock(id, { minutes: 60 });
  assert.equal(inMinutes(end().expires_at), 60);

  // Made longer in the same moment as its time is over: it stays blocked.
  run('UPDATE shields SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), id);
  await Promise.all([g.changeBlock(id, { minutes: 1440 }), g.sweepShields()]);
  assert.equal(cf.rules.size, 1);
  await g.removeShield(id, { user: 'admin' });
  await assert.rejects(g.changeBlock(id, { minutes: 60 }), /has just ended/);
});

test('changing the time after unblocking failed halfway blocks it everywhere again', async () => {
  const s = liveServer('half');
  cf.rules.clear();
  await g.blockIp(s, '8.8.8.2', { minutes: 10 });
  const id = g.listShields()[0].id;
  cf.rules.clear();
  update('shields', id, { zones: '[]', error: 'refused' }); // gone from z1, still open for another zone
  await g.changeBlock(id, { minutes: 0 });
  assert.equal(cf.rules.size, 1);
  assert.equal(g.listShields()[0].error, null);
  await g.removeShield(id);
});
