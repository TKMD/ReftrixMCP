// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * セクション検出のベンチ（`pnpm bench:sections`、`pnpm test` には入らない）。
 *
 *   bench（既定）: ラベルの各 URL を Phase 0 と同じ取り込みで取得し、Phase 1 の解析でセクションを得て
 *                  採点する。合成 fixture も同じ解析で採点する。表を出し、JSON を書く。
 *   --replay <dir>: 取得せず、<dir>/<host>/capture.json に保存した取得を検出器へ通して採点する
 *                  （修正前後を同じ取得で比べる。ADR-0056 Amendment 4）。
 *   --save <dir> : bench の実取得を <dir>/<host>/capture.json にも保存する（再生用）。
 *   --include-holdout: split が holdout のサイトも対象にする（既定は外す。判定の実行のときだけ）。
 *                  型の取り違えの内訳（split ごとの表と型が違う組の一覧）も、holdout はこのときだけ出す。
 *   --allow-stale-dist: webdesign-core の dist が source より古くても採点する（デバッグ用、
 *                  --include-holdout とは併用不可）。無ければ止まり、`pnpm --filter @reftrixmcp/webdesign-core build`
 *                  （tsc を直接、cache なし）を促す（ADR-0056 Amendment 10）。
 *   --detector <module>: 検出器を差し替える（`detect` を export するモジュール）。
 *   dump <url>   : ラベル作成の補助。スクリーンショット（分割）・実測の要素の一覧・現在の検出結果・
 *                  ラベルの雛形と、再生用の capture.json をキャッシュに書く（コミットしない）。
 *
 * Section-detection bench (`pnpm bench:sections`; not part of `pnpm test`).
 *   bench (default): ingest each labelled URL like Phase 0, analyze like Phase 1, score; synthetic
 *                    fixtures are scored the same way. Prints a table and writes a JSON report.
 *   --replay <dir> : no fetch; score the captures stored as <dir>/<host>/capture.json through the
 *                    detector (compare before/after a fix on the same capture; ADR-0056 Amendment 4).
 *   --save <dir>   : also store the live captures as <dir>/<host>/capture.json (for replay).
 *   --include-holdout: include `split: "holdout"` sites (hidden by default; for the judgement run only).
 *                    The type-confusion breakdown (per-split table and mismatch list) shows holdout only then.
 *   --allow-stale-dist: score even when the webdesign-core dist is older than its source (debugging
 *                    only; refused with --include-holdout). Without it the bench stops and asks for
 *                    `pnpm --filter @reftrixmcp/webdesign-core build` (ADR-0056 Amendment 10).
 *   --detector <module>: swap the detector (a module exporting `detect`).
 *   dump <url>     : labelling aid; writes screenshot slices, the measured element outline, the
 *                    current detection, a label skeleton and a replayable capture.json into the
 *                    cache (never committed).
 *
 * 環境変数 / Env: REFTRIX_SECTION_LABELS_DIR, REFTRIX_SECTION_BENCH_CACHE,
 * REFTRIX_SECTION_BENCH_REPORT（JSON の出力先 / report path）
 * 保存した取得は第三者の HTML を含む。ラベルを付け終えたら削除する（README 遵守事項 5、再生でも同じ）。
 * Stored captures hold third-party HTML: delete them once labelling is done (README rule 5; replay too).
 *
 * @module tests/benchmark/sections/run
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as cheerio from "cheerio";
import sharp from "sharp";
import { launchChromium } from "../../../src/utils/launch-chromium";
import { PART_PID_ATTR, stripPartPids } from "../../../src/utils/part-pid";
import type { SectionGeometry } from "../../../src/services/section/section-geometry";
import {
  analyzeSections,
  captureSynthetic,
  captureUrl,
  closeCapture,
  type Viewport,
} from "./capture";
import {
  HTML_HASH_VERSION,
  defaultLabelsDir,
  htmlSkeleton,
  htmlSkeletonSha256,
  loadLabels,
} from "./labels";
import {
  assertOutsideRepo,
  loadCaptures,
  parseBenchArgs,
  replaySite,
  selectBenchLabels,
  saveCapture,
  scoreSite,
  type BenchArgs,
  type Detector,
} from "./replay";
import { scorePage, type AggregateScore, type EvalSection } from "./scorer";
import { REGENERABLE_TARGET, type RegenerableRate } from "./regenerable";
import { errorResult, formatContinuationFolds, summarizeBench, type PageResult } from "./summary";
import { formatTypeConfusion, typeConfusionBySplit, type TypeConfusion } from "./type-confusion";
import { assertFreshDist, checkDistFreshness } from "./dist-freshness";

const DEFAULT_VIEWPORT: Viewport = { width: 1920, height: 1080 };

function findRepoRoot(start: string): string {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("repository root (pnpm-workspace.yaml) not found");
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot(process.cwd());
const MCP_DIR = path.join(REPO_ROOT, "apps", "mcp-server");
const SYNTHETIC_DIR = path.join(MCP_DIR, "tests", "fixtures", "section-eval");
const WEBDESIGN_CORE_DIR = path.join(REPO_ROOT, "packages", "webdesign-core");
const CACHE_DIR = process.env.REFTRIX_SECTION_BENCH_CACHE
  ? path.resolve(process.env.REFTRIX_SECTION_BENCH_CACHE)
  : path.join(os.tmpdir(), "reftrix-section-bench");

function slugOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "").replace(/[^a-z0-9]+/gi, "-");
}

interface SiteBenchOptions {
  detector: Detector;
  /** 再生の保存先（あれば取得せずに再生する）/ Replay directory (replay without fetching when set) */
  replay?: string;
  /** 実取得の保存先 / Where to store live captures */
  save?: string;
  /** holdout も対象にする（既定は外す）/ Include holdout sites (hidden by default) */
  includeHoldout?: boolean;
}

async function benchSites(opts: SiteBenchOptions): Promise<PageResult[]> {
  const all = loadLabels(defaultLabelsDir(REPO_ROOT));
  const labels = selectBenchLabels(all, opts.includeHoldout === true);
  // 外した holdout の件数を出す（黙って減らさない）/ Say how many holdout sites were hidden
  const hidden = all.length - labels.length;
  if (hidden > 0) {
    console.log(`holdout hidden: ${hidden} (use --include-holdout for the judgement run)`);
  }
  const stored = opts.replay ? loadCaptures(path.resolve(opts.replay)) : undefined;
  const results: PageResult[] = [];
  for (const { file, label } of labels) {
    const name = path.basename(file, ".json");
    if (stored) {
      results.push(
        await replaySite({ name, label, capture: stored.get(name), detector: opts.detector })
      );
      continue;
    }
    const labelBands: EvalSection[] = label.sections.map((s) => ({
      type: s.type,
      yStart: s.yStart,
      yEnd: s.yEnd,
    }));
    try {
      const captured = await captureUrl(label.url, label.viewport);
      if (opts.save) {
        saveCapture(path.resolve(opts.save), slugOf(label.url), captured, {
          viewport: label.viewport,
        });
      }
      results.push(
        await scoreSite({
          name,
          label,
          html: captured.html,
          geometry: captured.geometry,
          detector: opts.detector,
          fetchExternalCss: true,
        })
      );
    } catch (error) {
      console.error(`[bench:sections] ${name} failed:`, error);
      results.push({
        ...errorResult(
          {
            name,
            kind: "site",
            url: label.url,
            labels: labelBands,
            viewportHeight: label.viewport.height,
          },
          error
        ),
        split: label.split,
      });
    }
  }
  return results;
}

async function benchSynthetic(detector: Detector): Promise<PageResult[]> {
  if (!existsSync(SYNTHETIC_DIR)) return [];
  const files = readdirSync(SYNTHETIC_DIR)
    .filter((n) => n.endsWith(".html"))
    .sort();
  // 1 件の失敗で残りを止めない。失敗はエラー行にする（ラベルはページから取るので空）
  // One failure does not stop the rest; it becomes an error row (labels come from the page: empty)
  const failed = (name: string, error: unknown): PageResult => {
    console.error(`[bench:sections] synthetic ${name} failed:`, error);
    return errorResult(
      { name, kind: "synthetic", labels: [], viewportHeight: DEFAULT_VIEWPORT.height },
      error
    );
  };
  const names = files.map((n) => path.basename(n, ".html"));
  let browser: Awaited<ReturnType<typeof launchChromium>>;
  try {
    browser = await launchChromium();
  } catch (error) {
    return names.map((name) => failed(name, error));
  }
  const results: PageResult[] = [];
  try {
    for (const [i, file] of files.entries()) {
      const name = names[i]!;
      try {
        const fixture = readFileSync(path.join(SYNTHETIC_DIR, file), "utf8");
        const captured = await captureSynthetic(browser, fixture, DEFAULT_VIEWPORT);
        const analyzed = await detector(captured.html, captured.geometry, undefined);
        results.push({
          name,
          kind: "synthetic",
          stale: false,
          measured: analyzed.measuredCount,
          regenerable: analyzed.regenerable,
          predicted: analyzed.sections,
          labels: captured.labels,
          score: scorePage(analyzed.sections, captured.labels, DEFAULT_VIEWPORT.height),
          ...(analyzed.continuationFolds ? { continuationFolds: analyzed.continuationFolds } : {}),
        });
      } catch (error) {
        results.push(failed(name, error));
      }
    }
  } finally {
    await browser.close();
  }
  return results;
}

const fmt = (v: number | null): string => (v === null ? "  -  " : v.toFixed(2));

function printTable(title: string, rows: PageResult[], agg: AggregateScore | null): void {
  console.log(`\n## ${title}\n`);
  console.log(
    "| page | stale | measured | pred | labels | matched | P | R | F1 | type acc | violations |"
  );
  console.log("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const r of rows) {
    const s = r.score;
    const v = s.violations.map((x) => x.kind).join(", ") || "0";
    console.log(
      `| ${r.name}${r.error ? " (error)" : ""} | ${r.stale ? "yes" : "no"} | ${r.measured} | ${s.predictedCount} | ${s.labelCount} | ${s.matchedCount} | ${fmt(s.precision)} | ${fmt(s.recall)} | ${fmt(s.f1)} | ${fmt(s.typeAccuracy)} | ${v} |`
    );
  }
  if (agg) {
    console.log(
      `| **micro** | | | ${agg.predictedCount} | ${agg.labelCount} | ${agg.matchedCount} | ${fmt(agg.micro.precision)} | ${fmt(agg.micro.recall)} | ${fmt(agg.micro.f1)} | ${fmt(agg.micro.typeAccuracy)} | ${agg.violations} |`
    );
    console.log(
      `| **macro** | | | | | | ${fmt(agg.macro.precision)} | ${fmt(agg.macro.recall)} | ${fmt(agg.macro.f1)} | ${fmt(agg.macro.typeAccuracy)} | |`
    );
  }
}

function printRegenerable(title: string, rate: RegenerableRate | null): void {
  if (!rate) {
    console.log(`regenerable (${title}): n/a`);
    return;
  }
  const verdict = rate.rate >= REGENERABLE_TARGET ? "meets" : "BELOW";
  console.log(
    `regenerable (${title}): ${rate.ready} / ${rate.total} = ${rate.rate.toFixed(3)} (${verdict} target ${REGENERABLE_TARGET}); with a heading style: ${rate.withHeading} / ${rate.total} = ${rate.rateWithHeading.toFixed(3)}`
  );
}

/**
 * 後処理 Rule 1 が見出しの無い続きを畳んだ箇所を出す。畳みすぎていないかを目で確かめるための出力
 * （tracked-issues §51 L-5。合否は判定しない）。
 * Prints where post-processing Rule 1 folded heading-less continuations, so over-folding can be
 * checked by eye (tracked-issues §51 L-5; no verdict).
 */
function printContinuationFolds(pages: readonly PageResult[]): void {
  const lines = formatContinuationFolds(pages);
  console.log(`\ncontinuation folds (Rule 1 on measured groups; check by eye): ${lines.length}`);
  for (const line of lines) console.log(`  ${line}`);
}

/** `--detector <module>` を読み込む。無ければ既定（Phase 1 と同じ解析）/ Load the detector module, else the default */
async function loadDetector(spec: string | undefined): Promise<Detector> {
  if (!spec) return analyzeSections;
  const mod = (await import(pathToFileURL(path.resolve(spec)).href)) as { detect?: unknown };
  if (typeof mod.detect !== "function") {
    throw new Error(`--detector module must export a function \`detect\`: ${spec}`);
  }
  return mod.detect as Detector;
}

/**
 * 型の取り違えの内訳を出し、JSON に書く値を返す（holdout は --include-holdout のときだけ。ADR-0056
 * Amendment 10）。
 * Prints the type-confusion breakdown and returns it for the JSON report (holdout only with
 * --include-holdout; ADR-0056 Amendment 10).
 */
function printTypeConfusion(
  sites: readonly PageResult[],
  includeHoldout: boolean
): TypeConfusion[] {
  const typeConfusion = typeConfusionBySplit(sites, { includeHoldout });
  for (const confusion of typeConfusion) {
    for (const line of formatTypeConfusion(confusion)) console.log(line);
  }
  return typeConfusion;
}

/**
 * 既定の検出器（webdesign-core の dist）が source より古ければ止める（`--allow-stale-dist` なら警告だけ。
 * ADR-0056 Amendment 10、TDA M-2）。`--detector` のときはそのモジュールの build は確かめない。
 * Stops when the default detector (the webdesign-core dist) is older than its source (a warning only
 * with `--allow-stale-dist`; ADR-0056 Amendment 10, TDA M-2). A `--detector` module's build is not
 * checked.
 */
function checkDetectorBuild(args: Extract<BenchArgs, { mode: "bench" }>): void {
  if (args.detector !== undefined) {
    console.log(`detector: ${args.detector} (its build freshness is not checked)`);
    return;
  }
  const freshness = checkDistFreshness(WEBDESIGN_CORE_DIR);
  const warning = assertFreshDist(freshness, args.allowStaleDist === true);
  if (warning) console.warn(warning);
}

async function runBench(args: Extract<BenchArgs, { mode: "bench" }>): Promise<void> {
  checkDetectorBuild(args);
  if (args.save !== undefined) assertOutsideRepo(args.save, REPO_ROOT, "--save");
  const detector = await loadDetector(args.detector);
  const sites = await benchSites({
    detector,
    includeHoldout: args.includeHoldout === true,
    ...(args.replay !== undefined ? { replay: args.replay } : {}),
    ...(args.save !== undefined ? { save: args.save } : {}),
  });
  await closeCapture();
  const synthetic = await benchSynthetic(detector);
  const summary = summarizeBench(sites, synthetic);
  const {
    siteAgg,
    siteSplits,
    siteSplitsWithStale,
    synAgg,
    staleCount,
    errorCount,
    syntheticErrorCount,
    warnings,
    regenerableSites,
    regenerableSynthetic,
  } = summary;

  if (args.replay !== undefined) {
    console.log(
      `\nreplay: ${path.resolve(args.replay)} (no site was fetched; external CSS is not fetched; detector: ${args.detector ?? "default"})`
    );
    for (const r of sites) {
      console.log(
        `  ${r.name}: ${r.capture ? `captured ${r.capture.capturedAt}, skeleton ${r.capture.htmlSha256.slice(0, 12)}` : "no capture"}`
      );
    }
    console.log("  stored captures hold third-party HTML: delete them when done (README rule 5).");
  }
  // --include-holdout のときの全体の集計は split を混ぜた値。基準値や判定値には split ごとの表を使う
  // With --include-holdout the overall aggregate mixes splits; use the per-split tables for baselines and judgements
  printTable(
    args.includeHoldout === true
      ? "Sites, ALL SPLITS mixed (aggregate excludes stale and errors; use the per-split tables)"
      : "Sites (aggregate excludes stale and errors)",
    sites,
    siteAgg
  );
  for (const split of ["development", "holdout"] as const) {
    const rows = sites.filter((r) => (r.split ?? "development") === split);
    if (rows.length === 0) continue;
    printTable(`Sites: ${split}`, rows, siteSplits[split]);
    const withStale = siteSplitsWithStale[split];
    if (withStale) {
      console.log(
        `including stale (${withStale.pages} pages): micro P ${fmt(withStale.micro.precision)} R ${fmt(withStale.micro.recall)} F1 ${fmt(withStale.micro.f1)} type acc ${fmt(withStale.micro.typeAccuracy)} violations ${withStale.violations}`
      );
    }
  }
  printTable("Synthetic fixtures (aggregate excludes errors)", synthetic, synAgg);
  console.log(
    `\nstale: ${staleCount} / ${sites.length}, errors: ${errorCount}, synthetic errors: ${syntheticErrorCount} / ${synthetic.length}`
  );
  printRegenerable("sites", regenerableSites);
  printRegenerable("synthetic", regenerableSynthetic);
  printContinuationFolds([...sites, ...synthetic]);
  const typeConfusion = printTypeConfusion(sites, args.includeHoldout === true);
  // 母数が減ったことを目立たせる（終了コードは 0 のまま、合否は判定しない）
  // Make a shrunken denominator visible (exit code stays 0; the bench does not gate)
  for (const line of warnings) console.warn(line);

  const reportPath = process.env.REFTRIX_SECTION_BENCH_REPORT
    ? path.resolve(process.env.REFTRIX_SECTION_BENCH_REPORT)
    : path.join(MCP_DIR, "benchmark-results", "sections.json");
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(
    reportPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        mode: args.replay !== undefined ? "replay" : "live",
        ...(args.replay !== undefined ? { replayDir: path.resolve(args.replay) } : {}),
        detector: args.detector ?? "default",
        htmlHashVersion: HTML_HASH_VERSION,
        staleCount,
        errorCount,
        syntheticErrorCount,
        warnings,
        regenerable: { sites: regenerableSites, synthetic: regenerableSynthetic },
        typeConfusion,
        sites: {
          aggregate: siteAgg,
          splits: siteSplits,
          splitsWithStale: siteSplitsWithStale,
          pages: sites,
        },
        synthetic: { aggregate: synAgg, pages: synthetic },
      },
      null,
      2
    )}\n`
  );
  console.log(`report: ${reportPath}`);
}

interface OutlineRow {
  depth: number;
  y: number;
  h: number;
  x: number;
  w: number;
  tag: string;
  cls: string;
  id: string;
  text: string;
}

/** 実測した要素のうちセクションになりうるもの（幅 50% 以上・高さ 40px 以上）/ Section-like elements */
function outline(html: string, geometry: SectionGeometry): OutlineRow[] {
  const $ = cheerio.load(html);
  const rows: OutlineRow[] = [];
  const vw = geometry.viewport.width;
  const walk = (parent: ReturnType<typeof $>, depth: number): void => {
    parent.children().each((_, child) => {
      const node = $(child);
      const pid = Number(node.attr(PART_PID_ATTR));
      const g = Number.isInteger(pid) ? geometry.elements.get(pid) : undefined;
      const qualifies = g !== undefined && g.width >= vw * 0.5 && g.height >= 40;
      if (qualifies && depth <= 6) {
        const tag = (child as { tagName?: string }).tagName?.toLowerCase() ?? "";
        rows.push({
          depth,
          y: Math.round(g.y),
          h: Math.round(g.height),
          x: Math.round(g.x),
          w: Math.round(g.width),
          tag,
          cls: (node.attr("class") ?? "").slice(0, 80),
          id: node.attr("id") ?? "",
          text: node.text().replace(/\s+/g, " ").trim().slice(0, 60),
        });
      }
      walk(node, qualifies ? depth + 1 : depth);
    });
  };
  walk($("body"), 0);
  return rows;
}

async function writeSlices(png: Buffer, dir: string, sliceHeight: number): Promise<number> {
  const meta = await sharp(png).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  let n = 0;
  for (let top = 0; top < height; top += sliceHeight) {
    const h = Math.min(sliceHeight, height - top);
    await sharp(png)
      .extract({ left: 0, top, width, height: h })
      .resize({ width: Math.round(width / 2) })
      .png()
      .toFile(path.join(dir, `slice-${String(n).padStart(2, "0")}-y${top}.png`));
    n += 1;
  }
  return n;
}

async function runDump(url: string): Promise<void> {
  const slug = slugOf(url);
  const dir = path.join(CACHE_DIR, slug);
  mkdirSync(dir, { recursive: true });
  const captured = await captureUrl(url, DEFAULT_VIEWPORT);
  await closeCapture();
  if (!captured.geometry) throw new Error("section geometry was not measured");
  const analyzed = await analyzeSections(captured.html, captured.geometry, url);
  // 再生用（番号付きの HTML と実測。`--replay <キャッシュ>` が読む）/ for replay
  saveCapture(CACHE_DIR, slug, captured, { viewport: DEFAULT_VIEWPORT });
  writeFileSync(path.join(dir, "page.html"), stripPartPids(captured.html));
  // 古いと判定されたときに前回の取得と diff するため / to diff against an earlier capture when stale
  writeFileSync(path.join(dir, "skeleton.txt"), htmlSkeleton(captured.html));
  if (captured.screenshotPng) {
    writeFileSync(path.join(dir, "full.png"), captured.screenshotPng);
    await writeSlices(captured.screenshotPng, dir, 2160);
  }
  const rows = outline(captured.html, captured.geometry);
  writeFileSync(
    path.join(dir, "outline.txt"),
    rows
      .map(
        (r) =>
          `${"  ".repeat(r.depth)}y=${r.y} h=${r.h} x=${r.x} w=${r.w} <${r.tag}${r.id ? `#${r.id}` : ""}${r.cls ? ` .${r.cls}` : ""}> ${r.text}`
      )
      .join("\n")
  );
  writeFileSync(
    path.join(dir, "detected.txt"),
    analyzed.sections
      .map((s) => `${s.type} ${Math.round(s.yStart)}-${Math.round(s.yEnd)}`)
      .join("\n")
  );
  const skeleton = {
    url,
    fetchedAt: new Date().toISOString(),
    viewport: DEFAULT_VIEWPORT,
    documentHeight: Math.round(captured.geometry.documentHeight),
    htmlHash: { version: HTML_HASH_VERSION, sha256: htmlSkeletonSha256(captured.html) },
    sections: [],
  };
  writeFileSync(path.join(dir, "label.draft.json"), `${JSON.stringify(skeleton, null, 2)}\n`);
  console.log(`dump: ${dir} (outline ${rows.length} rows, detected ${analyzed.sections.length})`);
}

async function main(): Promise<void> {
  const args = parseBenchArgs(process.argv.slice(2));
  // 取得物を置く場所がリポジトリの中なら、何も取得する前に止める / refuse before anything is fetched
  assertOutsideRepo(CACHE_DIR, REPO_ROOT, "REFTRIX_SECTION_BENCH_CACHE");
  if (args.mode === "dump") {
    await runDump(args.url);
    return;
  }
  await runBench(args);
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error("[bench:sections] failed:", error);
    process.exit(1);
  });
