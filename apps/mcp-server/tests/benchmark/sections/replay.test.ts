// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 取得の一時保存と再生のユニットテスト。実サイトには一切アクセスしない（合成の HTML と
 * テスト内で作った実測だけを使う）。
 *
 * Unit tests for storing and replaying captures. No real site is touched: only synthetic HTML and
 * geometry built inside the tests.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  SectionGeometry,
  SectionElementGeometry,
} from "../../../src/services/section/section-geometry";
import type { AnalyzedSections } from "./capture";
import { HTML_HASH_VERSION, htmlSkeletonSha256, type SectionLabelFile } from "./labels";
import {
  CAPTURE_FORMAT_VERSION,
  assertOutsideRepo,
  deserializeGeometry,
  loadCapture,
  loadCaptures,
  parseBenchArgs,
  selectBenchLabels,
  replaySite,
  saveCapture,
  scoreSite,
  serializeGeometry,
  type Detector,
} from "./replay";

const HTML =
  '<html><body><header class="site-head">h</header><main class="m">x</main></body></html>';
const OTHER_HTML = '<html><body><div class="other">h</div></body></html>';
const VIEWPORT = { width: 1920, height: 1080 };

function geometry(): SectionGeometry {
  return {
    viewport: VIEWPORT,
    documentHeight: 2000,
    elements: new Map([
      [1, { x: 0, y: 0, width: 1920, height: 100 }],
      [2, { x: 0, y: 100, width: 1920, height: 1900 }],
    ]),
    hiddenPids: new Set([7, 9]),
  };
}

function labelFor(html: string, overrides: Partial<SectionLabelFile> = {}): SectionLabelFile {
  return {
    url: "https://example.invalid/",
    fetchedAt: "2026-11-10T00:00:00.000Z",
    viewport: VIEWPORT,
    documentHeight: 2000,
    htmlHash: { version: HTML_HASH_VERSION, sha256: htmlSkeletonSha256(html) },
    sections: [
      { type: "navigation", yStart: 0, yEnd: 100 },
      { type: "feature", yStart: 100, yEnd: 2000 },
    ],
    split: "development",
    ...overrides,
  };
}

function captured(html = HTML, geo: SectionGeometry | null = geometry()) {
  return {
    url: "https://example.invalid/",
    finalUrl: "https://example.invalid/",
    html,
    geometry: geo,
  };
}

/** 検出器の代わり。HTML は見ず、決めた帯を返す / A stand-in detector returning fixed bands */
function fixedDetector(types: [string, string]): Detector {
  return async (): Promise<AnalyzedSections> => ({
    sections: [
      { type: types[0], yStart: 0, yEnd: 100 },
      { type: types[1], yStart: 100, yEnd: 2000 },
    ] as AnalyzedSections["sections"],
    measuredCount: 2,
    withoutPosition: 0,
    regenerable: { total: 2, ready: 0, withHeading: 0 } as AnalyzedSections["regenerable"],
  });
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "reftrix-replay-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("serializeGeometry / deserializeGeometry", () => {
  it("should round-trip the Map and Set through JSON", () => {
    const json: unknown = JSON.parse(JSON.stringify(serializeGeometry(geometry())));
    const back = deserializeGeometry(json);
    expect(back.elements.get(2)).toEqual({ x: 0, y: 100, width: 1920, height: 1900 });
    expect([...(back.hiddenPids ?? [])].sort()).toEqual([7, 9]);
    expect(back.documentHeight).toBe(2000);
    expect(back.viewport).toEqual(VIEWPORT);
  });

  it("should keep hiddenPids absent when the capture had none", () => {
    const { hiddenPids: _drop, ...rest } = geometry();
    const back = deserializeGeometry(JSON.parse(JSON.stringify(serializeGeometry(rest))));
    expect(back.hiddenPids).toBeUndefined();
  });
});

describe("deserializeGeometry cleans page-derived values (SEC L-1)", () => {
  function roundTrip(extra: Record<string, unknown>): SectionElementGeometry | undefined {
    const raw = {
      viewport: VIEWPORT,
      documentHeight: 2000,
      elements: [[1, { x: 0, y: 0, width: 1920, height: 100, ...extra }]],
    };
    return deserializeGeometry(JSON.parse(JSON.stringify(raw))).elements.get(1);
  }

  it("does not throw on a non-string backgroundColor and drops it", () => {
    for (const bad of [123, null, { a: 1 }, ["rgb(1, 2, 3)"], true]) {
      expect(roundTrip({ backgroundColor: bad })?.backgroundColor).toBeUndefined();
    }
  });

  it("drops a value outside the allowlist and cleans control characters", () => {
    expect(roundTrip({ backgroundColor: "rgb(1, 2, 3); x" })?.backgroundColor).toBeUndefined();
    expect(roundTrip({ backgroundColor: "url(x)" })?.backgroundColor).toBeUndefined();
    expect(roundTrip({ backgroundColor: "rgb(1,\u0000 2, 3)" })?.backgroundColor).toBe(
      "rgb(1, 2, 3)"
    );
    expect(roundTrip({ backgroundColor: "RGB(1, 2, 3)" })?.backgroundColor).toBe("rgb(1, 2, 3)");
  });

  it("keeps a clean colour and cleans positioning the same way as Phase 0", () => {
    expect(roundTrip({ backgroundColor: "rgba(0, 0, 0, 0)" })?.backgroundColor).toBe(
      "rgba(0, 0, 0, 0)"
    );
    expect(roundTrip({ positioning: "sticky" })?.positioning).toBe("sticky");
    expect(roundTrip({ positioning: "absolute" })?.positioning).toBeUndefined();
    expect(roundTrip({ positioning: 5 })?.positioning).toBeUndefined();
  });

  it("loads a stored capture whose backgroundColor is dirty", () => {
    const file = saveCapture(dir, "dirty", captured(), { viewport: VIEWPORT });
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      geometry: { elements: [number, Record<string, unknown>][] };
    };
    raw.geometry.elements[0]![1].backgroundColor = 42;
    writeFileSync(file, JSON.stringify(raw));
    expect(
      loadCapture(file).geometry?.elements.get(raw.geometry.elements[0]![0])?.backgroundColor
    ).toBeUndefined();
  });
});

describe("saveCapture / loadCapture", () => {
  it("should store the capture time and the skeleton hash, and load it back", () => {
    const file = saveCapture(dir, "example-invalid", captured(), {
      viewport: VIEWPORT,
      now: new Date("2026-11-10T12:34:56.000Z"),
    });
    expect(file).toBe(path.join(dir, "example-invalid", "capture.json"));
    const loaded = loadCapture(file);
    expect(loaded.formatVersion).toBe(CAPTURE_FORMAT_VERSION);
    expect(loaded.capturedAt).toBe("2026-11-10T12:34:56.000Z");
    expect(loaded.htmlHash).toEqual({
      version: HTML_HASH_VERSION,
      sha256: htmlSkeletonSha256(HTML),
    });
    expect(loaded.html).toBe(HTML);
    expect(loaded.geometry?.elements.get(1)?.height).toBe(100);
  });

  it("should store a null geometry as null", () => {
    const file = saveCapture(dir, "a", captured(HTML, null), { viewport: VIEWPORT });
    expect(loadCapture(file).geometry).toBeNull();
  });

  it("should reject a capture whose HTML no longer matches the stored hash", () => {
    const file = saveCapture(dir, "a", captured(), { viewport: VIEWPORT });
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.html = OTHER_HTML;
    writeFileSync(file, JSON.stringify(raw));
    expect(() => loadCapture(file)).toThrow(/hash/i);
  });

  it("should reject an unknown format version", () => {
    const file = saveCapture(dir, "a", captured(), { viewport: VIEWPORT });
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.formatVersion = 999;
    writeFileSync(file, JSON.stringify(raw));
    expect(() => loadCapture(file)).toThrow();
  });

  it("should write format version 2 and ask to recapture a version-1 capture", () => {
    expect(CAPTURE_FORMAT_VERSION).toBe(2);
    const file = saveCapture(dir, "a", captured(), { viewport: VIEWPORT });
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(raw.formatVersion).toBe(2);
    raw.formatVersion = 1;
    writeFileSync(file, JSON.stringify(raw));
    expect(() => loadCapture(file)).toThrow(/recapture/i);
  });

  it("should keep the background colour of an element through a save and a load", () => {
    const geo: SectionGeometry = {
      viewport: VIEWPORT,
      documentHeight: 2000,
      elements: new Map([
        [1, { x: 0, y: 0, width: 1920, height: 100, backgroundColor: "rgb(1, 2, 3)" }],
      ]),
    };
    const file = saveCapture(dir, "bg", captured(HTML, geo), { viewport: VIEWPORT });
    expect(loadCapture(file).geometry?.elements.get(1)?.backgroundColor).toBe("rgb(1, 2, 3)");
  });
});

describe("loadCaptures", () => {
  it("should read every <slug>/capture.json and ignore other entries", () => {
    saveCapture(dir, "one", captured(), { viewport: VIEWPORT });
    saveCapture(dir, "two", captured(), { viewport: VIEWPORT });
    mkdirSync(path.join(dir, "no-capture"));
    writeFileSync(path.join(dir, "no-capture", "page.html"), "<html></html>");
    writeFileSync(path.join(dir, "stray.txt"), "x");
    const found = loadCaptures(dir);
    expect([...found.keys()].sort()).toEqual(["one", "two"]);
  });

  it("should return an empty map for a directory that does not exist", () => {
    expect(loadCaptures(path.join(dir, "missing")).size).toBe(0);
  });

  it("should keep an unreadable capture as an error instead of dropping it", () => {
    mkdirSync(path.join(dir, "broken"));
    writeFileSync(path.join(dir, "broken", "capture.json"), "{not json");
    const found = loadCaptures(dir);
    expect(found.get("broken")).toBeInstanceOf(Error);
  });
});

describe("replaySite", () => {
  function stored(html = HTML, geo: SectionGeometry | null = geometry()) {
    const file = saveCapture(dir, "example-invalid", captured(html, geo), {
      viewport: VIEWPORT,
      now: new Date("2026-11-10T01:00:00.000Z"),
    });
    return loadCapture(file);
  }

  it("should score a stored capture without capturing and record which capture it was", async () => {
    const result = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture: stored(),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.stale).toBe(false);
    expect(result.error).toBeUndefined();
    expect(result.score.typeAccuracy).toBe(1);
    expect(result.capture).toEqual({
      capturedAt: "2026-11-10T01:00:00.000Z",
      htmlSha256: htmlSkeletonSha256(HTML),
    });
  });

  it("should mark the page stale when the label hash differs from the stored capture", async () => {
    const result = await replaySite({
      name: "example-invalid",
      label: labelFor(OTHER_HTML),
      capture: stored(),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.stale).toBe(true);
  });

  it("should mark the page stale when the label hash version differs", async () => {
    const label = labelFor(HTML);
    label.htmlHash = { ...label.htmlHash, version: HTML_HASH_VERSION + 1 };
    const result = await replaySite({
      name: "example-invalid",
      label,
      capture: stored(),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.stale).toBe(true);
  });

  it("should give two detectors the same capture so their scores are comparable", async () => {
    const capture = stored();
    const before = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture,
      detector: fixedDetector(["unknown", "unknown"]),
    });
    const after = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture,
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(before.capture).toEqual(after.capture);
    expect(before.score.typeAccuracy).toBe(0);
    expect(after.score.typeAccuracy).toBe(1);
    // 境界は同じ（検出器の差は型だけ）/ same boundaries; only the types differ
    expect(before.score.matchedCount).toBe(after.score.matchedCount);
  });

  it("should pass the stored HTML, geometry and URL to the detector and never fetch external CSS", async () => {
    const seen: unknown[] = [];
    const detector: Detector = async (html, geo, baseUrl, options) => {
      seen.push([html, geo?.documentHeight, baseUrl, options]);
      return fixedDetector(["navigation", "feature"])(html, geo, baseUrl, options);
    };
    await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture: stored(),
      detector,
    });
    expect(seen).toEqual([[HTML, 2000, "https://example.invalid/", { fetchExternalCss: false }]]);
  });

  it("should become an error row when the stored capture is for another URL", async () => {
    const result = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML, { url: "https://other.invalid/" }),
      capture: stored(),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.error).toMatch(/different URL/);
    expect(result.predicted).toEqual([]);
  });

  it("should become an error row when there is no stored capture", async () => {
    const result = await replaySite({
      name: "gone",
      label: labelFor(HTML),
      capture: undefined,
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.error).toMatch(/no stored capture/);
    expect(result.stale).toBe(false);
  });

  it("should become an error row when the stored capture could not be read", async () => {
    const result = await replaySite({
      name: "broken",
      label: labelFor(HTML),
      capture: new Error("bad file"),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.error).toBe("bad file");
  });

  it("should become an error row when the detector throws", async () => {
    const result = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture: stored(),
      detector: async () => {
        throw new Error("boom");
      },
    });
    expect(result.error).toBe("boom");
  });
});

describe("scoreSite", () => {
  it("should be the live path: the same scoring for a fresh capture", async () => {
    const result = await scoreSite({
      name: "example-invalid",
      label: labelFor(HTML),
      html: HTML,
      geometry: geometry(),
      detector: fixedDetector(["navigation", "feature"]),
      fetchExternalCss: true,
    });
    expect(result.stale).toBe(false);
    expect(result.capture).toBeUndefined();
    expect(result.score.typeAccuracy).toBe(1);
  });
});

describe("parseBenchArgs", () => {
  it("should default to a live bench", () => {
    expect(parseBenchArgs([])).toEqual({ mode: "bench" });
  });

  it("should read dump with a URL", () => {
    expect(parseBenchArgs(["dump", "https://example.invalid/"])).toEqual({
      mode: "dump",
      url: "https://example.invalid/",
    });
  });

  it("should read --replay and --detector", () => {
    expect(parseBenchArgs(["--replay", "/tmp/x", "--detector", "/tmp/d.ts"])).toEqual({
      mode: "bench",
      replay: "/tmp/x",
      detector: "/tmp/d.ts",
    });
  });

  it("should read --save for a live bench", () => {
    expect(parseBenchArgs(["--save", "/tmp/y"])).toEqual({ mode: "bench", save: "/tmp/y" });
  });

  it("should read --include-holdout as a flag without a value", () => {
    expect(parseBenchArgs(["--include-holdout"])).toEqual({
      mode: "bench",
      includeHoldout: true,
    });
    expect(
      parseBenchArgs(["--replay", "/tmp/x", "--include-holdout", "--detector", "/d.ts"])
    ).toEqual({
      mode: "bench",
      replay: "/tmp/x",
      includeHoldout: true,
      detector: "/d.ts",
    });
  });

  it("should read --allow-stale-dist as a flag without a value (ADR-0056 Amendment 10)", () => {
    expect(parseBenchArgs(["--allow-stale-dist", "--replay", "/tmp/x"])).toEqual({
      mode: "bench",
      allowStaleDist: true,
      replay: "/tmp/x",
    });
  });

  it("should refuse --allow-stale-dist together with --include-holdout (a judgement needs a fresh build)", () => {
    expect(() => parseBenchArgs(["--include-holdout", "--allow-stale-dist"])).toThrow(
      /--allow-stale-dist cannot be used with --include-holdout/
    );
    expect(() =>
      parseBenchArgs(["--allow-stale-dist", "--replay", "/tmp/x", "--include-holdout"])
    ).toThrow(/--include-holdout/);
  });

  it("should not read an inherited object key as a flag", () => {
    expect(() => parseBenchArgs(["toString"])).toThrow(/unknown argument: toString/);
  });

  it("should reject a replay together with a save (nothing is captured in replay)", () => {
    expect(() => parseBenchArgs(["--replay", "/tmp/x", "--save", "/tmp/y"])).toThrow(/--save/);
  });

  it("should reject a flag without its value and unknown flags", () => {
    expect(() => parseBenchArgs(["--replay"])).toThrow(/--replay/);
    expect(() => parseBenchArgs(["--nope"])).toThrow(/--nope/);
    expect(() => parseBenchArgs(["dump"])).toThrow(/dump/);
  });
});

describe("selectBenchLabels", () => {
  const item = (
    name: string,
    split: "development" | "holdout"
  ): { file: string; label: { split: "development" | "holdout" } } => ({
    file: name,
    label: { split },
  });
  const all = [item("a", "development"), item("b", "holdout"), item("c", "development")];

  it("should hide holdout labels by default", () => {
    expect(selectBenchLabels(all, false).map((l) => l.file)).toEqual(["a", "c"]);
  });

  it("should keep holdout labels with --include-holdout", () => {
    expect(selectBenchLabels(all, true).map((l) => l.file)).toEqual(["a", "b", "c"]);
  });
});

describe("assertOutsideRepo", () => {
  it("should refuse a directory inside the repository, the repository itself, and a not-yet-created subdirectory", () => {
    const repo = path.join(dir, "repo");
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    expect(() => assertOutsideRepo(path.join(repo, "sub"), repo, "--save")).toThrow(/--save/);
    expect(() => assertOutsideRepo(repo, repo, "--save")).toThrow(/outside the repository/);
    expect(() => assertOutsideRepo(path.join(repo, "new", "deeper"), repo, "--save")).toThrow(
      /outside the repository/
    );
  });

  it("should name the setting that was refused", () => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    expect(() =>
      assertOutsideRepo(path.join(repo, "cache"), repo, "REFTRIX_SECTION_BENCH_CACHE")
    ).toThrow(/REFTRIX_SECTION_BENCH_CACHE/);
  });

  it("should accept a directory outside the repository, including a sibling with a shared name prefix", () => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    expect(() => assertOutsideRepo(path.join(dir, "repo-other"), repo, "--save")).not.toThrow();
    expect(() => assertOutsideRepo(path.join(dir, "elsewhere", "x"), repo, "--save")).not.toThrow();
  });

  it("should resolve a symlink that points into the repository", () => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    const link = path.join(dir, "link");
    symlinkSync(repo, link);
    expect(() => assertOutsideRepo(path.join(link, "cache"), repo, "--save")).toThrow(
      /outside the repository/
    );
  });
});

describe("replaySite viewport check", () => {
  it("should become an error row when the stored viewport differs from the label's", async () => {
    const file = saveCapture(dir, "example-invalid", captured(), {
      viewport: { width: 1280, height: 800 },
    });
    const result = await replaySite({
      name: "example-invalid",
      label: labelFor(HTML),
      capture: loadCapture(file),
      detector: fixedDetector(["navigation", "feature"]),
    });
    expect(result.error).toMatch(/viewport 1280x800 differs from the label's 1920x1080/);
    expect(result.predicted).toEqual([]);
  });
});

describe("geometry round trip through a stored capture", () => {
  it("should keep every optional field of an element unchanged", () => {
    const full: SectionElementGeometry = {
      x: 0,
      y: 120.5,
      width: 1920,
      height: 640,
      positioning: "sticky",
      grid: { display: "grid", columns: 3, gap: 24, template: "1fr 1fr 1fr", direction: "row" },
      spacing: {
        paddingTop: 80,
        paddingRight: 16,
        paddingBottom: 80,
        paddingLeft: 16,
        marginTop: 0,
        marginBottom: 24,
      },
      typeScale: {
        headings: [
          { level: 2, fontSize: 40, lineHeight: 48, fontWeight: 700, fontFamily: "Inter" },
        ],
        body: { fontSize: 16, lineHeight: 24, fontWeight: 400, fontFamily: "Inter" },
      },
      media: [
        { kind: "img", bbox: { x: 10, y: 130, width: 600, height: 400 } },
        { kind: "bg", bbox: { x: 0, y: 120, width: 1920, height: 640 } },
      ],
      alignment: "center",
    };
    const geo: SectionGeometry = {
      viewport: VIEWPORT,
      documentHeight: 2000,
      elements: new Map([
        [1, full],
        [2, { x: 0, y: 0, width: 10, height: 10 }],
      ]),
    };
    const file = saveCapture(dir, "full", captured(HTML, geo), { viewport: VIEWPORT });
    const back = loadCapture(file).geometry;
    expect(back?.elements.get(1)).toStrictEqual(full);
    expect(back?.elements.get(2)).toStrictEqual({ x: 0, y: 0, width: 10, height: 10 });
    expect([...(back?.elements.keys() ?? [])]).toEqual([1, 2]);
  });
});
