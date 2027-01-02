

function seqOrder(steps, lo, hi, order) {
    const n = steps.length; lo = Math.max(0, Math.min(n - 1, lo | 0)); hi = Math.max(lo, Math.min(n - 1, hi ?? n - 1));
    const idx = []; for (let i = lo; i <= hi; i++) idx.push(i);
    if (order === "rev") return idx.reverse();
    if (order === "bounce") return idx.length < 3 ? idx : idx.concat(idx.slice(1, -1).reverse());
    if (order === "up" || order === "down") {
        const on = idx.filter((i) => steps[i].on); if (!on.length) return idx;
        on.sort((a, b) => (steps[a].note - steps[b].note) || a - b); return order === "down" ? on.reverse() : on;
    }
    return idx;
}

class Bonko extends AudioWorkletProcessor {
    constructor() {
        super();
        this.seq = null; this.seqT = 0; this.seqStep = -1; this.seqPos = -1; this.held = -1; this.offIn = 0;           this.queue = []; this.playing = 0; this.bpm = 120; this.step = -1; this.blocks = 0;
        this.port.onmessage = (e) => this.message(e.data);
    }
    put(ptr, s) {
        const m = new Uint8Array(this.x.memory.buffer);
        for (let i = 0; i < s.length; i++) m[ptr + i] = s.charCodeAt(i) & 127;
        m[ptr + s.length] = 0;
    }
    set(k, v) { this.put(this.x.web_key(), k); this.put(this.x.web_val(), v); this.x.web_set(); }
    get(k) {
        this.put(this.x.web_key(), k);
        const n = this.x.web_get(), m = new Uint8Array(this.x.memory.buffer, this.x.web_got(), n);
        return String.fromCharCode(...m);
    }
    async load(wasm, state) {
        const clock_time_get = (_id, _precision, ptr) => {
            new DataView(this.x.memory.buffer).setBigUint64(ptr, BigInt(Math.round(currentTime * 1e9)), true); return 0;
        };
        const r = await WebAssembly.instantiate(wasm, { wasi_snapshot_preview1: { clock_time_get } });           this.x = (r.instance || r).exports;
        if (this.stage === 1) { this.port.postMessage({ staged: 1 }); return; }           this.x._initialize?.();
        if (!this.x.web_init()) throw new Error("the synth didn't start");
                this.state = state;
        if (this.stage === 2) { this.port.postMessage({ staged: 2 }); return; }
        const run = (n) => { for (let i = 0; i < n; i++) this.x.web_render(128, 120, 0); };
        this.set("state", state); run(2); this.set("df_strike", "0 1"); run(200); this.x.web_kill(); run(180);
        this.set("state", state);
        for (const d of this.queue.splice(0)) this.message(d);
        this.ready = true;
        this.port.postMessage({ ready: 1 });
    }
    message(d) {
        if (d.stage) this.stage = d.stage;
        if (d.wasm) { this.load(d.wasm, d.state).catch((e) => this.port.postMessage({ error: String(e.message || e) })); return; }
        if (d.ping !== undefined) { this.port.postMessage({ pong: d.ping }); return; }           this.quietS = 0; this.quietSent = false;           if (!this.ready) { this.queue.push(d); return; }
        if (d.kill) {               this.x.web_kill();
            if (this.held >= 0) { this.x.web_midi(0x80, this.held, 0); this.held = -1; }
            if (this.seq) { this.seq = { ...this.seq, on: false }; this.port.postMessage({ step: -1 }); }
        }
        if (d.midi) this.x.web_midi(d.midi[0], d.midi[1] | 0, d.midi[2] | 0);           for (const [k, v] of d.set || []) this.set(k, v);
        if (d.seq !== undefined) {               const was = this.seq && this.seq.on; this.seq = d.seq;
            if (d.seq && d.seq.on && !was) { this.seqT = 0; this.seqStep = -1; this.seqPos = -1; }
            if ((!d.seq || !d.seq.on) && this.held >= 0) { this.x.web_midi(0x80, this.held, 0); this.held = -1; }
            if (!d.seq || !d.seq.on) this.port.postMessage({ step: -1 });
        }
        if (d.bpm) { this.follow = null; this.playing = d.play ? 1 : 0; this.bpm = d.bpm; }
    }
    process(_in, [out]) {
        if (!this.ready) return true;
        const n = out[0].length;
        if (this.seq && this.seq.on && this.seq.steps.length) {               const q = this.seq, each = sampleRate * 60 / q.bpm / 4;
            if (this.seqT <= 0) {
                const list = seqOrder(q.steps, q.lo ?? 0, q.hi ?? q.steps.length - 1, q.order);
                if (q.order === "rand") { let r = list[Math.floor(Math.random() * list.length)]; if (list.length > 1 && r === this.seqStep) r = list[(list.indexOf(r) + 1) % list.length]; this.seqStep = r; }                   else { this.seqPos = (this.seqPos + 1) % list.length; this.seqStep = list[this.seqPos]; }
                const s = q.steps[this.seqStep];
                if (this.held >= 0) { this.x.web_midi(0x80, this.held, 0); this.held = -1; }
                if (s.on) { this.x.web_midi(0x90, s.note, s.vel); this.held = s.note; this.offIn = each * q.gate; }
                this.seqT += each; this.port.postMessage({ step: this.seqStep });
            }
            this.seqT -= n;
            if (this.held >= 0 && (this.offIn -= n) <= 0) { this.x.web_midi(0x80, this.held, 0); this.held = -1; }
        }
        const now = globalThis.performance && performance.now ? () => performance.now() : () => Date.now(), t0 = now();
        this.x.web_render(n, this.bpm, this.playing);
        this.busy = (this.busy || 0) + now() - t0;           if (this.blocks % 8 === 0) { const g = +this.get("df_stg"); if (g !== this.stg) { this.stg = g; this.port.postMessage({ stg: g }); } }           if (++this.blocks % 172 === 0) { this.port.postMessage({ load: this.busy / (172 * n / sampleRate * 1000) }); this.busy = 0; }
        const b = new Float32Array(this.x.memory.buffer, this.x.web_out(), 2 * n);
        let pk = 0;
        for (let i = 0; i < n; i++) { const l = b[2 * i], r = b[2 * i + 1]; out[0][i] = l; if (out[1]) out[1][i] = r; pk = Math.max(pk, Math.abs(l), Math.abs(r)); }
                if (pk < 1e-4 && !(this.seq && this.seq.on)) this.quietS = (this.quietS || 0) + n; else { this.quietS = 0; this.quietSent = false; }
        if (this.quietS > 3 * sampleRate && !this.quietSent) { this.quietSent = true; this.port.postMessage({ quiet: 1 }); }
        return true;
    }
}
registerProcessor("bonko", Bonko);
