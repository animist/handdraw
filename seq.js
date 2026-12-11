// ループシーケンサー
// 描いた線を「ステップ（横）× 音高（縦）」のマス目に落とし、左から右へ流れる再生ヘッドが通過したマスを鳴らす。
// 線の色＝楽器、高さ＝音程。光の筆の線は光と同じ速さで音も小さくなり、消えると鳴らなくなる。

export const ROWS = 15;   // 音高の段数（ペンタトニック 3 オクターブ。描画音と同じ割り当て）

// パレットの色 → 楽器（null は無音）
export const INSTRUMENTS = {
  "#ff4d6d": { id: "kick", label: "キック", mark: "K" },
  "#ff9f1c": { id: "snare", label: "スネア", mark: "S" },
  "#ffd60a": { id: "hat", label: "ハイハット", mark: "H" },
  "#2ec4b6": { id: "bass", label: "ベース", mark: "B" },
  "#3a86ff": { id: "pluck", label: "プラック", mark: "P" },
  "#8338ec": { id: "pad", label: "パッド", mark: "~" },
  "#111111": { id: null, label: "無音（鳴らない線）", mark: "×" },
  "#ffffff": { id: "bell", label: "ベル", mark: "✦" },
  rainbow: { id: "marimba", label: "マリンバ", mark: "♪" },
};
const DRUMS = new Set(["kick", "snare", "hat"]);

export class Sequencer {
  constructor(sfx) {
    this.sfx = sfx;
    this.cells = new Map();     // "step:row:inst" -> { inst, x, y, rgb, gain, born, glow }（楽器が違えば同じマスに重ねられる）
    this.on = true;
    this.bpm = 104;
    this.bars = 1;
    this.poly = 4;
    this.life = 8;              // 光の筆の寿命（秒、Infinity 可）。毎フレーム更新される
    this.W = 640; this.H = 480;
    this.nextStep = 0; this.nextTime = 0; this.timer = null;
    this.events = [];           // 画面のフラッシュ用 { time, x, y, rgb, gain }
    this.notes = 0;             // 鳴らした音の数（診断用）
  }
  get steps() { return 16 * this.bars; }
  get stepDur() { return 60 / this.bpm / 4; }
  setSize(W, H) { this.W = W; this.H = H; }

  // 画面は鏡像表示なので、画面上の左→右はキャンバス座標の右→左
  cellOf(x, y) {
    const u = 1 - x / this.W;
    return {
      step: Math.max(0, Math.min(this.steps - 1, Math.floor(u * this.steps))),
      row: Math.max(0, Math.min(ROWS - 1, Math.floor((1 - y / this.H) * ROWS))),
    };
  }

  add(x, y, inst, rgb, gain, glow) {
    if (!inst || x < 0 || x > this.W || y < 0 || y > this.H) return;
    const { step, row } = this.cellOf(x, y);
    this.cells.set(step + ":" + row + ":" + inst, { inst, x, y, rgb, gain, born: performance.now(), glow });
  }
  // 消しゴム：円に重なるマスを消す
  erase(x, y, r) {
    const cw = this.W / this.steps, ch = this.H / ROWS;
    for (const [key, c] of this.cells) {
      const [step, row] = key.split(":").map(Number);
      const cx = this.W * (1 - (step + 0.5) / this.steps), cy = this.H * (1 - (row + 0.5) / ROWS);
      if (Math.abs(cx - x) < cw / 2 + r && Math.abs(cy - y) < ch / 2 + r) this.cells.delete(key);
    }
  }
  clear() { this.cells.clear(); }

  setBars(bars) {
    const old = this.steps;
    this.bars = bars;
    const moved = new Map();
    for (const [key, c] of this.cells) {
      const [step, row] = key.split(":").map(Number);
      moved.set(Math.floor(((step + 0.5) / old) * this.steps) + ":" + row + ":" + c.inst, c);
    }
    this.cells = moved;
    this.nextStep %= this.steps;
  }

  // 先読みスケジューラ：25ms ごとに、0.12 秒先までのステップを AudioContext の時刻で予約する
  start() {
    const ctx = this.sfx.ctx;
    if (!ctx || this.timer) return;
    this.nextTime = ctx.currentTime + 0.05;
    this.timer = setInterval(() => this.tick(), 25);
  }
  tick() {
    const ctx = this.sfx.ctx;
    if (this.nextTime < ctx.currentTime - 0.2) this.nextTime = ctx.currentTime + 0.02;  // タブが裏に回って止まっていた場合
    while (this.nextTime < ctx.currentTime + 0.12) {
      this.scheduleStep(this.nextStep, this.nextTime);
      this.nextStep = (this.nextStep + 1) % this.steps;
      this.nextTime += this.stepDur;
    }
  }

  // 光の筆のマスは、光と同じ減衰（寿命で約 1/30）で音も小さくする
  cellGain(c, atMs) {
    if (!c.glow || !Number.isFinite(this.life)) return c.gain;
    const age = (atMs - c.born) / 1000;
    return c.gain * Math.exp((-age * Math.log(30)) / this.life);
  }

  scheduleStep(step, time) {
    if (!this.on || !this.sfx.ctx) return;
    const atMs = performance.now() + (time - this.sfx.ctx.currentTime) * 1000;
    const byInst = new Map();
    for (const [key, c] of this.cells) {
      const [s, row] = key.split(":").map(Number);
      const g = this.cellGain(c, atMs);
      if (g < 0.04) { if (c.glow) this.cells.delete(key); continue; }   // 消えた光のマスは片付ける
      if (s !== step) continue;
      if (!byInst.has(c.inst)) byInst.set(c.inst, []);
      byInst.get(c.inst).push({ c, row, g });
    }
    for (const [inst, list] of byInst) {
      list.sort((a, b) => b.g - a.g);
      const n = DRUMS.has(inst) ? 1 : this.poly;   // 打楽器は 1 列に 1 発で十分
      for (const { c, row, g } of list.slice(0, n)) {
        this.sfx.note(inst, row, time, g, this.stepDur);
        this.events.push({ time, x: c.x, y: c.y, rgb: c.rgb, gain: g });
        this.notes++;
      }
    }
  }

  // 再生ヘッドの位置（画面左端 0 → 右端 1）
  phase() {
    const ctx = this.sfx.ctx;
    if (!ctx || !this.timer) return 0;
    const pos = this.nextStep - (this.nextTime - ctx.currentTime) / this.stepDur;
    return (((pos % this.steps) + this.steps) % this.steps) / this.steps;
  }
}
