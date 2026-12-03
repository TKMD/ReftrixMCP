// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * CssAnimationParser Service Tests
 *
 * TDD Red Phase: motion-detector.ts から CSS解析責務を分離
 * 対象メソッド:
 * - parseKeyframes: @keyframes定義のパース
 * - parseKeyframeSteps: キーフレームステップのパース
 * - parseAnimationProperty: animation プロパティのパース
 * - tokenizeAnimationValue: アニメーション値のトークン化
 * - parseTransitionProperty: transition プロパティのパース
 * - extractStyleRules: CSSルールの抽出
 *
 * @module tests/services/page/css-animation-parser.service.test
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { describe, it, expect, beforeEach, vi } from "vitest";
import ts from "typescript";
import {
  CssAnimationParser,
  type KeyframeStep,
  type EasingConfig,
  CSS_PARSER_LIMITS,
} from "../../../src/services/page/css-animation-parser.service";

// =============================================================================
// v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5):
//   ReDoS threshold input-size 関数化
// =============================================================================
// PR #21 hotfix では fixed `1000 ms` で elapsed assertion を行っていたが、
// 大きな input (例: 100k chars) では false-pass、小さな input (例: 100 chars)
// では false-fail のリスクがあり CWE-770 mitigation completeness 不足。
//
// CO-PR21-REVIEW-01 で `expectedMaxMs = input.length / throughputCharsPerMs + 200`
// に置換。`throughputCharsPerMs` は env var `REDOS_TEST_THROUGHPUT_CHARS_PER_MS`
// で override 可能 (Local default 100、CI 80 を Phase 2.4 で env var injection
// により設定予定)。`+200ms` は startup overhead constant。
//
// PR #21 hotfix used a fixed 1000 ms threshold; with this change the limit
// scales linearly with input length, restoring CWE-770 mitigation completeness.
// `throughputCharsPerMs` defaults to 100 (Local) and is overridable via
// `REDOS_TEST_THROUGHPUT_CHARS_PER_MS` (CI will inject 80 via Phase 2.4 env
// var injection). `+200ms` is the startup-overhead constant.
// =============================================================================

/**
 * Throughput floor (chars/ms) used to derive ReDoS test elapsed-time budget.
 * Default 100 chars/ms (Local). CI overrides to 80 via env var
 * `REDOS_TEST_THROUGHPUT_CHARS_PER_MS` (Phase 2.4 — Plan v0.5.1).
 */
const REDOS_TEST_THROUGHPUT_CHARS_PER_MS = Number(
  process.env.REDOS_TEST_THROUGHPUT_CHARS_PER_MS ?? "100"
);
/** Startup-overhead constant (ms) added to the input-size proportional limit. */
const REDOS_TEST_STARTUP_OVERHEAD_MS = 200;

/**
 * Compute the input-size proportional max elapsed time for a ReDoS protection
 * assertion: `inputLength / throughputCharsPerMs + startupOverheadMs`.
 *
 * Replaces the v0.5.0 PR #21 hotfix fixed `1000 ms` threshold.
 * See ADR-0020 Decision 5 / CO-PR21-REVIEW-01.
 */
function expectedMaxMsForReDoS(inputLength: number): number {
  return inputLength / REDOS_TEST_THROUGHPUT_CHARS_PER_MS + REDOS_TEST_STARTUP_OVERHEAD_MS;
}

/**
 * Fixed, grep-able prefix of the ReDoS ratio log line (R61-L-03).
 * ReDoS 比ログ行の固定 prefix (R61-L-03、CI ログから grep で拾う)。
 */
const REDOS_RATIO_LOG_PREFIX = "[REDOS_RATIO]";

interface RedosRatioMeasurement {
  ratio: number;
  baseLength: number;
  scaleFactor: number;
  smallMedianMs: number;
  largeMedianMs: number;
}

/**
 * Format the single-line ReDoS ratio record. Logging only: it does not take
 * part in the pass/fail decision.
 * ReDoS 比を 1 行に整形する。記録用であり、判定には関与しない。
 */
function formatRedosRatioLine(m: RedosRatioMeasurement): string {
  return (
    `${REDOS_RATIO_LOG_PREFIX} ratio=${m.ratio.toFixed(2)} n=${m.baseLength}` +
    ` scale=${m.scaleFactor} median_n_ms=${m.smallMedianMs.toFixed(3)}` +
    ` median_4n_ms=${m.largeMedianMs.toFixed(3)}`
  );
}

// =============================================================================
// CO-R2-70: worker_threads isolation for regex timing tests
// =============================================================================
// A synchronous regex hang (catastrophic backtracking) blocks the whole vitest
// worker, so no result is ever reported. Timing-sensitive regex tests therefore
// run the real, transpiled parser source in a worker_thread and the main thread
// terminate()s the worker after a bounded time. A hang becomes a deterministic
// RED instead of a stuck CI job.
// 同期 regex の hang は vitest worker 全体を止め結果が出ない。timing 系の test は
// 実 source を transpile して worker_thread で走らせ、main が terminate() で
// 有界時間に打ち切る。hang が job 停止でなく決定的な RED になる。

const PARSER_SOURCE_PATH = path.resolve(
  __dirname,
  "../../../src/services/page/css-animation-parser.service.ts"
);

/** Worker body (CommonJS, runs the transpiled parser). / worker 本体。 */
const REGEX_WORKER_BODY = `
const { parentPort, workerData } = require("node:worker_threads");
const mod = { exports: {} };
new Function("module", "exports", "require", workerData.js)(mod, mod.exports, require);
const parser = new mod.exports.CssAnimationParser();
const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const timeOnce = (css, fn) => {
  const start = performance.now();
  const size = parser[fn || "extractStyleRules"](css).size;
  return { ms: performance.now() - start, size };
};
const job = workerData.job;
if (job.kind === "ratio") {
  const small = job.smallCss, large = job.largeCss;
  for (let i = 0; i < job.warmupRuns; i++) { timeOnce(small); timeOnce(large); }
  const s = [], l = [];
  let sizes = 0;
  for (let i = 0; i < job.measuredRuns; i++) {
    const a = timeOnce(small); const b = timeOnce(large);
    s.push(a.ms); l.push(b.ms); sizes += a.size + b.size;
  }
  parentPort.postMessage({ smallMedianMs: median(s), largeMedianMs: median(l), sizes });
} else {
  parentPort.postMessage(job.inputs.map((i) => timeOnce(i.css, i.fn)));
}
`;

let transpiledParser: string | undefined;
function getTranspiledParser(): string {
  transpiledParser ??= ts.transpileModule(fs.readFileSync(PARSER_SOURCE_PATH, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return transpiledParser;
}

/**
 * Run a job in a worker and terminate() it after `timeoutMs`.
 * Rejects with a clear message on timeout (the hang signal).
 */
async function runInRegexWorker<T>(job: unknown, timeoutMs: number): Promise<T> {
  const worker = new Worker(REGEX_WORKER_BODY, {
    eval: true,
    workerData: { js: getTranspiledParser(), job },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`regex worker exceeded ${timeoutMs}ms (hang): terminated`)),
        timeoutMs
      );
      worker.once("message", (m: T) => resolve(m));
      worker.once("error", reject);
    });
  } finally {
    if (timer) clearTimeout(timer);
    await worker.terminate();
  }
}

interface RedosRawMedians {
  smallMedianMs: number;
  largeMedianMs: number;
}

/**
 * Compute the ratio, log it ONCE through console.info in the formatRedosRatioLine
 * shape (CO-R2-78 pins this call contract), and return the measurement.
 * 比を計算し、formatRedosRatioLine の形で console.info に 1 回出力する。
 */
function logRedosRatio(
  raw: RedosRawMedians,
  baseLength: number,
  scaleFactor: number
): RedosRatioMeasurement {
  const ratio = raw.largeMedianMs / Math.max(raw.smallMedianMs, 0.001);
  const measurement: RedosRatioMeasurement = {
    ratio,
    baseLength,
    scaleFactor,
    smallMedianMs: raw.smallMedianMs,
    largeMedianMs: raw.largeMedianMs,
  };
  console.info(formatRedosRatioLine(measurement));
  return measurement;
}

describe("CssAnimationParser", () => {
  let parser: CssAnimationParser;

  beforeEach(() => {
    parser = new CssAnimationParser();
  });

  // =====================================================
  // parseKeyframes Tests
  // =====================================================

  describe("parseKeyframes", () => {
    it("should parse simple @keyframes with from/to", () => {
      const css = `
        @keyframes fadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
      `;

      const result = parser.parseKeyframes(css);

      expect(result.has("fadeIn")).toBe(true);
      const steps = result.get("fadeIn");
      expect(steps).toHaveLength(2);
      expect(steps![0]).toEqual({ offset: 0, styles: { opacity: "0" } });
      expect(steps![1]).toEqual({ offset: 100, styles: { opacity: "1" } });
    });

    it("should parse @keyframes with percentage steps", () => {
      const css = `
        @keyframes bounce {
          0% { transform: translateY(0); }
          50% { transform: translateY(-20px); }
          100% { transform: translateY(0); }
        }
      `;

      const result = parser.parseKeyframes(css);

      expect(result.has("bounce")).toBe(true);
      const steps = result.get("bounce");
      expect(steps).toHaveLength(3);
      expect(steps![0]!.offset).toBe(0);
      expect(steps![1]!.offset).toBe(50);
      expect(steps![2]!.offset).toBe(100);
    });

    it("should parse multiple @keyframes definitions", () => {
      const css = `
        @keyframes fadeIn {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes slideUp {
          from { transform: translateY(20px); }
          to { transform: translateY(0); }
        }
      `;

      const result = parser.parseKeyframes(css);

      expect(result.size).toBe(2);
      expect(result.has("fadeIn")).toBe(true);
      expect(result.has("slideUp")).toBe(true);
    });

    it("should handle nested braces in keyframes", () => {
      const css = `
        @keyframes complexAnim {
          0% {
            transform: scale(1);
            box-shadow: 0 0 0 rgba(0,0,0,0);
          }
          100% {
            transform: scale(1.1);
            box-shadow: 0 4px 8px rgba(0,0,0,0.2);
          }
        }
      `;

      const result = parser.parseKeyframes(css);

      expect(result.has("complexAnim")).toBe(true);
      const steps = result.get("complexAnim");
      expect(steps).toHaveLength(2);
    });

    it("should return empty map for CSS without @keyframes", () => {
      const css = `.button { color: red; }`;

      const result = parser.parseKeyframes(css);

      expect(result.size).toBe(0);
    });

    it("should handle hyphenated animation names", () => {
      const css = `
        @keyframes fade-in-up {
          from { opacity: 0; transform: translateY(10px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `;

      const result = parser.parseKeyframes(css);

      expect(result.has("fade-in-up")).toBe(true);
    });
  });

  // =====================================================
  // parseKeyframeSteps Tests
  // =====================================================

  describe("parseKeyframeSteps", () => {
    it("should parse from/to syntax", () => {
      const content = `
        from { opacity: 0; }
        to { opacity: 1; }
      `;

      const result = parser.parseKeyframeSteps(content);

      expect(result).toHaveLength(2);
      expect(result[0]!.offset).toBe(0);
      expect(result[1]!.offset).toBe(100);
    });

    it("should parse percentage syntax", () => {
      const content = `
        0% { opacity: 0; }
        25% { opacity: 0.25; }
        75% { opacity: 0.75; }
        100% { opacity: 1; }
      `;

      const result = parser.parseKeyframeSteps(content);

      expect(result).toHaveLength(4);
      expect(result[0]!.offset).toBe(0);
      expect(result[1]!.offset).toBe(25);
      expect(result[2]!.offset).toBe(75);
      expect(result[3]!.offset).toBe(100);
    });

    it("should sort steps by offset", () => {
      const content = `
        100% { opacity: 1; }
        0% { opacity: 0; }
        50% { opacity: 0.5; }
      `;

      const result = parser.parseKeyframeSteps(content);

      expect(result[0]!.offset).toBe(0);
      expect(result[1]!.offset).toBe(50);
      expect(result[2]!.offset).toBe(100);
    });

    it("should parse multiple properties per step", () => {
      const content = `
        0% { opacity: 0; transform: scale(0.8); }
        100% { opacity: 1; transform: scale(1); }
      `;

      const result = parser.parseKeyframeSteps(content);

      expect(result[0]!.styles).toEqual({
        opacity: "0",
        transform: "scale(0.8)",
      });
    });

    it("should handle decimal percentages", () => {
      const content = `
        0% { opacity: 0; }
        33.3% { opacity: 0.33; }
        66.6% { opacity: 0.66; }
        100% { opacity: 1; }
      `;

      const result = parser.parseKeyframeSteps(content);

      expect(result[1]!.offset).toBeCloseTo(33.3);
      expect(result[2]!.offset).toBeCloseTo(66.6);
    });
  });

  // =====================================================
  // parseAnimationProperty Tests
  // =====================================================

  describe("parseAnimationProperty", () => {
    it("should parse animation name only", () => {
      const result = parser.parseAnimationProperty("fadeIn");

      expect(result.name).toBe("fadeIn");
      expect(result.duration).toBe(0);
      expect(result.easing.type).toBe("ease");
    });

    it("should parse animation with duration in seconds", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s");

      expect(result.name).toBe("fadeIn");
      expect(result.duration).toBe(300);
    });

    it("should parse animation with duration in milliseconds", () => {
      const result = parser.parseAnimationProperty("fadeIn 300ms");

      expect(result.name).toBe("fadeIn");
      expect(result.duration).toBe(300);
    });

    it("should parse animation with duration and delay", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s 0.1s");

      expect(result.name).toBe("fadeIn");
      expect(result.duration).toBe(300);
      expect(result.delay).toBe(100);
    });

    it("should parse animation with easing keyword", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s ease-in-out");

      expect(result.easing.type).toBe("ease-in-out");
    });

    it("should parse animation with cubic-bezier easing", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s cubic-bezier(0.4, 0, 0.2, 1)");

      expect(result.easing.type).toBe("cubic-bezier");
      expect(result.easing.cubicBezier).toEqual([0.4, 0, 0.2, 1]);
    });

    it("should parse animation with steps easing", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s steps(4, end)");

      expect(result.easing.type).toBe("steps");
      expect(result.easing.steps).toEqual({ count: 4, position: "end" });
    });

    it("should parse animation with iteration count", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s 3");

      expect(result.iterations).toBe(3);
    });

    it("should parse animation with infinite iteration", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s infinite");

      expect(result.iterations).toBe("infinite");
    });

    it("should parse animation with direction", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s alternate");

      expect(result.direction).toBe("alternate");
    });

    it("should parse animation with fill-mode", () => {
      const result = parser.parseAnimationProperty("fadeIn 0.3s forwards");

      expect(result.fillMode).toBe("forwards");
    });

    it("should parse full animation shorthand", () => {
      const result = parser.parseAnimationProperty(
        "fadeIn 0.3s ease-in-out 0.1s infinite alternate forwards"
      );

      expect(result.name).toBe("fadeIn");
      expect(result.duration).toBe(300);
      expect(result.easing.type).toBe("ease-in-out");
      expect(result.delay).toBe(100);
      expect(result.iterations).toBe("infinite");
      expect(result.direction).toBe("alternate");
      expect(result.fillMode).toBe("forwards");
    });
  });

  // =====================================================
  // tokenizeAnimationValue Tests
  // =====================================================

  describe("tokenizeAnimationValue", () => {
    it("should tokenize simple space-separated values", () => {
      const result = parser.tokenizeAnimationValue("fadeIn 0.3s ease");

      expect(result).toEqual(["fadeIn", "0.3s", "ease"]);
    });

    it("should keep cubic-bezier as single token", () => {
      const result = parser.tokenizeAnimationValue("fadeIn cubic-bezier(0.4, 0, 0.2, 1)");

      expect(result).toContain("cubic-bezier(0.4, 0, 0.2, 1)");
    });

    it("should keep steps as single token", () => {
      const result = parser.tokenizeAnimationValue("fadeIn steps(4, end)");

      expect(result).toContain("steps(4, end)");
    });

    it("should handle multiple whitespace", () => {
      const result = parser.tokenizeAnimationValue("fadeIn   0.3s    ease");

      expect(result).toEqual(["fadeIn", "0.3s", "ease"]);
    });

    it("should handle nested parentheses in values", () => {
      const result = parser.tokenizeAnimationValue("fadeIn cubic-bezier(0.4, 0, 0.2, 1) 0.3s");

      expect(result).toHaveLength(3);
      expect(result[1]).toBe("cubic-bezier(0.4, 0, 0.2, 1)");
    });
  });

  // =====================================================
  // parseTransitionProperty Tests
  // =====================================================

  describe("parseTransitionProperty", () => {
    it("should parse simple transition", () => {
      const result = parser.parseTransitionProperty("opacity 0.3s");

      expect(result).toHaveLength(1);
      expect(result[0]!.property).toBe("opacity");
      expect(result[0]!.duration).toBe(300);
    });

    it("should parse transition with all property", () => {
      const result = parser.parseTransitionProperty("all 0.3s");

      expect(result[0]!.property).toBe("all");
    });

    it("should parse transition with easing", () => {
      const result = parser.parseTransitionProperty("opacity 0.3s ease-in-out");

      expect(result[0]!.easing.type).toBe("ease-in-out");
    });

    it("should parse transition with delay", () => {
      const result = parser.parseTransitionProperty("opacity 0.3s ease 0.1s");

      expect(result[0]!.delay).toBe(100);
    });

    it("should parse multiple transitions", () => {
      const result = parser.parseTransitionProperty("opacity 0.3s, transform 0.5s");

      expect(result).toHaveLength(2);
      expect(result[0]!.property).toBe("opacity");
      expect(result[0]!.duration).toBe(300);
      expect(result[1]!.property).toBe("transform");
      expect(result[1]!.duration).toBe(500);
    });

    it("should parse transition with cubic-bezier", () => {
      const result = parser.parseTransitionProperty("opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1)");

      expect(result[0]!.easing.type).toBe("cubic-bezier");
      expect(result[0]!.easing.cubicBezier).toEqual([0.4, 0, 0.2, 1]);
    });

    it("should handle transform property", () => {
      const result = parser.parseTransitionProperty("transform 0.3s ease");

      expect(result[0]!.property).toBe("transform");
    });
  });

  // =====================================================
  // extractStyleRules Tests
  // =====================================================

  describe("extractStyleRules", () => {
    it("should extract simple CSS rule", () => {
      const css = `.button { color: red; background: blue; }`;

      const result = parser.extractStyleRules(css);

      expect(result.has(".button")).toBe(true);
      expect(result.get(".button")).toEqual({
        color: "red",
        background: "blue",
      });
    });

    it("should extract multiple CSS rules", () => {
      const css = `
        .button { color: red; }
        .link { color: blue; }
      `;

      const result = parser.extractStyleRules(css);

      expect(result.size).toBe(2);
      expect(result.has(".button")).toBe(true);
      expect(result.has(".link")).toBe(true);
    });

    it("should extract animation property", () => {
      const css = `.animated { animation: fadeIn 0.3s ease; }`;

      const result = parser.extractStyleRules(css);

      expect(result.get(".animated")!.animation).toBe("fadeIn 0.3s ease");
    });

    it("should extract transition property", () => {
      const css = `.button { transition: opacity 0.3s ease; }`;

      const result = parser.extractStyleRules(css);

      expect(result.get(".button")!.transition).toBe("opacity 0.3s ease");
    });

    it("should skip keyframe step selectors", () => {
      const css = `
        @keyframes fadeIn {
          0% { opacity: 0; }
          100% { opacity: 1; }
        }
        .button { color: red; }
      `;

      const result = parser.extractStyleRules(css);

      // Should not include percentage selectors
      expect(result.has("0%")).toBe(false);
      expect(result.has("100%")).toBe(false);
      expect(result.has(".button")).toBe(true);
    });

    it("should handle :hover selectors", () => {
      const css = `
        .button { color: red; }
        .button:hover { color: blue; }
      `;

      const result = parser.extractStyleRules(css);

      expect(result.has(".button")).toBe(true);
      expect(result.has(".button:hover")).toBe(true);
    });

    it("should handle complex selectors", () => {
      const css = `.nav > .item:first-child { color: red; }`;

      const result = parser.extractStyleRules(css);

      expect(result.has(".nav > .item:first-child")).toBe(true);
    });

    it("should handle animation-name property", () => {
      const css = `.animated { animation-name: fadeIn; animation-duration: 0.3s; }`;

      const result = parser.extractStyleRules(css);

      expect(result.get(".animated")!["animation-name"]).toBe("fadeIn");
      expect(result.get(".animated")!["animation-duration"]).toBe("0.3s");
    });
  });

  // =====================================================
  // Utility Methods Tests
  // =====================================================

  describe("parseTimeToMs", () => {
    it("should parse seconds to milliseconds", () => {
      expect(parser.parseTimeToMs("0.3s")).toBe(300);
      expect(parser.parseTimeToMs("1s")).toBe(1000);
      expect(parser.parseTimeToMs("2.5s")).toBe(2500);
    });

    it("should parse milliseconds", () => {
      expect(parser.parseTimeToMs("300ms")).toBe(300);
      expect(parser.parseTimeToMs("1000ms")).toBe(1000);
    });

    it("should handle decimal seconds", () => {
      expect(parser.parseTimeToMs("0.15s")).toBe(150);
    });
  });

  describe("formatEasing", () => {
    it("should format keyword easing", () => {
      expect(parser.formatEasing({ type: "ease" })).toBe("ease");
      expect(parser.formatEasing({ type: "linear" })).toBe("linear");
      expect(parser.formatEasing({ type: "ease-in-out" })).toBe("ease-in-out");
    });

    it("should format cubic-bezier easing", () => {
      const easing: EasingConfig = {
        type: "cubic-bezier",
        cubicBezier: [0.4, 0, 0.2, 1],
      };

      expect(parser.formatEasing(easing)).toBe("cubic-bezier(0.4, 0, 0.2, 1)");
    });

    it("should format steps easing", () => {
      const easing: EasingConfig = {
        type: "steps",
        steps: { count: 4, position: "end" },
      };

      expect(parser.formatEasing(easing)).toBe("steps(4, end)");
    });
  });

  describe("generateKeyframesCss", () => {
    it("should generate CSS from keyframe steps", () => {
      const steps: KeyframeStep[] = [
        { offset: 0, styles: { opacity: "0" } },
        { offset: 100, styles: { opacity: "1" } },
      ];

      const result = parser.generateKeyframesCss("fadeIn", steps);

      expect(result).toContain("@keyframes fadeIn");
      expect(result).toContain("0% { opacity: 0 }");
      expect(result).toContain("100% { opacity: 1 }");
    });

    it("should handle multiple properties per step", () => {
      const steps: KeyframeStep[] = [
        { offset: 0, styles: { opacity: "0", transform: "scale(0.8)" } },
        { offset: 100, styles: { opacity: "1", transform: "scale(1)" } },
      ];

      const result = parser.generateKeyframesCss("scaleIn", steps);

      expect(result).toContain("opacity: 0");
      expect(result).toContain("transform: scale(0.8)");
    });
  });

  // =====================================================
  // ReDoS Protection Tests (Security)
  // =====================================================

  describe("ReDoS Protection", () => {
    /**
     * ReDoS (Regular Expression Denial of Service) Attack Prevention Tests
     *
     * These tests verify that the parser correctly handles maliciously crafted
     * inputs designed to cause exponential backtracking in regex engines.
     *
     * Attack vectors tested:
     * 1. Long CSS property values without semicolons
     * 2. Deeply nested braces
     * 3. Long cubic-bezier values
     * 4. Extremely long CSS input
     *
     * Expected behavior:
     * - All operations complete within reasonable time (<100ms for normal inputs)
     * - Large inputs are rejected or truncated with appropriate errors
     * - No CPU exhaustion or hangs
     */

    describe("CSS_PARSER_LIMITS constants", () => {
      it("should export limits constants", () => {
        expect(CSS_PARSER_LIMITS).toBeDefined();
        expect(CSS_PARSER_LIMITS.MAX_CSS_SIZE).toBe(5 * 1024 * 1024); // 5MB
        expect(CSS_PARSER_LIMITS.MAX_PROPERTY_VALUE_LENGTH).toBe(10000);
        expect(CSS_PARSER_LIMITS.MAX_SELECTOR_LENGTH).toBe(1000);
        expect(CSS_PARSER_LIMITS.MAX_CUBIC_BEZIER_LENGTH).toBe(100);
        expect(CSS_PARSER_LIMITS.MAX_KEYFRAME_CONTENT_LENGTH).toBe(50000);
      });
    });

    describe("parseKeyframes - ReDoS protection", () => {
      it("should handle extremely long CSS input gracefully", () => {
        // Generate 6MB of CSS (exceeds 5MB limit)
        const longCss = "a".repeat(6 * 1024 * 1024);

        const start = performance.now();
        const result = parser.parseKeyframes(longCss);
        const elapsed = performance.now() - start;

        // Should complete quickly (rejected at input validation)
        expect(elapsed).toBeLessThan(100);
        expect(result.size).toBe(0);
      });

      it("should handle long keyframe content without hanging", () => {
        // Long content inside keyframes (potential ReDoS via [^}]*)
        const longContent = "a".repeat(100000);
        const css = `@keyframes test { from { ${longContent} } to { opacity: 1; } }`;

        const start = performance.now();
        const result = parser.parseKeyframes(css);
        const elapsed = performance.now() - start;

        // v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5):
        //   PR #21 hotfix の固定 1000 ms から input-size proportional formula
        //   `length / throughputCharsPerMs + 200` に置換。
        // Replaces PR #21 fixed 1000 ms with input-size proportional formula.
        expect(elapsed).toBeLessThan(expectedMaxMsForReDoS(css.length));
        expect(result.has("test")).toBe(true);
      });

      it("should complete in reasonable time for normal input", () => {
        const css = `
          @keyframes fadeIn {
            from { opacity: 0; }
            to { opacity: 1; }
          }
        `;

        const start = performance.now();
        parser.parseKeyframes(css);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(50);
      });
    });

    describe("parseKeyframeSteps - ReDoS protection", () => {
      it("should handle long property values without exponential backtracking", () => {
        // Attack vector: long value without semicolon triggers [^;]+ backtracking
        const longValue = "a".repeat(50000);
        const content = `from { transform: ${longValue} } to { opacity: 1; }`;

        const start = performance.now();
        const result = parser.parseKeyframeSteps(content);
        const elapsed = performance.now() - start;

        // v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5): input-size 関数化。
        // PR #21 hotfix の固定 1000 ms (CI 緩和) を `length / throughputCharsPerMs + 200`
        // に置換し、CWE-770 mitigation completeness を回復。
        // Replaces PR #21 fixed 1000 ms with input-size proportional formula.
        expect(elapsed).toBeLessThan(expectedMaxMsForReDoS(content.length));
        // Should still parse the valid part
        expect(result.length).toBeGreaterThanOrEqual(0);
      });

      it("should truncate extremely long property values", () => {
        // Property value exceeds MAX_PROPERTY_VALUE_LENGTH
        const longValue = "translateX(" + "a".repeat(20000) + ")";
        const content = `from { transform: ${longValue}; } to { opacity: 1; }`;

        const result = parser.parseKeyframeSteps(content);

        // Parser should handle gracefully (truncate or skip)
        expect(result.length).toBeGreaterThanOrEqual(0);
      });
    });

    describe("extractStyleRules - ReDoS protection", () => {
      it("should handle long selector without hanging", () => {
        // Attack vector: long selector triggers [^{]* backtracking
        const longSelector = ".class" + "-nested".repeat(500);
        const css = `${longSelector} { color: red; }`;

        const start = performance.now();
        const result = parser.extractStyleRules(css);
        const elapsed = performance.now() - start;

        // v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5):
        //   af17e5c5 (PR #21 hotfix) で 500 → 1000 ms に緩和した CI threshold を、
        //   input-size proportional formula `length / 100 + 200` に置換。
        // Replaces PR #21 (af17e5c5) fixed 1000 ms with input-size proportional.
        expect(elapsed).toBeLessThan(expectedMaxMsForReDoS(css.length));
        // Long selectors should be handled (either parsed or skipped)
        expect(result.size).toBeGreaterThanOrEqual(0);
      });

      // SEC-R61-01: the ReDoS defense of extractStyleRules IS the length bound
      // of `ruleRegex`. Loosening it (e.g. {0,1000} -> {0,5000}) keeps scaling
      // linear, so the timing-ratio test below cannot detect it. Pin the bounds
      // deterministically from the source (no timing involved). Declared before
      // the ratio test. The pin RED is deterministic when this test runs alone
      // (vitest -t); in a whole-file run an exponential rewrite hangs the ratio
      // test synchronously and no pin result is reported before the hang
      // (CO-R2-67 / CO-R2-70).
      // extractStyleRules の ReDoS 防御は ruleRegex の量化子上限そのもの。
      // 上限を緩めても線形のままなので比では検出できない。source から決定的に固定する。
      // pin の RED が確実に観測できるのは単独実行時。file 全体では指数形で比 test が
      // 先に hang し、pin の結果は報告されない（CO-R2-67 / CO-R2-70）。
      it("should keep the ruleRegex quantifier bounds pinned (selector 1000 / block 50000)", () => {
        const sourcePath = path.resolve(
          __dirname,
          "../../../src/services/page/css-animation-parser.service.ts"
        );
        const source = fs.readFileSync(sourcePath, "utf8");
        const declarations = [...source.matchAll(/const ruleRegex = (\/.+\/[a-z]*);/g)];
        // Locator guard: exactly one ruleRegex literal must be found (non-vacuous).
        expect(declarations).toHaveLength(1);
        const literal = declarations[0]?.[1] ?? "";
        const bounds = [...literal.matchAll(/\{0,(\d+)\}/g)].map((m) => Number(m[1]));
        // CO-R2-68: both bounds come from CSS_PARSER_LIMITS (no test-side literal).
        expect(bounds).toEqual([
          CSS_PARSER_LIMITS.MAX_SELECTOR_LENGTH,
          CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH,
        ]);
        // No unbounded quantifier ({n,} included) may appear in the pattern.
        expect(literal).not.toMatch(/[*+]|\{\d+,\}/);
        // R61-M-01: bounds alone miss a bound-preserving exponential rewrite
        // (e.g. duplicated alternation inside {0,1000}). Pin the whole literal,
        // with the numeric bounds derived from the constants. The exact-literal
        // pin coexists with the constants (a change of a constant must be
        // matched by the regex literal, and vice versa).
        // 上限を保った指数化は bounds では見えないため literal 全体を固定する。
        // 数値は定数から導出し、定数と literal の同時変更を強制する。
        expect(literal).toBe(
          `/([^@{}\\s][^{]{0,${CSS_PARSER_LIMITS.MAX_SELECTOR_LENGTH}})\\{([^}]{0,${CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH}})\\}/y`
        );
      });

      // CO-R2-70 (use-site pin): the declaration pin above fixes only
      // `const ruleRegex = ...`. A second regex declared on another line with
      // the exec call re-pointed would keep it GREEN. Pin the use site: in the
      // extractStyleRules body there are exactly two regex-literal declarations
      // (ruleRegex, declRegex) and exactly two .exec( calls, and no other
      // regex-consuming call on the input.
      // 使用箇所の pin: 宣言だけ固定しても、別行の第 2 regex に exec を付け替える
      // 回避が通る。本体の regex literal 宣言と .exec( を固定する。
      it("should pin the regex use sites inside extractStyleRules", () => {
        const source = fs.readFileSync(PARSER_SOURCE_PATH, "utf8");
        const start = source.indexOf("  extractStyleRules(css: string)");
        const end = source.indexOf("// Utility Methods", start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        // Strip comments so documentation text cannot satisfy or break the pin.
        const body = source
          .slice(start, end)
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");

        const declaredRegexes = [...body.matchAll(/const (\w+) = \/(?![/*]).+\/[a-z]*;/g)].map(
          (m) => m[1]
        );
        expect(declaredRegexes).toEqual(["ruleRegex", "declRegex"]);

        const execCalls = [...body.matchAll(/(\w+)\.exec\(([^)]*)\)/g)].map(
          (m) => `${m[1]}.exec(${m[2]})`
        );
        expect(execCalls).toEqual(["ruleRegex.exec(css)", "declRegex.exec(declarations)"]);

        // No other way to run a regex over the input.
        expect(body).not.toMatch(/new RegExp|\.matchAll\(|\.match\(|\.replace\(|\.split\(/);
      });

      // CO-R2-78: pin the caller-side contract of the ratio log line. A
      // mutation that drops console.info (M1) or swaps small / large medians
      // (M6) must turn this RED. (Ordering relative to the assertion, M2, is
      // not observable on the pass path.)
      // ratio log 行の呼び出し側契約を pin する。console.info の削除 (M1) や
      // small / large の取り違え (M6) で RED になる。
      it("should call console.info once with the formatted ratio line", () => {
        const spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
        try {
          const measurement = logRedosRatio({ smallMedianMs: 2, largeMedianMs: 9 }, 10_000, 4);

          expect(measurement).toEqual({
            ratio: 4.5,
            baseLength: 10_000,
            scaleFactor: 4,
            smallMedianMs: 2,
            largeMedianMs: 9,
          });
          expect(spy).toHaveBeenCalledTimes(1);
          expect(spy).toHaveBeenCalledWith(formatRedosRatioLine(measurement));
          expect(spy).toHaveBeenCalledWith(
            `${REDOS_RATIO_LOG_PREFIX} ratio=4.50 n=10000 scale=4 median_n_ms=2.000 median_4n_ms=9.000`
          );
        } finally {
          spy.mockRestore();
        }
      });

      // R61-L-03: the ratio line is emitted on pass AND fail so main CI runs
      // leave a grep-able record. This pins its fixed prefix and fields.
      // R61-L-03: 比の行は pass / fail 両方で出力し、main CI に記録を残す。
      // ここでは固定 prefix と各フィールドの形式を固定する。
      it("should format the ReDoS ratio log line with a fixed prefix", () => {
        const line = formatRedosRatioLine({
          ratio: 4.23456,
          baseLength: 10_000,
          scaleFactor: 4,
          smallMedianMs: 1.23456,
          largeMedianMs: 5.4321,
        });

        expect(line).toBe(
          `${REDOS_RATIO_LOG_PREFIX} ratio=4.23 n=10000 scale=4 median_n_ms=1.235 median_4n_ms=5.432`
        );
        expect(line.startsWith("[REDOS_RATIO] ")).toBe(true);
      });

      // CO-R2-61 (2) / TEST-REDOS-WALLCLOCK-01:
      //   絶対 wall-clock 閾値 (input-size 比例式) は CI runner 速度の分散
      //   (実測 333〜820 ms) で flaky だったため、同一 process 内の
      //   入力サイズ n と 4n の時間比で判定する形に組み替えた。ReDoS の
      //   検出目的は「線形か超線形か」の判別であり、比は runner の絶対速度に
      //   依存しない (env var `REDOS_TEST_THROUGHPUT_CHARS_PER_MS` にも非依存)。
      // Replaced the absolute wall-clock budget (flaky under CI runner speed
      //   variance, 333-820 ms observed) with a same-process time RATIO
      //   between input sizes n and 4n. ReDoS detection only needs to tell
      //   linear from super-linear scaling, and the ratio is independent of
      //   absolute runner speed and of any env var.
      it("should scale linearly with the number of rules (n vs 4n ratio)", async () => {
        // Workload: many well-formed rules, each with a long declaration value,
        // so every rule goes through ruleRegex AND declRegex. (An unterminated
        // value is now rejected by the linear pre-scan in O(1) per brace, so it
        // cannot serve as a ratio workload any more; it is covered by the
        // bounded-time stress test below.)
        // 規則数 n と 4n の比。長い値を持つ正常な rule を並べ、ruleRegex と
        // declRegex の両方を通す。未終端値は線形 pre-scan で即棄却されるため、
        // 比の workload には使えない（下の有界時間 stress test が担当）。
        const makeCss = (ruleCount: number): string =>
          Array.from(
            { length: ruleCount },
            (_, i) => `.btn-${i} { background: ${"a".repeat(200)}; color: red; }`
          ).join("\n");
        const smallRules = 500;
        const scaleFactor = 4;
        const smallCss = makeCss(smallRules);
        const largeCss = makeCss(smallRules * scaleFactor);
        const baseLength = smallCss.length;

        // CO-R2-70: measure inside a worker_thread that is terminate()d after a
        // bounded time, so a catastrophic regression is a RED, not a hang.
        // worker 内で計測し、有界時間で terminate() する。
        const raw = await runInRegexWorker<RedosRawMedians & { sizes: number }>(
          { kind: "ratio", smallCss, largeCss, warmupRuns: 2, measuredRuns: 5 },
          45_000
        );
        // Functional contract: every rule is extracted (5 measured + 2 warm-up
        // runs are not counted; sizes covers the 5 measured n / 4n pairs).
        expect(raw.sizes).toBe(5 * (smallRules + smallRules * scaleFactor));
        const { ratio, smallMedianMs, largeMedianMs } = logRedosRatio(raw, baseLength, scaleFactor);

        // 閾値 8 の根拠 / Rationale for the ratio threshold 8:
        //   - 線形 O(L): 理論比は約 4 (旧 workload の実測 3.5〜5.0 を継承)。ローカル実測 3.5〜5.0、CPU 過負荷下で最大 ~5.8。
        //   - 二乗 O(L^2) の多項式バックトラック: 期待比 = 16 (mutation 実測 16.1)。
        //   - 指数バックトラック: 比は 16 を桁違いに超える (または完了しない)。
        //   8 = sqrt(4 * 16) は線形と二乗の対数中点。実測上の余裕は線形側で
        //   最小約 1.38 倍 (8 / 5.8)、二乗側で約 1.7〜2 倍 (二乗の実測 13.7〜17.8)。
        //   - Linear O(L): theoretical ratio ~4.2 (the last 1000 positions scan
        //     less, nudging it above 4); observed 3.5-5.0 locally, up to ~5.8 under
        //     CPU overload (2 cores, 3 busy loops).
        //   - Quadratic O(L^2) polynomial backtracking: ~16 (mutation: 16.1).
        //   - Exponential backtracking: far beyond 16 (or never completes).
        //   8 = sqrt(4 * 16) is the log-midpoint of linear and quadratic; the
        //   observed margin is >= ~1.38x on the linear side (8 / 5.8) and ~1.7-2x
        //   on the quadratic side (observed 13.7-17.8).
        //   NOTE: a ratio cannot see a linear-but-larger-constant regression
        //   (e.g. loosening the `{0,1000}` bound); the deterministic literal pin
        //   above covers that (SEC-R61-01).
        const maxLinearRatio = 8;
        // Medians in the message keep a future failure diagnosable (TPA-R61-03).
        const timingDetail = `n=${smallMedianMs.toFixed(1)}ms 4n=${largeMedianMs.toFixed(1)}ms`;
        expect(ratio, timingDetail).toBeLessThan(maxLinearRatio);

        // Hang backstop only (NOT the detection criterion): catches a linear
        // but pathologically slow regression that a ratio cannot see.
        // ローカル ~0.1 s / CI 推定 ~0.7 s に対し約 7 倍の余裕を持つ backstop。
        const hangBackstopMs = 5000;
        expect(largeMedianMs, timingDetail).toBeLessThan(hangBackstopMs);
      });

      // CO-R2-65: a few MB of crawled CSS must not block the event loop. Before
      // the fix a 5 MB unterminated declaration took ~9 s (linear with a large
      // constant: every start position rescans up to 1000 chars for a "{").
      // Run in a worker with a hard timeout; the per-input budget is a hang
      // backstop with a ~50x margin over the fixed implementation.
      // 数 MB の未終端 CSS でイベントループを止めない。修正前は 5 MB で約 9 秒。
      it("should reject adversarial multi-MB CSS in bounded time", async () => {
        const MB5 = CSS_PARSER_LIMITS.MAX_CSS_SIZE;
        const inputs = [
          // unterminated declaration (the measured 9 s case)
          `.button { background: ${"a".repeat(MB5 - 100)};`,
          // no brace at all
          "a".repeat(MB5),
          // opening braces only
          "{".repeat(MB5),
          // a closing brace only at the very end, after many opening braces
          `${"a{".repeat(MB5 / 4)}}`,
          // many blocks that are each longer than the declaration-block bound
          `${`a{${"x".repeat(CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH + 10)}`.repeat(90)}}`,
          // many valid blocks whose value is one long word run without ":"
          // (declRegex worst case: ~1 s per block before the lookbehind guard)
          `.a{c:${"b".repeat(CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH - 10)}}`.repeat(95),
        ];
        for (const css of inputs) expect(css.length).toBeLessThanOrEqual(MB5);

        const results = await runInRegexWorker<Array<{ ms: number; size: number }>>(
          { kind: "stress", inputs: inputs.map((css) => ({ fn: "extractStyleRules", css })) },
          30_000
        );

        const hangBackstopMs = 1500;
        results.forEach((r, i) => {
          expect(r.ms, `input #${i}`).toBeLessThan(hangBackstopMs);
        });
        // Functional contract: none of these contains a well-formed rule,
        // except the "a{" x N + "}" case which closes only the last block.
        expect(results.map((r) => r.size)).toEqual([0, 0, 0, 1, 0, 1]);
      });

      // H-1 (SEC audit of this PR, pre-existing): parseKeyframes was quadratic on
      // the same untrusted CSS. stepRegex `[\d.]+%` rescanned a digit run from
      // every start position (8 s at 0.25 MB, 34 s at 1 MB, x10 with 10-deep
      // nesting) and the keyframe style regex had the declRegex shape (28.8 s at
      // 5 MB). Same worker isolation and hang backstop as above.
      // H-1: parseKeyframes も同じ入力で二乗だった。同じ worker 隔離で固定する。
      it("should parse adversarial keyframes in bounded time", async () => {
        const cap = CSS_PARSER_LIMITS.MAX_KEYFRAME_CONTENT_LENGTH;
        const inputs = [
          // digit run after "@keyframes k{" (stepRegex worst case)
          `@keyframes k{${"1".repeat(cap - 20)}}`.repeat(5),
          // the same digit run, keyframes nested 10 deep
          `${"@keyframes k{".repeat(10)}${"1".repeat(cap - 100)}${"}".repeat(10)}`.repeat(5),
          // long word in a keyframe style block (style regex worst case):
          // 4 steps x 9990 chars fill one keyframes body, repeated to ~4 MB
          `@keyframes k{${"from{".concat("x".repeat(9990), "}").repeat(4)}}`.repeat(100),
        ];
        for (const css of inputs)
          expect(css.length).toBeLessThanOrEqual(CSS_PARSER_LIMITS.MAX_CSS_SIZE);

        const results = await runInRegexWorker<Array<{ ms: number; size: number }>>(
          { kind: "stress", inputs: inputs.map((css) => ({ fn: "parseKeyframes", css })) },
          30_000
        );

        results.forEach((r, i) => {
          expect(r.ms, `input #${i}`).toBeLessThan(1500);
        });
        // One animation name ("k") in every input.
        expect(results.map((r) => r.size)).toEqual([1, 1, 1]);
      });

      // L-1: what the declRegex lookbehind changes, stated exactly. When the cut
      // at MAX_PROPERTY_VALUE_LENGTH falls inside a run of name characters, no
      // declaration starts in the rest of that run. After a cut at whitespace
      // the rest is still re-read.
      // lookbehind が変える範囲。上限の切れ目が名前文字の連続の途中なら、その連続の
      // 残りから宣言は始まらない。空白で切れた場合は残りも読み直される。
      it("should not start a declaration inside a name run left after the value cap", () => {
        const limit = CSS_PARSER_LIMITS.MAX_PROPERTY_VALUE_LENGTH;
        const insideRun = parser.extractStyleRules(`.a{p:${"x".repeat(limit)}yy:1}`).get(".a");
        expect(insideRun).toEqual({ p: "x".repeat(limit) });

        const afterSpace = parser.extractStyleRules(`.a{p:${"x".repeat(limit - 1)} y:1}`).get(".a");
        expect(afterSpace).toEqual({ p: "x".repeat(limit - 1), y: "1" });
      });

      // CO-R2-66: reach declRegex with a long unterminated value. The earlier
      // test only produced result.size 0, so declRegex never ran. Here the rule
      // is well-formed (ruleRegex matches) and the value has no ";" and exceeds
      // MAX_PROPERTY_VALUE_LENGTH, so declRegex's [^;]{1,10000} is what bounds it.
      // 長い未終端値で declRegex に到達させる (旧 test は size 0 で未到達)。
      it("should reach declRegex and bound a long unterminated declaration value", async () => {
        const limit = CSS_PARSER_LIMITS.MAX_PROPERTY_VALUE_LENGTH;
        const css = `.a { color: ${"b".repeat(limit * 3)} }`;
        expect(css.length).toBeLessThan(CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH);

        const [r] = await runInRegexWorker<Array<{ ms: number; size: number }>>(
          { kind: "stress", inputs: [{ fn: "extractStyleRules", css }] },
          30_000
        );
        expect(r?.size).toBe(1);
        expect(r?.ms).toBeLessThan(1500);

        // Functional: the value was captured by declRegex and truncated to the limit.
        const result = parser.extractStyleRules(css);
        const color = result.get(".a")?.color;
        expect(color).toBeDefined();
        expect(color?.length).toBe(limit);
      });

      // CO-R2-65: the linear pre-scan must not change results. Differential
      // test against the original every-start-position regex scan, on seeded
      // random inputs plus the selector / block length edges.
      // 線形 pre-scan は結果を変えてはならない。元の全位置 regex 走査との差分 test。
      it("should return the same rules as the original full regex scan", () => {
        // The reference keeps the original every-start-position ruleRegex scan.
        // Its declaration regex is aligned with the new one (lookbehind): the
        // lookbehind itself is covered by the L-1 test and the keyframes
        // differential below; this test isolates the scan change.
        // reference は元の全位置走査。宣言 regex は新しい形（lookbehind 付き）に揃え、
        // この test では走査の変更だけを切り出す。
        const reference = (css: string): Map<string, Record<string, string>> => {
          const out = new Map<string, Record<string, string>>();
          const ruleRegex = /([^@{}\s][^{]{0,1000})\{([^}]{0,50000})\}/g;
          let m: RegExpExecArray | null;
          while ((m = ruleRegex.exec(css)) !== null) {
            const selector = (m[1] ?? "").trim();
            const declarations = m[2];
            if (!m[1] || !declarations) continue;
            if (selector.length > CSS_PARSER_LIMITS.MAX_SELECTOR_LENGTH) continue;
            if (/^\d+%|^from|^to/.test(selector)) continue;
            const styles: Record<string, string> = {};
            const declRegex = /(?<![\w-])([\w-]+)\s*:\s*([^;]{1,10000});?/g;
            let d: RegExpExecArray | null;
            while ((d = declRegex.exec(declarations)) !== null) {
              if (d[1] && d[2]) styles[d[1].trim()] = d[2].slice(0, 10000).trim();
            }
            out.set(selector, styles);
          }
          return out;
        };
        const asObject = (r: Map<string, Record<string, string>>): unknown =>
          JSON.stringify([...r.entries()]);

        // Seeded LCG: deterministic across runs.
        let seed = 20261109;
        const rand = (n: number): number => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed % n;
        };
        const alphabet = [
          "a",
          "b",
          ".x",
          "{",
          "}",
          "@",
          " ",
          "\n",
          "\t",
          "-",
          "--v",
          ";",
          ":",
          "color:red;",
          "to",
          "50%",
          "/* c */",
          "/* { } ; */",
          "@keyframes k{0%{a:b}100%{a:c}}",
          "@keyframes k { from { opacity: 0 } to { opacity: 1 } }",
          "animation: k 1s cubic-bezier(0.1, 0.2, 0.3, 0.4) infinite, j 2s steps(4, end);",
          "transition: opacity .3s ease-in, transform 1s cubic-bezier(0,0,1,1);",
          "(",
          ")",
          ",",
        ];
        for (let i = 0; i < 1000; i++) {
          const len = rand(40);
          let css = "";
          for (let j = 0; j < len; j++) css += alphabet[rand(alphabet.length)];
          expect(asObject(parser.extractStyleRules(css)), JSON.stringify(css)).toBe(
            asObject(reference(css))
          );
        }

        // Length edges around the selector bound (990 / 1000 / 1001 pad tokens
        // with several prefixes) and around the block bound.
        const sel = CSS_PARSER_LIMITS.MAX_SELECTOR_LENGTH;
        const blk = CSS_PARSER_LIMITS.MAX_STYLE_BLOCK_LENGTH;
        const edges: string[] = [
          `${"s".repeat(sel + 2)}{a:b}`,
          `  ${"s".repeat(sel)}{a:b}`,
          `x{${"a:b;".repeat(blk / 4)}}`,
          `x{${"a".repeat(blk)}}`,
          `x{${"a".repeat(blk + 1)}} y{c:d}`,
          `@media x{ .a{b:c} } .d{e:f}`,
          `x{a:b} } {{ y{c:d}`,
        ];
        for (const pad of [sel - 10, sel, sel + 1]) {
          for (const prefix of ["", " ", "x ", "@media ", "}", "{", "/* c */ ", "-"]) {
            edges.push(
              `${prefix}${"s".repeat(pad)}{a:b}`,
              `${prefix}${"s".repeat(pad)} {a:b} .z{c:d}`,
              `${prefix}${"s".repeat(pad)}{a:b}@keyframes k{0%{a:b}}`
            );
          }
        }
        for (const css of edges) {
          expect(asObject(parser.extractStyleRules(css)), css.slice(0, 40)).toBe(
            asObject(reference(css))
          );
        }
      });

      // H-1: the keyframes lookbehinds must not change results either.
      // Differential against the original (lookbehind-free) step / style regexes.
      // H-1: keyframes の lookbehind も結果を変えない。元の regex との差分 test。
      it("should return the same keyframe steps as the original regexes", () => {
        const reference = (content: string): string => {
          const stepRegex = /([\d.]+%|from|to)\s*\{([^}]{0,10000})\}/g;
          const out: Array<{ offset: number; styles: Record<string, string> }> = [];
          let m: RegExpExecArray | null;
          while ((m = stepRegex.exec(content)) !== null) {
            if (!m[1] || !m[2]) continue;
            const offset = m[1] === "from" ? 0 : m[1] === "to" ? 100 : parseFloat(m[1]);
            const styles: Record<string, string> = {};
            const styleRegex = /([\w-]+)\s*:\s*([^;]{1,10000});?/g;
            let d: RegExpExecArray | null;
            while ((d = styleRegex.exec(m[2])) !== null) {
              if (d[1] && d[2]) styles[d[1].trim()] = d[2].slice(0, 10000).trim();
            }
            out.push({ offset, styles });
          }
          return JSON.stringify(out.sort((a, b) => a.offset - b.offset));
        };

        let seed = 20261110;
        const rand = (n: number): number => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed % n;
        };
        const alphabet = [
          "1",
          ".",
          "%",
          "{",
          "}",
          "from",
          "to",
          " ",
          "\t",
          "a",
          "o",
          "fr",
          "-",
          "0%{a:b}",
          "100%{opacity:1;transform:scale(1, 2)}",
          "x:1;",
          ".to{",
          "/* c */",
          ",",
          "(",
          ")",
        ];
        for (let i = 0; i < 2000; i++) {
          const len = rand(30);
          let content = "";
          for (let j = 0; j < len; j++) content += alphabet[rand(alphabet.length)];
          expect(JSON.stringify(parser.parseKeyframeSteps(content)), JSON.stringify(content)).toBe(
            reference(content)
          );
        }
      });

      it("should reject CSS exceeding size limit", () => {
        const largeCss = ".a { color: red; }".repeat(500000);

        const start = performance.now();
        const result = parser.extractStyleRules(largeCss);
        const elapsed = performance.now() - start;

        // Should reject quickly at input validation
        expect(elapsed).toBeLessThan(100);
        expect(result.size).toBe(0);
      });
    });

    describe("parseAnimationProperty - ReDoS protection", () => {
      it("should handle malformed cubic-bezier gracefully", () => {
        // Attack vector: long content inside cubic-bezier triggers backtracking
        const longBezier = "cubic-bezier(" + "0.5,".repeat(100) + "0.5)";
        const value = `fadeIn 0.3s ${longBezier}`;

        const start = performance.now();
        const result = parser.parseAnimationProperty(value);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(100);
        // Should fall back to default easing
        expect(result.name).toBe("fadeIn");
        expect(result.duration).toBe(300);
      });

      it("should handle extremely long animation value", () => {
        const longName = "animation-" + "x".repeat(10000);
        const value = `${longName} 0.3s ease`;

        const start = performance.now();
        const result = parser.parseAnimationProperty(value);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(100);
        // Should still parse or return defaults
        expect(result).toBeDefined();
      });
    });

    describe("parseTransitionProperty - ReDoS protection", () => {
      it("should handle many transition parts", () => {
        // Many comma-separated transitions
        const parts = Array(100).fill("opacity 0.3s ease").join(", ");

        const start = performance.now();
        const result = parser.parseTransitionProperty(parts);
        const elapsed = performance.now() - start;

        // v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5):
        //   af17e5c5 (PR #21 hotfix) で固定化した 1000 ms threshold を、
        //   input-size proportional formula に置換。
        // Replaces PR #21 (af17e5c5) fixed 1000 ms with input-size proportional.
        expect(elapsed).toBeLessThan(expectedMaxMsForReDoS(parts.length));
        expect(result.length).toBe(100);
      });

      it("should handle long cubic-bezier in transition", () => {
        const longBezier = "cubic-bezier(" + "0.5, ".repeat(50) + "0.5)";
        const value = `opacity 0.3s ${longBezier}`;

        const start = performance.now();
        const result = parser.parseTransitionProperty(value);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(100);
        expect(result.length).toBe(1);
        expect(result[0]!.property).toBe("opacity");
      });
    });

    describe("tokenizeAnimationValue - ReDoS protection", () => {
      it("should handle deeply nested parentheses", () => {
        // Attack vector: deeply nested parentheses
        const nested = "(".repeat(100) + "value" + ")".repeat(100);
        const value = `fadeIn ${nested} 0.3s`;

        const start = performance.now();
        const result = parser.tokenizeAnimationValue(value);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeLessThan(100);
        expect(result.length).toBeGreaterThan(0);
      });

      it("should handle unbalanced parentheses gracefully", () => {
        const value = "fadeIn cubic-bezier(0.4, 0, 0.2 0.3s";

        const result = parser.tokenizeAnimationValue(value);

        // Should not hang, return whatever it can parse
        expect(result.length).toBeGreaterThan(0);
      });
    });

    describe("Performance benchmarks", () => {
      it("should parse complex realistic CSS in reasonable time", () => {
        const css = `
          @keyframes fadeIn {
            from { opacity: 0; transform: translateY(-10px); }
            25% { opacity: 0.25; }
            50% { opacity: 0.5; }
            75% { opacity: 0.75; }
            to { opacity: 1; transform: translateY(0); }
          }
          @keyframes slideUp {
            from { transform: translateY(100%); }
            to { transform: translateY(0); }
          }
          .button {
            animation: fadeIn 0.3s cubic-bezier(0.4, 0, 0.2, 1) forwards;
            transition: opacity 0.2s ease, transform 0.3s ease-in-out;
          }
          .link:hover {
            animation: slideUp 0.5s ease infinite alternate;
          }
        `.repeat(100); // 100x realistic CSS

        const start = performance.now();
        const keyframes = parser.parseKeyframes(css);
        const rules = parser.extractStyleRules(css);
        const elapsed = performance.now() - start;

        // v0.5.1 CO-PR21-REVIEW-01 (ADR-0020 Decision 5):
        //   PR #21 hotfix の固定 1000 ms を input-size proportional formula に置換。
        //   Two parser passes (parseKeyframes + extractStyleRules) なので、
        //   `length * 2` で 2 pass ぶんの allowance を確保。
        // Replaces PR #21 fixed 1000 ms with input-size proportional formula.
        // Two parser passes; multiply length by 2 for combined-pass budget.
        expect(elapsed).toBeLessThan(expectedMaxMsForReDoS(css.length * 2));
        expect(keyframes.size).toBe(2); // Same keyframes, deduplicated
        expect(rules.size).toBeGreaterThan(0);
      });
    });
  });
});
