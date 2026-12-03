// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Reduce an http(s) URL to origin + pathname for logs. The query string, the
 * fragment and userinfo are dropped, because they can carry tokens or email
 * addresses (GDPR Art.5(1)(c) data minimisation; LCC L-1 of PR #260).
 * The pathname is kept as is, so a path that itself carries an identifier is
 * still printed; operator scripts only handle crawled page URLs.
 * A non-http(s) scheme (mailto:, data:, ...) or an unparsable value returns a
 * fixed marker, so its body is never echoed.
 */
export function urlForLog(raw: string | null | undefined): string {
  if (raw == null) return "[invalid-url]";
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "[non-http-url]";
    return `${u.origin}${u.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

/**
 * Replace every http(s) URL inside free text (an error message or stack) with
 * `urlForLog(url)`, so a raw server-side log keeps the message but not a URL's
 * query, fragment or userinfo (tracked-issues/testing.md §46).
 * 文中の http(s) URL をすべて urlForLog の形に置き換える（エラーメッセージや
 * stack を生のままログに出すとき用）。
 */
export function scrubUrlsForLog(text: string | null | undefined): string | undefined {
  if (text == null) return undefined;
  return text.replace(/https?:\/\/[^\s"'<>`]+/gi, (match) => {
    const { url, tail } = splitTrailingPunctuation(match);
    return urlForLog(url) + tail;
  });
}

/**
 * Split off trailing characters that belong to the surrounding text: `.,;:!?`
 * always, and a closing `)` / `]` only when it has no opening partner inside
 * the URL (so `/a_(b)?q` and `https://[::1]/` stay whole).
 * 文の句読点と、対応の無い閉じ括弧だけを URL の末尾から外す。
 */
function splitTrailingPunctuation(match: string): { url: string; tail: string } {
  let url = match;
  let tail = "";
  for (;;) {
    const last = url.charAt(url.length - 1);
    if (last === "") break;
    const unbalanced =
      (last === ")" && count(url, ")") > count(url, "(")) ||
      (last === "]" && count(url, "]") > count(url, "["));
    if (!".,;:!?".includes(last) && !unbalanced) break;
    tail = last + tail;
    url = url.slice(0, -1);
  }
  return { url, tail };
}

function count(text: string, ch: string): number {
  return text.split(ch).length - 1;
}
