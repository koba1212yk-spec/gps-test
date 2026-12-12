// フィルムさがし: Negs のフィルム物理シミュレーションを、
// 作者初期設定を基準にスライダーで編集するUI。
// エンジンは Negs (GPL-3.0) の worker.js / engine.js をそのまま使う。

const $ = (id) => document.getElementById(id);
const status = (t) => { $("status").textContent = t; const s2 = $("samstatus"); if (s2) s2.textContent = t; };

// ---- エンジン worker -------------------------------------------------------

let host = null;
function startHost(kind) {
  const worker = new Worker("worker.js", { type: "module" });
  const pending = new Map();
  let next = 0, dead = null;
  const fail = (e) => { if (!dead) { dead = e; for (const [, [, rej]] of pending) rej(e); pending.clear(); } };
  worker.onmessage = ({ data: { id, result, error, code, crashed } }) => {
    if (!pending.has(id)) return;
    const [resolve, reject] = pending.get(id);
    pending.delete(id);
    if (crashed) return fail(Object.assign(new Error(error || "engine crashed"), { crashed: true }));
    error ? reject(Object.assign(new Error(error), { code })) : resolve(result);
  };
  worker.onerror = (ev) => fail(new Error(ev.message || "engine stopped"));
  const call = (method, ...args) => dead ? Promise.reject(dead) : new Promise((resolve, reject) => {
    pending.set(++next, [resolve, reject]);
    worker.postMessage({ id: next, method, args });
  });
  // GitHub Pages では COOP/COEP が付けられないので threads は使わない。
  const ready = call("init", kind, false, 1);
  return { call, ready };
}

async function startEngine() {
  let kind = navigator.gpu ? "gpu" : "cpu";
  host = startHost(kind);
  try {
    const info = await host.ready;
    status(`エンジン準備完了（${info.backend}）`);
  } catch (e) {
    if (kind !== "gpu") throw e;
    host = startHost("cpu");
    const info = await host.ready;
    status(`エンジン準備完了（${info.backend}・CPU）`);
  }
  // 拡散計算のグリッドに上限を付ける（無制限だと組み合わせ次第で極端に遅くなる）
  try {
    const [side] = await host.call("limits");
    if (side) await host.call("setDiffusionGridBudget", 160 * 2 ** 20);
  } catch { /* 上限なしでも動く */ }
}

// ---- カタログとパラメータ --------------------------------------------------

let catalog = { profiles: [], defaults: {} };
const stock = (id) => catalog.profiles.find((p) => p.id === id);
const films = () => catalog.profiles.filter((p) => !p.paper);
const papers = () => catalog.profiles.filter((p) => p.paper);

function get(path, from) { return path.split(".").reduce((o, k) => o?.[k], from) ?? null; }
function set(path, value, into) {
  const keys = path.split(".");
  let o = into;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}

// 探索する連続パラメータ。正規化した [0,1] 空間で動かす。
// log: 対数スケールで写すもの。
const DIMS = [
  { path: "camera.exposure_compensation_ev", min: -1.2, max: 1.2, label: "露出" },
  { path: "enlarger.print_exposure", min: 0.55, max: 1.9, log: true, label: "プリント露出" },
  { path: "enlarger.m_filter_shift", min: -18, max: 18, label: "色（マゼンタ）" },
  { path: "enlarger.y_filter_shift", min: -18, max: 18, label: "色（イエロー）" },
  { path: "film_render.halation.halation_amount", min: 0, max: 2, label: "ハレーション" },
  { path: "film_render.halation.halation_spatial_scale", min: 0.4, max: 2.5, log: true, label: "滲みの広がり" },
  { path: "camera.diffusion_filter.strength", min: 0, max: 1.2, label: "拡散（光の散り）" },
  { path: "grain_scale", min: 0, max: 1.8, label: "粒子" },
  { path: "prep.lift", min: -10, max: 40, label: "黒の浮き" },
  { path: "prep.contrast", min: -35, max: 35, label: "コントラスト" },
  { path: "prep.saturation", min: -45, max: 45, label: "彩度" },
  { path: "print_render.glare.percent", min: 0, max: 0.07, label: "グレア" },
  { path: "enlarger.preflash_exposure", min: 0, max: 0.2, label: "プリフラッシュ" },
  // ここから先はフィルム現像の外。深度（Depth Anything V2 small）を使った後処理
  { post: "blur", label: "焦点ぼかし" },
  { post: "haze", label: "霞" },
  { post: "vignette", label: "周辺減光" },
  { post: "subStrength", label: "サブ処理の強さ" },
];
const SUB_TYPES = ["none", "fade", "mono", "blur", "dark", "cool", "grain", "haze"];
const SUB_LABEL = { none: "サブ処理なし", fade: "サブ色あせ", mono: "サブモノクロ", blur: "サブぼかし",
  dark: "サブ暗転", cool: "サブ寒色", grain: "サブ粒子", haze: "サブ霞" };
const POST_START = 13;
const DIFFUSION_FAMILIES = ["black_pro_mist", "glimmerglass", "pro_mist", "cinebloom"];

const dimValue = (dim, x) => dim.log
  ? Math.exp(Math.log(dim.min) + x * (Math.log(dim.max) - Math.log(dim.min)))
  : dim.min + x * (dim.max - dim.min);

function paramsFor(cand) {
  const params = structuredClone(catalog.defaults);
  const film = stock(cand.film);
  set("io.scan_film", !!film?.positive, params);
  set("io.rotate_cw", 0, params);
  // 同梱している分光アップサンプリングLUTは hanatos2025 のみ
  set("settings.rgb_to_raw_method", "hanatos2025", params);
  // フィルム固有のプリセット（粒子・DIR・ハレーション等）はエンジンに任せる
  for (const path of ["film_render.development_time", "print_render.development_time"]) set(path, null, params);
  cand.x.forEach((x, i) => {
    const dim = DIMS[i];
    if (dim.post || dim.path === "grain_scale") return;
    set(dim.path, dimValue(dim, x), params);
  });
  set("film_render.halation.active", true, params);
  set("print_render.glare.active", true, params);
  const diffusion = dimValue(DIMS[6], cand.x[6]);
  set("camera.diffusion_filter.active", diffusion > 0.02, params);
  set("camera.diffusion_filter.filter_family", cand.diffusion, params);
  // 粒子: フィルムの標準粒度に倍率を掛ける
  const grainScale = dimValue(DIMS[7], cand.x[7]);
  const lanes = film?.grain?.rms_granularity;
  if (Array.isArray(lanes) && lanes.length) {
    set("film_render.grain.rms_granularity", lanes.map((v) => v * grainScale), params);
  }
  return JSON.stringify(params);
}


// ---- ジャンル --------------------------------------------------------------
// ジャンルは探索の土俵（フィルム／印画紙の候補と、パラメータの中心）を決める。
// center は DIMS の添字→正規化値。指定のない次元は 0.5 中心。
const GENRES = [
  { id: "omakase", name: "おまかせ" },
  { id: "portrait", name: "人物",
    films: ["kodak_portra_160","kodak_portra_400","kodak_portra_400nc","kodak_portra_400vc","kodak_portra_800",
            "fujifilm_pro_160c","fujifilm_pro_160ns","fujifilm_pro_160s","fujifilm_pro_400h","fujifilm_pro_800z",
            "agfa_portrait_xps_160","konica_professional_160","fujifilm_astia_100f"],
    papers: ["kodak_portra_endura","fujifilm_crystal_archive_typeii","kodak_endura_premier"],
    center: { 6: 0.55, 9: 0.42, 10: 0.45 } },
  { id: "landscape", name: "風景・鮮やか",
    films: ["fujifilm_velvia_50","fujifilm_velvia_100","fujifilm_velvia_100f","kodak_ektar_100",
            "fujifilm_provia_100f","kodak_ektachrome_100","fujifilm_eterna_vivid_160",
            "fujifilm_eterna_vivid_250d","fujifilm_eterna_vivid_500","fujifilm_reala_ace"],
    center: { 4: 0.3, 7: 0.35, 9: 0.58, 10: 0.68 } },
  { id: "night", name: "夜・光",
    films: ["cinestill_800t","cinestill_400d","kodak_vision3_500t","kodak_vision3_200t",
            "kodak_portra_800","kodak_portra_800_push1","kodak_portra_800_push2",
            "fujifilm_superia_1600","kodak_exr_100t"],
    center: { 0: 0.58, 4: 0.75, 5: 0.6, 6: 0.6 } },
  { id: "cinema", name: "映画",
    films: ["kodak_vision3_50d","kodak_vision3_250d","kodak_vision3_200t","kodak_vision3_500t",
            "fujifilm_eterna_250d","fujifilm_eterna_500","fujifilm_eterna_vivid_500",
            "kodak_verita_200d","fujifilm_reala_500d"],
    papers: ["kodak_2383","kodak_2393","fujifilm_eterna_cp_3513di","fujifilm_eterna_cp_3521xd","kodak_2302"],
    center: { 9: 0.58, 10: 0.42 } },
  { id: "mono", name: "モノクロ",
    films: ["fujifilm_acros_100_ii","ilford_delta_3200","ilford_fp4_plus","ilford_hp5_plus",
            "kodak_doublex","kodak_tmax_100","kodak_trix400_d76_8min","kodak_trix"],
    papers: ["ilford_mgrc_deluxe_grade2","kodak_ultra_endura","kodak_supra_endura"],
    center: { 7: 0.6, 9: 0.62 } },
  { id: "memory", name: "記憶・レトロ",
    films: ["kodak_gold_200","kodak_ultramax_400","fujifilm_xtra_400","fujifilm_c200",
            "fujifilm_superia_200","kodak_kodacolor_100","lomography_color_100","harman_phoenix_200"],
    center: { 4: 0.62, 6: 0.5, 7: 0.62, 8: 0.68, 10: 0.4, 11: 0.55, 12: 0.45, 13: 0.55, 14: 0.5, 15: 0.5 } },
  { id: "airy", name: "淡い",
    films: ["fujifilm_pro_400h","kodak_portra_160","kodak_portra_400","fujifilm_astia_100f",
            "fujifilm_sensia_100","fujifilm_pro_160ns"],
    papers: ["kodak_portra_endura","fujifilm_crystal_archive_typeii"],
    center: { 0: 0.62, 8: 0.6, 9: 0.36, 10: 0.36 } },
];
let genre = GENRES[0];
const genreFilms = () => genre.films ? films().filter((f) => genre.films.includes(f.id)) : films();
const genrePapers = () => genre.papers ? papers().filter((p) => genre.papers.includes(p.id)) : papers();
const genreCenter = (i) => genre.center?.[i] ?? (i === 16 ? 0.6 : i >= POST_START ? 0.18 : 0.5);

// OSSカメラ（PhotonCamera等）の初期設定を翻訳した初期候補
function ossDefaults() {
  const base = (film, paper, over) => {
    const x = DIMS.map((_, i) => genreCenter(i));
    for (const [k, v] of Object.entries(over)) x[k] = v;
    return { film, paper, diffusion: "black_pro_mist", subType: "none", x, tag: "OSS初期" };
  };
  return [
    base("fujifilm_pro_400h", "fujifilm_crystal_archive_typeii", { 0: 0.55, 9: 0.42, 10: 0.42 }), // 富士NC風
    base("kodak_ektar_100", "kodak_supra_endura", { 9: 0.6, 10: 0.62 }),                        // Leica風（鮮やか・高コントラスト）
    base("kodak_portra_400", "kodak_portra_endura", { 6: 0.35, 9: 0.45, 10: 0.45 }),            // ポートレート標準
    base("kodak_gold_200", "kodak_supra_endura", { 4: 0.5, 8: 0.6, 10: 0.55 }),                 // 記憶・レトロ寄り
  ];
}

// ---- 深度（パーツ分解ラボと同じ Depth Anything V2 small）-------------------

let depthMap = null;
let currentFile = null;
let ortPromise = null;
function getOrt() {
  ortPromise ??= import("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/ort.all.min.mjs")
    .then((ort) => { ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/"; ort.env.wasm.proxy = true; return ort; });
  return ortPromise;
} // { data: Float32Array(0=遠い..1=近い), w, h, focus }

async function estimateDepth(file) {
  depthMap = null;
  try {
    status("深度モデルを読み込み中…（初回は約27MBのダウンロード）");
    const ort = await getOrt();
    const modelUrl = "https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_quantized.onnx";
    const buf = await (await fetch(modelUrl)).arrayBuffer();
    let session;
    try {
      session = await ort.InferenceSession.create(buf, { executionProviders: ["webgpu"] });
    } catch {
      session = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
    }
    status("深度を計算中…");
    const bmp = await createImageBitmap(file);
    const scale = 518 / Math.max(bmp.width, bmp.height);
    const w = Math.max(14, Math.round(bmp.width * scale / 14) * 14);
    const h = Math.max(14, Math.round(bmp.height * scale / 14) * 14);
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const cx2 = cv.getContext("2d", { willReadFrequently: true });
    cx2.drawImage(bmp, 0, 0, w, h);
    const px = cx2.getImageData(0, 0, w, h).data;
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    const input = new Float32Array(3 * w * h);
    for (let i = 0; i < w * h; i++) {
      for (let c = 0; c < 3; c++) input[c * w * h + i] = (px[i * 4 + c] / 255 - mean[c]) / std[c];
    }
    const feeds = { [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, h, w]) };
    const out = await session.run(feeds);
    const pred = out[session.outputNames[0]];
    const [oh, ow] = pred.dims.slice(-2);
    const raw = pred.data;
    let mn = Infinity, mx = -Infinity;
    for (const v of raw) { if (v < mn) mn = v; if (v > mx) mx = v; }
    const data = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = (raw[i] - mn) / (mx - mn || 1);
    // 焦点面：中央付近の深度の中央値（被写体が中央にいる前提）
    const samples = [];
    for (let y = (oh * 0.35) | 0; y < oh * 0.65; y += 4)
      for (let x = (ow * 0.35) | 0; x < ow * 0.65; x += 4) samples.push(data[y * ow + x]);
    samples.sort((a, b) => a - b);
    depthMap = { data, w: ow, h: oh, focus: samples[samples.length >> 1] ?? 0.5 };
    drawDepthView();
    status("");
  } catch (e) {
    console.warn("深度推定に失敗、後処理なしで続行", e);
    depthMap = null;
    status(`深度が使えないため、ぼかし・霞なしで表示します（${e.message}）`);
  }
}


// 深度マップの可視化：近い=赤、遠い=青、焦点面の帯を白く光らせる
function drawDepthView() {
  if (!depthMap) return;
  const { data, w, h, focus } = depthMap;
  const cv = $("depthcanvas");
  cv.width = w; cv.height = h;
  const ctx = cv.getContext("2d");
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const d = data[i]; // 1=近い
    // 青(遠)→緑→黄→赤(近) の色相回転
    const hue = (1 - d) * 240;
    const [r, g, b] = hsl(hue, 85, 50);
    const band = Math.max(0, 1 - Math.abs(d - focus) * 14); // 焦点面の帯
    img.data[i * 4]     = r + (255 - r) * band * 0.75;
    img.data[i * 4 + 1] = g + (255 - g) * band * 0.75;
    img.data[i * 4 + 2] = b + (255 - b) * band * 0.75;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}
$("depthtoggle").onclick = () => {
  const v = $("depthview");
  v.classList.toggle("hidden");
  $("depthtoggle").textContent = v.classList.contains("hidden") ? "深度の分解を見る" : "深度の分解を隠す";
};


// サブは自動主役（SAM）で決まる。主役の外側がサブ。
let manualMain = false; // 手動で決めた主役は自動主役チェックと独立
const hasSub = () => !!autoMainMask && (manualMain || autoMainOn());

// サブ領域のマスク（対象サイズ、境界をぼかした 0..1）
function subMask(W, H) {
  if (!hasSub()) return null;
  // 自動主役：主役マスクの外側がサブ。拡大とぼかしは手計算
  // （canvasのfilterぼかしは端末によって格子状の筋が出るため使わない）
  const { data: md, w: mw, h: mh } = autoMainMask;
  let mask = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(mh - 1.001, y / H * mh);
    const y0 = Math.floor(sy), fy = sy - y0;
    for (let x = 0; x < W; x++) {
      const sx = Math.min(mw - 1.001, x / W * mw);
      const x0 = Math.floor(sx), fx = sx - x0;
      const v = md[y0 * mw + x0] * (1 - fx) * (1 - fy) + md[y0 * mw + x0 + 1] * fx * (1 - fy)
              + md[(y0 + 1) * mw + x0] * (1 - fx) * fy + md[(y0 + 1) * mw + x0 + 1] * fx * fy;
      mask[y * W + x] = 1 - v;
    }
  }
  const r = Math.max(1, Math.round(W / 240));
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      let acc = 0;
      for (let x = -r; x <= r; x++) acc += mask[y * W + Math.min(W - 1, Math.max(0, x))];
      for (let x = 0; x < W; x++) {
        tmp[y * W + x] = acc / (2 * r + 1);
        acc += mask[y * W + Math.min(W - 1, x + r + 1)] - mask[y * W + Math.max(0, x - r)];
      }
    }
    const out = new Float32Array(W * H);
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
      for (let y = 0; y < H; y++) {
        out[y * W + x] = acc / (2 * r + 1);
        acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
      }
    }
    mask = out;
  }
  return mask;
}

// ---- 顕著性（目が行く所）＋SAM自動主役＋主役 --------------------------

let salMap = null;      // { data: Float32Array 0..1, w, h, aspect }
let autoMainMask = null; // { data: Float32Array 0..1（主役）, w, h }
const autoMainOn = () => $("automain").checked;

async function fetchModel(url, label = "モデル") {
  try {
    const cache = await caches.open("filmsearch-models-v1");
    const hit = await cache.match(url);
    if (hit) return await hit.arrayBuffer();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    const reader = res.body.getReader();
    const chunks = []; let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      if (total) status(`${label}を読み込み中… ${Math.round(got / total * 100)}%（${(got/1048576).toFixed(1)} / ${(total/1048576).toFixed(1)}MB）`);
      else status(`${label}を読み込み中… ${(got/1048576).toFixed(1)}MB`);
    }
    const buf = new Uint8Array(got); let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    cache.put(url, new Response(buf.slice()));
    return buf.buffer;
  } catch (e) {
    if (e.message && e.message.startsWith("HTTP")) throw e;
    return await (await fetch(url)).arrayBuffer();
  }
}
async function ortSession(url, wasmOnly = false, label = "モデル") {
  const ort = await getOrt();
  const buf = await fetchModel(url, label);
  if (wasmOnly) return await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
  try { return await ort.InferenceSession.create(buf.slice(0), { executionProviders: ["webgpu"] }); }
  catch { return await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] }); }
}
async function imageTensor(file, w, h, mean, std) {
  const bmp = await createImageBitmap(file);
  const cv = document.createElement("canvas");
  cv.width = w; cv.height = h;
  const cx2 = cv.getContext("2d", { willReadFrequently: true });
  cx2.drawImage(bmp, 0, 0, w, h);
  const px = cx2.getImageData(0, 0, w, h).data;
  const input = new Float32Array(3 * w * h);
  for (let i = 0; i < w * h; i++)
    for (let c = 0; c < 3; c++)
      input[c * w * h + i] = std ? (px[i * 4 + c] / 255 - mean[c]) / std[c] : px[i * 4 + c] / 127.5 - 1;
  return { input, bmp };
}
const IMAGENET_MEAN = [0.485, 0.456, 0.406], IMAGENET_STD = [0.229, 0.224, 0.225];

async function estimateSaliency(file) {
  salMap = null;
  try {
    const ort = await getOrt();
    const url = "https://huggingface.co/BritishWerewolf/U-2-Netp/resolve/main/onnx/model.onnx";
    const { input, bmp } = await imageTensor(file, 320, 320, IMAGENET_MEAN, IMAGENET_STD);
    let out;
    const buf = await fetchModel(url);
    const session = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
    const inputCopy = input.slice();
    try {
      out = await session.run({ [session.inputNames[0]]:
        new ort.Tensor("float32", input, [1, 3, 320, 320]) });
    } catch {
      // 裏側ワーカーの初回実行だけ入力が空になることがあるので1回だけ再実行
      out = await session.run({ [session.inputNames[0]]:
        new ort.Tensor("float32", inputCopy, [1, 3, 320, 320]) });
    }
    const raw = out[session.outputNames[0]].data;
    let mn = Infinity, mx = -Infinity;
    for (const v of raw) { if (v < mn) mn = v; if (v > mx) mx = v; }
    const data = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) data[i] = (raw[i] - mn) / (mx - mn || 1);
    salMap = { data, w: 320, h: 320, aspect: bmp.width / bmp.height };
    drawSalView();
  } catch (e) {
    console.warn("顕著性推定に失敗", e);
    $("salnote").textContent = `目が行く所の計算に失敗しました（${e.message}）`;
  }
}

function drawSalView() {
  if (salMap && !salMap.smoothed) {
    const { data, w, h } = salMap;
    const out = new Float32Array(data.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && xx < w && yy >= 0 && yy < h) { s += data[yy * w + xx]; n++; }
      }
      out[y * w + x] = s / n;
    }
    salMap = { ...salMap, data: out, smoothed: true };
  }
  if (!salMap) return;
  const { data, w, h, aspect } = salMap;
  const cv = $("salcanvas");
  cv.width = 512; cv.height = Math.round(512 / aspect);
  const small = document.createElement("canvas");
  small.width = w; small.height = h;
  const sctx = small.getContext("2d");
  const img = sctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const [r, g, b] = hsl((1 - data[i]) * 240, 90, 15 + data[i] * 40);
    img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b; img.data[i * 4 + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);
  const ctx = cv.getContext("2d");
  ctx.drawImage(small, 0, 0, cv.width, cv.height);
  if (autoMainMask) { // 主役マスクの輪郭代わりに半透明の白を重ねる
    const mc = document.createElement("canvas");
    mc.width = autoMainMask.w; mc.height = autoMainMask.h;
    const mctx = mc.getContext("2d");
    const mimg = mctx.createImageData(mc.width, mc.height);
    for (let i = 0; i < mc.width * mc.height; i++) {
      mimg.data[i * 4] = mimg.data[i * 4 + 1] = mimg.data[i * 4 + 2] = 255;
      mimg.data[i * 4 + 3] = autoMainMask.data[i] * 110;
    }
    mctx.putImageData(mimg, 0, 0);
    ctx.drawImage(mc, 0, 0, cv.width, cv.height);
  }
}
$("saltoggle").onclick = () => {
  const v = $("salview");
  v.classList.toggle("hidden");
  $("saltoggle").textContent = v.classList.contains("hidden") ? "目が行く所を見る" : "目が行く所を隠す";
};

let samEnc = null, samDec = null, samModel = "slim";
const SAM_MODELS = {
  slim: { name: "軽量（SlimSAM）",
    enc: "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/vision_encoder_quantized.onnx",
    dec: "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/prompt_encoder_mask_decoder_quantized.onnx" },
  base: { name: "高精度（SAM ViT-B）",
    enc: "https://huggingface.co/Xenova/sam-vit-base/resolve/main/onnx/vision_encoder_quantized.onnx",
    dec: "https://huggingface.co/Xenova/sam-vit-base/resolve/main/onnx/prompt_encoder_mask_decoder_quantized.onnx" },
};
async function loadSamSessions() {
  // SAMはWebGPUだとマスクが点々状に壊れる端末があるのでWASM固定
  const m = SAM_MODELS[samModel];
  samEnc ??= await ortSession(m.enc, true, `SAM（${m.name}）`);
  samDec ??= await ortSession(m.dec, true, `SAM（${m.name}）`);
  return [samEnc, samDec];
}
async function estimateSamMain(file, prompt = null) {
  autoMainMask = null;
  if (!prompt && !salMap) return;
  try {
    status(samEnc ? "SAM処理中… 10%（準備）" : `SAMモデルを読み込み中…（${SAM_MODELS[samModel].name}、初回だけ）`);
    const ort = await getOrt();
    const bmp = await createImageBitmap(file);
    const scale = 1024 / Math.max(bmp.width, bmp.height);
    const nw = Math.round(bmp.width * scale), nh = Math.round(bmp.height * scale);
    const cv = document.createElement("canvas");
    cv.width = 1024; cv.height = 1024;
    const cx2 = cv.getContext("2d", { willReadFrequently: true });
    cx2.fillStyle = "#000"; cx2.fillRect(0, 0, 1024, 1024);
    cx2.drawImage(bmp, 0, 0, nw, nh);
    const px = cx2.getImageData(0, 0, 1024, 1024).data;
    const input = new Float32Array(3 * 1024 * 1024);
    for (let i = 0; i < 1024 * 1024; i++)
      for (let c = 0; c < 3; c++)
        input[c * 1024 * 1024 + i] = (px[i * 4 + c] / 255 - IMAGENET_MEAN[c]) / IMAGENET_STD[c];
    const [enc, dec] = await loadSamSessions();
    status("SAM処理中… 40%（画像を解析中）");
    const encOut = await enc.run({ pixel_values: new ort.Tensor("float32", input, [1, 3, 1024, 1024]) });
    let pts, labels;
    if (prompt) {
      // 手動：正規化座標（0..1）の点/枠。枠はラベル2=左上、3=右下
      pts = prompt.points.map(([x, y]) => [x * nw, y * nh]);
      labels = prompt.labels;
    } else {
      // 自動：顕著性の熱い領域から最大8点をサンプル
      const hot = [];
      for (let i = 0; i < salMap.w * salMap.h; i++) if (salMap.data[i] > 0.6) hot.push(i);
      if (!hot.length) hot.push(salMap.data.indexOf(Math.max(...salMap.data)));
      pts = [];
      const nPts = Math.min(8, hot.length);
      for (let k = 0; k < nPts; k++) {
        const i = hot[Math.floor(k * hot.length / nPts)];
        pts.push([(i % salMap.w) / salMap.w * nw, Math.floor(i / salMap.w) / salMap.h * nh]);
      }
      labels = pts.map(() => 1);
    }
    status("SAM処理中… 75%（輪郭を切り取り中）");
    const decOut = await dec.run({
      input_points: new ort.Tensor("float32", new Float32Array(pts.flat()), [1, 1, pts.length, 2]),
      input_labels: new ort.Tensor("int64", new BigInt64Array(labels.map((v) => BigInt(v))), [1, 1, pts.length]),
      image_embeddings: encOut.image_embeddings,
      image_positional_embeddings: encOut.image_positional_embeddings,
    });
    const iou = decOut.iou_scores.data;
    // 枠指定時は、枠より大きく広がったマスクを避ける（全体を主役にしない）
    let best = 0;
    const boxArea = prompt && prompt.labels.includes(2)
      ? Math.abs(prompt.points[1][0] - prompt.points[0][0]) * Math.abs(prompt.points[1][1] - prompt.points[0][1])
      : null;
    const maskArea = (k) => {
      const m = decOut.pred_masks.data;
      const mw0 = Math.max(1, Math.round(256 * nw / 1024)), mh0 = Math.max(1, Math.round(256 * nh / 1024));
      let n = 0;
      for (let y = 0; y < mh0; y++) for (let x = 0; x < mw0; x++)
        if (m[k * 256 * 256 + y * 256 + x] > 0) n++;
      return n / (mw0 * mh0);
    };
    let bestScore = -Infinity;
    for (let k = 0; k < 3; k++) {
      let s = iou[k];
      if (boxArea !== null) {
        const a = maskArea(k);
        if (a > boxArea * 1.6) s -= (a - boxArea * 1.6) * 2;
      }
      if (s > bestScore) { bestScore = s; best = k; }
    }
    const masks = decOut.pred_masks.data; // [1,1,3,256,256]、1024空間の1/4
    const mw = Math.max(1, Math.round(256 * nw / 1024)), mh = Math.max(1, Math.round(256 * nh / 1024));
    const data = new Float32Array(mw * mh);
    for (let y = 0; y < mh; y++)
      for (let x = 0; x < mw; x++)
        data[y * mw + x] = masks[best * 256 * 256 + y * 256 + x] > 0 ? 1 : 0;
    // 孤立した点状ノイズを多数決で除去（マスクが点々になる端末対策）
    for (let pass = 0; pass < 2; pass++) {
      const src2 = Float32Array.from(data);
      for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
        let n = 0, c = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= mw || yy >= mh) continue;
          c++; if (src2[yy * mw + xx] > 0.5) n++;
        }
        data[y * mw + x] = n * 2 > c ? 1 : 0;
      }
    }
    autoMainMask = { data, w: mw, h: mh };
    drawSalView();
    status("SAM処理完了 100%");
  } catch (e) {
    console.warn("SAM自動主役に失敗", e);
    autoMainMask = null;
    status(`SAMで囲めませんでした（${e.message}）`);
  }
}

// ---- 手動主役選択（枠をドラッグ／タップで点） --------------------------------
let manualDrag = null;

$("bokeh").oninput = () => {
  bokehLevel = $("bokeh").value / 100;
  $("bokehval").textContent = $("bokeh").value + "%";
};
$("bokeh").onchange = async () => { await renderPreview(); };
$("farthresh").oninput = () => {
  farThresh = $("farthresh").value / 100;
  $("farthreshval").textContent = $("farthresh").value + "%";
};
$("farthresh").onchange = async () => { await renderPreview(); };
$("manualmain").onclick = async () => {
  if (!currentFile || busy) return;
  const view = $("manualview");
  view.classList.toggle("hidden");
  if (view.classList.contains("hidden")) return;
  const bmp = await createImageBitmap(currentFile);
  const cv = $("manualcanvas");
  const s = 720 / Math.max(bmp.width, bmp.height);
  cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
  cv.getContext("2d").drawImage(bmp, 0, 0, cv.width, cv.height);
  cv._bmp = bmp;
};
function manualPos(e) {
  const cv = $("manualcanvas");
  const r = cv.getBoundingClientRect();
  return [Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
          Math.min(1, Math.max(0, (e.clientY - r.top) / r.height))];
}
function manualDrawBox(a, b) {
  const cv = $("manualcanvas");
  const ctx = cv.getContext("2d");
  ctx.drawImage(cv._bmp, 0, 0, cv.width, cv.height);
  ctx.strokeStyle = "#ffcc33"; ctx.lineWidth = 3;
  ctx.strokeRect(a[0] * cv.width, a[1] * cv.height,
                 (b[0] - a[0]) * cv.width, (b[1] - a[1]) * cv.height);
}
$("manualcanvas").addEventListener("pointerdown", (e) => {
  manualDrag = manualPos(e);
  e.target.setPointerCapture(e.pointerId);
});
$("manualcanvas").addEventListener("pointermove", (e) => {
  if (manualDrag) manualDrawBox(manualDrag, manualPos(e));
});
let manualPrompt = null; // 囲んだだけでは起動しない。決定ボタンでSAM実行
$("manualcanvas").addEventListener("pointerup", (e) => {
  if (!manualDrag) return;
  const a = manualDrag, b = manualPos(e);
  manualDrag = null;
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]);
  const y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  if (x1 - x0 < 0.02 && y1 - y0 < 0.02) {
    manualPrompt = { points: [[x0, y0]], labels: [1] }; // タップ＝点
    manualDrawBox([x0, y0], [x0 + 0.01, y0 + 0.01]);
  } else {
    manualPrompt = { points: [[x0, y0], [x1, y1], [(x0 + x1) / 2, (y0 + y1) / 2]], labels: [2, 3, 1] };
  }
  $("manualdecide").disabled = false;
  status("枠ができたら「決定」でSAMを起動します");
});
$("manualdecide").onclick = async () => {
  if (!manualPrompt || busy || !currentFile) return;
  $("manualdecide").disabled = true;
  manualMain = true;
  await estimateSamMain(currentFile, manualPrompt);
  drawMaskView();
  if (autoMainMask) {
    if (current && current.subType === "none") { current.subType = "fade"; current.x[16] = 0.6; syncControls(); }
    await renderPreview();
  }
};
// 識別された主役を深度ビューみたいに表示（主役=明るく色付き、サブ=暗く）
function drawMaskView() {
  const view = $("maskview");
  if (!autoMainMask || !currentFile) { view.classList.add("hidden"); return; }
  view.classList.remove("hidden");
  createImageBitmap(currentFile).then((bmp) => {
    const cv = $("maskcanvas");
    const s = 720 / Math.max(bmp.width, bmp.height);
    cv.width = Math.round(bmp.width * s); cv.height = Math.round(bmp.height * s);
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, cv.width, cv.height);
    const img = ctx.getImageData(0, 0, cv.width, cv.height);
    const { data: md, w: mw, h: mh } = autoMainMask;
    for (let y = 0; y < cv.height; y++) {
      const my = Math.min(mh - 1, Math.floor(y / cv.height * mh));
      for (let x = 0; x < cv.width; x++) {
        const mx = Math.min(mw - 1, Math.floor(x / cv.width * mw));
        const i = (y * cv.width + x) * 4;
        if (md[my * mw + mx] > 0.5) {
          img.data[i] = Math.min(255, img.data[i] * 0.6 + 255 * 0.4);
          img.data[i + 1] = img.data[i + 1] * 0.6 + 180 * 0.4;
          img.data[i + 2] = img.data[i + 2] * 0.6;
        } else {
          img.data[i] *= 0.35; img.data[i + 1] *= 0.35; img.data[i + 2] = img.data[i + 2] * 0.35 + 40;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  });
}

$("sammodel").onchange = () => {
  samModel = $("sammodel").value;
  samEnc = null; samDec = null;
  status(`SAMモデルを${SAM_MODELS[samModel].name}に切り替えました（次回使用時に読み込み）`);
};
$("automain").onchange = async () => {
  if (!photo) return;
  if (autoMainOn() && !autoMainMask && currentFile) { await estimateSamMain(currentFile); drawMaskView(); }
  await renderPreview();
};

// 深度を対象サイズへ最近傍で引き伸ばす
function depthAt(x, y, W, H) {
  const sx = Math.min(depthMap.w - 1, (x / W * depthMap.w) | 0);
  const sy = Math.min(depthMap.h - 1, (y / H * depthMap.h) | 0);
  return depthMap.data[sy * depthMap.w + sx];
}

// フィルム現像後の後処理：焦点ぼかし・霞・周辺減光を候補の軸で適用する

// 手計算のぼかし（canvasのfilterぼかしは端末によってドット格子が出る）
function blurredData(canvas, radius) {
  const W = canvas.width, H = canvas.height;
  const src = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H);
  const r = Math.max(1, Math.round(radius));
  let data = new Float32Array(src.data);
  for (let pass = 0; pass < 2; pass++) {
    const tmp = new Float32Array(data.length);
    for (let y = 0; y < H; y++) {
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        for (let x = -r; x <= r; x++) acc += data[(y * W + Math.min(W - 1, Math.max(0, x))) * 4 + c];
        for (let x = 0; x < W; x++) {
          tmp[(y * W + x) * 4 + c] = acc / (2 * r + 1);
          acc += data[(y * W + Math.min(W - 1, x + r + 1)) * 4 + c]
               - data[(y * W + Math.max(0, x - r)) * 4 + c];
        }
      }
    }
    const out = new Float32Array(data.length);
    for (let x = 0; x < W; x++) {
      for (let c = 0; c < 3; c++) {
        let acc = 0;
        for (let y = -r; y <= r; y++) acc += tmp[(Math.min(H - 1, Math.max(0, y)) * W + x) * 4 + c];
        for (let y = 0; y < H; y++) {
          out[(y * W + x) * 4 + c] = acc / (2 * r + 1);
          acc += tmp[(Math.min(H - 1, y + r + 1) * W + x) * 4 + c]
               - tmp[(Math.max(0, y - r) * W + x) * 4 + c];
        }
      }
    }
    data = out;
  }
  return { data };
}


function focusDepth() {
  if (autoMainMask && depthMap) {
    const vals = [];
    const { data: md, w: mw, h: mh } = autoMainMask;
    for (let y = 0; y < mh; y += 2) for (let x = 0; x < mw; x += 2) {
      if (md[y * mw + x] > 0.5) vals.push(depthAt(x / mw * 720, y / mh * 720, 720, 720));
    }
    if (vals.length > 20) { vals.sort((a, b) => a - b); return vals[vals.length >> 1]; }
  }
  return depthMap?.focus ?? 0.5;
}
let bokehLevel = 1; // 手動ボケレベル（スライダー、0..2）
let farThresh = 0.3; // 遠景ボケの閾値（深度がこれより遠い部分だけぼかす）

function applyPost(canvas, cand) {
  const blurAmt = Math.min(1.6, cand.x[13] * bokehLevel), hazeAmt = cand.x[14], vigAmt = cand.x[15];
  const focus = depthMap ? focusDepth() : 0.5;
  const subAmt = cand.x[16] ?? 0.5;
  const doSub = hasSub() && cand.subType && cand.subType !== "none" && subAmt >= 0.02;
  if (blurAmt < 0.02 && hazeAmt < 0.02 && vigAmt < 0.02 && !doSub) return canvas;
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext("2d");
  const sharp = ctx.getImageData(0, 0, W, H);
  // 奥ボケと手前ボケは別半径。手前の方が大きく広がる（光学の非対称）
  let blurred = null, blurredFg = null;
  if (depthMap && blurAmt >= 0.02) {
    blurred = blurredData(canvas, blurAmt * 20 * W / 720);
    blurredFg = blurredData(canvas, blurAmt * 36 * W / 720);
  }
  const out = sharp.data, bl = blurred?.data, blFg = blurredFg?.data;
  const mask = hasSub() ? subMask(W, H) : null;
  let subBlurred = null;
  if (mask && cand.subType === "blur") subBlurred = blurredData(canvas, 14 * W / 720).data;
  const cx = W / 2, cy = H / 2, maxR = Math.hypot(cx, cy);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (depthMap) {
        const d = depthAt(x, y, W, H); // 1=近い
        if (bl) {
          // 深度は逆数系（1=近い）。奥は頭打ち、手前は急激に大きくなる
          // 遠景だけボケ：一番遠い部分だけを、境界はS字で滑らかにぼかす
          const smooth = (t) => { t = Math.min(1, Math.max(0, t)); return t * t * (3 - 2 * t); };
          if (bl && d < farThresh) {
            const m = smooth((farThresh - d) * 4) * Math.min(1, blurAmt);
            out[i]     += (bl[i]     - out[i])     * m;
            out[i + 1] += (bl[i + 1] - out[i + 1]) * m;
            out[i + 2] += (bl[i + 2] - out[i + 2]) * m;
          }
        }
        if (hazeAmt >= 0.02) {
          const far = Math.max(0, focus - d) * 1.6;
          const m = Math.min(1, far) * hazeAmt * 0.55;
          out[i]     += (242 - out[i])     * m;
          out[i + 1] += (236 - out[i + 1]) * m;
          out[i + 2] += (224 - out[i + 2]) * m;
        }
      }
      if (mask) {
        const m = mask[y * W + x] * subAmt;
        if (m > 0.003) {
          const r0 = out[i], g0 = out[i + 1], b0 = out[i + 2];
          const gray = 0.299 * r0 + 0.587 * g0 + 0.114 * b0;
          let r1 = r0, g1 = g0, b1 = b0;
          switch (cand.subType) {
            case "fade": r1 = gray + (r0 - gray) * 0.35 + 28; g1 = gray + (g0 - gray) * 0.35 + 26; b1 = gray + (b0 - gray) * 0.35 + 22; break;
            case "mono": r1 = g1 = b1 = gray; break;
            case "dark": r1 = r0 * 0.5; g1 = g0 * 0.5; b1 = b0 * 0.52; break;
            case "cool": r1 = r0 * 0.82; g1 = g0 * 0.95; b1 = Math.min(255, b0 * 1.18 + 10); break;
            case "haze": r1 = r0 + (242 - r0) * 0.6; g1 = g0 + (236 - g0) * 0.6; b1 = b0 + (224 - b0) * 0.6; break;
            case "grain": { const nz = (Math.random() - 0.5) * 90; r1 = r0 + nz; g1 = g0 + nz; b1 = b0 + nz; break; }
            case "blur": if (subBlurred) { r1 = subBlurred[i]; g1 = subBlurred[i + 1]; b1 = subBlurred[i + 2]; } break;
          }
          out[i]     += (r1 - r0) * m;
          out[i + 1] += (g1 - g0) * m;
          out[i + 2] += (b1 - b0) * m;
        }
      }
      if (vigAmt >= 0.02) {
        const r = Math.hypot(x - cx, y - cy) / maxR;
        const m = 1 - vigAmt * 0.55 * Math.max(0, r - 0.45) / 0.55;
        out[i] *= m; out[i + 1] *= m; out[i + 2] *= m;
      }
    }
  }
  ctx.putImageData(sharp, 0, 0);
  return canvas;
}

const CROP = { x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: "original", custom: [5, 4] };

function drawRgba(canvas, r) {
  canvas.width = r.width;
  canvas.height = r.height;
  const ctx = canvas.getContext("2d");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(r.rgba), r.width, r.height), 0, 0);
}



// ---- 編集状態 --------------------------------------------------------------
let photo = null;
let busy = false;
let current = null;      // 現在の編集設定 {film,paper,diffusion,subType,x}
let basePreset = null;   // 適用中のプリセット（差分学習の基準）
let baseName = "Negs初期設定（作者設定）";
let renderTimer = null;
let renderQueued = false;
const rand = (n) => Math.floor(Math.random() * n);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

// catalog.defaults（Negs作者の初期値）を正規化xへ逆写像する
function authorPreset() {
  const d = catalog.defaults;
  const inv = (dim, v) => clamp01(dim.log
    ? (Math.log(v) - Math.log(dim.min)) / (Math.log(dim.max) - Math.log(dim.min))
    : (v - dim.min) / (dim.max - dim.min));
  const x = DIMS.map((dim) => {
    if (dim.post) return dim.post === "subStrength" ? 0.6 : 0;
    if (dim.path === "grain_scale") return inv(dim, 1);
    if (dim.path === "camera.diffusion_filter.strength")
      return get("camera.diffusion_filter.active", d) ? inv(dim, get(dim.path, d) ?? 0) : 0;
    const v = get(dim.path, d);
    return v == null ? 0.5 : inv(dim, v);
  });
  return { film: "kodak_portra_400", paper: "kodak_portra_endura",
           diffusion: get("camera.diffusion_filter.filter_family", d) ?? "black_pro_mist",
           subType: "none", x };
}

const OSS_NAMES = ["富士NC風", "Leica風", "ポートレート標準", "記憶・レトロ寄り"];
function allPresets() {
  const list = [{ name: "Negs初期設定（作者設定）", make: authorPreset },
    { name: "記憶の窓", make: () => {
      const base = authorPreset();
      // ハレーション大・拡散・粗い粒子・青い影・浮いた黒
      const x = [...base.x];
      x[0] = 0.42;  // 露出少し下げ
      x[4] = 0.9;   // ハレーション量
      x[5] = 0.8;   // 滲みの広がり
      x[6] = 0.45;  // 拡散控えめ
      x[7] = 0.9;   // 粒子粗く
      x[8] = 0.25;  // 黒は沈める
      x[9] = 0.7;   // コントラスト強め
      x[10] = 0.85; // 彩度強め
      x[3] = 0.25;  // イエロー→青側
      x[2] = 0.6;   // マゼンタ少し
      x[11] = 0.1;  // グレアほぼなし
      return { ...base, film: "cinestill_800t", x };
    } }];
  return list;
}

// ---- 好み学習（編集差分、localStorageで写真をまたぐ） -----------------------
const PREF_KEY = "filmsearch-preference-v1";
let pref = { ideal: null, count: 0, films: {}, papers: {} };
try { Object.assign(pref, JSON.parse(localStorage.getItem(PREF_KEY) ?? "{}")); } catch {}
function learnFromEdit() {
  if (!current || !basePreset) return;
  const diff = current.x.map((v, i) => v - basePreset.x[i]);
  if (diff.every((v) => Math.abs(v) < 0.01)) return;
  pref.ideal ??= authorPreset().x;
  const a = 1 / Math.min(20, pref.count + 2); // 初期は速く、後で安定
  pref.ideal = pref.ideal.map((v, i) => clamp01(v + (current.x[i] - v) * a));
  pref.count++;
  pref.films[current.film] = (pref.films[current.film] ?? 0) + 1;
  pref.papers[current.paper] = (pref.papers[current.paper] ?? 0) + 1;
  try { localStorage.setItem(PREF_KEY, JSON.stringify(pref)); } catch {}
  updatePrefInfo();
}
function updatePrefInfo() {
  $("prefinfo").textContent = pref.count
    ? `好み学習：編集${pref.count}回分を記録済み（この端末に保存）`
    : "好み学習：スライダーを動かすと、好みをこの端末に覚えます";
}
$("prefapply").onclick = async () => {
  if (!current) return;
  if (!pref.ideal) { status("まだ好みが記録されていません。先にスライダーで編集してください"); return; }
  current.x = current.x.map((v, i) => clamp01(v + (pref.ideal[i] - v) * 0.7));
  const top = (m) => Object.entries(m).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (top(pref.films)) current.film = top(pref.films);
  if (top(pref.papers)) current.paper = top(pref.papers);
  syncControls();
  status("好み補正を適用しました");
  await renderPreview();
};


// ---- 「？」説明ボタン -------------------------------------------------------
// 各項目の横の丸い「？」を押すと、その項目の下に長い説明が開く（他は閉じる）。
const HELP = {
  dim0: "露出（ろしゅつ＝撮影時にフィルムへ当てる光の量）です。上げるほど写真全体が明るくなり、下げるほど暗くなります。ただし明るくしすぎると空や肌の明るい部分が白く飛んで、模様や色の情報が消えてしまいます。逆に暗くしすぎると影が黒くつぶれて何が写っていたか分からなくなります。まず全体の明るさが合っているかを見て、暗い写真は少し上げ、明るすぎる写真は少し下げる、という使い方が基本です。フィルムらしい柔らかさを残したい時は、上げすぎない方がきれいに仕上がります。",
  dim1: "プリント露出（印画紙＝現像したフィルムを焼き付ける写真用紙へ当てる光の量）です。撮影の露出とは別に、暗室で紙に焼く段階の明るさを決めます。上げるほど紙がたくさん光を受けて写真は暗くなり、下げるほど明るくなります（普通の明るさ調整と逆向きなので注意してください）。色の濃さや締まりも一緒に変わるので、全体が薄くぼんやりしている時は少し上げると引き締まります。露出スライダーと似ていますが、こちらは色の濃淡に効くのが特徴です。",
  dim2: "マゼンタ（赤紫色）の色かぶり（＝写真全体に特定の色が薄く乗ってしまうこと）を調整します。右へ動かすほど全体が赤紫寄りになり、左へ動かすほどその反対の緑寄りになります。蛍光灯の下で撮った写真が緑っぽく見える時や、肌の色が不自然な時に直すためのつまみです。少し動かすだけでも印象が大きく変わるので、まずは小さく動かして様子を見てください。イエローのつまみと組み合わせると、夕方の暖かさや朝の冷たさも作れます。",
  dim3: "イエロー（黄色）の色かぶり（＝写真全体に特定の色が薄く乗ってしまうこと）を調整します。右へ動かすほど全体が黄色く暖かい印象になり、左へ動かすほど反対の青寄りで冷たい印象になります。夕焼けや電球の明かりの暖かさを強めたい時、逆に雪や海を涼しく見せたい時に使います。上げすぎると白いものまで黄色くなって古い写真のようになるので、それを狙う時以外は控えめがおすすめです。マゼンタのつまみと一緒に少しずつ動かすと自然に仕上がります。",
  dim4: "ハレーション（強い光がフィルムの中で反射して、明るい部分の周りに赤く滲む現象）です。夜の街灯、窓からの光、水面のきらめきの周りに赤いぼんやりした光が広がります。上げるほど滲みが強くなり、映画や記憶の中の景色のような懐かしい雰囲気になります。下げる（0に近づける）と滲みが消えて、すっきりしたデジタル写真に近づきます。明るい部分が少ない写真ではほとんど効かないので、夜景や逆光の写真で試すと分かりやすいです。",
  dim5: "滲みの広がりは、ハレーション（明るい部分の周りの赤い滲み）がどれだけ遠くまで広がるかを決めます。大きくするほど滲みがふんわり広くぼやけ、小さくするほど光のすぐ周りだけにきゅっと集まります。ハレーション自体の量は隣のつまみで決めるので、まず量を上げてから広がりを調整すると分かりやすいです。広げすぎると全体が赤く霞んで見えることがあります。夜のネオンや夕日の写真では、広めにすると空気感が出ます。",
  dim6: "拡散（かくさん＝光を散らして柔らかくすること）は、レンズの前に付ける拡散フィルター（光を散らすガラス）の強さです。上げるほど明るい部分がふんわり滲み、肌や輪郭が柔らかく、夢の中のような質感になります。下げるほど輪郭がはっきりした普通の写真に戻ります。人物写真や、光のきらめきを強調したい夜景に向いています。上げすぎると全体がぼやけてピントが合っていないように見えるので、少しずつ試してください。滲みの性格は下の「拡散フィルターの種類」で変えられます。",
  dim7: "粒子（りゅうし＝フィルムの感光材料の粒々した質感）の粗さです。上げるほど画面全体にざらっとした粒が見え、古いフィルム写真や高感度フィルム（暗い所でも撮れる代わりに粗いフィルム）の雰囲気になります。下げるほど滑らかで、デジタルカメラのようなきれいな質感になります。モノクロ写真や夜の写真では粒子が味になりますが、肌のきれいさを見せたい人物写真では控えめが向いています。拡大して見ると違いがよく分かります。",
  dim8: "黒の浮きは、一番暗い部分（影や黒い服など）をどれだけ持ち上げて明るくするかです。上げるほど黒がグレーに浮いて、色あせた古いプリントや記憶の中の写真のような柔らかい印象になります。下げるほど黒が深く締まって、力強い写真になります。影の中の模様を見せたい時にも少し上げると効果があります。上げすぎると全体が白っぽく眠い印象になるので、懐かしさを狙う時以外は小さく動かしてください。",
  dim9: "コントラスト（明るい部分と暗い部分の差の大きさ）です。上げるほど明暗がはっきり分かれて、くっきり力強い写真になります。下げるほど明暗の差が小さくなり、柔らかく淡い、穏やかな印象になります。曇りの日の写真はコントラストが弱くなりがちなので、少し上げると引き締まります。逆に真夏の強い日差しの写真は下げると優しくなります。上げすぎると影が黒くつぶれ、明るい部分が白く飛ぶので注意してください。",
  dim10: "彩度（さいど＝色の鮮やかさ）です。上げるほど赤はより赤く、空はより青く、鮮やかな写真になります。下げるほど色が薄れて、落ち着いた色合いや、ほとんどモノクロに近い表現もできます。風景や花の写真では少し上げると華やかになりますが、肌の色は上げすぎると不自然に赤くなります。記憶・レトロな雰囲気にしたい時は少し下げると合います。色かぶりのつまみとは違い、こちらは色の濃さそのものを変えます。",
  dim11: "グレア（印画紙の表面で光が反射して、黒い部分が白っぽく見える現象）です。上げるほど暗い部分にうっすら白い膜がかかったようになり、実物の写真プリントを眺めているような質感になります。下げるほど黒が深く、画面で見る写真らしくなります。効果は控えめなので、黒の浮きと組み合わせて「紙の写真らしさ」を作る時に使います。はっきりした違いが欲しい時は、まず黒の浮きを動かしてみてください。",
  dim12: "プリフラッシュ（印画紙を焼く前に、ごく弱い光を先に当てておく暗室の技法）です。上げるほど影の部分が柔らかく持ち上がり、暗い所の模様が見えやすくなります。黒の浮きと似ていますが、こちらは暗い部分だけに効くので、明るい部分はあまり変わりません。逆光で顔が暗くなった人物写真や、影の多い風景に向いています。上げすぎると影が灰色にぼんやりするので、少しずつ試してください。",
  dim13: "焦点ぼかし（しょうてん＝ピントが合っている距離から離れた部分をぼかす処理）です。写真の奥行き（深度＝物までの距離）を推定して、主役の距離から離れるほどぼけます。手前は大きく広がってぼけ、奥は頭打ちになる、実際のカメラのボケ方に合わせて計算しています。上げるほど背景がとろけるようにぼけて主役が浮き立ち、下げるほど全体にピントが合った写真になります。主役を決めていない時は画面中央の距離が基準になるので、先に主役を選ぶと正確になります。全体の強さは下のボケレベルでも調整できます。",
  dim14: "霞（かすみ）は、遠い所ほど白く霞んで見える空気の効果です。実際の風景でも、遠くの山や建物は空気の影響で薄く青白く見えます。上げるほど遠景が白く溶けていき、奥行きと静かな空気感が出ます。主役より手前にはかからないので、主役ははっきりしたまま背景だけが霞みます。風景写真や、朝もやのような雰囲気を作りたい時に向いています。上げるほど全体が白っぽくなるので、近くの物が多い写真では控えめにしてください。",
  dim15: "周辺減光（しゅうへんげんこう＝画面の四隅が暗くなる現象）です。古いレンズやトイカメラでよく見られる、写真の縁が落ちる表現です。上げるほど四隅が暗くなり、視線が中央の主役に集まって、懐かしく落ち着いた印象になります。下げるほど画面全体が均一な明るさになります。人物や花など中央に主役がある写真で効果的です。上げすぎると四隅が真っ黒になって圧迫感が出るので、少しずつ試してください。",
  dim16: "サブ処理の強さは、主役以外（サブ＝脇役の部分）にだけかける処理の効き具合です。下の「サブ処理」で選んだ種類（色あせ、モノクロ、ぼかしなど）が、どれだけ強くかかるかを決めます。上げるほど主役と周りの差が大きくなり、主役が際立ちます。下げるほど差が小さくなり、自然な写真に近づきます。主役を決めていない時（自動主役も手動選択もしていない時）は効きません。まず主役を決めてから調整してください。",
  film: "フィルムは、撮影に使うフィルムの種類です。色の出方、粒子の粗さ、明暗の幅（明るい所から暗い所までどれだけ記録できるか）がフィルムごとに決まります。例えばPortraは肌が柔らかく人物向き、Velviaは色が濃く風景向き、Tri-Xは白黒で粒子の味が強いフィルムです。ここを変えるだけで写真の性格が大きく変わるので、まず気になるフィルムをいくつか試してみてください。75種類あるので、プリセットから始めて近いものを探すのもおすすめです。フィルムを変えると、そのフィルムに合った印画紙が自動で選ばれることがあります。",
  paper: "印画紙（いんがし＝現像したフィルムを暗室で焼き付ける写真用紙）の種類です。実際のフィルム写真は「フィルムで撮る→印画紙に焼く」という2回の変換を通るので、紙の種類でも色の締まりやコントラスト（明暗の差）が変わります。映画用フィルムに映画用の印画紙を組み合わせると、映画のような色合いになります。迷ったらフィルムに合う紙が自動で選ばれるので、そのままで大丈夫です。組み合わせを変えると意外な色になることもあるので、実験として楽しんでください。",
  diffusion: "拡散フィルターの種類は、光を散らすガラス（レンズの前に付けるフィルター）の性格を選ぶ項目です。Black Pro-Mistは柔らかく上品な滲み、Glimmerglassはきらめき、Pro-Mistは霧がかったような滲み、CineBloomは映画のような光の広がりが特徴です。効きの強さは「拡散（光の散り）」のスライダーで決めるので、強さが0の時は種類を変えても変化しません。まず強さを少し上げてから、種類を切り替えて比べると違いが分かりやすいです。夜景や人物の肌の柔らかさで違いが出ます。",
  subtype: "サブ処理は、主役以外（サブ＝脇役の部分）にだけかける処理の種類です。色あせは周りだけ古い写真のように、モノクロは周りだけ白黒に、ぼかしは周りだけぼんやり、暗転は周りを暗く、寒色は周りを青く冷たく、粒子は周りだけざらっと、霞は周りだけ白く霞ませます。主役だけが元の色ではっきり残るので、視線が主役に集まります。効きの強さは「サブ処理の強さ」スライダーで調整できます。主役を決めていない時は効かないので、先に自動主役か手動選択で主役を決めてください。",
  presets: "プリセットは、設定の組み合わせをまとめて呼び出すボタンです。「Negs初期設定（作者設定）」は、この現像ソフトを作った人の標準設定で、まず基準になる一番無難で美しい加工です。「富士NC風」などは、他のカメラアプリの初期設定をこのソフトの設定に翻訳したものです。「ジャンル：」で始まるものは、人物や夜景など写真の種類に合わせた出発点です。プリセットを押した後もスライダーで自由に編集でき、迷ったらNegs初期設定に戻せます。気に入った組み合わせから少しずついじるのが上達の近道です。",
  automain: "自動主役は、写真の中で目が行く所（人の視線が集まりやすい場所）をAIが見つけて、その対象をSAM（対象の輪郭を正確に切り取るAI）で囲み、主役にする機能です。主役以外はサブ（脇役）として、サブ処理やボケの対象になります。チェックを入れると自動で囲み、結果は黄色と青の画像で確認できます。思った対象と違う時は、下の「自分で主役を選ぶ」で枠を指定してください。人物や花など、はっきりした主役がある写真で特に効果的です。",
  saliency: "目が行く所は、人の視線が集まりやすい場所をAIが推定した地図です。赤いほど目が行きやすく、青いほど目が行かない場所です。自動主役はこの赤い部分を手がかりに対象を囲みます。写真のどこが目立っているか、主役がちゃんと目立っているかを確認するのに使えます。表示するだけの機能で、写真そのものは変わりません。主役が青い場所にある写真は、構図として弱い可能性があるので、サブ処理で周りを沈めると主役が際立ちます。",
  bokeh: "ボケレベルは、焦点ぼかし（主役の距離から離れた部分のぼけ）全体の強さを倍率で調整します。100%がスライダーで決めた通りの強さ、200%で2倍強く、0%でぼけなしになります。実際のカメラで絞り（レンズの開き具合）を変えるのに似ていて、開くほど背景が大きくぼけます。スライダーを離した時に再現像されます。背景をとろけさせたい人物写真では上げ、風景全体を見せたい時は下げてください。焦点ぼかしのスライダーが0の時は、ここを上げてもぼけません。",
  manualmain: "自分で主役を選ぶは、主役にしたい対象を自分の手で指定する機能です。ボタンを押すと写真が表示され、対象を枠で囲むか、タップして点で指定できます。囲んだだけではまだ何も起きず、「決定（SAM起動）」ボタンを押すとSAM（対象の輪郭を正確に切り取るAI）がその対象を囲んで主役にします。結果は主役が明るい黄色、サブ（脇役）が暗い青の画像で確認できます。自動主役が思った対象を選ばなかった時や、花や物など小さい対象を指定したい時に使ってください。枠は対象をぴったり囲むほど正確になります。",
  prefapply: "好み補正は、あなたの編集の癖を覚えて、設定を好みに寄せるボタンです。スライダーを動かすたびに「プリセットからどれだけ動かしたか」がこの端末に記録されます。何回か編集した後にこのボタンを押すと、よく使うフィルムや印画紙と、いつもの調整方向へ設定が寄ります。写真を開いた直後の初期表示には混ざらないので、作者設定の基準はそのまま保たれます。記録はこの端末の中だけに保存され、外に送られることはありません。まだ編集していない時は効かないので、先に何枚か編集してみてください。",
  authorreset: "Negs初期設定に戻すは、すべての設定をこの現像ソフトを作った人の標準設定に戻すボタンです。フィルム、印画紙、スライダーの全部が初期値に戻ります。編集して迷子になった時や、基準の見た目と比べたい時に押してください。好み学習の記録は消えないので、戻した後で好み補正を押すこともできます。写真そのものや主役の選択はそのまま残ります。まずこの状態を見てから、少しずついじるのがおすすめです。",
  finish: "仕上げ・書き出しは、今の編集設定で写真を元の大きさ（フルサイズ）で現像し直して、保存できる状態にするボタンです。編集中のプレビューは速さのために小さめに現像していますが、書き出しでは元の解像度で丁寧に現像します。終わるとJPEGやPNGで保存したり、設定やLUT（色変換の表）を書き出したりできます。大きな写真では少し時間がかかることがあります。編集に戻るボタンで、いつでも続きを編集できます。",
  "dl-jpg": "JPEGで保存は、仕上がった写真をJPEG形式でダウンロードします。JPEGは写真の標準的な形式で、スマホやSNSでそのまま使え、ファイルも小さめです。画質は高めに設定してあるので、普通に見る分には劣化はほとんど分かりません。さらに編集を重ねる予定がある時や、印刷用に最高画質が欲しい時はPNGが向いています。迷ったらJPEGで大丈夫です。",
  "dl-png": "PNGで保存は、仕上がった写真をPNG形式でダウンロードします。PNGは画質が一切劣化しない形式で、後から別のソフトで編集し直したり、大きく印刷したりする時に向いています。その代わりファイルはJPEGよりかなり大きくなります。SNSに上げるだけならJPEGの方が軽くて便利です。大事な一枚の保存用に使ってください。",
  "dl-preset": "設定を保存（プリセット）は、今のフィルム・印画紙・スライダーの設定をファイルとして書き出します。Negs（この現像ソフトの本家アプリ）でも読み込める形式なので、パソコンで続きを編集することもできます。気に入った設定を残しておきたい時や、別の写真に同じ設定を使いたい時に保存してください。写真そのものは含まれず、設定だけが入っています。",
  "dl-lut": "LUTを保存は、今の色の仕上がりをLUT（色変換の表＝入力の色を出力の色へ置き換える対応表）として書き出します。動画編集ソフトや他の写真アプリに読み込むと、同じ色味を別の写真や動画に付けられます。ただしハレーションや粒子、ボケのような「場所によって変わる効果」はLUTには入りません。色味だけを他の場所で使いたい時に便利です。ファイル名の.cubeは、多くのソフトで使える標準形式です。",
  depthtoggle: "深度の分解を見るは、写真の奥行き（深度＝物までの距離）をAIが推定した地図を表示します。赤いほど近く、青いほど遠く、白く光る帯が焦点面（ピントが合っていてぼけない距離）です。焦点ぼかしや霞はこの地図を使って計算されるので、主役がどの距離にあるか、背景がどれだけ遠いかを確認できます。表示するだけの機能で、写真そのものは変わりません。ぼけ方が思った通りにならない時は、この地図を見ると原因が分かることがあります。",
  newphoto: "別の写真は、今の編集を終えて新しい写真を選ぶ画面に戻るボタンです。好み学習の記録は残るので、次の写真でも好み補正が使えます。書き出していない編集は保存されないので、大事な仕上がりは先に仕上げ・書き出しで保存してください。新しい写真も、開いた直後はNegs作者の初期設定で現像されます。",
  back: "編集に戻るは、書き出し画面から編集画面へ戻るボタンです。設定はそのまま残っているので、スライダーをいじり直して、もう一度仕上げ・書き出しができます。保存したファイルには影響しません。",
};
function helpButton(key) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "help-btn";
  b.textContent = "？";
  b.setAttribute("aria-label", "この項目の説明");
  b.title = "この項目の説明";
  return b;
}
function helpPanel(key) {
  const p = document.createElement("div");
  p.className = "help-panel hidden";
  p.textContent = HELP[key] ?? "";
  return p;
}
function wireHelp(btn, panel) {
  btn.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const willOpen = panel.classList.contains("hidden");
    document.querySelectorAll(".help-panel").forEach((p) => p.classList.add("hidden"));
    if (willOpen) panel.classList.remove("hidden");
  };
}
// 静的要素の横に？を置き、説明パネルを panelAfter の後ろに置く
function attachHelp(anchor, key, panelAfter) {
  if (!anchor || !HELP[key]) return;
  const btn = helpButton(key);
  const panel = helpPanel(key);
  // ラベル内に入れると選択ピッカーとして扱われるので、ラベルの外に出す
  const host = anchor.closest("label") ?? anchor;
  host.after(btn);
  (panelAfter ?? host).after(panel);
  wireHelp(btn, panel);
}
function attachStaticHelp() {
  attachHelp($("presets"), "presets");
  attachHelp($("authorreset"), "authorreset", $("bar"));
  attachHelp($("prefapply"), "prefapply", $("bar"));
  attachHelp($("finish"), "finish", $("bar"));
  attachHelp($("newphoto"), "newphoto", $("bar"));
  for (const [id, key] of [["film", "film"], ["paper", "paper"],
                           ["diffusion", "diffusion"], ["subtype", "subtype"]]) {
    const sel = $(id);
    attachHelp(sel, key, sel.closest("label"));
  }
  attachHelp($("depthtoggle"), "depthtoggle");
  const automainLabel = $("automain-wrap");
  attachHelp(automainLabel, "automain");
  attachHelp($("saltoggle"), "saliency");
  const bokehLabel = $("bokeh").closest("label");
  attachHelp(bokehLabel, "bokeh");
  attachHelp($("manualmain"), "manualmain");
  attachHelp($("dl-jpg"), "dl-jpg", $("bar2"));
  attachHelp($("dl-png"), "dl-png", $("bar2"));
  attachHelp($("dl-preset"), "dl-preset", $("bar2"));
  attachHelp($("dl-lut"), "dl-lut", $("bar2"));
  attachHelp($("back"), "back", $("bar2"));
}

// ---- プリセット／コントロール ----------------------------------------------
const SLIDER_GROUPS = [
  { title: "明るさ・色", dims: [0, 1, 2, 3, 8, 9, 10] },
  { title: "光の質感", dims: [4, 5, 6, 7, 11, 12] },
  { title: "主役とボケ", dims: [13, 14, 15, 16] },
];
const DIM_DESC = [
  "全体の明るさ", "印画紙への焼き付けの強さ", "緑↔マゼンタの色かぶり", "青↔イエローの色かぶり",
  "明るい部分の赤い滲み", "滲みの広がり具合", "光を散らして柔らかくする", "フィルム粒子の粗さ",
  "影を持ち上げて色あせ感", "明暗の差", "色の鮮やかさ", "印画紙の反射による白み",
  "焼く前に弱く光らせて影を柔らかく", "主役の深度から離れるほどぼける", "遠い所ほど白く霞む",
  "画面の四隅を落とす", "主役以外への処理の強さ",
];
const DIFFUSION_LABEL = { black_pro_mist: "Black Pro-Mist（柔らかい滲み）",
  glimmerglass: "Glimmerglass（きらめき）", pro_mist: "Pro-Mist（霧）", cinebloom: "CineBloom（映画風）" };
const sliderEls = [];

function buildPresets() {
  const box = $("presets"); box.innerHTML = "";
  for (const p of allPresets()) {
    const b = document.createElement("button");
    b.className = "chip" + (p.name === baseName ? " on" : "");
    b.textContent = p.name;
    b.onclick = async () => { applyPreset(p.name, p.make()); await renderPreview(); };
    box.append(b);
  }
}
function applyPreset(name, preset) {
  baseName = name;
  basePreset = structuredClone(preset);
  current = structuredClone(preset);
  buildPresets(); syncControls(); updateInfo();
}
$("authorreset").onclick = async () => {
  applyPreset("Negs初期設定（作者設定）", authorPreset());
  status("Negs作者の初期設定に戻しました");
  await renderPreview();
};

function fillSelect(el, items, value) {
  el.innerHTML = "";
  for (const [v, label] of items) {
    const o = document.createElement("option");
    o.value = v; o.textContent = label; el.append(o);
  }
  el.value = value;
}
function buildControls() {
  fillSelect($("film"), films().map((f) => [f.id, f.name]), current?.film);
  fillSelect($("paper"), papers().map((p) => [p.id, p.name]), current?.paper);
  fillSelect($("diffusion"), DIFFUSION_FAMILIES.map((d) => [d, DIFFUSION_LABEL[d]]), current?.diffusion);
  fillSelect($("subtype"), SUB_TYPES.map((s) => [s, SUB_LABEL[s]]), current?.subType);
  const box = $("sliders"); box.innerHTML = ""; sliderEls.length = 0;
  for (const g of SLIDER_GROUPS) {
    const sec = document.createElement("section"); sec.className = "group";
    sec.innerHTML = `<h2>${g.title}</h2>`;
    for (const i of g.dims) {
      const row = document.createElement("label"); row.className = "slider-row";
      row.innerHTML = `<span class="slider-name">${DIMS[i].label}<small>${DIM_DESC[i]}</small></span>
        <input type="range" min="0" max="1000" value="500">
        <span class="slider-val"></span>`;
      const hbtn = helpButton("dim" + i);
      row.querySelector(".slider-name").append(" ", hbtn);
      const hpanel = helpPanel("dim" + i);
      wireHelp(hbtn, hpanel);
      const input = row.querySelector("input");
      sliderEls[i] = { input, val: row.querySelector(".slider-val") };
      input.oninput = () => {
        if (!current) return;
        current.x[i] = input.value / 1000;
        showSliderVal(i); updateInfo(); scheduleRender();
      };
      input.onchange = () => learnFromEdit();
      input.ondblclick = () => {
        if (!basePreset) return;
        current.x[i] = basePreset.x[i]; syncControls(); scheduleRender();
      };
      sec.append(row, hpanel);
    }
    box.append(sec);
  }
  for (const [id, key] of [["film", "film"], ["paper", "paper"], ["diffusion", "diffusion"], ["subtype", "subType"]]) {
    $(id).onchange = async () => {
      if (!current) return;
      current[key] = $(id).value;
      if (key === "film") {
        const f = stock(current.film);
        if (f?.target_print && papers().some((p) => p.id === f.target_print)) {
          current.paper = f.target_print; $("paper").value = current.paper;
        }
      }
      updateInfo(); learnFromEdit(); await renderPreview();
    };
  }
}
function showSliderVal(i) {
  const dim = DIMS[i], x = current.x[i];
  const v = dim.post ? Math.round(x * 100) + "%"
    : dimValue(dim, x).toFixed(Math.abs(dimValue(dim, x)) < 1 ? 2 : 1);
  sliderEls[i].val.textContent = v;
}
function syncControls() {
  if (!current) return;
  $("film").value = current.film; $("paper").value = current.paper;
  $("diffusion").value = current.diffusion; $("subtype").value = current.subType;
  DIMS.forEach((_, i) => { sliderEls[i].input.value = Math.round(current.x[i] * 1000); showSliderVal(i); });
  updateInfo();
}
function updateInfo() {
  if (!current) return;
  $("info").textContent =
    `基準：${baseName} ／ ${stock(current.film)?.name ?? current.film} ／ ${stock(current.paper)?.name ?? current.paper}` +
    (hasSub() && current.subType !== "none" ? ` ／ ${SUB_LABEL[current.subType]}` : "");
}

// ---- プレビュー現像 ----------------------------------------------------------
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => renderPreview(), 350);
}
async function renderPreview() {
  if (!photo || !current) return;
  if (busy) { renderQueued = true; return; }
  busy = true;
  status("現像中…");
  try {
    const r = await host.call("thumbnail", current.film, current.paper,
      paramsFor(current), 720, 8, structuredClone(CROP), 0);
    const cv = $("preview");
    drawRgba(cv, r);
    applyPost(cv, current);
    status("現像完了");
  } catch (e) {
    status(`現像失敗: ${e.message}`);
  }
  try { await host.call("releaseThumbnails"); } catch {}
  busy = false;
  if (renderQueued) { renderQueued = false; await renderPreview(); }
}

// ---- 書き出し ----------------------------------------------------------------
let finalCanvas = null;
$("finish").onclick = async () => {
  if (busy || !current || !photo) return;
  busy = true;
  status("仕上げ現像中…（元の解像度のまま）");
  try {
    // メモリ確保：SAMセッションを解放してから現像する
    try { await samEnc?.release?.(); await samDec?.release?.(); } catch {}
    samEnc = null; samDec = null;
    const r = await host.call("render", current.film, current.paper, paramsFor(current),
      Math.max(photo.width, photo.height), false, false);
    finalCanvas = document.createElement("canvas");
    drawRgba(finalCanvas, r);
    applyPost(finalCanvas, current);
    $("final-img").innerHTML = "";
    const img = document.createElement("img");
    img.src = URL.createObjectURL(await new Promise((res) => finalCanvas.toBlob(res, "image/jpeg", 0.92)));
    $("final-img").append(img);
    $("final-info").textContent =
      `${stock(current.film)?.name ?? current.film} ／ ${stock(current.paper)?.name ?? current.paper} ・ ${r.width}×${r.height}`;
    $("play").classList.add("hidden");
    $("final").classList.remove("hidden");
    status("完成");
  } catch (e) { status(`失敗: ${e.message}`); }
  busy = false;
};
function download(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
$("dl-jpg").onclick = () => finalCanvas?.toBlob((b) => download("film-sagashi.jpg", b), "image/jpeg", 0.92);
$("dl-png").onclick = () => finalCanvas?.toBlob((b) => download("film-sagashi.png", b), "image/png");
$("dl-preset").onclick = async () => {
  const text = await host.call("exportPreset", current.film, current.paper, paramsFor(current));
  download("film-sagashi-preset.json", new Blob([text], { type: "application/json" }));
};
$("dl-lut").onclick = async () => {
  const text = await host.call("exportLut", current.film, current.paper, paramsFor(current), 33);
  download("film-sagashi.cube", new Blob([text], { type: "text/plain" }));
};
$("back").onclick = () => { $("final").classList.add("hidden"); $("play").classList.remove("hidden"); };
$("newphoto").onclick = () => {
  $("play").classList.add("hidden"); $("final").classList.add("hidden");
  $("picker").classList.remove("hidden");
};

// ---- 起動 --------------------------------------------------------------------
$("file").onchange = async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  status("写真を読み込み中…");
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    autoMainMask = null;
    currentFile = file;
    status("写真を解析中…（深度→目が行く所）");
    const depthPromise = estimateDepth(file);
    depthPromise.then(() => estimateSaliency(file))
      .then(async () => {
        if (autoMainOn()) { await estimateSamMain(file); drawMaskView(); await renderPreview(); }
      })
      .then(() => { status("解析完了（深度・目が行く所）"); loadSamSessions().catch(() => {}); });
    photo = await host.call("load", bytes, 0, 0, undefined);
    await depthPromise;
    $("picker").classList.add("hidden");
    $("final").classList.add("hidden");
    $("play").classList.remove("hidden");
    // 開いたらNegs作者の初期設定そのまま（好みは混ぜない）
    applyPreset("Negs初期設定（作者設定）", authorPreset());
    status(`${photo.width}×${photo.height} を読み込みました（Negs初期設定）`);
    await renderPreview();
  } catch (e) {
    status(`読み込み失敗: ${e.message}`);
  }
};

(async () => {
  catalog = await (await fetch("catalog.json")).json();
  current = authorPreset(); basePreset = structuredClone(current);
  buildControls(); buildPresets(); syncControls(); updatePrefInfo(); attachStaticHelp();
  await startEngine();
  status(`エンジン準備完了（フィルム${films().length}種・印画紙${papers().length}種）`);
})().catch((e) => status(`起動失敗: ${e.message}`));
