import { ref, reactive, computed, watch, onMounted, onUnmounted } from '/vendor/vue.js';
import { store, http, toast } from './lib.js';
import { Ago } from './components.js';
import { TrafficChart } from './trafficview.js';
import { useLive, LivePill } from './live.js';

/**
 * Project → Traffic · LB: this project's load balancer traffic, like a log explorer (Loki/Grafana style).
 *   - tiles + a stacked chart over the chosen time, by status class or by backend server
 *   - which server got how many requests
 *   - the newest requests one per line (filters: status, server, path, IP); click a line for every detail
 *   - Live: the LB log is read every 5 s while on, new lines slide in at the top
 * Everything comes from the LB's own nginx log (/var/log/nginx/switchboard-<project>.access.log).
 */

const STATE = { active: ['badge-green', 'Gets visitors'], draining: ['badge-amber', 'Draining'], off: ['badge-gray', 'Out'] };
const PALETTE = ['var(--accent)', '#2dd4bf', 'var(--blue)', '#f472b6', '#a3e635', '#fb923c', '#c084fc', '#facc15'];
const RANGES = [[15, '15 min'], [60, '1 hour'], [360, '6 hours'], [1440, '24 hours'], [10080, '7 days']];
const STATUSES = [['', 'All'], ['2', '2xx'], ['3', '3xx'], ['4', '4xx'], ['5', '5xx']];

const fmt = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : Number(n || 0).toLocaleString());
const statusCls = (s) => (s >= 500 ? 'st-5' : s >= 400 ? 'st-4' : s >= 300 ? 'st-3' : 'st-2');
const msCls = (ms) => (ms == null ? '' : ms >= 1000 ? 'text-red' : ms >= 300 ? 'text-amber' : 'muted');
const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const dayOf = (t) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const keyOf = (e) => `${e.t}|${e.ip}|${e.method}|${e.path}|${e.status}|${e.ms}|${e.upstream}`;

export const LbExplorer = {
  props: { project: Object },
  components: { TrafficChart, Ago, LivePill },
  setup(props) {
    const minutes = ref(60);
    const t = ref(null);
    const chartBy = ref('status');
    const f = reactive({ status: '', server: '', q: '', ip: '' });
    const logs = ref(null); // { entries, read, … }
    const logErr = ref('');
    const open = ref(null); // key of the expanded line
    const seen = new Set();
    const fresh = ref(new Set());
    const reading = ref(false);
    const own = computed(() => t.value?.provider === 'own');

    async function loadSummary(collect = false) {
      try {
        // Under an hour the chart still uses the hour (one bar per minute); the log list uses the real range.
        t.value = await http.get(`/projects/${props.project.id}/lb/traffic?minutes=${Math.max(60, minutes.value)}${collect ? '&collect=1' : ''}`);
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    let logBusy = false;
    let again = null; // a reload asked for while one runs (e.g. a filter changed during live tail): runs right after
    async function loadLogs({ reset = false } = {}) {
      if (!own.value) return;
      if (logBusy) {
        again = { reset: reset || again?.reset };
        return;
      }
      logBusy = true;
      try {
        const q = new URLSearchParams({ lines: '300', minutes: String(minutes.value) });
        for (const k of ['status', 'server', 'q', 'ip']) if (f[k]) q.set(k, f[k]);
        const d = await http.get(`/projects/${props.project.id}/lb/logs?${q}`);
        if (reset) seen.clear();
        const now = new Set();
        // Same request twice in one second: number them, counted from the oldest so a line keeps its key.
        const n = new Map();
        for (let i = d.entries.length - 1; i >= 0; i--) {
          const e = d.entries[i];
          const k = keyOf(e);
          n.set(k, (n.get(k) || 0) + 1);
          e.key = `${k}#${n.get(k)}`;
        }
        for (const e of d.entries) {
          if (seen.size && !seen.has(e.key)) now.add(e.key);
        }
        for (const e of d.entries) seen.add(e.key);
        fresh.value = now;
        logs.value = d;
        logErr.value = '';
      } catch (e) {
        logErr.value = e.message;
      } finally {
        logBusy = false;
        if (again) {
          const next = again;
          again = null;
          loadLogs(next);
        }
      }
    }
    const refresh = () => loadSummary().then(() => loadLogs());
    async function readNow() {
      reading.value = true;
      await loadSummary(true);
      await loadLogs();
      reading.value = false;
    }

    // Live tail: while on, the LB server's logs are read every 5 s (shared with its server Traffic tab).
    const lbId = computed(() => (own.value ? t.value?.lb_server?.id : null));
    const live = useLive(() => (lbId.value ? `/servers/${lbId.value}/live?traffic=1` : null), { traffic: () => refresh() }, { paused: true });
    const liveOn = computed(() => !['paused', 'off'].includes(live.state.value));
    const toggleLive = () => (liveOn.value ? live.pause() : live.resume());

    onMounted(async () => {
      await loadSummary();
      await loadLogs({ reset: true });
    });
    watch(minutes, () => refresh());
    watch(() => store.live, () => !liveOn.value && refresh());
    let qt = null;
    watch(() => [f.status, f.server, f.q, f.ip], () => {
      clearTimeout(qt);
      qt = setTimeout(() => loadLogs({ reset: true }), 350);
    });
    onUnmounted(() => clearTimeout(qt));

    const serverClasses = computed(() =>
      (t.value?.server_keys || []).map((k, i) => ({ k: k.k, label: k.label === 'answered by the load balancer' ? 'load balancer itself' : k.label, color: k.upstream === '-' ? 'var(--muted)' : PALETTE[i % PALETTE.length] })),
    );
    const colorOf = (serverId) => {
      const i = (t.value?.servers || []).filter((s) => s.upstream).findIndex((s) => s.server_id === serverId);
      return i < 0 ? 'var(--muted)' : PALETTE[i % PALETTE.length];
    };
    const servers = computed(() => (t.value?.servers || []).filter((s) => s.server_id));
    const toggle = (e) => (open.value = open.value === e.key ? null : e.key);
    const only = (k, v) => {
      f[k] = f[k] === v ? '' : v;
      open.value = null;
    };
    const clear = () => Object.assign(f, { status: '', server: '', q: '', ip: '' });
    const filtered = computed(() => !!(f.status || f.server || f.q || f.ip));
    return { minutes, t, chartBy, f, logs, logErr, open, fresh, reading, own, readNow, live, liveOn, toggleLive, serverClasses, colorOf, servers, toggle, only, clear, filtered, RANGES, STATUSES, STATE, fmt, statusCls, msCls, timeOf, dayOf };
  },
  template: `
  <div class="card lbx">
    <div class="card-head"><div><h3>Load balancer traffic</h3>
      <div class="hint" v-if="own">Only {{ project.name }} — from the load balancer's own log on {{ t.lb_server ? t.lb_server.name : 'the LB server' }}, so other sites on that server are not counted.</div>
      <div class="hint" v-else-if="t">Cloudflare Load Balancing has no log Switchboard can read. Below is what each server's own nginx log says (that can include other sites on the same server).</div></div>
      <div v-if="own" class="row gap-8 wrap">
        <div class="seg"><button v-for="r in RANGES" :key="r[0]" :class="{ on: minutes === r[0] }" @click="minutes = r[0]">{{ r[1] }}</button></div>
        <button class="btn btn-sm" :class="{ 'btn-primary': !liveOn }" @click="toggleLive">{{ liveOn ? '❚❚ Pause' : '▶ Live tail' }}</button>
        <live-pill v-if="liveOn" :state="live.state.value" :every="5" />
        <button v-else class="btn btn-sm btn-ghost" @click="readNow" :disabled="reading"><span v-if="reading" class="spinner"></span>Read now</button>
      </div></div>
    <div v-if="!t" class="card-body muted">Loading…</div>

    <template v-else-if="own">
      <div class="card-body stack" style="gap:12px">
        <div v-if="!t.enabled" class="alert alert-warn"><span class="alert-icon">⚠</span><span>Reading traffic logs is off (Settings → Monitoring), so the chart only changes with "Read now" or Live tail.</span></div>
        <div v-if="t.error" class="alert alert-warn"><span class="alert-icon">⚠</span><span>Reading the log on {{ t.lb_server && t.lb_server.name }}: {{ t.error }}</span></div>
        <div v-if="!t.total.req" class="alert alert-info"><span class="alert-icon">ℹ</span><span>No requests counted yet — new numbers come in every minute. nginx writes this project's LB log to <span class="mono">{{ t.log }}</span> (a load balancer set up before this update gets it on its own within a minute or two).</span></div>
        <div class="tiles">
          <div class="tile"><div class="tile-label">Requests / min now</div><div class="tile-value">{{ t.rpm_now }}</div><div class="tile-sub">last 5 minutes</div></div>
          <div class="tile" :class="{ 'tile-bad': t.err_now >= 5 }"><div class="tile-label">Server errors now</div><div class="tile-value">{{ t.err_now }}<span class="muted">%</span></div><div class="tile-sub">5xx in the last 5 minutes</div></div>
          <div class="tile"><div class="tile-label">Requests</div><div class="tile-value">{{ fmt(t.total.req) }}</div><div class="tile-sub">{{ t.total.req ? Math.round(t.total.s5 / t.total.req * 1000) / 10 : 0 }}% 5xx · {{ t.total.req ? Math.round(t.total.s4 / t.total.req * 1000) / 10 : 0 }}% 4xx</div></div>
          <div class="tile"><div class="tile-label">Avg response</div><div class="tile-value">{{ t.avg_ms != null ? t.avg_ms : '—' }}<span class="muted" v-if="t.avg_ms != null"> ms</span></div><div class="tile-sub"><span v-if="t.polled_at">read <ago :at="t.polled_at" /></span></div></div>
        </div>
        <div>
          <div class="row between mb-12"><h3 class="small">Requests over time</h3>
            <div class="seg seg-sm"><button :class="{ on: chartBy === 'status' }" @click="chartBy = 'status'">By status</button><button :class="{ on: chartBy === 'server' }" @click="chartBy = 'server'">By server</button></div></div>
          <traffic-chart v-if="chartBy === 'status'" :series="t.series" :per-bar="t.per_bar" />
          <traffic-chart v-else :series="t.server_series" :per-bar="t.per_bar" :classes="serverClasses" />
        </div>
      </div>

      <div class="table-wrap"><table class="table">
        <thead><tr><th>Server</th><th>Requests</th><th>Share</th><th>Req/min now</th><th>5xx</th><th>Avg</th></tr></thead>
        <tbody><tr v-for="s in t.servers" :key="s.upstream || s.server_id" class="lbx-srv" :class="{ on: s.server_id && f.server === String(s.server_id) }" @click="s.server_id ? only('server', String(s.server_id)) : only('server', 'lb')" title="Show only this server's requests below">
          <td><span class="lbx-dot" :style="{ background: s.upstream === '-' ? 'var(--muted)' : colorOf(s.server_id) }"></span><a v-if="s.server_id" :href="'#/servers/' + s.server_id" class="strong" @click.stop>{{ s.server_name }}</a><span v-else class="muted">{{ s.server_name }}</span>
            <span v-if="s.lb_state && s.lb_state !== 'active'" class="badge" :class="STATE[s.lb_state][0]" style="margin-left:6px">{{ STATE[s.lb_state][1] }}</span>
            <div class="tiny muted mono" v-if="s.upstream && s.upstream !== '-'">{{ s.upstream }}</div></td>
          <td>{{ fmt(s.req) }}</td>
          <td style="min-width:140px"><div class="row gap-6"><div class="lbx-bar"><div :style="{ width: s.share + '%', background: s.upstream === '-' ? 'var(--muted)' : colorOf(s.server_id) }"></div></div><span class="small">{{ s.share }}%</span></div></td>
          <td>{{ s.rpm_now }}</td>
          <td :class="s.err >= 5 ? 'text-red' : ''">{{ s.s5 }} <span class="muted tiny">({{ s.err }}%)</span></td>
          <td>{{ s.avg_ms != null ? s.avg_ms + ' ms' : '—' }}</td>
        </tr></tbody>
      </table></div>

      <div class="card-body stack lbx-explore" style="gap:10px">
        <div class="row between wrap gap-8"><h3 class="small">Requests <span class="muted" v-if="logs">· {{ logs.entries.length }}{{ logs.entries.length >= 300 ? '+' : '' }} newest{{ filtered ? ' matching' : '' }}</span></h3>
          <button v-if="filtered" class="btn btn-xs btn-ghost" @click="clear">✕ Clear filters</button></div>
        <div class="row gap-8 wrap lbx-filters">
          <div class="seg seg-sm"><button v-for="s in STATUSES" :key="s[0]" :class="[{ on: f.status === s[0] }, s[0] ? 'st-' + s[0] : '']" @click="f.status = s[0]">{{ s[1] }}</button></div>
          <select v-model="f.server" style="width:auto"><option value="">All servers</option><option v-for="s in servers" :key="s.server_id" :value="String(s.server_id)">{{ s.server_name }}</option><option value="lb">Load balancer itself (no server answered)</option></select>
          <input v-model="f.q" placeholder="Path, host or browser contains…" style="max-width:240px">
          <input v-model="f.ip" placeholder="IP starts with…" style="max-width:150px" class="mono">
        </div>
        <div v-if="logErr" class="alert alert-warn"><span class="alert-icon">⚠</span><span>{{ logErr }}</span></div>
        <div class="lbx-log" role="list">
          <div class="lbx-head"><span>Time</span><span>Status</span><span>Request</span><span class="r">ms</span><span>Server</span><span>IP</span></div>
          <template v-for="e in (logs ? logs.entries : [])" :key="e.key">
            <div class="lbx-line" role="listitem" :class="[statusCls(e.status), { 'lbx-new': fresh.has(e.key), open: open === e.key }]" @click="toggle(e)" tabindex="0" @keydown.enter="toggle(e)">
              <span class="mono muted" :title="dayOf(e.t)">{{ timeOf(e.t) }}</span>
              <span><span class="lbx-st">{{ e.status }}</span></span>
              <span class="lbx-req mono"><b>{{ e.method }}</b> <span class="muted" v-if="e.host">{{ e.host }}</span>{{ e.path }}</span>
              <span class="mono r" :class="msCls(e.ms)">{{ e.ms != null ? e.ms : '—' }}</span>
              <span class="lbx-srvname"><span class="lbx-dot" :style="{ background: e.server_id ? colorOf(e.server_id) : 'var(--muted)' }"></span>{{ e.server_name }}</span>
              <span class="mono muted">{{ e.ip }}</span>
            </div>
            <div v-if="open === e.key" class="lbx-detail">
              <div class="kv">
                <div><span>Time</span><span class="mono">{{ dayOf(e.t) }} <span class="muted">({{ e.t }})</span></span></div>
                <div><span>Request</span><span class="mono" style="word-break:break-all">{{ e.method }} {{ e.host || '' }}{{ e.path }} <span class="muted">{{ e.proto }}</span></span></div>
                <div><span>Status</span><span><span class="lbx-st" :class="statusCls(e.status)">{{ e.status }}</span> · {{ fmt(e.bytes) }} bytes · {{ e.ms != null ? e.ms + ' ms' : 'no time' }}</span></div>
                <div><span>Answered by</span><span>{{ e.server_name }} <span class="mono muted" v-if="e.upstream !== '-'">{{ e.upstream }}</span><span v-else class="muted">— no server answered (nginx replied itself)</span></span></div>
                <div><span>Visitor IP</span><span class="mono">{{ e.ip }}</span></div>
                <div v-if="e.referer"><span>Came from</span><span class="mono small" style="word-break:break-all">{{ e.referer }}</span></div>
                <div><span>Browser</span><span class="small" style="word-break:break-word">{{ e.ua || '—' }}</span></div>
              </div>
              <div class="row gap-6 wrap" style="margin-top:8px">
                <button class="btn btn-xs" @click="only('ip', e.ip)">{{ f.ip === e.ip ? 'All IPs' : 'Only this IP' }}</button>
                <button v-if="e.server_id" class="btn btn-xs" @click="only('server', String(e.server_id))">{{ f.server === String(e.server_id) ? 'All servers' : 'Only ' + e.server_name }}</button>
                <button class="btn btn-xs" @click="only('status', String(e.status))">{{ f.status === String(e.status) ? 'All statuses' : 'Only ' + e.status }}</button>
                <button class="btn btn-xs" @click="only('q', e.path.split('?')[0])">{{ f.q === e.path.split('?')[0] ? 'All pages' : 'Only this page' }}</button>
              </div>
            </div>
          </template>
          <div v-if="logs && !logs.entries.length" class="empty">{{ filtered ? 'No requests match these filters' : 'No requests' }} in the last {{ RANGES.find(r => r[0] === minutes)[1] }}{{ filtered ? ' (searched the newest ' + logs.read + ' log lines)' : '' }}.</div>
          <div v-if="!logs && !logErr" class="empty">Reading the log…</div>
        </div>
        <div class="hint">Click a line for every detail. Live tail reads the log every 5 s and new requests slide in at the top. Filters search the newest 2000 lines of the log.</div>
      </div>
    </template>

    <template v-else>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>Server</th><th>Req/min now (whole server)</th><th>5xx</th></tr></thead>
        <tbody><tr v-for="s in t.servers" :key="s.server_id">
          <td><a :href="'#/servers/' + s.server_id" class="strong">{{ s.server_name }}</a></td>
          <td>{{ s.rpm_now != null ? s.rpm_now : '—' }}</td><td>{{ s.err != null ? s.err + '%' : '—' }}</td>
        </tr></tbody>
      </table></div>
    </template>
  </div>`,
};
