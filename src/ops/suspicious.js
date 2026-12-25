/**
 * SUSPICIOUS VISITORS — every new nginx log line passes through watchRow(); checkSuspicious() then blocks IPs that
 * behave like an attacker (last 5 minutes) in Cloudflare for a short time and sends one alert.
 * The limits are meant for behaviour a person or an app doesn't show, because phones on one mobile network share an IP:
 *  - looks for secret files or known weak spots (/.env, /.git, phpMyAdmin…)
 *  - many failed logins
 *  - tries many different pages that don't exist
 *  - says itself that it is a scanner
 * Requests nginx refused without an answer (444) don't count: that visitor is already kept out.
 * Never blocked: Cloudflare, your servers, the "never block" list, the IP Switchboard itself comes from, and for a day
 * an IP that somebody unblocked by hand.
 */
import { alert } from '../events.js';
import { getSetting } from '../settings.js';
import { isoAgo } from '../util.js';
import { blockIp, ipKind, listShields, unblockedByHand } from './ddosguard.js';

export const SCANNER = /criticalip|criminalip|censys|shodan|zgrab|masscan|nmap|nuclei|nikto|sqlmap|wpscan|gobuster|dirbuster|feroxbuster|ffuf|acunetix|nessus|netsparker|internet-?measurement|expanse|palo ?alto|leakix|binaryedge|onyphe|netcraft|l9explore|securitytrails|modat/i;
// Nobody opens these by accident. (Some sites answer every address with 200, so the answer doesn't matter.)
const SECRET_FILE = /\/\.(?:env|git|aws|ssh|svn|htpasswd|DS_Store|vscode)\b|\/etc\/passwd|eval-stdin\.php|\/phpunit\/|\/boaform|\/HNAP1|\/actuator\/|\/_ignition\/|\.\.\/\.\.\/|%2e%2e(?:\/|%2f)/i;
// Normal on a WordPress or PHP site, so they only count when the server says "no such page" or "no".
const MAYBE = /\/(?:wp-login|xmlrpc|wp-config|phpinfo|adminer|shell|config)\.php|\/phpmyadmin|\/pma\/|\/cgi-bin\/|\/manager\/html|\/solr\/|\/owa\/|\.(?:sql|bak)$/i;
const LOGIN = /login|signin|sign-in|password|otp/i;

export const LIMITS = { probes: 5, probePaths: 3, logins: 30, missing: 150, missingPaths: 50, bot: 10, bypass: 10 };
const WINDOW = 5; // minutes
const PATHS = 60; // different pages remembered per IP and minute

const seen = new Map(); // serverId → ip → minute → counts
export function watchRow(serverId, r) {
  if (r.status === 444 || r.minute < isoAgo(WINDOW * 60000).slice(0, 16)) return;
  if (!seen.has(serverId)) seen.set(serverId, new Map());
  const ips = seen.get(serverId);
  if (!ips.has(r.ip)) ips.set(r.ip, new Map());
  const mins = ips.get(r.ip);
  let c = mins.get(r.minute);
  if (!c) mins.set(r.minute, (c = { n: 0, probes: 0, logins: 0, missing: 0, bot: '', bots: 0, probePaths: new Set(), missingPaths: new Set() }));
  c.n++;
  const no = r.status >= 400 && r.status < 500;
  if (SECRET_FILE.test(r.path) || (no && MAYBE.test(r.path))) {
    c.probes++;
    if (c.probePaths.size < PATHS) c.probePaths.add(r.path);
  }
  if (no && r.method === 'POST' && LOGIN.test(r.path)) c.logins++;
  if (r.status === 404) {
    c.missing++;
    if (c.missingPaths.size < PATHS) c.missingPaths.add(r.path);
  }
  if (SCANNER.test(r.ua)) {
    c.bots++;
    c.bot = r.ua;
  }
}

/** What is wrong with this IP, in words — or null. mins: minute → counts */
export function judge(mins) {
  const t = { n: 0, probes: 0, logins: 0, missing: 0, bots: 0, bot: '', probePaths: new Set(), missingPaths: new Set() };
  for (const c of mins.values()) {
    for (const k of ['n', 'probes', 'logins', 'missing', 'bots']) t[k] += c[k];
    for (const k of ['probePaths', 'missingPaths']) for (const p of c[k]) t[k].add(p);
    t.bot ||= c.bot;
  }
  const L = LIMITS;
  if (t.probes >= L.probes && t.probePaths.size >= L.probePaths) return `looks for secret files or weak spots: ${t.probes} requests, like ${[...t.probePaths].slice(0, 3).map((p) => p.slice(0, 60)).join(', ')}`;
  if (t.logins >= L.logins) return `${t.logins} failed logins, maybe guessing passwords`;
  if (t.missing >= L.missing && t.missingPaths.size >= L.missingPaths && t.missing / t.n >= 0.8) return `tries out pages: ${t.missing} of its ${t.n} requests were for pages that don't exist`;
  if (t.bots >= L.bot) return `a scanner: ${t.bots} requests from "${t.bot.slice(0, 80)}"`;
  return null;
}

const quiet = new Map(); // what was told already → when
function once(key, ms) {
  if (Date.now() - (quiet.get(key) || 0) < ms) return false;
  if (quiet.size > 5000) quiet.clear();
  quiet.set(key, Date.now());
  return true;
}

/** After new log lines were read. me = the IP Switchboard reaches this server from (your own network). */
export async function checkSuspicious(server, me = null) {
  const ips = seen.get(server.id);
  if (!ips) return;
  if (!Number(getSetting('ddos_auto_suspicious'))) return void seen.delete(server.id);
  const from = isoAgo(WINDOW * 60000).slice(0, 16);
  const shields = new Map(listShields().filter((s) => s.kind === 'ip').map((s) => [s.target, s]));
  const link = (ip) => `#/servers/${server.id}?traffic=1&ip=${ip}`;
  const found = [];
  for (const [ip, mins] of ips) {
    for (const m of mins.keys()) if (m < from) mins.delete(m);
    if (!mins.size) {
      ips.delete(ip);
      continue;
    }
    const s = shields.get(ip);
    if (s) {
      // Cloudflare needs a moment. Whoever still comes in after 2 minutes doesn't come through the blocked zones.
      const late = new Date(Date.parse(s.created_at) + 2 * 60000).toISOString().slice(0, 16);
      const n = [...mins].filter(([m]) => m > late).reduce((a, [, c]) => a + c.n, 0);
      if (n >= LIMITS.bypass && once(`bypass:${s.id}:${server.id}`, 864e5)) {
        alert('error', `${ip} is blocked but still reaches ${server.name} (${n} requests in the last minutes): ${server.web_guard ? 'it uses a site that is not in the blocked Cloudflare domains.' : 'it goes around Cloudflare, straight to the server\'s IP. Turn on "Only allow Cloudflare" (Traffic → Protection) to stop it.'}`, { serverId: server.id, link: link(ip) });
      }
      continue;
    }
    const why = judge(mins);
    if (why && ip !== me && !ipKind(ip)) found.push({ ip, why });
  }
  if (!found.length) return;
  const minutes = Number(getSetting('ddos_suspicious_minutes')) || 10;
  const blocked = [];
  const failed = [];
  for (const f of found.slice(0, 20)) {
    ips.delete(f.ip); // judged: it starts from zero again
    if (unblockedByHand(f.ip)) {
      if (once(`unblocked:${f.ip}`, 864e5)) alert('warn', `Suspicious on ${server.name}: ${f.ip} ${f.why}. NOT blocked, because it was unblocked by hand in the last 24 hours`, { serverId: server.id, link: link(f.ip) });
      continue;
    }
    try {
      const r = await blockIp(server, f.ip, { minutes, reason: f.why, auto: true });
      if (r.added) blocked.push({ ...f, zones: r.zones });
    } catch (e) {
      failed.push({ ...f, error: e.message });
    }
  }
  // One message, also when a whole group of IPs attacks.
  const list = (xs) => xs.slice(0, 10).map((f) => `• ${f.ip}: ${f.why}`).join('\n') + (xs.length > 10 ? `\n…and ${xs.length - 10} more` : '');
  if (blocked.length) {
    const what = blocked.length === 1 ? `${blocked[0].ip} for ${minutes} minutes: ${blocked[0].why}` : `${blocked.length} IPs for ${minutes} minutes:\n${list(blocked)}`;
    alert('warn', `Suspicious on ${server.name}: blocked ${what}\nClick to see what it did, block it longer or unblock it`, { serverId: server.id, link: blocked.length === 1 ? link(blocked[0].ip) : `#/servers/${server.id}?traffic=1` });
  }
  if (failed.length && once(`failed:${server.id}`, 30 * 60000)) {
    alert('error', `Suspicious on ${server.name}, but could NOT block: ${failed[0].error}\n${list(failed)}`, { serverId: server.id, link: link(failed[0].ip) });
  }
}
