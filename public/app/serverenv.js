import { ref, computed } from '/vendor/vue.js';
import { store, http, toast, closeDialog, openDialog, confirmBox } from './lib.js';
import { Modal } from './components.js';

/**
 * Server environments: what a server is for.
 *   Production  — serves your live sites. Can't be reset or reinstalled.
 *   Staging     — test copies before going live. Live sites never auto-fail over here.
 *   Development — your playground. Same rules as staging.
 *   Flexible    — can do anything: a spare that live sites may switch or fail over to.
 */
export const ENVS = {
  production: { label: 'Production', short: 'PROD', cls: 'env-production', text: 'Serves your live sites. Protected: it can\'t be reset or reinstalled.' },
  staging: { label: 'Staging', short: 'STAGING', cls: 'env-staging', text: 'Test copies before they go live. Live sites never fail over here by themselves.' },
  development: { label: 'Development', short: 'DEV', cls: 'env-development', text: 'Your playground for building and trying things. Live sites never fail over here.' },
  flex: { label: 'Flexible', short: 'FLEX', cls: 'env-flex', text: 'A spare that can be anything — live sites may switch or fail over to it.' },
};
export const ENV_ORDER = ['production', 'flex', 'staging', 'development'];
export const envOf = (env) => ENVS[env] || ENVS.flex;
export const servesProduction = (env) => env !== 'staging' && env !== 'development';

export const EnvBadge = {
  props: { env: String, long: Boolean },
  setup(props) {
    const e = computed(() => envOf(props.env));
    return { e };
  },
  template: `<span class="badge env-badge" :class="e.cls" :title="e.label + ' — ' + e.text">{{ long ? e.label : e.short }}</span>`,
};

/** Saves an environment change; asks first when projects are affected. Returns true when saved. */
export async function setServerEnv(server, env) {
  try {
    let r = await http.put(`/servers/${server.id}/env`, { env });
    if (r.needs_confirm) {
      const ok = await confirmBox({
        title: `Make ${server.name} ${envOf(env).label}?`,
        message: `${r.impact.join('\n\n')}`,
        confirmText: `Make it ${envOf(env).label}`,
        danger: env !== 'production',
      });
      if (!ok) return false;
      r = await http.put(`/servers/${server.id}/env`, { env, confirm: true });
    }
    toast(`${server.name} is now ${envOf(env).label}`, 'success');
    store.live++;
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}

/** Server page: "Environment ▾" picker + "Swap with another server…". */
export const EnvPicker = {
  props: { server: Object },
  emits: ['changed'],
  components: { EnvBadge },
  setup(props, { emit }) {
    const pick = async (env) => {
      if (env !== props.server.env && (await setServerEnv(props.server, env))) emit('changed');
    };
    const swap = () => openDialog('server-env-swap', { server: props.server, onDone: () => emit('changed') });
    return { ENVS, ENV_ORDER, pick, swap };
  },
  template: `
  <div class="menu-env">
    <div class="menu-env-label">Environment</div>
    <button v-for="k in ENV_ORDER" :key="k" class="menu-item env-item" :class="{ on: server.env === k }" @click="pick(k)">
      <span class="badge env-badge" :class="ENVS[k].cls">{{ ENVS[k].short }}</span>
      <span class="env-item-text"><b>{{ ENVS[k].label }}</b><span class="tiny muted">{{ ENVS[k].text }}</span></span>
      <span v-if="server.env === k" class="env-check">✓</span>
    </button>
    <div class="menu-sep"></div>
    <button class="menu-item" @click="swap">⇄ Swap environment with another server…</button>
  </div>`,
};

/**
 * Swap the environments of two servers — e.g. "staging A becomes production, production B becomes staging".
 * Only the labels change. Afterwards it lists live sites still on the server that is no longer production,
 * each with a button to switch its traffic.
 */
export const SwapEnvDialog = {
  props: { server: Object, onDone: Function },
  components: { Modal, EnvBadge },
  setup(props) {
    const a = props.server;
    const others = computed(() => (store.overview?.servers || []).filter((s) => s.id !== a.id && (s.env || 'flex') !== (a.env || 'flex')));
    const b = ref(others.value[0]?.id || null);
    const target = computed(() => others.value.find((s) => s.id === b.value));
    const busy = ref(false);
    const done = ref(null);
    async function submit(confirm = false) {
      busy.value = true;
      try {
        const r = await http.post('/servers/swap-env', { a: a.id, b: b.value, confirm });
        if (r.needs_confirm) {
          const ok = await confirmBox({ title: 'Swap anyway?', message: r.impact.join('\n\n'), confirmText: 'Swap' });
          if (ok) return submit(true);
          return;
        }
        store.live++;
        props.onDone?.();
        if (r.to_switch?.length) done.value = r.to_switch;
        else {
          toast(`Swapped: ${a.name} is now ${envOf(target.value.env).label}, ${target.value.name} is now ${envOf(a.env).label}`, 'success');
          closeDialog();
        }
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        busy.value = false;
      }
    }
    // Opens the normal Switch dialog (with its copy-the-database options) for that project.
    async function switchNow(x) {
      try {
        const p = await http.get(`/projects/${x.project_id}`);
        location.hash = `#/projects/${x.project_id}`;
        openDialog('switch', { project: p, target: x.to_deployment });
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    return { a, others, b, target, busy, done, submit, switchNow, closeDialog, envOf };
  },
  template: `
  <modal :title="'Swap environment — ' + a.name" size="md" @close="closeDialog">
    <div v-if="done" class="form">
      <div class="alert alert-warn"><span class="alert-icon">⚠</span><span>Environments swapped. These live sites still run on a server that is no longer production — move their traffic when you are ready:</span></div>
      <div v-for="x in done" :key="x.project_id" class="row between gap-8 env-switch-row">
        <span><b>{{ x.project_name }}</b> <span class="muted">live on {{ x.from }}</span></span>
        <button v-if="x.to_deployment" class="btn btn-sm btn-primary" @click="switchNow(x)">Switch to {{ x.to }}…</button>
        <span v-else class="small muted">not set up on a production server yet</span>
      </div>
    </div>
    <div v-else class="form">
      <p class="muted small">Only the labels change — no traffic is moved and nothing on the servers is touched. Use it when a tested staging server should become production and the old production server becomes the new staging.</p>
      <div v-if="!others.length" class="muted">No other server has a different environment. Set one on its server page first.</div>
      <template v-else>
        <div class="field"><label>Swap with</label>
          <select v-model="b"><option v-for="s in others" :key="s.id" :value="s.id">{{ s.name }} ({{ envOf(s.env).label }})</option></select>
        </div>
        <div v-if="target" class="flow">
          <div class="flow-box"><div class="strong">{{ a.name }}</div><div class="row gap-8 mt-8"><env-badge :env="a.env" long /> → <env-badge :env="target.env" long /></div></div>
          <div class="flow-arrow">⇄</div>
          <div class="flow-box"><div class="strong">{{ target.name }}</div><div class="row gap-8 mt-8"><env-badge :env="target.env" long /> → <env-badge :env="a.env" long /></div></div>
        </div>
      </template>
    </div>
    <template #footer>
      <button class="btn btn-ghost" @click="closeDialog">{{ done ? 'Close' : 'Cancel' }}</button>
      <button v-if="!done" class="btn btn-primary" :disabled="busy || !target" @click="submit(false)">Swap</button>
    </template>
  </modal>`,
};
