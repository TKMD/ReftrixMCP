// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * WebGL Detector Service
 *
 * Detects WebGL/3D libraries on web pages to optimize loading strategies.
 * Used to prevent timeouts on heavy WebGL sites like lbproject.dev.
 *
 * Features:
 * - Canvas element detection
 * - WebGL 1/2 context detection
 * - Library detection (Three.js, Babylon.js, PixiJS, A-Frame, p5.js, etc.)
 * - Heavy site classification
 * - Wait strategy recommendation
 *
 * @module services/page/webgl-detector.service
 */

import type { Page } from "playwright";
import { z } from "zod";
import { createLogger, isDevelopment } from "../../utils/logger";
import { LIVE_MOTION_RECORD_KEY } from "../motion/live-motion-capture";

// =====================================================
// Types and Interfaces
// =====================================================

/**
 * Detected WebGL library names
 */
export type WebGLLibrary =
  | "three.js"
  | "babylon.js"
  | "pixi.js"
  | "a-frame"
  | "p5.js"
  | "playcanvas"
  | "gsap"
  | "lottie"
  | "phaser"
  | "unknown";

/**
 * Recommended wait strategy based on WebGL detection
 */
export type WaitStrategy = "standard" | "webgl-extended" | "networkidle";

/**
 * WebGL detection result
 */
export interface WebGLDetectionResult {
  /** Whether WebGL context is available */
  hasWebGL: boolean;
  /** Whether canvas elements exist */
  hasCanvas: boolean;
  /** Number of canvas elements */
  canvasCount: number;
  /** Detected 3D/WebGL libraries */
  detectedLibraries: string[];
  /** WebGL version (1 or 2, null if not detected) */
  webglVersion: 1 | 2 | null;
  /** Whether the site is considered "heavy" (many assets, large canvases) */
  isHeavySite: boolean;
  /** Recommended wait strategy */
  recommendedWaitStrategy: WaitStrategy;
  /** Recommended timeout in milliseconds */
  recommendedTimeout: number;
  /** Time taken for detection in milliseconds */
  detectionTimeMs: number;
}

/**
 * Detection configuration defaults
 */
export const WEBGL_DETECTION_DEFAULTS = {
  /** Standard timeout for non-WebGL pages */
  standardTimeout: 30000,
  /** Extended timeout for WebGL pages */
  webglTimeout: 60000,
  /** Timeout for heavy sites with complex 3D content */
  heavySiteTimeout: 120000,
  /** Number of canvases to consider a site "heavy" */
  heavyCanvasThreshold: 3,
  /** Canvas size (width * height) to consider heavy */
  heavyCanvasSizeThreshold: 1000000, // 1000x1000
  /** Detection timeout */
  detectionTimeout: 5000,
} as const;

// =====================================================
// Logger
// =====================================================

const logger = createLogger("WebGLDetector");

// =====================================================
// Detection Script
// =====================================================

/**
 * Browser-side detection script (runs in page context)
 *
 * This script is evaluated inside the browser to detect WebGL capabilities
 * and libraries without requiring additional network requests.
 */
const DETECTION_SCRIPT = `(() => {
  const startTime = performance.now();
  const result = {
    hasWebGL: false,
    hasCanvas: false,
    canvasCount: 0,
    detectedLibraries: [],
    webglVersion: null,
    isHeavySite: false,
    recommendedWaitStrategy: 'standard',
    recommendedTimeout: ${WEBGL_DETECTION_DEFAULTS.standardTimeout},
    detectionTimeMs: 0,
  };

  try {
    // 1. Detect canvas elements
    const canvases = document.querySelectorAll('canvas');
    result.canvasCount = canvases.length;
    result.hasCanvas = canvases.length > 0;

    // 2. WebGL context: live-motion hook の記録を読む。canvas に getContext を呼ぶと、まだ context の
    //    無い canvas に context を作ってしまい、ページが後で別の種類を取れなくなるため呼ばない
    //    （ADR-0057）。hook が無ければ WebGL は不明（false）。DOM 外の context も数える。
    //    Read the live-motion hook record. Calling getContext on a canvas would create a context
    //    on one that has none and break the page's later request for another type (ADR-0057).
    //    Without the hook WebGL is unknown (false). Off-DOM contexts count too.
    const lm = window['${LIVE_MOTION_RECORD_KEY}'];
    if (lm && typeof lm.webglContexts === 'function') {
      const wc = lm.webglContexts();
      if (wc && wc.webgl2 > 0) {
        result.hasWebGL = true;
        result.webglVersion = 2;
      } else if (wc && wc.webgl > 0) {
        result.hasWebGL = true;
        result.webglVersion = 1;
      }
    }

    // 3. Detect WebGL/3D libraries
    const libraries = [];

    // Three.js
    if (typeof window.THREE !== 'undefined') {
      libraries.push('three.js');
    }

    // Babylon.js
    if (typeof window.BABYLON !== 'undefined') {
      libraries.push('babylon.js');
    }

    // PixiJS
    if (typeof window.PIXI !== 'undefined') {
      libraries.push('pixi.js');
    }

    // A-Frame (also uses Three.js internally)
    if (typeof window.AFRAME !== 'undefined' || document.querySelector('a-scene')) {
      libraries.push('a-frame');
    }

    // p5.js
    if (typeof window.p5 !== 'undefined') {
      libraries.push('p5.js');
    }

    // PlayCanvas
    if (typeof window.pc !== 'undefined') {
      libraries.push('playcanvas');
    }

    // GSAP (animation library often used with WebGL)
    if (typeof window.gsap !== 'undefined' || typeof window.TweenMax !== 'undefined') {
      libraries.push('gsap');
    }

    // Lottie (animation library)
    if (typeof window.lottie !== 'undefined' || typeof window.bodymovin !== 'undefined') {
      libraries.push('lottie');
    }

    // Phaser (2D/WebGL game engine)
    if (typeof window.Phaser !== 'undefined') {
      libraries.push('phaser');
    }

    result.detectedLibraries = libraries;

    // 4. Determine if site is "heavy"
    const is3DLibrary = libraries.some(lib =>
      ['three.js', 'babylon.js', 'a-frame', 'playcanvas'].includes(lib)
    );
    const hasLargeCanvas = Array.from(canvases).some(canvas => {
      const width = canvas.width || canvas.clientWidth;
      const height = canvas.height || canvas.clientHeight;
      return width * height >= ${WEBGL_DETECTION_DEFAULTS.heavyCanvasSizeThreshold};
    });
    const hasManyCanvases = result.canvasCount >= ${WEBGL_DETECTION_DEFAULTS.heavyCanvasThreshold};

    result.isHeavySite =
      (result.hasWebGL && is3DLibrary) ||
      hasManyCanvases ||
      (result.hasWebGL && hasLargeCanvas);

    // 5. Recommend wait strategy and timeout
    if (result.isHeavySite) {
      result.recommendedWaitStrategy = 'networkidle';
      result.recommendedTimeout = ${WEBGL_DETECTION_DEFAULTS.heavySiteTimeout};
    } else if (result.hasWebGL) {
      result.recommendedWaitStrategy = 'webgl-extended';
      result.recommendedTimeout = ${WEBGL_DETECTION_DEFAULTS.webglTimeout};
    } else {
      result.recommendedWaitStrategy = 'standard';
      result.recommendedTimeout = ${WEBGL_DETECTION_DEFAULTS.standardTimeout};
    }

  } catch (error) {
    // Detection failed, return safe defaults
    if (typeof console !== 'undefined') {
      console.warn('[WebGLDetector] Detection failed:', error);
    }
  }

  result.detectionTimeMs = performance.now() - startTime;

  // 結果は JSON 文字列（プリミティブ）で返す。オブジェクトを返すと、ページが Object.prototype.then
  // を定義しているとき、Playwright が結果の解決にページ側の then を使い、偽の結果を返せる
  // （tracked-issues testing.md §52 の SEC M-1 の続き）。JSON.stringify は toJSON を呼ぶので使わず、
  // 文字列連結で組み立てる。Node 側が形を検証する。
  // Return the result as a JSON string (a primitive). Returning an object lets a page that defines
  // Object.prototype.then make Playwright resolve the result through the page's then and return a
  // forged one (continuation of SEC M-1 of tracked-issues testing.md §52). JSON.stringify is not
  // used because it calls toJSON; the string is built by concatenation and Node validates the shape.
  const num = (v) => (typeof v === 'number' && v - v === 0 ? v : 0);
  let libs = '';
  const libList = result.detectedLibraries;
  for (let i = 0; i < libList.length; i++) {
    libs += (i === 0 ? '' : ',') + '"' + libList[i] + '"';
  }
  return (
    '{"hasWebGL":' + (result.hasWebGL === true ? 'true' : 'false') +
    ',"hasCanvas":' + (result.hasCanvas === true ? 'true' : 'false') +
    ',"canvasCount":' + num(result.canvasCount) +
    ',"detectedLibraries":[' + libs + ']' +
    ',"webglVersion":' + (result.webglVersion === 2 ? '2' : result.webglVersion === 1 ? '1' : 'null') +
    ',"isHeavySite":' + (result.isHeavySite === true ? 'true' : 'false') +
    ',"recommendedWaitStrategy":"' + result.recommendedWaitStrategy + '"' +
    ',"recommendedTimeout":' + num(result.recommendedTimeout) +
    ',"detectionTimeMs":' + num(result.detectionTimeMs) +
    '}'
  );
})()`;

/** 検出結果の形 / Shape of the detection result */
const detectionResultSchema = z.object({
  hasWebGL: z.boolean(),
  hasCanvas: z.boolean(),
  canvasCount: z.number().int().min(0).max(1_000_000),
  detectedLibraries: z.array(z.string().max(32)).max(32),
  webglVersion: z.union([z.literal(1), z.literal(2), z.null()]),
  isHeavySite: z.boolean(),
  recommendedWaitStrategy: z.enum(["standard", "webgl-extended", "networkidle"]),
  recommendedTimeout: z.number().min(0).max(600_000),
  detectionTimeMs: z.number().min(0),
});

/**
 * ページが返した JSON 文字列を検証する。文字列でない・解析できない・形が合わないときは投げる
 * （`detect` が安全な既定値に戻す）。
 * Validates the JSON string the page returned; throws when it is not a string, unparsable or the
 * wrong shape (`detect` then falls back to the safe defaults).
 */
export function parseDetectionResult(raw: unknown): WebGLDetectionResult {
  if (typeof raw !== "string") throw new Error("Detection result is not a string");
  return detectionResultSchema.parse(JSON.parse(raw));
}

// =====================================================
// Service Class
// =====================================================

/**
 * WebGL Detector Service
 *
 * Detects WebGL capabilities and 3D libraries on web pages to optimize
 * loading strategies and prevent timeouts.
 *
 * @example
 * ```typescript
 * const detector = new WebGLDetectorService();
 * const result = await detector.detect(page);
 *
 * if (result.isHeavySite) {
 *   // Use extended timeout and networkidle wait strategy
 *   await page.goto(url, {
 *     timeout: result.recommendedTimeout,
 *     waitUntil: 'networkidle',
 *   });
 * }
 * ```
 */
export class WebGLDetectorService {
  /**
   * Detect WebGL capabilities and libraries on the page
   *
   * @param page - Playwright Page instance (after navigation)
   * @returns Detection result with recommendations
   */
  async detect(page: Page): Promise<WebGLDetectionResult> {
    const startTime = Date.now();

    try {
      if (isDevelopment()) {
        logger.debug("[WebGLDetector] Starting detection");
      }

      // Execute detection script in browser context
      const raw = await Promise.race([
        page.evaluate(DETECTION_SCRIPT) as Promise<unknown>,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Detection timeout")),
            WEBGL_DETECTION_DEFAULTS.detectionTimeout
          )
        ),
      ]);
      const result = parseDetectionResult(raw);

      if (isDevelopment()) {
        logger.debug("[WebGLDetector] Detection completed", {
          hasWebGL: result.hasWebGL,
          canvasCount: result.canvasCount,
          libraries: result.detectedLibraries,
          isHeavySite: result.isHeavySite,
          recommendedStrategy: result.recommendedWaitStrategy,
          detectionTimeMs: result.detectionTimeMs,
        });
      }

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);

      logger.warn("[WebGLDetector] Detection failed, using safe defaults", {
        error: errorMessage,
      });

      // Return safe defaults on error
      return {
        hasWebGL: false,
        hasCanvas: false,
        canvasCount: 0,
        detectedLibraries: [],
        webglVersion: null,
        isHeavySite: false,
        recommendedWaitStrategy: "standard",
        recommendedTimeout: WEBGL_DETECTION_DEFAULTS.standardTimeout,
        detectionTimeMs: Date.now() - startTime,
      };
    }
  }

  /**
   * Get the detection script for manual execution
   *
   * This is useful when you need to execute the detection script
   * at a specific timing or with custom handling.
   *
   * @returns JavaScript function string for browser evaluation
   */
  getDetectionScript(): string {
    return DETECTION_SCRIPT;
  }
}

// =====================================================
// Singleton Instance
// =====================================================

/**
 * Singleton instance of WebGLDetectorService
 */
let webglDetectorInstance: WebGLDetectorService | null = null;

/**
 * Get the WebGL detector service instance
 *
 * @returns WebGLDetectorService instance
 */
export function getWebGLDetectorService(): WebGLDetectorService {
  if (!webglDetectorInstance) {
    webglDetectorInstance = new WebGLDetectorService();
  }
  return webglDetectorInstance;
}

/**
 * Reset the singleton instance (for testing)
 */
export function resetWebGLDetectorService(): void {
  webglDetectorInstance = null;
}
