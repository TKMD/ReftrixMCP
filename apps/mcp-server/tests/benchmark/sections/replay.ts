// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * ベンチの取得の一時保存と再生（ADR-0056 Amendment 4、tracked §51 (d)）。
 *
 * 取得ごとに骨格が変わるサイトは毎回 stale になり、修正前と修正後の検出器を同じ入力で比べられない。
 * そこで検出器への入力（番号付きの HTML・実測の geometry・viewport）を一時ディレクトリに
 * `<slug>/capture.json` として保存し、保存したものを取得せずに検出器へ通して採点する。
 * 保存先は OS の一時ディレクトリ（リポジトリには入れない）。第三者の HTML を含むので、README の
 * 遵守事項 5（ラベルを付け終えたら削除する）は再生モードでも変わらない。
 *
 * Storing and replaying bench captures (ADR-0056 Amendment 4, tracked §51 (d)). A site whose
 * skeleton changes per capture is always stale and the detector before and after a fix cannot be
 * compared on the same input. The detector input (numbered HTML, measured geometry, viewport) is
 * written to a temp directory as `<slug>/capture.json` and replayed through a detector without any
 * fetch. The store is the OS temp directory (never the repository). It contains third-party HTML,
 * so README rule 5 (delete the cache once labelling is done) holds in replay mode too.
 *
 * @module tests/benchmark/sections/replay
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  cleanBackgroundColor,
  cleanPositioning,
  type SectionElementGeometry,
  type SectionGeometry,
} from "../../../src/services/section/section-geometry";
import type { AnalyzedSections } from "./capture";
import { HTML_HASH_VERSION, htmlSkeletonSha256, isStale, type SectionLabelFile } from "./labels";
import { scorePage, type EvalSection } from "./scorer";
import { errorResult, type PageResult } from "./summary";

/**
 * 保存形式の版。形を変えたら上げる。版 2: 要素の実測に computed `background-color` が入る（§51 (c)、
 * ADR-0056 Amendment 6）。版 1 の保存データは背景色が無く、帯の分割を評価できないので読まない。
 * Bump when the stored shape changes. Version 2: element measurements carry the computed
 * `background-color` (§51 (c), ADR-0056 Amendment 6). Version-1 data has no background colour and
 * cannot evaluate the band split, so it is not read.
 */
export const CAPTURE_FORMAT_VERSION = 2;

/** 保存ファイルの名前 / Stored file name */
export const CAPTURE_FILE = "capture.json";

/** 検出器の追加の引数 / Extra detector options */
export interface DetectorOptions {
  /** 外部 CSS を取りに行くか（再生では false: ネットワークに触れない）/ Fetch external CSS (replay: false) */
  fetchExternalCss: boolean;
}

/**
 * 検出器。HTML と実測からセクションを返す。既定は `analyzeSections`（Phase 1 と同じ解析）で、
 * `--detector <module>` で別のビルドに差し替えられる。
 * A detector: sections from HTML and geometry. The default is `analyzeSections` (the Phase 1
 * analysis); `--detector <module>` swaps in another build.
 */
export type Detector = (
  html: string,
  geometry: SectionGeometry | null,
  baseUrl: string | undefined,
  options?: DetectorOptions
) => Promise<AnalyzedSections>;

// ---------------------------------------------------------------------------
// 保存先の検査 / store location check
// ---------------------------------------------------------------------------

/** 存在する一番深い祖先の実体パスに、残りを足す（symlink を解決する）/ Resolve symlinks of the deepest existing ancestor */
function realResolve(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) break;
    tail.unshift(path.basename(head));
    head = parent;
  }
  return path.join(realpathSync(head), ...tail);
}

/**
 * 保存先がリポジトリの中なら throw する。保存データは第三者の HTML を含むので、リポジトリには
 * 入れない（README 遵守事項 5）。symlink も解決して判定する。
 * Throw when a store location is inside the repository: stored data holds third-party HTML and must
 * never land in the repo (README rule 5). Symlinks are resolved.
 */
export function assertOutsideRepo(dir: string, repoRoot: string, what: string): void {
  const rel = path.relative(realResolve(repoRoot), realResolve(dir));
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    throw new Error(
      `${what} must be outside the repository (third-party HTML is never stored in the repo): ${path.resolve(dir)}`
    );
  }
}

// ---------------------------------------------------------------------------
// geometry の JSON 化 / geometry JSON form
// ---------------------------------------------------------------------------

export interface SerializedGeometry {
  viewport: { width: number; height: number };
  documentHeight: number;
  elements: [number, SectionElementGeometry][];
  hiddenPids?: number[];
}

/** Map と Set を JSON にできる形へ / Turn the Map and Set into a JSON-able form */
export function serializeGeometry(geometry: SectionGeometry): SerializedGeometry {
  return {
    viewport: geometry.viewport,
    documentHeight: geometry.documentHeight,
    elements: [...geometry.elements.entries()],
    ...(geometry.hiddenPids ? { hiddenPids: [...geometry.hiddenPids] } : {}),
  };
}

const elementGeometrySchema = z.custom<SectionElementGeometry>(
  (v) =>
    typeof v === "object" &&
    v !== null &&
    ["x", "y", "width", "height"].every(
      (k) => typeof (v as Record<string, unknown>)[k] === "number"
    ),
  { message: "invalid element geometry" }
);

const serializedGeometrySchema = z.object({
  viewport: z.object({ width: z.number().positive(), height: z.number().positive() }),
  documentHeight: z.number().finite().nonnegative(),
  elements: z.array(z.tuple([z.number().int(), elementGeometrySchema])),
  hiddenPids: z.array(z.number().int()).optional(),
});

/**
 * 保存データのページ由来の値を Phase 0 と同じ清掃にかける（SEC L-1）。`backgroundColor` と
 * `positioning` は検出器が読むので、型・許可リスト・長さ・制御文字を検証し直し、合わない値は捨てる。
 * Runs the page-derived values of a stored element through the same cleaning as Phase 0 (SEC L-1):
 * `backgroundColor` and `positioning` are read by the detector, so type, allowlist, length and
 * control characters are re-validated and anything else is dropped.
 */
function cleanStoredElement(element: SectionElementGeometry): SectionElementGeometry {
  const { backgroundColor, positioning, ...rest } = element as SectionElementGeometry & {
    backgroundColor?: unknown;
    positioning?: unknown;
  };
  const color = cleanBackgroundColor(backgroundColor);
  const position = cleanPositioning(positioning);
  return {
    ...rest,
    ...(color !== undefined ? { backgroundColor: color } : {}),
    ...(position !== undefined ? { positioning: position } : {}),
  };
}

/** JSON から geometry に戻す（形と値を検証する）/ Restore a geometry from JSON, validating shape and values */
export function deserializeGeometry(value: unknown): SectionGeometry {
  const parsed = serializedGeometrySchema.parse(value);
  return {
    viewport: parsed.viewport,
    documentHeight: parsed.documentHeight,
    elements: new Map(
      parsed.elements.map(([pid, element]) => [pid, cleanStoredElement(element)] as const)
    ),
    ...(parsed.hiddenPids ? { hiddenPids: new Set(parsed.hiddenPids) } : {}),
  };
}

// ---------------------------------------------------------------------------
// 保存・読み込み / save and load
// ---------------------------------------------------------------------------

const storedCaptureSchema = z.object({
  formatVersion: z.literal(CAPTURE_FORMAT_VERSION),
  url: z.url(),
  finalUrl: z.string(),
  /** 取得した時刻 / When the page was captured */
  capturedAt: z.iso.datetime(),
  viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
  /** 取得した HTML の骨格ハッシュ（保存時に計算。再生ではラベルと比べる）/ Skeleton hash at save time */
  htmlHash: z.object({
    version: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  /** 実測の番号（`data-reftrix-pid`）付きの HTML / HTML carrying the measured pid attributes */
  html: z.string(),
  geometry: serializedGeometrySchema.nullable(),
});

export interface StoredCapture {
  formatVersion: number;
  url: string;
  finalUrl: string;
  capturedAt: string;
  viewport: { width: number; height: number };
  htmlHash: { version: number; sha256: string };
  html: string;
  geometry: SectionGeometry | null;
}

/** 保存する取得 / A capture to store */
export interface CaptureInput {
  url: string;
  finalUrl: string;
  html: string;
  geometry: SectionGeometry | null;
}

export interface SaveOptions {
  viewport: { width: number; height: number };
  /** 取得の時刻（テスト用に差し替え可）/ Capture time (injectable for tests) */
  now?: Date;
}

/** `<root>/<slug>/capture.json` に書く。書いたファイルのパスを返す / Write and return the path */
export function saveCapture(
  root: string,
  slug: string,
  capture: CaptureInput,
  options: SaveOptions
): string {
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, CAPTURE_FILE);
  const body: z.input<typeof storedCaptureSchema> = {
    formatVersion: CAPTURE_FORMAT_VERSION,
    url: capture.url,
    finalUrl: capture.finalUrl,
    capturedAt: (options.now ?? new Date()).toISOString(),
    viewport: options.viewport,
    htmlHash: { version: HTML_HASH_VERSION, sha256: htmlSkeletonSha256(capture.html) },
    html: capture.html,
    geometry: capture.geometry ? serializeGeometry(capture.geometry) : null,
  };
  writeFileSync(file, `${JSON.stringify(body)}\n`);
  return file;
}

/**
 * 保存した取得を読む。形が違う、または HTML が保存時のハッシュと合わなければ throw する
 * （ハッシュの版が今と同じときだけ照合する）。
 * Load a stored capture. Throws on a wrong shape, or when the HTML no longer matches its stored
 * hash (checked only when the hash version equals the current one).
 */
export function loadCapture(file: string): StoredCapture {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const version =
    typeof raw === "object" && raw !== null
      ? (raw as { formatVersion?: unknown }).formatVersion
      : undefined;
  if (version !== CAPTURE_FORMAT_VERSION) {
    throw new Error(
      `stored capture format version ${String(version)} is not ${CAPTURE_FORMAT_VERSION}: recapture it (pnpm bench:sections dump <url> or --save) — ${file}`
    );
  }
  const parsed = storedCaptureSchema.parse(raw);
  if (
    parsed.htmlHash.version === HTML_HASH_VERSION &&
    htmlSkeletonSha256(parsed.html) !== parsed.htmlHash.sha256
  ) {
    throw new Error(`stored capture hash does not match its HTML: ${file}`);
  }
  return {
    ...parsed,
    geometry: parsed.geometry ? deserializeGeometry(parsed.geometry) : null,
  };
}

/**
 * `<root>/<slug>/capture.json` をすべて読む。読めなかったものは Error のまま返し、呼び出し側が
 * エラー行にする（黙って落とさない）。
 * Read every `<root>/<slug>/capture.json`; an unreadable one is kept as an Error so the caller
 * shows an error row instead of silently dropping it.
 */
export function loadCaptures(root: string): Map<string, StoredCapture | Error> {
  const found = new Map<string, StoredCapture | Error>();
  if (!existsSync(root)) return found;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(root, entry.name, CAPTURE_FILE);
    if (!existsSync(file)) continue;
    try {
      found.set(entry.name, loadCapture(file));
    } catch (error) {
      found.set(entry.name, error instanceof Error ? error : new Error(String(error)));
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// 採点 / scoring
// ---------------------------------------------------------------------------

export interface ScoreSiteInput {
  name: string;
  label: SectionLabelFile;
  html: string;
  geometry: SectionGeometry | null;
  detector: Detector;
  fetchExternalCss: boolean;
  /** 再生のとき、どの取得か / Which capture, when replaying */
  capture?: PageResult["capture"];
}

function labelBands(label: SectionLabelFile): EvalSection[] {
  return label.sections.map((s) => ({ type: s.type, yStart: s.yStart, yEnd: s.yEnd }));
}

/**
 * 1 サイトの採点。実取得（live）と再生が同じ経路を通る。stale は取得（または保存）した HTML の
 * 骨格ハッシュとラベルの比べ方で決める。
 * Score one site. A fresh capture and a replay take the same path; stale compares the skeleton hash
 * of the captured (or stored) HTML with the label.
 */
export async function scoreSite(input: ScoreSiteInput): Promise<PageResult> {
  const { name, label, html, geometry, detector } = input;
  const bands = labelBands(label);
  const analyzed = await detector(html, geometry, label.url, {
    fetchExternalCss: input.fetchExternalCss,
  });
  return {
    name,
    kind: "site",
    split: label.split,
    url: label.url,
    stale: isStale(label, htmlSkeletonSha256(html)),
    measured: analyzed.measuredCount,
    regenerable: analyzed.regenerable,
    predicted: analyzed.sections,
    labels: bands,
    score: scorePage(analyzed.sections, bands, label.viewport.height),
    ...(input.capture ? { capture: input.capture } : {}),
    ...(analyzed.continuationFolds ? { continuationFolds: analyzed.continuationFolds } : {}),
  };
}

export interface ReplaySiteInput {
  name: string;
  label: SectionLabelFile;
  /** 保存した取得。無ければ undefined、読めなければ Error / Stored capture; undefined if absent, Error if unreadable */
  capture: StoredCapture | Error | undefined;
  detector: Detector;
}

/**
 * 保存した取得を、取得せずに検出器へ通して採点する。外部 CSS も取りに行かない（ネットワークに
 * 触れない。色の抽出にだけ使うので、同じ保存データを通した 2 つの検出器の比較には影響しない）。
 * 失敗はエラー行にし、他のサイトを止めない。
 * Score a stored capture through a detector without fetching anything, external CSS included
 * (network-free; it only feeds colour extraction, so it does not affect a comparison of two
 * detectors on the same stored data). A failure becomes an error row and does not stop the rest.
 */
export async function replaySite(input: ReplaySiteInput): Promise<PageResult> {
  const { name, label, capture, detector } = input;
  const fail = (error: unknown): PageResult => ({
    ...errorResult(
      {
        name,
        kind: "site",
        url: label.url,
        labels: labelBands(label),
        viewportHeight: label.viewport.height,
      },
      error
    ),
    split: label.split,
  });
  if (capture === undefined) return fail(new Error(`no stored capture for ${name}`));
  if (capture instanceof Error) return fail(capture);
  if (new URL(capture.url).href !== new URL(label.url).href) {
    return fail(
      new Error(`stored capture is for a different URL: ${capture.url} (label: ${label.url})`)
    );
  }
  if (
    capture.viewport.width !== label.viewport.width ||
    capture.viewport.height !== label.viewport.height
  ) {
    return fail(
      new Error(
        `stored capture viewport ${capture.viewport.width}x${capture.viewport.height} differs from the label's ${label.viewport.width}x${label.viewport.height}`
      )
    );
  }
  try {
    return await scoreSite({
      name,
      label,
      html: capture.html,
      geometry: capture.geometry,
      detector,
      fetchExternalCss: false,
      capture: { capturedAt: capture.capturedAt, htmlSha256: htmlSkeletonSha256(capture.html) },
    });
  } catch (error) {
    return fail(error);
  }
}

// ---------------------------------------------------------------------------
// 引数 / arguments
// ---------------------------------------------------------------------------

export type BenchArgs =
  | { mode: "dump"; url: string }
  | {
      mode: "bench";
      replay?: string;
      detector?: string;
      save?: string;
      /** holdout のサイトも対象にする / Include holdout sites */
      includeHoldout?: true;
      /**
       * 古い webdesign-core の dist でも採点する（デバッグ用。holdout とは併用不可、ADR-0056 Amendment 10）
       * Score even with a stale webdesign-core dist (debugging only; never with holdout)
       */
      allowStaleDist?: true;
    };

/**
 * 既定のベンチ・再生から holdout のサイトを外す（`--include-holdout` のときだけ含める）。holdout は
 * 判定の実行のときだけ見る（TPA §3）。外したサイトは取得もしない。
 * Leave holdout sites out of the default bench and replay (included only with `--include-holdout`);
 * they are looked at only for the judgement run. Hidden sites are not even fetched.
 */
export function selectBenchLabels<T extends { label: { split: "development" | "holdout" } }>(
  labels: readonly T[],
  includeHoldout: boolean
): T[] {
  return labels.filter((l) => includeHoldout || l.label.split !== "holdout");
}

/** 値を取らない引数 / Flags that take no value */
const BENCH_SWITCHES: ReadonlyMap<string, "includeHoldout" | "allowStaleDist"> = new Map([
  ["--include-holdout", "includeHoldout"],
  ["--allow-stale-dist", "allowStaleDist"],
]);

/**
 * コマンドライン引数を読む。`dump <url>`、または bench の `--replay <dir>`（保存した取得を再生）、
 * `--detector <module>`（検出器の差し替え）、`--save <dir>`（実取得を保存。再生とは同時に使えない）、`--include-holdout`（holdout も採点）、
 * `--allow-stale-dist`（古い webdesign-core の dist でも採点。デバッグ用、`--include-holdout` とは併用不可）。
 * Parse the CLI: `dump <url>`, or bench with `--replay <dir>` (replay stored captures),
 * `--detector <module>` (swap the detector), `--save <dir>` (store live captures; not combinable
 * with replay), `--include-holdout` (also score holdout sites) and `--allow-stale-dist` (score
 * with a stale webdesign-core dist; debugging only, refused with `--include-holdout`).
 */
export function parseBenchArgs(argv: string[]): BenchArgs {
  if (argv[0] === "dump") {
    const url = argv[1];
    if (!url) throw new Error("usage: run.ts dump <url>");
    return { mode: "dump", url };
  }
  const out: {
    mode: "bench";
    replay?: string;
    detector?: string;
    save?: string;
    includeHoldout?: true;
    allowStaleDist?: true;
  } = {
    mode: "bench",
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const switchKey = BENCH_SWITCHES.get(flag);
    if (switchKey !== undefined) {
      out[switchKey] = true;
      i -= 1; // 値を取らない / takes no value
      continue;
    }
    if (flag !== "--replay" && flag !== "--detector" && flag !== "--save") {
      throw new Error(`unknown argument: ${flag}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} needs a value`);
    }
    out[flag.slice(2) as "replay" | "detector" | "save"] = value;
  }
  assertCompatibleBenchArgs(out);
  return out;
}

/** 同時に使えない引数の組を拒む / Refuses flag combinations that cannot be used together */
function assertCompatibleBenchArgs(args: Extract<BenchArgs, { mode: "bench" }>): void {
  if (args.allowStaleDist === true && args.includeHoldout === true) {
    throw new Error(
      "--allow-stale-dist cannot be used with --include-holdout (a judgement run needs a fresh build)"
    );
  }
  if (args.replay !== undefined && args.save !== undefined) {
    throw new Error("--save cannot be used with --replay (nothing is captured in replay)");
  }
}
