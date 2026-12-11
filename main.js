import { FilesetResolver, GestureRecognizer, DrawingUtils }
  from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/vision_bundle.mjs";
import { Glow } from "./glow.js";
import { GlowGPU } from "./glow-gpu.js";
import { Sfx } from "./sfx.js";
import { Sequencer, INSTRUMENTS, ROWS } from "./seq.js";
import { PersonMask } from "./occlusion.js";

const WASM_PATH = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/wasm";
const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/gesture_recognizer/gesture_recognizer/float16/1/gesture_recognizer.task";

const $ = (id) => document.getElementById(id);
const video = $("video"), paint = $("paint"), debug = $("debug"), glowCanvas = $("glow"), fx = $("fx");
const stage = $("stage"), view = $("view");
const pctx = paint.getContext("2d"), dctx = debug.getContext("2d"), fctx = fx.getContext("2d");
const base = document.createElement("canvas");  // ペンスタイルの確定済みストロークを焼き込むキャンバス
const bctx = base.getContext("2d");
const drawingUtils = new DrawingUtils(dctx);
const sfx = new Sfx();
const seq = new Sequencer(sfx);
const personMask = new PersonMask();
let glow = null, fileset = null;

// ---------- 設定値 ----------
const num = (id) => Number($(id).value);
function cfg() {
  const life = num("life");
  return {
    mode: $("mode").value, fistErase: $("fistErase").checked && $("mode").value !== "fist",
    dwell: $("dwell").checked, pinch: num("pinch"), thresh: num("thresh"),
    onFrames: num("onFrames"), offFrames: num("offFrames"), grace: num("grace"), smooth: num("smooth"),
    style: glow ? $("style").value : "ink",
    life: life >= 31 ? Infinity : life, flow: num("flow"), flowAmt: num("flowAmt"), spread: num("spread"),
    bright: num("bright"), bloom: num("bloom"), stir: num("stir"), stirOpen: $("stirOpen").checked,
    pressInf: num("pressInf"), speedInf: num("speedInf"), symN: num("symN"), symM: $("symM").checked,
    seqOn: $("seqOn").checked, occl: $("occl").value, occlThresh: num("occlThresh"), occlFeather: num("occlFeather"),
    handRadius: num("handRadius"), showMask: $("showMask").checked,
  };
}
const FMT = { life: (v) => (v >= 31 ? "∞" : v + "秒") };
for (const id of ["pinch", "thresh", "onFrames", "offFrames", "grace", "smooth", "trackConf", "life", "flowAmt", "stir",
  "spread", "bright", "bloom", "videoOp", "pressInf", "speedInf", "vol", "bpm", "seqVol", "poly",
  "occlThresh", "occlFeather", "handRadius"]) {
  const show = () => ($(id + "V").textContent = FMT[id] ? FMT[id](Number($(id).value)) : $(id).value);
  $(id).addEventListener("input", show); show();
}
$("videoOp").addEventListener("input", () => (video.style.opacity = $("videoOp").value));

function updateUi() {
  const st = $("style").value, flow = $("flow").value;
  $("glowOpts").hidden = st !== "glow";
  $("fluidOpts").hidden = flow !== "2";
  $("flowAmtRow").hidden = flow !== "1";
  paint.hidden = st !== "ink"; glowCanvas.hidden = st !== "glow";
  $("undoBtn").disabled = st !== "ink";
  $("occlOpts").hidden = $("occl").value === "off";
  document.querySelectorAll(".pi .inst").forEach((e) => (e.hidden = !$("seqOn").checked));
  $("pressHint").textContent = $("mode").value === "pinch"
    ? "つまむほど太く明るくなります。" : "筆圧はピンチ方式のときだけ効きます。";
}
$("style").addEventListener("change", () => {
  // 光は暗い背景で映えるので、スタイルに合わせて映像の明るさを切り替える
  $("videoOp").value = $("style").value === "glow" ? 0.35 : 0.55;
  $("videoOp").dispatchEvent(new Event("input"));
  if ($("style").value === "glow") glow?.clear();
  updateUi();
});
$("flow").addEventListener("change", updateUi);

// シーケンサーの設定
$("seqOn").addEventListener("change", () => { seq.on = $("seqOn").checked; updateUi(); });
$("bpm").addEventListener("input", () => (seq.bpm = num("bpm")));
$("bars").addEventListener("change", () => seq.setBars(num("bars")));
$("seqVol").addEventListener("input", () => sfx.setSeqVolume(num("seqVol")));
$("poly").addEventListener("input", () => (seq.poly = num("poly")));
seq.bpm = num("bpm"); seq.poly = num("poly"); sfx.setSeqVolume(num("seqVol"));
$("instLegend").innerHTML = Object.entries(INSTRUMENTS).map(([k, v]) =>
  `<span><span class="swatch" style="background:${k === "rainbow" ? "conic-gradient(#ff4d6d,#ffd60a,#2ec4b6,#3a86ff,#8338ec,#ff4d6d)" : k}"></span>${v.mark}</span><span>${v.label}</span>`).join("");

// 人との重なり：モデルは使うときに読み込む
function ensureMaskModel() {
  if ($("occl").value !== "off" && fileset) personMask.load(fileset, $("occlModel").value);
}
$("occl").addEventListener("change", () => { ensureMaskModel(); updateUi(); });
$("occlModel").addEventListener("change", ensureMaskModel);
for (const [id, key] of [["sound", "mode"], ["vol", "volume"], ["scale", "scale"]]) {
  const apply = () => (sfx[key] = $(id).type === "checkbox" ? $(id).checked : $(id).type === "range" ? num(id) : $(id).value);
  $(id).addEventListener("input", apply); $(id).addEventListener("change", apply); apply();
}

const LEGENDS = {
  pinch: [["✋", "自然な手：カーソル移動だけ"], ["🤏", "ピンチ：描く／パレットを選ぶ"], ["✊", "グー：消しゴム"]],
  index: [["✋ ✌️", "パー・2本指：カーソル移動だけ"], ["☝️", "人差し指だけ：描く／パレットを選ぶ"], ["✊", "グー：消しゴム"]],
  fist: [["✋", "パー：カーソル移動だけ"], ["✊", "グー：描く／パレットを選ぶ"], ["🧽", "消しゴムはパレットから"]],
};
function updateLegend() {
  const m = $("mode").value;
  $("legend").innerHTML = LEGENDS[m].filter((r) => m === "fist" || r[0] !== "✊" || $("fistErase").checked)
    .map(([a, b]) => `<span>${a}</span><span>${b}</span>`).join("");
  $("fistErase").disabled = m === "fist";
  updateUi();
}
$("mode").onchange = updateLegend; $("fistErase").onchange = updateLegend; updateLegend();

// ---------- 色 ----------
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
function hueRgb(h) {
  const f = (n) => { const k = (n + h / 30) % 12; return 0.55 - 0.45 * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
}
const rgbCss = (c) => `rgb(${(c[0] * 255) | 0},${(c[1] * 255) | 0},${(c[2] * 255) | 0})`;

// ---------- ツールとパレット ----------
const tool = { kind: "pen", color: "#ff4d6d", width: 10, rainbow: false };
const PALETTE = [
  ...["#ff4d6d", "#ff9f1c", "#ffd60a", "#2ec4b6", "#3a86ff", "#8338ec", "#111111", "#ffffff"].map((c) => ({ act: "color", v: c })),
  { act: "rainbow", label: "" },
  { sep: true },
  { act: "eraser", label: "🧽" },
  { sep: true },
  { act: "size", v: 4, label: "S" }, { act: "size", v: 10, label: "M" }, { act: "size", v: 24, label: "L" },
  { sep: true },
  { act: "undo", label: "↶" }, { act: "clear", label: "🗑" },
];
const palEl = $("palette");
const palItems = [];
for (const it of PALETTE) {
  if (it.sep) { const s = document.createElement("div"); s.className = "sep"; palEl.appendChild(s); continue; }
  const el = document.createElement("div");
  el.className = "pi" + (it.act === "color" ? "" : it.act === "rainbow" ? " rainbow" : " tool");
  if (it.act === "color") el.style.background = it.v;
  if (it.v === "#ffffff" || it.v === "#ffd60a") Object.assign(el.style, { color: "#222", textShadow: "none" });  // 明るい色の上は暗い文字
  const instInfo = it.act === "color" ? INSTRUMENTS[it.v] : it.act === "rainbow" ? INSTRUMENTS.rainbow : null;
  el.innerHTML = (it.label || "") + (instInfo ? `<div class="inst">${instInfo.mark}</div>` : "") + '<div class="dwell"></div>';
  el.title = instInfo ? instInfo.label : it.act;
  palEl.appendChild(el);
  palItems.push({ ...it, el, bar: el.querySelector(".dwell"), inst: el.querySelector(".inst") });
}
function refreshPalette() {
  for (const p of palItems) {
    const sel = (p.act === "color" && tool.kind === "pen" && !tool.rainbow && tool.color === p.v) ||
                (p.act === "rainbow" && tool.kind === "pen" && tool.rainbow) ||
                (p.act === "eraser" && tool.kind === "eraser") ||
                (p.act === "size" && tool.width === p.v);
    p.el.classList.toggle("sel", sel);
  }
}
function activate(p) {
  if (p.act === "color") { tool.kind = "pen"; tool.color = p.v; tool.rainbow = false; }
  if (p.act === "rainbow") { tool.kind = "pen"; tool.rainbow = true; }
  if (p.act === "eraser") tool.kind = "eraser";
  if (p.act === "size") tool.width = p.v;
  if (p.act === "undo") undo();
  if (p.act === "clear") clearAll();
  p.el.classList.remove("flash"); void p.el.offsetWidth; p.el.classList.add("flash");
  stats.paletteClicks++;
  sfx.select();
  refreshPalette();
}
refreshPalette();
palItems.forEach((p) => p.el.addEventListener("click", () => activate(p)));  // マウスでも押せる

// キャンバス座標（鏡像前） -> 画面（ビューポート）座標
let viewRect = null;
function toDisplay(pt) {
  return { x: viewRect.left + (1 - pt.x / W) * viewRect.width, y: viewRect.top + (pt.y / H) * viewRect.height };
}
function paletteHit(pt) {
  if (palEl.hidden || !viewRect) return { inZone: false, item: null };
  const d = toDisplay(pt);
  const pr = palEl.getBoundingClientRect(), m = 12;
  const inZone = d.x > pr.left - m && d.x < pr.right + m && d.y > pr.top - m && d.y < pr.bottom + m;
  if (!inZone) return { inZone, item: null };
  let best = null, bestD = Infinity;
  for (const p of palItems) {
    const r = p.el.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const dd = Math.hypot(d.x - cx, d.y - cy);
    if (dd < r.width * 0.75 && dd < bestD) { best = p; bestD = dd; }
  }
  return { inZone, item: best };
}

// ---------- 万華鏡（対称変換） ----------
let W = 640, H = 480;
function symList(sym) {
  const out = [];
  for (let k = 0; k < sym.n; k++) {
    const a = (k * 2 * Math.PI) / sym.n;
    out.push({ a, m: false });
    if (sym.m) out.push({ a, m: true });
  }
  return out;
}
function applySym(T, p) {
  let x = p.x - W / 2; const y = p.y - H / 2;
  if (T.m) x = -x;
  const c = Math.cos(T.a), s = Math.sin(T.a);
  return { x: W / 2 + c * x - s * y, y: H / 2 + s * x + c * y };
}

// ---------- ストローク ----------
// 点: { x, y, w（太さ倍率）, c（虹色のときの色 [r,g,b]） }
const strokes = [];     // ペンスタイルの確定済みストローク
const live = new Set(); // 描画中のストローク
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function drawStroke(ctx, s) {
  const p = s.points;
  if (!p.length) return;
  const col = (q) => (s.erase ? "#000" : q.c ? rgbCss(q.c) : s.color);
  for (const T of symList(s.sym)) {
    ctx.save();
    if (T.a || T.m) { ctx.translate(W / 2, H / 2); ctx.rotate(T.a); if (T.m) ctx.scale(-1, 1); ctx.translate(-W / 2, -H / 2); }
    ctx.globalCompositeOperation = s.erase ? "destination-out" : "source-over";
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (p.length === 1) {
      ctx.fillStyle = col(p[0]);
      ctx.beginPath(); ctx.arc(p[0].x, p[0].y, (s.width * p[0].w) / 2, 0, Math.PI * 2); ctx.fill();
    } else {
      // 点ごとに太さが変わるので、中点を使った二次ベジェを区間ごとに描く
      let prev = p[0];
      for (let i = 1; i < p.length; i++) {
        const end = i < p.length - 1 ? mid(p[i], p[i + 1]) : p[i];
        ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.quadraticCurveTo(p[i].x, p[i].y, end.x, end.y);
        ctx.lineWidth = s.width * p[i].w; ctx.strokeStyle = col(p[i]); ctx.stroke();
        prev = end;
      }
    }
    ctx.restore();
  }
}
function rebuildBase() {
  bctx.clearRect(0, 0, base.width, base.height);
  for (const s of strokes) drawStroke(bctx, s);
}

// 光の筆：前回送った続きの区間を Catmull-Rom で細かく補間してレンダラーへ送る
function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  const f = (a, b, c, d) => 0.5 * (2 * b + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  return {
    x: f(p0.x, p1.x, p2.x, p3.x), y: f(p0.y, p1.y, p2.y, p3.y), w: p1.w + (p2.w - p1.w) * t,
    c: p1.c && p2.c ? p1.c.map((v, i) => v + (p2.c[i] - v) * t) : p2.c || p1.c,
  };
}
function emitSeg(s, a, b, cap) {
  const k = glow.w / W, bright = num("bright");
  const rgb = s.rgb;
  for (const T of symList(s.sym)) {
    const A = applySym(T, a), B = applySym(T, b);
    glow.segment({
      a: { x: A.x * k, y: A.y * k }, b: { x: B.x * k, y: B.y * k },
      w0: s.width * a.w * k, w1: s.width * b.w * k,
      c0: a.c || rgb, c1: b.c || rgb,
      i0: bright * (0.5 + 0.5 * a.w), i1: bright * (0.5 + 0.5 * b.w), cap, erase: s.erase,
    });
  }
}
function feedGlow(s, final) {
  if (!glow || s.style !== "glow") return;
  const P = s.points;
  if (!P.length) return;
  let i = s.gi || 0;
  if (i === 0) { emitSeg(s, P[0], P[0], true); i = 1; }
  const lim = final ? P.length : P.length - 1;   // 次の点が来るまで最後の区間は待つ（接線を決めるため）
  for (; i < lim; i++) {
    const p0 = P[i - 2] || P[i - 1], p1 = P[i - 1], p2 = P[i], p3 = P[i + 1] || P[i];
    const n = Math.min(16, Math.max(1, Math.ceil(dist(p1, p2) / 3)));
    let prev = p1;
    for (let j = 1; j <= n; j++) {
      const q = j === n ? p2 : catmull(p0, p1, p2, p3, j / n);
      emitSeg(s, prev, q, false);
      prev = q;
    }
  }
  s.gi = i;
}

// シーケンサー：前回の続きの点を、万華鏡の複製も含めてマス目に書き込む（消しゴムはマスを消す）
function feedSeq(s, from = s.qi || 0) {
  const P = s.points;
  for (let i = from; i < P.length; i++) {
    for (const T of symList(s.sym)) {
      const q = applySym(T, P[i]);
      if (s.erase) seq.erase(q.x, q.y, s.width / 2);
      else seq.add(q.x, q.y, s.inst, P[i].c || s.rgb, 0.55 + 0.45 * Math.min(1, P[i].w), s.style === "glow");
    }
  }
  s.qi = P.length;
}

function commit(s) {
  live.delete(s);
  if (!s.points.length) return;
  feedSeq(s);
  if (s.style === "glow") { feedGlow(s, true); return; }  // 光の筆は残さない（時間で消える）
  strokes.push(s); drawStroke(bctx, s);
}
function render(c) {
  pctx.clearRect(0, 0, paint.width, paint.height);
  pctx.drawImage(base, 0, 0);
  for (const s of live) if (s.style === "ink") drawStroke(pctx, s);
  // 人との重なり：人物マスクのところだけ線を抜く
  if (c.occl !== "off" && personMask.ready) {
    pctx.save(); pctx.globalCompositeOperation = "destination-out";
    pctx.drawImage(personMask.canvas, 0, 0, W, H);
    pctx.restore();
  }
}
function undo() {
  if (cfg().style !== "ink") return;
  strokes.pop(); rebuildBase();
  seq.clear(); for (const s of strokes) feedSeq(s, 0);   // マス目も残っている線から作り直す
}
function clearAll() { strokes.length = 0; rebuildBase(); glow?.clear(); seq.clear(); }

$("undoBtn").onclick = undo;
$("clearBtn").onclick = clearAll;
$("saveBtn").onclick = savePNG;
window.addEventListener("keydown", (e) => {
  if (["INPUT", "SELECT"].includes(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === "c") clearAll();
  if (k === "s") savePNG();
  if (k === "z") undo();
  if (k === "p") togglePanel();
  if (k === "f") toggleFullscreen();
});

// ---------- 画面レイアウト ----------
function togglePanel(open) { $("panel").classList.toggle("open", open); }
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch(() => {});
}
$("panelBtn").onclick = () => togglePanel();
$("fsBtn").onclick = toggleFullscreen;
// カメラ解像度の箱を、画面を埋める（cover）か全体が収まる（contain）大きさで中央に置く
function layout() {
  const sw = innerWidth, sh = innerHeight;
  const k = $("fit").value === "contain" ? Math.min(sw / W, sh / H) : Math.max(sw / W, sh / H);
  Object.assign(view.style, { width: W * k + "px", height: H * k + "px", left: (sw - W * k) / 2 + "px", top: (sh - H * k) / 2 + "px" });
  viewRect = view.getBoundingClientRect();
}
addEventListener("resize", layout);
$("fit").addEventListener("change", layout);
layout();

// PNG 保存。WebGPU のキャンバスは描いた直後のタスク内でしか読めないので、次の描画の直後に書き出す
let saveRequested = false;
function savePNG() { saveRequested = true; }
function doSavePNG() {
  // 画面は鏡像表示なので、保存時も見た目どおりになるよう左右反転して書き出す
  const glowMode = cfg().style === "glow";
  const src = glowMode ? glowCanvas : base;
  const out = document.createElement("canvas");
  out.width = src.width; out.height = src.height;
  const o = out.getContext("2d");
  o.fillStyle = glowMode ? "#000" : "#fff"; o.fillRect(0, 0, out.width, out.height);
  o.translate(out.width, 0); o.scale(-1, 1);
  o.drawImage(src, 0, 0);
  const a = document.createElement("a");
  a.download = `air-draw-${Date.now()}.png`;
  a.href = out.toDataURL("image/png");
  a.click();
}

// ---------- One Euro Filter（手ブレ除去） ----------
class LowPass { constructor() { this.y = null; } f(x, a) { this.y = this.y === null ? x : a * x + (1 - a) * this.y; return this.y; } }
class OneEuro {
  constructor() { this.reset(); }
  reset() { this.x = new LowPass(); this.dx = new LowPass(); this.t = null; }
  alpha(cutoff, dt) { return 1 / (1 + 1 / (2 * Math.PI * cutoff) / dt); }
  filter(v, t, minCutoff, beta) {
    const dt = this.t === null ? 1 / 30 : Math.max(1e-3, (t - this.t) / 1000);
    this.t = t;
    const prev = this.x.y === null ? v : this.x.y;
    const d = this.dx.f((v - prev) / dt, this.alpha(1.0, dt));
    return this.x.f(v, this.alpha(minCutoff + beta * Math.abs(d), dt));
  }
}
class PointFilter {
  constructor() { this.fx = new OneEuro(); this.fy = new OneEuro(); }
  reset() { this.fx.reset(); this.fy.reset(); }
  filter(p, t, mc, b) { return { x: this.fx.filter(p.x, t, mc, b), y: this.fy.filter(p.y, t, mc, b) }; }
}

// ---------- 手の形の判定 ----------
const P = (lm, i) => ({ x: lm[i].x * W, y: lm[i].y * H });   // ピクセル座標（縦横比を正しく扱うため）
const dW = (lm, i) => dist(P(lm, i), P(lm, 0));             // 手首からの距離
const handScale = (lm) => dist(P(lm, 0), P(lm, 9)) || 1;     // 手首〜中指付け根を手の大きさの基準に
const extended = (lm, tip, pip) => dW(lm, tip) > dW(lm, pip) * 1.08;
const curled = (lm, tip, pip) => dW(lm, tip) < dW(lm, pip);
const ruleFist = (lm) => [[8, 6], [12, 10], [16, 14], [20, 18]].every(([t, p]) => curled(lm, t, p));
const pinchDist = (lm) => dist(P(lm, 4), P(lm, 8)) / handScale(lm);
const indexOut = (lm) => dW(lm, 8) > dW(lm, 5) * 1.1;       // グーで指先が手のひらに入っていない
const indexPointing = (lm) => extended(lm, 8, 6) && !extended(lm, 12, 10) && !extended(lm, 16, 14);
const clamp01 = (v) => Math.max(0, Math.min(1, v));
function palmCenter(lm) {
  const ids = [0, 5, 9, 13, 17]; let x = 0, y = 0;
  for (const i of ids) { const p = P(lm, i); x += p.x; y += p.y; }
  return { x: x / ids.length, y: y / ids.length };
}
function cursorRaw(lm, mode) {
  if (mode === "pinch") return mid(P(lm, 4), P(lm, 8));  // 親指と人差し指の中点：つまんでも位置がずれにくい
  if (mode === "index") return P(lm, 8);
  return palmCenter(lm);
}

// その瞬間に「やりたいこと」を判定： 'pen' | 'erase' | 'hover'
function classify(lm, g, c, st) {
  const fistScore = g?.categoryName === "Closed_Fist" ? g.score : 0;
  const isFist = fistScore >= c.thresh || ruleFist(lm);
  st.dbg = { g: g?.categoryName || "-", gs: g?.score ?? 0, pd: pinchDist(lm) };
  if (c.mode === "fist") return isFist ? "pen" : "hover";
  if (c.mode === "pinch") {
    // ピンチにも閾値のヒステリシス：描画中は少し開いても途切れない
    const thr = st.mode === "pen" ? c.pinch * 1.5 : c.pinch;
    if (indexOut(lm) && st.dbg.pd < thr) return "pen";
  } else if (indexPointing(lm)) return "pen";
  if (c.fistErase && isFist) return "erase";
  return "hover";
}

// ---------- 診断 ----------
const stats = {};
function resetStats() {
  Object.assign(stats, { frames: 0, handFrames: 0, lostWhileDrawing: 0, bridged: 0, breaks: 0,
    flickers: 0, paletteClicks: 0, inferMs: 0, fps: 0, renderFps: 0, segMs: 0, _t: performance.now(), _n: 0, _rt: performance.now(), _rn: 0 });
}
resetStats();
$("resetStats").onclick = resetStats;
window.__airdraw = { strokes, stats, tool, live, seq, personMask, get glow() { return glow; } };  // デバッグ用（コンソールから状態を確認できる）

// ---------- 手ごとの状態 ----------
const hands = new Map();
function handState(key) {
  if (!hands.has(key)) hands.set(key, {
    curF: new PointFilter(), palmF: new PointFilter(),
    mode: "hover", cand: null, candN: 0, stroke: null, anchor: "cur", consumed: false,
    pending: [], last: null, v: { x: 0, y: 0 }, lastT: 0, lostAt: null, lastSeen: 0,
    dwellItem: null, dwellStart: 0, dwellDone: false, cur: null, palm: null, dbg: {}, press: 0.5, wm: 1,
  });
  return hands.get(key);
}

// Hermite 曲線で、見失う前の速度を保ったまま途切れた区間をつなぐ
function bridgeGap(s, p0, v0, p1, dt) {
  const m0 = { x: v0.x * dt, y: v0.y * dt }, m1 = { x: p1.x - p0.x, y: p1.y - p0.y };
  const n = Math.min(60, Math.max(2, Math.ceil(dist(p0, p1) / 4)));
  for (let i = 1; i < n; i++) {
    const t = i / n, t2 = t * t, t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
    s.points.push({ x: h00 * p0.x + h10 * m0.x + h01 * p1.x + h11 * m1.x, y: h00 * p0.y + h10 * m0.y + h01 * p1.y + h11 * m1.y, w: p0.w, c: p0.c });
  }
}

function endStroke(st) {
  if (st.stroke) commit(st.stroke);
  st.stroke = null; st.pending = []; st.consumed = false;
}
function enterMode(st, mode, c) {
  if (st.stroke && mode === "hover") sfx.penUp();
  endStroke(st);
  st.mode = mode; st.cand = null; st.candN = 0;
  if (mode === "hover") return;
  const hit = paletteHit(st.cur);
  if (mode === "pen" && hit.inZone) {            // パレット上でのピンチ等は「クリック」
    if (hit.item) activate(hit.item);
    st.consumed = true; return;
  }
  const eraseStroke = mode === "erase" || tool.kind === "eraser";
  st.anchor = mode === "erase" ? "palm" : "cur";
  st.stroke = {
    color: tool.color, rgb: hexToRgb(tool.color), width: eraseStroke ? Math.max(36, tool.width * 3) : tool.width,
    erase: eraseStroke, rainbow: tool.rainbow && !eraseStroke, hue0: Math.random() * 360,
    style: c.style, sym: { n: c.symN, m: c.symM }, points: [], gi: 0, qi: 0,
    inst: eraseStroke ? null : (tool.rainbow ? INSTRUMENTS.rainbow : INSTRUMENTS[tool.color])?.id,
  };
  live.add(st.stroke);
  eraseStroke ? sfx.eraseDown() : sfx.penDown();
}
const anchorPt = (st) => (st.anchor === "palm" ? st.palm : st.cur);
function makePt(st, p) {
  const s = st.stroke;
  return {
    x: p.x, y: p.y, w: s.erase ? 1 : st.wm,
    c: s.rainbow ? hueRgb((s.hue0 + performance.now() * 0.08) % 360) : null,
  };
}
function addPoint(arr, p) {
  const last = arr[arr.length - 1];
  if (!last || dist(last, p) > 1.5) arr.push(p);
}

function processHand(key, lm, g, now, c) {
  const st = handState(key);
  const mc = 0.3 + (1 - c.smooth) * 4.7, beta = 0.02;
  const wasLost = st.lostAt !== null;
  if (wasLost) { st.curF.reset(); st.palmF.reset(); }
  st.cur = st.curF.filter(cursorRaw(lm, c.mode), now, mc, beta);
  st.palm = st.palmF.filter(palmCenter(lm), now, mc, beta);

  // 見失いから復帰：猶予内なら同じストロークとしてつなぐ
  if (wasLost) {
    if (st.stroke && st.stroke.points.length) {
      const p0 = st.stroke.points[st.stroke.points.length - 1], p1 = anchorPt(st);
      if (dist(p0, p1) < Math.max(W, H) * 0.35) {
        bridgeGap(st.stroke, p0, st.v, p1, now - st.lostAt);
        stats.bridged++;
      }
    }
    st.lostAt = null;
  }

  // 速度（見失ったときの予測と補間、筆圧、音、流体に使う）
  const a = anchorPt(st);
  if (st.last && now > st.lastT) {
    const dt = now - st.lastT;
    st.v = { x: 0.5 * st.v.x + 0.5 * (a.x - st.last.x) / dt, y: 0.5 * st.v.y + 0.5 * (a.y - st.last.y) / dt };
  }
  st.last = a; st.lastT = now; st.lastSeen = now;
  st.speed = Math.hypot(st.v.x, st.v.y);   // px/ms

  // 状態遷移（ヒステリシス）：入るのは早く、抜けるのは慎重に
  const want = classify(lm, g, c, st);

  // 筆圧：ピンチの強さ（指の距離）→ 太さ倍率。速く動かすと細く
  let pr = 0.5;
  if (c.mode === "pinch") { const rel = c.pinch * 1.5; pr = clamp01(1 - (st.dbg.pd - 0.05) / (rel - 0.05)); }
  st.press = st.press * 0.6 + pr * 0.4;
  let wm = c.mode === "pinch" ? 1 + c.pressInf * (0.25 + 1.5 * st.press - 1) : 1;
  wm *= 1 - c.speedInf * 0.7 * clamp01(st.speed / 1.2);
  st.wm = Math.max(0.15, wm);

  if (want === st.mode) {
    if (st.pending.length && st.stroke) {      // 一瞬の誤判定だった → 保留していた点を戻す
      for (const p of st.pending) addPoint(st.stroke.points, p);
      stats.flickers++;
    }
    st.pending = []; st.cand = null; st.candN = 0;
  } else {
    if (st.cand === want) st.candN++; else { st.cand = want; st.candN = 1; }
    const need = st.mode === "hover" ? c.onFrames : c.offFrames;
    if (st.candN >= need) enterMode(st, want, c);
  }

  // 点を追加：判定が揺れている間は保留バッファへ
  if (st.stroke) {
    const p = anchorPt(st);
    if (!paletteHit(p).inZone) {
      if (want === st.mode) addPoint(st.stroke.points, makePt(st, p)); else st.pending.push(makePt(st, p));
    }
  }

  // 流体を手でかき混ぜる
  if (glow && c.style === "glow" && c.flow === 2 && (st.mode !== "hover" || c.stirOpen) && st.speed > 0.02) {
    glow.splat([a.x / W, a.y / H], [st.v.x * 1000 * (glow.fw / W) * c.stir, st.v.y * 1000 * (glow.fh / H) * c.stir]);
  }

  // パレットのホバーと滞在選択
  const hit = st.mode === "hover" || st.consumed ? paletteHit(st.cur) : { item: null };
  if (hit.item !== st.dwellItem) { st.dwellItem = hit.item; st.dwellStart = now; st.dwellDone = false; }
  if (c.dwell && st.mode === "hover" && hit.item && !st.dwellDone && now - st.dwellStart > 700) {
    activate(hit.item); st.dwellDone = true;
  }

  if ($("showSkel").checked) {
    drawingUtils.drawConnectors(lm, GestureRecognizer.HAND_CONNECTIONS, { color: "rgba(255,255,255,0.5)", lineWidth: 2 });
    drawingUtils.drawLandmarks(lm, { color: st.mode === "pen" ? "#ff4d6d" : "#3a86ff", lineWidth: 1, radius: 2 });
  }
  drawCursor(st, c);
}

function handleMissing(st, key, now, c) {
  if (st.stroke) {
    if (st.lostAt === null) { st.lostAt = now; stats.lostWhileDrawing++; }
    if (now - st.lostAt > c.grace) {
      sfx.penUp();
      endStroke(st); st.mode = "hover"; st.lostAt = null; stats.breaks++;
      st.curF.reset(); st.palmF.reset(); st.last = null;
    } else {
      // 予測位置を点線で表示
      const t = Math.min(now - st.lostAt, 300), p0 = anchorPt(st);
      const pred = { x: p0.x + st.v.x * t, y: p0.y + st.v.y * t };
      dctx.save(); dctx.setLineDash([6, 6]); dctx.lineWidth = 3; dctx.strokeStyle = "rgba(255,180,0,.9)";
      dctx.beginPath(); dctx.moveTo(p0.x, p0.y); dctx.lineTo(pred.x, pred.y); dctx.stroke();
      dctx.beginPath(); dctx.arc(pred.x, pred.y, 10, 0, Math.PI * 2); dctx.stroke(); dctx.restore();
    }
  } else if (now - st.lastSeen > 200) {
    hands.delete(key);
  }
}

function drawCursor(st, c) {
  const p = st.mode === "erase" ? st.palm : st.cur;
  const penW = tool.width * st.wm;
  dctx.save();
  // 万華鏡のときは、対称位置にも薄いカーソルを出す
  const syms = symList({ n: c.symN, m: c.symM });
  if (syms.length > 1) {
    dctx.strokeStyle = "rgba(255,255,255,.35)"; dctx.lineWidth = 2;
    for (const T of syms.slice(1)) {
      const q = applySym(T, p);
      dctx.beginPath(); dctx.arc(q.x, q.y, 8, 0, Math.PI * 2); dctx.stroke();
    }
  }
  if (st.mode === "erase") {
    dctx.setLineDash([5, 5]); dctx.lineWidth = 2; dctx.strokeStyle = "#fff";
    dctx.beginPath(); dctx.arc(p.x, p.y, Math.max(36, tool.width * 3) / 2, 0, Math.PI * 2); dctx.stroke();
  } else if (st.mode === "pen" && !st.consumed) {
    dctx.fillStyle = tool.kind === "eraser" ? "#fff" : tool.rainbow ? "#fff" : tool.color;
    dctx.beginPath(); dctx.arc(p.x, p.y, Math.max(4, penW / 2 + 2), 0, Math.PI * 2); dctx.fill();
    dctx.lineWidth = 2; dctx.strokeStyle = "#fff"; dctx.stroke();
  } else {
    dctx.lineWidth = 3; dctx.strokeStyle = "rgba(255,255,255,.95)";
    dctx.beginPath(); dctx.arc(p.x, p.y, 12, 0, Math.PI * 2); dctx.stroke();
    dctx.fillStyle = tool.kind === "eraser" ? "#fff" : tool.rainbow ? "#fff" : tool.color;
    dctx.beginPath(); dctx.arc(p.x, p.y, 4, 0, Math.PI * 2); dctx.fill();
    // ピンチ方式では、つまみ具合をリングで表示（どれだけ閉じれば描けるかの手がかり）
    if (c.mode === "pinch" && st.dbg.pd != null) {
      const k = clamp01(1 - (st.dbg.pd - c.pinch) / (c.pinch * 2));
      dctx.strokeStyle = "rgba(255,77,109,.9)"; dctx.lineWidth = 3;
      dctx.beginPath(); dctx.arc(p.x, p.y, 17, -Math.PI / 2, -Math.PI / 2 + k * Math.PI * 2); dctx.stroke();
    }
  }
  dctx.restore();
}

function drawGuides(c) {
  if (c.symN < 2 && !c.symM) return;
  dctx.save(); dctx.strokeStyle = "rgba(255,255,255,.12)"; dctx.lineWidth = 1;
  const R = Math.hypot(W, H);
  const n = Math.max(1, c.symN) * (c.symM ? 2 : 1);
  for (let k = 0; k < n; k++) {
    const a = (k * Math.PI * 2) / n + (c.symM ? Math.PI / 2 : 0);
    dctx.beginPath(); dctx.moveTo(W / 2, H / 2); dctx.lineTo(W / 2 + Math.cos(a) * R, H / 2 + Math.sin(a) * R); dctx.stroke();
  }
  dctx.restore();
}

// ---------- カメラ ----------
let recognizer = null, track = null, lastVideoTime = -1, running = false;

async function startCamera() {
  if (track) track.stop();
  const [w, h] = $("res").value.split("x").map(Number);
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: num("fpsReq") }, facingMode: "user" },
    audio: false,
  });
  track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  await video.play();
  W = video.videoWidth; H = video.videoHeight;
  for (const cv of [paint, debug, base, fx]) { cv.width = W; cv.height = H; }
  rebuildBase();
  seq.setSize(W, H);
  // 光の筆はカメラ解像度より高い解像度で描く（拡大表示でもぼやけにくく）
  if (glow) { const k = Math.min(1.5, 1600 / W); glow.resize(Math.round(W * k), Math.round(H * k)); }
  layout();
  setupExposure();
}

function setupExposure() {
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const s = track.getSettings();
  const ok = caps.exposureMode?.includes("manual") && caps.exposureTime;
  $("manualExp").disabled = !ok; $("expTime").disabled = !ok || !$("manualExp").checked;
  if (ok) {
    Object.assign($("expTime"), { min: caps.exposureTime.min, max: caps.exposureTime.max, step: caps.exposureTime.step || 1 });
    if (s.exposureTime) $("expTime").value = s.exposureTime;
    $("expTimeV").textContent = $("expTime").value;
  }
  $("camInfo").textContent = `実際の設定: ${s.width}×${s.height} @ ${s.frameRate ? s.frameRate.toFixed(0) : "?"}fps` +
    (ok ? "（手動露出に対応）" : "（このカメラ／ブラウザは手動露出に非対応）");
}
async function applyExposure() {
  if (!track) return;
  $("expTime").disabled = !$("manualExp").checked;
  $("expTimeV").textContent = $("expTime").value;
  try {
    await track.applyConstraints({ advanced: [$("manualExp").checked
      ? { exposureMode: "manual", exposureTime: num("expTime") }
      : { exposureMode: "continuous" }] });
  } catch (e) { console.warn("exposure", e); }
}
$("manualExp").onchange = applyExposure;
$("expTime").oninput = applyExposure;
$("res").onchange = $("fpsReq").onchange = () => running && startCamera().catch(console.error);

function recognizerOptions() {
  const tc = num("trackConf");
  return { numHands: num("numHands"), minHandDetectionConfidence: 0.5, minHandPresenceConfidence: tc, minTrackingConfidence: tc };
}
$("trackConf").addEventListener("change", () => recognizer?.setOptions(recognizerOptions()));

// 描画エンジン：URL の ?renderer=webgl2 で WebGL2 を強制（切り替えはページを読み直す）
const forcedRenderer = new URLSearchParams(location.search).get("renderer");
if (forcedRenderer === "webgl2") $("renderer").value = "webgl2";
$("renderer").addEventListener("change", () => {
  const u = new URL(location.href);
  if ($("renderer").value === "webgl2") u.searchParams.set("renderer", "webgl2"); else u.searchParams.delete("renderer");
  location.href = u.href;
});
async function createRenderer() {
  if ($("renderer").value !== "webgl2") {
    try { return await GlowGPU.create(glowCanvas); }
    catch (e) { console.warn("WebGPU unavailable, falling back to WebGL2:", e.message); }
  }
  return new Glow(glowCanvas);
}
$("numHands").onchange = () => recognizer?.setOptions(recognizerOptions());

$("startBtn").onclick = async () => {
  const btn = $("startBtn"), msg = $("startMsg");
  if (!navigator.mediaDevices?.getUserMedia) {
    msg.textContent = "このページではカメラを使えません。https か http://localhost で開いてください（README 参照）。";
    return;
  }
  btn.disabled = true;
  sfx.init();   // 音はユーザー操作の中で有効にする必要がある
  try {
    try { glow = await createRenderer(); }
    catch (e) {
      console.warn("glow unavailable", e);
      $("style").value = "ink"; $("style").querySelector('[value="glow"]').disabled = true;
      $("style").dispatchEvent(new Event("change"));
    }
    msg.textContent = "モデルを読み込み中…";
    fileset = await FilesetResolver.forVisionTasks(WASM_PATH);
    const opts = (delegate) => ({ baseOptions: { modelAssetPath: MODEL_URL, delegate }, runningMode: "VIDEO", ...recognizerOptions() });
    try { recognizer = await GestureRecognizer.createFromOptions(fileset, opts("GPU")); }
    catch (e) { console.warn("GPU delegate failed, falling back to CPU", e); recognizer = await GestureRecognizer.createFromOptions(fileset, opts("CPU")); }
    msg.textContent = "カメラを起動中…";
    await startCamera();
    $("startOverlay").hidden = true; palEl.hidden = false; running = true;
    seq.start();
    ensureMaskModel();
    requestAnimationFrame(loop);
  } catch (e) {
    console.error(e);
    msg.textContent = "起動に失敗しました: " + (e?.message || e) + "（カメラの許可を確認してください）";
    btn.disabled = false;
  }
};

// ---------- メインループ ----------
let lastRaf = performance.now();
function loop() {
  requestAnimationFrame(loop);
  const now = performance.now();
  const dt = Math.min(0.066, (now - lastRaf) / 1000);
  lastRaf = now;
  const c = cfg();
  if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    processFrame(now, c);
  }
  // 描画はカメラのフレームとは独立に毎フレーム更新（光の減衰や流れをなめらかに）
  if (c.style === "glow") {
    glow.setMask(c.occl !== "off" && personMask.ready ? personMask.canvas : null);
    glow.frame(dt, { ...c, occl: c.occl !== "off" ? 1 : 0 });
  } else render(c);
  if (saveRequested) { saveRequested = false; doSavePNG(); }
  drawFx(c);
  stats._rn++;
  if (now - stats._rt > 500) { stats.renderFps = (stats._rn * 1000) / (now - stats._rt); stats._rn = 0; stats._rt = now; }
}

// 再生ヘッドと、音が鳴ったところのフラッシュ（毎フレーム描き直す層）
function drawFx(c) {
  fctx.clearRect(0, 0, W, H);
  if (!c.seqOn || !sfx.ctx) { seq.events.length = 0; return; }
  const t = sfx.ctx.currentTime;
  // 再生ヘッド（画面上で左→右。キャンバスは鏡像なので x は右→左）
  const x = W * (1 - seq.phase());
  const g = fctx.createLinearGradient(x - 24, 0, x + 24, 0);
  g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.22)"); g.addColorStop(1, "rgba(255,255,255,0)");
  fctx.fillStyle = g; fctx.fillRect(x - 24, 0, 48, H);
  // 拍の目盛り（4 ステップごと）
  fctx.fillStyle = "rgba(255,255,255,.25)";
  for (let k = 0; k < seq.steps; k += 4) fctx.fillRect(W * (1 - k / seq.steps) - 1, H - 10, 2, 10);
  // フラッシュ：鳴ってから 0.35 秒かけて広がりながら消える
  fctx.save(); fctx.globalCompositeOperation = "lighter";
  seq.events = seq.events.filter((e) => t - e.time < 0.35);
  for (const e of seq.events) {
    const age = t - e.time;
    if (age < 0) continue;
    const k = 1 - age / 0.35, r = 10 + age * 90;
    const col = e.rgb.map((v) => Math.round(v * 255)).join(",");
    const rg = fctx.createRadialGradient(e.x, e.y, 0, e.x, e.y, r);
    rg.addColorStop(0, `rgba(255,255,255,${0.9 * k * e.gain})`);
    rg.addColorStop(0.35, `rgba(${col},${0.6 * k * e.gain})`);
    rg.addColorStop(1, `rgba(${col},0)`);
    fctx.fillStyle = rg; fctx.beginPath(); fctx.arc(e.x, e.y, r, 0, Math.PI * 2); fctx.fill();
  }
  fctx.restore();
}

function processFrame(now, c) {
  viewRect = view.getBoundingClientRect();
  const t0 = performance.now();
  const res = recognizer.recognizeForVideo(video, now);
  stats.inferMs = stats.inferMs * 0.9 + (performance.now() - t0) * 0.1;
  stats.frames++; stats._n++;
  if (now - stats._t > 500) { stats.fps = (stats._n * 1000) / (now - stats._t); stats._n = 0; stats._t = now; }

  dctx.clearRect(0, 0, W, H);
  drawGuides(c);
  const seen = new Set();
  const single = num("numHands") === 1;
  (res.landmarks || []).forEach((lm, i) => {
    const key = single ? "main" : (res.handedness?.[i]?.[0]?.categoryName || `h${i}`);
    seen.add(key);
    processHand(key, lm, res.gestures?.[i]?.[0], now, c);
  });
  if (seen.size) stats.handFrames++;
  for (const [key, st] of hands) if (!seen.has(key)) handleMissing(st, key, now, c);
  for (const s of live) { feedGlow(s, false); feedSeq(s); }
  seq.life = c.life;

  // 人との重なり：人物マスクを更新（手の位置は「手の前」モードで使う）
  if (c.occl !== "off" && personMask.seg) {
    const handsPx = (res.landmarks || []).map((lm) => lm.map((p) => ({ x: p.x * W, y: p.y * H })));
    const t1 = performance.now();
    personMask.update(video, now, {
      thresh: c.occlThresh, feather: c.occlFeather, handsFront: c.occl === "hands",
      hands: handsPx, handScales: (res.landmarks || []).map(handScale), handRadius: c.handRadius, W, H,
    });
    stats.segMs = stats.segMs * 0.9 + (performance.now() - t1) * 0.1;
    if (c.showMask && personMask.ready) {
      dctx.save(); dctx.globalAlpha = 0.45; dctx.globalCompositeOperation = "source-over";
      dctx.drawImage(personMask.canvas, 0, 0, W, H);
      dctx.restore();
    }
  }

  const act = [...hands.values()].find((s) => s.stroke && s.lostAt === null);
  sfx.update({
    drawing: !!act && !act.stroke.erase, erasing: !!act && act.stroke.erase,
    y: act ? anchorPt(act).y / H : 0.5, speed: act ? clamp01(act.speed / 0.8) : 0, pressure: act ? act.press : 0.5,
  });
  updateHud(c);
}

function updateHud(c) {
  // パレットのホバー表示と滞在ゲージ
  const hovered = new Map();
  for (const st of hands.values()) if (st.dwellItem && st.lostAt === null) hovered.set(st.dwellItem, st);
  const now = performance.now();
  for (const p of palItems) {
    const st = hovered.get(p);
    p.el.classList.toggle("hover", !!st);
    p.bar.style.width = st && c.dwell && !st.dwellDone && st.mode === "hover" ? Math.min(100, (now - st.dwellStart) / 7) + "%" : "0";
  }

  const st = hands.values().next().value;
  const badge = $("badge");
  let cls = "", text = "手が見つかりません";
  if (st) {
    if (st.lostAt !== null) { cls = "lost"; text = "… 見失い（つなぎ待ち）"; }
    else if (st.mode === "pen" && st.consumed) { cls = "pen"; text = "👆 選択"; }
    else if (st.mode === "pen") { cls = "pen"; text = tool.kind === "eraser" ? "🧽 消しゴム" : "✍️ 描画中"; }
    else if (st.mode === "erase") { cls = "erase"; text = "✊ 消しゴム"; }
    else text = "✋ ホバー";
  }
  badge.className = "badge " + cls; badge.textContent = text;

  const lostRate = stats.frames ? (100 * (1 - stats.handFrames / stats.frames)).toFixed(0) : 0;
  const d = st?.dbg || {};
  $("stats").textContent =
    `認識 ${stats.fps.toFixed(0)} fps / 推論 ${stats.inferMs.toFixed(1)} ms / 描画 ${stats.renderFps.toFixed(0)} fps\n` +
    `手が映っていないフレーム ${lostRate}%\n` +
    `描画中の見失い     ${stats.lostWhileDrawing}\n` +
    `  └ つないで復帰    ${stats.bridged}\n` +
    `  └ 猶予切れで切断  ${stats.breaks}\n` +
    `形の誤判定を吸収   ${stats.flickers}\n` +
    `パレット選択       ${stats.paletteClicks}\n` +
    `描画エンジン       ${glow ? glow.backend.toUpperCase() : "Canvas 2D"}\n` +
    `シーケンサー       ${seq.cells.size} マス / 発音 ${seq.notes}\n` +
    (c.occl !== "off" ? `人物の切り出し     ${personMask.error ? "失敗: " + personMask.error : personMask.ready ? stats.segMs.toFixed(1) + " ms" : "読み込み中…"}\n` : "") +
    (glow && !glow.hdr ? "※ 浮動小数点テクスチャ非対応のため光の筆は簡易表示\n" : "") +
    (st ? `\n認識: ${d.g} ${(d.gs ?? 0).toFixed(2)}\nピンチ距離: ${(d.pd ?? 0).toFixed(2)}（閾値 ${c.pinch}）  筆圧: ${st.press.toFixed(2)}` : "");
}
