import { ref, computed, onMounted } from '/vendor/vue.js';
import { http, closeDialog, openDialog, fmtDate } from './lib.js';
import { Modal } from './components.js';

// Tables Laravel (and most apps) rewrite all the time — a difference here is normal, not missing data.
const BUSY = /^(sessions|cache|cache_locks|jobs|job_batches|failed_jobs|telescope_.*|pulse_.*|personal_access_tokens|password_reset_tokens|activity_log|notifications)$/;

/* ======================================================================= COMPARE DATABASE WITH LIVE */
export const DbCompareDialog = {
  props: { project: Object, target: Number },
  components: { Modal },
  setup(props) {
    const p = props.project;
    const live = p.deployments.find((d) => d.is_active);
    const standby = p.deployments.find((d) => d.id === props.target);
    const r = ref(null);
    const err = ref('');
    const busy = ref(false);
    const showAll = ref(false);
    async function load() {
      busy.value = true;
      err.value = '';
      try {
        const x = await http.get(`/projects/${p.id}/db/compare?target=${props.target}`);
        if (x.ok) r.value = x;
        else err.value = x.error;
      } catch (e) {
        err.value = e.message;
      } finally {
        busy.value = false;
      }
    }
    onMounted(load);
    const busyTable = (t) => BUSY.test(t.name);
    // Differences that matter: real data tables that are behind / missing / changed.
    const real = computed(() => (r.value?.tables || []).filter((t) => t.state !== 'same' && !busyTable(t)));
    const rows = computed(() => (showAll.value ? r.value?.tables || [] : (r.value?.tables || []).filter((t) => t.state !== 'same')));
    const verdict = computed(() => {
      const s = r.value?.summary;
      if (!s) return null;
      if (s.identical) return { cls: 'alert-success', icon: '✓', text: `Same as live — all ${s.tables} tables have the same rows and latest changes.` };
      if (!real.value.length) return { cls: 'alert-success', icon: '✓', text: `Same as live for your data. Only busy system tables (sessions, cache, jobs…) differ, which is normal.` };
      const behind = s.rows_live - s.rows_standby;
      return {
        cls: 'alert-warn',
        icon: '⚠',
        text: `Not the same: ${real.value.length} table(s) differ${behind > 0 ? `, ${standby.server_name} has ${behind.toLocaleString()} fewer rows` : behind < 0 ? `, ${standby.server_name} has ${(-behind).toLocaleString()} more rows` : ''}.`,
      };
    });
    const stateLabel = { same: 'same', differs: 'different', only_live: 'missing on standby', only_standby: 'only on standby' };
    const stateCls = { same: 'muted', differs: 'text-amber', only_live: 'text-red', only_standby: 'text-amber' };
    const copy = () => openDialog('sync', { project: p, source: live?.id, target: props.target });
    const n = (x) => (x == null ? '—' : x.toLocaleString());
    return { p, live, standby, r, err, busy, showAll, rows, real, verdict, stateLabel, stateCls, busyTable, load, copy, n, fmtDate, closeDialog };
  },
  template: `
  <modal :title="'Compare database — ' + (standby ? standby.server_name : '') + ' vs live'" size="lg" @close="closeDialog">
    <div class="form">
      <p class="muted small">Counts every row in every table on <b>{{ live ? live.server_name : 'live' }}</b> (live) and <b>{{ standby ? standby.server_name : '' }}</b>, and compares the newest <code>updated_at</code>/<code>created_at</code> and highest <code>id</code>. Read-only — nothing is changed.</p>
      <div v-if="busy" class="muted">Counting rows on both servers… (big databases can take a minute)</div>
      <div v-else-if="err" class="alert alert-error"><span class="alert-icon">⚠</span><span>{{ err }}</span></div>
      <template v-else-if="r">
        <div class="alert" :class="verdict.cls"><span class="alert-icon">{{ verdict.icon }}</span><span>{{ verdict.text }}</span></div>
        <div class="kv">
          <div><span>Tables</span><span>{{ r.summary.tables }} · {{ r.summary.same }} same · {{ r.summary.differs }} different{{ r.summary.only_live ? ' · ' + r.summary.only_live + ' missing on standby' : '' }}{{ r.summary.only_standby ? ' · ' + r.summary.only_standby + ' only on standby' : '' }}</span></div>
          <div><span>Rows</span><span>live {{ n(r.summary.rows_live) }} · {{ r.standby.server_name }} {{ n(r.summary.rows_standby) }}</span></div>
          <div><span>Newest change</span><span>live {{ r.summary.newest_live || '—' }} · {{ r.standby.server_name }} {{ r.summary.newest_standby || '—' }}</span></div>
          <div v-if="r.standby.data_note"><span>Last copy</span><span>{{ r.standby.data_note }}{{ r.standby.data_at ? ' · ' + fmtDate(r.standby.data_at) : '' }}</span></div>
        </div>
        <div class="row between">
          <div class="label">{{ showAll ? 'All tables' : 'Tables that differ' }}</div>
          <label class="check small"><input type="checkbox" v-model="showAll"><span>Show all tables</span></label>
        </div>
        <div class="table-wrap" style="max-height:340px;overflow:auto">
          <table class="table small">
            <thead><tr><th>Table</th><th>State</th><th class="num">Live rows</th><th class="num">Standby rows</th><th class="num">Diff</th><th>Newest on live</th><th>Newest on standby</th></tr></thead>
            <tbody>
              <tr v-for="t in rows" :key="t.name">
                <td class="mono">{{ t.name }}<span v-if="busyTable(t)" class="tiny muted"> · changes all the time</span></td>
                <td :class="stateCls[t.state]">{{ stateLabel[t.state] }}</td>
                <td class="num">{{ t.live ? n(t.live.rows) : '—' }}</td>
                <td class="num">{{ t.standby ? n(t.standby.rows) : '—' }}</td>
                <td class="num" :class="t.diff ? 'text-amber' : 'muted'">{{ t.diff > 0 ? '+' : '' }}{{ t.diff ? n(t.diff) : '0' }}</td>
                <td class="mono tiny">{{ t.live && t.live.newest || '—' }}</td>
                <td class="mono tiny">{{ t.standby && t.standby.newest || '—' }}</td>
              </tr>
              <tr v-if="!rows.length"><td colspan="7" class="muted">No differences.</td></tr>
            </tbody>
          </table>
        </div>
        <p class="tiny muted">The live site keeps writing while this runs, so a few rows of difference in busy tables right after a copy is normal.</p>
      </template>
    </div>
    <template #footer>
      <button class="btn btn-ghost" @click="closeDialog">Close</button>
      <button class="btn" @click="load" :disabled="busy">Compare again</button>
      <button class="admin-only btn btn-primary" @click="copy" :disabled="busy">Copy live → {{ standby ? standby.server_name : '' }}…</button>
    </template>
  </modal>`,
};
