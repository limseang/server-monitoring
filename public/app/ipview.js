import { ref, computed, watch, onMounted } from '/vendor/vue.js';
import { store, http, toast, confirmBox, openDialog, closeDialog, fmtDate, bytes } from './lib.js';
import { Modal } from './components.js';
import { TrafficChart } from './trafficchart.js';

export const BLOCK_TIMES = [[60, '1 hour'], [1440, '24 hours'], [10080, '7 days'], [43200, '30 days'], [129600, '90 days'], [0, 'forever, until I unblock it']];
export const openIp = (server, ip) => openDialog('ip', { server, ip });

/** Ask, then block. Returns true when it is blocked. */
export async function askBlock(server, address, minutes) {
  const ip = String(address || '').trim();
  if (!ip) return false;
  const ok = await confirmBox({
    title: `Block ${ip}?`,
    message: `Cloudflare refuses every request from ${ip} to all sites of the projects on ${server.name} (${BLOCK_TIMES.find((t) => t[0] === minutes)[1]}).\n\nPeople on one mobile network or office can share an IP: they are blocked together.`,
    confirmText: 'Block',
    danger: true,
  });
  if (!ok) return false;
  try {
    const r = await http.post(`/servers/${server.id}/protection/block`, { ip, minutes });
    for (const e of r.errors || []) toast(e, 'error');
    toast(`${ip} is blocked`, 'success');
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}
export async function askUnblock(shield) {
  if (!(await confirmBox({ title: `Unblock ${shield.target}?`, message: 'It can open your sites again right away. The history keeps this block.', confirmText: 'Unblock' }))) return false;
  try {
    await http.del(`/shields/${shield.id}`);
    toast(`${shield.target} unblocked`, 'success');
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}

/** "Change time": a blocked IP gets another end, counted from now. */
export const BlockTime = {
  props: { shield: Object },
  emits: ['done'],
  setup(props, { emit }) {
    const pick = ref('');
    const busy = ref(false);
    async function change() {
      const minutes = pick.value;
      const { id, target } = props.shield;
      const label = BLOCK_TIMES.find((t) => t[0] === minutes)[1];
      busy.value = true;
      try {
        if (!(await confirmBox({ title: `Change the block of ${target}?`, message: `New time: ${label}${minutes ? ', counted from now' : ''}.\n\nPeople on one mobile network or office can share an IP: they are blocked together.`, confirmText: 'Change time' }))) return;
        const r = await http.patch(`/shields/${id}`, { minutes });
        for (const e of r.errors) toast(e, 'error');
        toast(minutes ? `${target} is blocked until ${fmtDate(r.expires_at)}` : `${target} is blocked forever`, 'success');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        pick.value = '';
        busy.value = false;
        emit('done');
      }
    }
    return { pick, busy, change, TIMES: BLOCK_TIMES };
  },
  template: `<select v-model="pick" :disabled="busy" @change="change" style="max-width:170px" :aria-label="'Change how long ' + shield.target + ' is blocked'"><option value="" disabled>Change time…</option><option v-for="t in TIMES" :key="t[0]" :value="t[0]">{{ t[1] }}</option></select>`,
};

const statusClass = (s) => (s >= 500 ? 'badge-red' : s >= 400 ? 'badge-amber' : s >= 300 ? 'badge-blue' : 'badge-green');

/* ------------------------------------------------------------------ what an IP did (from the nginx logs) */
export const IpReport = {
  props: { r: Object },
  setup: () => ({ fmtDate, bytes, statusClass, LEVEL: { error: 'alert-error', warn: 'alert-warn', ok: 'alert-info', info: 'alert-info' }, ICON: { error: '⚠', warn: '⚠', ok: '✔', info: 'ℹ' } }),
  template: `
  <div v-if="r.error" class="alert alert-warn"><span class="alert-icon">⚠</span><span>The logs could not be read: {{ r.error }}</span></div>
  <div v-else-if="!r.total" class="empty">Nothing from this IP in the nginx logs that are still on {{ r.server }}.</div>
  <div v-else class="stack">
    <div v-for="n in r.notes" :key="n.text" class="alert" :class="LEVEL[n.level]"><span class="alert-icon">{{ ICON[n.level] }}</span><span>{{ n.text }}</span></div>
    <div class="small"><b>{{ r.total.toLocaleString() }}</b> requests in the logs of {{ r.server }} · first {{ fmtDate(r.first_at) }} · last {{ fmtDate(r.last_at) }} · {{ r.different_pages.toLocaleString() }} different pages · {{ bytes(r.bytes) }} sent<template v-if="r.host_name"> · name <span class="mono">{{ r.host_name }}</span></template></div>
    <div v-if="r.read < r.total" class="hint">The details below come from the newest {{ r.read.toLocaleString() }} requests.</div>
    <div v-if="r.late" class="hint">The logs are very big: the oldest ones were not read, so there may be more.</div>
    <div class="grid grid-2">
      <div class="card"><div class="card-head"><h3>Pages it asked for</h3></div><div class="toplist" style="max-height:260px;overflow:auto"><div v-for="[k, n] in r.paths" :key="k" class="toprow"><span class="mono small ellipsis" :title="k">{{ k }}</span><b>{{ n.toLocaleString() }}</b><i :style="{ width: (n / r.paths[0][1] * 100) + '%' }"></i></div></div></div>
      <div class="card"><div class="card-head"><h3>Answers &amp; program used</h3></div><div class="toplist" style="max-height:260px;overflow:auto">
        <div v-for="[k, n] in r.statuses" :key="k" class="toprow"><span><span class="badge" :class="statusClass(+k)">{{ k }}</span></span><b>{{ n.toLocaleString() }}</b></div>
        <div v-for="[k, n] in r.hosts" :key="'h' + k" class="toprow"><span class="mono small ellipsis" :title="k">{{ k }}</span><b>{{ n.toLocaleString() }}</b></div>
        <div v-for="[k, n] in r.uas" :key="'u' + k" class="toprow"><span class="small muted ellipsis" :title="k">{{ k }}</span><b>{{ n.toLocaleString() }}</b></div></div></div>
    </div>
    <div class="card"><div class="card-head"><h3>Last {{ r.recent.length }} requests</h3></div>
      <div class="table-wrap" style="max-height:320px;overflow:auto"><table class="table">
        <thead><tr><th>Time</th><th>Request</th><th>Answer</th><th>Size</th></tr></thead>
        <tbody><tr v-for="(e, i) in r.recent" :key="i"><td class="small" style="white-space:nowrap">{{ new Date(e.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) }}</td><td class="mono small" style="word-break:break-all" :title="e.ua">{{ e.method }} {{ e.path }}</td><td><span class="badge" :class="statusClass(e.status)">{{ e.status }}</span></td><td class="small">{{ bytes(e.bytes) }}</td></tr></tbody>
      </table></div></div>
  </div>`,
};

/* ------------------------------------------------------------------ list of blocks (history) */
const ENDED = (b) => (!b.ended_at ? (b.until_at ? `until ${fmtDate(b.until_at)}` : 'no end') : b.ended_how === 'time' ? `ended ${fmtDate(b.ended_at)}, time was over` : `unblocked ${fmtDate(b.ended_at)} by ${b.ended_by || 'Switchboard'}`);
export const BlockRows = {
  props: { blocks: Array, showIp: Boolean },
  emits: ['ip'],
  setup() {
    const report = (b) => openDialog('ip-saved', { block: b });
    return { ENDED, fmtDate, report };
  },
  template: `
  <div class="table-wrap"><table class="table">
    <thead><tr><th v-if="showIp">IP</th><th>Blocked</th><th>By</th><th>Why</th><th>End</th><th></th></tr></thead>
    <tbody><tr v-for="b in blocks" :key="b.id">
      <td v-if="showIp"><button class="link-btn mono" @click="$emit('ip', b)">{{ b.ip }}</button></td>
      <td class="small">{{ fmtDate(b.blocked_at) }}<br><span class="muted">{{ b.server_name }} · {{ b.zones.join(', ') }}</span></td>
      <td class="small">{{ b.user || 'automatic' }}</td><td class="small">{{ b.reason || 'by hand' }}</td>
      <td class="small"><span v-if="!b.ended_at" class="badge badge-red">blocked now</span> {{ ENDED(b) }}<template v-if="b.changed_at"><br><span class="muted">time changed {{ fmtDate(b.changed_at) }} by {{ b.changed_by || 'Switchboard' }}</span></template></td>
      <td><button v-if="b.has_report" class="btn btn-xs" @click="report(b)">What it did</button></td>
    </tr></tbody>
  </table></div>`,
};

/** What the IP did, as it was kept when it was blocked. */
export const IpSavedDialog = {
  props: { block: Object },
  components: { Modal, IpReport },
  setup(props) {
    const r = ref(null);
    onMounted(async () => {
      try {
        r.value = (await http.get(`/ip-blocks/${props.block.id}/report`)).report || { error: 'nothing was kept' };
      } catch (e) {
        r.value = { error: e.message };
      }
    });
    return { r, closeDialog, fmtDate };
  },
  template: `
  <modal :title="block.ip + ' — blocked ' + fmtDate(block.blocked_at)" size="xl" @close="closeDialog">
    <div v-if="!r" class="muted"><span class="spinner"></span> Loading…</div>
    <template v-else><p class="hint" style="margin-top:0">Kept when it was blocked, so it stays here after nginx deletes its logs.</p><ip-report :r="r" /></template>
    <template #footer><button class="btn" @click="closeDialog">Close</button></template>
  </modal>`,
};

/* ------------------------------------------------------------------ one IP: counts, what it does, block / unblock, history */
export const IpDialog = {
  props: { server: Object, ip: String },
  components: { Modal, TrafficChart, IpReport, BlockRows, BlockTime },
  setup(props) {
    const o = ref(null);
    const err = ref('');
    const log = ref(null);
    const minutes = ref(1440);
    const blockFor = ref(1440);
    const busy = ref(false);
    const q = `ip=${encodeURIComponent(props.ip)}`;
    async function load() {
      try {
        o.value = await http.get(`/servers/${props.server.id}/ip?${q}&minutes=${minutes.value}`);
      } catch (e) {
        err.value = e.message;
      }
    }
    async function readLog() {
      log.value = null;
      try {
        const r = await http.get(`/servers/${props.server.id}/ip/log?${q}`);
        log.value = r.ok ? r.report : { error: r.error };
      } catch (e) {
        log.value = { error: e.message };
      }
    }
    onMounted(() => (load(), readLog()));
    watch(minutes, load);
    watch(() => store.live, load);
    async function change(fn) {
      busy.value = true;
      try {
        await fn();
      } finally {
        busy.value = false;
        load();
      }
    }
    const block = () => change(() => askBlock(props.server, props.ip, blockFor.value));
    const unblock = () => change(() => askUnblock(o.value.blocked));
    const tiles = computed(() => [[5, 'Last 5 minutes'], [60, 'Last hour'], [1440, 'Last 24 hours'], [10080, 'Last 7 days']].map(([m, label]) => ({ label, n: o.value.count[m] })));
    const KIND = { cloudflare: 'This is Cloudflare itself, not a visitor. Turn on "Real visitor IPs" to see who is behind it.', own: 'This is a private address or one of your own servers.', allowed: 'This IP is on your "never block" list (Settings → Monitoring).' };
    return { o, err, load, log, minutes, blockFor, busy, block, unblock, readLog, tiles, KIND, TIMES: BLOCK_TIMES, RANGES: [[60, '1 hour'], [1440, '24 hours'], [10080, '7 days']], CLS: [{ k: 'req', label: 'Requests', color: 'var(--blue)' }], closeDialog, fmtDate };
  },
  template: `
  <modal :title="'IP ' + ip" size="xl" @close="closeDialog">
    <div v-if="err" class="alert alert-error"><span class="alert-icon">⚠</span><span>{{ err }}</span></div>
    <div v-else-if="!o" class="muted"><span class="spinner"></span> Loading…</div>
    <div v-else class="stack">
      <div class="row between wrap gap-8">
        <span v-if="o.blocked" class="small"><span class="badge badge-red">blocked now</span> in {{ o.blocked.zones.map(z => z.name).join(', ') }} · {{ o.blocked.expires_at ? 'until ' + fmtDate(o.blocked.expires_at) : 'no end' }} · by {{ o.blocked.user || 'Switchboard' }}<span v-if="o.blocked.error" class="text-amber"><br>{{ o.blocked.error }}</span></span>
        <span v-else-if="o.kind" class="small">{{ KIND[o.kind] }}</span>
        <span v-else class="small"><span class="badge badge-gray">not blocked</span></span>
        <span class="row gap-8 wrap">
          <a class="btn btn-sm btn-ghost" :href="'https://www.abuseipdb.com/check/' + encodeURIComponent(ip)" target="_blank" rel="noopener noreferrer">Who owns it? ↗</a>
          <span v-if="o.blocked" class="admin-only row gap-8"><block-time :shield="o.blocked" @done="load" /><button class="btn btn-sm" :disabled="busy" @click="unblock">Unblock</button></span>
          <span v-else-if="!o.kind" class="admin-only row gap-8"><select v-model.number="blockFor" style="max-width:170px" aria-label="Block for"><option v-for="t in TIMES" :key="t[0]" :value="t[0]">{{ t[1] }}</option></select><button class="btn btn-sm btn-danger" :disabled="busy" @click="block">Block</button></span>
        </span>
      </div>
      <div v-if="!o.kind && !o.web_guard" class="hint">A block works in Cloudflare. If this IP connects straight to the server's own address, only "Only allow Cloudflare" stops it.</div>
      <div class="tiles"><div v-for="t in tiles" :key="t.label" class="tile"><div class="tile-label">{{ t.label }}</div><div class="tile-value">{{ t.n.toLocaleString() }}</div><div class="tile-sub">requests on {{ server.name }}</div></div></div>
      <div v-if="o.servers.length > 1" class="small">Also seen in the last 7 days: {{ o.servers.filter(s => s.id !== server.id).map(s => s.name + ' (' + s.requests.toLocaleString() + ')').join(', ') }}</div>
      <div class="card card-body"><div class="row between mb-12"><h3>Requests over time</h3><div class="seg"><button v-for="r in RANGES" :key="r[0]" :class="{ on: minutes === r[0] }" @click="minutes = r[0]">{{ r[1] }}</button></div></div>
        <traffic-chart :series="o.series" :per-bar="o.per_bar" :classes="CLS" /><div class="hint">Counted while it was one of the 25 busiest IPs of a minute.</div></div>
      <div class="row between"><h3>What it does</h3><button class="btn btn-xs btn-ghost" :disabled="!log" @click="readLog">Read again</button></div>
      <div v-if="!log" class="muted"><span class="spinner"></span> Reading the nginx logs on {{ server.name }}, older ones too. This can take up to a minute…</div>
      <ip-report v-else :r="log" />
      <h3>Block history</h3>
      <block-rows v-if="o.history.length" :blocks="o.history" /><div v-else class="muted small">Never blocked by Switchboard.</div>
      <template v-if="o.alerts.length"><h3>Alerts about this IP</h3><div v-for="a in o.alerts" :key="a.id" class="small"><span class="muted">{{ fmtDate(a.at) }}</span> {{ a.message }}</div></template>
    </div>
    <template #footer><button class="btn" @click="closeDialog">Close</button></template>
  </modal>`,
};

/* ------------------------------------------------------------------ card: blocked now + history (all servers) */
export const BlockedCard = {
  props: { server: Object },
  components: { BlockRows, BlockTime },
  setup(props) {
    const d = ref(null);
    const tab = ref('now');
    const older = ref([]);
    const busy = ref(false);
    async function load() {
      try {
        d.value = await http.get('/ip-blocks');
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    onMounted(load);
    watch(() => store.live, load);
    const list = computed(() => {
      const first = d.value.blocks;
      const last = first.length ? first[first.length - 1].id : 0;
      return first.concat(older.value.filter((b) => b.id < last));
    });
    async function more() {
      busy.value = true;
      try {
        older.value = older.value.concat((await http.get(`/ip-blocks?before=${list.value[list.value.length - 1].id}`)).blocks);
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        busy.value = false;
      }
    }
    async function unblock(s) {
      busy.value = true;
      try {
        await askUnblock(s);
      } finally {
        busy.value = false;
        load();
      }
    }
    // The details are read on the server where it was blocked, when that one still exists.
    const open = (ip, b) => openIp(b.server_id ? { id: b.server_id, name: b.server_name } : props.server, ip);
    return { d, load, tab, list, more, unblock, open, busy, fmtDate };
  },
  template: `
  <div class="card" v-if="d">
    <div class="card-head"><div><h3>Blocked IPs</h3><div class="hint">On all servers. Click an IP to see what it did. The history is never deleted.</div></div>
      <div class="seg"><button :class="{ on: tab === 'now' }" @click="tab = 'now'">Blocked now ({{ d.now.length }})</button><button :class="{ on: tab === 'history' }" @click="tab = 'history'">History ({{ d.n }})</button></div></div>
    <div class="card-body stack" v-if="tab === 'now'">
      <div v-if="!d.now.length" class="muted small">No IP is blocked.</div>
      <div v-for="b in d.now" :key="b.id" class="row between wrap gap-8">
        <span class="small"><button class="link-btn mono" @click="open(b.target, b)">{{ b.target }}</button> <span class="muted">in {{ b.zones.map(z => z.name).join(', ') }} · since {{ fmtDate(b.created_at) }} · {{ b.expires_at ? 'until ' + fmtDate(b.expires_at) : 'no end' }} · {{ b.user || 'automatic' }}</span><span v-if="b.error" class="text-amber"><br>{{ b.error }}</span></span>
        <span class="admin-only row gap-8"><block-time :shield="b" @done="load" /><button class="btn btn-sm" :disabled="busy" @click="unblock(b)">Unblock</button></span>
      </div>
    </div>
    <template v-else>
      <div v-if="!list.length" class="empty">No IP was blocked yet.</div>
      <block-rows v-else :blocks="list" show-ip @ip="(b) => open(b.ip, b)" />
      <div v-if="list.length < d.n" class="card-body"><button class="btn btn-sm" :disabled="busy" @click="more">Show older</button></div>
    </template>
  </div>`,
};
