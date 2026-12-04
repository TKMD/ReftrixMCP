// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * GHSA-hrxw-jjj6-2g2j (high, DOMPurify < 3.5.0) / GHSA-qm7q-q8h9-jg8q (medium, < 3.4.18):
 * with `SAFE_FOR_TEMPLATES: true`, a template expression could reassemble when the sanitized
 * output is parsed again (nested `<form>`, orphaned end tags). Reftrix sanitizes with
 * SAFE_FOR_TEMPLATES in the HTML sanitizer (both modes) and in part extraction, so the advisories'
 * payloads are run through those exact paths and the output is re-parsed.
 *
 * DOMPurify の SAFE_FOR_TEMPLATES 回避（出力をもう一度パースするとテンプレート式が組み立て直される）の
 * 攻撃例を、Reftrix のサニタイズの 3 経路に通し、再パース後のテキストにテンプレートの区切りが残らない
 * ことを確かめる。DOMPurify 3.4.17 では main / part / 文書構造モードのいずれかが落ちる（SEC 実測）。
 */

import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { PART_DOMPURIFY_CONFIG } from "../../src/services/part/part-extraction.service";
import { sanitizeHtml } from "../../src/utils/html-sanitizer";

const PAYLOADS: Record<string, string> = {
  "nested <form> (GHSA-hrxw-jjj6-2g2j)":
    "<form><div>{</form><form>{constructor.constructor('alert(1)')()}</form>}",
  "orphaned end tags (GHSA-qm7q-q8h9-jg8q)":
    "<b><i>}<x></x>}{</i>{constructor.constructor('alert(1)')()}</b>}",
};

const TEMPLATE_DELIMITERS = /\{\{|\}\}|\$\{|<%|%>/;

const reparseWindow = new JSDOM("").window;

/** Parse the sanitized output again, as a browser would, and return its text. */
function reparsedText(html: string): string {
  const div = reparseWindow.document.createElement("div");
  div.innerHTML = html;
  return div.textContent ?? "";
}

describe("INV-SEC-DOMPURIFY-SAFE-FOR-TEMPLATES-REPARSE-001", () => {
  const partPurify = createDOMPurify(new JSDOM("").window);

  for (const [name, payload] of Object.entries(PAYLOADS)) {
    it(`sanitizeHtml: ${name} does not reassemble a template expression`, () => {
      expect(reparsedText(sanitizeHtml(payload))).not.toMatch(TEMPLATE_DELIMITERS);
    });

    it(`sanitizeHtml (preserveDocumentStructure): ${name} does not reassemble a template expression`, () => {
      const doc = `<!DOCTYPE html><html><head><title>t</title></head><body>${payload}</body></html>`;
      const out = sanitizeHtml(doc, { preserveDocumentStructure: true });
      const parsed = new JSDOM(out).window.document.body.textContent ?? "";
      expect(parsed).not.toMatch(TEMPLATE_DELIMITERS);
    });

    it(`part extraction config: ${name} does not reassemble a template expression`, () => {
      const out = String(partPurify.sanitize(payload, PART_DOMPURIFY_CONFIG));
      expect(reparsedText(out)).not.toMatch(TEMPLATE_DELIMITERS);
    });
  }

  it("the part config is the SAFE_FOR_TEMPLATES config this test is about", () => {
    expect(PART_DOMPURIFY_CONFIG.SAFE_FOR_TEMPLATES).toBe(true);
  });
});
