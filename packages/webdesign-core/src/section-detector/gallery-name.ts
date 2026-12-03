// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * gallery を名乗る語（ADR-0056 Amendment 9 / 10、tracked-issues testing.md §51）。
 *
 * 画像が多いことは gallery の根拠にならない（商品・サービス・記事・ロゴ・UI の見本の並びも画像を
 * 並べる）。画像の数だけで決めた gallery は、クラス・id か題名の見出しが gallery・portfolio などを
 * 名乗るときだけ gallery のまま残し、ほかは feature にする（判定は `index.ts` の
 * `reviseCountedGallery`）。Amendment 9 では「画像ごとに文字のラベルが付いたカードの一覧」だけを
 * feature にしていたが、development の 20 サイトでは画像の数だけの gallery 13 件のうちラベルが
 * gallery だったのは 1 件で、文字のラベルの有無では分けられなかったので、その条件は外した
 * （Amendment 10）。
 *
 * Words that name a gallery (ADR-0056 Amendments 9 / 10, tracked-issues testing.md §51). Many images
 * are no evidence of a gallery (products, services, articles, logos and UI mock-ups are image runs
 * too). A gallery decided by the image count alone stays gallery only when a class / id token or the
 * title heading names a gallery or portfolio; otherwise it becomes feature (`reviseCountedGallery` in
 * `index.ts`). Amendment 9 turned only "image cards that each carry a text label" into feature; on the
 * 20 development sites one of 13 count-only galleries was labelled gallery and text labels did not
 * separate them, so that condition was dropped (Amendment 10).
 *
 * @module @reftrixmcp/webdesign-core/section-detector/gallery-name
 */

/**
 * 語・クラスで決めた gallery の信頼度の下限（0.85 以上は見直さない。0.85 未満が画像の数だけで決めた
 * gallery）。
 * Confidence floor of a gallery decided by words or classes (0.85 and above is not revisited; below
 * 0.85 is a count-only gallery).
 */
export const GALLERY_NAMED_MIN_CONFIDENCE = 0.85;

/** gallery を名乗る語（トークン単位）/ Words that name a gallery (whole tokens) */
const GALLERY_TOKEN = /^(gallery|galleries|portfolio|showcase|works?|projects?)$/;

/** gallery を名乗る見出しの語 / Heading words that name a gallery */
const GALLERY_HEADING = /\b(gallery|galleries|portfolio|showcase|works?|projects?)\b|作品|実績/i;

/**
 * クラス・id の語か題名の見出しが gallery を名乗るか。
 * Whether a class / id token or the title heading names a gallery.
 */
export function namesGallery(tokens: readonly string[], labelHeading: string | undefined): boolean {
  return (
    tokens.some((token) => GALLERY_TOKEN.test(token)) || GALLERY_HEADING.test(labelHeading ?? "")
  );
}
