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
];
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
    if (dim.path === "grain_scale") return;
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

// ---- 候補の生成と探索 ------------------------------------------------------

const rand = (n) => Math.floor(Math.random() * n);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5; // -1..1 近似

function randomCandidate() {
  return {
    film: films()[rand(films().length)].id,
    paper: papers()[rand(papers().length)].id,
    diffusion: DIFFUSION_FAMILIES[rand(DIFFUSION_FAMILIES.length)],
    // 中央寄りの三角分布。極端な組み合わせの重なりで絵が破綻するのを避ける
    x: DIMS.map(() => (Math.random() + Math.random()) / 2),
  };
}

function mutate(cand, sigma) {
  const c = structuredClone(cand);
  c.x = c.x.map((x) => clamp01(x + gauss() * sigma));
  if (Math.random() < 0.15) c.film = films()[rand(films().length)].id;
  if (Math.random() < 0.10) c.paper = papers()[rand(papers().length)].id;
  if (Math.random() < 0.10) c.diffusion = DIFFUSION_FAMILIES[rand(DIFFUSION_FAMILIES.length)];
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
      <span class="label">${stock(cand.film)?.name ?? cand.film} ／ ${stock(cand.paper)?.name ?? cand.paper}</span>`;
    btn.onclick = () => pick(i);
    grid.append(btn);
    return btn;
  });
  updateInfo();
  for (let i = 0; i < tiles.length; i++) {
    const cand = tiles[i];
    try {
      const r = await host.call("thumbnail", cand.film, cand.paper, paramsFor(cand), 720, 8, structuredClone(CROP), 0);
      drawRgba(cells[i].querySelector("canvas"), r);
    } catch (e) {
      cells[i].querySelector(".spin").textContent = `失敗: ${e.message}`;
      continue;
    }
    cells[i].querySelector(".spin")?.remove();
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

// ---- 起動 ------------------------------------------------------------------

$("file").onchange = async (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  status("写真を読み込み中…");
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    photo = await host.call("load", bytes, 0, 0, undefined);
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
  catalog = await (await fetch("catalog.json")).json();
  await startEngine();
  status(`エンジン準備完了（フィルム${films().length}種・印画紙${papers().length}種）`);
})().catch((e) => status(`起動失敗: ${e.message}`));
