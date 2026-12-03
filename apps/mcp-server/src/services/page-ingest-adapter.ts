// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * PageIngestAdapter
 * Playwrightを直接使用してWebページをインジェストするサービス
 *
 * Crawler依存を排除し、MCP Server内で完結するPlaywright統合
 *
 * @module services/page-ingest-adapter
 */

import { newLeasedContext } from "./shared-browser-manager";
import { browserUserAgent } from "../utils/browser-user-agent";
import { type Browser, type Page, type BrowserContext } from "playwright";
import { logger, isDevelopment } from "../utils/logger";
import { GPU_BROWSER_BASE_ARGS, NO_WEBGL_SANDBOXED_ARGS } from "../utils/gpu-browser-args";
import { BrowserProcessManager } from "./browser-process-manager";
import { isUrlAllowedByRobotsTxt, type RobotsTxtCheckResult } from "@reftrixmcp/core";
import { McpError, ErrorCode } from "../utils/errors";
import {
  attachJobFailure,
  robotsBlockedFailure,
  knownRobotsFetchErrorDetail,
  classifyBrowserError,
  classifyError,
  classifyNavigationMessage,
  getAttachedJobFailure,
  type JobFailure,
} from "../utils/job-failure";
import {
  waitForFiniteAnimations,
  FINITE_ANIMATION_WAIT_MAX_MS,
} from "../utils/wait-for-finite-animations";
import { launchChromium } from "../utils/launch-chromium";
import { SharedBrowserManager } from "./shared-browser-manager";
import { isBlockedHost } from "../utils/url-validator";
import { isNonPublicAddress } from "@reftrixmcp/core";
import { renderJobFailureForClient } from "../utils/sanitize-error";
import net from "node:net";
import {
  PartGeometryCapture,
  stripPartPids,
  type PartGeometryMap,
} from "./part/part-live-geometry";
import { SectionGeometryCapture } from "./section/section-geometry-capture";
import {
  LAZY_SCROLL_MAX_ITERATIONS,
  scrollThroughPageForLazyContent,
  shouldScrollForLazyContent,
} from "./page-lazy-scroll";
import { capturePartStyles, type PartStylesMap } from "./part/part-style-capture";
import {
  LIVE_MOTION_RECORD_KEY,
  collectLiveMotion,
  installLiveMotionHook,
  type LiveMotionInventory,
} from "./motion/live-motion-capture";
import { captureFrameDiff, type LiveMotionFrameDiff } from "./motion/live-motion-frame-diff";
import type { SectionGeometry } from "./section/section-geometry";

/**
 * 番号付きの HTML を返すか（パーツかセクションの実測があるとき）/ Whether to keep numbered HTML
 */
function keepNumberedHtml(
  partGeometry: PartGeometryMap | null,
  sectionGeometry: SectionGeometry | null,
  partStyles: PartStylesMap | null = null
): boolean {
  return partGeometry !== null || sectionGeometry !== null || partStyles !== null;
}

/**
 * パーツの実測位置が無いとき（無効・失敗・残ったパーツ無し・時間切れ）、番号付きのパーツ候補の
 * computed style だけを読む（`capturePartStyles` の依頼時）。実測があれば実測が style も返すので
 * 何もしない。番号が無い・時間切れ・失敗は null。
 * Reads just the computed styles of the numbered part candidates when asked and there is no part
 * live geometry (off, failed, nothing kept, out of time). A no-op when the live geometry exists (it
 * returns styles too); null without numbering, on timeout or on failure.
 */
export async function readPartStylesWhenAsked(
  page: Page,
  options: { capturePartStyles?: boolean },
  partCapture: PartGeometryCapture | null,
  partGeometry: PartGeometryMap | null,
  sectionCapture: SectionGeometryCapture,
  deadlineAt: number
): Promise<PartStylesMap | null> {
  if (partGeometry !== null || !options.capturePartStyles) return null;
  // 番号はパーツ実測が振っていればその候補を、そうでなければセクションの実測が振った候補を使う
  // Use the part capture's candidates when it numbered the page, else the section capture's
  if (partCapture?.isNumbered) {
    return capturePartStyles(page, [...partCapture.candidatePids], {
      duplicates: partCapture.duplicatePids,
      deadlineAt,
    });
  }
  if (!sectionCapture.isNumbered) return null;
  return capturePartStyles(page, sectionCapture.partCandidatePids(), {
    duplicates: sectionCapture.duplicatePids(),
    deadlineAt,
  });
}

/** 実測を結果に付ける（あるものだけ）/ Attaches the measurements that exist */
function attachIngestGeometry(
  result: IngestResult,
  partGeometry: PartGeometryMap | null,
  sectionGeometry: SectionGeometry | null,
  partStyles: PartStylesMap | null = null
): void {
  if (partGeometry) {
    result.partGeometry = partGeometry;
  }
  if (partStyles) {
    result.partStyles = partStyles;
  }
  if (sectionGeometry) {
    result.sectionGeometry = sectionGeometry;
  }
}

// =============================================
// 型定義
// =============================================

/**
 * Playwright Browser の内部API（process()）にアクセスするための型拡張。
 * Playwright の公開型定義には含まれないが、実行時に存在する。
 */
interface BrowserWithProcess extends Browser {
  process?: () => { pid: number } | null;
}

/**
 * Playwright Browser から PID を安全に取得するヘルパー。
 * 内部APIが利用できない場合は undefined を返す。
 */
function getBrowserPid(browser: Browser): number | undefined {
  try {
    return (browser as unknown as BrowserWithProcess).process?.()?.pid;
  } catch {
    return undefined;
  }
}

/**
 * ビューポート設定
 */
export interface IngestViewport {
  width: number;
  height: number;
}

/**
 * WebGL検出結果
 */
export interface WebGLDetectionResult {
  /** WebGLが検出されたか */
  detected: boolean;
  /** 検出されたCanvas要素の数 */
  canvasCount: number;
  /** WebGL 1.0コンテキスト数 */
  webgl1Count: number;
  /** WebGL 2.0コンテキスト数 */
  webgl2Count: number;
  /** Three.js検出 */
  threeJsDetected: boolean;
  /** 検出にかかった時間(ms) */
  detectionTimeMs: number;
}

/**
 * WebGL待機結果
 */
export interface WebGLWaitResult {
  /** 安定化に成功したか */
  stable: boolean;
  /** 待機時間(ms) */
  waitTimeMs: number;
  /** フレームレートが安定したか */
  frameRateStable: boolean;
  /** 最終フレームレート(fps) */
  lastFrameRate?: number;
  /** 理由 */
  reason: "stable" | "timeout" | "no_webgl" | "error";
}

/**
 * インジェストオプション
 */
export interface IngestAdapterOptions {
  /** フルページキャプチャ */
  fullPage?: boolean;
  /** ビューポート設定 */
  viewport?: IngestViewport;
  /** 待機セレクター */
  waitForSelector?: string;
  /** タイムアウト（ms） */
  timeout?: number;
  /** JavaScript無効化 */
  disableJavaScript?: boolean;
  /** ページ読み込み完了判定（デフォルト: 'load'） */
  waitUntil?: "load" | "domcontentloaded" | "networkidle";
  /** DOM安定化待機（React/Vue/Next.js対応） */
  waitForDomStable?: boolean;
  /** DOM安定化判定の無変更時間（ms）（デフォルト: 500） */
  domStableTimeout?: number;
  /** ローディング完了後の追加待機時間（ms） */
  waitForTimeout?: number;
  /** 非表示待機セレクター（ローディング要素など） */
  waitForSelectorHidden?: string;
  /** コンテンツ表示待機セレクター（実際のコンテンツが表示されるまで待機） */
  waitForContentVisible?: string;
  /** ユーザーインタラクション模倣（マウス移動でローディング解除するサイト対応） */
  simulateUserInteraction?: boolean;
  /** スクリーンショットをスキップ */
  skipScreenshot?: boolean;
  /**
   * パーツ候補の位置と computed style をスクリーンショットの前後で測る（VR-M-01）。true のとき
   * `html` には `data-reftrix-pid` が残り、`partGeometry` が返る。保存前に `stripPartPids` で外すこと。
   * Measure part-candidate geometry around the screenshot (VR-M-01). When true and geometry is
   * returned, `html` keeps `data-reftrix-pid`; strip it with `stripPartPids` before persisting.
   */
  capturePartGeometry?: boolean;
  /**
   * パーツ実測（`capturePartGeometry`）が無効でも、番号付きのパーツ候補の computed style だけを測る。
   * 位置・候補の選別・bounding box には関与しない。`capturePartGeometry` が有効なときは実測が style も
   * 返すので何もしない。`partStyles` が返ると `html` には `data-reftrix-pid` が残る（保存前に
   * `stripPartPids` で外すこと）。`captureSectionGeometry` が番号を振れたときだけ動く。
   * Read only the computed styles of numbered part candidates even when `capturePartGeometry` is off.
   * Does not touch positions, candidate selection or bounding boxes. A no-op when
   * `capturePartGeometry` is on (live geometry returns styles too). When `partStyles` is returned,
   * `html` keeps `data-reftrix-pid` (strip it before persisting). Needs the numbering that
   * `captureSectionGeometry` assigns.
   */
  capturePartStyles?: boolean;
  /**
   * セクションの実測位置をフルページのスクリーンショット直後に測る（ADR-0056）。true で実測が
   * 取れたとき `html` には `data-reftrix-pid` が残り、`sectionGeometry` が返る。保存前に
   * `stripPartPids` で外すこと。`capturePartGeometry` とは独立（番号は共有）。
   * Measure section geometry right after the full-page screenshot (ADR-0056). When true and a
   * measurement is returned, `html` keeps `data-reftrix-pid`; strip it before persisting.
   * Independent of `capturePartGeometry` (the numbering is shared).
   */
  captureSectionGeometry?: boolean;
  /**
   * 実ブラウザでの動き（getContext・ライブラリ・canvas / video・rAF 等）を取り込みの終わりに集める
   * （ADR-0057）。true で `liveMotion` が返る（失敗・時間切れは返らない）。hook 自体は WebGL の判定にも
   * 使うので、この値に関係なく常に入れる。
   * Collect live motion (getContext, libraries, canvas / video, rAF, ...) near the end of the ingest
   * (ADR-0057). When true, `liveMotion` is returned (absent on failure or timeout). The hook itself
   * is always installed because WebGL detection reads it too.
   */
  captureLiveMotion?: boolean;
  /**
   * 時間をおいたビューポートのスクリーンショット 3 枚の差分（frame-diff）を、取り込みの最後に集める
   * （ADR-0057 Amendment 3）。true で `frameDiff` が返る（失敗・時間切れ・時間不足は返らない）。上限は
   * 1.5 秒。
   * Collect a timed frame-diff of three viewport screenshots at the very end of the ingest (ADR-0057
   * Amendment 3). When true, `frameDiff` is returned (absent on failure, timeout or lack of time);
   * capped at 1.5 s.
   */
  captureFrameDiff?: boolean;
  /** Computed Styles取得（デフォルトfalse、パフォーマンス考慮） */
  includeComputedStyles?: boolean;
  /** ソースタイプ */
  sourceType?: "award_gallery" | "user_provided";
  /** 利用範囲 */
  usageScope?: "inspiration_only" | "owned_asset";
  /** スクリーンショットオプション */
  screenshotOptions?: {
    format?: "png" | "jpeg";
    quality?: number;
  };
  /**
   * WebGL/3Dサイトの自動検出と適応的待機
   * Canvas要素とWebGLコンテキストを検出し、フレームレート安定化を待機
   * @default true
   */
  adaptiveWebGLWait?: boolean;
  /**
   * WebGL検出時の追加待機時間（ms）
   * requestAnimationFrame同期後に追加で待機する時間
   * @default 5000
   */
  webglExtraWaitMs?: number;
  /**
   * WebGLを完全に無効化
   * 重い3Dサイト（Three.js、WebGL等）でタイムアウトが発生する場合に使用
   * true設定時: 専用ブラウザインスタンスを起動し、WebGL関連機能を無効化
   * @default false
   */
  disableWebGL?: boolean;
  /**
   * タイムアウト時にブラウザプロセスを強制終了
   * WebGLサイトでハングした場合の最終手段として使用
   * @default false
   */
  forceKillOnTimeout?: boolean;
  /**
   * GPU有効化モード（WebGL重サイト向け）
   * --use-angle=gl, --enable-gpu-rasterization を設定（--ignore-gpu-blocklist と --gpu-sandbox-start-early は渡さない、ADR-0058）
   * WebGL重サイト（Linear、Vercel、Notion等）のレンダリングパフォーマンス向上に使用
   * disableWebGL: trueと同時指定された場合はdisableWebGLが優先される
   * @default false
   */
  enableGPU?: boolean;
  /**
   * WebGL待機モード（Phase1-2）
   * Canvas要素の出現を待機し、WebGL初期化完了まで追加待機
   * networkidleが永遠に完了しないWebGLサイト向けの最適化
   * enableGPU: trueと組み合わせて使用推奨
   * @default false
   */
  waitForWebGL?: boolean;
  /**
   * WebGL待機時間（ミリ秒）
   * waitForWebGL: true時のCanvas検出後の追加待機時間
   * @default 3000
   */
  webglWaitMs?: number;
  /**
   * robots.txtを尊重するかどうか（RFC 9309）
   * true: クロール前にrobots.txtを確認し、拒否された場合はエラー
   * false: robots.txtを無視してクロール
   * undefined: 環境変数REFTRIX_RESPECT_ROBOTS_TXTの設定に従う（デフォルト有効）
   */
  respectRobotsTxt?: boolean;
}

/**
 * ソース情報
 */
export interface IngestSourceInfo {
  type: "award_gallery" | "user_provided";
  usageScope: "inspiration_only" | "owned_asset";
  awardSite?: "cssda" | "fwa" | "awwwards";
}

/**
 * ページメタデータ
 */
export interface IngestPageMetadata {
  title: string;
  description?: string | undefined;
  ogImage?: string | undefined;
  favicon?: string | undefined;
  lang?: string | undefined;
  canonical?: string | undefined;
  keywords?: string[] | undefined;
}

/**
 * ビューポート情報
 */
export interface IngestViewportInfo {
  documentWidth: number;
  documentHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  scrollHeight: number;
}

/**
 * スクリーンショット結果
 */
export interface IngestScreenshotResult {
  viewportName: string;
  viewport: IngestViewport;
  data: string;
  format: "png" | "jpeg";
  fullPage: boolean;
  size: number;
}

/**
 * 要素のComputed Styles
 * 取得するCSSプロパティのセット
 */
export interface ElementComputedStyles {
  // 背景
  backgroundColor: string;
  backgroundImage: string;
  // テキスト
  color: string;
  fontSize: string;
  fontFamily: string;
  fontWeight: string;
  lineHeight: string;
  letterSpacing: string;
  textAlign: string;
  textDecoration: string;
  textTransform: string;
  // レイアウト
  display: string;
  position: string;
  flexDirection: string;
  justifyContent: string;
  alignItems: string;
  padding: string;
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  margin: string;
  marginTop: string;
  marginRight: string;
  marginBottom: string;
  marginLeft: string;
  gap: string;
  width: string;
  height: string;
  maxWidth: string;
  minHeight: string;
  // 視覚効果
  border: string;
  borderRadius: string;
  boxShadow: string;
  backdropFilter: string;
  opacity: string;
  overflow: string;
  // トランジション・アニメーション
  transition: string;
  transform: string;
}

/**
 * 子要素のComputed Styles情報
 */
export interface ChildElementStyleInfo {
  /** CSSセレクタ（ユニーク識別用） */
  selector: string;
  /** HTML要素タグ名 */
  tagName: string;
  /** class属性値 */
  className: string;
  /** 親セクションからの相対パス */
  path: string;
  /** 要素のテキストコンテンツ（ボタンやリンクの場合） */
  textContent?: string;
  /** Computed Styles */
  styles: ElementComputedStyles;
}

/**
 * Computed Styles for a section element
 * ブラウザがレンダリングした実際のスタイル値
 */
export interface ComputedStyleInfo {
  /** セクションのインデックス */
  index: number;
  /** HTML要素タグ名 */
  tagName: string;
  /** class属性値 */
  className: string;
  /** id属性値 */
  id: string;
  /** role属性値 */
  role: string;
  /** セクション自体のComputed Styles */
  styles: ElementComputedStyles;
  /** セクション内の子要素のスタイル（重要な要素のみ） */
  children?: ChildElementStyleInfo[];
}

/**
 * インジェスト警告
 */
export interface IngestWarning {
  code: string;
  message: string;
}

/**
 * 求められたときだけ実ブラウザでの動きを集める（ADR-0057）。失敗・時間切れは null。
 * Collects live motion only when asked (ADR-0057); null on failure or timeout.
 */
async function collectLiveMotionWhenAsked(
  page: Page,
  options: { captureLiveMotion?: boolean },
  deadlineAt: number
): Promise<LiveMotionInventory | null> {
  if (options.captureLiveMotion !== true) return null;
  return collectLiveMotion(page, { deadlineAt });
}

/** 記録があるときだけ結果に付ける / Attaches the record only when there is one */
function attachLiveMotion(result: IngestResult, liveMotion: LiveMotionInventory | null): void {
  if (liveMotion) result.liveMotion = liveMotion;
}

/** 差分があるときだけ結果に付ける / Attaches the frame-diff only when there is one */
function attachFrameDiff(result: IngestResult, frameDiff: LiveMotionFrameDiff | null): void {
  if (frameDiff) result.frameDiff = frameDiff;
}

/**
 * 求められたときだけ、時間をおいた画面の差分を撮る（ADR-0057 Amendment 3）。スクリーンショット・
 * 実測・アニメーションの再開・動きの記録が済んだ後に呼ぶ。失敗・時間切れ・時間不足は null。
 * Takes the timed frame-diff only when asked (ADR-0057 Amendment 3), after the screenshot, geometry
 * measurement, animation resume and live-motion record; null on failure, timeout or lack of time.
 */
async function collectFrameDiffWhenAsked(
  page: Page,
  options: { captureFrameDiff?: boolean },
  deadlineAt: number
): Promise<LiveMotionFrameDiff | null> {
  if (options.captureFrameDiff !== true) return null;
  return captureFrameDiff(page, { deadlineAt });
}

/**
 * インジェスト結果
 */
export interface IngestResult {
  success: boolean;
  /** client 向けの失敗文言（`failure` を render したもの）/ client-facing failure text (the rendered `failure`) */
  error?: string;
  /**
   * 型付きの失敗（失敗時）。phase 0 はこれを `failedReason` の型付きコードとして投げる（ADR-0060）。
   * The typed failure (on failure); phase 0 throws it as the typed code stored in `failedReason` (ADR-0060).
   */
  failure?: JobFailure;
  url: string;
  finalUrl: string;
  html: string;
  htmlSize: number;
  screenshots?: IngestScreenshotResult[];
  /** セクション要素のComputed Styles（include_computed_styles: true時のみ） */
  computedStyles?: ComputedStyleInfo[];
  /**
   * パーツ候補の文書座標の位置（`capturePartGeometry` 時のみ）。このとき `html` は番号付き。
   * Part-candidate document geometry (only with `capturePartGeometry`); `html` is then numbered.
   */
  partGeometry?: PartGeometryMap;
  /**
   * パーツ候補の computed style（`capturePartStyles` 時のみ）。このとき `html` は番号付き。
   * Part-candidate computed styles (only with `capturePartStyles`); `html` is then numbered.
   */
  partStyles?: PartStylesMap;
  /**
   * 要素の文書座標の位置とセクション根のレイアウト（`captureSectionGeometry` 時のみ、ADR-0056）。
   * このとき `html` は番号付き。/ Element geometry and section-root layout (only with
   * `captureSectionGeometry`, ADR-0056); `html` is then numbered.
   */
  sectionGeometry?: SectionGeometry;
  /**
   * 実ブラウザでの動きの記録（`captureLiveMotion` 時のみ、ADR-0057）。
   * Live motion record (only with `captureLiveMotion`, ADR-0057).
   */
  liveMotion?: LiveMotionInventory;
  /**
   * 時間をおいた画面の差分（`captureFrameDiff` 時のみ、ADR-0057 Amendment 3）。
   * Timed frame-diff (only with `captureFrameDiff`, ADR-0057 Amendment 3).
   */
  frameDiff?: LiveMotionFrameDiff;
  viewportInfo: IngestViewportInfo;
  metadata: IngestPageMetadata;
  ingestedAt: Date;
  source: IngestSourceInfo;
  /** WebGL検出結果（adaptiveWebGLWait=true時のみ） */
  webglDetection?: WebGLDetectionResult;
  /** WebGL待機結果（WebGL検出時のみ） */
  webglWait?: WebGLWaitResult;
  /** 警告（Graceful Degradation時など） */
  warnings?: IngestWarning[];
}

/**
 * 遷移後の URL がブロック対象か (多層防御)。ホスト名と IP リテラルだけを見る
 * (クエリ文字列の decode や部分一致は使わない。正常なリダイレクト先を誤って拒否しないため)。
 * Whether the post-navigation URL is blocked (defense in depth). Looks only at the host name
 * and IP literals, never at decoded query strings, so legitimate redirect targets pass.
 */
export function isBlockedFinalUrl(finalUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(finalUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHost(host)) return true;
  return net.isIP(host) !== 0 && isNonPublicAddress(host);
}

// =============================================
// DNS リトライ定数・関数
// =============================================

/**
 * DNS関連エラーのリトライ設定
 *
 * ローカルDNSリゾルバ（systemd-resolved等）が断続的にEAI_AGAINを返す
 * 環境に対応するため、DNS解決エラー時のみリトライを行う。
 */
export const DNS_RETRY_CONFIG = {
  /** 最大リトライ回数 */
  MAX_RETRIES: 3,
  /** 基本遅延（ms） - exponential backoffの基本値 */
  BASE_DELAY_MS: 5000,
  /** 最大遅延（ms） - exponential backoffの上限 */
  MAX_DELAY_MS: 20000,
} as const;

/**
 * リトライ可能なDNS関連エラーパターン
 *
 * NXDOMAINは永続的なエラー（ドメインが存在しない）のためリトライ対象外。
 * 一時的なDNSリゾルバ障害のみリトライする。
 */
const DNS_ERROR_PATTERNS = [
  "ERR_NAME_NOT_RESOLVED",
  "ERR_NAME_RESOLUTION_FAILED",
  "EAI_AGAIN",
  "ENOTFOUND",
] as const;

/**
 * 取り込み失敗をクライアント向けの文言にする (CWE-209、ADR-0060)。
 * 型付きの失敗（{@link toIngestFailure}）から文言を引く。Playwright の生のメッセージ（call log や
 * リダイレクト先の URL）は返さない。生のメッセージはサーバーログに出す。
 *
 * Turn an ingest failure into a client-facing message (CWE-209, ADR-0060): the text is looked up from the
 * typed failure ({@link toIngestFailure}); Playwright's raw message (call log, redirect-target URLs) is
 * never returned and goes to the server-side log.
 */
export function toClientIngestError(error: unknown): string {
  return renderJobFailureForClient(toIngestFailure(error));
}

/** Playwright が応答を返さなかったときの内部の message（client には出ない）/ internal message when no response came (never shown to clients) */
const NO_RESPONSE_INTERNAL_MESSAGE = "No response received from page";

/** 取り込みの「遮断された URL」（型付き失敗つきの McpError）/ the blocked-URL McpError carrying its typed failure */
function blockedUrlError(): McpError {
  return attachJobFailure(new McpError(ErrorCode.FORBIDDEN, "Navigation ended at a blocked URL"), {
    code: "BLOCKED_URL",
  });
}

/** robots.txt 遮断の McpError（文言は型付き失敗の render と同じ）/ the robots.txt block McpError (text = the rendered typed failure) */
function robotsBlockedError(url: string, robots: RobotsTxtCheckResult): McpError {
  const failure = robotsBlockedFailure(url, robots.domain, robots.reason, robots.detail);
  // detail は fetch_error の原因 (固定の enum)。有効なものだけ data に載せる / validated detail only
  const detail =
    failure.code === "ROBOTS_BLOCKED" ? knownRobotsFetchErrorDetail(failure.detail) : undefined;
  return attachJobFailure(
    new McpError(ErrorCode.ROBOTS_TXT_BLOCKED, renderJobFailureForClient(failure), {
      domain: robots.domain,
      reason: robots.reason,
      ...(detail !== undefined ? { detail } : {}),
    }),
    failure
  );
}

/**
 * 取り込み失敗を型付きの失敗にする（ADR-0060）。生のメッセージは型に入らない（CWE-209）:
 * 型付き失敗を付けた自前の McpError、ブラウザ起動失敗、`net::ERR_*` / timeout だけを残し、他は分類のみ。
 * Turn an ingest failure into a typed failure; the raw message never enters it.
 */
export function toIngestFailure(error: unknown): JobFailure {
  const attached = getAttachedJobFailure(error);
  if (attached !== null) return attached;
  const browser = classifyBrowserError(error);
  if (browser !== null) return browser;
  if (error instanceof McpError) {
    return {
      code: "INGEST_REJECTED",
      mcpCode: /^[A-Z_]{1,64}$/.test(error.code) ? error.code : "UNKNOWN",
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === NO_RESPONSE_INTERNAL_MESSAGE) return { code: "NO_RESPONSE" };
  return classifyNavigationMessage(message) ?? classifyError(error);
}

/**
 * エラーがリトライ可能なDNS関連エラーかどうかを判定する
 *
 * NXDOMAINは永続的エラー（ドメインが存在しない）のため対象外。
 * 一時的なDNSリゾルバ障害（EAI_AGAIN, ERR_NAME_NOT_RESOLVED等）のみリトライ。
 *
 * @param error - 判定するエラー
 * @returns DNS関連の一時的エラーであればtrue
 */
export function isDnsRelatedError(error: unknown): boolean {
  if (error === null || error === undefined) {
    return false;
  }

  const message = error instanceof Error ? error.message : "";
  if (!message) {
    return false;
  }

  return DNS_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

/**
 * リトライ遅延を計算する（exponential backoff）
 *
 * @param attempt - リトライ試行番号（0-indexed）
 * @returns 遅延時間（ms）
 */
export function calculateRetryDelay(attempt: number): number {
  const delay = DNS_RETRY_CONFIG.BASE_DELAY_MS * Math.pow(2, attempt);
  return Math.min(delay, DNS_RETRY_CONFIG.MAX_DELAY_MS);
}

// =============================================
// 定数
// =============================================

/**
 * デフォルトタイムアウト（ms）
 */
const DEFAULT_TIMEOUT = 30000;

/**
 * デフォルトビューポート
 */
const DEFAULT_VIEWPORT: IngestViewport = {
  width: 1920,
  height: 1080,
};

/**
 * Lazy Loading スクロールの最大反復回数 (SSOT) を返す。
 * Returns the max lazy-loading scroll iteration cap (SSOT).
 *
 * PR-G1 RC1 (SEC-02 = TDA-04): `LAZY_SCROLL_MAX_ITERATIONS` は本モジュールの
 * module-private 定数だが、`PartBboxPlaywrightService` の full-page scroll sweep
 * が同じ上限を共有する必要があるため module-level export として公開する。
 * **再宣言禁止** — part-bbox サービスは本関数を import して上限を取得し、
 * `50` をハードコードで二重定義してはならない (CWE-770 cap drift 防止)。
 *
 * Exposes `LAZY_SCROLL_MAX_ITERATIONS` (module-private constant) as a
 * module-level export so the `PartBboxPlaywrightService` full-page scroll sweep
 * can share the same cap. **Re-declaration is forbidden** — the part-bbox
 * service MUST import this function rather than hardcoding `50` a second time
 * (prevents CWE-770 cap drift).
 *
 * @returns Lazy-loading scroll max iteration cap (50)
 */
export function getLazyScrollMaxIterations(): number {
  return LAZY_SCROLL_MAX_ITERATIONS;
}
/**
 * WebGL関連定数
 */
const WEBGL_CONSTANTS = {
  /** デフォルトの追加待機時間（ms） */
  DEFAULT_EXTRA_WAIT_MS: 5000,
  /** フレームレート安定化の最大待機時間（ms） */
  MAX_FRAME_RATE_WAIT_MS: 10000,
  /** 安定判定に必要な連続安定フレーム数 */
  STABLE_FRAME_COUNT: 3,
  /** 最小許容フレームレート（fps） */
  MIN_STABLE_FPS: 20,
  /** 最大許容フレームレート（fps） */
  MAX_STABLE_FPS: 120,
  /** フレーム間隔の許容変動率（±50%） */
  FRAME_INTERVAL_TOLERANCE: 0.5,
  /** waitForWebGLモードのCanvas検出タイムアウト（ms） */
  CANVAS_WAIT_TIMEOUT_MS: 10000,
  /** waitForWebGLモードのデフォルト待機時間（ms） */
  DEFAULT_WEBGL_WAIT_MS: 3000,
} as const;

/**
 * 操作レベルタイムアウト定数（WebGLサイト用）
 */
const OPERATION_TIMEOUTS = {
  /** page.content()のタイムアウト（ms） */
  CONTENT_EXTRACTION: 30000,
  /** metadata抽出のタイムアウト（ms） */
  METADATA_EXTRACTION: 15000,
  /** viewport情報取得のタイムアウト（ms） */
  VIEWPORT_INFO: 10000,
  /** WebGLサイト用のタイムアウト乗数（通常の2倍） */
  WEBGL_MULTIPLIER: 2,
} as const;

// =============================================
// ヘルパー関数
// =============================================

/**
 * Promiseにタイムアウトを追加
 * WebGLサイトなど重い処理がハングする場合の保護
 *
 * @param promise - 実行するPromise
 * @param timeoutMs - タイムアウト時間（ms）
 * @param operationName - 操作名（エラーメッセージ用）
 * @returns Promise結果またはタイムアウトエラー
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  operationName: string
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`Operation '${operationName}' timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const result = await Promise.race([promise, timeoutPromise]);
    clearTimeout(timeoutId!);
    return result;
  } catch (error) {
    clearTimeout(timeoutId!);
    throw error;
  }
}

// =============================================
// PageIngestAdapter クラス
// =============================================

/**
 * ページインジェストアダプター
 *
 * Playwrightを使用してWebページをキャプチャする
 *
 * @example
 * ```typescript
 * const result = await pageIngestAdapter.ingest({
 *   url: 'https://example.com',
 *   fullPage: true,
 *   timeout: 30000,
 * });
 * ```
 */
/**
 * ページ待機シーケンスの結果
 */
interface PageWaitSequenceResult {
  warnings: IngestWarning[];
  webglDetection: WebGLDetectionResult | undefined;
  webglWait: WebGLWaitResult | undefined;
}

class PageIngestAdapter {
  private readonly sharedBrowser = new SharedBrowserManager();

  /**
   * ページ待機シーケンス（Step 0〜3）を実行する
   *
   * Step 0: ユーザーインタラクション模倣
   * Step 0.5: waitForWebGLモードのCanvas待機
   * Step 1: ローディング要素の非表示待機
   * Step 1.5: コンテンツ要素の可視性待機
   * Step 2: DOM安定化待機
   * Step 2.5: WebGL/3Dサイト適応的待機
   * Step 3: 追加の固定待機時間
   *
   * @param page - Playwrightページ
   * @param ingestOptions - インジェストオプション
   * @param timeout - タイムアウト（ms）
   * @param useWebGLDisabledBrowser - WebGL無効ブラウザ使用フラグ
   * @param withGlobalTimeout - グローバルタイムアウトレース関数
   * @returns 待機結果（warnings, webglDetection, webglWait）
   */
  private async executePageWaitSequence(
    page: Page,
    ingestOptions: IngestAdapterOptions,
    timeout: number,
    useWebGLDisabledBrowser: boolean,
    withGlobalTimeout: <T>(operation: Promise<T>, operationName: string) => Promise<T>
  ): Promise<PageWaitSequenceResult> {
    const warnings: IngestWarning[] = [];
    let webglDetection: WebGLDetectionResult | undefined;
    let webglWait: WebGLWaitResult | undefined;

    // Step 0: ユーザーインタラクション模倣（ローディング解除トリガー）
    if (ingestOptions.simulateUserInteraction !== false) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Step 0: Simulating user interaction");
      }
      try {
        const vp = page.viewportSize() ?? { width: 1440, height: 900 };
        await page.mouse.move(vp.width / 2, vp.height / 2);
        await page.mouse.wheel(0, 100);
        await page.waitForTimeout(500);
        await page.mouse.wheel(0, -100);
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] User interaction simulation completed");
        }
      } catch (e) {
        logger.warn("[PageIngestAdapter] User interaction simulation failed", {
          error: String(e),
        });
      }
    }

    // Step 0.5: waitForWebGLモードのCanvas待機（Phase1-2）
    if (ingestOptions.waitForWebGL === true) {
      if (isDevelopment()) {
        logger.debug(
          "[PageIngestAdapter] Step 0.5: waitForWebGL mode - waiting for canvas element"
        );
      }

      try {
        await page.waitForSelector("canvas", { timeout: WEBGL_CONSTANTS.CANVAS_WAIT_TIMEOUT_MS });

        // live-motion hook の記録を読む（getContext は呼ばない、ADR-0057）
        // Read the live-motion hook record (never call getContext, ADR-0057)
        const hasWebGL = await page.evaluate(`
          (function() {
            var canvas = document.querySelector('canvas');
            if (!canvas) return false;
            var lm = window['${LIVE_MOTION_RECORD_KEY}'];
            var type = lm && typeof lm.contextOf === 'function' ? lm.contextOf(canvas) : null;
            return type === 'webgl' || type === 'webgl2';
          })()
        `);

        if (hasWebGL) {
          const webglWaitMs = ingestOptions.webglWaitMs ?? WEBGL_CONSTANTS.DEFAULT_WEBGL_WAIT_MS;
          if (webglWaitMs > 0) {
            if (isDevelopment()) {
              logger.debug("[PageIngestAdapter] WebGL context found, waiting for initialization", {
                webglWaitMs,
              });
            }
            await page.waitForTimeout(webglWaitMs);
          }
        } else {
          if (isDevelopment()) {
            logger.debug("[PageIngestAdapter] Canvas found but no WebGL context, skipping wait");
          }
        }
      } catch (e) {
        logger.warn("[PageIngestAdapter] waitForWebGL canvas/context check failed, continuing", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }

    // Step 1: ローディング要素の完全非表示を待機
    if (ingestOptions.waitForSelectorHidden) {
      if (isDevelopment()) {
        logger.debug(
          "[PageIngestAdapter] Step 1: Waiting for loading element to become invisible",
          { selector: ingestOptions.waitForSelectorHidden }
        );
      }
      const loadingHiddenResult = await this.waitForLoadingElementHidden(
        page,
        ingestOptions.waitForSelectorHidden,
        Math.min(timeout / 2, 30000)
      );
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Loading element check completed", loadingHiddenResult);
      }
    }

    // Step 1.5: コンテンツ要素の可視性待機
    if (ingestOptions.waitForContentVisible) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Step 1.5: Waiting for content to become visible", {
          selector: ingestOptions.waitForContentVisible,
        });
      }
      try {
        await page.waitForSelector(ingestOptions.waitForContentVisible, {
          state: "visible",
          timeout: Math.min(timeout / 2, 30000),
        });
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] Content element visible");
        }
      } catch {
        logger.warn("[PageIngestAdapter] Content element not found or timeout", {
          selector: ingestOptions.waitForContentVisible,
        });
      }
    }

    // Step 2: DOM安定化待機（React/Vue/Next.js hydration対応）
    if (ingestOptions.waitForDomStable !== false) {
      const domStableTimeout = ingestOptions.domStableTimeout ?? 500;
      const maxWait = Math.min(timeout / 2, 10000);
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Step 2: Waiting for DOM stability", {
          domStableTimeout,
          maxWait,
        });
      }
      const domResult = await withGlobalTimeout(
        this.waitForDomStable(page, domStableTimeout, maxWait),
        "waitForDomStable"
      );
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] DOM stability check completed", domResult);
      }
    }

    // Step 2.5: WebGL/3Dサイト適応的待機
    if (useWebGLDisabledBrowser) {
      warnings.push({
        code: "WEBGL_DISABLED",
        message:
          "WebGL has been disabled for this ingest. 3D/WebGL content will not render correctly.",
      });
      if (isDevelopment()) {
        logger.info("[PageIngestAdapter] Skipping WebGL detection (disableWebGL=true)");
      }
    } else if (ingestOptions.adaptiveWebGLWait !== false) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Step 2.5: Adaptive WebGL wait (enabled by default)");
      }
      try {
        const webglResult = await withGlobalTimeout(
          this.waitForWebGLReady(page, ingestOptions, warnings),
          "waitForWebGLReady"
        );
        webglDetection = webglResult.detection;
        webglWait = webglResult.wait;

        if (webglDetection.detected && isDevelopment()) {
          logger.info("[PageIngestAdapter] WebGL site detected", {
            canvasCount: webglDetection.canvasCount,
            webgl1Count: webglDetection.webgl1Count,
            webgl2Count: webglDetection.webgl2Count,
            threeJsDetected: webglDetection.threeJsDetected,
            frameRateStable: webglWait?.frameRateStable,
            lastFrameRate: webglWait?.lastFrameRate,
          });
        }
      } catch (e) {
        const errorMessage = e instanceof Error ? e.message : String(e);
        warnings.push({
          code: "WEBGL_WAIT_ERROR",
          message: `WebGL adaptive wait failed: ${toClientIngestError(e)}`,
        });
        logger.warn("[PageIngestAdapter] WebGL adaptive wait failed, continuing", {
          error: errorMessage,
        });
      }
    }

    // Step 3: 追加の固定待機時間（アニメーション完了用）
    if (ingestOptions.waitForTimeout && ingestOptions.waitForTimeout > 0) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Step 3: Additional wait", {
          waitForTimeout: ingestOptions.waitForTimeout,
        });
      }
      await page.waitForTimeout(ingestOptions.waitForTimeout);
    }

    return { warnings, webglDetection, webglWait };
  }

  /**
   * ローディング要素の完全非表示を待機（CSS opacity/visibility対応）
   *
   * Playwrightの`state: 'hidden'`はCSSアニメーション（opacity変化）を検知しないため、
   * JavaScript でcomputed styleを直接チェックする
   *
   * @param page - Playwrightページ
   * @param selector - ローディング要素のセレクター（カンマ区切り複数可）
   * @param timeout - 最大待機時間（ms）
   */
  private async waitForLoadingElementHidden(
    page: Page,
    selector: string,
    timeout: number = 30000
  ): Promise<{ hidden: boolean; waitTime: number; reason: string }> {
    const startTime = Date.now();

    // セレクターを分割（カンマ区切り対応）
    const selectors = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const result = await page.evaluate(
      `(async function() {
        var startTime = Date.now();
        var timeout = ${timeout};
        var selectors = ${JSON.stringify(selectors)};
        var checkInterval = 100; // 100ms間隔でチェック

        function isElementHidden(el) {
          if (!el) return true;

          var style = window.getComputedStyle(el);

          // display: none
          if (style.display === 'none') return true;

          // visibility: hidden
          if (style.visibility === 'hidden') return true;

          // opacity: 0 (またはほぼ0)
          var opacity = parseFloat(style.opacity);
          if (opacity < 0.01) return true;

          // サイズが0
          var rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return true;

          // pointer-events: none かつ opacity < 0.1 はフェードアウト中とみなす
          if (style.pointerEvents === 'none' && opacity < 0.1) return true;

          return false;
        }

        function checkAllHidden() {
          for (var i = 0; i < selectors.length; i++) {
            var elements = document.querySelectorAll(selectors[i]);
            for (var j = 0; j < elements.length; j++) {
              if (!isElementHidden(elements[j])) {
                return false; // まだ可視の要素がある
              }
            }
          }
          return true; // すべて非表示（または要素なし）
        }

        return new Promise(function(resolve) {
          // 初回チェック
          if (checkAllHidden()) {
            resolve({
              hidden: true,
              waitTime: Date.now() - startTime,
              reason: 'already_hidden'
            });
            return;
          }

          // ポーリングでチェック
          var intervalId = setInterval(function() {
            if (checkAllHidden()) {
              clearInterval(intervalId);
              resolve({
                hidden: true,
                waitTime: Date.now() - startTime,
                reason: 'became_hidden'
              });
              return;
            }

            if (Date.now() - startTime >= timeout) {
              clearInterval(intervalId);
              resolve({
                hidden: false,
                waitTime: Date.now() - startTime,
                reason: 'timeout'
              });
            }
          }, checkInterval);
        });
      })()`
    );

    const typedResult = result as { hidden: boolean; waitTime: number; reason: string };

    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Loading element visibility check", {
        hidden: typedResult.hidden,
        waitTime: typedResult.waitTime,
        reason: typedResult.reason,
        elapsedTotal: Date.now() - startTime,
      });
    }

    return typedResult;
  }

  /**
   * DOM安定化を待機（React/Vue/Next.js ハイドレーション対応）
   *
   * MutationObserverを使用してDOMの変更を監視し、
   * 指定時間内に変更がなくなったら安定したと判断
   *
   * @param page - Playwrightページ
   * @param stableTimeout - 安定判定の無変更時間（ms）
   * @param maxWait - 最大待機時間（ms）
   */
  private async waitForDomStable(
    page: Page,
    stableTimeout: number = 500,
    maxWait: number = 10000
  ): Promise<{ stable: boolean; mutations: number; waitTime: number }> {
    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Waiting for DOM to stabilize...", {
        stableTimeout,
        maxWait,
      });
    }

    const result = await page.evaluate(
      `(async function() {
        const stableTimeout = ${stableTimeout};
        const maxWait = ${maxWait};
        const startTime = Date.now();
        let mutationCount = 0;
        let lastMutationTime = Date.now();

        return new Promise((resolve) => {
          // 最大待機タイムアウト
          const maxWaitTimer = setTimeout(() => {
            observer.disconnect();
            resolve({
              stable: false,
              mutations: mutationCount,
              waitTime: Date.now() - startTime,
              reason: 'max_wait_exceeded'
            });
          }, maxWait);

          // 安定化チェック用インターバル
          const checkInterval = setInterval(() => {
            const timeSinceLastMutation = Date.now() - lastMutationTime;
            if (timeSinceLastMutation >= stableTimeout) {
              clearInterval(checkInterval);
              clearTimeout(maxWaitTimer);
              observer.disconnect();
              resolve({
                stable: true,
                mutations: mutationCount,
                waitTime: Date.now() - startTime,
                reason: 'dom_stable'
              });
            }
          }, 100);

          // MutationObserver設定
          const observer = new MutationObserver((mutations) => {
            // 重要な変更のみカウント（テキストノードの軽微な変更を除外）
            const significantMutations = mutations.filter(m => {
              // 追加・削除されたノードがある
              if (m.addedNodes.length > 0 || m.removedNodes.length > 0) {
                // スクリプトタグやスタイルタグは除外
                for (const node of m.addedNodes) {
                  if (node.nodeType === 1) {
                    const el = node;
                    if (el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE') {
                      return true;
                    }
                  }
                }
                for (const node of m.removedNodes) {
                  if (node.nodeType === 1) {
                    const el = node;
                    if (el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE') {
                      return true;
                    }
                  }
                }
                return false;
              }
              // 属性変更（class, style等）
              if (m.type === 'attributes') {
                return true;
              }
              return false;
            });

            if (significantMutations.length > 0) {
              mutationCount += significantMutations.length;
              lastMutationTime = Date.now();
            }
          });

          observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'data-loaded', 'data-hydrated'],
          });
        });
      })()`
    );

    const typedResult = result as {
      stable: boolean;
      mutations: number;
      waitTime: number;
      reason?: string;
    };

    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] DOM stability check completed", {
        stable: typedResult.stable,
        mutations: typedResult.mutations,
        waitTime: typedResult.waitTime,
        reason: typedResult.reason,
      });
    }

    return typedResult;
  }

  /**
   * WebGL/Canvas要素を検出
   *
   * Canvas要素とWebGLコンテキストの存在を確認し、
   * Three.js等の3Dライブラリの検出も行う
   *
   * @param page - Playwrightページ
   * @returns WebGL検出結果
   */
  private async detectWebGL(page: Page): Promise<WebGLDetectionResult> {
    const startTime = Date.now();

    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Detecting WebGL/Canvas elements...");
    }

    const result = await page.evaluate(`
      (function() {
        var canvases = document.querySelectorAll('canvas');
        var webgl1Count = 0;
        var webgl2Count = 0;

        // 各 Canvas の WebGL context は live-motion hook の記録で数える。getContext を呼ぶと
        // context の無い canvas に context を作ってしまうため呼ばない（ADR-0057）。
        // Count each canvas's WebGL context from the live-motion hook record; calling getContext
        // would create a context on a canvas that has none (ADR-0057).
        var lm = window['${LIVE_MOTION_RECORD_KEY}'];
        var contextOf = lm && typeof lm.contextOf === 'function' ? lm.contextOf : null;
        for (var i = 0; i < canvases.length && contextOf; i++) {
          var type = contextOf(canvases[i]);
          if (type === 'webgl2') webgl2Count++;
          else if (type === 'webgl') webgl1Count++;
        }

        // Three.js検出
        var threeJsDetected = !!(
          window.THREE ||
          window.__THREE__ ||
          window.__THREE_DEVTOOLS__ ||
          document.querySelector('[data-three]') ||
          document.querySelector('[data-engine*="three"]')
        );

        // R3F (React Three Fiber) 検出
        if (!threeJsDetected) {
          threeJsDetected = !!(
            document.querySelector('[class*="r3f"]') ||
            document.querySelector('[data-r3f]')
          );
        }

        return {
          detected: canvases.length > 0 && (webgl1Count > 0 || webgl2Count > 0),
          canvasCount: canvases.length,
          webgl1Count: webgl1Count,
          webgl2Count: webgl2Count,
          threeJsDetected: threeJsDetected
        };
      })()
    `);

    const typedResult = result as Omit<WebGLDetectionResult, "detectionTimeMs">;
    const detectionTimeMs = Date.now() - startTime;

    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] WebGL detection completed", {
        ...typedResult,
        detectionTimeMs,
      });
    }

    return {
      ...typedResult,
      detectionTimeMs,
    };
  }

  /**
   * requestAnimationFrameでフレームレート安定化を待機
   *
   * WebGLサイトの初期化完了を判定するため、
   * 3フレーム連続で安定したフレームレート（20-120fps）になるまで待機
   *
   * @param page - Playwrightページ
   * @param maxWaitMs - 最大待機時間（ms）
   * @returns WebGL待機結果
   */
  private async waitForStableFrameRate(
    page: Page,
    maxWaitMs: number = WEBGL_CONSTANTS.MAX_FRAME_RATE_WAIT_MS
  ): Promise<WebGLWaitResult> {
    const startTime = Date.now();

    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Waiting for stable frame rate...", {
        maxWaitMs,
      });
    }

    try {
      const result = await page.evaluate(
        `(async function() {
          var maxWait = ${maxWaitMs};
          var startTime = performance.now();
          var stableFrameCount = ${WEBGL_CONSTANTS.STABLE_FRAME_COUNT};
          var minFps = ${WEBGL_CONSTANTS.MIN_STABLE_FPS};
          var maxFps = ${WEBGL_CONSTANTS.MAX_STABLE_FPS};
          var tolerance = ${WEBGL_CONSTANTS.FRAME_INTERVAL_TOLERANCE};

          // フレーム間隔の期待値（60fps基準: 16.67ms）
          var expectedInterval = 1000 / 60;
          var minInterval = 1000 / maxFps;  // 8.33ms (120fps)
          var maxInterval = 1000 / minFps;  // 50ms (20fps)

          return new Promise(function(resolve) {
            var frameCount = 0;
            var lastTime = performance.now();
            var stableFrames = 0;
            var lastFps = 0;
            var rafId = null;

            function checkFrame(currentTime) {
              var now = currentTime || performance.now();
              var delta = now - lastTime;
              lastTime = now;
              frameCount++;

              // 初回フレームはスキップ
              if (frameCount === 1) {
                rafId = requestAnimationFrame(checkFrame);
                return;
              }

              // フレームレートを計算
              var currentFps = delta > 0 ? 1000 / delta : 0;
              lastFps = currentFps;

              // 安定判定: フレーム間隔が許容範囲内か
              var isStable = delta >= minInterval && delta <= maxInterval;

              // さらに厳密に: 前回との変動率をチェック
              if (frameCount > 2 && isStable) {
                isStable = true;
              }

              if (isStable) {
                stableFrames++;
              } else {
                stableFrames = 0;
              }

              // 安定判定達成
              if (stableFrames >= stableFrameCount) {
                cancelAnimationFrame(rafId);
                resolve({
                  stable: true,
                  waitTimeMs: Math.round(now - startTime),
                  frameRateStable: true,
                  lastFrameRate: Math.round(lastFps),
                  reason: 'stable'
                });
                return;
              }

              // タイムアウトチェック
              if (now - startTime >= maxWait) {
                cancelAnimationFrame(rafId);
                resolve({
                  stable: false,
                  waitTimeMs: Math.round(now - startTime),
                  frameRateStable: false,
                  lastFrameRate: Math.round(lastFps),
                  reason: 'timeout'
                });
                return;
              }

              rafId = requestAnimationFrame(checkFrame);
            }

            rafId = requestAnimationFrame(checkFrame);
          });
        })()`
      );

      const typedResult = result as WebGLWaitResult;

      if (isDevelopment()) {
        logger.info("[PageIngestAdapter] Frame rate stabilization check completed", {
          ...typedResult,
          totalElapsed: Date.now() - startTime,
        });
      }

      return typedResult;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      logger.warn("[PageIngestAdapter] Frame rate check failed", {
        error: errorMessage,
        elapsed: Date.now() - startTime,
      });

      return {
        stable: false,
        waitTimeMs: Date.now() - startTime,
        frameRateStable: false,
        reason: "error",
      };
    }
  }

  /**
   * WebGL初期化完了を待機（適応的待機戦略）
   *
   * 1. WebGL/Canvas検出
   * 2. 検出時: requestAnimationFrame同期で安定化待機
   * 3. 必要に応じてnetworkidleにフォールバック
   * 4. 追加の固定待機時間
   *
   * @param page - Playwrightページ
   * @param options - インジェストオプション
   * @param warnings - 警告配列（Graceful Degradation時に追加）
   * @returns WebGL検出・待機結果
   */
  private async waitForWebGLReady(
    page: Page,
    options: IngestAdapterOptions,
    warnings: IngestWarning[]
  ): Promise<{
    detection: WebGLDetectionResult;
    wait?: WebGLWaitResult;
  }> {
    // Step 1: WebGL検出
    const detection = await this.detectWebGL(page);

    // WebGL未検出の場合は早期リターン
    if (!detection.detected) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] No WebGL detected, skipping adaptive wait");
      }
      return { detection };
    }

    // Step 2: フレームレート安定化待機
    const maxWaitMs = Math.min(
      WEBGL_CONSTANTS.MAX_FRAME_RATE_WAIT_MS,
      (options.timeout ?? DEFAULT_TIMEOUT) / 3
    );

    const waitResult = await this.waitForStableFrameRate(page, maxWaitMs);

    // Step 3: Graceful Degradation - 安定化失敗時は警告を追加
    if (!waitResult.stable) {
      warnings.push({
        code: "WEBGL_FRAME_RATE_UNSTABLE",
        message: `WebGL frame rate not stabilized after ${waitResult.waitTimeMs}ms, continuing with current state`,
      });

      if (isDevelopment()) {
        logger.warn(
          "[PageIngestAdapter] WebGL frame rate not stabilized, continuing with current state",
          {
            waitResult,
          }
        );
      }
    }

    // Step 4: 追加の固定待機時間
    const extraWaitMs = options.webglExtraWaitMs ?? WEBGL_CONSTANTS.DEFAULT_EXTRA_WAIT_MS;
    if (extraWaitMs > 0) {
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Additional WebGL wait", { extraWaitMs });
      }
      await page.waitForTimeout(extraWaitMs);
    }

    return { detection, wait: waitResult };
  }

  /**
   * 共有ブラウザインスタンスを取得（Worker pipeline用）
   * PageIngestAdapterが管理するシングルトンブラウザを外部サービスと共有し、
   * Chromiumプロセス数を削減する（4→1）
   */
  public async getSharedBrowser(): Promise<Browser> {
    return this.getBrowser();
  }

  /**
   * ブラウザを起動（遅延初期化）
   *
   * v0.1.0改善:
   * - ブラウザが閉じられている場合を検出し、自動的に再起動
   * - isConnected()チェックで陳腐化した参照を検出
   *
   * v0.1.0セキュリティ改善:
   * - Chromium の sandbox を有効にして起動する（launchChromium が chromiumSandbox: true を付ける、INV-SEC-CHROMIUM-SANDBOX-003）
   * - --gpu-sandbox-start-early は渡さない（sandbox の下で GL を壊す、実測 ADR-0057 Amendment 4）
   */
  private async getBrowser(): Promise<Browser> {
    // 起動引数（GPU の条件付き hardware GL）・切断と webgl 喪失での作り直しは SharedBrowserManager が担う
    // ADR-0058 Amendment 2。起動は launchChromium() を通る（egress guard / sandbox の不変条件）
    return this.sharedBrowser.get();
  }

  /**
   * GPU有効化ブラウザを起動（専用インスタンス、共有しない）
   * WebGL重サイト（Linear、Vercel、Notion等）のレンダリングパフォーマンス向上のため使用
   * --use-angle=glでOpenGL ESバックエンドを使用し、GPUアクセラレーションを有効化
   * このブラウザは使用後に必ず閉じる必要がある
   *
   * Phase1-1: GPU有効化オプション追加
   */
  private async launchGPUEnabledBrowser(): Promise<Browser> {
    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] Launching GPU-enabled Chromium browser...");
    }
    return launchChromium({
      headless: true,
      args: [...GPU_BROWSER_BASE_ARGS],
    });
  }

  /**
   * WebGL無効化ブラウザを起動（専用インスタンス、共有しない）
   * 重い3Dサイトでハングを防止するため、WebGL関連機能を完全に無効化
   * このブラウザは使用後に必ず閉じる必要がある
   */
  private async launchWebGLDisabledBrowser(): Promise<Browser> {
    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] Launching WebGL-disabled Chromium browser...");
    }
    return launchChromium({
      headless: true,
      args: [
        // 標準のセキュリティ/パフォーマンス設定
        "--disable-gpu",
        "--disable-dev-shm-usage",
        // WebGL/3D関連を完全に無効化
        "--disable-webgl",
        "--disable-webgl2",
        "--disable-3d-apis",
        // software GL を閉じ、GPU sandbox を起動できない host では失敗させる（SEC M-2）
        ...NO_WEBGL_SANDBOXED_ARGS,
        "--disable-accelerated-2d-canvas",
        "--disable-accelerated-video-decode",
        // 追加のパフォーマンス最適化
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        // タイムアウト強制用
        "--disable-hang-monitor",
      ],
    });
  }

  /**
   * ページからメタデータを抽出
   */
  private async extractMetadata(page: Page): Promise<IngestPageMetadata> {
    // page.evaluate内でTypeScriptヘルパー関数(__name)が使用されないよう、
    // シンプルな構造で記述
    const result = await page.evaluate(`
      (function() {
        function getMetaContent(name) {
          var el = document.querySelector('meta[name="' + name + '"]') ||
                   document.querySelector('meta[property="' + name + '"]');
          return el ? el.getAttribute('content') : undefined;
        }

        function getFavicon() {
          var link = document.querySelector('link[rel="icon"]') ||
                     document.querySelector('link[rel="shortcut icon"]');
          return link ? link.getAttribute('href') : undefined;
        }

        var canonicalEl = document.querySelector('link[rel="canonical"]');
        var keywordsStr = getMetaContent('keywords');

        return {
          title: document.title || '',
          description: getMetaContent('description') || getMetaContent('og:description'),
          ogImage: getMetaContent('og:image'),
          favicon: getFavicon(),
          lang: document.documentElement.lang || undefined,
          canonical: canonicalEl ? canonicalEl.getAttribute('href') : undefined,
          keywords: keywordsStr ? keywordsStr.split(',').map(function(k) { return k.trim(); }) : undefined,
        };
      })()
    `);
    return result as IngestPageMetadata;
  }

  /**
   * ビューポート情報を取得
   */
  private async getViewportInfo(page: Page, viewport: IngestViewport): Promise<IngestViewportInfo> {
    // page.evaluate内でTypeScriptヘルパー関数(__name)が使用されないよう、
    // 文字列形式で記述し、パラメータは別途渡す
    const result = await page.evaluate(`
      (function() {
        return {
          documentWidth: document.documentElement.scrollWidth,
          documentHeight: document.documentElement.scrollHeight,
          viewportWidth: ${viewport.width},
          viewportHeight: ${viewport.height},
          scrollHeight: document.body ? document.body.scrollHeight : 0,
        };
      })()
    `);
    return result as IngestViewportInfo;
  }

  /**
   * セクション要素とその子要素のComputed Stylesを抽出
   *
   * ブラウザがレンダリングした実際のスタイル値を取得し、
   * デザインの正確な再現を可能にする
   *
   * 取得する子要素:
   * - 見出し: h1-h6
   * - ボタン: button, a.btn, [role="button"]
   * - リンク: a（主要なもの）
   * - 入力: input, select, textarea
   * - コンテナ: div（直接の子のみ、display: flex/gridのもの）
   * - 画像: img
   * - 段落: p（最初の3つのみ）
   *
   * @param page - Playwrightページ
   * @returns Computed Styles配列
   */
  private async extractComputedStyles(page: Page): Promise<ComputedStyleInfo[]> {
    if (isDevelopment()) {
      logger.debug("[PageIngestAdapter] Extracting computed styles...");
    }

    const result = await page.evaluate(`
      (function() {
        // ユニークなセレクタを生成
        function getUniqueSelector(el) {
          if (el.id) {
            return '#' + el.id;
          }
          if (el.className && typeof el.className === 'string') {
            var classes = el.className.trim().split(/\\s+/).filter(function(c) {
              return c.length > 0 && !c.startsWith('_') && c.length < 50;
            }).slice(0, 3);
            if (classes.length > 0) {
              return el.tagName.toLowerCase() + '.' + classes.join('.');
            }
          }
          return el.tagName.toLowerCase();
        }

        // 親セクションからの相対パスを取得
        function getRelativePath(el, sectionEl) {
          var path = [];
          var current = el;
          while (current && current !== sectionEl) {
            var tagName = current.tagName.toLowerCase();
            var siblings = current.parentElement ? Array.from(current.parentElement.children).filter(function(s) {
              return s.tagName === current.tagName;
            }) : [];
            if (siblings.length > 1) {
              var index = siblings.indexOf(current) + 1;
              path.unshift(tagName + '[' + index + ']');
            } else {
              path.unshift(tagName);
            }
            current = current.parentElement;
          }
          return path.join(' > ');
        }

        // 要素のComputed Stylesを取得
        function getElementStyles(el) {
          var style = window.getComputedStyle(el);
          return {
            // 背景
            backgroundColor: style.backgroundColor,
            backgroundImage: style.backgroundImage,
            // テキスト
            color: style.color,
            fontSize: style.fontSize,
            fontFamily: style.fontFamily,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            letterSpacing: style.letterSpacing,
            textAlign: style.textAlign,
            textDecoration: style.textDecoration,
            textTransform: style.textTransform,
            // レイアウト
            display: style.display,
            position: style.position,
            flexDirection: style.flexDirection,
            justifyContent: style.justifyContent,
            alignItems: style.alignItems,
            padding: style.padding,
            paddingTop: style.paddingTop,
            paddingRight: style.paddingRight,
            paddingBottom: style.paddingBottom,
            paddingLeft: style.paddingLeft,
            margin: style.margin,
            marginTop: style.marginTop,
            marginRight: style.marginRight,
            marginBottom: style.marginBottom,
            marginLeft: style.marginLeft,
            gap: style.gap,
            width: style.width,
            height: style.height,
            maxWidth: style.maxWidth,
            minHeight: style.minHeight,
            // 視覚効果
            border: style.border,
            borderRadius: style.borderRadius,
            boxShadow: style.boxShadow,
            backdropFilter: style.backdropFilter,
            opacity: style.opacity,
            overflow: style.overflow,
            // トランジション・アニメーション
            transition: style.transition,
            transform: style.transform
          };
        }

        // 子要素のスタイルを取得
        function getChildrenStyles(sectionEl, maxChildren) {
          var children = [];
          var childSelectors = 'h1, h2, h3, h4, h5, h6, button, a[href], input, select, textarea, img, p, [role="button"], [class*="btn"], [class*="button"]';
          var childElements = sectionEl.querySelectorAll(childSelectors);

          // 直接の子divでflex/gridレイアウトのものも追加
          var directDivs = Array.from(sectionEl.children).filter(function(el) {
            if (el.tagName !== 'DIV') return false;
            var style = window.getComputedStyle(el);
            return style.display === 'flex' || style.display === 'grid';
          });

          var allElements = Array.from(childElements).concat(directDivs);
          var processed = new Set();

          // 段落は最初の3つのみ
          var pCount = 0;
          var MAX_P = 3;

          for (var i = 0; i < allElements.length && children.length < maxChildren; i++) {
            var el = allElements[i];

            // 重複チェック
            if (processed.has(el)) continue;
            processed.add(el);

            // 非表示要素はスキップ
            var style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;

            // 段落の制限
            if (el.tagName === 'P') {
              if (pCount >= MAX_P) continue;
              pCount++;
            }

            var textContent = '';
            if (el.tagName === 'BUTTON' || el.tagName === 'A' || el.getAttribute('role') === 'button') {
              textContent = (el.textContent || '').trim().substring(0, 100);
            } else if (el.tagName.match(/^H[1-6]$/)) {
              textContent = (el.textContent || '').trim().substring(0, 200);
            }

            children.push({
              selector: getUniqueSelector(el),
              tagName: el.tagName,
              className: el.className || '',
              path: getRelativePath(el, sectionEl),
              textContent: textContent || undefined,
              styles: getElementStyles(el)
            });
          }

          return children;
        }

        var sectionSelectors = 'section, header, footer, main, nav, article, aside, [role="banner"], [role="main"], [role="contentinfo"], [role="navigation"]';
        var sections = document.querySelectorAll(sectionSelectors);
        var MAX_CHILDREN_PER_SECTION = 30;

        return Array.from(sections).map(function(el, index) {
          var children = getChildrenStyles(el, MAX_CHILDREN_PER_SECTION);

          return {
            index: index,
            tagName: el.tagName,
            className: el.className || '',
            id: el.id || '',
            role: el.getAttribute('role') || '',
            styles: getElementStyles(el),
            children: children.length > 0 ? children : undefined
          };
        });
      })()
    `);

    const computedStyles = result as ComputedStyleInfo[];

    if (isDevelopment()) {
      const totalChildren = computedStyles.reduce((sum, s) => sum + (s.children?.length ?? 0), 0);
      logger.debug("[PageIngestAdapter] Computed styles extracted", {
        sectionCount: computedStyles.length,
        totalChildElements: totalChildren,
      });
    }

    return computedStyles;
  }

  /**
   * URLからWebページをインジェストする
   *
   * @param options - インジェストオプション
   * @returns インジェスト結果
   */
  async ingest(options: IngestAdapterOptions & { url: string }): Promise<IngestResult> {
    const { url, ...ingestOptions } = options;
    const viewport = ingestOptions.viewport ?? DEFAULT_VIEWPORT;
    const timeout = ingestOptions.timeout ?? DEFAULT_TIMEOUT;
    // disableWebGLはenableGPUより優先される
    const useWebGLDisabledBrowser = ingestOptions.disableWebGL === true;
    // GPU有効化（disableWebGLがtrueの場合は無効）
    const useGPUEnabledBrowser = !useWebGLDisabledBrowser && ingestOptions.enableGPU === true;
    const forceKillOnTimeout = ingestOptions.forceKillOnTimeout === true;

    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] Starting ingest", {
        url,
        viewport,
        timeout,
        disableWebGL: useWebGLDisabledBrowser,
        enableGPU: useGPUEnabledBrowser,
        forceKillOnTimeout,
      });
    }

    // robots.txt チェック（RFC 9309準拠）
    const robotsResult = await isUrlAllowedByRobotsTxt(url, ingestOptions.respectRobotsTxt);
    if (!robotsResult.allowed) {
      throw robotsBlockedError(url, robotsResult);
    }

    let context: BrowserContext | null = null;
    let page: Page | null = null;
    let globalTimeoutId: ReturnType<typeof setTimeout> | null = null;
    // WebGL無効化またはGPU有効化ブラウザを使用する場合は専用インスタンス
    let dedicatedBrowser: Browser | null = null;
    // プロセス強制終了用のPID
    let browserPid: number | undefined;
    // タイムアウトreject関数（グローバルタイムアウト時にPromiseをrejectするため）
    let timeoutReject: ((error: Error) => void) | null = null;
    // BrowserProcessManager（専用ブラウザ使用時のみ作成）
    let processManager: BrowserProcessManager | null = null;

    try {
      // ブラウザを取得
      // 優先順位: disableWebGL > enableGPU > 通常ブラウザ
      let browser: Browser;
      if (useWebGLDisabledBrowser) {
        dedicatedBrowser = await this.launchWebGLDisabledBrowser();
        browser = dedicatedBrowser;
        // browser.process() はPlaywrightの型定義に含まれていないが、実行時に存在
        browserPid = getBrowserPid(browser);
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] Using dedicated WebGL-disabled browser", {
            pid: browserPid,
          });
        }
      } else if (useGPUEnabledBrowser) {
        // GPU有効化ブラウザ（専用インスタンス）
        dedicatedBrowser = await this.launchGPUEnabledBrowser();
        browser = dedicatedBrowser;
        browserPid = getBrowserPid(browser);
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] Using dedicated GPU-enabled browser", {
            pid: browserPid,
          });
        }
      } else {
        browser = await this.getBrowser();
        // 共有ブラウザのPIDも取得（強制終了時に必要）
        browserPid = getBrowserPid(browser);
      }

      // BrowserProcessManagerを作成（専用ブラウザ使用時またはforceKillOnTimeout有効時）
      if (dedicatedBrowser && forceKillOnTimeout) {
        processManager = new BrowserProcessManager({
          browser: dedicatedBrowser,
          forceKillOnTimeout: true,
          killGracePeriodMs: 5000,
        });
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] BrowserProcessManager created for dedicated browser");
        }
      }

      // 新しいコンテキストを作成
      context = await newLeasedContext(browser, {
        viewport,
        javaScriptEnabled: !ingestOptions.disableJavaScript,
        userAgent: browserUserAgent(browser),
      });
      // ページの script より前に hook を入れる（WebGL の判定と動きの記録、ADR-0057）。失敗しても続ける
      // Install the hook before any page script (WebGL detection and live motion, ADR-0057);
      // failure is non-fatal
      await installLiveMotionHook(context);

      page = await context.newPage();

      // ページレベルのデフォルトタイムアウトを設定
      // page.evaluate()等にはネイティブタイムアウトオプションがないため、
      // ページ全体のタイムアウトを設定することでハング防止
      page.setDefaultTimeout(timeout);

      // グローバルタイムアウトハンドラー: タイムアウト時にページ/ブラウザを強制クローズ
      // これにより、ハングしたpage.evaluate()も中断される
      // Note: page.evaluate()にはネイティブタイムアウトがないため、この方法でハングを防止
      // さらに、timeoutRejectを呼び出してメインのPromiseもrejectする
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutReject = reject;
      });

      const globalTimeoutMs = timeout + 5000;
      // パーツの描画確認はこの締め切りより前に終える / The part paint check ends before this
      const ingestStartedAt = Date.now();
      const ingestDeadlineAt = ingestStartedAt + timeout;

      globalTimeoutId = setTimeout(async () => {
        const timeoutError = new Error(
          `Global timeout: ingest operation exceeded ${timeout}ms for ${url}`
        );

        if (isDevelopment()) {
          logger.error("[PageIngestAdapter] Global timeout triggered, force closing", {
            url,
            timeout,
            forceKillOnTimeout,
            browserPid,
          });
        }

        // Phase 1: ページをクローズ
        try {
          await Promise.race([
            page?.close(),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("page.close timeout")), 5000)
            ),
          ]);
        } catch {
          logger.warn("[PageIngestAdapter] page.close() failed or timed out");
        }

        // Phase 2: 専用ブラウザを使用している場合はブラウザをクローズ
        // BrowserProcessManagerを使用してタイムアウト付きクローズと強制終了を処理
        if (dedicatedBrowser) {
          if (processManager) {
            // BrowserProcessManagerを使用: タイムアウト付きクローズ（失敗時は自動で強制終了）
            const closed = await processManager.closeWithTimeout(5000);
            if (!closed && isDevelopment()) {
              logger.warn("[PageIngestAdapter] browser.close() timed out, force kill attempted");
            }
          } else {
            // processManagerがない場合は従来の方法でクローズ
            try {
              await Promise.race([
                dedicatedBrowser.close(),
                new Promise((_, reject) =>
                  setTimeout(() => reject(new Error("browser.close timeout")), 5000)
                ),
              ]);
            } catch {
              logger.warn("[PageIngestAdapter] browser.close() failed or timed out");
              // forceKillOnTimeoutが有効な場合は手動でkill
              if (forceKillOnTimeout && browserPid) {
                try {
                  logger.warn("[PageIngestAdapter] Force killing browser process", {
                    pid: browserPid,
                  });
                  process.kill(browserPid, "SIGKILL");
                } catch {
                  // プロセスが既に終了している場合は無視
                }
              }
            }
          }
        }

        // Phase 4: メインのPromiseをrejectしてエラーを伝播
        // これにより、ハングしている操作があっても関数がエラーで返る
        if (timeoutReject) {
          timeoutReject(timeoutError);
        }
      }, globalTimeoutMs);

      // グローバルタイムアウトとレースするためのヘルパー関数
      // 既存のwithTimeout関数とは異なり、グローバルタイムアウトPromiseとレースする
      const withGlobalTimeout = async <T>(
        operation: Promise<T>,
        operationName: string
      ): Promise<T> => {
        return Promise.race([
          operation,
          timeoutPromise.then(() => {
            // This branch never executes (timeoutPromise only rejects, never resolves)
            throw new Error(`${operationName} timed out`);
          }),
        ]);
      };

      // ページに移動
      // waitForWebGL: trueの場合は'domcontentloaded'を使用（networkidleは永遠に完了しない問題への対応）
      // adaptiveWebGLWait有効時も'domcontentloaded'を使用（WebGLサイトは'load'が発火しない場合がある）
      // WebGL検出とフレームレート安定化で追加待機を処理するため、早期のDOM準備完了で十分
      let waitUntil = ingestOptions.waitUntil ?? "load";
      if (ingestOptions.waitForWebGL === true) {
        // waitForWebGL: trueが明示的に指定された場合、常にdomcontentloadedを使用
        waitUntil = "domcontentloaded";
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] Using domcontentloaded for waitForWebGL mode");
        }
      } else if (ingestOptions.adaptiveWebGLWait !== false && waitUntil === "load") {
        waitUntil = "domcontentloaded";
        if (isDevelopment()) {
          logger.debug("[PageIngestAdapter] Using domcontentloaded for adaptive WebGL wait");
        }
      }
      if (isDevelopment()) {
        logger.debug("[PageIngestAdapter] Navigating with waitUntil", { url, waitUntil, timeout });
      }

      // DNS不安定対策: リトライ機構付きpage.goto
      // ERR_NAME_NOT_RESOLVED, EAI_AGAIN等のDNSエラー時のみリトライする
      let response: Awaited<ReturnType<Page["goto"]>> = null;
      let lastError: Error | null = null;

      for (let attempt = 0; attempt <= DNS_RETRY_CONFIG.MAX_RETRIES; attempt++) {
        try {
          response = await withGlobalTimeout(
            page.goto(url, {
              timeout,
              waitUntil,
            }),
            "page.goto"
          );
          lastError = null;
          break; // 成功したらループを抜ける
        } catch (gotoError) {
          lastError = gotoError instanceof Error ? gotoError : new Error(String(gotoError));

          // DNSエラーでない場合はリトライしない（即座に再throw）
          if (!isDnsRelatedError(gotoError)) {
            throw lastError;
          }

          // 最後のリトライで失敗した場合は再throw
          if (attempt >= DNS_RETRY_CONFIG.MAX_RETRIES) {
            logger.error("[PageIngestAdapter] DNS retry exhausted", {
              url,
              attempts: attempt + 1,
              error: lastError.message,
            });
            throw lastError;
          }

          // リトライ遅延（exponential backoff）
          const retryDelay = calculateRetryDelay(attempt);

          // 残りタイムアウトをチェック: リトライ遅延 + 次の試行がタイムアウトを超えないこと
          // グローバルタイムアウトが管理しているため、ここでは警告ログのみ
          logger.warn("[PageIngestAdapter] DNS error, retrying", {
            url,
            attempt: attempt + 1,
            maxRetries: DNS_RETRY_CONFIG.MAX_RETRIES,
            retryDelayMs: retryDelay,
            error: lastError.message,
          });

          await new Promise<void>((resolve) => setTimeout(resolve, retryDelay));
        }
      }

      if (!response) {
        throw lastError ?? new Error(NO_RESPONSE_INTERNAL_MESSAGE);
      }

      const finalUrl = page.url();
      // 多層防御: 遷移後の URL を再検証する (主防御は launchChromium の送信先検査プロキシ)。
      // Defense in depth: re-validate the post-navigation URL (the primary defense is the
      // egress guard proxy in launchChromium). INV-SEC-SSRF-EGRESS-GUARD-001.
      if (isBlockedFinalUrl(finalUrl)) {
        throw blockedUrlError();
      }

      // 特定のセレクターを待機（オプション）
      if (ingestOptions.waitForSelector) {
        await page.waitForSelector(ingestOptions.waitForSelector, {
          timeout: timeout / 2,
        });
      }

      // ステップ0〜3: ページ待機シーケンス実行
      const waitResult = await this.executePageWaitSequence(
        page,
        ingestOptions,
        timeout,
        useWebGLDisabledBrowser,
        withGlobalTimeout
      );
      const { warnings, webglDetection, webglWait } = waitResult;

      // WebGLサイトかどうかでタイムアウトを調整
      const isWebGLSiteForTimeout = webglDetection?.detected ?? false;
      const timeoutMultiplier = isWebGLSiteForTimeout ? OPERATION_TIMEOUTS.WEBGL_MULTIPLIER : 1;

      // Lazy Loading 発火: 番号付け・HTML 直列化・実測・スクリーンショットの**前**にスクロールする。
      // スクロールで mount される要素を、保存する HTML・番号・実測が同じ状態で含むため
      // （ADR-0056 Amendment 8、tracked-issues §51 (h)）。フルページのスクリーンショットを撮る
      // 取り込みだけが対象（従来と同じ条件）。
      // Trigger lazy loading BEFORE numbering, HTML serialization, measurement and the screenshot, so
      // elements mounted on scroll are in the stored HTML, numbering and measurement in the same
      // state (ADR-0056 Amendment 8, §51 (h)). Only an ingest taking a full-page screenshot scrolls
      // (the same condition as before).
      if (shouldScrollForLazyContent(ingestOptions, webglDetection?.detected ?? false)) {
        await scrollThroughPageForLazyContent(page);
      }

      // パーツ候補に番号を振る（HTML 取得の直前）/ Number part candidates right before page.content()
      const partCapture = ingestOptions.capturePartGeometry ? new PartGeometryCapture() : null;
      if (partCapture) {
        await partCapture.start(page);
      }
      let partGeometry: PartGeometryMap | null = null;
      // セクションの実測（ADR-0056）。パーツ実測が番号を振っていればそれを使い、無ければ振る。
      // 番号は HTML 取得の前に必要（解析する HTML に番号が載らないと結合できない）。
      // Section geometry (ADR-0056): reuse the part capture's numbering or number now; the pids
      // must exist before page.content() so the analyzed HTML carries them.
      const sectionCapture = await SectionGeometryCapture.begin(page, ingestOptions, partCapture);
      let sectionGeometry: SectionGeometry | null = null;

      // HTML取得（操作レベルタイムアウト付き）
      const rawHtml = await withTimeout(
        page.content(),
        OPERATION_TIMEOUTS.CONTENT_EXTRACTION * timeoutMultiplier,
        "page.content()"
      );
      partCapture?.noteSerializedHtml(rawHtml);
      sectionCapture.noteSerializedHtml(rawHtml);

      // メタデータ抽出（操作レベルタイムアウト付き）
      const metadata = await withTimeout(
        this.extractMetadata(page),
        OPERATION_TIMEOUTS.METADATA_EXTRACTION * timeoutMultiplier,
        "extractMetadata"
      );

      // ビューポート情報取得（操作レベルタイムアウト付き）
      const viewportInfo = await withTimeout(
        this.getViewportInfo(page, viewport),
        OPERATION_TIMEOUTS.VIEWPORT_INFO * timeoutMultiplier,
        "getViewportInfo"
      );

      // スクリーンショット取得（skipScreenshot: true の場合はスキップ）
      let screenshots: IngestScreenshotResult[] | undefined;
      if (!ingestOptions.skipScreenshot) {
        // WebGLサイトの場合はスクリーンショットタイムアウトを延長（120秒）
        // 重い3Dサイトはフォント読み込みやレンダリングに時間がかかるため
        const isWebGLSite = webglDetection?.detected ?? false;
        const screenshotTimeout = isWebGLSite ? 120000 : 30000;

        try {
          // WebGLサイトではfullPageを強制無効化（SwiftShaderで極めて遅いため）
          // フルページスクロール＋レンダリングはSwiftShaderで数分〜タイムアウトになる
          const effectiveFullPage = isWebGLSite ? false : (ingestOptions.fullPage ?? true);

          if (isDevelopment()) {
            if (isWebGLSite) {
              logger.debug(
                "[PageIngestAdapter] WebGL site detected: using viewport-only screenshot (fullPage disabled)",
                {
                  timeout: screenshotTimeout,
                  originalFullPage: ingestOptions.fullPage ?? true,
                  effectiveFullPage,
                }
              );
            } else {
              logger.debug("[PageIngestAdapter] Taking screenshot", {
                timeout: screenshotTimeout,
                fullPage: effectiveFullPage,
              });
            }
          }

          // 有限のアニメーション（フェードイン等）の完了を上限付きで待つ。パーツ撮影が
          // アニメーションを止める前に行う (INV-CAPTURE-FINITE-ANIMATION-WAIT-001)。
          // Wait, with a cap, for finite animations (fade-ins etc.) before part capture
          // freezes animations. Failure is non-fatal.
          try {
            const animationWait = await withGlobalTimeout(
              waitForFiniteAnimations(page, FINITE_ANIMATION_WAIT_MAX_MS),
              "waitForFiniteAnimations"
            );
            if (isDevelopment()) {
              logger.debug("[PageIngestAdapter] Finite animation wait completed", animationWait);
            }
          } catch (animationWaitError) {
            logger.warn("[PageIngestAdapter] Finite animation wait failed (non-fatal)", {
              error:
                animationWaitError instanceof Error
                  ? animationWaitError.message
                  : String(animationWaitError),
            });
          }

          if (partCapture) {
            await partCapture.beforeScreenshot(page, ingestDeadlineAt);
          }
          const screenshotBuffer = await withGlobalTimeout(
            page.screenshot({
              fullPage: effectiveFullPage,
              type: "png",
              timeout: screenshotTimeout,
            }),
            "page.screenshot"
          );
          // スクリーンショットと同じ状態で測る（失敗は実測なし）/ Measure in the screenshot's state
          sectionGeometry = await sectionCapture.measure(page, { deadlineAt: ingestDeadlineAt });
          if (partCapture) {
            partGeometry = await partCapture.afterScreenshot(
              page,
              effectiveFullPage,
              viewportInfo.viewportHeight,
              screenshotBuffer,
              ingestDeadlineAt,
              ingestStartedAt
            );
          }
          const screenshotBase64 = screenshotBuffer.toString("base64");
          screenshots = [
            {
              viewportName: "desktop",
              viewport,
              data: screenshotBase64,
              format: "png",
              fullPage: effectiveFullPage,
              size: screenshotBuffer.length,
            },
          ];
        } catch (screenshotError) {
          // Graceful Degradation: スクリーンショット失敗時も続行
          const errorMessage =
            screenshotError instanceof Error ? screenshotError.message : String(screenshotError);
          warnings.push({
            code: "SCREENSHOT_FAILED",
            message: `Screenshot capture failed: ${toClientIngestError(screenshotError)}. Analysis will continue without screenshot.`,
          });

          logger.warn("[PageIngestAdapter] Screenshot failed, continuing without screenshot", {
            error: errorMessage,
            isWebGLSite,
            fullPage: ingestOptions.fullPage ?? true,
          });
        }
      }

      // 撮影が失敗しても止めたアニメーションを再開する / Resume animations even if the shot failed
      await partCapture?.release();

      // 実ブラウザでの動き（ADR-0057）。アニメーションの再開後に集める。失敗・時間切れは記録なし
      // Live motion (ADR-0057), collected after animations resume; failure or timeout → none
      const liveMotion = await collectLiveMotionWhenAsked(page, ingestOptions, ingestDeadlineAt);
      // 時間をおいた画面の差分（ADR-0057 Amendment 3）。最後に撮り、スクロールしない
      // Timed frame-diff (ADR-0057 Amendment 3): last, and without scrolling
      const frameDiff = await collectFrameDiffWhenAsked(page, ingestOptions, ingestDeadlineAt);

      // パーツの実測位置が無いとき（無効・失敗・残ったパーツ無し）も、番号付きのパーツ候補の computed
      // style だけは測る（位置には関与しない）。時間切れ・失敗は null（パーツの computed_styles は空）。
      // Without part live geometry (off, failed, nothing kept), still read just the computed styles
      // of numbered part candidates (no positions). A timeout or failure is null (empty styles).
      const partStyles = await readPartStylesWhenAsked(
        page,
        ingestOptions,
        partCapture,
        partGeometry,
        sectionCapture,
        ingestDeadlineAt
      );

      // パーツかセクションの位置・style が取れたときだけ番号付きの HTML を返す。それ以外は番号を外して
      // 従来と同じ HTML にする。
      // Return numbered HTML only with part / section geometry or part styles; otherwise strip so
      // callers see the usual HTML.
      const html = keepNumberedHtml(partGeometry, sectionGeometry, partStyles)
        ? rawHtml
        : stripPartPids(rawHtml);

      // Computed Styles取得（includeComputedStyles: true の場合のみ）
      let computedStyles: ComputedStyleInfo[] | undefined;
      if (ingestOptions.includeComputedStyles) {
        computedStyles = await this.extractComputedStyles(page);
      }

      if (isDevelopment()) {
        logger.info("[PageIngestAdapter] Ingest completed", {
          url,
          finalUrl,
          htmlSize: html.length,
          hasScreenshot: !!screenshots,
          hasComputedStyles: !!computedStyles,
          computedStylesCount: computedStyles?.length ?? 0,
          webglDetected: webglDetection?.detected ?? false,
          warningCount: warnings.length,
        });
      }

      // 結果オブジェクトを構築（undefinedプロパティを除外）
      const result: IngestResult = {
        success: true,
        url,
        finalUrl,
        html,
        htmlSize: html.length,
        viewportInfo,
        metadata,
        ingestedAt: new Date(),
        source: {
          type: ingestOptions.sourceType ?? "user_provided",
          usageScope: ingestOptions.usageScope ?? "inspiration_only",
        },
      };

      // screenshotsは値がある場合のみ設定
      if (screenshots) {
        result.screenshots = screenshots;
      }

      // computedStylesは値がある場合のみ設定
      if (computedStyles) {
        result.computedStyles = computedStyles;
      }

      attachIngestGeometry(result, partGeometry, sectionGeometry, partStyles);

      attachLiveMotion(result, liveMotion);
      attachFrameDiff(result, frameDiff);

      // WebGL検出結果（検出された場合のみ設定）
      if (webglDetection?.detected) {
        result.webglDetection = webglDetection;
        if (webglWait) {
          result.webglWait = webglWait;
        }
      }

      // 警告がある場合のみ設定
      if (warnings.length > 0) {
        result.warnings = warnings;
      }

      // 正常完了時はグローバルタイムアウトをクリア
      if (globalTimeoutId) {
        clearTimeout(globalTimeoutId);
      }

      return result;
    } catch (error) {
      // エラー発生時もグローバルタイムアウトをクリア
      if (globalTimeoutId) {
        clearTimeout(globalTimeoutId);
      }
      // エラー処理
      const errorMessage = error instanceof Error ? error.message : String(error);

      logger.warn("[PageIngestAdapter] Ingest failed", {
        url,
        error: errorMessage,
      });

      // エラー結果を返す。client には toClientIngestError の文言だけを返す (raw は上の log に残る)
      // Return only the toClientIngestError text to clients (the raw message stays in
      // the server-side log above).
      const failure = toIngestFailure(error);
      return {
        success: false,
        error: renderJobFailureForClient(failure),
        failure,
        url,
        finalUrl: url,
        html: "",
        htmlSize: 0,
        viewportInfo: {
          documentWidth: 0,
          documentHeight: 0,
          viewportWidth: 0,
          viewportHeight: 0,
          scrollHeight: 0,
        },
        metadata: { title: "" },
        ingestedAt: new Date(),
        source: {
          type: options.sourceType ?? "user_provided",
          usageScope: options.usageScope ?? "inspiration_only",
        },
      };
    } finally {
      // リソースクリーンアップ
      if (page) {
        await page.close().catch(() => {});
      }
      if (context) {
        await context.close().catch(() => {});
      }
      // 専用ブラウザを使用した場合はブラウザも閉じる
      // BrowserProcessManagerを使用して安全にクローズ
      if (dedicatedBrowser) {
        logger.warn("[PageIngestAdapter] Closing dedicated browser");
        if (processManager) {
          // BrowserProcessManagerを使用して安全にクローズ（タイムアウト10秒）
          const closed = await processManager.closeWithTimeout(10000);
          if (!closed) {
            logger.warn("[PageIngestAdapter] Dedicated browser close timed out in finally block");
          }
        } else {
          // processManagerがない場合は従来の方法でクローズ
          await dedicatedBrowser.close().catch(() => {});
        }
        dedicatedBrowser = null;
        processManager = null;
      }
    }
  }

  /**
   * ブラウザを終了
   */
  async close(): Promise<void> {
    await this.sharedBrowser.close();
    if (isDevelopment()) {
      logger.info("[PageIngestAdapter] Browser closed");
    }
  }
}

// シングルトンインスタンス
export const pageIngestAdapter = new PageIngestAdapter();

// プロセスイベントリスナー重複登録防止フラグ
let processListenersRegistered = false;

// プロセス終了時にブラウザを閉じる（1回だけ登録）
if (!processListenersRegistered) {
  processListenersRegistered = true;

  process.on("beforeExit", async () => {
    await pageIngestAdapter.close();
  });

  process.on("SIGINT", async () => {
    await pageIngestAdapter.close();
    process.exit(0);
  });

  process.on("SIGTERM", async () => {
    await pageIngestAdapter.close();
    process.exit(0);
  });
}

// =============================================
// 開発環境ログ
// =============================================

if (isDevelopment()) {
  logger.debug("[PageIngestAdapter] Module loaded (Playwright direct integration)");
}
