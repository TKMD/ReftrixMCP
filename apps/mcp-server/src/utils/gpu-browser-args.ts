// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * GPU有効化ブラウザ起動フラグの共通定義
 *
 * page-ingest-adapter.ts と webgl-animation-handler.ts と live motion の GPU mode で使う
 * Chromiumブラウザ起動フラグを一元管理する。
 *
 * @module utils/gpu-browser-args
 */

/**
 * GPU有効化ブラウザの共通起動フラグ
 *
 * - `--use-angle=gl`: ANGLE GLバックエンドを使用
 * - `--enable-gpu-rasterization`: GPUラスタライズを有効化
 * - `--disable-dev-shm-usage`: Docker環境対応（/dev/shm枯渇防止）
 *
 * 全ブラウザは `launchChromium()` が Chromium の sandbox を有効にして起動する
 * （`utils/browser-sandbox`、INV-SEC-CHROMIUM-SANDBOX-003）。sandbox の下で WebGL を動かすために、次の 2 つは
 * 渡さない（実測、ADR-0057 Amendment 3 §10 と Amendment 4）:
 * - `--gpu-sandbox-start-early`: sandbox の下で GL を壊す（`--disable-gpu` のブラウザでも WebGL が
 *   使えなくなる）。
 * - `--ignore-gpu-blocklist`: ブラウザが危険と判断した GPU を使わせてしまう。実測では無くても RTX 3060 で
 *   hardware の WebGL が取れる（効果なし）。ブロックされる GPU の host は software（SwiftShader）になる。
 *
 * All browsers are started by `launchChromium()` with the Chromium sandbox on (`utils/browser-sandbox`,
 * INV-SEC-CHROMIUM-SANDBOX-003). So that WebGL works under it, these two are not passed (measured,
 * ADR-0057 Amendment 3 §10 and Amendment 4): `--gpu-sandbox-start-early` breaks GL under the sandbox
 * (WebGL is unavailable even in a `--disable-gpu` browser), and `--ignore-gpu-blocklist` would force a
 * GPU the browser judged unsafe (no measured benefit: hardware WebGL on an RTX 3060 works without it; a
 * host with a blocklisted GPU falls back to software SwiftShader).
 */
export const GPU_BROWSER_BASE_ARGS: readonly string[] = [
  "--use-angle=gl",
  "--enable-gpu-rasterization",
  "--disable-dev-shm-usage",
] as const;

/**
 * WebGL検出用の追加フラグ
 *
 * GPU有効化に加えて `--enable-webgl` を含む。
 * canvas.getContext('webgl') が null を返す問題を回避するために必要。
 */
export const WEBGL_BROWSER_ARGS: readonly string[] = [
  ...GPU_BROWSER_BASE_ARGS,
  "--enable-webgl",
] as const;

/**
 * WebGL が要らないブラウザを GPU process ごと sandbox して起動する引数（SEC M-2、ADR-0058 Amendment 1）
 *
 * - `--disable-software-rasterizer`: SwiftShader（software GL。JIT のため sandbox の外の GPU process が
 *   要る）の道を閉じる。これで GPU process を sandbox に入れられる。
 * - `--gpu-sandbox-failures-fatal`: GPU sandbox を起動できない host では software に落とさず失敗させる
 *   （fail-closed）。
 *
 * 実測（headless shell、この host）: renderer 2 / GPU process 2 / WebGL なし / 豊富なページ・
 * `design.verify_reproduction` の PNG・axe の違反は既定の起動と同一。**`--disable-webgl` 単独では GPU process は
 * 0 のまま**（sandbox の効果はこの 2 つの組から来る）。
 * **WebGL が要るブラウザには付けない**: GPU のない host で WebGL が消える（実測、SwiftShader に落ちられない）。
 * 例外: 運用者が `REFTRIX_SOFTWARE_WEBGL=off` を選んだときは `launchChromium()` が全ブラウザに意図して付ける
 * （ADR-0058 Amendment 7）。
 * 付けてよいのは、JS を実行しない・WebGL を使わないと決まっている呼び出しだけ。
 *
 * Arguments that start a WebGL-free browser with the GPU process sandboxed too (SEC M-2, ADR-0058
 * Amendment 1): `--disable-software-rasterizer` closes the SwiftShader (software GL, which needs an
 * unsandboxed GPU process for its JIT) path; `--gpu-sandbox-failures-fatal` fails closed on a host
 * that cannot start the GPU sandbox instead of falling back to software. Measured (headless shell): renderer 2,
 * GPU process 2, no WebGL; the `design.verify_reproduction` PNG and axe violations are identical to a
 * default launch. `--disable-webgl` alone leaves the GPU process at 0 (the effect comes from the pair).
 * Never pass them to a browser that needs WebGL: on a GPU-less host WebGL disappears (measured). Exception: when
 * the operator chooses `REFTRIX_SOFTWARE_WEBGL=off`, `launchChromium()` adds them to every browser on purpose
 * (ADR-0058 Amendment 7).
 */
export const NO_WEBGL_SANDBOXED_ARGS: readonly string[] = [
  "--disable-software-rasterizer",
  "--gpu-sandbox-failures-fatal",
] as const;
