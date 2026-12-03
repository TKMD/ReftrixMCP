// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * urlForLog: operator-facing logs show origin + pathname only, so a query
 * string or fragment carrying a token or an email address does not reach
 * stdout (LCC L-1 of PR #260).
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scrubUrlsForLog, urlForLog } from "../../src/utils/url-for-log";

describe("urlForLog", () => {
  it("keeps origin and pathname", () => {
    expect(urlForLog("https://example.com/a/b")).toBe("https://example.com/a/b");
  });

  it("drops the query string and the fragment", () => {
    expect(urlForLog("https://example.com/p?token=secret&email=a%40b.c#frag")).toBe(
      "https://example.com/p"
    );
  });

  it("drops userinfo", () => {
    expect(urlForLog("https://user:pass@example.com/x")).toBe("https://example.com/x");
  });

  it("returns a fixed marker for non-http schemes instead of echoing their body", () => {
    expect(urlForLog("mailto:alice@example.com?subject=x")).toBe("[non-http-url]");
    expect(urlForLog("data:text/plain,secret")).toBe("[non-http-url]");
    expect(urlForLog("javascript:alert(1)")).toBe("[non-http-url]");
  });

  it("returns a fixed marker for an unparsable value instead of echoing it", () => {
    expect(urlForLog("not a url ?token=secret")).toBe("[invalid-url]");
    expect(urlForLog(undefined)).toBe("[invalid-url]");
    expect(urlForLog(null)).toBe("[invalid-url]");
  });

  it("no operator script interpolates a raw url into console output", () => {
    const dir = path.join(__dirname, "../../scripts");
    const offenders: string[] = [];
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const src = readFileSync(path.join(dir, name), "utf8");
      // A console call may span several lines, so match the whole call.
      for (const call of src.matchAll(/console\.(?:log|error|warn|info)\(([\s\S]*?)\);/g)) {
        const line = src.slice(0, call.index).split("\n").length;
        for (const m of (call[1] ?? "").matchAll(/\$\{([^}]*)\}/g)) {
          const expr = (m[1] ?? "").trim();
          if (/(^|\.)([A-Za-z]*[Uu]rl|u)$/.test(expr))
            offenders.push(`${name}:${line} \${${expr}}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("scrubUrlsForLog", () => {
  it("drops the query, fragment and userinfo of every URL in the text", () => {
    const msg =
      "page.goto: net::ERR at https://user:pw@shop.example/a/b?token=abc#x (from http://other.example/?e=me@x.io)";
    expect(scrubUrlsForLog(msg)).toBe(
      "page.goto: net::ERR at https://shop.example/a/b (from http://other.example/)"
    );
  });

  it("handles parentheses and brackets inside a URL and drops unmatched trailing punctuation", () => {
    expect(scrubUrlsForLog("at https://x.example/a_(b)?token=abc")).toBe(
      "at https://x.example/a_(b)"
    );
    expect(scrubUrlsForLog("host https://[::1]:8080/p?token=abc.")).toBe(
      "host https://[::1]:8080/p."
    );
    expect(scrubUrlsForLog("(see https://x.example/p?t=1), then")).toBe(
      "(see https://x.example/p), then"
    );
  });

  it("leaves text without URLs unchanged and passes null through", () => {
    expect(scrubUrlsForLog("DINOv2 session not initialized")).toBe(
      "DINOv2 session not initialized"
    );
    expect(scrubUrlsForLog(undefined)).toBeUndefined();
  });
});
