// 効果音（Web Audio）
// 空中で描くと手応えがないので、描き始め／終わりのクリック音と、描画中の音で補う。
// ループシーケンサーの楽器の音色もここで作る。

const PENTA = [0, 2, 4, 7, 9];
// 段（0=下）→ 周波数。描画音とシーケンサーで同じ音階を使う
export const rowFreq = (row, base = 220) =>
  base * Math.pow(2, (Math.floor(row / 5) * 12 + PENTA[row % 5]) / 12);

export class Sfx {
  constructor() { this.ctx = null; this.mode = "full"; this.volume = 0.5; this.scale = true; this.seqVolume = 0.7; }

  // ブラウザの自動再生制限のため、ユーザー操作（ボタン押下）の中で呼ぶ
  init() {
    if (this.ctx) return;
    try {
      const c = (this.ctx = new AudioContext());
      // 全体にコンプレッサーをかけて、音が重なっても割れないようにする
      this.comp = c.createDynamicsCompressor();
      this.comp.threshold.value = -14; this.comp.ratio.value = 6;
      this.comp.connect(c.destination);
      this.master = c.createGain(); this.master.connect(this.comp);
      this.seqBus = c.createGain(); this.seqBus.gain.value = this.seqVolume; this.seqBus.connect(this.comp);
      // 描画音：三角波 → ローパス
      this.osc = c.createOscillator(); this.osc.type = "triangle";
      this.filt = c.createBiquadFilter(); this.filt.type = "lowpass"; this.filt.frequency.value = 1500;
      this.vg = c.createGain(); this.vg.gain.value = 0;
      this.osc.connect(this.filt).connect(this.vg).connect(this.master); this.osc.start();
      // 消しゴム音：ノイズ → バンドパス（「シャッ」という擦れる音）
      this.noiseBuf = c.createBuffer(1, c.sampleRate * 2, c.sampleRate);
      const d = this.noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      this.noise = c.createBufferSource(); this.noise.buffer = this.noiseBuf; this.noise.loop = true;
      this.nf = c.createBiquadFilter(); this.nf.type = "bandpass"; this.nf.frequency.value = 2200; this.nf.Q.value = 0.7;
      this.ng = c.createGain(); this.ng.gain.value = 0;
      this.noise.connect(this.nf).connect(this.ng).connect(this.master); this.noise.start();
    } catch (e) { console.warn("audio unavailable", e); this.ctx = null; }
  }

  get on() { return this.ctx && this.mode !== "off"; }
  setSeqVolume(v) { this.seqVolume = v; if (this.seqBus) this.seqBus.gain.value = v; }

  blip(f0, f1, dur, gain, type = "sine") {
    if (!this.on) return;
    const c = this.ctx, t = c.currentTime;
    const o = c.createOscillator(), e = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    e.gain.setValueAtTime(0, t);
    e.gain.linearRampToValueAtTime(gain * this.volume, t + 0.004);
    e.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(e).connect(this.master);
    o.start(t); o.stop(t + dur + 0.02);
  }
  penDown() { this.blip(1500, 700, 0.07, 0.35); }
  penUp() { this.blip(620, 420, 0.06, 0.18); }
  eraseDown() { this.blip(320, 140, 0.09, 0.3, "triangle"); }
  select() { this.blip(1900, 1900, 0.04, 0.12, "square"); this.blip(2600, 2600, 0.05, 0.08); }

  // s: { drawing, erasing, y (0=上 1=下), speed (0..1), pressure (0..1) }
  update(s) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime, full = this.on && this.mode === "full";
    let g = 0, ng = 0;
    if (full && s.drawing) {
      const h = 1 - s.y;  // 画面の上ほど高い音
      const freq = this.scale ? rowFreq(Math.max(0, Math.min(14, Math.floor(h * 15)))) : 220 * Math.pow(2, h * 3);
      this.osc.frequency.setTargetAtTime(freq, t, 0.03);
      this.filt.frequency.setTargetAtTime(600 + 3400 * s.pressure, t, 0.05);
      g = (0.04 + 0.32 * s.speed) * this.volume;
    }
    if (full && s.erasing) ng = 0.25 * s.speed * this.volume;
    this.vg.gain.setTargetAtTime(g, t, 0.04);
    this.ng.gain.setTargetAtTime(ng, t, 0.05);
  }

  // ---------- シーケンサーの楽器 ----------
  env(t, peak, attack, decay) {
    const e = this.ctx.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    e.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    e.connect(this.seqBus);
    return e;
  }
  osc1(type, f, t, dur, dest) {
    const o = this.ctx.createOscillator();
    o.type = type; o.frequency.setValueAtTime(f, t);
    o.connect(dest); o.start(t); o.stop(t + dur + 0.05);
    return o;
  }
  noiseSrc(t, dur, dest) {
    const n = this.ctx.createBufferSource();
    n.buffer = this.noiseBuf; n.connect(dest);
    n.start(t, Math.random()); n.stop(t + dur + 0.05);
  }

  // inst: 楽器 id、row: 音高の段、t: AudioContext 時刻、g: 音量 0..1、stepDur: 1 ステップの秒数
  note(inst, row, t, g, stepDur) {
    if (!this.ctx) return;
    const c = this.ctx;
    if (inst === "kick") {
      const e = this.env(t, 0.9 * g, 0.003, 0.32);
      const o = this.osc1("sine", 140 + row * 6, t, 0.35, e);
      o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    } else if (inst === "snare") {
      const e = this.env(t, 0.5 * g, 0.002, 0.17);
      const bp = c.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 1500 + row * 120; bp.Q.value = 0.8;
      bp.connect(e); this.noiseSrc(t, 0.2, bp);
      this.osc1("triangle", 185, t, 0.08, this.env(t, 0.35 * g, 0.002, 0.07));
    } else if (inst === "hat") {
      const e = this.env(t, 0.28 * g, 0.001, 0.035 + row * 0.006);
      const hp = c.createBiquadFilter(); hp.type = "highpass"; hp.frequency.value = 7000;
      hp.connect(e); this.noiseSrc(t, 0.15, hp);
    } else if (inst === "bass") {
      const e = this.env(t, 0.45 * g, 0.005, Math.max(0.18, stepDur * 1.6));
      const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 6;
      lp.frequency.setValueAtTime(1400, t); lp.frequency.exponentialRampToValueAtTime(220, t + 0.25);
      lp.connect(e); this.osc1("sawtooth", rowFreq(row, 55), t, 0.6, lp);
    } else if (inst === "pluck") {
      const e = this.env(t, 0.3 * g, 0.003, 0.28);
      const lp = c.createBiquadFilter(); lp.type = "lowpass";
      lp.frequency.setValueAtTime(4200, t); lp.frequency.exponentialRampToValueAtTime(700, t + 0.2);
      lp.connect(e);
      const f = rowFreq(row);
      this.osc1("triangle", f, t, 0.35, lp);
      this.osc1("square", f * 1.004, t, 0.35, lp).detune.value = 6;
    } else if (inst === "pad") {
      const e = this.env(t, 0.16 * g, 0.06, Math.max(0.5, stepDur * 4));
      const lp = c.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 1300; lp.connect(e);
      const f = rowFreq(row);
      this.osc1("sawtooth", f, t, 1.2, lp).detune.value = -8;
      this.osc1("sawtooth", f, t, 1.2, lp).detune.value = 8;
    } else if (inst === "bell") {
      // FM：変調器の深さを減衰させて、金属的な響きにする
      const f = rowFreq(row, 440);
      const e = this.env(t, 0.22 * g, 0.002, 1.1);
      const car = this.osc1("sine", f, t, 1.2, e);
      const mod = c.createOscillator(), mg = c.createGain();
      mod.frequency.value = f * 3.5;
      mg.gain.setValueAtTime(f * 2.2, t); mg.gain.exponentialRampToValueAtTime(1, t + 0.8);
      mod.connect(mg).connect(car.frequency); mod.start(t); mod.stop(t + 1.25);
    } else if (inst === "marimba") {
      const f = rowFreq(row, 440);
      this.osc1("sine", f, t, 0.5, this.env(t, 0.32 * g, 0.002, 0.45));
      this.osc1("sine", f * 4, t, 0.1, this.env(t, 0.06 * g, 0.001, 0.06));
    }
  }
}
