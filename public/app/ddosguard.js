import { ref, computed, watch, onMounted } from '/vendor/vue.js';
import { store, http, toast, confirmBox, runJob, fmtDate, openDialog, closeDialog, showJob } from './lib.js';
import { Modal } from './components.js';

/* ------------------------------------------------------------------ flood protection (server → Traffic) */
const TIMES = [[60, '1 hour'], [1440, '24 hours'], [10080, '7 days'], [0, 'until I unblock it']];

export const ProtectionCard = {
  props: { server: Object },
  setup(props, { expose }) {
    const p = ref(null);
    const busy = ref(false);
    const minutes = ref(60);
    const ip = ref('');
    const base = `/servers/${props.server.id}/protection`;
    async function load() {
      try {
        p.value = await http.get(base);
      } catch (e) {
        toast(e.message, 'error');
      }
    }
    onMounted(load);
    watch(() => store.live, load);
    async function act(fn, done) {
      busy.value = true;
      try {
        const r = await fn();
        for (const e of r?.errors || []) toast(e, 'error');
        toast(done, 'success');
        return true;
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        busy.value = false;
        load();
      }
    }
    const zoneNames = computed(() => (p.value?.zones || []).map((z) => z.name).join(', '));
    const timeText = () => TIMES.find((t) => t[0] === minutes.value)[1];
    async function block(addr) {
      const a = String(addr || '').trim();
      if (!a) return;
      const ok = await confirmBox({
        title: `Block ${a}?`,
        message: `Cloudflare refuses every request from ${a} to all sites in ${zoneNames.value || 'the linked zones'} (${timeText()}).\n\nPeople on one mobile network or office can share an IP: they are blocked together.`,
        confirmText: 'Block',
        danger: true,
      });
      if (ok && (await act(() => http.post(`${base}/block`, { ip: a, minutes: minutes.value }), `${a} is blocked`))) ip.value = '';
    }
    const remove = (s) => act(() => http.del(`/shields/${s.id}`), s.kind === 'ip' ? `${s.target} unblocked` : 'Under Attack mode is off');
    async function attack(z) {
      const ok = await confirmBox({
        title: `Under Attack mode for ${z.name}?`,
        message: `For 1 hour every visitor of every site in ${z.name} first gets a browser check from Cloudflare (a few seconds).\n\nMobile apps, APIs, payment callbacks and webhooks can't pass that check: they stop working while it is on. Use it only when the site is going down anyway.`,
        confirmText: 'Turn on for 1 hour',
        danger: true,
      });
      if (ok) act(() => http.post(`${base}/attack-mode`, { zone_id: z.zone_id, minutes: 60 }), 'Under Attack mode is on');
    }
    async function realIp(remove) {
      const ok = await confirmBox({
        title: remove ? 'Turn off real visitor IPs?' : 'Turn on real visitor IPs?',
        message: remove
          ? 'nginx goes back to logging Cloudflare\'s addresses. Attackers can\'t be told apart any more.'
          : `A small file is added to nginx on ${props.server.name}, so logs and apps get the visitor's address instead of Cloudflare's. If nginx has a list that checks for Cloudflare's addresses (geo), it is adjusted so it keeps working. nginx is tested first and reloaded without interrupting visitors; if the test fails nothing changes.`,
        confirmText: remove ? 'Turn off' : 'Turn on',
        danger: remove,
      });
      if (ok) runJob(http.post(`${base}/real-ip`, { remove }));
    }
    const webGuard = () => openDialog('web-guard', { server: props.server });
    async function webGuardOff() {
      const ok = await confirmBox({ title: 'Open the web ports for everyone?', message: `Anyone who knows the IP of ${props.server.name} can reach its websites directly again, around Cloudflare and its blocks.`, confirmText: 'Open for everyone', danger: true });
      if (ok) runJob(http.post(`${base}/web-guard`, { remove: true }));
    }
    const attackOn = (z) => p.value.attack.find((a) => a.target === z.zone_id);
    expose({ block });
    return { p, busy, minutes, ip, TIMES, block, remove, attack, attackOn, realIp, webGuard, webGuardOff, fmtDate };
  },
  template: `
  <div class="card" v-if="p">
    <div class="card-head"><div><h3>Protection</h3><div class="hint">Against one visitor, or many, flooding the server with requests.</div></div></div>
    <div class="card-body stack">
      <div class="row between wrap gap-8">
        <span class="small"><b>Real visitor IPs</b> <span class="badge" :class="p.real_ip ? 'badge-green' : 'badge-amber'">{{ p.real_ip ? 'on' : 'off' }}</span><br><span class="hint">{{ p.real_ip ? 'nginx logs who really visits, also behind Cloudflare.' : 'Behind Cloudflare, nginx only sees Cloudflare\\'s addresses. Turn this on first, or an attacker can\\'t be seen.' }}</span></span>
        <button v-if="p.real_ip" class="admin-only btn btn-sm btn-ghost" @click="realIp(true)">Turn off</button>
        <button v-else class="admin-only btn btn-sm btn-primary" @click="realIp(false)">Turn on</button>
      </div>
      <div class="row between wrap gap-8">
        <span class="small"><b>Only allow Cloudflare</b> <span class="badge" :class="p.web_guard ? 'badge-green' : 'badge-amber'">{{ p.web_guard ? 'on' : 'off' }}</span><br><span class="hint">{{ p.web_guard ? 'Web traffic that does not come through Cloudflare is refused.' : 'Now anyone who knows this server\\'s IP can go around Cloudflare and its blocks.' }}</span></span>
        <button v-if="p.web_guard" class="admin-only btn btn-sm btn-ghost" @click="webGuardOff">Turn off</button>
        <button v-else class="admin-only btn btn-sm btn-primary" @click="webGuard">Check and turn on…</button>
      </div>
      <div class="row between wrap gap-8">
        <span class="small"><b>Automatic blocking</b> <span class="badge" :class="p.auto.on ? 'badge-green' : 'badge-gray'">{{ p.auto.on ? 'on' : 'off' }}</span><br><span class="hint">{{ p.auto.on ? 'An IP with' : 'When on, an IP with' }} {{ p.auto.requests.toLocaleString() }}+ requests in 5 minutes is blocked for {{ p.auto.minutes }} minutes.</span></span>
        <a class="admin-only btn btn-sm btn-ghost" href="#/settings">Settings → Monitoring</a>
      </div>
      <div v-if="!p.has_token || !p.zones.length" class="alert alert-info"><span class="alert-icon">ℹ</span><span>Blocking happens in Cloudflare: {{ !p.has_token ? 'connect Cloudflare in Settings first.' : 'link the DNS records of a project on this server first (project → Settings).' }}</span></div>
      <template v-else>
        <div class="admin-only row gap-8 wrap">
          <input v-model="ip" class="code" placeholder="IP address to block" style="max-width:240px" @keydown.enter="block(ip)">
          <select v-model.number="minutes" style="max-width:170px" aria-label="Block for"><option v-for="t in TIMES" :key="t[0]" :value="t[0]">{{ t[1] }}</option></select>
          <button class="btn btn-sm btn-danger" :disabled="busy || !ip.trim()" @click="block(ip)">Block</button>
        </div>
        <div v-for="b in p.blocked" :key="b.id" class="row between wrap gap-8">
          <span class="small"><span class="badge badge-red">blocked</span> <span class="mono">{{ b.target }}</span> <span class="muted">in {{ b.zones.map(z => z.name).join(', ') }} · {{ b.expires_at ? 'until ' + fmtDate(b.expires_at) : 'no end' }} · {{ b.user || 'automatic' }}</span><span v-if="b.error" class="text-amber"><br>{{ b.error }}</span></span>
          <button class="admin-only btn btn-xs" :disabled="busy" @click="remove(b)">Unblock</button>
        </div>
        <div v-for="z in p.zones" :key="z.zone_id" class="row between wrap gap-8">
          <span class="small"><b>Under Attack mode</b> · {{ z.name }} <span class="badge" :class="attackOn(z) ? 'badge-red' : 'badge-gray'">{{ attackOn(z) ? 'on' : 'off' }}</span><br><span class="hint">{{ attackOn(z) ? (attackOn(z).expires_at ? 'Ends by itself ' + fmtDate(attackOn(z).expires_at) + '.' : 'On until you turn it off.') : 'Last resort for a flood from many IPs. Stops mobile apps and APIs while it is on.' }}</span><span v-if="attackOn(z)?.error" class="text-amber small"><br>{{ attackOn(z).error }}</span></span>
          <button v-if="attackOn(z)" class="admin-only btn btn-sm" :disabled="busy" @click="remove(attackOn(z))">Turn off</button>
          <button v-else class="admin-only btn btn-sm btn-danger" :disabled="busy" @click="attack(z)">Turn on…</button>
        </div>
      </template>
    </div>
  </div>`,
};

/* ------------------------------------------------------------------ only allow Cloudflare: checks, then the job */
export const WebGuardDialog = {
  props: { server: Object },
  components: { Modal },
  setup(props) {
    const s = props.server;
    const plan = ref(null);
    const error = ref('');
    const busy = ref(false);
    const seen = ref(false);
    async function check() {
      plan.value = null;
      error.value = '';
      seen.value = false;
      try {
        const r = await http.post(`/servers/${s.id}/protection/web-guard/preview`);
        if (r.ok) plan.value = r.plan;
        else error.value = r.error;
      } catch (e) {
        error.value = e.message;
      }
    }
    onMounted(check);
    const ready = computed(() => plan.value && !plan.value.stop.length && (!plan.value.warn.length || seen.value));
    async function run() {
      busy.value = true;
      try {
        const r = await http.post(`/servers/${s.id}/protection/web-guard`, {});
        closeDialog();
        showJob(r.job.id);
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        busy.value = false;
      }
    }
    return { s, plan, error, busy, seen, ready, check, run, closeDialog };
  },
  template: `
  <modal :title="'Only allow Cloudflare — ' + s.name" size="md" @close="closeDialog">
    <div class="form">
      <div class="small">The firewall on {{ s.name }} will take web traffic (ports 80 and 443) only from Cloudflare, your own servers, private networks and Switchboard. SSH and all other ports stay as they are.</div>
      <div v-if="error" class="result err">✖ {{ error }}</div>
      <div v-else-if="!plan" class="muted"><span class="spinner"></span> Checking the sites on {{ s.name }}…</div>
      <template v-else>
        <div v-for="t in plan.stop" :key="t" class="alert alert-error"><span class="alert-icon">✖</span><span>{{ t }}</span></div>
        <div v-for="t in plan.warn" :key="t" class="alert alert-warn"><span class="alert-icon">⚠</span><span>{{ t }}</span></div>
        <div v-if="plan.proxied.length" class="small">✔ Through Cloudflare: <span class="mono">{{ plan.proxied.join(', ') }}</span></div>
        <div v-if="plan.db.length" class="small">✔ Database, not a website (keep the grey cloud): <span class="mono">{{ plan.db.join(', ') }}</span></div>
        <div v-if="!plan.stop.length" class="hint">Switchboard opens the sites before and after. If one stops answering, the change is undone. The server also undoes it by itself after 3 minutes if Switchboard loses contact.</div>
        <label v-if="!plan.stop.length && plan.warn.length" class="check"><input type="checkbox" v-model="seen"><span class="check-text">I checked the warnings above</span></label>
      </template>
    </div>
    <template #footer>
      <button class="btn btn-ghost" :disabled="!plan && !error" @click="check">Check again</button>
      <span class="grow"></span>
      <button class="btn btn-ghost" @click="closeDialog">Cancel</button>
      <button class="btn btn-primary" :disabled="busy || !ready" @click="run">Turn on</button>
    </template>
  </modal>`,
};
