/**
 * ONLY ALLOW CLOUDFLARE — a firewall on the server for the web ports (80/443), so nobody can go around
 * Cloudflare by using the server's own IP. Let in: Cloudflare, private networks, all your servers, Switchboard.
 *  - iptables chain SB-WEB, used from INPUT (nginx on the server) and DOCKER-USER (Docker's published ports,
 *    which bypass ufw). Only ports 80/443: SSH and everything else is never touched.
 *  - Before: every site on the server must go through Cloudflare (orange cloud), or it is not turned on.
 *  - After: the sites are opened again. If one stopped answering, it is undone — and the server undoes it by
 *    itself after 3 minutes when Switchboard doesn't confirm.
 *  - Every minute syncWebGuards() keeps the list right: Switchboard's own IP can change (home internet), servers
 *    are added. Otherwise health checks would fail and a healthy server would look down.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { all, get, update, now } from '../db.js';
import { bus } from '../bus.js';
import { alert, logEvent } from '../events.js';
import { defineJob } from '../jobs.js';
import { getServer, parseJSON } from '../models.js';
import { getSetting } from '../settings.js';
import { listRecords, listZones } from '../cloudflare.js';
import { connect, exec, shq, withSSH } from '../ssh.js';
import { sleep } from '../util.js';
import { connectTo, runRemote, asRoot } from './remote.js';
import { serverIps, switchboardIp } from './sshguard.js';
import { CF_RANGES, PRIVATE_RANGES, ipKind } from './ddosguard.js';

const DIR = '/etc/switchboard/webguard';
const UNDO_AFTER = 180; // seconds
const PATHS = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH'; // cron has no sbin

/* ------------------------------------------------------------------ the firewall script */
const v6 = (r) => r.includes(':');

/** The script that (re)applies the rules. The chain is replaced in one step, so there is no gap. */
export function guardScript(extra) {
  const list = [...new Set([...CF_RANGES, ...PRIVATE_RANGES, ...extra.filter((ip) => net.isIP(ip)).sort()])];
  const rules = (six) => ['*filter', ':SB-WEB - [0:0]', '-A SB-WEB -i lo -j RETURN', ...list.filter((r) => v6(r) === six).map((r) => `-A SB-WEB -s ${r} -j RETURN`), '-A SB-WEB -j DROP', 'COMMIT'].join('\n');
  return `#!/bin/sh
# Managed by Switchboard (Traffic → Only allow Cloudflare). Turn it off by hand: sh ${DIR}/off.sh
${PATHS}
each() { # each <iptables command>: every place where web traffic comes in
  t=$1; op=$2
  $t -w 5 $op INPUT -p tcp -m multiport --dports 80,443 -j SB-WEB || return 1
  $t -w 5 $op INPUT -p udp --dport 443 -j SB-WEB || return 1
  if $t -w 5 -S DOCKER-USER >/dev/null 2>&1; then
    for p in 80 443; do $t -w 5 $op DOCKER-USER -p tcp -m conntrack --ctstate DNAT --ctorigdstport $p --ctdir ORIGINAL -j SB-WEB || return 1; done
    $t -w 5 $op DOCKER-USER -p udp -m conntrack --ctstate DNAT --ctorigdstport 443 --ctdir ORIGINAL -j SB-WEB || return 1
  fi
}
clear() { while $1 -w 5 -S | grep -q -- '-j SB-WEB'; do $1 -w 5 -S | grep -- '-j SB-WEB' | sed 's/^-A/-D/' | while read -r r; do $1 -w 5 $r || exit 1; done || return 1; done; }
[ "$1" = check ] && { each iptables -C 2>/dev/null || exit 1; { ip6tables -S >/dev/null 2>&1 || exit 0; }; each ip6tables -C 2>/dev/null; exit $?; }
set -e
iptables-restore -w 5 -n <<'RULES'
${rules(false)}
RULES
each iptables -C 2>/dev/null || { clear iptables; each iptables -I; }
if ip6tables -S >/dev/null 2>&1; then
ip6tables-restore -w 5 -n <<'RULES'
${rules(true)}
RULES
each ip6tables -C 2>/dev/null || { clear ip6tables; each ip6tables -I; }
fi
`;
}

/** Removes everything. Also works when the script above is gone. */
export const OFF = `${PATHS}
for t in iptables ip6tables; do
  $t -w 5 -S 2>/dev/null | grep -- '-j SB-WEB' | sed 's/^-A/-D/' | while read -r r; do $t -w 5 $r; done
  $t -w 5 -F SB-WEB 2>/dev/null; $t -w 5 -X SB-WEB 2>/dev/null
done
if command -v crontab >/dev/null 2>&1; then crontab -l 2>/dev/null | grep -v '${DIR}/' | crontab - 2>/dev/null; fi
rm -rf ${DIR}
! iptables -w 5 -S 2>/dev/null | grep -q SB-WEB`;

// After a restart of the server, and every 5 minutes in case something (Docker, ufw) cleared the rules.
const CRON = `if command -v crontab >/dev/null 2>&1; then (crontab -l 2>/dev/null | grep -v '${DIR}/'; echo '@reboot sleep 30 && [ -f ${DIR}/on.sh ] && sh ${DIR}/on.sh'; echo '*/5 * * * * [ -f ${DIR}/on.sh ] && { sh ${DIR}/on.sh check || sh ${DIR}/on.sh; } >/dev/null 2>&1') | crontab - && echo CRON; fi; true`;

export const guardOn = (server) => !!parseJSON(server?.web_guard, null);
const allowed = (me) => [...new Set([...serverIps(), me].filter(Boolean))];

/* ------------------------------------------------------------------ checks before */
const NAMES = `${PATHS}
{ command -v nginx >/dev/null 2>&1 && nginx -T 2>/dev/null; docker ps --format '{{.Names}}' 2>/dev/null | grep -qx switchboard-edge && docker exec switchboard-edge nginx -T 2>/dev/null; } | sed 's/#.*//' | tr ';{}' '\\n\\n\\n' | grep -E '^[[:space:]]*server_name[[:space:]]' | awk '{for (i=2;i<=NF;i++) print $i}' | sort -u; echo "@@ipt $(command -v iptables-restore >/dev/null 2>&1 && iptables -S >/dev/null 2>&1 && echo yes)"`;
const HOST = /^(?=.{4,253}$)([a-z0-9_-]+\.)+[a-z][a-z0-9-]+$/i;

/**
 * Which names reach this server without Cloudflare. Pure, for tests.
 * records: every A/AAAA/CNAME record of the zones; sites: names used by the server's websites; linkedIds: records linked
 * to its projects; dbHosts: outside database access, which must stay "DNS only" (Cloudflare doesn't carry databases).
 * → { direct: websites (would go down), other: may be a website or not, db: databases, proxied: names that are fine }
 */
export function classifyRecords(records, sites, ips, linkedIds = new Set(), dbHosts = []) {
  const site = new Set(sites.map((s) => s.toLowerCase()));
  const isSite = (n) => site.has(n) || [...site].some((s) => s.startsWith('*.') && n.endsWith(s.slice(1)));
  const byName = new Map();
  for (const r of records) byName.set(r.name.toLowerCase(), [...(byName.get(r.name.toLowerCase()) || []), r]);
  // Does this name end up on the server without passing Cloudflare? (follows "DNS only" CNAMEs)
  const exposed = (name, depth = 0) => (byName.get(name) || []).some((r) => !r.proxied && (r.type === 'CNAME' ? depth < 8 && exposed(r.content.toLowerCase(), depth + 1) : ips.includes(r.content)));
  const db = new Set(dbHosts.map((h) => h.toLowerCase()));
  const out = { direct: [], other: [], db: [], proxied: [] };
  for (const [name, rs] of byName) {
    // A record of a project here counts even while it points to another server: switching here must keep working.
    const linkedGrey = rs.some((r) => linkedIds.has(r.id) && !r.proxied);
    if (linkedGrey || exposed(name)) (db.has(name) ? out.db : isSite(name) ? out.direct : out.other).push(name);
    else if (rs.some((r) => r.proxied && ips.includes(r.content)) || rs.some((r) => r.proxied && (isSite(name) || linkedIds.has(r.id)))) out.proxied.push(name);
  }
  return out;
}

/** Host names of outside database access. */
const dbNames = (projects) => projects.map((p) => parseJSON(p.db_access, null)).filter((a) => a?.host).map((a) => a.host.toLowerCase());
const projectsOn = (serverId) => all('SELECT * FROM projects WHERE lb_server_id = ? OR id IN (SELECT project_id FROM deployments WHERE server_id = ?)', serverId, serverId);

/** Everything that decides whether it is safe. Changes nothing. */
export async function previewWebGuard(server, conn0) {
  const conn = conn0 || (await connect(server, { timeout: 15000 }));
  let me;
  let out;
  try {
    me = await switchboardIp(conn);
    out = (await exec(conn, asRoot(server, NAMES), { timeout: 60000 })).stdout;
  } finally {
    if (!conn0) conn.end();
  }
  const stop = []; // must be fixed first
  const warn = []; // the user decides
  if (!/^@@ipt yes$/m.test(out)) stop.push('iptables is not available on this server, so Switchboard can\'t set the firewall.');
  if (!me) stop.push('Switchboard could not find out its own IP address, and would lock itself out.');

  const projects = projectsOn(server.id);
  const linked = projects.flatMap((p) => parseJSON(p.dns_records, []) || []);
  const nginxNames = out.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('@@'));
  const dbHosts = dbNames(projects);
  const sites = [...new Set([...nginxNames, ...projects.flatMap((p) => [p.domain, p.health_host]).filter(Boolean).map((h) => h.toLowerCase()), ...all('SELECT host FROM domains WHERE server_id = ?', server.id).map((d) => d.host.toLowerCase())])];
  const ips = [server.ip, server.ipv6].filter(Boolean);

  let records = [];
  let zones = [];
  if (!getSetting('cf_token')) stop.push('Connect Cloudflare first (Settings → Cloudflare): Switchboard must check that every site goes through it.');
  else {
    try {
      zones = await listZones();
      records = (await Promise.all(zones.map((z) => listRecords(z.id)))).flat();
    } catch (e) {
      stop.push(`Could not read your DNS records, so it is not known which sites use Cloudflare: ${e.message}`);
    }
  }
  const c = classifyRecords(records, sites, ips, new Set(linked.map((r) => r.id)), dbHosts);
  if (c.direct.length) stop.push(`Not going through Cloudflare: ${c.direct.join(', ')}. Turn on the orange cloud (Proxied) for ${c.direct.length === 1 ? 'it' : 'them'} first, or visitors can't open ${c.direct.length === 1 ? 'it' : 'them'} any more.`);
  if (c.other.length) warn.push(`Not going through Cloudflare: ${c.other.join(', ')}. For a database, mail or SSH that is right: leave it like that, it keeps working. If one of them is a website or an API, turn on the orange cloud (Proxied) for it first, or it stops working.`);
  const dbWeb = c.db.filter((h) => nginxNames.includes(h));
  if (dbWeb.length) warn.push(`${dbWeb.join(', ')} is your database address, but nginx also serves a web page there (phpMyAdmin?). The database keeps working; the page can't be opened any more. Give the page its own name with the orange cloud.`);

  // Names nginx answers to that are in none of your Cloudflare zones: ask public DNS.
  const inZone = (h) => zones.some((z) => h === z.name.toLowerCase() || h.endsWith(`.${z.name.toLowerCase()}`));
  const foreign = sites.filter((h) => HOST.test(h) && !inZone(h) && !dbHosts.includes(h)).slice(0, 50);
  const elsewhere = (await Promise.all(foreign.map(async (h) => {
    const found = await Promise.race([Promise.all([dns.resolve4(h).catch(() => []), dns.resolve6(h).catch(() => [])]), sleep(5000).then(() => [])]);
    return found.flat().some((ip) => ips.includes(ip)) ? h : null;
  }))).filter(Boolean);
  if (elsewhere.length) stop.push(`${elsewhere.join(', ')} ${elsewhere.length === 1 ? 'points' : 'point'} straight to this server and ${elsewhere.length === 1 ? 'is' : 'are'} not in your Cloudflare account. Move ${elsewhere.length === 1 ? 'it' : 'them'} to Cloudflare first.`);

  // Before "Real visitor IPs", an address in the log that is not Cloudflare's came straight to the server.
  if (!server.real_ip) {
    const seen = {};
    for (const r of all('SELECT top FROM traffic WHERE server_id = ? AND minute >= ?', server.id, new Date(Date.now() - 864e5).toISOString().slice(0, 16)))
      for (const [ip, n] of Object.entries(parseJSON(r.top, {})?.i || {})) if (['allowed', null].includes(ipKind(ip))) seen[ip] = (seen[ip] || 0) + n;
    const top = Object.entries(seen).sort((a, b) => b[1] - a[1]);
    if (top.length) warn.push(`In the last 24 hours ${top.reduce((n, x) => n + x[1], 0).toLocaleString('en')} requests came straight to the server, without Cloudflare (most: ${top.slice(0, 3).map(([ip, n]) => `${ip} ${n}×`).join(', ')}). Usually bots, but check that no app or service of yours uses the server's IP: it will be refused.`);
  }
  return { on: guardOn(server), stop, warn, proxied: c.proxied.sort(), db: c.db.sort(), direct: [...c.other, ...c.db], switchboard_ip: me, servers: serverIps().length };
}

/* ------------------------------------------------------------------ checks after */
const tcp = (host, port) =>
  new Promise((resolve) => {
    const s = net.connect({ host, port, timeout: 6000 });
    const end = (ok) => (s.destroy(), resolve(ok));
    s.on('connect', () => end(true)).on('timeout', () => end(false)).on('error', () => end(false));
  });

/** Opens a site like a visitor, past Cloudflare's cache. 52x = Cloudflare can't reach the server. */
async function visit(host) {
  try {
    const r = await fetch(`https://${host}/?sb-check=${crypto.randomBytes(6).toString('hex')}`, { redirect: 'manual', headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'Switchboard-HealthCheck/1.0' }, signal: AbortSignal.timeout(20000) });
    await r.body?.cancel();
    return !(r.status >= 520 && r.status <= 530);
  } catch {
    return false;
  }
}

async function reachable(server, hosts) {
  const names = [`port 80 from Switchboard`, `port 443 from Switchboard`, ...hosts];
  const res = await Promise.all([tcp(server.ip, 80), tcp(server.ip, 443), ...hosts.map(visit)]);
  return names.filter((_, i) => res[i]);
}

/* ------------------------------------------------------------------ on / off */
defineJob('web-guard', async (ctx, p) => {
  const server = getServer(Number(p.server));
  if (!server) throw new Error('Server not found');
  const conn = await connectTo(ctx, server);
  const root = (script, opts = {}) => runRemote(ctx, conn, asRoot(server, script), { quiet: true, timeout: 60000, signal: null, ...opts });
  try {
    if (p.remove === true) {
      ctx.step('Open the web ports for everyone again');
      update('servers', server.id, { web_guard: null }); // first, so the sync leaves it alone
      try {
        await root(OFF);
      } catch (e) {
        update('servers', server.id, { web_guard: server.web_guard });
        throw e;
      }
      logEvent('warn', `${server.name}: web ports are open for everyone again (not only Cloudflare)`, { serverId: server.id, jobId: ctx.id, user: ctx.user });
      return;
    }
    ctx.step('Check that every site goes through Cloudflare');
    const plan = await previewWebGuard(server, conn);
    if (plan.stop.length) throw new Error(`Nothing changed. ${plan.stop.join(' ')}`);
    plan.warn.forEach((w) => ctx.warn(w));
    // Try the names that point here now; a standby may have none.
    const hosts = plan.proxied.filter((h) => !h.startsWith('*')).slice(0, 20);
    const before = await reachable(server, hosts);
    ctx.log(`Working now: ${before.join(', ') || 'nothing answers on 80/443'}`);
    if (!before.some((n) => hosts.includes(n))) ctx.warn('No site could be opened through Cloudflare before the change, so that part can\'t be tested afterwards');

    ctx.step('Turn on the firewall');
    const token = crypto.randomBytes(8).toString('hex');
    const undo = () => root(OFF);
    await root(`mkdir -p ${DIR} && chmod 700 ${DIR} && cat > ${DIR}/on.sh`, { stdin: guardScript(allowed(plan.switchboard_ip)) });
    try {
      await root(`cat > ${DIR}/off.sh && echo ${token} > ${DIR}/pending
nohup sh -c 'sleep ${UNDO_AFTER}; [ "$(cat ${DIR}/pending 2>/dev/null)" = ${token} ] && sh ${DIR}/off.sh' >/dev/null 2>&1 </dev/null &
sh ${DIR}/on.sh`, { stdin: `${OFF}\n` });
      ctx.log(`Allowed: Cloudflare, private networks, your ${plan.servers} server address(es) and Switchboard (${plan.switchboard_ip})`);

      ctx.step('Open the sites again');
      let lost = before;
      for (let i = 0; i < 3 && lost.length; i++) {
        if (i) await sleep(4000);
        const ok = await reachable(server, hosts.filter((h) => lost.includes(h)));
        lost = lost.filter((n) => !ok.includes(n));
      }
      if (lost.length) throw new Error(`stopped answering: ${lost.join(', ')}`);
      if (ctx.signal.aborted) throw new Error('cancelled');
      const c = await root(`[ -f ${DIR}/on.sh ] && sh ${DIR}/on.sh check && rm -f ${DIR}/pending && { ${CRON}; }`);
      if (!c.stdout.includes('CRON')) ctx.warn('cron is not installed: after a restart of the server Switchboard turns the firewall on again within a minute');
    } catch (e) {
      ctx.warn(`${e.message} — undoing`);
      await undo().catch((e2) => ctx.warn(`Undo failed (${e2.message}); the server undoes it by itself within ${UNDO_AFTER / 60} minutes`));
      throw new Error(`The firewall was NOT turned on, everything is as before: ${e.message}`);
    }
    update('servers', server.id, { web_guard: JSON.stringify({ at: now(), direct: plan.direct }) });
    ctx.log(`Everything still answers. ${server.name} now takes web traffic from Cloudflare only.`);
    logEvent('success', `${server.name}: only Cloudflare can reach the web ports now`, { serverId: server.id, jobId: ctx.id, user: ctx.user });
  } finally {
    conn.end();
    bus.emit('state', { serverId: server.id });
  }
});

/* ------------------------------------------------------------------ keep it right */
const syncing = new Map(); // serverId → sync in progress
export function syncWebGuard(server) {
  if (!syncing.has(server.id)) syncing.set(server.id, sync(server).finally(() => syncing.delete(server.id)));
  return syncing.get(server.id);
}

async function sync(server) {
  await withSSH(
    server,
    async (conn) => {
      const me = await switchboardIp(conn);
      if (!me) return;
      const r = await exec(
        conn,
        asRoot(server, `[ -f ${DIR}/on.sh ] || { echo GONE; exit 0; }
cat > ${DIR}/new.sh; if cmp -s ${DIR}/new.sh ${DIR}/on.sh && sh ${DIR}/on.sh check; then rm -f ${DIR}/new.sh; else mv ${DIR}/new.sh ${DIR}/on.sh && sh ${DIR}/on.sh && echo CHANGED; fi`),
        { stdin: guardScript(allowed(me)), timeout: 45000 },
      );
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split('\n').pop() || 'firewall update failed');
      if (/^GONE$/m.test(r.stdout) && guardOn(getServer(server.id))) {
        // Turned off on the server itself (off.sh), or the server was wiped: respect that.
        update('servers', server.id, { web_guard: null });
        alert('warn', `${server.name}: "Only allow Cloudflare" was turned off on the server itself — its web ports are open for everyone`, { serverId: server.id, link: `#/servers/${server.id}?traffic=1` });
        bus.emit('state', { serverId: server.id });
      } else if (/^CHANGED$/m.test(r.stdout)) logEvent('info', `${server.name}: firewall list updated (Switchboard: ${me})`, { serverId: server.id });
    },
    { timeout: 15000 },
  );
}

export async function syncWebGuards() {
  await Promise.all(all('SELECT * FROM servers WHERE web_guard IS NOT NULL').map((s) => syncWebGuard(s).catch((e) => console.error('[web-guard]', s.name, e.message))));
}

/**
 * Before DNS is changed: a website on a "DNS only" record to a protected server would show visitors nothing.
 * Databases, and the names that were accepted as "not a website" when the firewall was turned on, may go there.
 */
export function guardDnsProblem(name, ip, proxied) {
  if (proxied || !ip) return null;
  const s = get('SELECT name, web_guard FROM servers WHERE web_guard IS NOT NULL AND (ip = ? OR ipv6 = ?)', ip, ip);
  if (!s) return null;
  const n = name.toLowerCase();
  if ((parseJSON(s.web_guard, {})?.direct || []).includes(n) || dbNames(all('SELECT db_access FROM projects WHERE db_access IS NOT NULL')).includes(n)) return null;
  return `${name} must stay on the orange cloud (Proxied): ${s.name} only accepts visitors through Cloudflare. Turn that off first (${s.name} → Traffic → Protection).`;
}
