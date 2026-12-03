// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 実取得と再生の一致を、本物の `analyzeSections`（Phase 1 と同じ解析）で確かめる。外部 CSS は
 * どちらも取らない（再生は取らないので、揃えて比べる）。実サイトには触れない（合成 HTML と測定値）。
 *
 * Live and replay agree through the real `analyzeSections`. External CSS is off on both sides
 * (replay never fetches it). No real site is touched: synthetic HTML and measurements only.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SectionGeometry } from "../../../src/services/section/section-geometry";
import { analyzeSections } from "./capture";
import { HTML_HASH_VERSION, htmlSkeletonSha256, type SectionLabelFile } from "./labels";
import { loadCapture, replaySite, saveCapture, scoreSite } from "./replay";

const HTML = `<html><body>
<header data-reftrix-pid="1" class="site-header"><nav data-reftrix-pid="2"><a href="/">Home</a><a href="/a">About</a></nav></header>
<section data-reftrix-pid="3" class="hero"><h1 data-reftrix-pid="4">Build better pages</h1><p data-reftrix-pid="5">A short lead.</p></section>
<section data-reftrix-pid="6" class="services"><h2 data-reftrix-pid="7">Our services</h2><p data-reftrix-pid="8">Details.</p></section>
<footer data-reftrix-pid="9" class="site-footer"><p data-reftrix-pid="10">(c) 2026 Example</p></footer>
</body></html>`;

function geometry(): SectionGeometry {
  return {
    viewport: { width: 1920, height: 1080 },
    documentHeight: 2000,
    elements: new Map([
      [1, { x: 0, y: 0, width: 1920, height: 100 }],
      [3, { x: 0, y: 100, width: 1920, height: 900 }],
      [6, { x: 0, y: 1000, width: 1920, height: 800 }],
      [9, { x: 0, y: 1800, width: 1920, height: 200 }],
    ]),
  };
}

const label: SectionLabelFile = {
  url: "https://example.invalid/",
  fetchedAt: "2026-11-10T00:00:00.000Z",
  viewport: { width: 1920, height: 1080 },
  documentHeight: 2000,
  htmlHash: { version: HTML_HASH_VERSION, sha256: htmlSkeletonSha256(HTML) },
  sections: [
    { type: "navigation", yStart: 0, yEnd: 100 },
    { type: "hero", yStart: 100, yEnd: 1000 },
    { type: "feature", yStart: 1000, yEnd: 1800 },
    { type: "footer", yStart: 1800, yEnd: 2000 },
  ],
  split: "development",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "reftrix-replay-parity-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("live and replay through the real analyzeSections", () => {
  it("should give the same sections, scores and stale flag for a fresh capture and its stored copy", async () => {
    const live = await scoreSite({
      name: "example-invalid",
      label,
      html: HTML,
      geometry: geometry(),
      detector: analyzeSections,
      fetchExternalCss: false,
    });
    const file = saveCapture(
      dir,
      "example-invalid",
      { url: label.url, finalUrl: label.url, html: HTML, geometry: geometry() },
      { viewport: label.viewport }
    );
    const replayed = await replaySite({
      name: "example-invalid",
      label,
      capture: loadCapture(file),
      detector: analyzeSections,
    });

    expect(replayed.error).toBeUndefined();
    expect(live.predicted.length).toBeGreaterThan(0);
    const { capture, ...rest } = replayed;
    expect(capture?.htmlSha256).toBe(htmlSkeletonSha256(HTML));
    expect(rest).toEqual(live);
  });
});
