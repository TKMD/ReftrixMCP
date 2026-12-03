// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * layout-handler テスト
 *
 * Vision統合によるセクション検出強化のテスト（実装の関数を直接テストする）
 * - mergeVisionDetectedSections関数の動作検証
 * - 重複時の信頼度ブーストと unknown の置き換え
 * - 実測の y を持たない Vision 境界は新規セクションとして追加しない（ADR-0056）
 *
 * Tests the real mergeVisionDetectedSections: overlap boost, unknown replacement, and no new
 * sections from Vision boundaries without a measured y (ADR-0056).
 *
 * @module tests/unit/tools/page/handlers/layout-handler
 */

import { describe, it, expect } from "vitest";
import {
  mergeVisionDetectedSections,
  type MutableSection,
} from "../../../../../src/tools/page/handlers/vision-section-merge";
import type { SectionBoundariesData as AdapterBoundaries } from "../../../../../src/services/vision-adapter";

type BoundaryInput = AdapterBoundaries["sections"][number];

/** テスト用の境界データ（`type` は省略可）/ Boundary data for tests */
function boundaries(sections: BoundaryInput[]): AdapterBoundaries {
  return { type: "section_boundaries", sections };
}

// =========================================
// テストスイート
// =========================================

describe("layout-handler", () => {
  describe("mergeVisionDetectedSections", () => {
    // =========================================
    // 1. 基本的な動作テスト
    // =========================================
    describe("Basic Operations", () => {
      it("should return htmlSections unchanged when visionBoundaries is undefined", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const result = mergeVisionDetectedSections(htmlSections, undefined);
        expect(result).toEqual(htmlSections);
        expect(result.length).toBe(1);
      });

      it("should return htmlSections unchanged when visionBoundaries.sections is empty", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const result = mergeVisionDetectedSections(htmlSections, boundaries([]));
        expect(result).toEqual(htmlSections);
      });

      it("adds nothing to empty htmlSections from an unmeasured vision boundary", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9 },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(0);
      });

      it("adds a measured vision boundary to empty htmlSections", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(1);
        expect(result[0]!.type).toBe("hero");
      });
    });

    // =========================================
    // 2. Vision専用セクション追加テスト
    // =========================================
    describe("Vision-Only Section Addition", () => {
      it("does not add an unmeasured vision section when no overlap (ADR-0056)", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        // 現行の Vision adapter の y は index × 300 の推定値 / current adapters return index × 300
        const visionBoundaries = boundaries([
          { type: "feature", startY: 600, endY: 1100, confidence: 0.85 },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(1);
        expect(result[0]!.id).toBe("section-1");
      });

      it("adds a measured vision section when no overlap with HTML sections", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "feature", startY: 600, endY: 1100, confidence: 0.85, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(2);
        expect(result[1]!.type).toBe("feature");
        expect(result[1]!.position?.startY).toBe(600);
      });

      it("should apply 0.85 confidence multiplier to vision-detected sections", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 1.0, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.confidence).toBe(0.85); // 1.0 * 0.85
      });

      it("should add visionFeatures to vision-detected sections", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "cta", startY: 0, endY: 300, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.visionFeatures).toBeDefined();
        expect(result[0]!.visionFeatures?.success).toBe(true);
        expect(result[0]!.visionFeatures?.modelName).toBe("llama3.2-vision");
      });

      it("should add multiple vision-detected sections", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
          { type: "feature", startY: 500, endY: 1000, confidence: 0.85, measured: true },
          { type: "cta", startY: 1000, endY: 1300, confidence: 0.88, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(3);
      });
    });

    // =========================================
    // 3. 重複検出と信頼度ブーストテスト
    // =========================================
    describe("Overlap Detection and Confidence Boost", () => {
      it("should boost confidence when vision section overlaps >50% with HTML section", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.7,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 50, endY: 450, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(1); // Should not add new section
        expect(result[0]!.confidence).toBeGreaterThan(0.7); // Confidence boosted
      });

      it("should cap confidence boost at 0.15", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.9,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 1.0, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        // Boost = min(0.15, 1.0 * 0.2) = 0.15
        // New confidence = min(1, 0.9 + 0.15) = 1.0
        expect(result[0]!.confidence).toBeLessThanOrEqual(1);
      });

      it("should update unknown type to vision-detected type on overlap", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "unknown",
            positionIndex: 0,
            confidence: 0.5,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.type).toBe("hero"); // Type updated from 'unknown' to 'hero'
      });

      it("should NOT update non-unknown type on overlap", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "feature", // Already classified
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.type).toBe("feature"); // Type preserved
      });

      it("does not add an unmeasured section when overlap is <=50%", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          // Only 200px overlap (40% of vision section, 40% of HTML section)
          { type: "feature", startY: 300, endY: 800, confidence: 0.85 },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(1); // No section without a measured y
      });

      // TDA L-2: 推定の y（index × 300）で実測の位置と重ねない
      // TDA L-2: an estimated y (index × 300) is never compared against measured positions
      it("does not boost or replace the type from an unmeasured overlapping boundary", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "unknown",
            positionIndex: 0,
            confidence: 0.5,
            position: { startY: 0, endY: 500, height: 500 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9 },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result).toHaveLength(1);
        expect(result[0]!.type).toBe("unknown");
        expect(result[0]!.confidence).toBe(0.5);
      });
    });

    // =========================================
    // 4. ソートとpositionIndexテスト
    // =========================================
    describe("Sorting and Position Index", () => {
      it("should sort merged sections by startY", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-2",
            type: "footer",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 1000, endY: 1200, height: 200 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.position?.startY).toBe(0); // hero comes first
        expect(result[1]!.position?.startY).toBe(1000); // footer comes second
      });

      it("should update positionIndex after sorting", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-2",
            type: "footer",
            positionIndex: 0,
            confidence: 0.8,
            position: { startY: 1000, endY: 1200, height: 200 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "hero", startY: 0, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.positionIndex).toBe(0);
        expect(result[1]!.positionIndex).toBe(1);
      });

      it("should handle sections without position info", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "hero",
            positionIndex: 0,
            confidence: 0.8,
            // No position info
          },
        ];

        const visionBoundaries = boundaries([
          { type: "feature", startY: 500, endY: 1000, confidence: 0.85, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(2);
        // Section without position treated as startY: 0
        expect(result[0]!.positionIndex).toBe(0);
      });
    });

    // =========================================
    // 5. エッジケーステスト
    // =========================================
    describe("Edge Cases", () => {
      it("should skip vision sections with zero or negative height", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "hero", startY: 100, endY: 100, confidence: 0.9 }, // Zero height
          { type: "feature", startY: 500, endY: 400, confidence: 0.85 }, // Negative height
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result.length).toBe(0);
      });

      it("should handle vision section with unknown type", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "unknown", startY: 0, endY: 500, confidence: 0.7, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.type).toBe("unknown");
      });

      it("should handle vision section with empty type", () => {
        const htmlSections: MutableSection[] = [];
        const visionBoundaries = boundaries([
          { type: "", startY: 0, endY: 500, confidence: 0.7, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        expect(result[0]!.type).toBe("unknown"); // Falls back to 'unknown'
      });

      it("should prefer best overlap when multiple HTML sections overlap", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "section-1",
            type: "unknown",
            positionIndex: 0,
            confidence: 0.6,
            position: { startY: 0, endY: 400, height: 400 },
          },
          {
            id: "section-2",
            type: "unknown",
            positionIndex: 1,
            confidence: 0.6,
            position: { startY: 200, endY: 600, height: 400 },
          },
        ];

        const visionBoundaries = boundaries([
          // Overlaps both: 200px with section-1, 300px with section-2
          { type: "hero", startY: 200, endY: 500, confidence: 0.9, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);
        // Should boost section-2 (better overlap) and update its type
        expect(result.length).toBe(2); // No new section added
        const section2 = result.find((s) => s.id === "section-2");
        expect(section2?.type).toBe("hero");
      });
    });

    // =========================================
    // 6. 複雑なシナリオテスト
    // =========================================
    describe("Complex Scenarios", () => {
      it("should handle real-world scenario with multiple HTML and Vision sections", () => {
        const htmlSections: MutableSection[] = [
          {
            id: "nav-1",
            type: "navigation",
            positionIndex: 0,
            confidence: 0.95,
            position: { startY: 0, endY: 80, height: 80 },
          },
          {
            id: "unknown-1",
            type: "unknown",
            positionIndex: 1,
            confidence: 0.4,
            position: { startY: 100, endY: 600, height: 500 },
          },
          {
            id: "footer-1",
            type: "footer",
            positionIndex: 2,
            confidence: 0.9,
            position: { startY: 2000, endY: 2200, height: 200 },
          },
        ];

        const visionBoundaries = boundaries([
          { type: "navigation", startY: 0, endY: 80, confidence: 0.9, measured: true },
          { type: "hero", startY: 80, endY: 580, confidence: 0.88, measured: true },
          { type: "feature", startY: 600, endY: 1200, confidence: 0.85 },
          { type: "testimonial", startY: 1200, endY: 1600, confidence: 0.82 },
          { type: "cta", startY: 1600, endY: 1900, confidence: 0.87 },
          { type: "footer", startY: 2000, endY: 2200, confidence: 0.92, measured: true },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);

        // Navigation boosted
        const nav = result.find((s) => s.id === "nav-1");
        expect(nav?.confidence).toBeGreaterThan(0.95);

        // Unknown updated to hero
        const hero = result.find((s) => s.id === "unknown-1");
        expect(hero?.type).toBe("hero");

        // Feature, testimonial, cta have no measured y and are not added (ADR-0056)
        expect(result.some((s) => s.type === "feature")).toBe(false);
        expect(result.some((s) => s.type === "testimonial")).toBe(false);
        expect(result.some((s) => s.type === "cta")).toBe(false);

        // Footer boosted
        const footer = result.find((s) => s.id === "footer-1");
        expect(footer?.confidence).toBeGreaterThan(0.9);

        // Only the HTML sections remain
        expect(result.length).toBe(3);
      });

      it("does not add sections Vision found without a measured y", () => {
        // Simulate scenario where HTML only detects 2 sections
        const htmlSections: MutableSection[] = [
          {
            id: "nav-1",
            type: "navigation",
            positionIndex: 0,
            confidence: 0.9,
            position: { startY: 0, endY: 80, height: 80 },
          },
          {
            id: "footer-1",
            type: "footer",
            positionIndex: 1,
            confidence: 0.85,
            position: { startY: 2000, endY: 2200, height: 200 },
          },
        ];

        // Vision detects 4 additional sections
        const visionBoundaries = boundaries([
          { type: "hero", startY: 100, endY: 600, confidence: 0.9 },
          { type: "feature", startY: 600, endY: 1200, confidence: 0.85 },
          { type: "testimonial", startY: 1200, endY: 1600, confidence: 0.82 },
          { type: "cta", startY: 1600, endY: 2000, confidence: 0.88 },
        ]);

        const result = mergeVisionDetectedSections(htmlSections, visionBoundaries);

        // 推定の y しか無い Vision 境界は追加しない / Vision boundaries with estimated y are not added
        expect(result.length).toBe(2);
        expect(result.map((s) => s.id)).toEqual(["nav-1", "footer-1"]);
      });
    });
  });
});
