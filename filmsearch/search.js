// フィルムさがし: Negs のフィルム物理シミュレーションのパラメータ空間を、
// 4枚比較・選択で好みに寄せていく探索UI。
// エンジンは Negs (GPL-3.0) の worker.js / engine.js をそのまま使う。

const $ = (id) => document.getElementById(id);
const status = (t) => { $("status").textContent = t; };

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

// ---- 候補の生成と探索 ------------------------------------------------------

const rand = (n) => Math.floor(Math.random() * n);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5; // -1..1 近似

function randomCandidate() {
  const gf = genreFilms(), gp = genrePapers();
  return {
    film: gf[rand(gf.length)].id,
    paper: gp[rand(gp.length)].id,
    diffusion: DIFFUSION_FAMILIES[rand(DIFFUSION_FAMILIES.length)],
    subType: SUB_TYPES[rand(SUB_TYPES.length)],
    // ジャンルの中心寄りの三角分布。極端な組み合わせの重なりで絵が破綻するのを避ける
    x: DIMS.map((_, i) => clamp01(genreCenter(i) + (Math.random() + Math.random() - 1) * 0.45)),
  };
}

function mutate(cand, sigma) {
  const c = structuredClone(cand);
  delete c.tag;
  c.x = c.x.map((x) => clamp01(x + gauss() * sigma));
  const gf = genreFilms(), gp = genrePapers();
  if (Math.random() < 0.15) c.film = gf[rand(gf.length)].id;
  if (Math.random() < 0.10) c.paper = gp[rand(gp.length)].id;
  if (Math.random() < 0.10) c.diffusion = DIFFUSION_FAMILIES[rand(DIFFUSION_FAMILIES.length)];
  if (Math.random() < 0.25) c.subType = SUB_TYPES[rand(SUB_TYPES.length)];
  // スライドフィルムは直接スキャン。対象印画紙があるフィルムはそれに寄せる
  const f = stock(c.film);
  if (f?.target_print && papers().some((p) => p.id === f.target_print) && Math.random() < 0.7) {
    c.paper = f.target_print;
  }
  return c;
}


// ---- 好み推測（写真ごとにリセット） ----------------------------------------
// 好みは軸ごとに「ちょうどいい点」がある山型。理想点と軸の重みを学ぶ。
let prefIdeal = new Float32Array(17).fill(0.5);
let prefLogW = new Float32Array(17).fill(0); // 重みは exp で正に保つ
let prefFilm = new Map(), prefPaper = new Map();
let prefHistory = [];
function resetPreference() {
  prefIdeal = new Float32Array(17).fill(0.5);
  prefLogW = new Float32Array(17).fill(0);
  prefFilm = new Map(); prefPaper = new Map();
  prefHistory = [];
}
const prefScore = (cand) => {
  let s = (prefFilm.get(cand.film) ?? 0) + (prefPaper.get(cand.paper) ?? 0);
  for (let i = 0; i < 17; i++) {
    const d = (cand.x[i] ?? 0.5) - prefIdeal[i];
    s -= Math.exp(prefLogW[i]) * d * d;
  }
  return s;
};
function learnPreference(chosen, others) {
  const lr = 0.35;
  for (const other of others) {
    const diff = prefScore(chosen) - prefScore(other);
    const g = lr / (1 + Math.exp(diff));
    for (let i = 0; i < 17; i++) {
      const w = Math.exp(prefLogW[i]);
      const dc = (chosen.x[i] ?? 0.5) - prefIdeal[i];
      const do_ = (other.x[i] ?? 0.5) - prefIdeal[i];
      // 理想点を選ばれた側へ寄せる（濃すぎ/薄すぎの挟み撃ち）
      prefIdeal[i] += g * w * 2 * (dc - do_) * 0.5;
      prefIdeal[i] = Math.min(1, Math.max(0, prefIdeal[i]));
      // 差が効いた軸の重みを上げる
      prefLogW[i] += g * (do_ * do_ - dc * dc) * 0.3 - 0.001 * prefLogW[i];
      prefLogW[i] = Math.min(2.5, Math.max(-2.5, prefLogW[i]));
    }
    prefFilm.set(chosen.film, (prefFilm.get(chosen.film) ?? 0) + g * 0.4);
    prefFilm.set(other.film, (prefFilm.get(other.film) ?? 0) - g * 0.4);
    prefPaper.set(chosen.paper, (prefPaper.get(chosen.paper) ?? 0) + g * 0.4);
    prefPaper.set(other.paper, (prefPaper.get(other.paper) ?? 0) - g * 0.4);
  }
  prefHistory.push(...others, chosen);
}
const uncertainty = (cand) => {
  if (!prefHistory.length) return 1;
  let min = Infinity;
  for (const h of prefHistory) {
    let d = 0;
    for (let i = 0; i < 17; i++) { const dd = (cand.x[i] ?? 0.5) - (h.x[i] ?? 0.5); d += dd * dd; }
    if (cand.film !== h.film) d += 0.05;
    if (d < min) min = d;
  }
  return Math.sqrt(min);
};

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

let best = null;        // これまで選ばれた最良候補
let sigma = 0.35;       // 探索の半径（正規化空間）
let round = 0;
let tiles = [];         // 現在の4候補
let photo = null;       // { width, height }
let busy = false;

function nextTiles() {
  round++;
  if (!best) return ossDefaults();
  // 候補プールから、予測最高・不確かさ最大・変異・ランダムを選ぶ
  // 事前足切り：一色に寄りやすいパラメータ組み合わせを現像前に弾く
  const washRisk = (c) => {
    let r = 0;
    r += Math.max(0, c.x[14] - 0.55) * 1.6;        // 霞
    r += Math.max(0, c.x[8] - 0.65) * 1.2;         // リフト（黒浮き）
    r += Math.max(0, 0.35 - c.x[10]) * 1.2;        // 彩度低下
    r += Math.max(0, 0.35 - c.x[9]) * 1.0;         // コントラスト低下
    r += Math.max(0, c.x[11] - 0.6) * 0.8;         // グレア
    r += Math.max(0, c.x[12] - 0.6) * 0.8;         // プリフラッシュ
    if ((c.subType === "fade" || c.subType === "haze") && c.x[16] > 0.6) r += 0.35;
    return r;
  };
  const pool = [];
  for (let k = 0; k < 60 && pool.length < 40; k++) {
    const c = mutate(best, sigma * (0.5 + Math.random() * 1.5));
    if (washRisk(c) < 0.55) pool.push(c);
  }
  for (let k = 0; k < 24 && pool.length < 56; k++) {
    const c = randomCandidate();
    if (washRisk(c) < 0.55) pool.push(c);
  }
  for (const c of pool) c.x = c.x.map((v) => Math.min(0.92, Math.max(0.08, v)));
  const byPred = [...pool].sort((a, b) => prefScore(b) - prefScore(a));
  const byUnc = [...pool].sort((a, b) => (prefScore(b) + uncertainty(b) * 1.2) - (prefScore(a) + uncertainty(a) * 1.2));
  const out = [structuredClone(best)];
  const farEnough = (c) => out.every((o) => {
    let d = 0;
    for (let i = 0; i < 17; i++) { const dd = (c.x[i] ?? 0.5) - (o.x[i] ?? 0.5); d += dd * dd; }
    return Math.sqrt(d) > 0.18 || c.film !== o.film;
  });
  out.push(byPred.find(farEnough) ?? byPred[0]);
  out.push(byUnc.find(farEnough) ?? byUnc[0]);
  out.push(round % 4 === 0 ? randomCandidate() : mutate(best, sigma * 1.8));
  for (let i = out.length - 1; i > 0; i--) { const j = rand(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}


// ---- 深度（パーツ分解ラボと同じ Depth Anything V2 small）-------------------

let depthMap = null;
let origSpread = null; // 元画像の色のばらつき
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
const hasSub = () => autoMainOn() && !!autoMainMask;

// サブ領域のマスク（対象サイズ、境界をぼかした 0..1）
function subMask(W, H) {
  if (!(autoMainOn() && autoMainMask)) return null;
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

// ---- 顕著性（目が行く所）＋SAM自動主役＋美しさ採点 --------------------------

let salMap = null;      // { data: Float32Array 0..1, w, h, aspect }
let autoMainMask = null; // { data: Float32Array 0..1（主役）, w, h }
const autoMainOn = () => $("automain").checked;

async function fetchModel(url) {
  try {
    const cache = await caches.open("filmsearch-models-v1");
    const hit = await cache.match(url);
    if (hit) return await hit.arrayBuffer();
    const res = await fetch(url);
    if (res.ok) cache.put(url, res.clone());
    return await res.arrayBuffer();
  } catch {
    return await (await fetch(url)).arrayBuffer();
  }
}
async function ortSession(url) {
  const ort = await getOrt();
  const buf = await fetchModel(url);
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

let samEnc = null, samDec = null;
async function loadSamSessions() {
  samEnc ??= await ortSession(
    "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/vision_encoder_quantized.onnx");
  samDec ??= await ortSession(
    "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/prompt_encoder_mask_decoder_quantized.onnx");
  return [samEnc, samDec];
}
async function estimateSamMain(file, prompt = null) {
  autoMainMask = null;
  if (!prompt && !salMap) return;
  try {
    status(samEnc ? "SAMで主役を囲んでいます…" : "SAMモデルを読み込み中…（初回だけ）");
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
    autoMainMask = { data, w: mw, h: mh };
    drawSalView();
    status("");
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
$("bokeh").onchange = async () => { if (tiles.length && !busy) await renderTiles(); };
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
  $("automain").checked = true;
  await estimateSamMain(currentFile, manualPrompt);
  drawMaskView();
  if (autoMainMask && tiles.length) {
    for (const t of tiles) if (t.subType === "none") {
      t.subType = SUB_TYPES[1 + rand(SUB_TYPES.length - 1)];
      t.x[16] = 0.6;
    }
    await renderTiles();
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

$("automain").onchange = async () => {
  if (busy || !photo) return;
  if (autoMainOn() && !autoMainMask && currentFile) await estimateSamMain(currentFile);
  if (tiles.length) await renderTiles();
};

// 美しさ採点（NIMA MobileNet、参考表示のみ・探索には混ぜない）
let nimaSession = null;
async function scoreCanvas(canvas) {
  try {
    const ort = await getOrt();
    if (!nimaSession) {
      const buf = await fetchModel(
        "https://huggingface.co/Hawkynt/photomanager-models/resolve/main/nima-mobilenetv2.onnx");
      nimaSession = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] });
    }
    const cv = document.createElement("canvas");
    cv.width = 224; cv.height = 224;
    const cx2 = cv.getContext("2d", { willReadFrequently: true });
    cx2.drawImage(canvas, 0, 0, 224, 224);
    const px = cx2.getImageData(0, 0, 224, 224).data;
    const input = new Float32Array(3 * 224 * 224);
    for (let i = 0; i < 224 * 224; i++)
      for (let c = 0; c < 3; c++) input[c * 224 * 224 + i] = px[i * 4 + c] / 127.5 - 1;
    const inputCopy = input.slice();
    let out;
    try {
      out = await nimaSession.run({ [nimaSession.inputNames[0]]:
        new ort.Tensor("float32", input, [1, 3, 224, 224]) });
    } catch {
      out = await nimaSession.run({ [nimaSession.inputNames[0]]:
        new ort.Tensor("float32", inputCopy, [1, 3, 224, 224]) });
    }
    const dist = out[nimaSession.outputNames[0]].data;
    let mean = 0;
    for (let k = 0; k < 10; k++) mean += (k + 1) * dist[k];
    return mean;
  } catch (e) {
    console.warn("採点に失敗", e);
    return null;
  }
}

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
  const mask = doSub ? subMask(W, H) : null;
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
          if (d < focus) {
            const m = Math.min(1, (focus - d) * 2.2) * Math.min(1, blurAmt);
            out[i]     += (bl[i]     - out[i])     * m;
            out[i + 1] += (bl[i + 1] - out[i + 1]) * m;
            out[i + 2] += (bl[i + 2] - out[i + 2]) * m;
          } else if (blFg) {
            const m = Math.min(1, (d - focus) * 3.5) * Math.min(1, blurAmt);
            out[i]     += (blFg[i]     - out[i])     * m;
            out[i + 1] += (blFg[i + 1] - out[i + 1]) * m;
            out[i + 2] += (blFg[i + 2] - out[i + 2]) * m;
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

// ---- 描画 ------------------------------------------------------------------

const CROP = { x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: "original", custom: [5, 4] };

function drawRgba(canvas, r) {
  canvas.width = r.width;
  canvas.height = r.height;
  const ctx = canvas.getContext("2d");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(r.rgba), r.width, r.height), 0, 0);
}


// 色のばらつき（均一すぎる候補の足切り用）
function colorSpread(canvas) {
  const W = canvas.width, H = canvas.height;
  const data = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  let mean = [0, 0, 0], n = 0;
  for (let i = 0; i < data.length; i += 16) { mean[0] += data[i]; mean[1] += data[i + 1]; mean[2] += data[i + 2]; n++; }
  mean = mean.map((m) => m / n);
  let varSum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 16)
    for (let c = 0; c < 3; c++) { const d = data[i + c] - mean[c]; varSum[c] += d * d; }
  return Math.sqrt((varSum[0] + varSum[1] + varSum[2]) / (3 * n));
}


async function measureOrigSpread(file) {
  origSpread = null;
  try {
    const bmp = await createImageBitmap(file);
    const cv = document.createElement("canvas");
    const s = 360 / Math.max(bmp.width, bmp.height);
    cv.width = Math.max(1, Math.round(bmp.width * s));
    cv.height = Math.max(1, Math.round(bmp.height * s));
    cv.getContext("2d", { willReadFrequently: true }).drawImage(bmp, 0, 0, cv.width, cv.height);
    origSpread = colorSpread(cv);
  } catch { /* RAW等で読めない場合は絶対値判定にフォールバック */ }
}

async function renderTiles() {
  busy = true;
  const grid = $("grid");
  grid.innerHTML = "";
  const cells = tiles.map((cand, i) => {
    const btn = document.createElement("button");
    btn.className = "tile";
    btn.innerHTML = `<canvas width="3" height="2"></canvas><span class="spin">現像中…</span>
      <span class="label">${cand.tag ? cand.tag + " ／ " : ""}${stock(cand.film)?.name ?? cand.film} ／ ${stock(cand.paper)?.name ?? cand.paper}${hasSub() && cand.subType !== "none" ? " ／ " + SUB_LABEL[cand.subType] : ""}</span>`;
    btn.onclick = () => pick(i);
    grid.append(btn);
    return btn;
  });
  updateInfo();
  for (let i = 0; i < tiles.length; i++) {
    const cand = tiles[i];
    try {
      const cv = cells[i].querySelector("canvas");
      let c2 = cand;
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await host.call("thumbnail", c2.film, c2.paper, paramsFor(c2), 720, 8, structuredClone(CROP), 0);
        drawRgba(cv, r);
        applyPost(cv, c2);
        // 元画像比で情報が死んでいる候補は引き直す（閾値は仮置き、表示で較正する）
        const spread = colorSpread(cv);
        const ratio = origSpread ? spread / origSpread : null;
        c2.spreadRatio = ratio;
        const okSpread = ratio !== null ? ratio >= 0.25 : spread >= 14;
        if (okSpread || attempt === 2) break;
        c2 = mutate(c2, 0.3);
        tiles[i] = c2;
        cells[i].querySelector(".label").textContent =
          `${stock(c2.film)?.name ?? c2.film} ／ ${stock(c2.paper)?.name ?? c2.paper}${hasSub() && c2.subType !== "none" ? " ／ " + SUB_LABEL[c2.subType] : ""}`;
      }
    } catch (e) {
      cells[i].querySelector(".spin").textContent = `失敗: ${e.message}`;
      continue;
    }
    cells[i].querySelector(".spin")?.remove();
  }
  try { await host.call("releaseThumbnails"); } catch { /* 解放できなくても続行 */ }
  // 美しさ採点。フィルター指定時は基準未満の候補を引き直す（最大6回）
  const threshold = parseFloat($("scorefilter")?.value ?? "0");
  for (let i = 0; i < tiles.length; i++) {
    const cv = cells[i].querySelector("canvas");
    if (!cv.width) continue;
    const lb = cells[i].querySelector(".label");
    lb.textContent += " ／ 採点中…";
    let score = await scoreCanvas(cv);
    let tries = 0;
    let bestTry = { cand: tiles[i], score };
    while (threshold > 0 && score != null && score < threshold && tries < 8) {
      tries++;
      lb.textContent = lb.textContent.replace(/ ／ (採点中…|.*未満、引き直し.*…)$/, ` ／ ${score.toFixed(1)}未満、引き直し${tries}回目…`);
      // 近傍の変異だけだと点数が似るので、半分は完全ランダムで振る
      const cand = (best && tries % 2 === 1) ? mutate(best, Math.max(sigma, 0.3)) : randomCandidate();
      try {
        const r = await host.call("thumbnail", cand.film, cand.paper, paramsFor(cand), 720, 8, structuredClone(CROP), 0);
        drawRgba(cv, r);
        applyPost(cv, cand);
        tiles[i] = cand;
        lb.textContent = `${stock(cand.film)?.name ?? cand.film} ／ ${stock(cand.paper)?.name ?? cand.paper}${hasSub() && cand.subType !== "none" ? " ／ " + SUB_LABEL[cand.subType] : ""} ／ 採点中…`;
        score = await scoreCanvas(cv);
        if (score != null && (bestTry.score == null || score > bestTry.score)) bestTry = { cand, score };
      } catch { break; }
    }
    // 基準に届かなかったら、引き直しの中で一番良かったものを残す
    if (threshold > 0 && score != null && score < threshold && bestTry.score > score) {
      try {
        const cand = bestTry.cand;
        const r = await host.call("thumbnail", cand.film, cand.paper, paramsFor(cand), 720, 8, structuredClone(CROP), 0);
        drawRgba(cv, r);
        applyPost(cv, cand);
        tiles[i] = cand;
        lb.textContent = `${stock(cand.film)?.name ?? cand.film} ／ ${stock(cand.paper)?.name ?? cand.paper}${hasSub() && cand.subType !== "none" ? " ／ " + SUB_LABEL[cand.subType] : ""} ／ 採点中…`;
        score = bestTry.score;
      } catch { /* そのまま */ }
    }
    lb.textContent = lb.textContent.replace(/ ／ (採点中…|.*未満、引き直し.*…)$/,
      score != null ? ` ／ 美しさ ${score.toFixed(1)}${threshold > 0 && score < threshold ? "（基準未達）" : ""}${tiles[i]?.spreadRatio != null ? ` ／ 情報${Math.round(tiles[i].spreadRatio * 100)}%` : ""}` : " ／ 採点失敗");
  }
  try { await host.call("releaseThumbnails"); } catch { /* 解放できなくても続行 */ }
  busy = false;
}

function updateInfo() {
  const b = best ? `現在の好み: ${stock(best.film)?.name ?? best.film} ／ ${stock(best.paper)?.name ?? best.paper}` : "まず4枚から1枚選んでください";
  $("info").textContent = `${round}回目 ・ 探索半径 ${sigma.toFixed(2)} ・ ${b}`;
}

async function pick(i) {
  if (busy) return;
  const chosen = tiles[i];
  learnPreference(chosen, tiles.filter((_, j) => j !== i));
  const wasBest = best && JSON.stringify(chosen) === JSON.stringify(best);
  best = structuredClone(chosen);
  // 最良が再び選ばれたら半径を絞る。新しい候補が勝ったら半径は維持する
  sigma = wasBest ? Math.max(0.03, sigma * 0.7) : Math.min(0.4, sigma * 1.05);
  tiles = nextTiles();
  await renderTiles();
}

$("pass").onclick = async () => {
  if (busy) return;
  sigma = Math.min(0.6, sigma * 1.4);
  tiles = best ? [mutate(best, sigma), mutate(best, sigma), mutate(best, sigma), randomCandidate()]
               : nextTiles();
  round++;
  await renderTiles();
};

$("wild").onclick = async () => {
  if (busy) return;
  sigma = 0.45;
  tiles = [randomCandidate(), randomCandidate(), randomCandidate(), randomCandidate()];
  round++;
  await renderTiles();
};

$("restart").onclick = async () => {
  if (busy) return;
  best = null; sigma = 0.35; round = 0; resetPreference();
  tiles = nextTiles();
  await renderTiles();
};

$("newphoto").onclick = () => {
  $("play").classList.add("hidden");
  $("final").classList.add("hidden");
  $("picker").classList.remove("hidden");
};

// ---- 仕上げ ----------------------------------------------------------------

let finalCanvas = null;

$("finish").onclick = async () => {
  if (busy || !best) return;
  busy = true;
  status("フルサイズで現像中…");
  try {
    const r = await host.call("render", best.film, best.paper, paramsFor(best),
      Math.max(photo.width, photo.height), false, false);
    finalCanvas = document.createElement("canvas");
    drawRgba(finalCanvas, r);
    applyPost(finalCanvas, best);
    $("final-img").innerHTML = "";
    const img = document.createElement("img");
    img.src = finalCanvas.toDataURL("image/jpeg", 0.92);
    $("final-img").append(img);
    $("final-info").textContent =
      `${stock(best.film)?.name ?? best.film} ／ ${stock(best.paper)?.name ?? best.paper} ・ ${r.width}×${r.height} ・ ${round}回の選択で到達`;
    $("play").classList.add("hidden");
    $("final").classList.remove("hidden");
    status("完成");
  } catch (e) {
    status(`失敗: ${e.message}`);
  }
  busy = false;
};

function download(name, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

$("dl-jpg").onclick = () => finalCanvas?.toBlob((b) => download("film-sagashi.jpg", b), "image/jpeg", 0.92);
$("dl-png").onclick = () => finalCanvas?.toBlob((b) => download("film-sagashi.png", b), "image/png");
$("dl-preset").onclick = async () => {
  const text = await host.call("exportPreset", best.film, best.paper, paramsFor(best));
  download("film-sagashi-preset.json", new Blob([text], { type: "application/json" }));
};
$("dl-lut").onclick = async () => {
  const text = await host.call("exportLut", best.film, best.paper, paramsFor(best), 33);
  download("film-sagashi.cube", new Blob([text], { type: "text/plain" }));
};
$("back").onclick = () => {
  $("final").classList.add("hidden");
  $("play").classList.remove("hidden");
};

// ---- ジャンルUI ------------------------------------------------------------

function buildGenreChips() {
  const box = $("genres");
  box.innerHTML = "";
  for (const g of GENRES) {
    const b = document.createElement("button");
    b.className = "chip" + (g === genre ? " on" : "");
    b.textContent = g.name;
    b.onclick = async () => {
      if (busy || g === genre) return;
      genre = g;
      buildGenreChips();
      if (photo) {
        best = null; sigma = 0.35; round = 0; resetPreference();
        tiles = nextTiles();
        await renderTiles();
      }
    };
    box.append(b);
  }
}

// ---- 起動 ------------------------------------------------------------------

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
    measureOrigSpread(file);
    // GPUを取り合わないよう、顕著性→SAM の順に回す
    depthPromise.then(() => estimateSaliency(file))
      .then(async () => {
        if (autoMainOn()) { await estimateSamMain(file); if (tiles.length && !busy) await renderTiles(); }
      })
      .then(() => { status("解析完了（深度・目が行く所）"); loadSamSessions().catch(() => {}); });
    photo = await host.call("load", bytes, 0, 0, undefined);
    await depthPromise;
    $("picker").classList.add("hidden");
    $("final").classList.add("hidden");
    $("play").classList.remove("hidden");
    best = null; sigma = 0.35; round = 0; resetPreference();
    tiles = nextTiles();
    status(`${photo.width}×${photo.height} を読み込みました`);
    await renderTiles();
  } catch (e) {
    status(`読み込み失敗: ${e.message}`);
  }
};

(async () => {
  buildGenreChips();
  catalog = await (await fetch("catalog.json")).json();
  await startEngine();
  status(`エンジン準備完了（フィルム${films().length}種・印画紙${papers().length}種）`);
})().catch((e) => status(`起動失敗: ${e.message}`));
