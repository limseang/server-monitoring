#!/usr/bin/env node
// End-to-end test for load balancing + shared database server + scale-out + busy alerts.
// Needs the lab (./dev/setup.sh) and the VPS set (./dev/clone-setup.sh). Then: node dev/e2e-lb.mjs
//   vps-src (.21) runs the app · vps-new (.22) blank → added with "Add server"
//   vps-db  (.23) becomes the database server · vps-lb (.24) blank → nginx load balancer
// Only touches those containers and the lab dashboard (it removes the lab's test projects/servers first).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.SB_URL || 'http://localhost:8090';
const CF = 'http://localhost:8787';
const KEY = fs.readFileSync(path.join(DIR, '.keys/id_ed25519'), 'utf8');
const IP = { src: '172.30.0.21', new: '172.30.0.22', db: '172.30.0.23', lb: '172.30.0.24' };
let cookie = '';
let failures = 0;

async function api(method, url, body) {
  const go = () =>
    fetch(`${BASE}/api${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'switchboard', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // Node reuses idle connections; one the server just closed fails with "fetch failed" before anything is sent.
  const res = await go().catch((e) => (e.message === 'fetch failed' ? go() : Promise.reject(e)));
  for (const c of res.headers.getSetCookie?.() || []) if (c.startsWith('sb_session=')) cookie = c.split(';')[0];
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${data?.error}`);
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
const cfState = async () => (await fetch(`${CF}/__state`)).json();
const viaLb = (host = 'shop.test') => on('vps-lb', `curl -s --max-time 5 -H 'Host: ${host}' http://localhost/`);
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
const proj = () => api('GET', `/projects/${project.id}`);
const dep = async (server) => (await proj()).deployments.find((d) => d.server_id === server.id);

let S = {};
let project;

await step('Reset the VPSs and the dashboard', async () => {
  sh(`${path.join(DIR, 'clone-setup.sh')} reset-lb`);
  // A previous (failed) run may have left vps-src's app stopped or its .env changed.
  on('vps-src', 'docker start shop-app-1 >/dev/null; f=/srv/shop/.env; [ -f $f.switchboard-bak ] && cp $f.switchboard-bak $f && rm -f $f.switchboard-bak; true');
  // Undo the Laravel-style second env file of an earlier run.
  on('vps-src', `cd /srv/shop && rm -f project.env project.env.switchboard-bak .env.switchboard-bak && sed -i -e 's#^DB_HOST=.*#DB_HOST=db#' -e '/^REDIS_HOST=/d' .env && sed -i -e 's#^    env_file: .*#    env_file: .env#' -e '/^    environment: { DB_HOST: db }$/d' docker-compose.yml && docker compose up -d app >/dev/null 2>&1; true`);
  for (let i = 0; i < 20 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  await fetch(`${CF}/__reset`);
  for (let i = 0; i < 30 && !onOk('vps-lb', 'pgrep sshd'); i++) await sleep(500);
  check(on('vps-src', 'curl -s localhost:8080/up') === 'ok vps-src', 'vps-src app answers "ok vps-src"');
  await api('POST', '/auth/login', { username: 'admin', password: 'admin-password-123' });
  await api('PUT', '/settings', { cf_token: 'test-token', check_interval: 15, telegram_token: '123456:TEST', telegram_chat_id: '987654', busy_cpu_pct: 80, busy_mem_pct: 90, busy_minutes: 10 });
  for (const p of await api('GET', '/projects')) if (!p.parent_id) await api('DELETE', `/projects/${p.id}`, { confirm: p.slug }); // staging copies go with their project
  for (const s of await api('GET', '/servers')) await api('DELETE', `/servers/${s.id}`);
  const base = { ssh_user: 'root', ssh_port: 22, auth_type: 'key', ssh_key: KEY };
  for (const [k, name] of [['src', 'vps-src'], ['new', 'vps-new'], ['db', 'vps-db'], ['lb', 'vps-lb']]) S[k] = await api('POST', '/servers', { ...base, name, ip: IP[k] });
  check(Object.values(S).every((s) => s.id), 'four servers added');
});

await step('Project on vps-src (one live server)', async () => {
  const zones = await api('GET', '/cloudflare/zones');
  const zone = zones.find((z) => z.name === 'shop.test');
  const recs = (await api('GET', `/cloudflare/zones/${zone.id}/records`)).filter((r) => ['shop.test', 'www.shop.test'].includes(r.name));
  project = await api('POST', '/projects', {
    name: 'LB Shop',
    domain: 'shop.test',
    health_scheme: 'http',
    health_port: 8080,
    health_path: '/up',
    dns_records: recs.map((r) => ({ zone_id: zone.id, zone_name: zone.name, id: r.id, name: r.name, type: r.type })),
  });
  await api('PUT', `/projects/${project.id}`, { name: 'LB Shop', failover_threshold: 1, drain_seconds: 5, maintenance_on_cmd: '', maintenance_off_cmd: '', deploy_script: 'echo "deployed on $(hostname)"' });
  const d = await api('POST', `/projects/${project.id}/deployments`, { server_id: S.src.id, app_dir: '/srv/shop', app_container: 'shop-app-1', db_type: 'mysql', db_container: 'shop-db-1', db_name: 'shop' });
  await api('POST', `/projects/${project.id}/adopt`, { deployment: d.id });
  await api('POST', `/projects/${project.id}/check`);
  check((await dep(S.src)).health === 'up', 'vps-src healthy');
});

await step('Load balancing is refused while each server has its own database', async () => {
  const { job } = await api('POST', `/projects/${project.id}/lb/enable`, { provider: 'own', lb_server: S.lb.id });
  const j = await waitJob(job, 'failed');
  check(/share ONE database/.test(j.error || ''), 'explains that the database must be shared first');
  check((await proj()).traffic_mode === 'single', 'project still single-server');
});

await step('Set up the database server on vps-db (MySQL + Redis)', async () => {
  const { job } = await api('POST', '/db-servers', { server: S.db.id, engine: 'mysql', redis: true });
  await waitJob(job);
  const ps = on('vps-db', "docker ps --format '{{.Names}}'");
  check(ps.includes('switchboard-db') && ps.includes('switchboard-redis'), 'switchboard-db and switchboard-redis running');
  const list = await api('GET', '/db-servers');
  check(list.servers[0]?.status === 'ready', 'database server is ready');
  check(!JSON.stringify(list).includes('root_password'), 'passwords not sent to the browser');
});

// Like a real Laravel Docker stack: compose loads `env_file: [./.env, ../project/.env]` — the LATER file wins.
const twoEnvFiles = (hardcoded) =>
  on(
    'vps-src',
    `cd /srv/shop && printf 'DB_HOST=db\\nREDIS_HOST=redis\\nAPP_ENV=production\\n' > project.env && sed -i -e 's#^    env_file: .*#    env_file: [.env, ./project.env]#' -e '/^    environment: { DB_HOST: db }$/d' docker-compose.yml` +
      (hardcoded ? ` && sed -i 's#^    env_file: .*#&\\n    environment: { DB_HOST: db }#' docker-compose.yml` : '') +
      ' && docker compose up -d app >/dev/null 2>&1',
  );
const appEnv = (k) => on('vps-src', `docker exec shop-app-1 printenv ${k} || true`);

await step('Move is refused (and undone) when docker-compose hard-codes DB_HOST', async () => {
  twoEnvFiles(true);
  check(appEnv('DB_HOST') === 'db', 'app container starts with DB_HOST=db');
  const envBefore = on('vps-src', 'cat /srv/shop/.env /srv/shop/project.env');
  const dbs = (await api('GET', '/db-servers')).servers[0];
  const { job } = await api('POST', `/projects/${project.id}/db/move`, { db_server: dbs.id });
  const j = await waitJob(job, 'failed');
  check(/still uses the database at "db"/.test(j.error || '') && /environment:/.test(j.error || ''), 'the in-container check notices the app still uses "db" and names environment:');
  check(on('vps-src', 'cat /srv/shop/.env /srv/shop/project.env') === envBefore, '.env and project.env put back exactly as they were');
  check(appEnv('REDIS_HOST') === 'redis', 'container recreated with the old settings');
  check(!(await proj()).db_server_id, 'project still uses its own database');
  for (let i = 0; i < 20 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
});

await step('Move the shop database to vps-db', async () => {
  twoEnvFiles(false);
  check(appEnv('DB_HOST') === 'db', 'before: project.env wins (DB_HOST=db in the container)');
  const before = on('vps-src', "docker exec shop-db-1 mysql -uroot -prootpass-c -N shop -e 'SELECT COUNT(*) FROM orders' 2>/dev/null");
  const dbs = (await api('GET', '/db-servers')).servers[0];
  const { job } = await api('POST', `/projects/${project.id}/db/move`, { db_server: dbs.id });
  await waitJob(job);
  const env = on('vps-src', 'cat /srv/shop/.env');
  check(env.includes(`DB_HOST=${IP.db}`) && env.includes('SESSION_DRIVER=redis') && env.includes(`REDIS_HOST=${IP.db}`), '.env points at the database server (DB + Redis)');
  check(env.includes('APP_KEY=base64:clonetestkey'), 'other .env lines kept');
  const penv = on('vps-src', 'cat /srv/shop/project.env');
  check(penv.includes(`DB_HOST=${IP.db}`) && penv.includes(`REDIS_HOST=${IP.db}`) && penv.includes('APP_ENV=production'), 'the winning env_file (project.env) changed too, other lines kept');
  check(onOk('vps-src', 'test -f /srv/shop/project.env.switchboard-bak'), 'old project.env kept as a backup');
  check(appEnv('DB_HOST') === IP.db && appEnv('REDIS_HOST') === IP.db, 'container recreated: it really uses the database server now');
  check(onOk('vps-src', 'test -f /srv/shop/.env.switchboard-bak'), 'old .env kept as .env.switchboard-bak');
  const user = env.match(/^DB_USERNAME=(.*)$/m)[1];
  const pw = env.match(/^DB_PASSWORD=(.*)$/m)[1];
  // Connect from the app server over the network, with the app's own credentials.
  const n = on('vps-src', `docker exec shop-db-1 mysql -h ${IP.db} -u${user} -p${pw} -N shop -e 'SELECT COUNT(*) FROM orders' 2>/dev/null`);
  check(n === before && n !== '', `vps-src reads the moved data over the network (${n} orders = ${before})`);
  check(canConnect('vps-src', IP.db, 3306), 'vps-src may connect to MySQL on vps-db');
  check(!canConnect('vps-lb', IP.db, 3306), 'vps-lb (not an app server) is blocked by the firewall');
  check(!canConnect('vps-lb', IP.db, 6379), 'Redis blocked for vps-lb too');
  const p = await proj();
  check(p.shared_db?.host === IP.db && !('password' in p.shared_db), 'project shows the shared database (no password)');
  check(p.shared_db?.check?.servers?.every((s) => s.state === 'ok'), 'connection check after the move: every app uses the shared database');
  const { job: b } = await api('POST', `/projects/${project.id}/backup-shared`);
  await waitJob(b);
});

await step('A server added to the project by hand gets through the database firewall', async () => {
  const d = await api('POST', `/projects/${project.id}/deployments`, { server_id: S.lb.id, app_dir: '/srv/shop', db_type: 'none' });
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) {
    ok = canConnect('vps-lb', IP.db, 3306);
    if (!ok) await sleep(1000);
  }
  check(ok, 'vps-lb may connect right after it was added to the project');
  await api('DELETE', `/deployments/${d.id}`);
  const { job } = await api('POST', `/projects/${project.id}/db/firewall`);
  await waitJob(job);
  check(!canConnect('vps-lb', IP.db, 3306), '"Re-apply allow-list" takes it out again once it left the project');
});

await step('Shared database card: connection check catches an app that is not using it', async () => {
  const r = await api('POST', `/projects/${project.id}/db/check`);
  check(r.servers.length === 1 && r.servers[0].state === 'ok', 'vps-src: ok');
  // Simulate the production bug: the winning env file goes back to the local database.
  on('vps-src', "cd /srv/shop && cp project.env /tmp/pe && sed -i 's#^DB_HOST=.*#DB_HOST=db#' project.env && docker compose up -d app >/dev/null 2>&1");
  const r2 = await api('POST', `/projects/${project.id}/db/check`);
  check(r2.servers[0].state === 'wrong' && r2.servers[0].db === 'db', `vps-src flagged: uses "${r2.servers[0].db}"`);
  check((await proj()).shared_db.check.servers[0].state === 'wrong', 'the warning is saved on the project (card shows it)');
  on('vps-src', 'cd /srv/shop && cp /tmp/pe project.env && docker compose up -d app >/dev/null 2>&1');
  for (let i = 0; i < 20 && !onOk('vps-src', 'curl -sf localhost:8080/up'); i++) await sleep(500);
  check((await api('POST', `/projects/${project.id}/db/check`)).servers[0].state === 'ok', 'back to ok after the fix');
});

await step('Turn on load balancing with my own nginx on vps-lb', async () => {
  const { job } = await api('POST', `/projects/${project.id}/lb/enable`, { provider: 'own', lb_server: S.lb.id, method: 'round_robin' });
  await waitJob(job);
  check(onOk('vps-lb', 'nginx -t'), 'nginx installed on vps-lb and config valid');
  check(viaLb() === 'ok vps-src', `request through the load balancer → "${viaLb()}"`);
  const recs = (await cfState()).records;
  check(recs.find((r) => r.name === 'shop.test').content === IP.lb && recs.find((r) => r.name === 'www.shop.test').content === IP.lb, 'Cloudflare DNS → vps-lb');
  check(recs.find((r) => r.name === 'mail.shop.test').content === '172.30.0.99', 'unrelated record untouched');
  const p = await proj();
  check(p.traffic_mode === 'lb' && p.deployments[0].lb_state === 'active', 'project is load balanced, vps-src gets visitors');
  const dns = await api('POST', `/projects/${project.id}/dns/refresh`);
  check(dns && !dns.drift, 'no DNS drift reported (records point at the LB)');
});

await step('Add server: clone vps-src onto blank vps-new and put it in the pool', async () => {
  const { job } = await api('POST', `/projects/${project.id}/lb/scale-out`, { server: S.new.id });
  await waitJob(job);
  const d = await dep(S.new);
  check(d?.lb_state === 'active', 'vps-new is in the load balancer');
  const seen = new Set();
  for (let i = 0; i < 12; i++) seen.add(viaLb());
  check(seen.has('ok vps-src') && seen.has('ok vps-new'), `visitors spread over both servers (${[...seen].join(', ')})`);
  check(canConnect('vps-new', IP.db, 3306), 'vps-new allowed through the database firewall');
  check(on('vps-new', 'cat /srv/shop/.env').includes(`DB_HOST=${IP.db}`), 'vps-new uses the shared database');
  check(on('vps-new', 'docker exec shop-app-1 printenv DB_HOST') === IP.db, 'vps-new app container uses it too');
});

await step('Load balancer traffic: this project only, split by server', async () => {
  const log = '/var/log/nginx/switchboard-lb-shop.access.log';
  const count = (t) => Object.fromEntries([['total', t.total.req], ...t.servers.map((s) => [s.server_name, s.req])]);
  const t0 = count(await api('GET', `/projects/${project.id}/lb/traffic?collect=1`)); // earlier steps' requests
  check(onOk('vps-lb', `test -f ${log}`), 'nginx writes the LB log of this project');
  // Another site on the same server must not be counted.
  on('vps-lb', "printf 'server { listen 80; server_name other.test; location / { return 200 other; } }\\n' > /etc/nginx/conf.d/other-site.conf && nginx -s reload");
  await sleep(500);
  for (let i = 0; i < 30; i++) viaLb();
  for (let i = 0; i < 7; i++) viaLb('other.test');
  check(/ up=172\.30\.0\.2[12]:8080$/.test(on('vps-lb', `tail -n 1 ${log}`)), 'log line says which server answered');
  const t = await api('GET', `/projects/${project.id}/lb/traffic?collect=1`);
  const c = count(t);
  const d = (k) => (c[k] || 0) - (t0[k] || 0);
  check(t.provider === 'own' && d('total') === 30, `30 LB requests counted, other site's 7 left out (${d('total')})`);
  check(d('vps-src') > 0 && d('vps-new') > 0 && d('vps-src') + d('vps-new') === 30, `split by server: vps-src ${d('vps-src')}, vps-new ${d('vps-new')}`);
  check(t.rpm_now > 0 && t.err_now === 0 && t.series.some((b) => b.req), `requests/min now ${t.rpm_now}, ${t.err_now}% errors, chart has data`);
  check(t.server_keys.length >= 2 && t.server_series.some((b) => t.server_keys.every((k) => b[k.k] > 0)), 'chart can be split by server');
  // Log explorer: single requests with all details, filters
  const lg = await api('GET', `/projects/${project.id}/lb/logs?lines=30`);
  const e = lg.entries[0];
  check(lg.entries.length === 30 && lg.entries.every((x) => x.host === 'shop.test' && x.status === 200 && x.method === 'GET'), 'log explorer: 30 newest requests, all for shop.test (other site not in it)');
  check(['vps-src', 'vps-new'].includes(e?.server_name) && /^172\.30\.0\.2[12]:8080$/.test(e?.upstream) && e.ms != null && e.ip && e.ua && Date.parse(e.t) > Date.now() - 5 * 60000, `a line has every detail (${e?.server_name}, ${e?.ms} ms, ${e?.ip})`);
  const only = await api('GET', `/projects/${project.id}/lb/logs?lines=100&server=${S.new.id}`);
  check(only.entries.length >= d('vps-new') && only.entries.every((x) => x.server_name === 'vps-new'), `filter by server: ${only.entries.length} from vps-new only`);
  check((await api('GET', `/projects/${project.id}/lb/logs?status=5`)).entries.length === 0, 'filter 5xx: none');
  check((await api('GET', `/projects/${project.id}/lb/logs?q=nothing-like-this`)).entries.length === 0, 'path search with no match: none');
  on('vps-lb', 'rm -f /etc/nginx/conf.d/other-site.conf && nginx -s reload');
});

await step('Switch to vps-new with NO downtime (requests keep running during the switch)', async () => {
  on('vps-lb', 'rm -f /tmp/codes; touch /tmp/run');
  sh(`docker exec -d vps-lb sh -c ${JSON.stringify("while [ -f /tmp/run ]; do curl -s -o /dev/null -w '%{http_code}\\n' --max-time 5 -H 'Host: shop.test' http://localhost/ >> /tmp/codes; sleep 0.05; done")}`);
  await sleep(1500);
  const { job } = await api('POST', `/projects/${project.id}/switch`, { target: (await dep(S.new)).id });
  await waitJob(job);
  await sleep(1500);
  on('vps-lb', 'rm -f /tmp/run');
  await sleep(500);
  const codes = on('vps-lb', 'cat /tmp/codes').split('\n').filter(Boolean);
  const bad = codes.filter((c) => c !== '200');
  check(codes.length > 50 && bad.length === 0, `${codes.length} requests during the switch, ${bad.length} failed`);
  const seen = new Set();
  for (let i = 0; i < 8; i++) seen.add(viaLb());
  check(seen.size === 1 && seen.has('ok vps-new'), 'all visitors now on vps-new');
  check((await dep(S.src)).lb_state === 'off', 'vps-src is out of the pool');
  check(/172\.30\.0\.21:8080.* down;/.test(on('vps-lb', 'cat /etc/nginx/conf.d/switchboard-lb-shop.conf')), 'nginx marks vps-src down');
});

await step('Rolling deploy (one server at a time)', async () => {
  const { job: a } = await api('POST', `/projects/${project.id}/lb/member`, { deployment: (await dep(S.src)).id, action: 'add' });
  await waitJob(a);
  const { job } = await api('POST', `/projects/${project.id}/deploy`);
  const j = await waitJob(job);
  check(/rolling deploy/.test(j.log) && /deployed on vps-src/.test(j.log) && /deployed on vps-new/.test(j.log), 'deployed on both, one at a time');
  check(/Take vps-src out/.test(j.log) && /Take vps-new out/.test(j.log), 'each server was taken out during its deploy');
  const p = await proj();
  check(p.deployments.every((d) => d.lb_state === 'active'), 'both back in the pool afterwards');
});

await step('A broken server is taken out automatically and comes back', async () => {
  on('vps-src', 'docker stop shop-app-1 >/dev/null');
  let conf = '';
  for (let i = 0; i < 20; i++) {
    await api('POST', `/projects/${project.id}/check`);
    await sleep(2000);
    conf = on('vps-lb', 'cat /etc/nginx/conf.d/switchboard-lb-shop.conf');
    if (/172\.30\.0\.21:8080.* down;/.test(conf)) break;
  }
  check(/172\.30\.0\.21:8080.* down;/.test(conf), 'nginx took vps-src out when it went down');
  const seen = new Set();
  for (let i = 0; i < 6; i++) seen.add(viaLb());
  check(seen.size === 1 && seen.has('ok vps-new'), 'visitors only reach vps-new');
  on('vps-src', 'docker start shop-app-1 >/dev/null');
  for (let i = 0; i < 20; i++) {
    await sleep(2000);
    await api('POST', `/projects/${project.id}/check`);
    await sleep(1000);
    conf = on('vps-lb', 'cat /etc/nginx/conf.d/switchboard-lb-shop.conf');
    if (!/172\.30\.0\.21:8080.* down;/.test(conf)) break;
  }
  check(!/172\.30\.0\.21:8080.* down;/.test(conf), 'vps-src back in nginx once healthy');
  const ev = await api('GET', `/events?project=${project.id}&limit=50`);
  check(ev.some((e) => /load balancer updated — taking out vps-src/.test(e.message)), 'alert: vps-src taken out');
});

await step('Busy server alert', async () => {
  await api('PUT', '/settings', { busy_cpu_pct: 1, busy_mem_pct: 1, busy_minutes: 0 });
  await api('POST', `/servers/${S.new.id}/refresh`);
  const ev = await api('GET', '/events?limit=30');
  check(ev.some((e) => /Server vps-new is BUSY/.test(e.message) && /Add a server to the load balancer of LB Shop/.test(e.message)), 'busy alert suggests adding a server');
  check((await cfState()).telegram.some((m) => /vps-new is BUSY/.test(m.text)), 'busy alert sent to Telegram');
  const s = (await api('GET', '/servers')).find((x) => x.id === S.new.id);
  check(s.metrics?.busy === true, 'server marked BUSY');
  await api('PUT', '/settings', { busy_cpu_pct: 100, busy_mem_pct: 100, busy_minutes: 10 });
  await api('POST', `/servers/${S.new.id}/refresh`);
  check((await api('GET', '/events?limit=10')).some((e) => /vps-new is calm again/.test(e.message)), '"calm again" alert');
  await api('PUT', '/settings', { busy_cpu_pct: 80, busy_mem_pct: 90 });
});

await step('Turn load balancing off → vps-new is the single live server', async () => {
  const { job } = await api('POST', `/projects/${project.id}/lb/disable`, { target: (await dep(S.new)).id });
  await waitJob(job);
  const recs = (await cfState()).records;
  check(recs.find((r) => r.name === 'shop.test').content === IP.new, 'Cloudflare DNS → vps-new directly');
  check(!onOk('vps-lb', 'test -f /etc/nginx/conf.d/switchboard-lb-shop.conf'), 'nginx config removed from vps-lb');
  const p = await proj();
  check(p.traffic_mode === 'single' && p.active_deployment_id === (await dep(S.new)).id, 'project back to one live server');
});

await step('Cloudflare Load Balancing: a half-way failure leaves nothing behind, and old leftovers are reused', async () => {
  const ids = [(await dep(S.src)).id, (await dep(S.new)).id];
  await fetch(`${CF}/__fail_next_lb?message=${encodeURIComponent('Lab: no Load Balancers permission')}`);
  const { job } = await api('POST', `/projects/${project.id}/lb/enable`, { provider: 'cloudflare', members: ids });
  const j = await waitJob(job, 'failed');
  check(/no Load Balancers permission/.test(j.error || ''), 'the real Cloudflare error is shown');
  let st = (await cfState()).lb;
  check(!st.pools.length && !st.monitors.length && !st.lbs.length, 'undo deleted the monitor and pool it had created');
  check((await proj()).traffic_mode === 'single', 'project still single-server');
  // Leftovers from an older Switchboard that did not clean up: same pool name → Cloudflare says "value not unique".
  const acc = `${CF}/client/v4/accounts/acc0123456789abcdef/load_balancers`;
  const post = (path, body) => fetch(`${acc}/${path}`, { method: 'POST', headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await post('monitors', { description: `Switchboard: ${project.name}`, path: '/old' });
  await post('pools', { name: `switchboard-${project.slug}`, origins: [] });
  st = (await cfState()).lb;
  check(st.pools.length === 1 && st.monitors.length === 1, 'leftover pool + monitor in place');
});

await step('Cloudflare Load Balancing (fake Cloudflare API)', async () => {
  const ids = [(await dep(S.src)).id, (await dep(S.new)).id];
  const { job } = await api('POST', `/projects/${project.id}/lb/enable`, { provider: 'cloudflare', members: ids, sticky: true });
  await waitJob(job);
  let st = (await cfState()).lb;
  check(st.monitors.length === 1 && st.monitors[0].port === 8080 && st.monitors[0].path === '/up', 'health monitor created (port 8080, /up)');
  check(st.pools.length === 1 && st.pools[0].origins.length === 2 && st.pools[0].origins.every((o) => o.enabled), 'pool with both servers enabled');
  check(st.lbs.map((l) => l.name).sort().join(',') === 'shop.test,www.shop.test', 'one load balancer per hostname');
  check(st.lbs.every((l) => l.session_affinity === 'cookie' && l.proxied), 'sticky sessions + proxied');
  const info = await api('GET', `/projects/${project.id}/lb`);
  check(info.cloudflare_health?.[IP.src] === true && info.cloudflare_health?.[IP.new] === true, 'Cloudflare health shown for both');
  const t = await api('GET', `/projects/${project.id}/lb/traffic`);
  check(t.provider === 'cloudflare' && t.servers.length === 2 && !t.series, 'LB traffic: Cloudflare LB lists each server (from their own logs)');
  const { job: d } = await api('POST', `/projects/${project.id}/lb/member`, { deployment: ids[0], action: 'drain' });
  await waitJob(d);
  st = (await cfState()).lb;
  check(st.pools[0].origins.find((o) => o.address === IP.src).enabled === false && st.pools[0].origins.find((o) => o.address === IP.new).enabled, 'drain disables vps-src in the pool');
  const { job: off } = await api('POST', `/projects/${project.id}/lb/disable`, { target: ids[1] });
  await waitJob(off);
  st = await cfState();
  check(!st.lb.lbs.length && !st.lb.pools.length && !st.lb.monitors.length, 'load balancers, pool and monitor removed');
  check(st.records.find((r) => r.name === 'shop.test').content === IP.new, 'DNS points at vps-new');
});

console.log(failures ? `\n✖ ${failures} check(s) failed` : '\n✔ All load balancer checks passed');
process.exit(failures ? 1 : 0);
