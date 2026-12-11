// 光の筆レンダラー（WebGPU 版）
// WebGL2 版（glow.js）と同じ仕組み・同じインターフェース。
// 前フレームの絵を「ずらし・滲ませ・薄めて」から新しい線を加算で足すフィードバック描画で、
// 色は HDR（rgba16float）で蓄積し、最後にブルームとトーンマップで表示用に圧縮する。
// テクスチャ座標は画像と同じく左上原点・y 下向き。

const VS = /* wgsl */ `
struct VO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> VO {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VO;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}
struct U { a: vec4f, b: vec4f, c: vec4f, d: vec4f };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var smp: sampler;
@group(0) @binding(2) var t0: texture_2d<f32>;
@group(0) @binding(3) var t1: texture_2d<f32>;
@group(0) @binding(4) var t2: texture_2d<f32>;
@group(0) @binding(5) var t3: texture_2d<f32>;
@group(0) @binding(6) var t4: texture_2d<f32>;
fn S0(uv: vec2f) -> vec4f { return textureSampleLevel(t0, smp, uv, 0.0); }
fn S1(uv: vec2f) -> vec4f { return textureSampleLevel(t1, smp, uv, 0.0); }
`;

const NOISE = /* wgsl */ `
fn hash(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn noise(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p); let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2f(1.0, 0.0)), w.x), mix(hash(i + vec2f(0.0, 1.0)), hash(i + vec2f(1.0, 1.0)), w.x), w.y);
}
fn fbm(p: vec2f) -> f32 { return noise(p) * 0.6 + noise(p * 2.1 + 5.2) * 0.3 + noise(p * 4.3 + 9.7) * 0.1; }
// スカラー場の回転（curl）は発散ゼロの流れになるので、煙のように渦を巻いて流れる
fn curl(p: vec2f) -> vec2f {
  let e = 0.02;
  let a = fbm(p + vec2f(0.0, e)); let b = fbm(p - vec2f(0.0, e));
  let c = fbm(p + vec2f(e, 0.0)); let d = fbm(p - vec2f(e, 0.0));
  return vec2f(a - b, -(c - d)) / (2.0 * e);
}
`;

// 各パスの uniform: u.a〜u.d（vec4 × 4）
const FS = {
  // a=(texel, vtexel) b=(decay, eps, spread, flowAmt) c=(time, mode, dt, aspect)
  inkAdvect: NOISE + `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let uv = i.uv;
  var d = vec2f(0.0);
  let mode = u.c.y; let dt = u.c.z;
  if (mode > 0.5 && mode < 1.5) {
    let q = vec2f(uv.x * u.c.w, uv.y) * 2.2;
    d = curl(q + vec2f(u.c.x * 0.07, u.c.x * 0.05)) * u.b.w * 0.06 * dt;
    d.y = d.y - u.b.w * 0.015 * dt;           // ほんの少し上昇（y 下向きなので負）
  } else if (mode > 1.5) {
    d = S1(uv).xy * u.a.zw * dt;
  }
  let p = uv - d;
  let tx = u.a.xy;
  var c = S0(p);
  let b = (S0(p + vec2f(tx.x, 0.0)) + S0(p - vec2f(tx.x, 0.0)) + S0(p + vec2f(0.0, tx.y)) + S0(p - vec2f(0.0, tx.y))) * 0.25;
  c = mix(c, b, u.b.z);
  return max(c * u.b.x - vec4f(u.b.y), vec4f(0.0));
}`,
  // a=(point, force) b=(radius, aspect)
  velSplat: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  var d = i.uv - u.a.xy; d.x = d.x * u.b.y;
  let g = exp(-dot(d, d) / u.b.x);
  return vec4f(S0(i.uv).xy + u.a.zw * g, 0.0, 1.0);
}`,
  // t0=vel t1=src  a=(vtexel, dt, dissipation)
  advect: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let p = i.uv - S0(i.uv).xy * u.a.xy * u.a.z;
  return S1(p) * u.a.w;
}`,
  // t0=vel a=(texel)
  divergence: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let tx = u.a.xy;
  let L = S0(i.uv - vec2f(tx.x, 0.0)).x; let R = S0(i.uv + vec2f(tx.x, 0.0)).x;
  let T = S0(i.uv - vec2f(0.0, tx.y)).y; let B = S0(i.uv + vec2f(0.0, tx.y)).y;
  return vec4f(0.5 * (R - L + B - T), 0.0, 0.0, 1.0);
}`,
  // t0=prs t1=div a=(texel)
  pressure: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let tx = u.a.xy;
  let L = S0(i.uv - vec2f(tx.x, 0.0)).x; let R = S0(i.uv + vec2f(tx.x, 0.0)).x;
  let T = S0(i.uv - vec2f(0.0, tx.y)).x; let B = S0(i.uv + vec2f(0.0, tx.y)).x;
  return vec4f((L + R + T + B - S1(i.uv).x) * 0.25, 0.0, 0.0, 1.0);
}`,
  // t0=prs t1=vel a=(texel)
  gradient: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let tx = u.a.xy;
  let L = S0(i.uv - vec2f(tx.x, 0.0)).x; let R = S0(i.uv + vec2f(tx.x, 0.0)).x;
  let T = S0(i.uv - vec2f(0.0, tx.y)).x; let B = S0(i.uv + vec2f(0.0, tx.y)).x;
  return vec4f(S1(i.uv).xy - 0.5 * vec2f(R - L, B - T), 0.0, 1.0);
}`,
  // a.x = k
  scale: `
@fragment fn fs(i: VO) -> @location(0) vec4f { return S0(i.uv) * u.a.x; }`,
  // a=(texel of src)
  down: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let h = u.a.xy * 0.5;
  return (S0(i.uv + vec2f(-h.x, -h.y)) + S0(i.uv + vec2f(h.x, -h.y)) + S0(i.uv + vec2f(-h.x, h.y)) + S0(i.uv + vec2f(h.x, h.y))) * 0.25;
}`,
  // a=(dir)
  blur: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  let dir = u.a.xy;
  var c = S0(i.uv) * 0.227027;
  c = c + (S0(i.uv + dir * 1.3846) + S0(i.uv - dir * 1.3846)) * 0.3162162;
  c = c + (S0(i.uv + dir * 3.2308) + S0(i.uv - dir * 3.2308)) * 0.0702703;
  return c;
}`,
  // t0=ink t1..t3=bloom t4=人物マスク  a=(bloom, occl)
  composite: `
@fragment fn fs(i: VO) -> @location(0) vec4f {
  var c = S0(i.uv).rgb;
  let b1 = S1(i.uv).rgb;
  let b2 = textureSampleLevel(t2, smp, i.uv, 0.0).rgb;
  let b3 = textureSampleLevel(t3, smp, i.uv, 0.0).rgb;
  let m = textureSampleLevel(t4, smp, i.uv, 0.0).a * u.a.y;
  c = c + u.a.x * (b1 * 0.6 + b2 * 0.5 + b3 * 0.4);
  c = vec3f(1.0) - exp(-c * 1.2);   // トーンマップ：重なるほど明るくなるが、白飛びはなめらか
  return vec4f(c * (1.0 - m), 1.0);
}`,
};

const SEG = /* wgsl */ `
struct SU { res: vec4f };
@group(0) @binding(0) var<uniform> su: SU;
struct SV {
  @builtin(position) pos: vec4f, @location(0) px: vec2f,
  @location(1) @interpolate(flat) a: vec2f, @location(2) @interpolate(flat) b: vec2f,
  @location(3) @interpolate(flat) wd: vec2f, @location(4) @interpolate(flat) c0: vec3f,
  @location(5) @interpolate(flat) c1: vec3f, @location(6) @interpolate(flat) ii: vec2f,
  @location(7) @interpolate(flat) cap: f32,
};
@vertex fn vs(@location(0) pos: vec2f, @location(1) A: vec2f, @location(2) B: vec2f, @location(3) Wd: vec2f,
              @location(4) C0: vec3f, @location(5) C1: vec3f, @location(6) I: vec2f, @location(7) Cap: f32) -> SV {
  var o: SV;
  o.pos = vec4f(pos.x / su.res.x * 2.0 - 1.0, 1.0 - pos.y / su.res.y * 2.0, 0.0, 1.0);
  o.px = pos; o.a = A; o.b = B; o.wd = Wd; o.c0 = C0; o.c1 = C1; o.ii = I; o.cap = Cap;
  return o;
}
// 線分の本体だけを塗る（端の丸を塗ると、つなぎ目が加算で二重になり数珠状になる）。戻り値 = (濃さ, 線分上の位置)
fn cover(v: SV) -> vec2f {
  let ba = v.b - v.a;
  let L2 = max(dot(ba, ba), 1e-4);
  let t = dot(v.px - v.a, ba) / L2;
  if (t >= 1.0 || (t < 0.0 && v.cap < 0.5)) { return vec2f(0.0, 0.0); }
  let tc = clamp(t, 0.0, 1.0);
  let d = length(v.px - v.a - ba * tc);
  let hw = mix(v.wd.x, v.wd.y, tc) * 0.5;
  return vec2f(1.0 - smoothstep(hw * 0.35, hw, d), tc);
}
@fragment fn fsAdd(v: SV) -> @location(0) vec4f {
  let r = cover(v);
  if (r.x <= 0.0) { discard; }
  let col = mix(v.c0, v.c1, r.y) * mix(v.ii.x, v.ii.y, r.y);
  return vec4f(col * r.x, r.x);
}
@fragment fn fsErase(v: SV) -> @location(0) vec4f {
  let r = cover(v);
  if (r.x <= 0.0) { discard; }
  return vec4f(0.0, 0.0, 0.0, r.x);
}
`;

const FLOATS_PER_VERT = 17;
const HDR = "rgba16float";
const UNIFORM_SLOTS = 512;

export class GlowGPU {
  static async create(canvas) {
    if (!navigator.gpu) throw new Error("このブラウザは WebGPU に対応していません");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("WebGPU のアダプターが見つかりません");
    const device = await adapter.requestDevice();
    return new GlowGPU(canvas, device);
  }

  constructor(canvas, device) {
    this.backend = "webgpu"; this.hdr = true;
    this.canvas = canvas; this.device = device;
    this.errors = 0;
    device.addEventListener("uncapturederror", (e) => { if (this.errors++ < 5) console.error("WebGPU:", e.error.message); });
    device.lost.then((info) => console.warn("WebGPU device lost:", info.message));
    this.ctx = canvas.getContext("webgpu");
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device, format: this.format, alphaMode: "opaque" });

    const F = GPUShaderStage.FRAGMENT;
    this.sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
    this.bgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: F, buffer: { type: "uniform" } },
        { binding: 1, visibility: F, sampler: { type: "filtering" } },
        ...[2, 3, 4, 5, 6].map((binding) => ({ binding, visibility: F, texture: { sampleType: "float" } })),
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.bgl] });
    this.P = {};
    for (const [name, code] of Object.entries(FS)) {
      const module = device.createShaderModule({ code: VS + code });
      this.P[name] = device.createRenderPipeline({
        layout, vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format: name === "composite" ? this.format : HDR }] },
        primitive: { topology: "triangle-list" },
      });
    }

    // 線分パイプライン（加算 / 消しゴム）
    const segModule = device.createShaderModule({ code: SEG });
    this.segBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } }] });
    const segLayout = device.createPipelineLayout({ bindGroupLayouts: [this.segBgl] });
    const attrs = [];
    let off = 0, loc = 0;
    for (const n of [2, 2, 2, 2, 3, 3, 2, 1]) {
      attrs.push({ shaderLocation: loc++, offset: off * 4, format: n === 1 ? "float32" : `float32x${n}` });
      off += n;
    }
    const segPipe = (entryPoint, blend) => device.createRenderPipeline({
      layout: segLayout,
      vertex: { module: segModule, entryPoint: "vs", buffers: [{ arrayStride: FLOATS_PER_VERT * 4, attributes: attrs }] },
      fragment: { module: segModule, entryPoint, targets: [{ format: HDR, blend }] },
      primitive: { topology: "triangle-list" },
    });
    const add = { srcFactor: "one", dstFactor: "one", operation: "add" };              // 加算合成
    const erase = { srcFactor: "zero", dstFactor: "one-minus-src-alpha", operation: "add" };
    this.segAdd = segPipe("fsAdd", { color: add, alpha: add });
    this.segErase = segPipe("fsErase", { color: erase, alpha: erase });
    this.segU = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.segBg = device.createBindGroup({ layout: this.segBgl, entries: [{ binding: 0, resource: { buffer: this.segU } }] });
    this.vbuf = null; this.vcap = 0;

    this.ubuf = device.createBuffer({ size: 256 * UNIFORM_SLOTS, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.uData = new Float32Array(16);
    this.dummy = this.texture(1, 1, "rgba8unorm", GPUTextureUsage.TEXTURE_BINDING);
    this.mask = null; this.hasMask = false;
    this.adds = []; this.erases = []; this.splats = [];
    this.time = 0;
  }

  texture(w, h, format = HDR, usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING) {
    const tex = this.device.createTexture({ size: [w, h], format, usage });
    return { tex, view: tex.createView(), w, h };
  }
  pair(w, h) {
    const p = { r: this.texture(w, h), w: this.texture(w, h) };
    p.swap = () => { [p.r, p.w] = [p.w, p.r]; };
    return p;
  }

  resize(w, h) {
    this.w = w; this.h = h;
    this.canvas.width = w; this.canvas.height = h;
    this.ink = this.pair(w, h);
    this.fw = Math.max(32, Math.round(w / 4)); this.fh = Math.max(24, Math.round(h / 4));
    this.vel = this.pair(this.fw, this.fh);
    this.prs = this.pair(this.fw, this.fh);
    this.dv = this.texture(this.fw, this.fh);
    this.bl = [2, 4, 8].map((s) => this.pair(Math.max(1, Math.round(w / s)), Math.max(1, Math.round(h / s))));
    this.device.queue.writeBuffer(this.segU, 0, new Float32Array([w, h, 0, 0]));
    this.clear();
  }

  clear() {
    const enc = this.device.createCommandEncoder();
    for (const t of [this.ink.r, this.ink.w, this.vel.r, this.vel.w, this.prs.r, this.prs.w]) {
      enc.beginRenderPass({ colorAttachments: [{ view: t.view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] }).end();
    }
    this.device.queue.submit([enc.finish()]);
  }

  // 人物マスク（アルファ＝人物らしさ）。null でオフ
  setMask(canvas) {
    if (!canvas || !canvas.width) { this.hasMask = false; return; }
    if (!this.mask || this.mask.w !== canvas.width || this.mask.h !== canvas.height) {
      this.mask = this.texture(canvas.width, canvas.height, "rgba8unorm",
        GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT);
    }
    this.device.queue.copyExternalImageToTexture({ source: canvas }, { texture: this.mask.tex }, [canvas.width, canvas.height]);
    this.hasMask = true;
  }

  // フルスクリーンパスを 1 つ記録する（target=null で画面へ）
  run(pipe, target, texs, vals) {
    if (this.uOff >= 256 * UNIFORM_SLOTS) throw new Error("uniform slots exhausted");
    const off = this.uOff; this.uOff += 256;
    this.uData.fill(0); this.uData.set(vals);
    this.device.queue.writeBuffer(this.ubuf, off, this.uData);
    const entries = [
      { binding: 0, resource: { buffer: this.ubuf, offset: off, size: 64 } },
      { binding: 1, resource: this.sampler },
    ];
    for (let k = 0; k < 5; k++) entries.push({ binding: 2 + k, resource: (texs[k] || this.dummy).view });
    const bg = this.device.createBindGroup({ layout: this.bgl, entries });
    const view = target ? target.view : this.ctx.getCurrentTexture().createView();
    const pass = this.enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }] });
    pass.setPipeline(pipe); pass.setBindGroup(0, bg); pass.draw(3); pass.end();
  }

  // 線分を追加（座標はこのレンダラーのピクセル座標、y 下向き）
  segment(s) {
    const pad = Math.max(s.w0, s.w1) * 0.5 + 2;
    const x0 = Math.min(s.a.x, s.b.x) - pad, x1 = Math.max(s.a.x, s.b.x) + pad;
    const y0 = Math.min(s.a.y, s.b.y) - pad, y1 = Math.max(s.a.y, s.b.y) + pad;
    const list = s.erase ? this.erases : this.adds;
    for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y0], [x1, y1], [x0, y1]]) {
      list.push(x, y, s.a.x, s.a.y, s.b.x, s.b.y, s.w0, s.w1, ...s.c0, ...s.c1, s.i0, s.i1, s.cap ? 1 : 0);
    }
  }
  // 流体に力を加える（point: 0..1、y 下向き / force: 流体テクセル/秒、y 下向き）
  splat(point, force) { this.splats.push({ point, force }); }

  drawSegments() {
    const nE = this.erases.length, nA = this.adds.length;
    if (!nE && !nA) return;
    const data = new Float32Array(nE + nA);
    data.set(this.erases, 0); data.set(this.adds, nE);
    if (data.byteLength > this.vcap) {
      this.vbuf?.destroy();
      this.vcap = Math.max(1 << 16, 1 << Math.ceil(Math.log2(data.byteLength)));
      this.vbuf = this.device.createBuffer({ size: this.vcap, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    this.device.queue.writeBuffer(this.vbuf, 0, data);
    const pass = this.enc.beginRenderPass({ colorAttachments: [{ view: this.ink.r.view, loadOp: "load", storeOp: "store" }] });
    pass.setBindGroup(0, this.segBg);
    pass.setVertexBuffer(0, this.vbuf);
    if (nE) { pass.setPipeline(this.segErase); pass.draw(nE / FLOATS_PER_VERT, 1, 0); }
    if (nA) { pass.setPipeline(this.segAdd); pass.draw(nA / FLOATS_PER_VERT, 1, nE / FLOATS_PER_VERT); }
    pass.end();
    this.erases.length = 0; this.adds.length = 0;
  }

  fluidStep(dt) {
    const vt = [1 / this.fw, 1 / this.fh], aspect = this.w / this.h;
    for (const s of this.splats) {
      this.run(this.P.velSplat, this.vel.w, [this.vel.r], [...s.point, ...s.force, 0.0025, aspect]);
      this.vel.swap();
    }
    this.splats.length = 0;
    this.run(this.P.advect, this.vel.w, [this.vel.r, this.vel.r], [...vt, dt, Math.exp(-dt * 0.8)]);
    this.vel.swap();
    this.run(this.P.divergence, this.dv, [this.vel.r], vt);
    this.run(this.P.scale, this.prs.w, [this.prs.r], [0.8]);
    this.prs.swap();
    for (let i = 0; i < 20; i++) {
      this.run(this.P.pressure, this.prs.w, [this.prs.r, this.dv], vt);
      this.prs.swap();
    }
    this.run(this.P.gradient, this.vel.w, [this.prs.r, this.vel.r], vt);
    this.vel.swap();
  }

  // p: { life(秒, Infinity 可), flow(0 滲む / 1 ノイズ / 2 流体), flowAmt, spread, bloom, occl(0..1) }
  frame(dt, p) {
    this.time += dt;
    this.uOff = 0;
    this.enc = this.device.createCommandEncoder();
    if (p.flow === 2) this.fluidStep(dt); else this.splats.length = 0;

    // 寿命 life 秒で明るさがおよそ 1/30 になる減衰
    const decay = Number.isFinite(p.life) ? Math.exp(-dt * Math.log(30) / p.life) : 1;
    const eps = Number.isFinite(p.life) ? 0.0004 : 0;
    this.run(this.P.inkAdvect, this.ink.w, [this.ink.r, this.vel.r], [
      1 / this.w, 1 / this.h, 1 / this.fw, 1 / this.fh,
      decay, eps, Math.min(1, p.spread * dt * 20), p.flowAmt,
      this.time, p.flow, dt, this.w / this.h,
    ]);
    this.ink.swap();
    this.drawSegments();

    // ブルーム：縮小しながらぼかした像を 3 段重ねる
    let src = this.ink.r;
    for (const lv of this.bl) {
      this.run(this.P.down, lv.r, [src], [1 / src.w, 1 / src.h]);
      this.run(this.P.blur, lv.w, [lv.r], [1 / lv.r.w, 0]);
      this.run(this.P.blur, lv.r, [lv.w], [0, 1 / lv.r.h]);
      src = lv.r;
    }
    const m = this.hasMask ? this.mask : null;
    this.run(this.P.composite, null, [this.ink.r, this.bl[0].r, this.bl[1].r, this.bl[2].r, m],
      [p.bloom, m ? p.occl || 0 : 0]);
    this.device.queue.submit([this.enc.finish()]);
  }
}
