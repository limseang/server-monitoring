#!/usr/bin/env node
// End-to-end test for "Join shared database": a server added to a project AFTER its database moved to a
// database server still uses its own database container. Switchboard must not send visitors there, and
// "Join shared database" must point it at the shared one (firewall, .env, Compose env_file reload).
// Needs the lab (./dev/setup.sh) and the VPS set (./dev/clone-setup.sh). Then: node dev/e2e-dbjoin.mjs
//   vps-src (.21) runs the app · vps-new (.22) gets a clone, added to the project after the move · vps-db (.23) database server
//   SB_URL=http://localhost:8091  test another Switchboard instance (default: the lab on 8090)
//   SB_LAB_DIR=/path/to/dev      where .keys and clone-setup.sh are (default: this folder)
// It removes the tested instance's projects/servers first.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LAB = process.env.SB_LAB_DIR || DIR;
const BASE = process.env.SB_URL || 'http://localhost:8090';
const CF = 'http://localhost:8787';
const KEY = fs.readFileSync(path.join(LAB, '.keys/id_ed25519'), 'utf8');
const IP = { src: '172.30.0.21', new: '172.30.0.22', db: '172.30.0.23' };
let cookie = '';
let failures = 0;

async function api(method, url, body) {
  const go = () =>
    fetch(`${BASE}/api${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'switchboard', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const res = await go().catch((e) => (e.message === 'fetch failed' ? go() : Promise.reject(e)));
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith('sb_session=')) cookie = c.split(';')[0];
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`${method} ${url} → ${res.status} ${data?.error}`), { data });
  return data;
}
const sh = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const on = (vps, cmd) => sh(`docker exec ${vps} sh -c ${JSON.stringify(cmd)}`);
const onOk = (vps, cmd) => {
  try {
    on(vps, cmd);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const canConnect = (from, ip, port) => onOk(from, `timeout 4 bash -c '</dev/tcp/${ip}/${port}'`);

function check(cond, msg) {
  if (cond) console.log('  ✔', msg);
  else {
    failures++;
    console.log('  ✖', msg);
  }
}
async function step(name, fn) {
  console.log(`\n▶ ${name}`);
  try {
    await fn();
  } catch (e) {
    failures++;
    console.log('  ✖ ERROR', e.message);
  }
}
async function waitJob(job, expect = 'success', minutes = 25) {
  for (let i = 0; i < minutes * 60; i++) {
    const j = await api('GET', `/jobs/${job.id}`);
    if (!['queued', 'running'].includes(j.status)) {
      if (j.status !== expect || process.env.VERBOSE) console.log(j.log.split('\n').slice(-40).map((l) => `      ${l}`).join('\n'));
      check(j.status === expect, `job #${j.id} "${j.title}" → ${j.status}${j.error ? ` (${j.error.slice(0, 200)})` : ''}`);
      return j;
    }
    await sleep(1000);
  }
  throw new Error('job did not finish in time');
}
const refused = async (fn, re) => {
  try {
    await fn();
    return false;
  } catch (e) {
    return re.test(e.message);
  }
};

// The shop app's own .env (its own database container), as ./dev/clone-setup.sh creates it.
const OWN_ENV = 'APP_NAME=shop\\nAPP_KEY=base64:clonetestkey\\nDB_CONNECTION=mysql\\nDB_HOST=db\\nDB_PORT=3306\\nDB_DATABASE=shop\\nDB_USERNAME=root\\nDB_PASSWORD=rootpass-c\\n';
let S = {};
let project;
const proj = () => api('GET', `/projects/${project.id}`);
const dep = async (server) => (await proj()).deployments.find((d) => d.server_id === server.id);

await step('Reset the VPSs and the dashboard', async () => {
  sh(`${path.join(LAB, 'clone-setup.sh')} reset-lb`);
  // vps-src back to its own database (earlier tests may have pointed it at vps-db).
  on('vps-src', `cd /srv/shop && rm -f .env.switchboard-bak project.env.switchboard-bak && printf '${OWN_ENV}' > .env && sed -i -E '/^(DB_|REDIS_|SESSION_DRIVER|CACHE_)/d' project.env && docker compose up -d app >/dev/null 2>&1; true`);
  for (let i = 0; i < 40 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  await fetch(`${CF}/__reset`);
  check(on('vps-src', 'curl -s localhost:8080/up') === 'ok vps-src', 'vps-src app answers');
  await api('POST', '/auth/login', { username: 'admin', password: 'admin-password-123' });
  await api('PUT', '/settings', { cf_token: 'test-token', check_interval: 15 });
  for (const p of await api('GET', '/projects')) if (!p.parent_id) await api('DELETE', `/projects/${p.id}`, { confirm: p.slug });
  for (const s of await api('GET', '/servers')) await api('DELETE', `/servers/${s.id}`);
  const base = { ssh_user: 'root', ssh_port: 22, auth_type: 'key', ssh_key: KEY };
  for (const [k, name] of [['src', 'vps-src'], ['new', 'vps-new'], ['db', 'vps-db']]) S[k] = await api('POST', '/servers', { ...base, name, ip: IP[k] });
  check(Object.values(S).every((s) => s.id), 'three servers added');
});

await step('Project on vps-src, database moved to vps-db', async () => {
  const zones = await api('GET', '/cloudflare/zones');
  const zone = zones.find((z) => z.name === 'shop.test');
  const recs = (await api('GET', `/cloudflare/zones/${zone.id}/records`)).filter((r) => ['shop.test', 'www.shop.test'].includes(r.name));
  project = await api('POST', '/projects', {
    name: 'Join Shop',
    domain: 'shop.test',
    health_scheme: 'http',
    health_port: 8080,
    health_path: '/up',
    dns_records: recs.map((r) => ({ zone_id: zone.id, zone_name: zone.name, id: r.id, name: r.name, type: r.type })),
  });
  await api('PUT', `/projects/${project.id}`, { name: 'Join Shop', maintenance_on_cmd: '', maintenance_off_cmd: '' });
  const d = await api('POST', `/projects/${project.id}/deployments`, { server_id: S.src.id, app_dir: '/srv/shop', app_container: 'shop-app-1', db_type: 'mysql', db_container: 'shop-db-1', db_name: 'shop' });
  await api('POST', `/projects/${project.id}/adopt`, { deployment: d.id });
  const { job: setup } = await api('POST', '/db-servers', { server: S.db.id, engine: 'mysql', redis: true });
  await waitJob(setup);
  const dbs = (await api('GET', '/db-servers')).servers[0];
  const { job } = await api('POST', `/projects/${project.id}/db/move`, { db_server: dbs.id });
  await waitJob(job);
  check(!!(await dep(S.src)).shared_db_at, 'vps-src is marked as on the shared database');
});

await step('vps-new is added to the project AFTER the move (own database container)', async () => {
  // vps-new gets the app with its OWN database, like a server set up by hand. Its .env must keep the old settings.
  const { job } = await api('POST', `/servers/${S.src.id}/clone`, { target: S.new.id, addToProjects: false });
  await waitJob(job);
  on('vps-new', `cd /srv/shop && rm -f .env.switchboard-bak && printf '${OWN_ENV}' > .env && docker compose up -d app >/dev/null 2>&1`);
  for (let i = 0; i < 40 && !onOk('vps-new', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  check(on('vps-new', 'docker exec shop-app-1 printenv DB_HOST') === 'db', 'vps-new app uses its own database container');
  check(!on('vps-new', 'cat /srv/shop/.env').includes(IP.db), 'vps-new .env points at its own database');
  await api('POST', `/projects/${project.id}/deployments`, { server_id: S.new.id, app_dir: '/srv/shop', app_container: 'shop-app-1', db_type: 'mysql', db_container: 'shop-db-1', db_name: 'shop' });
  await api('POST', `/projects/${project.id}/check`);
  const d = await dep(S.new);
  check(d.health === 'up', 'vps-new healthy');
  check(!d.shared_db_at, 'vps-new is NOT marked as on the shared database');
  check(!canConnect('vps-new', IP.db, 3306), 'vps-new is blocked by the database firewall');
});

await step('Visitors are never sent to vps-new while it uses its own database', async () => {
  const d = await dep(S.new);
  check(await refused(() => api('POST', `/projects/${project.id}/switch`, { target: d.id }), /not on the shared database/), 'manual switch refused with a clear message');
  // Auto-failover: make vps-src look down — vps-new must not be picked.
  await api('PUT', `/projects/${project.id}`, { name: 'Join Shop', auto_failover: true, failover_threshold: 1, maintenance_on_cmd: '', maintenance_off_cmd: '' });
  on('vps-src', 'docker stop shop-app-1 >/dev/null');
  await api('POST', `/projects/${project.id}/check`);
  await sleep(3000);
  const jobs = await api('GET', `/jobs?project=${project.id}&limit=20`);
  const list = jobs.jobs || jobs;
  check(!list.some((j) => j.type === 'switch'), 'no auto-failover to vps-new');
  on('vps-src', 'docker start shop-app-1 >/dev/null');
  for (let i = 0; i < 40 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  await api('PUT', `/projects/${project.id}`, { name: 'Join Shop', auto_failover: false, maintenance_on_cmd: '', maintenance_off_cmd: '' });
  await api('POST', `/projects/${project.id}/check`);
});

await step('The live server never really switched: it still uses its own database (newer data)', async () => {
  // Like a server whose app reads another .env than the one the move edited.
  on('vps-src', `cd /srv/shop && printf '${OWN_ENV}' > .env && docker compose up -d app >/dev/null 2>&1`);
  for (let i = 0; i < 40 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  check(on('vps-src', 'docker exec shop-app-1 printenv DB_HOST') === 'db', 'vps-src app uses its own database again');
  on('vps-src', `docker exec shop-db-1 mysql -uroot -prootpass-c shop -e "INSERT INTO orders (user_id, product_id, qty, note) VALUES (1, 1, 1, 'written after the move')" 2>/dev/null`);
});

await step('A standby can not join while the live server is not on the shared database', async () => {
  const { job } = await api('POST', `/projects/${project.id}/db/join`, { deployment: (await dep(S.new)).id });
  const j = await waitJob(job, 'failed');
  check(/still uses its own database/.test(j.error || ''), 'refused: the shared database does not have the live data');
  check(on('vps-new', 'docker exec shop-app-1 printenv DB_HOST') === 'db', 'vps-new left unchanged');
});

await step('Check DB link on the LIVE server copies its data into the shared database first', async () => {
  const d = await dep(S.src);
  const { job } = await api('POST', `/projects/${project.id}/db/join`, { deployment: d.id });
  const j = await waitJob(job);
  check(/Copy the live data/.test(j.log) && /Verified: \d+ tables/.test(j.log), 'live data copied and verified');
  check(/Back up the shared database/.test(j.log), 'old shared database backed up first');
  check(on('vps-src', 'docker exec shop-app-1 printenv DB_HOST') === IP.db, 'vps-src app now uses the shared database');
  const env = on('vps-src', 'cat /srv/shop/.env');
  const user = env.match(/^DB_USERNAME=(.*)$/m)[1];
  const pw = env.match(/^DB_PASSWORD=(.*)$/m)[1];
  const n = on('vps-src', `docker exec shop-db-1 mysql -h ${IP.db} -u${user} -p${pw} -N shop -e "SELECT COUNT(*) FROM orders WHERE note='written after the move'" 2>/dev/null`);
  const local = on('vps-src', `docker exec shop-db-1 mysql -uroot -prootpass-c -N shop -e "SELECT COUNT(*) FROM orders WHERE note='written after the move'" 2>/dev/null`);
  check(Number(n) >= 1 && n === local, `the orders written after the move are in the shared database (${n} = ${local})`);
  check((await proj()).active_deployment_id === d.id && (await dep(S.src)).health === 'up', 'vps-src still live and healthy');
});

await step('Join shared database: vps-new → vps-db', async () => {
  const d = await dep(S.new);
  const { job } = await api('POST', `/projects/${project.id}/db/join`, { deployment: d.id });
  const j = await waitJob(job);
  const env = on('vps-new', 'cat /srv/shop/.env');
  check(env.includes(`DB_HOST=${IP.db}`) && env.includes(`REDIS_HOST=${IP.db}`), 'vps-new .env points at the database server');
  check(onOk('vps-new', 'test -f /srv/shop/.env.switchboard-bak'), 'old .env kept');
  // The shop app gets .env through Compose env_file: a plain restart would keep the old value.
  check(on('vps-new', 'docker exec shop-app-1 printenv DB_HOST') === IP.db, 'the running app container really has the new DB_HOST (re-created)');
  check(/Verified: the app now uses/.test(j.log), 'job verified the host the app uses');
  check(on('vps-new', 'docker ps --format {{.Names}}').includes('shop-db-1'), "vps-new's own database container left alone");
  check(canConnect('vps-new', IP.db, 3306), 'vps-new allowed through the database firewall');
  check(canConnect('vps-src', IP.db, 3306), 'vps-src still allowed');
  const user = env.match(/^DB_USERNAME=(.*)$/m)[1];
  const pw = env.match(/^DB_PASSWORD=(.*)$/m)[1];
  const a = on('vps-src', `docker exec shop-db-1 mysql -h ${IP.db} -u${user} -p${pw} -N shop -e 'SELECT COUNT(*) FROM orders' 2>/dev/null`);
  const b = on('vps-new', `docker exec shop-db-1 mysql -h ${IP.db} -u${user} -p${pw} -N shop -e 'SELECT COUNT(*) FROM orders' 2>/dev/null`);
  check(a !== '' && a === b, `both servers read the same data (${a} = ${b} orders)`);
  check(!!(await dep(S.new)).shared_db_at, 'vps-new is marked as on the shared database');
});

await step('Check DB link on an already-joined server changes nothing', async () => {
  const before = on('vps-new', 'md5sum /srv/shop/.env');
  const started = on('vps-new', "docker inspect -f '{{.State.StartedAt}}' shop-app-1");
  const { job } = await api('POST', `/projects/${project.id}/db/join`, { deployment: (await dep(S.new)).id });
  const j = await waitJob(job);
  check(/already uses the shared database/.test(j.log), 'reports it already uses the shared database');
  check(on('vps-new', 'md5sum /srv/shop/.env') === before, '.env untouched');
  check(on('vps-new', "docker inspect -f '{{.State.StartedAt}}' shop-app-1") === started, 'app not restarted');
});

await step('Switching to vps-new is allowed now', async () => {
  const d = await dep(S.new);
  const { job } = await api('POST', `/projects/${project.id}/switch`, { target: d.id });
  await waitJob(job);
  check((await proj()).active_deployment_id === d.id, 'vps-new is live');
});

console.log(failures ? `\n✖ ${failures} check(s) failed` : '\n✔ all checks passed');
process.exit(failures ? 1 : 0);
