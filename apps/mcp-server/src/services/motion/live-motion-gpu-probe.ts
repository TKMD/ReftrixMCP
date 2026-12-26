// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Opt-in GPU mode for live motion / 動きの記録の GPU mode（opt-in、ADR-0057 Amendment 3）
 *
 * 既定の取り込みは `--disable-gpu` の共有ブラウザなので、WebGL は software（SwiftShader）か使えず、
 * 「WebGL を要求したが headless では見えない」という記録になる。環境変数 `LIVE_MOTION_GPU_MODE=true`
 * のとき、記録が「ページが WebGL を使う」ことを示し、かつ hardware の renderer が見えていないページだけ、
 * `GPU_BROWSER_BASE_ARGS` の専用ブラウザでもう一度アクセスして、WebGL の context が取れるかを観測する。
 *
 * - 既定は無効。無効なら専用ブラウザは起動しない。
 * - 専用ブラウザは `launchChromium()` で起動する（egress guard を通る）。1 回の観測ごとに起動し、使い終わったら
 *   必ず閉じる（時間切れで遅れて起動したものも閉じる）。共有しない。
 * - Chromium の sandbox を有効にして起動する（`chromiumSandbox: true`）。Playwright は `chromiumSandbox` が
 *   true でない限り `--no-sandbox` を付けるので、これを外すと信頼できないページの WebGL / shader を sandbox なしで
 *   実行することになる。sandbox で起動できない host（user namespace の制限など）では観測しない（sandbox なしに
 *   落とさない）。sandbox の下で hardware の WebGL が動くよう、`--gpu-sandbox-start-early`（sandbox 下で GL を
 *   壊す）と `--ignore-gpu-blocklist`（ブラウザが危険と判断した GPU を使わせてしまう）は渡さない。
 * - 上限時間は `min(20 秒, 取り込みの締め切りまでの残り - 余裕)`（Node 側）。どの失敗・時間切れも null（fail-open）。
 * - この観測は VRAM を使う。Ollama / ONNX と取り合うので、同じ GPU で Vision や embedding が走っている間は
 *   有効にしない（ADR-0057 Amendment 3）。
 * - 返すのは数・enum・真偽値だけ。URL・renderer の文字列・画素は持たない。
 *
 * The default ingest runs in a `--disable-gpu` shared browser, so WebGL is software (SwiftShader) or
 * unavailable and the record says "requested but not observable headless". With the environment
 * variable `LIVE_MOTION_GPU_MODE=true`, a page whose record shows WebGL involvement and no hardware
 * renderer is visited once more in a dedicated browser with `GPU_BROWSER_BASE_ARGS` to observe whether
 * a WebGL context can be obtained. Off by default (no dedicated browser at all). The browser is
 * started with `launchChromium()` (egress guard applies), per observation, never shared, and always
 * closed, including one that arrives late after a timeout. It is launched with the Chromium sandbox
 * on (`chromiumSandbox: true`): Playwright adds `--no-sandbox` unless that is true, which would run
 * an untrusted page's WebGL / shaders unsandboxed. A host that cannot start the sandbox (user-namespace
 * limits, ...) is not observed; it never falls back to no sandbox. So that hardware WebGL works under
 * the sandbox, `--gpu-sandbox-start-early` (breaks GL under the sandbox) and `--ignore-gpu-blocklist`
 * (would force a GPU the browser judged unsafe) are not passed. The budget is `min(20 s, time left
 * before the ingest deadline minus a margin)` on the Node side; any failure or timeout yields null
 * (fail-open). The observation uses VRAM, which Ollama / ONNX also use,
 * so it is not meant to run while Vision or embedding runs on the same GPU. It returns only numbers,
 * enums and booleans: no URL, renderer string or pixels.
 *
 * @module services/motion/live-motion-gpu-probe
 */

import {
  isHardwareWebglKnownUnavailable,
  isSoftwareWebglOff,
  newLeasedContext,
} from "../shared-browser-manager";
import type { Browser, LaunchOptions } from "playwright";
import { browserUserAgent } from "../../utils/browser-user-agent";
import { isChromiumSandboxOptedOut, CHROMIUM_SANDBOX_ENV } from "../../utils/browser-sandbox";
import { GPU_BROWSER_BASE_ARGS } from "../../utils/gpu-browser-args";
import { launchChromium } from "../../utils/launch-chromium";
import { logger } from "../../utils/logger";
import {
  judgeVramHeadroom,
  queryVramDetailed,
  queryVramSafely,
  type VramQueryResult,
} from "../vision/vram-utils";
import {
  collectLiveMotion,
  installLiveMotionHook,
  settleWithin,
  type LiveMotionInventory,
  type LiveMotionUnobservableReason,
  type WebGLObservability,
} from "./live-motion-capture";

// =============================================
// 定数 / Constants
// =============================================

/** GPU mode を有効にする環境変数（`true` のときだけ有効）/ Env var enabling GPU mode (only `true`) */
export const LIVE_MOTION_GPU_MODE_ENV = "LIVE_MOTION_GPU_MODE";

/** 観測の上限時間（ms、起動からアクセスと収集まで）/ Observation budget (ms, launch through collection) */
export const LIVE_MOTION_GPU_TIMEOUT_MS = 20_000;

/** ページを開いた後、canvas が context を要求するまで待つ時間（ms）/ Wait after opening for canvases to ask for contexts */
export const LIVE_MOTION_GPU_SETTLE_MS = 1_000;

/**
 * 観測の前に必要な空き VRAM（MB）。Ollama（Vision）や ONNX（DINOv2 / e5）と同じ GPU を取り合うので、
 * 空きがこれ未満なら観測しない。nvidia-smi が無い host（ENOENT。NVIDIA 以外・GPU なし）だけは量が分からず
 * 観測を続ける。nvidia-smi があるのに時間切れ・ドライバのエラー・出力が読めないときは、空きが判定できない
 * ので観測しない。見るのは全 GPU のうち空きが最小のもの（複数 GPU の host でも、最も余裕のない GPU で判断する）。
 * Free VRAM (MB) required before observing. The GPU is shared with Ollama (Vision) and ONNX
 * (DINOv2 / e5), so below this the observation is skipped. Only a host without nvidia-smi (ENOENT:
 * non-NVIDIA, no GPU) proceeds without knowing the amount; when nvidia-smi exists but times out, fails
 * in the driver or prints something unreadable the headroom cannot be judged and the observation is
 * skipped. The GPU with the least free VRAM across all GPUs decides (the most constrained one on a multi-GPU host).
 */
export const LIVE_MOTION_GPU_MIN_FREE_VRAM_MB = 1_024;

/**
 * 取り込みの締め切りの手前に残す余裕（ms）。観測の上限はこれを引いた残りまでに縮める。
 * Margin kept before the ingest deadline; the observation budget shrinks to what remains after it.
 */
export const LIVE_MOTION_GPU_DEADLINE_MARGIN_MS = 5_000;

/**
 * 観測に必要な最小の時間（ms。起動・アクセス・待ち・収集）。残りがこれ未満なら観測しない。
 * Minimum time (ms) an observation needs (launch, open, wait, collect); below it nothing is observed.
 */
export const LIVE_MOTION_GPU_MIN_BUDGET_MS = 4_000;

/**
 * GPU mode の専用ブラウザの引数。共有の GPU 引数そのもの（`--gpu-sandbox-start-early` と
 * `--ignore-gpu-blocklist` は含まれない、ADR-0057 Amendment 4 / ADR-0058）。
 * Arguments of the GPU-mode dedicated browser: the shared GPU arguments themselves (they contain
 * neither `--gpu-sandbox-start-early` nor `--ignore-gpu-blocklist`, ADR-0057 Amendment 4 / ADR-0058).
 */
export const LIVE_MOTION_GPU_LAUNCH_ARGS: readonly string[] = [...GPU_BROWSER_BASE_ARGS];

/** viewport の既定（取り込みと同じ）/ Default viewport (same as the ingest) */
const DEFAULT_VIEWPORT = { width: 1920, height: 1080 } as const;

// =============================================
// 型 / Types
// =============================================

/** ジョブの結果に載せる GPU mode の観測 / The GPU-mode observation carried in the job result */
export interface LiveMotionGpuObservation {
  observability: WebGLObservability;
  contextsRequested: number;
  contextsSucceeded: number;
  contextsFailed: number;
  notObservableHeadless: boolean;
  reasons: LiveMotionUnobservableReason[];
  /** 起動から収集までにかかった時間（ms）/ Time from launch through collection (ms) */
  elapsedMs: number;
}

/** 観測するか・しないかの理由 / Why the observation runs or not */
export type GpuObservationReason =
  | "no_live_record"
  | "webgl_not_involved"
  | "already_hardware"
  | "webgl_requested"
  | "rendering_in_worker"
  | "webgl_library";

/** 観測の判断 / The decision */
export interface GpuObservationDecision {
  observe: boolean;
  reason: GpuObservationReason;
}

/** 観測のオプション / Options */
export interface GpuObservationOptions {
  viewport?: { width: number; height: number };
  /** 上限時間（既定 20 秒）/ Time budget (default 20 s) */
  timeoutMs?: number;
  /** 取り込みの締め切り（epoch ms）。残りから余裕を引いた分に上限を縮める / Ingest deadline (epoch ms); the budget shrinks to what remains minus the margin */
  deadlineAt?: number;
}

/** 差し替えられる依存（テスト用）/ Replaceable dependencies (for tests) */
export interface GpuObservationDeps {
  launch?: (options?: LaunchOptions) => Promise<Browser>;
  /** 空き VRAM の問い合わせ（既定は nvidia-smi）/ Free-VRAM query (nvidia-smi by default) */
  queryVram?: () => Promise<VramQueryResult>;
}

// =============================================
// 判断 / Decide
// =============================================

/** GPU mode が有効か（`true` だけが有効）/ Whether GPU mode is on (only `true`) */
export function isLiveMotionGpuModeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LIVE_MOTION_GPU_MODE_ENV]?.trim().toLowerCase() === "true";
}

/**
 * 記録から、専用ブラウザで観測する価値があるかを決める。WebGL がページに関わっていないこと、既に
 * hardware が見えていること、記録が無いことは観測しない。
 * Decides from the record whether a dedicated observation is worth it: not when WebGL is not involved,
 * when a hardware renderer is already seen, or when there is no record.
 */
export function shouldObserveWithGpu(record: LiveMotionInventory | null): GpuObservationDecision {
  if (record === null) return { observe: false, reason: "no_live_record" };
  const involved: GpuObservationReason | null =
    record.webgl.contextsRequested > 0
      ? "webgl_requested"
      : record.webgl.transferredToOffscreen > 0
        ? "rendering_in_worker"
        : record.libraries.some((l) => l.id === "three" || l.id === "pixi")
          ? "webgl_library"
          : null;
  if (involved === null) return { observe: false, reason: "webgl_not_involved" };
  if (record.webgl.observability === "hardware") {
    return { observe: false, reason: "already_hardware" };
  }
  return { observe: true, reason: involved };
}

// =============================================
// 観測 / Observe
// =============================================

function toObservation(inv: LiveMotionInventory, elapsedMs: number): LiveMotionGpuObservation {
  return {
    observability: inv.webgl.observability,
    contextsRequested: inv.webgl.contextsRequested,
    contextsSucceeded: inv.webgl.contextsSucceeded,
    contextsFailed: inv.webgl.contextsFailed,
    notObservableHeadless: inv.webgl.notObservableHeadless,
    reasons: [...inv.webgl.reasons],
    elapsedMs: Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.round(elapsedMs) : 0,
  };
}

/**
 * operator が sandbox を切っているとき（`REFTRIX_CHROMIUM_SANDBOX=false`）は観測しない。`launchChromium()` は
 * 全ブラウザの sandbox を切るので、GPU mode の `chromiumSandbox: true` も黙って上書きされ、信頼できない
 * ページの WebGL / shader を hardware GPU で sandbox なしに動かしてしまう。
 * No observation while the operator has the sandbox off (`REFTRIX_CHROMIUM_SANDBOX=false`): `launchChromium()`
 * would silently override GPU mode's `chromiumSandbox: true` and run an untrusted page's WebGL / shaders
 * on a hardware GPU without a sandbox.
 */
function blockedBySandboxOptOut(): boolean {
  if (!isChromiumSandboxOptedOut()) return false;
  logger.warn(
    `[LiveMotionGpu] Skipping the GPU observation: ${CHROMIUM_SANDBOX_ENV}=false turns the Chromium sandbox off, and GPU mode never runs an untrusted page on the GPU without it`
  );
  return true;
}

/**
 * 専用ブラウザを起動してよい量の空き VRAM があるか。true になるのは、空きが十分と読めたときと、
 * nvidia-smi が無い（ENOENT）ときだけ。nvidia-smi があるのに判定できない（時間切れ・ドライバのエラー・
 * 出力が読めない・問い合わせが例外）ときは false。
 * Whether enough VRAM is free to launch the dedicated browser. True only when enough is read free or
 * there is no nvidia-smi (ENOENT); false when nvidia-smi exists but the headroom cannot be judged
 * (timeout, driver error, unreadable output, a throwing query).
 */
async function hasVramHeadroom(query: () => Promise<VramQueryResult>): Promise<boolean> {
  const headroom = judgeVramHeadroom(
    await queryVramSafely(query),
    LIVE_MOTION_GPU_MIN_FREE_VRAM_MB
  );
  if (headroom.kind === "enough" || headroom.kind === "no_nvidia_smi") return true;
  if (headroom.kind === "unjudgeable") {
    logger.warn("[LiveMotionGpu] Free VRAM could not be judged; skipping the GPU observation", {
      reason: headroom.reason,
    });
    return false;
  }
  logger.warn("[LiveMotionGpu] Not enough free VRAM; skipping the GPU observation", {
    freeMb: headroom.freeMb,
    requiredMb: LIVE_MOTION_GPU_MIN_FREE_VRAM_MB,
  });
  return false;
}

/**
 * 観測の上限（ms）。締め切りが無ければ指定の上限、あれば `min(指定の上限, 取り込みの締め切りまでの残り - 余裕)`。
 * 残りが観測に足りない（`LIVE_MOTION_GPU_MIN_BUDGET_MS` 未満）ときは 0。
 * The observation budget (ms): the requested budget without a deadline, otherwise `min(requested, time
 * left before the ingest deadline - margin)`; 0 when what remains is below `LIVE_MOTION_GPU_MIN_BUDGET_MS`.
 */
function observationBudgetMs(options: GpuObservationOptions): number {
  const requested = options.timeoutMs ?? LIVE_MOTION_GPU_TIMEOUT_MS;
  if (options.deadlineAt === undefined)
    return Number.isFinite(requested) && requested > 0 ? requested : 0;
  const remaining = options.deadlineAt - Date.now() - LIVE_MOTION_GPU_DEADLINE_MARGIN_MS;
  if (!Number.isFinite(remaining) || remaining < LIVE_MOTION_GPU_MIN_BUDGET_MS) return 0;
  return Math.min(requested, remaining);
}

/** 時間切れの後に遅れて起動したブラウザを閉じるための印 / Flag so a browser arriving after a timeout is closed */
interface VisitState {
  aborted: boolean;
  browser: Browser | null;
}

/**
 * 2 つ目のブラウザを起動してよいか。ADR-0058 Amendment 7: `off` で hardware の WebGL が無いと確定していれば、
 * WebGL を得られないので起動しない（ページごとの無駄な起動を避ける）。次に空き VRAM を見る。
 * Whether the second browser may launch. ADR-0058 Amendment 7: under `off`, once hardware WebGL is known to be
 * unavailable it cannot get WebGL, so it does not launch (avoids a wasted launch per page). Then free VRAM is checked.
 */
async function mayLaunchGpuBrowser(query: () => Promise<VramQueryResult>): Promise<boolean> {
  if (isSoftwareWebglOff() && isHardwareWebglKnownUnavailable()) return false;
  return hasVramHeadroom(query);
}

async function visit(
  url: string,
  options: GpuObservationOptions,
  deps: GpuObservationDeps,
  state: VisitState,
  endAt: number,
  startedAt: number
): Promise<LiveMotionGpuObservation | null> {
  const launch = deps.launch ?? launchChromium;
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  if (!(await mayLaunchGpuBrowser(deps.queryVram ?? queryVramDetailed))) return null;
  // 時間切れの後（VRAM の問い合わせが遅れたとき）は起動しない / never launch after a timeout (a slow VRAM query)
  if (state.aborted) return null;
  // sandbox 有効の専用ブラウザ（共有しない）。起動にも残りの時間の上限を掛ける
  // A dedicated sandboxed browser (never shared); the launch is bounded by the remaining time too
  const browser = await launch({
    headless: true,
    chromiumSandbox: true,
    args: [...LIVE_MOTION_GPU_LAUNCH_ARGS],
    timeout: Math.max(1_000, endAt - Date.now()),
  });
  if (state.aborted) {
    await browser.close().catch(() => undefined);
    return null;
  }
  state.browser = browser;
  const context = await newLeasedContext(browser, {
    viewport,
    userAgent: browserUserAgent(browser),
  });
  // ページの script より前に hook を入れる。入らなければ観測できない
  // The hook goes in before any page script; without it nothing is observable
  if (!(await installLiveMotionHook(context))) return null;
  const page = await context.newPage();
  await page.goto(url, {
    waitUntil: "domcontentloaded",
    timeout: Math.max(1_000, endAt - Date.now()),
  });
  await new Promise<void>((resolve) => setTimeout(resolve, LIVE_MOTION_GPU_SETTLE_MS));
  const inventory = await collectLiveMotion(page, {
    timeoutMs: Math.max(1_000, endAt - Date.now()),
  });
  return inventory ? toObservation(inventory, Date.now() - startedAt) : null;
}

/**
 * 専用の GPU ブラウザでページをもう一度開き、WebGL の context が取れるかを観測する。失敗・時間切れ・
 * 起動できない環境は null と logger.warn（fail-open）。使い終わったブラウザは必ず閉じる。
 * Opens the page once more in a dedicated GPU browser and observes whether WebGL contexts can be
 * obtained. Null with a logger.warn on failure, timeout or a host that cannot launch it (fail-open);
 * the browser is always closed.
 */
export async function observeLiveMotionWithGpu(
  url: string,
  options: GpuObservationOptions = {},
  deps: GpuObservationDeps = {}
): Promise<LiveMotionGpuObservation | null> {
  if (blockedBySandboxOptOut()) return null;
  const timeoutMs = observationBudgetMs(options);
  if (timeoutMs <= 0) {
    logger.warn("[LiveMotionGpu] No time left before the ingest deadline; GPU observation skipped");
    return null;
  }
  const startedAt = Date.now();
  const state: VisitState = { aborted: false, browser: null };
  try {
    const outcome = await settleWithin(
      visit(url, options, deps, state, startedAt + timeoutMs, startedAt),
      timeoutMs
    );
    if ("error" in outcome) {
      logger.warn("[LiveMotionGpu] Observation failed; continuing without it", {
        error: outcome.error.slice(0, 300),
      });
      return null;
    }
    if (outcome.value === null) {
      logger.warn("[LiveMotionGpu] No record from the GPU browser; continuing without it");
      return null;
    }
    logger.info("[LiveMotionGpu] Observed", {
      observability: outcome.value.observability,
      requested: outcome.value.contextsRequested,
      succeeded: outcome.value.contextsSucceeded,
      elapsedMs: outcome.value.elapsedMs,
    });
    return outcome.value;
  } finally {
    state.aborted = true;
    if (state.browser) await state.browser.close().catch(() => undefined);
  }
}
