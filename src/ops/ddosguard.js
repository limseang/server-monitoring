/**
 * PROTECT AGAINST FLOODS — what to do when "one IP makes most of the requests":
 *  - Real visitor IPs: behind Cloudflare, nginx sees Cloudflare's address instead of the visitor's.
 *    A small nginx file makes it use the CF-Connecting-IP header — trusted from Cloudflare's ranges only.
 *  - Block an IP in Cloudflare (IP Access Rule) for a while, by hand or automatically (off by default).
 *  - Under Attack mode for a zone: Cloudflare checks every visitor's browser first. For floods from many IPs.
 * Blocks and Under Attack mode are kept in "shields" and undone by sweepShields() when their time is over.
 * Cloudflare's own addresses, private ones, your servers and the allow-list are never blocked.
 */
import net from 'node:net';
import { all, get, insert, run, update, now } from '../db.js';
import { bus } from '../bus.js';
import { alert, logEvent } from '../events.js';
import { defineJob } from '../jobs.js';
import { getServer, parseJSON } from '../models.js';
import { getSetting } from '../settings.js';
import { cfFetch, getZoneSetting, setZoneSetting } from '../cloudflare.js';
import { connectTo, runRemote, asRoot, shq } from './remote.js';
import { serverIps } from './sshguard.js';

/* ------------------------------------------------------------------ whose address is it? */
// https://www.cloudflare.com/ips/
export const CF_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20',
  '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
export const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'];

const family = (ip) => (net.isIPv4(ip) ? 'ipv4' : 'ipv6');
function ipList(entries) {
  const l = new net.BlockList();
  for (const e of entries) {
    const [ip, bits] = e.split('/');
    if (bits === undefined) l.addAddress(ip, family(ip));
    else l.addSubnet(ip, Number(bits), family(ip));
  }
  return (ip) => !!net.isIP(ip) && l.check(ip, family(ip));
}
export const isCloudflareIp = ipList(CF_RANGES);
const isPrivate = ipList(PRIVATE_RANGES);

/** "1.2.3.4, 5.6.7.0/24" → list. Throws on anything that is not an IP address or range. */
export function parseIpList(text) {
  const out = String(text || '').split(/[\s,]+/).filter(Boolean);
  for (const e of out) {
    const [ip, bits, more] = e.split('/');
    const ok = net.isIP(ip) && more === undefined && (bits === undefined || (/^\d+$/.test(bits) && Number(bits) >= 8 && Number(bits) <= (net.isIPv4(ip) ? 32 : 128)));
    if (!ok) throw new Error(`"${e}" is not an IP address (like 203.0.113.5 or 203.0.113.0/24)`);
  }
  return [...new Set(out)];
}

/** 'cloudflare' | 'own' (private or one of your servers) | 'allowed' (allow-list) | null = a visitor. */
export function ipKind(ip) {
  if (isCloudflareIp(ip)) return 'cloudflare';
  if (isPrivate(ip) || serverIps().includes(ip)) return 'own';
  if (ipList(parseIpList(getSetting('ddos_allow_ips')))(ip)) return 'allowed';
  return null;
}
const WHY_NOT = {
  cloudflare: 'is Cloudflare itself, not a visitor — blocking it would cut off real visitors. Turn on "Real visitor IPs" to see who is behind it',
  own: 'is a private address or one of your own servers',
  allowed: 'is on the "never block" list (Settings → Monitoring)',
};

/* ------------------------------------------------------------------ zones and shields */
/** Cloudflare zones of the projects that run on (or are load balanced by) this server. */
export function zonesOf(serverId) {
  const zones = new Map();
  for (const p of all('SELECT dns_records FROM projects WHERE lb_server_id = ? OR id IN (SELECT project_id FROM deployments WHERE server_id = ?)', serverId, serverId)) {
    for (const r of parseJSON(p.dns_records, []) || []) if (r.zone_id) zones.set(r.zone_id, { zone_id: r.zone_id, name: r.zone_name || r.name });
  }
  return [...zones.values()];
}

const pub = (r) => ({ ...r, zones: parseJSON(r.zones, []) });
export const listShields = () => all('SELECT * FROM shields ORDER BY id DESC').map(pub);
const until = (minutes) => (minutes ? new Date(Date.now() + minutes * 60000).toISOString() : null);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const forText = (m) => (!m ? 'until you unblock it' : `for ${m % 1440 === 0 ? count(m / 1440, 'day') : m % 60 === 0 ? count(m / 60, 'hour') : count(m, 'minute')}`);
const zonePath = (id) => `/zones/${encodeURIComponent(id)}/firewall/access_rules/rules`;

function friendly(e, permission) {
  if (/code (10000|9109)\b|authentication error|permission|unauthorized/i.test(e.message)) return new Error(`${e.message} — the API token needs "Zone · ${permission} · Edit" (Cloudflare → My Profile → API Tokens)`);
  return e;
}

/** One change at a time, so two alerts can't make (or remove) the same rule twice. */
let queue = Promise.resolve();
const serial = (fn) => {
  const p = queue.then(fn);
  queue = p.catch(() => {});
  return p;
};

/** Block one IP in every Cloudflare zone of this server. minutes 0 = until unblocked. */
export const blockIp = (server, ip, opts = {}) => serial(() => doBlock(server, ip, opts));
async function doBlock(server, ip, { minutes = 60, reason = '', user = null, auto = false } = {}) {
  if (!net.isIP(ip)) throw new Error('Not an IP address');
  const kind = ipKind(ip);
  if (kind) throw new Error(`${ip} ${WHY_NOT[kind]}`);
  const zones = zonesOf(server.id);
  if (!zones.length) throw new Error(`No Cloudflare DNS records are linked to the projects on ${server.name} (project → Settings), so there is nowhere to block it`);
  const old = get("SELECT * FROM shields WHERE kind = 'ip' AND target = ?", ip);
  const done = parseJSON(old?.zones, []);
  const errors = [];
  let added = 0;
  for (const z of zones.filter((x) => !done.some((d) => d.zone_id === x.zone_id))) {
    try {
      const body = { mode: 'block', configuration: { target: net.isIPv4(ip) ? 'ip' : 'ip6', value: ip }, notes: `Switchboard: ${reason || 'blocked by hand'}`.slice(0, 200) };
      done.push({ ...z, rule_id: (await cfFetch('POST', zonePath(z.zone_id), { body })).result.id });
      added++;
    } catch (e) {
      errors.push(`${z.name}: ${/duplicate/i.test(e.message) ? 'there is already a Cloudflare rule for this IP (Security → WAF → Tools) — change it there' : friendly(e, 'Firewall Services').message}`);
    }
  }
  if (!done.length) throw new Error(errors.join('; '));
  // Asked again while blocked: the longer of the two times counts.
  const exp = until(minutes);
  const names = JSON.stringify(done.map((z) => z.name));
  if (old) {
    const end = !exp || !old.expires_at ? null : exp > old.expires_at ? exp : old.expires_at;
    update('shields', old.id, { zones: JSON.stringify(done), expires_at: end });
    run('UPDATE ip_blocks SET zones = ?, until_at = ? WHERE ip = ? AND ended_at IS NULL', names, end, ip);
  } else {
    insert('shields', { kind: 'ip', target: ip, server_id: server.id, zones: JSON.stringify(done), reason, user, created_at: now(), expires_at: exp });
    const id = insert('ip_blocks', { ip, server_id: server.id, server_name: server.name, zones: names, reason, user, blocked_at: now(), until_at: exp });
    bus.emit('ip-blocked', { id, ip, serverId: server.id }); // iplog.js keeps what it did
  }
  if (added && !auto) logEvent('warn', `${ip} blocked in Cloudflare (${done.map((z) => z.name).join(', ')}) ${forText(minutes)}`, { serverId: server.id, user });
  bus.emit('state', { serverId: server.id });
  return { zones: done.map((z) => z.name), added, errors };
}

/** Give a block another end: minutes from now, 0 = until unblocked. The Cloudflare rule itself has no end, so it stays as it is. */
export const changeBlock = (id, { minutes = 0, user = null } = {}) =>
  serial(async () => {
    const s = get("SELECT * FROM shields WHERE id = ? AND kind = 'ip'", id);
    if (!s) throw new Error('This block has just ended. Block the IP again');
    let errors = [];
    if (s.error) {
      // It was being unblocked and that worked only in some zones: block it in all of them again.
      const server = getServer(s.server_id);
      if (server) errors = (await doBlock(server, s.target, { minutes, user, reason: s.reason, auto: true })).errors;
    }
    const end = until(minutes);
    update('shields', id, { expires_at: end, error: null });
    run('UPDATE ip_blocks SET until_at = ?, changed_at = ?, changed_by = ? WHERE ip = ? AND ended_at IS NULL', end, now(), user, s.target);
    logEvent('warn', `Block of ${s.target} changed: ${minutes ? `${forText(minutes)} from now` : forText(0)}`, { serverId: s.server_id, user });
    bus.emit('state', { serverId: s.server_id });
    return { expires_at: end, errors };
  });

/** Under Attack mode for one zone; the old security level comes back when it ends. */
export const attackMode = (server, zoneId, opts = {}) =>
  serial(async () => {
    const { minutes = 60, user = null } = opts;
    const zone = zonesOf(server.id).find((z) => z.zone_id === zoneId);
    if (!zone) throw new Error('That Cloudflare zone does not belong to a project on this server');
    if (get("SELECT id FROM shields WHERE kind = 'attack' AND target = ?", zoneId)) throw new Error(`Under Attack mode is already on for ${zone.name}`);
    try {
      const prev = await getZoneSetting(zoneId, 'security_level');
      if (prev === 'under_attack') throw new Error(`Under Attack mode was already turned on for ${zone.name} in the Cloudflare dashboard`);
      await setZoneSetting(zoneId, 'security_level', 'under_attack');
      insert('shields', { kind: 'attack', target: zoneId, server_id: server.id, zones: JSON.stringify([{ ...zone, prev: prev || 'medium' }]), reason: '', user, created_at: now(), expires_at: until(minutes) });
    } catch (e) {
      throw friendly(e, 'Zone Settings');
    }
    alert('warn', `Under Attack mode is ON for ${zone.name}${minutes ? ` for ${minutes} minutes` : ''} — visitors see a short browser check`, { serverId: server.id, user });
    bus.emit('state', { serverId: server.id });
  });

/** Unblock an IP / end Under Attack mode. What Cloudflare refuses to undo stays listed. */
export const removeShield = (id, opts = {}) => serial(() => doRemove(id, opts));
async function doRemove(id, { user = null, expired = false } = {}) {
  const s = get('SELECT * FROM shields WHERE id = ?', id);
  if (!s) return;
  if (expired && (!s.expires_at || s.expires_at > now())) return; // got more time meanwhile
  const left = [];
  const errors = [];
  const zones = parseJSON(s.zones, []);
  for (const z of zones) {
    try {
      if (s.kind === 'ip') await cfFetch('DELETE', `${zonePath(z.zone_id)}/${encodeURIComponent(z.rule_id)}`);
      // Changed in the Cloudflare dashboard meanwhile? Leave that alone.
      else if ((await getZoneSetting(z.zone_id, 'security_level')) === 'under_attack') await setZoneSetting(z.zone_id, 'security_level', z.prev);
    } catch (e) {
      if (s.kind === 'ip' && /not[ _]?found/i.test(e.message)) continue; // already deleted in Cloudflare
      left.push(z);
      errors.push(`${z.name}: ${friendly(e, s.kind === 'ip' ? 'Firewall Services' : 'Zone Settings').message}`);
    }
  }
  const names = zones.map((z) => z.name).join(', ');
  const what = s.kind === 'ip' ? `${s.target} unblocked in Cloudflare (${names})` : `Under Attack mode is off for ${names}`;
  if (left.length) {
    const msg = errors.join('; ');
    update('shields', id, { zones: JSON.stringify(left), error: msg });
    // The sweep tries again every minute: tell about it once.
    if (expired && !s.error) alert('error', `Could not undo in Cloudflare: ${s.kind === 'ip' ? `block of ${s.target}` : 'Under Attack mode'} — ${msg}`, { serverId: s.server_id });
    bus.emit('state', {});
    throw new Error(msg);
  }
  run('DELETE FROM shields WHERE id = ?', id);
  if (s.kind === 'ip') run('UPDATE ip_blocks SET ended_at = ?, ended_by = ?, ended_how = ? WHERE ip = ? AND ended_at IS NULL', now(), user, expired ? 'time' : 'user', s.target);
  logEvent('info', expired ? `${what} — time is over` : what, { serverId: s.server_id, user });
  bus.emit('state', { serverId: s.server_id });
}

/** Every minute: undo what is over. */
export async function sweepShields() {
  for (const s of all('SELECT id FROM shields WHERE expires_at IS NOT NULL AND expires_at <= ?', now())) await removeShield(s.id, { expired: true }).catch(() => {});
}

/** Somebody unblocked it in the last 24 hours: automatic blocking leaves it alone. */
export const unblockedByHand = (ip) => !!get("SELECT id FROM ip_blocks WHERE ip = ? AND ended_how = 'user' AND ended_at > ?", ip, new Date(Date.now() - 864e5).toISOString());

/** From the traffic check: block a flooding visitor by itself (only when turned on in Settings). */
export async function autoBlock(server, ip, count, minutes = 60) {
  const link = `#/servers/${server.id}?traffic=1&ip=${ip}`;
  const what = `one IP (${ip}) made ${count} requests in 5 minutes`;
  try {
    if (unblockedByHand(ip)) throw new Error('it was unblocked by hand in the last 24 hours');
    const r = await blockIp(server, ip, { minutes, reason: `${count} requests in 5 minutes on ${server.name}`, auto: true });
    if (!r.added) return;
    alert('warn', `Unusual on ${server.name}: ${what} — blocked automatically in Cloudflare (${r.zones.join(', ')}) for ${minutes} minutes.${r.errors.length ? ` Not everywhere: ${r.errors.join('; ')}` : ''}`, { serverId: server.id, link });
  } catch (e) {
    alert('error', `Unusual on ${server.name}: ${what} — could NOT block it automatically: ${e.message}`, { serverId: server.id, link });
  }
}

/* ------------------------------------------------------------------ real visitor IPs (nginx) */
const FILE = '01-switchboard-realip.conf';
export const realIpConf = () => `# Managed by Switchboard (Traffic → Real visitor IPs).
# Requests that come through Cloudflare: use the visitor's address, not Cloudflare's.
${CF_RANGES.map((r) => `set_real_ip_from ${r};`).join('\n')}
real_ip_header CF-Connecting-IP;
`;

// The server's own nginx and/or Switchboard's nginx container: calls "$1 <name> <conf.d folder> <nginx command>" for each.
const EACH = `each() {
  if command -v nginx >/dev/null 2>&1 && [ -d /etc/nginx/conf.d ]; then "$1" "nginx" /etc/nginx/conf.d "nginx"; fi
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx switchboard-edge; then "$1" "nginx container switchboard-edge" /etc/switchboard/edge/conf.d "docker exec switchboard-edge nginx"; fi
}`;

export const SCAN = `${EACH}
scan() {
  echo "@@found $1"
  if ! out=$($3 -t 2>&1); then echo "@@broken $(echo "$out" | grep -v 'test failed' | tail -n 1)"; return; fi
  $3 -T 2>/dev/null
}
each scan; true`;

/**
 * Rules in the nginx config (SCAN output) that let only Cloudflare in. They look at the connecting address, which
 * becomes the visitor's with real visitor IPs — so they would refuse everybody.
 *  allow: "allow 173.245.48.0/20;" lines — can't be told to look at something else, so real IPs are refused.
 *  geo:   "geo $var { 173.245.48.0/20 1; }" lists (also with the ranges in an included file) — these can look at
 *         $realip_remote_addr, the address that really connected, and then work exactly as before.
 */
export function cloudflareOnlyRules(out) {
  const files = []; // { target, path, text }
  let target = '';
  for (const line of out.split('\n')) {
    const t = line.match(/^@@found (.*)$/);
    const c = line.match(/^# configuration file (\S+):$/);
    if (t) target = t[1];
    else if (c) files.push({ target, path: c[1], text: '' });
    else if (files.length) files[files.length - 1].text += `${line.replace(/(^|\s)#.*$/, '')}\n`;
  }
  const hasCf = (text) => (text.match(/[0-9a-fA-F.:]+(?=\/\d+)/g) || []).some(isCloudflareIp);
  const allow = [];
  const geo = [];
  for (const f of files) {
    for (const m of f.text.matchAll(/(?:^|[\s;{}])allow\s+([^\s;]+)/g)) if (hasCf(m[1])) allow.push(`allow ${m[1]}; in ${f.path}`);
    for (const m of f.text.matchAll(/(?:^|[\s;{}])geo\s+(?:\$(\w+)\s+)?\$(\w+)\s*\{([^}]*)\}/g)) {
      const [, source, name, body] = m;
      if (source && source !== 'remote_addr') continue; // looks at something real visitor IPs don't change
      const included = [...body.matchAll(/include\s+([^\s;]+)/g)].some(([, p]) => files.some((x) => x.target === f.target && (x.path === p || x.path.endsWith(`/${p}`)) && hasCf(x.text)));
      if (hasCf(body) || included) geo.push({ target: f.target, path: f.path, name });
    }
  }
  return { allow, geo };
}

const EDGE_NAME = 'nginx container switchboard-edge';
/** The file as seen on the server (the container's conf.d is a folder of the server), or null when it is out of reach. */
const hostPath = (g) => (g.target !== EDGE_NAME ? g.path : g.path.startsWith('/etc/nginx/conf.d/') ? g.path.replace('/etc/nginx/conf.d/', '/etc/switchboard/edge/conf.d/') : null);

export const applyScript = (remove, geo = []) => `${EACH}
N=$(mktemp); O=$(mktemp); B=$(mktemp -d); trap 'rm -rf "$N" "$O" "$B"' EXIT; cat > "$N"; bad=0; live=0
edit() { # edit <file> <geo variable>: let that list look at the address that really connected
  k="$B/$(echo "$1" | tr '/' '_')"
  if [ ! -f "$k" ]; then cp "$1" "$k"; echo "$1" > "$k.path"; mkdir -p /etc/switchboard/before-realip; cp "$1" "/etc/switchboard/before-realip/$(echo "$1" | tr '/' '_')"; fi
  sed -E 's/(^|[[:space:];}])geo[[:space:]]+(\\$remote_addr[[:space:]]+)?\\$'"$2"'([[:space:]]*([{]|$))/\\1geo $realip_remote_addr $'"$2"'\\3/' "$1" > "$B/new" && cat "$B/new" > "$1"
}
apply() {
  f="$2/${FILE}"; had=0
  [ -f "$f" ] && { cp "$f" "$O"; had=1; }
  undo() {
    if [ "$had" = 1 ]; then cat "$O" > "$f"; else rm -f "$f"; fi
    for p in "$B"/*.path; do [ -f "$p" ] && cat "\${p%.path}" > "$(cat "$p")"; done
  }
  ${remove ? 'rm -f "$f"' : 'cat "$N" > "$f"; chmod 644 "$f"'}
  rm -f "$B"/*
${geo.map((g) => `  [ "$1" = ${shq(g.target)} ] && edit ${shq(hostPath(g))} ${g.name}`).join('\n')}
  if ! out=$($3 -t 2>&1); then undo; bad=1; echo "$1 refused it, nothing changed: $(echo "$out" | grep -v 'test failed' | tail -n 1)" >&2; return; fi
  ${remove ? '' : `if ! $3 -T 2>/dev/null | grep -q '^# configuration file .*/${FILE}:'; then undo; bad=1; echo "$1 does not read $2/*.conf, nothing changed" >&2; return; fi`}
${geo.map((g) => `  if [ "$1" = ${shq(g.target)} ] && ! $3 -T 2>/dev/null | grep -qE 'geo[[:space:]]+\\$realip_remote_addr[[:space:]]+\\$${g.name}([^A-Za-z0-9_]|$)'; then undo; bad=1; echo "The list \\$${g.name} in ${g.path} could not be changed, nothing changed" >&2; return; fi`).join('\n')}
  if $3 -s reload >/dev/null 2>&1; then live=1; echo "$1: ${remove ? 'removed' : 'on'}"; else echo "$1 is not running — it is used when nginx starts"; fi
}
each apply
[ "$bad" = 0 ] || exit 4
[ "$live" = 1 ] || { echo "No running nginx was found on this server" >&2; exit 5; }`;

defineJob('real-ip', async (ctx, p) => {
  const server = getServer(Number(p.server));
  if (!server) throw new Error('Server not found');
  const remove = p.remove === true;
  let geo = [];
  const conn = await connectTo(ctx, server);
  try {
    if (!remove) {
      ctx.step('Check nginx');
      const scan = (await runRemote(ctx, conn, asRoot(server, SCAN), { quiet: true, timeout: 60000 })).stdout;
      if (!scan.includes('@@found')) throw new Error('No nginx found on this server (looked for its own nginx and for Switchboard\'s web proxy)');
      const broken = scan.match(/^@@broken (.*)$/m);
      if (broken) throw new Error(`nginx already has an error in its config — fix that first: ${broken[1]}`);
      const rules = cloudflareOnlyRules(scan);
      if (rules.allow.length) {
        throw new Error(`nginx on ${server.name} lets only Cloudflare's addresses in (${rules.allow[0]}). With real visitor IPs that rule would refuse every visitor. Turn on "Only allow Cloudflare" (the firewall does the same job), remove the allow/deny lines, then try again. Nothing changed.`);
      }
      const far = rules.geo.find((g) => !hostPath(g));
      if (far) throw new Error(`The list $${far.name} in ${far.path} (inside the nginx container) checks for Cloudflare's addresses and can't be changed from here: write "geo $realip_remote_addr $${far.name}" there, then try again. Nothing changed.`);
      geo = rules.geo;
      for (const g of geo) ctx.log(`${g.path}: the list $${g.name} checks for Cloudflare's addresses. It will look at the address that really connected ($realip_remote_addr), so it keeps working as it does now. A copy of the file is kept in /etc/switchboard/before-realip`);
    }
    ctx.step(remove ? 'Remove it from nginx' : 'Tell nginx to use the visitor\'s address');
    await runRemote(ctx, conn, asRoot(server, applyScript(remove, geo)), { stdin: remove ? '' : realIpConf(), timeout: 60000, signal: null });
    update('servers', server.id, { real_ip: remove ? null : now() });
    if (!remove) ctx.log('New requests are now logged with the real visitor IP. The Traffic tab shows them within a minute; older numbers stay as they were.');
    logEvent('success', `Real visitor IPs ${remove ? 'turned off' : 'turned on'} on ${server.name}`, { serverId: server.id, jobId: ctx.id, user: ctx.user });
    bus.emit('state', { serverId: server.id });
  } finally {
    conn.end();
  }
});
