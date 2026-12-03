// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Core type definitions for Reftrix
 */

import { z } from "zod";

// Search types
export const searchQuerySchema = z.object({
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  categoryIds: z.array(z.string().uuid()).optional(),
  licenseIds: z.array(z.string().uuid()).optional(),
  tags: z.array(z.string()).optional(),
});

export type SearchQuery = z.infer<typeof searchQuerySchema>;

export const searchResultSchema = z.object({
  items: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      similarity: z.number(),
    })
  ),
  total: z.number().int(),
  limit: z.number().int(),
  offset: z.number().int(),
});

export type SearchResult = z.infer<typeof searchResultSchema>;

// License types
export const licenseSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(100),
  spdxId: z.string().optional(),
  url: z.string().url().optional(),
  requiresAttribution: z.boolean().default(false),
  allowsCommercial: z.boolean().default(true),
  allowsModification: z.boolean().default(true),
});

export type License = z.infer<typeof licenseSchema>;

// Category types
export const categorySchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(100),
  description: z.string().optional(),
  parentId: z.string().uuid().optional(),
});

export type Category = z.infer<typeof categorySchema>;

// Robots.txt types

/**
 * robots.txt を取得できなかった原因 (reason が fetch_error のときだけ付く)。
 * Why robots.txt could not be fetched (set only when reason is fetch_error).
 * - ssrf_blocked: 取得先かリダイレクト先が非公開アドレス、または名前を解決できない /
 *   a non-public address, or the name could not be resolved (host or a redirect target, connect-time
 *   rebinding included). 非公開と名前解決の失敗は決して別の値に分けない: client から見える値を
 *   分けると、内部の名前が存在するかを外から調べられる (internal-name oracle)。
 *   Never split these two into separate client-visible values: that would be an internal-name oracle.
 * - timeout: 取得が時間内に終わらない / the fetch did not finish in time
 * - transport: 接続・TLS・応答ヘッダの読み取りの失敗 (ヘッダの上限超えを含む) /
 *   connection, TLS or response-header failure (header overflow included)
 * - server_error: 5xx 応答 / a 5xx response
 * - too_large: 本文が上限を超えた / the body exceeds the size cap
 */
export const ROBOTS_FETCH_ERROR_DETAILS = [
  "ssrf_blocked",
  "timeout",
  "transport",
  "server_error",
  "too_large",
] as const;

export type RobotsFetchErrorDetail = (typeof ROBOTS_FETCH_ERROR_DETAILS)[number];

export interface RobotsTxtCheckResult {
  /** Whether the URL is allowed by robots.txt */
  allowed: boolean;
  /** The domain that was checked */
  domain: string;
  /** Whether the result came from cache */
  cached: boolean;
  /** Reason for the decision */
  reason: "allowed" | "disallowed" | "fetch_error" | "feature_disabled" | "override";
  /** Cause of a fetch_error (absent for every other reason) / fetch_error の原因 (他の reason では無し) */
  detail?: RobotsFetchErrorDetail;
  /** Crawl delay in seconds (if specified in robots.txt) */
  crawlDelay?: number;
}

export const robotsTxtOptionsSchema = z.object({
  /** Whether to respect robots.txt (default: true when feature enabled) */
  respectRobotsTxt: z.boolean().optional(),
});
