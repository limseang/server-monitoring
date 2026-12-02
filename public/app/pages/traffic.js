import { ref, reactive, computed, watch, onMounted } from '/vendor/vue.js';
import { store, http, toast, openDialog, confirmBox, runJob } from '../lib.js';
import { HealthPill, Ago } from '../components.js';
import { LbExplorer } from '../lbexplorer.js';

const STATE = {
  active: ['badge-green', 'Gets visitors'],
  draining: ['badge-amber', 'Draining'],
  off: ['badge-gray', 'Out'],
};

/** Project → Traffic tab: single server vs load balanced, shared database, pool members. */
export const TrafficTab = {
  props: { project: Object },
  emits: ['reload'],
  components: { HealthPill, Ago, LbExplorer },
  setup(props, { emit }) {
    const info = ref(null);
    const dbServers = ref([]);
    const f = reactive({ moveTo: null, offTarget: null, drain: props.project.drain_seconds ?? 30 });
    const weights = reactive({});
    const lb = computed(() => props.project.traffic_mode === 'lb');
    async function load() {
      try {
        info.value = await http.get(`/projects/${props.project.id}/lb`);
        const d = await http.get('/db-servers');
        dbServers.value = d.servers;
        if (!f.moveTo) f.moveTo = d.servers.find((x) => x.status === 'ready')?.id || null;
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    onMounted(load);
    watch(() => store.live, load);
    watch(() => props.project, () => {
      for (const d of props.project.deployments) weights[d.id] = d.lb_weight;
      if (!f.offTarget) f.offTarget = (props.project.deployments.find((d) => d.is_active) || props.project.deployments[0])?.id;
    }, { immediate: true });

    const p = computed(() => props.project);
    const hasDb = computed(() => p.value.deployments.some((d) => d.db_type !== 'none'));
    const cfHealth = (d) => {
      const h = info.value?.cloudflare_health;
      if (!h || h.error) return null;
      return h[d.server_ip];
    };
    const enable = () => openDialog('lb-setup', { project: p.value });
    const setupDb = () => openDialog('db-server', { project: p.value });
    const scaleOut = () => openDialog('scale-out', { project: p.value });
    const member = (d, action, extra = {}) => runJob(http.post(`/projects/${p.value.id}/lb/member`, { deployment: d.id, action, ...extra }));
    async function drain(d) {
      const ok = await confirmBox({ title: `Take ${d.server_name} out?`, message: `No new visitors go to ${d.server_name}; running requests get ${p.value.drain_seconds}s to finish. Nobody is cut off.`, confirmText: 'Drain' });
      if (ok) member(d, 'drain');
    }
    const add = (d) => member(d, 'add');
    const setWeight = (d) => member(d, 'weight', { weight: weights[d.id] });
    async function moveDb() {
      const dbs = dbServers.value.find((x) => x.id === f.moveTo);
      const ok = await confirmBox({
        title: `Move the database of ${p.value.name} to ${dbs?.server_name}?`,
        message:
          'Maintenance mode is on during the move (usually a minute or two). The database is copied and checked, then on each app server every env file the app reads (.env and docker-compose env_file entries) gets the new settings (old ones kept as .switchboard-bak), the containers are recreated, and Switchboard checks inside the app that it really uses the database server. If anything fails, the old files are put back.',
        confirmText: 'Move database',
      });
      if (ok) runJob(http.post(`/projects/${p.value.id}/db/move`, { db_server: f.moveTo }));
    }
    async function turnOff() {
      const t = p.value.deployments.find((d) => d.id === f.offTarget);
      const ok = await confirmBox({ title: 'Turn off load balancing?', message: `${t?.server_name} becomes the only live server and DNS points straight at it. The shared database stays.`, confirmText: 'Turn off', danger: true });
      if (ok) runJob(http.post(`/projects/${p.value.id}/lb/disable`, { target: f.offTarget }));
    }
    async function saveDrain() {
      try {
        await http.put(`/projects/${p.value.id}`, { name: p.value.name, drain_seconds: f.drain });
        toast('Saved', 'success');
        emit('reload');
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    const backupShared = () => runJob(http.post(`/projects/${p.value.id}/backup-shared`));
    const reapplyFirewall = () => runJob(http.post(`/projects/${p.value.id}/db/firewall`));
    // App servers whose IP is not on the DB server's allow-list (they can't connect).
    const notAllowed = computed(() => (info.value?.db_server ? p.value.deployments.filter((d) => d.server_ip && !info.value.db_server.allowed.includes(d.server_ip)) : []));
    // App servers whose app does NOT use the shared database (last check, by the monitor or the button).
    const dbCheck = computed(() => p.value.shared_db?.check || null);
    const notConnected = computed(() => (dbCheck.value?.servers || []).filter((s) => s.state === 'wrong'));
    const ownRedis = computed(() => (dbCheck.value?.servers || []).filter((s) => s.own_redis));
    const checking = ref(false);
    async function checkDb() {
      checking.value = true;
      try {
        const r = await http.post(`/projects/${p.value.id}/db/check`);
        const bad = (r.servers || []).filter((s) => s.state === 'wrong').length;
        toast(bad ? `${bad} server(s) not using the shared database` : 'Every app server uses the shared database', bad ? 'error' : 'success');
        emit('reload');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        checking.value = false;
      }
    }
    return { p, info, dbServers, f, weights, lb, hasDb, STATE, cfHealth, enable, setupDb, scaleOut, drain, add, setWeight, moveDb, turnOff, saveDrain, backupShared, reapplyFirewall, notAllowed, dbCheck, notConnected, checking, checkDb, ownRedis };
  },
  template: `
  <div class="stack">
    <div class="card">
      <div class="card-head"><h3>How visitors reach {{ p.name }}</h3>
        <span class="badge" :class="lb ? 'badge-accent' : 'badge-gray'">{{ lb ? 'Load balanced' : 'One live server' }}</span></div>
      <div class="card-body stack" style="gap:12px">
        <template v-if="!lb">
          <div class="small">Cloudflare DNS points at one live server. Switching moves DNS, so visitors see a short maintenance page while the data is copied.</div>
          <div class="small"><b>Load balancing</b> puts several servers behind one load balancer: switching, deploying and fixing a server happen <b>without downtime</b>, and you can add servers when it gets busy. All servers then share one database.</div>
          <div class="row gap-8"><button class="btn btn-primary" @click="enable" :disabled="!p.dns_records.length">Turn on load balancing…</button>
            <span v-if="!p.dns_records.length" class="muted small">Link the Cloudflare DNS records first (Settings tab).</span></div>
        </template>
        <template v-else>
          <div class="kv">
            <div><span>Load balancer</span><span v-if="p.lb_provider === 'cloudflare'">Cloudflare Load Balancing</span>
              <span v-else>nginx on <a :href="'#/servers/' + (info && info.lb_server ? info.lb_server.id : '')">{{ info && info.lb_server ? info.lb_server.name : '?' }}</a> <span class="mono small muted">{{ info && info.lb_server ? info.lb_server.ip : '' }}</span>
                <span v-if="p.lb_state.lb_health" class="badge" :class="p.lb_state.lb_health === 'up' ? 'badge-green' : 'badge-red'">{{ p.lb_state.lb_health === 'up' ? 'up' : 'DOWN' }}</span></span></div>
            <div v-if="p.lb_provider === 'own'"><span>Spreading</span><span>{{ { least_conn: 'least busy server', round_robin: 'take turns', ip_hash: 'same visitor → same server' }[p.lb_config.method] || 'least busy server' }}{{ p.lb_config.tls_cert ? ' · HTTPS on the LB' : ' · HTTP only on the LB (Cloudflare "Flexible")' }}</span></div>
            <div><span>Last change</span><span><ago v-if="p.lb_state.applied_at" :at="p.lb_state.applied_at" /><span v-else>—</span></span></div>
          </div>
          <div v-if="p.lb_state.error" class="alert alert-error"><span class="alert-icon">✖</span><span>Last load balancer change failed: {{ p.lb_state.error }}</span></div>
          <div v-if="p.lb_provider === 'own'" class="hint">The load balancer server is a single point of failure — Switchboard checks it every minute and alerts you if it stops answering.</div>
          <div v-if="p.sync_paths" class="alert alert-warn"><span class="alert-icon">⚠</span><span>This project has upload folders ({{ p.sync_paths.split('\\n')[0] }}…). Each server keeps its own copy, so a file uploaded on one server is missing on the others. Use S3/R2 storage for uploads when load balancing.</span></div>
          <div class="row gap-8 wrap">
            <button class="btn btn-primary" @click="scaleOut">+ Add server</button>
            <span class="grow"></span>
            <select v-model.number="f.offTarget" style="width:auto"><option v-for="d in p.deployments" :key="d.id" :value="d.id">{{ d.server_name }}</option></select>
            <button class="btn btn-danger" @click="turnOff">Turn off load balancing</button>
          </div>
        </template>
      </div>
    </div>

    <lb-explorer v-if="lb" :project="p" />

    <div class="card" v-if="lb">
      <div class="card-head"><h3>Servers in the load balancer</h3>
        <div class="row gap-6"><span class="small muted">Drain time</span><input type="number" v-model.number="f.drain" style="width:70px;height:30px"><span class="small muted">s</span><button class="btn btn-sm" @click="saveDrain">Save</button></div></div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>Server</th><th>Visitors</th><th>Health (Switchboard)</th><th v-if="p.lb_provider === 'cloudflare'">Cloudflare sees</th><th>Weight</th><th></th></tr></thead>
        <tbody><tr v-for="d in p.deployments" :key="d.id">
          <td><a :href="'#/servers/' + d.server_id" class="strong">{{ d.server_name }}</a><div class="tiny muted mono">{{ d.server_ip }}</div></td>
          <td><span class="badge" :class="STATE[d.lb_state][0]">{{ STATE[d.lb_state][1] }}</span>
            <div v-if="d.lb_state === 'active' && d.health === 'down'" class="tiny text-red">down → taken out automatically</div></td>
          <td><health-pill :dep="d" /></td>
          <td v-if="p.lb_provider === 'cloudflare'"><span v-if="cfHealth(d) === true" class="text-green small">healthy</span><span v-else-if="cfHealth(d) === false" class="text-red small">unhealthy</span><span v-else class="muted small">—</span></td>
          <td><div class="row gap-6"><input type="number" min="1" max="100" v-model.number="weights[d.id]" style="width:62px;height:28px"><button v-if="weights[d.id] !== d.lb_weight" class="btn btn-xs" @click="setWeight(d)">Set</button></div></td>
          <td class="actions"><button v-if="d.lb_state === 'off'" class="btn btn-xs btn-primary" @click="add(d)">Add</button>
            <button v-else class="btn btn-xs" @click="drain(d)">Drain</button></td>
        </tr></tbody>
      </table></div>
      <div class="hint" style="padding:0 18px 14px">Higher weight = more visitors. "Drain" stops new visitors and lets running requests finish — use it before maintenance; "Switch traffic here" on a server card adds it and drains all the others, without downtime.</div>
      <details v-if="info && info.nginx_preview" style="padding:0 18px 14px"><summary class="small muted">nginx config on the load balancer</summary><pre class="code-block" style="max-height:280px">{{ info.nginx_preview }}</pre></details>
    </div>

    <div class="card">
      <div class="card-head"><h3>Shared database</h3><span v-if="p.shared_db" class="badge badge-green">In use</span></div>
      <div class="card-body stack" style="gap:12px">
        <template v-if="p.shared_db && info && info.db_server">
          <div class="kv">
            <div><span>Server</span><span><a :href="'#/servers/' + info.db_server.server_id">{{ info.db_server.server_name }}</a> · {{ info.db_server.engine }} on <span class="mono">{{ p.shared_db.host }}:{{ p.shared_db.port }}</span></span></div>
            <div><span>Database</span><span class="mono">{{ p.shared_db.name }} · user {{ p.shared_db.user }}</span></div>
            <div><span>Redis</span><span>{{ p.shared_db.redis ? 'sessions + cache' : 'not used' }}</span></div>
            <div><span>Allowed</span><span class="mono small">{{ info.db_server.allowed.join(', ') }}</span></div>
            <div><span>Apps connected</span><span v-if="dbCheck" class="small">
              <span v-for="s in dbCheck.servers" :key="s.deployment_id" class="badge" style="margin-right:4px" :class="{ ok: 'badge-green', wrong: 'badge-red', unknown: 'badge-gray' }[s.state]" :title="s.db ? s.server_name + ' uses ' + s.db + ' (' + s.how + ')' : s.how">{{ s.server_name }}: {{ s.state === 'ok' ? (s.own_redis ? '✓ own Redis' : '✓') : s.state === 'wrong' ? s.db : '?' }}</span>
              <span class="muted">checked <ago :at="dbCheck.at" /></span></span><span v-else class="muted small">not checked yet</span></div>
          </div>
          <div v-if="notConnected.length" class="alert alert-error"><span class="alert-icon">✖</span><span><b>{{ notConnected.map(s => s.server_name).join(', ') }} {{ notConnected.length > 1 ? 'are' : 'is' }} not using the shared database</b> — the app there connects to {{ notConnected.map(s => s.db).join(', ') }} instead of {{ p.shared_db.host }}. Its writes go to a local database that the backups here don't cover. Usually another env file wins over .env (e.g. docker-compose <span class="mono">env_file: [./.env, ../project/.env]</span>) — set DB_HOST / REDIS_HOST to {{ p.shared_db.host }} there and recreate the containers (<span class="mono">docker compose up -d --force-recreate</span>).</span></div>
          <div v-if="ownRedis.length" class="alert alert-warn"><span class="alert-icon">⚠</span><span>{{ ownRedis.map(s => s.server_name).join(', ') }} {{ ownRedis.length > 1 ? 'use' : 'uses' }} the shared database but {{ ownRedis.length > 1 ? 'their' : 'its' }} own Redis ({{ ownRedis.map(s => s.redis).join(', ') }}), so sessions and cache are not shared: people may have to log in again when traffic moves between servers. To share it, open Redis port {{ info.db_server.redis_port || 6379 }} to {{ ownRedis.length > 1 ? 'these servers' : 'this server' }} in the database server's cloud/provider firewall, then use "Check DB link".</span></div>
          <div v-if="notAllowed.length" class="alert alert-warn"><span class="alert-icon">⚠</span><span>{{ notAllowed.map(d => d.server_name + ' (' + d.server_ip + ')').join(', ') }} {{ notAllowed.length > 1 ? 'are' : 'is' }} not on the database allow-list, so {{ notAllowed.length > 1 ? 'they' : 'it' }} can't connect. Switchboard fixes this within a few minutes, or use "Re-apply allow-list".</span></div>
          <div class="row gap-8 wrap"><button class="btn btn-sm" @click="backupShared">Back up now</button>
            <button class="admin-only btn btn-sm" @click="reapplyFirewall" title="Write the firewall on the database server again with every app server of its projects">Re-apply allow-list</button>
            <button class="btn btn-sm" @click="checkDb" :disabled="checking">{{ checking ? 'Checking…' : 'Check connections' }}</button>
            <span class="hint">Backups and the backup schedule now use this database.</span></div>
        </template>
        <template v-else-if="!hasDb"><div class="small muted">This project has no database — nothing to share.</div></template>
        <template v-else>
          <div class="small">Each server has its own database now. Before several servers get visitors, the data must live in <b>one</b> place.</div>
          <div class="row gap-8 wrap" v-if="dbServers.some(x => x.status === 'ready')">
            <select v-model.number="f.moveTo" style="width:auto"><option v-for="x in dbServers.filter(x => x.status === 'ready')" :key="x.id" :value="x.id">{{ x.server_name }} ({{ x.engine }})</option></select>
            <button class="btn btn-primary" @click="moveDb">Move database there…</button>
            <span class="muted small">or</span><button class="btn" @click="setupDb">Set up another database server…</button>
          </div>
          <div v-else class="row gap-8"><button class="btn btn-primary" @click="setupDb">Set up a database server…</button><span class="muted small">Then move this project's database to it.</span></div>
        </template>
      </div>
    </div>
  </div>`,
};
