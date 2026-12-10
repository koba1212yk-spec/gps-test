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

let best = null;        // これまで選ばれた最良候補
let sigma = 0.35;       // 探索の半径（正規化空間）
let round = 0;
let tiles = [];         // 現在の4候補
let photo = null;       // { width, height }
let busy = false;

function nextTiles() {
  round++;
  if (!best) return [randomCandidate(), randomCandidate(), randomCandidate(), randomCandidate()];
  const out = [structuredClone(best), mutate(best, sigma), mutate(best, sigma)];
  // 4枚目は時々まったく新しい候補を入れて、局所解から抜ける道を残す
  out.push(round % 4 === 0 ? randomCandidate() : mutate(best, sigma * 1.8));
  // 並びを混ぜる（最良がいつも左上だと位置バイアスが出る）
  for (let i = out.length - 1; i > 0; i--) { const j = rand(i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}


// ---- 深度（パーツ分解ラボと同じ Depth Anything V2 small）-------------------

let depthMap = null;
let ortPromise = null;
function getOrt() {
  ortPromise ??= import("https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/ort.all.min.mjs")
    .then((ort) => { ort.env.wasm.wasmPaths = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/"; return ort; });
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


// ---- 意味ラベル（SegFormer b0 / ADE20K 150種）------------------------------

const SEG_LABELS = ['wall','building','sky','floor','tree','ceiling','road','bed','windowpane','grass','cabinet','sidewalk','person','earth','door','table','mountain','plant','curtain','chair','car','water','painting','sofa','shelf','house','sea','mirror','rug','field','armchair','seat','fence','desk','rock','wardrobe','lamp','bathtub','railing','cushion','base','box','column','signboard','chest of drawers','counter','sand','sink','skyscraper','fireplace','refrigerator','grandstand','path','stairs','runway','case','pool table','pillow','screen door','stairway','river','bridge','bookcase','blind','coffee table','toilet','flower','book','hill','bench','countertop','stove','palm','kitchen island','computer','swivel chair','boat','bar','arcade machine','hovel','bus','towel','light','truck','tower','chandelier','awning','streetlight','booth','television receiver','airplane','dirt track','apparel','pole','land','bannister','escalator','ottoman','bottle','buffet','poster','stage','van','ship','fountain','conveyer belt','canopy','washer','plaything','swimming pool','stool','barrel','basket','waterfall','tent','bag','minibike','cradle','oven','ball','food','step','tank','trade name','microwave','pot','animal','bicycle','lake','dishwasher','screen','blanket','sculpture','hood','sconce','vase','traffic light','tray','ashcan','fan','pier','crt screen','plate','monitor','bulletin board','shower','radiator','glass','clock','flag'];
const SEG_JA = { wall:'壁', building:'建物', sky:'空', floor:'床', tree:'木', ceiling:'天井', road:'道路',
  windowpane:'窓', grass:'草', sidewalk:'歩道', person:'人', earth:'地面', door:'ドア', table:'机',
  mountain:'山', plant:'植物', curtain:'カーテン', chair:'椅子', car:'車', water:'水', painting:'絵',
  sofa:'ソファ', house:'家', sea:'海', mirror:'鏡', field:'野原', fence:'柵', desk:'机', rock:'岩',
  lamp:'ランプ', railing:'手すり', column:'柱', signboard:'看板', sand:'砂', skyscraper:'高層ビル',
  path:'小道', stairs:'階段', river:'川', bridge:'橋', flower:'花', book:'本', hill:'丘', bench:'ベンチ',
  palm:'ヤシの木', boat:'船', bus:'バス', light:'照明', truck:'トラック', tower:'塔', awning:'日よけ',
  streetlight:'街灯', airplane:'飛行機', pole:'柱・ポール', land:'土地', fountain:'噴水', canopy:'天蓋',
  swimming_pool:'プール', 'swimming pool':'プール', waterfall:'滝', tent:'テント', bag:'鞄',
  animal:'動物', bicycle:'自転車', lake:'湖', screen:'画面', sculpture:'彫刻', vase:'花瓶',
  'traffic light':'信号', clock:'時計', flag:'旗', apparel:'服', bed:'ベッド', cabinet:'棚', shelf:'棚' };
let segMap = null;
let currentFile = null; // { labels: Uint8Array, w, h }

async function estimateSeg(file) {
  segMap = null;
  $("seglegend").textContent = "意味ラベルを計算中…";
  try {
    const ort = await getOrt();
    const url = "https://huggingface.co/Xenova/segformer-b0-finetuned-ade-512-512/resolve/main/onnx/model_quantized.onnx";
    const buf = await (await fetch(url)).arrayBuffer();
    let session;
    try { session = await ort.InferenceSession.create(buf, { executionProviders: ["webgpu"] }); }
    catch { session = await ort.InferenceSession.create(buf, { executionProviders: ["wasm"] }); }
    const bmp = await createImageBitmap(file);
    const S = 512;
    const cv = document.createElement("canvas");
    cv.width = S; cv.height = S;
    const cx2 = cv.getContext("2d", { willReadFrequently: true });
    cx2.drawImage(bmp, 0, 0, S, S);
    const px = cx2.getImageData(0, 0, S, S).data;
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    const input = new Float32Array(3 * S * S);
    for (let i = 0; i < S * S; i++)
      for (let c = 0; c < 3; c++) input[c * S * S + i] = (px[i * 4 + c] / 255 - mean[c]) / std[c];
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", input, [1, 3, S, S]) });
    const logits = out[session.outputNames[0]];
    const [, nLabel, lh, lw] = logits.dims;
    const labels = new Uint8Array(lw * lh);
    for (let i = 0; i < lw * lh; i++) {
      let best = 0, bestV = -Infinity;
      for (let c = 0; c < nLabel; c++) {
        const v = logits.data[c * lw * lh + i];
        if (v > bestV) { bestV = v; best = c; }
      }
      labels[i] = best;
    }
    segMap = { labels, w: lw, h: lh, aspect: bmp.width / bmp.height };
    drawSegView();
    buildRoleChips();
  } catch (e) {
    console.warn("意味ラベル推定に失敗", e);
    segMap = null;
    $("seglegend").textContent = `意味ラベルの計算に失敗しました（${e.message}）`;
  }
}

function drawSegView() {
  if (!segMap) return;
  const { labels, w, h, aspect } = segMap;
  const cv = $("segcanvas");
  cv.width = 512; cv.height = Math.round(512 / aspect);
  const ctx = cv.getContext("2d");
  const small = document.createElement("canvas");
  small.width = w; small.height = h;
  const sctx = small.getContext("2d");
  const img = sctx.createImageData(w, h);
  const counts = new Map();
  for (let i = 0; i < w * h; i++) {
    const lb = labels[i];
    counts.set(lb, (counts.get(lb) ?? 0) + 1);
    const [r, g, b] = hsl((lb * 137.5) % 360, 70, 55);
    img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b; img.data[i * 4 + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(small, 0, 0, cv.width, cv.height);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  $("seglegend").textContent = top.map(([lb, n]) => {
    const name = SEG_LABELS[lb]?.trim();
    return `${SEG_JA[name] ?? name} ${Math.round(n / (w * h) * 100)}%`;
  }).join(" ／ ");
}
$("segtoggle").onclick = () => {
  const v = $("segview");
  v.classList.toggle("hidden");
  $("segtoggle").textContent = v.classList.contains("hidden") ? "意味ラベルの分解を見る" : "意味ラベルの分解を隠す";
};


// ---- 主／サブ振り分け -------------------------------------------------------
// 振り分けは人が決める。サブの処理の種類と強さは探索が決める。
const labelRoles = new Map(); // labelId -> "main" | "sub"
const hasSub = () => [...labelRoles.values()].includes("sub") || (autoMainOn() && !!autoMainMask);

function buildRoleChips() {
  const box = $("roles");
  box.innerHTML = "";
  if (!segMap) { $("rolesnote").textContent = ""; return; }
  const counts = new Map();
  for (const lb of segMap.labels) counts.set(lb, (counts.get(lb) ?? 0) + 1);
  const top = [...counts.entries()].filter(([, n]) => n / segMap.labels.length > 0.01)
    .sort((a, b) => b[1] - a[1]).slice(0, 10);
  for (const [lb, n] of top) {
    const name = SEG_LABELS[lb]?.trim();
    const role = labelRoles.get(lb);
    const b = document.createElement("button");
    b.className = "rolechip" + (role ? " " + role : "");
    b.textContent = `${SEG_JA[name] ?? name} ${Math.round(n / segMap.labels.length * 100)}%` +
      (role === "main" ? " ・主" : role === "sub" ? " ・サブ" : "");
    b.onclick = async () => {
      if (busy) return;
      const cur = labelRoles.get(lb);
      if (!cur) labelRoles.set(lb, "main");
      else if (cur === "main") labelRoles.set(lb, "sub");
      else labelRoles.delete(lb);
      buildRoleChips();
      if (photo && tiles.length) await renderTiles();
    };
    box.append(b);
  }
  $("rolesnote").textContent = "ラベルをタップで 未分類→主→サブ と切り替え。サブにした部分の処理（色あせ・モノクロ・ぼかし等）は4枚の候補ごとに変わります。";
}

// サブ領域のマスク（対象サイズ、境界をぼかした 0..1）
function subMask(W, H) {
  if (autoMainOn() && autoMainMask) {
    // 自動主役：主役マスクの外側がサブ
    const small = document.createElement("canvas");
    small.width = autoMainMask.w; small.height = autoMainMask.h;
    const sctx = small.getContext("2d");
    const img = sctx.createImageData(small.width, small.height);
    for (let i = 0; i < small.width * small.height; i++) {
      const v = autoMainMask.data[i] > 0.5 ? 0 : 255;
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
      img.data[i * 4 + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.filter = `blur(${Math.max(1, W / 240)}px)`;
    ctx.drawImage(small, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const mask = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) mask[i] = data[i * 4] / 255;
    return mask;
  }
  if (!segMap || !hasSub()) return null;
  const { labels, w, h } = segMap;
  const small = document.createElement("canvas");
  small.width = w; small.height = h;
  const sctx = small.getContext("2d");
  const img = sctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const v = labelRoles.get(labels[i]) === "sub" ? 255 : 0;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  sctx.putImageData(img, 0, 0);
  const cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const ctx = cv.getContext("2d", { willReadFrequently: true });
  ctx.filter = `blur(${Math.max(1, W / 240)}px)`;
  ctx.drawImage(small, 0, 0, W, H);
  const data = ctx.getImageData(0, 0, W, H).data;
  const mask = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) mask[i] = data[i * 4] / 255;
  return mask;
}

// ---- 顕著性（目が行く所）＋SAM自動主役＋美しさ採点 --------------------------

let salMap = null;      // { data: Float32Array 0..1, w, h, aspect }
let autoMainMask = null; // { data: Float32Array 0..1（主役）, w, h }
const autoMainOn = () => $("automain").checked;

async function ortSession(url) {
  const ort = await getOrt();
  const buf = await (await fetch(url)).arrayBuffer();
  try { return await ort.InferenceSession.create(buf, { executionProviders: ["webgpu"] }); }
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
    const session = await ortSession(
      "https://huggingface.co/BritishWerewolf/U-2-Netp/resolve/main/onnx/model.onnx");
    const { input, bmp } = await imageTensor(file, 320, 320, IMAGENET_MEAN, IMAGENET_STD);
    const out = await session.run({ [session.inputNames[0]]:
      new ort.Tensor("float32", input, [1, 3, 320, 320]) });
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

async function estimateSamMain(file) {
  autoMainMask = null;
  if (!salMap) return;
  try {
    status("SAMで主役を囲んでいます…（初回はモデル読み込み）");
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
    const enc = await ortSession(
      "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/vision_encoder_quantized.onnx");
    const encOut = await enc.run({ pixel_values: new ort.Tensor("float32", input, [1, 3, 1024, 1024]) });
    // 顕著性の熱い領域から最大8点をサンプル
    const hot = [];
    for (let i = 0; i < salMap.w * salMap.h; i++) if (salMap.data[i] > 0.6) hot.push(i);
    if (!hot.length) hot.push(salMap.data.indexOf(Math.max(...salMap.data)));
    const pts = [];
    const nPts = Math.min(8, hot.length);
    for (let k = 0; k < nPts; k++) {
      const i = hot[Math.floor(k * hot.length / nPts)];
      pts.push([(i % salMap.w) / salMap.w * nw, Math.floor(i / salMap.w) / salMap.h * nh]);
    }
    const dec = await ortSession(
      "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/main/onnx/prompt_encoder_mask_decoder_quantized.onnx");
    const decOut = await dec.run({
      input_points: new ort.Tensor("float32", new Float32Array(pts.flat()), [1, 1, pts.length, 2]),
      input_labels: new ort.Tensor("int64", new BigInt64Array(pts.map(() => 1n)), [1, 1, pts.length]),
      image_embeddings: encOut.image_embeddings,
      image_positional_embeddings: encOut.image_positional_embeddings,
    });
    const iou = decOut.iou_scores.data;
    let best = 0;
    for (let k = 1; k < 3; k++) if (iou[k] > iou[best]) best = k;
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
    nimaSession ??= await ortSession(
      "https://huggingface.co/Hawkynt/photomanager-models/resolve/main/nima-mobilenetv2.onnx");
    const cv = document.createElement("canvas");
    cv.width = 224; cv.height = 224;
    const cx2 = cv.getContext("2d", { willReadFrequently: true });
    cx2.drawImage(canvas, 0, 0, 224, 224);
    const px = cx2.getImageData(0, 0, 224, 224).data;
    const input = new Float32Array(3 * 224 * 224);
    for (let i = 0; i < 224 * 224; i++)
      for (let c = 0; c < 3; c++) input[c * 224 * 224 + i] = px[i * 4 + c] / 127.5 - 1;
    const out = await nimaSession.run({ [nimaSession.inputNames[0]]:
      new ort.Tensor("float32", input, [1, 3, 224, 224]) });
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
function applyPost(canvas, cand) {
  const blurAmt = cand.x[13], hazeAmt = cand.x[14], vigAmt = cand.x[15];
  const subAmt = cand.x[16] ?? 0.5;
  const doSub = hasSub() && cand.subType && cand.subType !== "none" && subAmt >= 0.02;
  if (blurAmt < 0.02 && hazeAmt < 0.02 && vigAmt < 0.02 && !doSub) return canvas;
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext("2d");
  const sharp = ctx.getImageData(0, 0, W, H);
  let blurred = null;
  if (depthMap && blurAmt >= 0.02) {
    const bc = document.createElement("canvas");
    bc.width = W; bc.height = H;
    const bctx = bc.getContext("2d");
    bctx.filter = `blur(${Math.max(1, blurAmt * 22 * W / 720)}px)`;
    bctx.drawImage(canvas, 0, 0);
    blurred = bctx.getImageData(0, 0, W, H);
  }
  const out = sharp.data, bl = blurred?.data;
  const mask = doSub ? subMask(W, H) : null;
  let subBlurred = null;
  if (mask && cand.subType === "blur") {
    const bc = document.createElement("canvas");
    bc.width = W; bc.height = H;
    const bctx = bc.getContext("2d");
    bctx.filter = `blur(${Math.max(1, 14 * W / 720)}px)`;
    bctx.drawImage(canvas, 0, 0);
    subBlurred = bctx.getImageData(0, 0, W, H).data;
  }
  const cx = W / 2, cy = H / 2, maxR = Math.hypot(cx, cy);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (depthMap) {
        const d = depthAt(x, y, W, H); // 1=近い
        if (bl) {
          const m = Math.min(1, Math.abs(d - depthMap.focus) * 2.2) * blurAmt;
          out[i]     += (bl[i]     - out[i])     * m;
          out[i + 1] += (bl[i + 1] - out[i + 1]) * m;
          out[i + 2] += (bl[i + 2] - out[i + 2]) * m;
        }
        if (hazeAmt >= 0.02) {
          const far = Math.max(0, depthMap.focus - d) * 1.6;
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

async function renderTiles() {
  busy = true;
  const grid = $("grid");
  grid.innerHTML = "";
  const cells = tiles.map((cand, i) => {
    const btn = document.createElement("button");
    btn.className = "tile";
    btn.innerHTML = `<canvas width="3" height="2"></canvas><span class="spin">現像中…</span>
      <span class="label">${stock(cand.film)?.name ?? cand.film} ／ ${stock(cand.paper)?.name ?? cand.paper}${hasSub() && cand.subType !== "none" ? " ／ " + SUB_LABEL[cand.subType] : ""}</span>`;
    btn.onclick = () => pick(i);
    grid.append(btn);
    return btn;
  });
  updateInfo();
  for (let i = 0; i < tiles.length; i++) {
    const cand = tiles[i];
    try {
      const r = await host.call("thumbnail", cand.film, cand.paper, paramsFor(cand), 720, 8, structuredClone(CROP), 0);
      const cv = cells[i].querySelector("canvas");
      drawRgba(cv, r);
      applyPost(cv, cand);
    } catch (e) {
      cells[i].querySelector(".spin").textContent = `失敗: ${e.message}`;
      continue;
    }
    cells[i].querySelector(".spin")?.remove();
  }
  try { await host.call("releaseThumbnails"); } catch { /* 解放できなくても続行 */ }
  busy = false;
  // 美しさ採点は参考表示のみ
  for (let i = 0; i < tiles.length; i++) {
    const cv = cells[i].querySelector("canvas");
    if (!cv.width) continue;
    const score = await scoreCanvas(cv);
    if (score != null) cells[i].querySelector(".label").textContent += ` ／ 美しさ ${score.toFixed(1)}`;
  }
}

function updateInfo() {
  const b = best ? `現在の好み: ${stock(best.film)?.name ?? best.film} ／ ${stock(best.paper)?.name ?? best.paper}` : "まず4枚から1枚選んでください";
  $("info").textContent = `${round}回目 ・ 探索半径 ${sigma.toFixed(2)} ・ ${b}`;
}

async function pick(i) {
  if (busy) return;
  const chosen = tiles[i];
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
  best = null; sigma = 0.35; round = 0;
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
        best = null; sigma = 0.35; round = 0;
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
    labelRoles.clear();
    autoMainMask = null;
    currentFile = file;
    buildRoleChips();
    const depthPromise = estimateDepth(file);
    // GPUを取り合わないよう、意味ラベル→顕著性→SAM の順に回す
    depthPromise.then(() => estimateSeg(file))
      .then(() => estimateSaliency(file))
      .then(async () => {
        if (autoMainOn()) { await estimateSamMain(file); if (tiles.length && !busy) await renderTiles(); }
      });
    photo = await host.call("load", bytes, 0, 0, undefined);
    await depthPromise;
    $("picker").classList.add("hidden");
    $("final").classList.add("hidden");
    $("play").classList.remove("hidden");
    best = null; sigma = 0.35; round = 0;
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
