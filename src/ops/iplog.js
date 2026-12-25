/**
 * WHO IS THIS IP? — everything Switchboard knows about one visitor:
 *  - ipOverview(): how many requests, from the per-minute counts (all servers, 7 days). Fast, no SSH.
 *  - ipReport(): what it asked for, read from the server's nginx access logs, rotated ones too.
 *  - block history (ip_blocks): every block, who made and ended it, and a copy of the report from that moment,
 *    because nginx deletes its logs after a while. Never pruned.
 */
import net from 'node:net';
import dns from 'node:dns/promises';
import { all, get, update } from '../db.js';
import { bus } from '../bus.js';
import { getServer, parseJSON } from '../models.js';
import { connect, exec, shq } from '../ssh.js';
import { asRoot, dockerBin } from './remote.js';
import { isoAgo } from '../util.js';
import { parseLbEntry, DISCOVER } from './traffic.js';
import { ipKind, listShields } from './ddosguard.js';

const PER_FILE = 1024 * 1024; // newest matching lines read per log file; the number of requests is always counted in full
const RECENT = 100;

/** The address as nginx writes it (IPv6 in its short, lower-case form). Throws when it is not an IP. */
export function cleanIp(text) {
  const ip = String(text || '').trim();
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip) && !ip.includes('%')) return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  throw new Error('Not an IP address');
}

/* ------------------------------------------------------------------ counts */
export function ipOverview(serverId, ip, minutes) {
  const rows = all('SELECT server_id, minute, top FROM traffic WHERE minute >= ? AND instr(top, ?) > 0', isoAgo(10080 * 60000).slice(0, 16), `"${ip}":`);
  const ago = Object.fromEntries([5, 60, 1440, 10080].map((m) => [m, isoAgo(m * 60000).slice(0, 16)]));
  const count = { 5: 0, 60: 0, 1440: 0, 10080: 0 };
  const servers = {};
  const start = Date.parse(`${isoAgo(minutes * 60000).slice(0, 16)}:00Z`);
  const bars = Math.min(minutes, 120);
  const size = minutes / bars;
  const series = Array.from({ length: bars }, (_, i) => ({ t: new Date(start + i * size * 60000).toISOString(), req: 0 }));
  for (const r of rows) {
    const n = parseJSON(r.top, {})?.i?.[ip] || 0;
    if (!n) continue;
    servers[r.server_id] = (servers[r.server_id] || 0) + n;
    if (r.server_id !== serverId) continue;
    for (const m of Object.keys(count)) if (r.minute >= ago[m]) count[m] += n;
    const at = Date.parse(`${r.minute}:00Z`);
    if (at >= start) series[Math.min(bars - 1, Math.floor((at - start) / (size * 60000)))].req += n;
  }
  return {
    ip,
    kind: ipKind(ip),
    count,
    series,
    per_bar: size,
    servers: Object.entries(servers).map(([id, n]) => ({ id: Number(id), name: getServer(Number(id))?.name, requests: n })).filter((s) => s.name).sort((a, b) => b.requests - a.requests),
    blocked: listShields().find((s) => s.kind === 'ip' && s.target === ip) || null,
    history: listBlocks({ ip }),
    alerts: all('SELECT id, level, message, at FROM events WHERE instr(message, ?) > 0 ORDER BY id DESC LIMIT 20', `(${ip})`),
  };
}

/* ------------------------------------------------------------------ what it asked for */
/** Shell: for every access log (newest first, rotated ones too) "@@log <name>", its newest lines of this IP, "@@n <all lines> <the first one>". */
export function ipScript(ip, docker = 'docker') {
  const re = `^${ip.replace(/\./g, '\\.')} `;
  return `export LC_ALL=C; t0=$(date +%s); late() { [ $(($(date +%s) - t0)) -gt 40 ]; }
pick() { grep -a -- ${shq(re)} | awk 'NR==1 {f=$0} {print} END {if (NR) print "@@n " NR " " f}' | tail -c ${PER_FILE}; }
one() { echo "@@log $1"; case "$1" in *.gz) timeout 25 nice gzip -dc "$1" 2>/dev/null | pick;; *) timeout 25 nice cat "$1" 2>/dev/null | pick;; esac; }
seen=" "
{ ${DISCOVER}
} | while read -r kind f; do
  case "$kind" in
    file) for g in $(ls -t "$f" "$f".[0-9]* "$f"-[0-9]* 2>/dev/null | head -n 20); do
        r=$(readlink -f "$g"); case "$seen" in *" $r "*) continue;; esac; seen="$seen$r "
        if late; then echo "@@late"; break; fi
        one "$g"
      done;;
    docker) if late; then echo "@@late"; else echo "@@log container $f"; timeout 25 ${docker} logs "$f" 2>/dev/null | pick; fi;;
  esac
done; true`;
}

// What stands in the address of a request can be a password or a login token: never show or keep those.
const SECRET = /([?&;][^=&;]*(?:token|key|secret|passw|pwd|signature|sig|auth|code|session)[^=&;]*=)[^&;\s]+/gi;
const hide = (s) => (s ? s.replace(SECRET, '$1•••') : s);

const SCANNER = /criticalip|criminalip|censys|shodan|zgrab|masscan|nmap|nuclei|nikto|sqlmap|wpscan|gobuster|dirbuster|feroxbuster|ffuf|acunetix|nessus|netsparker|internet-?measurement|expanse|palo ?alto|leakix|binaryedge|onyphe|netcraft|l9explore|securitytrails|modat/i;
const PROBE = /\/\.(?:env|git|aws|ssh|svn|htaccess|vscode|DS_Store)|wp-(?:login|admin|content|includes|config)|xmlrpc\.php|phpmyadmin|\/pma\b|phpunit|eval-stdin|\/cgi-bin|\/vendor\/|\/actuator|\/solr|\/boaform|\/HNAP1|\/owa\/|\/manager\/html|\/shell|\/etc\/passwd|\.\.\/|%2e%2e|union(?:\+|%20)+select|\.(?:sql|bak|old)(?:$|\?)|config\.(?:json|php|yml)|\/telescope|\/_ignition/i;
const LOGIN = /login|signin|sign-in|\/auth\b|otp|password|register/i;

/** Plain sentences about what this visitor does. */
export function explain(r) {
  const out = [];
  const pct = (n) => Math.round((n / Math.max(1, r.read)) * 100);
  const bot = r.uas.find(([ua]) => SCANNER.test(ua));
  if (bot) out.push({ level: 'warn', text: `It says it is a scanner: "${bot[0].slice(0, 100)}". Such services look at every server on the internet, not only yours.` });
  if (r.probes) out.push({ level: 'error', text: `${r.probes.toLocaleString('en')} requests look for weak spots or secret files (like .env, .git, wp-login, phpMyAdmin).` });
  if (r.logins >= 20) out.push({ level: 'error', text: `${r.logins.toLocaleString('en')} times it sent something to a login or password page: maybe guessing passwords.` });
  const st = (f) => r.statuses.filter(([s]) => f(Number(s))).reduce((a, [, n]) => a + n, 0);
  const refused = st((s) => s === 444 || s === 403 || s === 429);
  if (pct(refused) >= 20) out.push({ level: 'info', text: `${pct(refused)}% of its requests were already refused by nginx or the app (403, 429 or 444).` });
  if (pct(st((s) => s === 404)) >= 40) out.push({ level: 'warn', text: `${pct(st((s) => s === 404))}% of its requests were for pages that don't exist.` });
  if (st((s) => s >= 500 && s < 600) >= 10) out.push({ level: 'error', text: `${st((s) => s >= 500 && s < 600).toLocaleString('en')} of its requests ended in a server error (5xx).` });
  if (r.total && !out.some((o) => o.level !== 'info')) out.push({ level: 'ok', text: 'Nothing here looks like an attack. It may be a normal visitor, an app, or several people behind one IP.' });
  return out;
}

export function parseReport(stdout) {
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  const bump = (o, k) => (o[k] = (o[k] || 0) + 1);
  const paths = {};
  const uas = {};
  const statuses = {};
  const hosts = {};
  const entries = [];
  const logs = [];
  const r = { total: 0, read: 0, bytes: 0, probes: 0, logins: 0, first_at: null, last_at: null, late: false };
  const seen = (t) => {
    if (!r.first_at || t < r.first_at) r.first_at = t;
    if (!r.last_at || t > r.last_at) r.last_at = t;
  };
  for (const line of stdout.split('\n')) {
    if (line.startsWith('@@log ')) logs.push({ name: line.slice(6), requests: 0 });
    else if (line === '@@late') r.late = true;
    else if (line.startsWith('@@n ')) {
      const [, n, first] = line.match(/^@@n (\d+) (.*)$/) || [];
      if (!n) continue;
      r.total += Number(n);
      if (logs.length) logs[logs.length - 1].requests = Number(n);
      const e = parseLbEntry(first);
      if (e) seen(e.t);
    } else {
      const e = parseLbEntry(line); // a line cut in half by the size limit doesn't match
      if (!e) continue;
      r.read++;
      r.bytes += e.bytes;
      seen(e.t);
      bump(paths, `${e.method} ${e.path.split('?')[0]}`.slice(0, 200));
      bump(uas, (e.ua && e.ua !== '-' ? e.ua : '(none)').slice(0, 200));
      bump(statuses, String(e.status));
      if (e.host) bump(hosts, e.host);
      if (PROBE.test(e.path)) r.probes++;
      if (e.method === 'POST' && LOGIN.test(e.path)) r.logins++;
      entries.push({ t: e.t, method: e.method, path: hide(e.path).slice(0, 300), status: e.status, bytes: e.bytes, referer: hide(e.referer)?.slice(0, 200) || null, ua: e.ua.slice(0, 200), host: e.host });
    }
  }
  entries.sort((a, b) => (a.t < b.t ? 1 : -1));
  Object.assign(r, { paths: top(paths, 25), uas: top(uas, 10), statuses: top(statuses, 12), hosts: top(hosts, 10), different_pages: Object.keys(paths).length, recent: entries.slice(0, RECENT), logs: logs.filter((l) => l.requests), logs_read: logs.length });
  r.notes = explain(r);
  return r;
}

/** The name behind the address (reverse DNS), or null. */
async function hostName(ip) {
  const r = new dns.Resolver({ timeout: 1500, tries: 1 });
  return r.reverse(ip).then((n) => n[0]?.slice(0, 200) || null, () => null);
}

const running = new Map(); // one read at a time per server and IP: these logs can be big
export function ipReport(server, text) {
  const ip = cleanIp(text);
  const key = `${server.id}|${ip}`;
  if (!running.has(key)) running.set(key, read(server, ip).finally(() => running.delete(key)));
  return running.get(key);
}
async function read(server, ip) {
  const name = hostName(ip);
  const conn = await connect(server, { timeout: 15000 });
  try {
    const D = dockerBin(server).replace(/^sudo(\s+-\S+)*\s+/, '') || 'docker';
    const r = await exec(conn, asRoot(server, ipScript(ip, D)), { timeout: 90000, maxBuffer: 64 * 1024 * 1024 });
    return { ip, server: server.name, at: new Date().toISOString(), host_name: await name, ...parseReport(r.stdout) };
  } finally {
    conn.end();
  }
}

/* ------------------------------------------------------------------ block history */
const COLS = 'b.id, b.ip, b.server_id, b.server_name, b.zones, b.reason, b.user, b.blocked_at, b.until_at, b.ended_at, b.ended_by, b.ended_how, b.report IS NOT NULL AS has_report';
export function listBlocks({ ip = null, before = null, limit = 50 } = {}) {
  const rows = all(`SELECT ${COLS} FROM ip_blocks b WHERE (?1 IS NULL OR b.ip = ?1) AND (?2 IS NULL OR b.id < ?2) ORDER BY b.id DESC LIMIT ?3`, ip, before, limit);
  return rows.map((b) => ({ ...b, zones: parseJSON(b.zones, []), has_report: !!b.has_report }));
}
export const countBlocks = () => get('SELECT COUNT(*) AS n, COUNT(DISTINCT ip) AS ips FROM ip_blocks');
export const blockReport = (id) => parseJSON(get('SELECT report FROM ip_blocks WHERE id = ?', id)?.report, null);

/** Right after a block: keep what this IP did, before nginx throws its logs away. */
bus.on('ip-blocked', async ({ id, ip, serverId }) => {
  const server = getServer(serverId);
  if (!server) return;
  const report = await ipReport(server, ip).catch((e) => ({ ip, server: server.name, at: new Date().toISOString(), error: e.message }));
  update('ip_blocks', id, { report: JSON.stringify(report) });
  bus.emit('state', { serverId });
});
