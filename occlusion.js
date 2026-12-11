// 人物マスク（MediaPipe Image Segmenter）
// カメラ映像から人物を切り出し、「人のいるところでは光を隠す」ためのマスクを作る。
// マスクはアルファ値に人物らしさ（0〜1）を入れたキャンバスで、描画エンジンとペンの合成の両方が使う。

import { ImageSegmenter }
  from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.0.1/vision_bundle.mjs";

const MODELS = {
  selfie: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite",
  // 背景・髪・肌（体）・肌（顔）・服・その他の 6 クラス。1 枚目が背景
  multiclass: "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite",
};
const smoothstep = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export class PersonMask {
  constructor() {
    this.seg = null; this.model = null; this.loading = null;
    this.small = document.createElement("canvas");   // モデルの出力解像度のマスク
    this.sctx = this.small.getContext("2d");
    this.canvas = document.createElement("canvas");  // ぼかしと手の切り抜きを済ませた出力
    this.ctx = this.canvas.getContext("2d");
    this.ms = 0; this.ready = false; this.error = null;
  }

  // モデルの読み込み（切り替え時も呼ぶ）。同時に何度呼ばれても 1 回だけ読む
  load(fileset, model) {
    if (this.model === model && (this.seg || this.loading)) return this.loading;
    this.model = model; this.ready = false;
    this.seg?.close(); this.seg = null;
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: MODELS[model], delegate },
      runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
    });
    this.loading = (async () => {
      try {
        try { this.seg = await ImageSegmenter.createFromOptions(fileset, opts("GPU")); }
        catch (e) { console.warn("segmenter GPU failed, using CPU", e); this.seg = await ImageSegmenter.createFromOptions(fileset, opts("CPU")); }
        this.error = null;
      } catch (e) { console.error(e); this.error = e.message || String(e); }
      this.loading = null;
    })();
    return this.loading;
  }

  // o: { thresh, feather, handsFront, hands: [[{x,y}...21点（キャンバス座標）]], handScales: [px], handRadius, W, H }
  update(video, ts, o) {
    if (!this.seg) return false;
    const t0 = performance.now();
    let got = false;
    this.seg.segmentForVideo(video, ts, (res) => {
      const m = res.confidenceMasks?.[0];
      if (!m) return;
      const w = m.width, h = m.height, data = m.getAsFloat32Array();
      if (this.small.width !== w || this.small.height !== h) {
        this.small.width = w; this.small.height = h;
        this.img = this.sctx.createImageData(w, h);
      }
      const inv = this.model === "multiclass", lo = o.thresh - 0.15, hi = o.thresh + 0.15, px = this.img.data;
      for (let i = 0; i < w * h; i++) {
        const v = smoothstep(lo, hi, inv ? 1 - data[i] : data[i]);
        px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = 255;
        px[i * 4 + 3] = v * 255;
      }
      this.sctx.putImageData(this.img, 0, 0);
      got = true;
    });
    if (!got) return false;

    // 出力はカメラの半分の解像度で十分（描画時に拡大され、境界はぼかす）
    const k = 0.5, ow = Math.round(o.W * k), oh = Math.round(o.H * k);
    if (this.canvas.width !== ow || this.canvas.height !== oh) { this.canvas.width = ow; this.canvas.height = oh; }
    const c = this.ctx;
    c.clearRect(0, 0, ow, oh);
    c.filter = o.feather > 0 ? `blur(${o.feather * k}px)` : "none";
    c.drawImage(this.small, 0, 0, ow, oh);
    c.filter = "none";
    // 「手の前」：手のまわりだけマスクを抜き、光が手より前に見えるようにする
    if (o.handsFront && o.hands.length) {
      c.save();
      c.globalCompositeOperation = "destination-out";
      c.filter = `blur(${Math.max(2, o.feather) * k}px)`;
      c.fillStyle = "#000";
      o.hands.forEach((pts, i) => {
        const r = o.handScales[i] * 0.42 * o.handRadius * k;
        // 手のひら（手首と各指の付け根）を塗りつぶし、各関節のまわりに円を描く
        c.beginPath();
        [0, 1, 5, 9, 13, 17].forEach((j, n) => (n ? c.lineTo(pts[j].x * k, pts[j].y * k) : c.moveTo(pts[j].x * k, pts[j].y * k)));
        c.closePath(); c.fill();
        for (const p of pts) { c.beginPath(); c.arc(p.x * k, p.y * k, r * 0.55, 0, Math.PI * 2); c.fill(); }
      });
      c.restore();
    }
    this.ms = this.ms * 0.9 + (performance.now() - t0) * 0.1;
    this.ready = true;
    return true;
  }
}
