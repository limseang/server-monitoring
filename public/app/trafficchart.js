import { ref, computed } from '/vendor/vue.js';

/* ------------------------------------------------------------------ stacked bar chart */
const CLASSES = [
  { k: 's2', label: '2xx OK', color: 'var(--green)' },
  { k: 's3', label: '3xx redirect', color: 'var(--blue)' },
  { k: 's4', label: '4xx client error', color: 'var(--amber)' },
  { k: 's5', label: '5xx server error', color: 'var(--red)' },
];

const niceMax = (v) => {
  if (v <= 5) return 5;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= v);
};

export const TrafficChart = {
  // classes: what each bar is stacked by (default: status class); e.g. one per backend server
  props: { series: Array, perBar: Number, classes: Array },
  setup(props) {
    const cls = computed(() => props.classes || CLASSES);
    const W = 900;
    const H = 220;
    const PAD = { l: 44, r: 8, t: 10, b: 24 };
    const hover = ref(null);
    const max = computed(() => niceMax(Math.max(1, ...(props.series || []).map((b) => b.req))));
    const bw = computed(() => (W - PAD.l - PAD.r) / Math.max(1, props.series?.length || 1));
    const y = (v) => PAD.t + (H - PAD.t - PAD.b) * (1 - v / max.value);
    const bars = computed(() =>
      (props.series || []).map((b, i) => {
        let acc = 0;
        const segs = [];
        for (const c of cls.value) {
          const v = b[c.k];
          if (!v) continue;
          const y0 = y(acc);
          const y1 = y(acc + v);
          acc += v;
          // 2px surface gap between stacked segments
          const h = Math.max(1, y0 - y1 - (segs.length ? 2 : 0));
          segs.push({ color: c.color, y: y1, h });
        }
        return { i, x: PAD.l + i * bw.value + Math.min(1.5, bw.value * 0.15), w: Math.max(1, bw.value - Math.min(3, bw.value * 0.3)), segs, b };
      }),
    );
    const ticks = computed(() => [0, 0.5, 1].map((f) => ({ v: Math.round(max.value * f), y: y(max.value * f) })));
    const labels = computed(() => {
      const s = props.series || [];
      if (!s.length) return [];
      const step = Math.max(1, Math.floor(s.length / 6));
      return s.map((b, i) => ({ i, b })).filter((x) => x.i % step === 0).map((x) => ({ x: PAD.l + x.i * bw.value + bw.value / 2, t: new Date(x.b.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }));
    });
    const per = computed(() => (props.perBar >= 1 ? `${props.perBar} min` : 'minute'));
    return { W, H, PAD, hover, bars, ticks, labels, bw, CLASSES: cls, per };
  },
  template: `
  <div class="tchart">
    <div class="tchart-legend"><span v-for="c in CLASSES" :key="c.k"><i :style="{ background: c.color }"></i>{{ c.label }}</span></div>
    <div class="tchart-wrap" @mouseleave="hover = null">
      <svg :viewBox="'0 0 ' + W + ' ' + H" preserveAspectRatio="none" class="tchart-svg tchart-bars" role="img" aria-label="Requests per time slot, stacked by response status">
        <g v-for="t in ticks" :key="t.v"><line :x1="PAD.l" :x2="W - PAD.r" :y1="t.y" :y2="t.y" class="tchart-grid" /></g>
        <g v-for="bar in bars" :key="bar.b.t" @mouseenter="hover = bar">
          <rect :x="PAD.l + bar.i * bw" :y="PAD.t" :width="bw" :height="H - PAD.t - PAD.b" fill="transparent" />
          <rect v-for="(s, j) in bar.segs" :key="j" class="tbar" :x="bar.x" :y="s.y" :width="bar.w" :height="s.h" :fill="s.color" rx="1.5" :opacity="hover && hover.i !== bar.i ? 0.45 : 1" />
        </g>
      </svg>
      <div class="tchart-y"><span v-for="t in ticks" :key="t.v" :style="{ top: (t.y / H * 100) + '%' }">{{ t.v }}</span></div>
      <div class="tchart-x"><span v-for="l in labels" :key="l.x" :style="{ left: (l.x / W * 100) + '%' }">{{ l.t }}</span></div>
      <div v-if="hover" class="tchart-tip" :style="{ left: Math.min(85, Math.max(8, (hover.x / W) * 100)) + '%' }">
        <b>{{ new Date(hover.b.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }}</b> · {{ per }}
        <div class="tchart-tip-row"><span>Requests</span><b>{{ hover.b.req }}</b></div>
        <div v-for="c in CLASSES" :key="c.k" class="tchart-tip-row"><span><i :style="{ background: c.color }"></i>{{ c.label }}</span><b>{{ hover.b[c.k] }}</b></div>
      </div>
    </div>
  </div>`,
};
