# フィルムさがし

Negs のフィルム物理シミュレーションのパラメータ空間を、4枚比較・選択で
好みに寄せていく探索UI。写真を読み込むと、ランダムなフィルム設定
（フィルム銘柄・印画紙・露出・ハレーション・拡散・粒子など13次元）で
4枚現像して出す。選ぶたびに探索半径を調整しながら好みの方向へ寄せる。

## 出典とライセンス

フィルムシミュレーションエンジンは以下のオープンソースによる（GPL-3.0）：

- [Negs](https://github.com/noahhaasis/negs) v0.21.0 — ブラウザ／デスクトップ向け
  フィルムシミュレーションアプリ。エンジン（Rust→WASM）と Web UI の土台。
- [spektrafilm](https://github.com/andreavolpato/spektrafilm)（Andrea Volpato）—
  メーカーのデータシートに基づく分光フィルムシミュレーションの原典。
- フィルム／印画紙プロファイルは spektrafilm および Fotufilm 由来（CC BY-SA 4.0。
  `SPEKTRAFILM_LICENSE.txt` / `FOTUFILM_LICENSE.txt` 参照）。

このディレクトリのコードは GPL-3.0 で公開する（`LICENSE`）。
エンジンの Rust ソースは上記 Negs リポジトリ v0.21.0 が対応ソースであり、
ここに含まれる `pkg/spektrafilm_wasm.js` と `assets/engine.gz.b64`
（gzip+base64 化した WASM バイナリ）はそのビルド成果物。

## 上流からの変更点

- `search.js` / `index.html`：新規。4枚比較・選択によるパラメータ探索UI。
- `worker.js`：WASM を `assets/engine.gz.b64` から復号して起動する形に変更。
  rayon スレッド版は同梱していない（GitHub Pages では COOP/COEP が付けられないため）。
- `engine.js`：データファイル取得を `assets/data.gz.b64`（gzip+base64 化した
  JSON バンドル：プロファイル・フィルター・分光アップサンプリングLUT）から
  読む形に変更。
- フィルム枠テクスチャ（borders）は同梱していない。
- 分光アップサンプリングは hanatos2025 のみ同梱し、方式を固定している。

## ビルド方法

Negs リポジトリで `bash web/build.sh` を実行すると `web/pkg/` と
`web/catalog.json` が生成される。`assets/` の2ファイルは、その WASM と
`data/profiles`・`data/filters`・`data/luts/spectral_upsampling/hanatos2025*`
を gzip+base64 化したもの。
