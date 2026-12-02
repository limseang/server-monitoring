/**
 * SHARED DATABASE SERVER — one database (+ Redis) that every app server of a
 * load-balanced project uses, so all live servers see the same data and sessions.
 *
 * Setup: MySQL / MariaDB / PostgreSQL + Redis in Docker on a server you choose
 * (/opt/switchboard-db), published only on its private IP when it has one, and an
 * iptables allow-list so only your app servers can connect.
 *
 * Move: dump the project's database from the live server → import on the DB server →
 * verify → rewrite every env file that feeds each app (compose env_file + .env, backups kept) →
 * recreate the containers → check inside the app that it really uses the DB server → health check.
 * Any failure after the .env change puts the old files back.
 *
 * The allow-list follows the project: whenever a server joins a project that uses a DB server,
 * it is added (right away from the API / load balancer, and by the monitor as a safety net).
 */
import crypto from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import { encrypt, decrypt } from '../crypto.js';
import { all, get, insert, update, now } from '../db.js';
import { getServer, getProject, getDeployment, deploymentsOf, parseJSON } from '../models.js';
import { probe } from '../health.js';
import { enqueue } from '../jobs.js';
import { alert } from '../events.js';
import { sleep } from '../util.js';
import { connectTo, runRemote, asRoot, dockerBin, shq } from './remote.js';
import { ensureDocker } from './clone.js';
import { setMaintenance } from './app.js';
import { dumpToFile, importFromFile, countTables, backupFilePath, recordBackup, requireDb } from './database.js';

const DIR = '/opt/switchboard-db';
const ENGINES = {
  mysql: { image: 'mysql:8.4', port: 3306, data: '/var/lib/mysql', env: 'MYSQL_ROOT_PASSWORD', type: 'mysql' },
  mariadb: { image: 'mariadb:11.4', port: 3306, data: '/var/lib/mysql', env: 'MARIADB_ROOT_PASSWORD', type: 'mysql' },
  postgres: { image: 'postgres:17', port: 5432, data: '/var/lib/postgresql/data', env: 'POSTGRES_PASSWORD', type: 'postgres' },
};
export const ENGINE_NAMES = Object.keys(ENGINES);
const secret = () => crypto.randomBytes(18).toString('base64url').replace(/[-_]/g, 'x');

export const getDbServer = (id) => get('SELECT * FROM db_servers WHERE id = ?', id);

export function dbServerPublic(d) {
  if (!d) return null;
  const s = getServer(d.server_id);
  const { root_password, redis_password, ...rest } = d;
  return { ...rest, server_name: s?.name, allowed: parseJSON(d.allowed, []), projects: all('SELECT id, name FROM projects WHERE db_server_id = ?', d.id) };
}

/** The shared database as a "deployment-like" object, so the existing dump/import/backup code works on it. */
export function sharedDbDep(project) {
  const dbs = project?.db_server_id ? getDbServer(project.db_server_id) : null;
  const shared = parseJSON(project?.shared_db, null);
  if (!dbs || !shared) return null;
  const s = getServer(dbs.server_id);
  return {
    id: null,
    project_id: project.id,
    server_id: dbs.server_id,
    server_name: `${s?.name || 'DB server'} (database server)`,
    server_ip: s?.ip,
    db_type: ENGINES[dbs.engine].type,
    db_container: dbs.container,
    db_name: shared.name,
    // MySQL: root (dumps need SHOW_ROUTINE, views keep their DEFINER). PostgreSQL: the owner of the tables.
    db_user: ENGINES[dbs.engine].type === 'postgres' ? shared.user : '',
    db_password: ENGINES[dbs.engine].type === 'postgres' ? shared.password : dbs.root_password,
  };
}

/** IPs of every app server of the projects that use this DB server (+ extra ones). */
function appServerIps(dbsId, extraServerIds = []) {
  const ids = new Set(extraServerIds);
  for (const p of all('SELECT id FROM projects WHERE db_server_id = ?', dbsId)) for (const d of deploymentsOf(p.id)) ids.add(d.server_id);
  const ips = new Set();
  for (const id of ids) {
    const s = getServer(id);
    if (s?.ip) ips.add(s.ip);
    if (s?.private_ip) ips.add(s.private_ip);
  }
  return [...ips];
}

/** Only the given IPs may reach the DB and Redis ports (Docker bypasses ufw, so this uses DOCKER-USER). */
export async function writeFirewall(ctx, conn, server, dbs, ips) {
  const ports = [dbs.port, dbs.redis ? dbs.redis_port : null].filter(Boolean);
  const safe = ips.filter((ip) => /^[0-9.]+$/.test(ip));
  const script = `#!/bin/sh
# Managed by Switchboard: only these app servers may connect to the database / Redis.
iptables -N SB-DB 2>/dev/null; iptables -F SB-DB
iptables -A SB-DB -s 127.0.0.0/8 -j RETURN
${safe.map((ip) => `iptables -A SB-DB -s ${ip} -j RETURN`).join('\n')}
iptables -A SB-DB -j DROP
for port in ${ports.join(' ')}; do
  iptables -C DOCKER-USER -p tcp -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j SB-DB 2>/dev/null || iptables -I DOCKER-USER -p tcp -m conntrack --ctorigdstport "$port" --ctdir ORIGINAL -j SB-DB
done
`;
  await runRemote(
    ctx,
    conn,
    asRoot(
      server,
      `mkdir -p ${DIR} && cat > ${DIR}/firewall.sh && chmod 700 ${DIR}/firewall.sh && sh ${DIR}/firewall.sh
# again after a reboot (Docker must be up first)
if command -v crontab >/dev/null 2>&1; then (crontab -l 2>/dev/null | grep -v 'switchboard-db/firewall.sh'; echo '@reboot sleep 40 && sh ${DIR}/firewall.sh') | crontab -; fi`,
    ),
    { stdin: script, quiet: true, timeout: 60000 },
  );
  update('db_servers', dbs.id, { allowed: JSON.stringify(safe) });
  ctx?.log(`Database firewall: only ${safe.join(', ') || 'nobody'} may connect`);
}

/** Re-apply the allow-list after servers were added (scale-out). */
export async function refreshDbFirewall(ctx, dbsId, extraServerIds = []) {
  const dbs = getDbServer(dbsId);
  if (!dbs) return;
  const server = getServer(dbs.server_id);
  const conn = await connectTo(ctx, server);
  try {
    await writeFirewall(ctx, conn, server, dbs, appServerIps(dbs.id, extraServerIds));
  } finally {
    conn.end();
  }
}

/** App-server IPs of this DB server's projects that the allow-list does not have yet. */
export function missingFromAllowList(dbsId) {
  const dbs = getDbServer(dbsId);
  if (!dbs) return [];
  const allowed = new Set(parseJSON(dbs.allowed, []));
  return appServerIps(dbs.id).filter((ip) => /^[0-9.]+$/.test(ip) && !allowed.has(ip));
}

/** Before a server of a shared-database project gets visitors: make sure it may connect. */
export async function ensureDbAllowed(ctx, projectId) {
  const project = getProject(projectId);
  if (!project?.db_server_id || !getDbServer(project.db_server_id)) return;
  const missing = missingFromAllowList(project.db_server_id);
  if (!missing.length) return;
  ctx?.step(`Let ${missing.join(', ')} through the database firewall`);
  await refreshDbFirewall(ctx, project.db_server_id);
}

/** A server was added to a project (any way): queue the allow-list update when it is missing. */
export function queueDbFirewall(projectId, user, { always = false } = {}) {
  const project = getProject(projectId);
  return project?.db_server_id ? queueDbFirewallFor(project.db_server_id, user, { always }) : null;
}

function queueDbFirewallFor(dbsId, user, { always = false } = {}) {
  const dbs = getDbServer(dbsId);
  if (!dbs || dbs.status !== 'ready') return null;
  if (!always && !missingFromAllowList(dbs.id).length) return null;
  if (!always && get("SELECT 1 AS x FROM jobs WHERE type = 'db-firewall' AND status IN ('queued', 'running') AND params LIKE ?", `%"db_server":${dbs.id}%`)) return null;
  const server = getServer(dbs.server_id);
  return enqueue({ type: 'db-firewall', title: `Update the database firewall on ${server?.name}`, serverId: dbs.server_id, params: { db_server: dbs.id }, user });
}

/**
 * Is every app server really using the shared database? (A .env that loses to another env file keeps an app
 * on its old local database — then it writes to a database nobody backs up.)
 */
export async function checkSharedDb(projectId) {
  const project = getProject(projectId);
  const shared = parseJSON(project?.shared_db, null);
  if (!shared || !project.db_server_id) return null;
  const servers = [];
  for (const d of deploymentsOf(projectId)) {
    const row = { deployment_id: d.id, server_name: d.server_name, db: '', redis: '', how: '' };
    if (!d.app_container) {
      servers.push({ ...row, state: 'unknown', how: 'no app container set' });
      continue;
    }
    let conn;
    try {
      const server = getServer(d.server_id);
      conn = await connectTo(null, server);
      Object.assign(row, await appDbHosts(null, conn, server, d));
      row.state = !row.db ? 'unknown' : row.db === shared.host && (!shared.redis || !row.redis || row.redis === shared.host) ? 'ok' : 'wrong';
    } catch (e) {
      Object.assign(row, { state: 'unknown', how: e.message });
    } finally {
      conn?.end();
    }
    servers.push(row);
  }
  const cur = parseJSON(getProject(projectId).shared_db, {});
  update('projects', projectId, { shared_db: JSON.stringify({ ...cur, check: { at: now(), servers } }) });
  return servers;
}

/** Monitor: allow-lists that miss an app server → fix; every 30 min, check what each app really connects to. */
const lastCheck = new Map();
const lastFix = new Map(); // at most every 10 min per DB server, so an unreachable one doesn't get a failing job every minute
export async function sweepSharedDbs() {
  for (const dbs of all("SELECT id FROM db_servers WHERE status = 'ready'")) {
    if (Date.now() - (lastFix.get(dbs.id) || 0) < 10 * 60e3) continue;
    try {
      if (queueDbFirewallFor(dbs.id, 'auto')) lastFix.set(dbs.id, Date.now());
    } catch (e) {
      console.error('[db-firewall]', e.message);
    }
  }
  for (const p of all('SELECT id, name, shared_db FROM projects WHERE db_server_id IS NOT NULL')) {
    if (Date.now() - (lastCheck.get(p.id) || 0) < 30 * 60e3) continue;
    lastCheck.set(p.id, Date.now());
    const before = new Set((parseJSON(p.shared_db, {})?.check?.servers || []).filter((s) => s.state === 'wrong').map((s) => s.server_name));
    const rows = await checkSharedDb(p.id).catch((e) => console.error('[shared-db]', e.message));
    const wrong = (rows || []).filter((s) => s.state === 'wrong' && !before.has(s.server_name));
    if (wrong.length) {
      alert('error', `${p.name}: ${wrong.map((s) => `${s.server_name} uses the database at ${s.db}`).join(', ')} — NOT the shared database server. Its data is not backed up there.`, { projectId: p.id, link: `#/projects/${p.id}` });
    }
  }
}

/* ------------------------------------------------------------------ setup */

export async function setupDbServer(ctx, p) {
  const server = getServer(Number(p.server));
  if (!server) throw new Error('Server not found');
  const eng = ENGINES[p.engine];
  if (!eng) throw new Error('Unknown database engine');
  if (get('SELECT id FROM db_servers WHERE server_id = ?', server.id)) throw new Error(`${server.name} is already a database server`);
  const bind = server.private_ip || server.ip;
  if (!server.private_ip) ctx.warn(`${server.name} has no private IP set — the database listens on the public IP ${server.ip}, protected by the firewall allow-list`);
  let conn = await connectTo(ctx, server);
  try {
    const D = dockerBin(server).replace(/^sudo\s+/, '');
    const ver = (await runRemote(ctx, conn, asRoot(server, `${D} version --format '{{.Server.Version}}' 2>/dev/null || echo none; ${D} compose version --short 2>/dev/null || echo none`), { quiet: true })).stdout.split('\n');
    conn = await ensureDocker(ctx, conn, server, { docker: ver[0]?.trim() || 'none', compose: ver[1]?.trim() || 'none' });

    const rootPw = secret();
    const redisPw = secret();
    const redis = p.redis !== false;
    const compose = `# Managed by Switchboard — shared database${redis ? ' + Redis' : ''}.
name: switchboard-db
services:
  db:
    image: ${eng.image}
    container_name: switchboard-db
    restart: unless-stopped
    environment:
      ${eng.env}: \${DB_ROOT_PASSWORD}
    ports: ["${bind}:${eng.port}:${eng.port}"]
    volumes: ["db:${eng.data}"]
${
  redis
    ? `  redis:
    image: redis:7-alpine
    container_name: switchboard-redis
    restart: unless-stopped
    command: ["redis-server", "--requirepass", "\${REDIS_PASSWORD}", "--appendonly", "yes"]
    ports: ["${bind}:6379:6379"]
    volumes: ["redis:/data"]
`
    : ''
}volumes:
  db: {}
${redis ? '  redis: {}\n' : ''}`;
    ctx.step(`Start ${p.engine}${redis ? ' + Redis' : ''} on ${server.name} (${DIR}, listening on ${bind})`);
    await runRemote(
      ctx,
      conn,
      asRoot(server, `set -e; mkdir -p ${DIR}; umask 077; printf 'DB_ROOT_PASSWORD=%s\\nREDIS_PASSWORD=%s\\n' ${shq(rootPw)} ${shq(redisPw)} > ${DIR}/.env; cat > ${DIR}/docker-compose.yml; cd ${DIR} && ${D} compose up -d`),
      { stdin: compose, timeout: 20 * 60000 },
    );
    const id = insert('db_servers', {
      server_id: server.id,
      engine: p.engine,
      dir: DIR,
      container: 'switchboard-db',
      port: eng.port,
      bind_ip: bind,
      root_password: encrypt(rootPw),
      redis: redis ? 1 : 0,
      redis_container: redis ? 'switchboard-redis' : null,
      redis_port: redis ? 6379 : null,
      redis_password: redis ? encrypt(redisPw) : null,
      allowed: '[]',
      status: 'starting',
      created_at: now(),
    });
    ctx.step('Wait until the database accepts connections');
    // Over TCP: on first start the official images run a temporary socket-only server, then restart.
    const ping =
      eng.type === 'postgres'
        ? `${D} exec switchboard-db pg_isready -h 127.0.0.1 -U postgres -q`
        : `${D} exec -e MYSQL_PWD=${shq(rootPw)} switchboard-db sh -c 'CLI=$(command -v mariadb || command -v mysql); "$CLI" -h127.0.0.1 -uroot -N -e "SELECT 1" >/dev/null'`;
    let ready = false;
    for (let i = 0; i < 90 && !ready; i++) {
      ctx.throwIfCancelled();
      ready = (await runRemote(ctx, conn, asRoot(server, ping), { quiet: true, okCodes: [0, 1, 2, 127], timeout: 30000 })).code === 0;
      if (!ready) await sleep(2000);
    }
    if (!ready) throw new Error('The database did not start in 3 minutes — check "docker logs switchboard-db" on the server');
    await writeFirewall(ctx, conn, server, getDbServer(id), appServerIps(id, (p.allow || []).map(Number)));
    update('db_servers', id, { status: 'ready' });
    ctx.log(`${server.name} is ready as a database server`);
    return id;
  } finally {
    conn.end();
  }
}

/* ------------------------------------------------------------------ move */

/** Write KEY=value lines into an .env file (replace, and append the missing ones when `append`), keeping a backup. */
const ENV_EDIT = (file, append = true) => `f=${shq(file)}
[ -f "$f" ] || { echo "no .env file at $f" >&2; exit 3; }
cp -p "$f" "$f.switchboard-bak"
t=$(mktemp); cat > "$t"
awk -v append=${append ? 1 : 0} 'NR==FNR { i=index($0,"="); if (i>1) { k=substr($0,1,i-1); v[k]=$0 } next }
     { line=$0; for (k in v) if (index(line, k "=")==1) { print v[k]; seen[k]=1; next } print line }
     END { if (append) for (k in v) if (!(k in seen)) print v[k] }' "$t" "$f" > "$t.out" && cat "$t.out" > "$f"
rm -f "$t" "$t.out"`;

const ENV_RESTORE = (file) => `f=${shq(file)}; [ -f "$f.switchboard-bak" ] && cat "$f.switchboard-bak" > "$f"`;

/**
 * Where the app container gets its settings from. With Docker Compose that is every `env_file:` of its
 * service (in order — a later file wins over an earlier one, e.g. Laravel's `[./.env, ../project/.env]`),
 * the project folder's .env (used for ${VARS} in the compose file), and <app_dir>/.env (read by the app itself).
 */
export async function appEnvInfo(ctx, conn, server, dep) {
  const info = { compose: null, envFiles: [], hardcoded: [] };
  if (dep.app_container) {
    const r = await runRemote(ctx, conn, `${dockerBin(server)} inspect -f '{{json .Config.Labels}}' ${shq(dep.app_container)} 2>/dev/null`, { quiet: true, okCodes: [0, 1] });
    const labels = parseJSON(r.stdout.trim(), {}) || {};
    const files = String(labels['com.docker.compose.project.config_files'] || '').split(',').filter((f) => f.startsWith('/'));
    const service = labels['com.docker.compose.service'];
    const project = labels['com.docker.compose.project'];
    if (files.length && service && project) {
      // With several compose files, relative paths are relative to the project folder (the first file's folder).
      const wd = labels['com.docker.compose.project.working_dir'] || path.posix.dirname(files[0]);
      info.compose = { files, wd, service, project };
      for (const f of files) {
        const txt = (await runRemote(ctx, conn, asRoot(server, `cat ${shq(f)}`), { quiet: true, okCodes: [0, 1] })).stdout;
        let svc;
        try {
          svc = YAML.parse(txt)?.services?.[service];
        } catch {
          ctx?.warn(`${dep.server_name}: could not read ${f}`);
        }
        if (!svc) continue;
        const list = svc.env_file == null ? [] : Array.isArray(svc.env_file) ? svc.env_file : [svc.env_file];
        for (const e of list) {
          const p = typeof e === 'string' ? e : e?.path;
          if (typeof p === 'string' && p) info.envFiles.push(path.posix.resolve(wd, p));
        }
        const env = svc.environment;
        for (const k of ['DB_HOST', 'REDIS_HOST']) {
          const v = Array.isArray(env) ? env.find((x) => String(x).startsWith(`${k}=`))?.slice(k.length + 1) : env?.[k];
          if (v != null && !String(v).includes('$')) info.hardcoded.push(`${k}: ${v}`);
        }
      }
    }
  }
  return info;
}

/** The files to change: [{ file, append }]. Keys are added (when missing) to the env_file that wins and to <app_dir>/.env. */
async function envTargets(ctx, conn, server, dep, info) {
  const wanted = [...info.envFiles];
  if (info.compose) wanted.push(`${info.compose.wd}/.env`);
  if (dep.app_dir) wanted.push(`${dep.app_dir}/.env`);
  const uniq = [...new Set(wanted)];
  if (!uniq.length) return [];
  const r = await runRemote(ctx, conn, asRoot(server, `for f in ${uniq.map(shq).join(' ')}; do [ -f "$f" ] && printf '%s\\n' "$f"; done; true`), { quiet: true });
  const exists = new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
  const winner = [...info.envFiles].reverse().find((f) => exists.has(f));
  return uniq.filter((f) => exists.has(f)).map((file) => ({ file, append: file === winner || file === `${dep.app_dir}/.env` }));
}

/**
 * Make the app read its settings again. A restart does NOT reread env_file — Compose containers are recreated
 * (`up -d --force-recreate`, only the services running now, never the local database).
 */
async function recreateApp(ctx, conn, server, dep, info) {
  const D = dockerBin(server);
  if (!dep.app_container) {
    ctx?.warn(`${dep.server_name}: no app container — restart the app yourself so it reads the new .env (e.g. pm2 reload all)`);
    return;
  }
  const c = info.compose;
  if (c) {
    const ps = await runRemote(ctx, conn, `${D} ps --filter ${shq(`label=com.docker.compose.project=${c.project}`)} --format '{{.Label "com.docker.compose.service"}} {{.Names}}'`, { quiet: true });
    const services = new Set([c.service]);
    for (const line of ps.stdout.split('\n')) {
      const [svc, name] = line.trim().split(/\s+/);
      if (svc && name && name !== dep.db_container) services.add(svc);
    }
    await runRemote(
      ctx,
      conn,
      `${D} compose -p ${shq(c.project)} --project-directory ${shq(c.wd)} ${c.files.map((f) => `-f ${shq(f)}`).join(' ')} up -d --force-recreate --no-deps ${[...services].map(shq).join(' ')}`,
      { quiet: true, timeout: 600000 },
    );
    ctx?.log(`${dep.server_name}: recreated ${[...services].join(', ')} (so they read the new settings)`);
  } else {
    ctx?.warn(`${dep.server_name}: ${dep.app_container} was not started by Docker Compose — restarting it. If it gets its settings from "docker run --env-file", recreate it yourself.`);
    await runRemote(ctx, conn, `${D} restart ${shq(dep.app_container)} >/dev/null`, { quiet: true, timeout: 300000 });
  }
  // Laravel with a cached config: rebuild it from the new settings.
  await runRemote(ctx, conn, `${D} exec ${shq(dep.app_container)} sh -c '[ -f bootstrap/cache/config.php ] && php artisan config:cache >/dev/null 2>&1; true'`, { quiet: true, okCodes: [0, 1, 126, 127], timeout: 120000 });
}

/** Asks the running app which database / Redis host it really uses (Laravel config, else the container's env). */
const HOST_PROBE = `for d in "$PWD" /var/www/html /var/www /app /srv/app; do [ -f "$d/artisan" ] && { cd "$d"; break; }; done
if [ -f artisan ] && command -v php >/dev/null 2>&1; then
php 2>/dev/null <<'PHP' || true
<?php
require 'vendor/autoload.php';
$app = require 'bootstrap/app.php';
$app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap();
$c = config('database.default');
$h = config("database.connections.$c.host");
echo "\\nlaravel|", is_array($h) ? implode(',', $h) : $h, '|', config('database.redis.default.host'), "\\n";
PHP
fi
echo "env|$(printenv DB_HOST)|$(printenv REDIS_HOST)"
`;

export async function appDbHosts(ctx, conn, server, dep) {
  if (!dep.app_container) return { db: '', redis: '', how: 'no app container' };
  const r = await runRemote(ctx, conn, `${dockerBin(server)} exec -i ${shq(dep.app_container)} sh -s`, { stdin: HOST_PROBE, quiet: true, okCodes: [0, 1, 2, 126, 127], timeout: 60000 });
  const lines = r.stdout.split('\n').map((l) => l.trim());
  const pick = (tag) => lines.filter((l) => l.startsWith(`${tag}|`)).pop()?.split('|');
  const lv = pick('laravel');
  if (lv?.[1]) return { db: lv[1], redis: lv[2] || '', how: 'Laravel config' };
  const ev = pick('env');
  if (ev?.[1]) return { db: ev[1], redis: ev[2] || '', how: 'container environment' };
  return { db: '', redis: '', how: r.code ? `could not run a check in ${dep.app_container}` : 'not found' };
}

/** Wait a little for the recreated container, then read its hosts. */
async function hostsAfterRestart(ctx, conn, server, dep) {
  let h = { db: '', redis: '' };
  for (let i = 0; i < 10; i++) {
    h = await appDbHosts(ctx, conn, server, dep).catch((e) => ({ db: '', redis: '', how: e.message }));
    if (h.db) break;
    await sleep(2000);
  }
  return h;
}

export async function moveDatabase(ctx, projectId, p) {
  const project = getProject(projectId);
  if (project.db_server_id) throw new Error('This project already uses a database server');
  const dbs = getDbServer(Number(p.db_server));
  if (!dbs || dbs.status !== 'ready') throw new Error('Database server not found or not ready');
  const eng = ENGINES[dbs.engine];
  const deps = deploymentsOf(projectId);
  const source = deps.find((d) => d.id === project.active_deployment_id) || deps.find((d) => d.db_type !== 'none');
  if (!source) throw new Error('No server with a database in this project');
  requireDb(source);
  if ((source.db_type === 'postgres') !== (eng.type === 'postgres')) throw new Error(`The project uses ${source.db_type} but the database server runs ${dbs.engine}`);
  const dbServer = getServer(dbs.server_id);
  const srcServer = getServer(source.server_id);

  const srcConn = await connectTo(ctx, srcServer);
  let dbConn = null;
  let maint = false;
  const edited = []; // deployments whose .env was changed
  const conns = new Map();
  const connFor = async (d) => {
    if (!conns.has(d.server_id)) conns.set(d.server_id, await connectTo(ctx, getServer(d.server_id)));
    return conns.get(d.server_id);
  };
  try {
    dbConn = await connectTo(ctx, dbServer);
    // Database name: what Switchboard knows, else the container's own setting.
    let dbName = source.db_name;
    if (!dbName) {
      const r = await runRemote(ctx, srcConn, `${dockerBin(srcServer)} exec ${shq(source.db_container)} sh -c 'echo "\${MYSQL_DATABASE:-\${MARIADB_DATABASE:-\${POSTGRES_DB:-}}}"'`, { quiet: true });
      dbName = r.stdout.trim();
    }
    if (!/^[A-Za-z0-9_]{1,64}$/.test(dbName || '')) throw new Error(`Can't tell the database name (got "${dbName}") — set it in the project's server settings`);
    const user = `app_${project.slug.replace(/[^a-z0-9]/g, '_')}`.slice(0, 30);
    const pw = secret();
    // Import as root on MySQL (views/routines keep their DEFINER), as the owner on PostgreSQL.
    const target =
      eng.type === 'postgres'
        ? { id: null, server_id: dbServer.id, server_name: dbServer.name, db_type: eng.type, db_container: dbs.container, db_name: dbName, db_user: user, db_password: encrypt(pw) }
        : { id: null, server_id: dbServer.id, server_name: dbServer.name, db_type: eng.type, db_container: dbs.container, db_name: dbName, db_user: '', db_password: dbs.root_password };

    if (p.maintenance !== false) {
      ctx.step(`Maintenance mode ON at ${source.server_name} (no new writes while moving)`);
      maint = await setMaintenance(ctx, srcConn, project, source, true);
    }
    ctx.step(`Dump the database on ${source.server_name}`);
    const srcTables = await countTables(srcConn, srcServer, source);
    if (srcTables === 0) throw new Error(`The database on ${source.server_name} has 0 tables — refusing to move an empty database`);
    const file = backupFilePath(project, source, 'move');
    const dump = await dumpToFile(ctx, srcConn, srcServer, source, file);
    recordBackup(project, source, 'manual', file, dump.size, srcTables, `Before moving to ${dbServer.name}`);
    ctx.log(`Dump OK (${srcTables} tables), kept as a backup`);

    ctx.step(`Create database "${dbName}" and user "${user}" on ${dbServer.name}`);
    const rootPw = decrypt(dbs.root_password);
    const sql =
      eng.type === 'postgres'
        ? `psql -U postgres -v ON_ERROR_STOP=1 -q -c "DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${user}') THEN CREATE ROLE ${user} LOGIN PASSWORD '${pw}'; ELSE ALTER ROLE ${user} LOGIN PASSWORD '${pw}'; END IF; END \\$\\$;" && (psql -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${dbName}'" | grep -q 1 || psql -U postgres -q -c "CREATE DATABASE ${dbName} OWNER ${user}")`
        : `CLI=$(command -v mariadb || command -v mysql); "$CLI" -uroot -e "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS '${user}'@'%' IDENTIFIED BY '${pw}'; ALTER USER '${user}'@'%' IDENTIFIED BY '${pw}'; GRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${user}'@'%'; FLUSH PRIVILEGES;"`;
    await runRemote(ctx, dbConn, asRoot(dbServer, `${dockerBin(dbServer).replace(/^sudo\s+/, '')} exec -e MYSQL_PWD=${shq(rootPw)} -e PGPASSWORD=${shq(rootPw)} ${shq(dbs.container)} sh -c ${shq(sql)}`), { quiet: true, timeout: 120000 });

    ctx.step(`Import into ${dbServer.name}`);
    await importFromFile(ctx, dbConn, dbServer, target, file);
    const n = await countTables(dbConn, dbServer, target);
    if (n !== srcTables) throw new Error(`Verification failed: ${source.server_name} has ${srcTables} tables, the database server has ${n}`);
    ctx.log(`Verified: ${n} tables ✓`);

    // Let the app servers in before they switch over.
    await writeFirewall(ctx, dbConn, dbServer, dbs, appServerIps(dbs.id, deps.map((d) => d.server_id)));

    const env = [`DB_HOST=${dbs.bind_ip}`, `DB_PORT=${dbs.port}`, `DB_DATABASE=${dbName}`, `DB_USERNAME=${user}`, `DB_PASSWORD=${pw}`];
    if (eng.type === 'postgres') env.unshift('DB_CONNECTION=pgsql');
    if (dbs.redis && p.redis !== false) {
      env.push(`REDIS_HOST=${dbs.bind_ip}`, `REDIS_PORT=${dbs.redis_port}`, `REDIS_PASSWORD=${decrypt(dbs.redis_password)}`, 'SESSION_DRIVER=redis', 'CACHE_STORE=redis', 'CACHE_DRIVER=redis');
    }
    const redisMoved = !!(dbs.redis && p.redis !== false);
    const checks = [];
    for (const d of deps) {
      const conn = await connFor(d);
      const server = getServer(d.server_id);
      const info = await appEnvInfo(ctx, conn, server, d);
      const files = await envTargets(ctx, conn, server, d, info);
      if (!files.length) {
        if (d.app_dir) throw new Error(`${d.server_name}: no .env file at ${d.app_dir}/.env${info.compose ? ' and no env_file in docker-compose' : ''}`);
        ctx.warn(`${d.server_name}: no app folder set and no env_file found — update its settings by hand: ${env.map((l) => l.split('=')[0]).join(', ')}`);
        continue;
      }
      ctx.step(`Point ${d.server_name} at the database server (${files.map((f) => f.file).join(', ')} — old ones kept as .switchboard-bak)`);
      const rec = { d, info, files: [] };
      edited.push(rec);
      for (const f of files) {
        await runRemote(ctx, conn, asRoot(server, ENV_EDIT(f.file, f.append)), { stdin: `${env.join('\n')}\n`, quiet: true });
        rec.files.push(f.file);
        ctx.log(`${d.server_name}: ${f.file} updated`);
      }
      await recreateApp(ctx, conn, server, d, info);
      // Check inside the app what it really connects to now (a later env_file or a hard-coded "environment:" would win).
      const h = await hostsAfterRestart(ctx, conn, server, d);
      const want = dbs.bind_ip;
      if (!h.db) {
        ctx.warn(`${d.server_name}: could not read the database host inside the app (${h.how}) — make sure it uses ${want}`);
      } else if (h.db !== want || (redisMoved && h.redis && h.redis !== want)) {
        const what = h.db !== want ? `the database at "${h.db}"` : `Redis at "${h.redis}"`;
        throw new Error(
          `${d.server_name}: after the change the app still uses ${what}, not ${want} (${h.how})` +
            (info.hardcoded.length ? ` — docker-compose sets ${info.hardcoded.join(', ')} under "environment:"; change that first` : ' — another env file or setting wins over the one Switchboard changed'),
        );
      } else ctx.log(`${d.server_name}: the app now connects to ${want} ✓ (${h.how})`);
      checks.push({ deployment_id: d.id, server_name: d.server_name, db: h.db, redis: h.redis, how: h.how, state: h.db ? 'ok' : 'unknown' });
    }

    ctx.step('Health check every server with the new database');
    if (maint) {
      await setMaintenance(ctx, srcConn, project, source, false, { signal: null });
      maint = false;
    }
    for (const d of deps) {
      let r;
      for (let i = 0; i < 10; i++) {
        r = await probe(project, d);
        if (r.ok) break;
        await sleep(3000);
      }
      if (!r.ok && d.id === source.id) throw new Error(`${d.server_name} is not healthy with the new database (${r.error})`);
      (r.ok ? ctx.log : ctx.warn)(`${d.server_name}: ${r.ok ? `HTTP ${r.code}` : r.error}`);
    }

    update('projects', projectId, {
      db_server_id: dbs.id,
      shared_db: JSON.stringify({ name: dbName, user, password: encrypt(pw), host: dbs.bind_ip, port: dbs.port, redis: redisMoved, moved_at: now(), from: source.server_name, check: { at: now(), servers: checks } }),
    });
    for (const d of edited) update('deployments', d.id, { shared_db_at: now(), data_at: null, data_note: 'Uses the shared database' });
    ctx.log(`Done. All servers of ${project.name} now use the database on ${dbServer.name}. The old database containers are untouched (stop them when you're sure).`);
  } catch (e) {
    if (edited.length) {
      ctx.step('Something failed — putting the old .env files back');
      for (const { d, info, files } of edited) {
        try {
          const conn = await connFor(d);
          const server = getServer(d.server_id);
          for (const f of files) await runRemote(ctx, conn, asRoot(server, ENV_RESTORE(f)), { quiet: true, signal: null });
          await recreateApp(ctx, conn, server, d, info);
          ctx.log(`${d.server_name}: old settings back (${files.join(', ')})`);
        } catch (e2) {
          ctx.warn(`${d.server_name}: could not restore (${e2.message}) — copy the .switchboard-bak files back by hand: ${files.join(', ')}`);
        }
      }
    }
    throw e;
  } finally {
    if (maint) {
      try {
        await setMaintenance(ctx, srcConn, project, source, false, { signal: null });
      } catch (e) {
        ctx.warn(`Could not turn maintenance off at ${source.server_name}: ${e.message}`);
      }
    }
    srcConn.end();
    dbConn?.end();
    for (const c of conns.values()) c.end();
  }
}

/* ------------------------------------------------------------------ join */

/** The DB host the Laravel app really uses right now (from its loaded config), or null if it can't be read. */
async function appDbHost(ctx, conn, server, dep) {
  if (!dep.app_container) return null;
  const php = `echo "SBHOST=".config("database.connections.".config("database.default").".host");`;
  const r = await runRemote(ctx, conn, `${dockerBin(server)} exec ${shq(dep.app_container)} php artisan tinker --execute=${shq(php)}`, { quiet: true, timeout: 90000, okCodes: [0, 1, 126, 127, 255] });
  const m = /SBHOST=(\S*)/.exec(r.stdout || '');
  if (m) return m[1];
  // Not Laravel: the container's own DB_HOST, when Docker Compose passes one in.
  const e = await runRemote(ctx, conn, `${dockerBin(server)} exec ${shq(dep.app_container)} printenv DB_HOST`, { quiet: true, okCodes: [0, 1, 126, 127] });
  return e.code === 0 && e.stdout.trim() ? e.stdout.trim() : null;
}

/**
 * Every .env that can feed the app: the one in the app folder (Docker Compose reads it, maybe as env_file)
 * and the Laravel .env the app container sees through its mount, when that is a different file on the host.
 */
async function envFilesOf(ctx, conn, server, dep) {
  const files = [`${dep.app_dir}/.env`];
  if (!dep.app_container) return files;
  const r = await runRemote(ctx, conn, `${dockerBin(server)} inspect -f '{{.Config.WorkingDir}}|{{range .Mounts}}{{.Source}}=>{{.Destination}};{{end}}' ${shq(dep.app_container)}`, { quiet: true, okCodes: [0, 1] });
  const [wd, mounts = ''] = (r.stdout || '').trim().split('|');
  if (!wd) return files;
  for (const m of mounts.split(';').filter(Boolean)) {
    const [src, dst] = m.split('=>');
    if (src && dst && (wd === dst || wd.startsWith(`${dst.replace(/\/$/, '')}/`))) {
      const f = `${src.replace(/\/$/, '')}${wd.slice(dst.replace(/\/$/, '').length)}/.env`.replace(/\/+/g, '/');
      const ok = await runRemote(ctx, conn, asRoot(server, `test -f ${shq(f)}`), { quiet: true, okCodes: [0, 1] });
      if (ok.code === 0 && !files.includes(f)) files.push(f);
    }
  }
  return files;
}

/**
 * Restart the app so it reads the new settings. When Docker Compose hands DB_HOST to the container as an
 * environment variable (env_file / environment), a restart keeps the old value — the app services must be
 * re-created with `docker compose up -d` (the project's own database container is left alone).
 */
async function reloadApp(ctx, conn, server, dep, composeEnv) {
  if (!composeEnv) return restartApp(ctx, conn, server, dep);
  const D = dockerBin(server);
  const c = shq(dep.app_container);
  const script =
    `wd=$(${D} inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' ${c}); ` +
    `cf=$(${D} inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' ${c}); ` +
    `p=$(${D} inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' ${c}); ` +
    `[ -n "$wd" ] && [ -n "$p" ] || { echo "not started by Docker Compose" >&2; exit 4; }; ` +
    `svcs=$(${D} ps -q --filter "label=com.docker.compose.project=$p" | while read -r x; do n=$(${D} inspect -f '{{.Name}}' "$x" | tr -d /); [ "$n" = ${shq(dep.db_container || '-')} ] || ${D} inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$x"; done | sort -u | tr '\\n' ' '); ` +
    `files=""; for f in $(echo "$cf" | tr ',' ' '); do files="$files -f $f"; done; ` +
    `cd "$wd" && if ${D} compose version >/dev/null 2>&1; then ${D} compose -p "$p" $files up -d --no-deps $svcs; else docker-compose -p "$p" $files up -d --no-deps $svcs; fi`;
  await runRemote(ctx, conn, script, { quiet: true, timeout: 600000 });
  ctx.log(`${dep.server_name}: app containers re-created (Docker Compose passes the database settings as environment variables)`);
}

/**
 * Point a server that was added to the project AFTER the database moved (or whose app never really switched)
 * at the shared database server: firewall → connection test → .env → reload → verify the host the app uses →
 * health check. Any failure after the .env change puts the old .env files back.
 */
export async function joinSharedDb(ctx, projectId, depId) {
  const project = getProject(projectId);
  if (!project?.db_server_id) throw new Error('This project has no shared database');
  const dbs = getDbServer(project.db_server_id);
  const shared = parseJSON(project.shared_db, null);
  if (!dbs || !shared?.password) throw new Error('The shared database settings are missing — move the database again');
  const dep = deploymentsOf(projectId).find((d) => d.id === Number(depId));
  if (!dep) throw new Error('That server is not part of this project');
  if (!dep.app_dir) throw new Error(`${dep.server_name}: set its app folder first (the folder with the .env)`);
  const server = getServer(dep.server_id);
  const host = shared.host || dbs.bind_ip;

  ctx.step(`Let ${dep.server_name} through the database firewall`);
  await refreshDbFirewall(ctx, dbs.id, [dep.server_id]);

  const isLive = project.active_deployment_id === dep.id;
  const dbServer = getServer(dbs.server_id);
  const conn = await connectTo(ctx, server);
  const edited = [];
  let composeEnv = false;
  let maint = false;
  let dbConn = null;
  try {
    const before = await appDbHost(ctx, conn, server, dep);
    if (before) ctx.log(`${dep.server_name}: the app uses database host ${before} now`);

    ctx.step(`Test the connection ${dep.server_name} → ${host}:${shared.port || dbs.port}`);
    const port = Number(shared.port || dbs.port);
    const t = await runRemote(ctx, conn, `timeout 8 bash -c ${shq(`</dev/tcp/${host}/${port}`)} 2>&1 || timeout 8 nc -z -w 6 ${shq(host)} ${port}`, { quiet: true, okCodes: [0, 1, 2, 124, 127] });
    if (t.code !== 0) throw new Error(`${dep.server_name} can't reach the database server at ${host}:${port}. Check the database server's cloud/provider firewall too (Switchboard only manages the one on the server itself).`);
    ctx.log('Connection OK ✓');

    // A standby joins the shared database only when that database really has the live data.
    const live = isLive ? null : deploymentsOf(projectId).find((d) => d.id === project.active_deployment_id);
    if (live) {
      const liveServer = getServer(live.server_id);
      const lc = await connectTo(ctx, liveServer);
      try {
        const lh = await appDbHost(ctx, lc, liveServer, live);
        if (lh !== null && lh !== host) {
          throw new Error(`The live server ${live.server_name} still uses its own database (${lh}), not the shared one — so the shared database does not have the live data. Run "Check DB link" on ${live.server_name} first: it copies its data into the shared database and switches it over.`);
        }
        if (lh === null) ctx.warn(`Could not read which database ${live.server_name} (live) uses — make sure it is the shared one`);
      } finally {
        lc.end();
      }
    }

    const env = [`DB_HOST=${host}`, `DB_PORT=${port}`, `DB_DATABASE=${shared.name}`, `DB_USERNAME=${shared.user}`, `DB_PASSWORD=${decrypt(shared.password)}`];
    if (ENGINES[dbs.engine].type === 'postgres') env.unshift('DB_CONNECTION=pgsql');
    if (shared.redis && dbs.redis) {
      env.push(`REDIS_HOST=${host}`, `REDIS_PORT=${dbs.redis_port}`, `REDIS_PASSWORD=${decrypt(dbs.redis_password)}`, 'SESSION_DRIVER=redis', 'CACHE_STORE=redis', 'CACHE_DRIVER=redis');
    }
    // Nothing to do only when the app already uses the shared host AND its .env has every setting (same user/password).
    const cur = await runRemote(ctx, conn, asRoot(server, `cat ${shq(`${dep.app_dir}/.env`)}`), { quiet: true, okCodes: [0, 1] });
    const lines = new Set((cur.stdout || '').split('\n').map((l) => l.trim()));
    if (before === host && env.every((l) => lines.has(l))) {
      ctx.log(`${dep.server_name} already uses the shared database — nothing to change`);
    } else {
      if (isLive && before !== host) {
        // The LIVE server still uses its own database: that one has the real data. Copy it into the shared
        // database (no writes meanwhile) before pointing the app there — never switch the live site to an old copy.
        if (before === null) throw new Error(`Can't read which database ${dep.server_name} (live) uses, so it can't be switched safely. Check its DB_HOST by hand.`);
        requireDb(dep);
        ctx.step(`Maintenance mode ON at ${dep.server_name} (no new writes while copying)`);
        maint = await setMaintenance(ctx, conn, project, dep, true);
        const target = sharedDbDep(project);
        dbConn = await connectTo(ctx, dbServer);
        ctx.step(`Back up the shared database on ${dbServer.name} (it gets replaced by the live data)`);
        try {
          const oldFile = backupFilePath(project, target, 'before-join');
          const oldTables = await countTables(dbConn, dbServer, target);
          const od = await dumpToFile(ctx, dbConn, dbServer, target, oldFile);
          recordBackup(project, target, 'manual', oldFile, od.size, oldTables, `Shared database before ${dep.server_name}'s live data replaced it`);
          ctx.log(`Kept as a backup (${oldTables} tables)`);
        } catch (e) {
          ctx.warn(`Could not back up the old shared database (${e.message}) — going on, the live data is what counts`);
        }
        ctx.step(`Copy the live data: ${dep.server_name} → ${dbServer.name}`);
        const n0 = await countTables(conn, server, dep);
        if (n0 === 0) throw new Error(`The database on ${dep.server_name} has 0 tables — refusing to copy an empty database`);
        const file = backupFilePath(project, dep, 'join');
        const d = await dumpToFile(ctx, conn, server, dep, file);
        recordBackup(project, dep, 'manual', file, d.size, n0, `Before moving ${dep.server_name}'s data into the shared database`);
        await importFromFile(ctx, dbConn, dbServer, target, file);
        const n1 = await countTables(dbConn, dbServer, target);
        if (n1 !== n0) throw new Error(`Verification failed: ${dep.server_name} has ${n0} tables, the shared database ${n1}`);
        ctx.log(`Verified: ${n1} tables ✓ (${dep.server_name}'s own database container is left as it is)`);
      }
      if (dep.app_container) {
        const e = await runRemote(ctx, conn, `${dockerBin(server)} exec ${shq(dep.app_container)} printenv DB_HOST`, { quiet: true, okCodes: [0, 1] });
        composeEnv = e.code === 0 && !!e.stdout.trim();
      }
      for (const f of await envFilesOf(ctx, conn, server, dep)) {
        ctx.step(`Point ${dep.server_name} at the database server (${f}, old one kept as .env.switchboard-bak)`);
        await runRemote(ctx, conn, asRoot(server, ENV_EDIT(f)), { stdin: `${env.join('\n')}\n`, quiet: true });
        edited.push(f);
      }
      await reloadApp(ctx, conn, server, dep, composeEnv);
      const after = await appDbHost(ctx, conn, server, dep);
      if (after !== null && after !== host) {
        throw new Error(`${dep.server_name}: after the change the app still uses database host "${after}" — its settings come from somewhere else (check docker-compose.yml "environment:" for DB_HOST)`);
      }
      if (after === host) ctx.log(`Verified: the app now uses ${host} ✓`);
      else ctx.warn(`${dep.server_name}: could not read the app's database host (no Laravel app container?) — check it by hand`);
    }

    if (maint) {
      await setMaintenance(ctx, conn, project, dep, false, { signal: null });
      maint = false;
    }
    ctx.step(`Health check ${dep.server_name}`);
    let r;
    for (let i = 0; i < 10; i++) {
      r = await probe(project, getDeployment(dep.id));
      if (r.ok) break;
      await sleep(3000);
    }
    if (!r.ok) throw new Error(`${dep.server_name} is not healthy with the shared database (${r.error})`);
    ctx.log(`${dep.server_name}: HTTP ${r.code}`);
    update('deployments', dep.id, { shared_db_at: now(), data_at: null, data_note: 'Uses the shared database' });
    ctx.log(`Done. ${dep.server_name} now uses the shared database on ${getServer(dbs.server_id)?.name}. Its own database container is untouched (stop it when you're sure).`);
  } catch (e) {
    if (edited.length) {
      ctx.step('Something failed — putting the old .env files back');
      try {
        for (const f of edited) await runRemote(ctx, conn, asRoot(server, ENV_RESTORE(f)), { quiet: true, signal: null });
        await reloadApp(ctx, conn, server, dep, composeEnv);
      } catch (e2) {
        ctx.warn(`${dep.server_name}: could not restore .env (${e2.message}) — copy .env.switchboard-bak back by hand!`);
      }
    }
    throw e;
  } finally {
    if (maint) {
      try {
        await setMaintenance(ctx, conn, project, dep, false, { signal: null });
      } catch (e) {
        ctx.warn(`Could not turn maintenance off at ${dep.server_name}: ${e.message}`);
      }
    }
    conn.end();
    dbConn?.end();
  }
}
