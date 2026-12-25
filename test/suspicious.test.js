// Unit tests for blocking suspicious IPs by itself:  npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-sus-test-'));
const cf = { rules: [], deny: false };
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c)).on('end', () => {
    if (cf.deny) return res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }));
    if (req.method === 'POST') cf.rules.push(JSON.parse(body).configuration.value);
    res.end(JSON.stringify({ success: true, result: { id: `r${cf.rules.length}` } }));
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
process.env.CF_API_BASE = `http://127.0.0.1:${srv.address().port}`;
after(() => srv.close());

const { all, get, insert, run, now } = await import('../src/db.js');
const { setSetting } = await import('../src/settings.js');
const { getServer } = await import('../src/models.js');
const { listShields, removeShield } = await import('../src/ops/ddosguard.js');
const { watchRow, checkSuspicious } = await import('../src/ops/suspicious.js');
setSetting('cf_token', 'x');
const id = insert('servers', { name: 'Web', ip: '198.51.100.1', created_at: now() });
const p = insert('projects', { name: 'A', slug: 'a', dns_records: JSON.stringify([{ zone_id: 'z', zone_name: 'shop.test', id: 'r' }]), created_at: now() });
insert('deployments', { project_id: p, server_id: id, created_at: now() });
const server = getServer(id);
const hit = (ip, n, f) => {
  for (let i = 0; i < n; i++) watchRow(id, { ip, minute: now().slice(0, 16), method: 'GET', path: '/', status: 200, ua: 'Mozilla/5.0', ...f(i) });
};
const check = async (me = '20.2.0.1') => {
  cf.rules = [];
  await checkSuspicious(server, me);
  return cf.rules;
};
const last = () => get('SELECT * FROM events ORDER BY id DESC LIMIT 1').message;
const SECRETS = ['/.env', '/.git/config', '/phpmyadmin/', '/wp-login.php'];

test('normal use is never blocked', async () => {
  hit('20.0.0.1', 2500, (i) => ({ path: `/api/v2/film/${i}` })); // busy, all fine
  hit('20.0.0.2', 300, () => ({ path: '/api/v2/old-endpoint', status: 404 })); // an old app that polls one missing page
  hit('20.0.0.3', 40, (i) => ({ path: ['/wp-login.php', '/wp-admin/', '/config.php', '/xmlrpc.php'][i % 4] })); // admin of a WordPress site
  hit('20.0.0.4', 20, () => ({ method: 'POST', path: '/api/login', status: 401 })); // many phones behind one IP
  hit('20.0.0.5', 40, () => ({ path: '/api/v2/chat/sync', status: 401 })); // app with an old session
  hit('20.0.0.6', 400, (i) => ({ path: SECRETS[i % 4], status: 444, ua: 'CriminalIP/1.0' })); // nginx keeps it out already
  hit('20.0.0.7', 3, (i) => ({ path: SECRETS[i], status: 404 })); // just a few
  assert.deepEqual(await check(), []);
});

test('attackers are blocked for 10 minutes, with one message', async () => {
  hit('20.1.0.1', 8, (i) => ({ path: SECRETS[i % 4], status: 404 }));
  hit('20.1.0.2', 30, () => ({ method: 'POST', path: '/api/login', status: 422 }));
  hit('20.1.0.3', 200, (i) => ({ path: `/try${i}`, status: 404 }));
  hit('20.1.0.4', 10, () => ({ ua: 'Mozilla/5.0 zgrab/0.x' }));
  const before = all('SELECT id FROM events').length;
  assert.deepEqual((await check()).sort(), ['20.1.0.1', '20.1.0.2', '20.1.0.3', '20.1.0.4']);
  assert.equal(all('SELECT id FROM events').length, before + 1);
  assert.match(last(), /blocked 4 IPs for 10 minutes:\n• 20\.1\.0\.1: looks for secret files .*\/\.env/);
  const s = listShields().find((x) => x.target === '20.1.0.1');
  assert.ok(Math.abs(Date.parse(s.expires_at) - Date.now() - 600000) < 5000);
  assert.match(get("SELECT reason FROM ip_blocks WHERE ip = '20.1.0.2'").reason, /30 failed logins/);
  assert.deepEqual(await check(), [], 'not twice');
});

test('own network, own servers, Cloudflare and the never-block list are safe', async () => {
  setSetting('ddos_allow_ips', '20.2.0.9');
  for (const ip of ['20.2.0.1', '20.2.0.9', '198.51.100.1', '162.159.102.29', '192.168.1.5']) hit(ip, 20, (i) => ({ path: SECRETS[i % 4], status: 404 }));
  assert.deepEqual(await check(), []);
});

test('unblocked by hand: left alone, told once', async () => {
  await removeShield(listShields().find((x) => x.target === '20.1.0.1').id, { user: 'me' });
  for (let i = 0; i < 2; i++) {
    hit('20.1.0.1', 8, (j) => ({ path: SECRETS[j % 4], status: 404 }));
    assert.deepEqual(await check(), []);
  }
  assert.equal(all("SELECT id FROM events WHERE message LIKE '%NOT blocked%'").length, 1);
});

test('a blocked IP that still gets in is reported once', async () => {
  run('UPDATE shields SET created_at = ? WHERE target = ?', new Date(Date.now() - 5 * 60000).toISOString(), '20.1.0.3');
  hit('20.1.0.3', 12, () => ({}));
  await check();
  await check();
  assert.equal(all("SELECT id FROM events WHERE message LIKE '%goes around Cloudflare%'").length, 1);
});

test('Cloudflare refuses: told once; off: nothing happens', async () => {
  cf.deny = true;
  for (const ip of ['20.3.0.1', '20.3.0.2']) {
    hit(ip, 8, (i) => ({ path: SECRETS[i % 4], status: 404 }));
    await check();
  }
  cf.deny = false;
  assert.equal(all("SELECT id FROM events WHERE message LIKE '%could NOT block%Firewall Services%'").length, 1);
  setSetting('ddos_auto_suspicious', 0);
  hit('20.3.0.3', 8, (i) => ({ path: SECRETS[i % 4], status: 404 }));
  assert.deepEqual(await check(), []);
});
