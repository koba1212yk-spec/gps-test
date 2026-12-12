// フィルムさがし: Negs のフィルム物理シミュレーションを、
// 作者初期設定を基準にスライダーで編集するUI。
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

// ---- 顕著性（目が行く所）＋SAM自動主役＋主役 --------------------------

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
$("bokeh").onchange = async () => { await renderPreview(); };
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
  const list = [{ name: "Negs初期設定（作者設定）", make: authorPreset }];
  ossDefaults().forEach((p, i) => list.push({
    name: OSS_NAMES[i] + "（OSS初期設定の翻訳）", make: () => structuredClone(p) }));
  for (const g of GENRES.slice(1)) list.push({
    name: "ジャンル：" + g.name,
    make: () => {
      const x = DIMS.map((_, i) => g.center?.[i] ?? (i === 16 ? 0.6 : i >= POST_START ? 0.18 : 0.5));
      return { film: g.films?.[0] ?? "kodak_portra_400",
               paper: g.papers?.[0] ?? "kodak_portra_endura",
               diffusion: "black_pro_mist", subType: "none", x };
    } });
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
      sec.append(row);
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
  status("フルサイズで現像中…");
  try {
    const r = await host.call("render", current.film, current.paper, paramsFor(current),
      Math.max(photo.width, photo.height), false, false);
    finalCanvas = document.createElement("canvas");
    drawRgba(finalCanvas, r);
    applyPost(finalCanvas, current);
    $("final-img").innerHTML = "";
    const img = document.createElement("img");
    img.src = finalCanvas.toDataURL("image/jpeg", 0.92);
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
  buildControls(); buildPresets(); syncControls(); updatePrefInfo();
  await startEngine();
  status(`エンジン準備完了（フィルム${films().length}種・印画紙${papers().length}種）`);
})().catch((e) => status(`起動失敗: ${e.message}`));
