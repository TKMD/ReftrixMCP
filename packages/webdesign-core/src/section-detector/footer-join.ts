// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * footer の隣の帯をまとめる（実測のあるページだけ、ADR-0056 Amendment 11、tracked-issues
 * testing.md §59）。
 * Joins the bands next to the footer into it (measured pages only; ADR-0056 Amendment 11,
 * tracked-issues testing.md §59).
 *
 * - footer の直上で接する（余白 `FOOTER_JOIN_MAX_GAP_PX` 以下）リンクの一覧（サイトマップの帯:
 *   リンクが `FOOTER_DIRECTORY_MIN_LINKS` 以上、画像がリンクの `FOOTER_DIRECTORY_MAX_IMAGE_SHARE`
 *   以下、1 つの題名の見出しを持たない）は footer の一部にする。`<footer>` が下の著作権の行だけを
 *   包み、サイトマップがその外にある作りで、footer が 2 つに割れていた。題名を持つリンクの多い帯
 *   （お知らせ・人気記事・関連リンク）はまとめない。
 * - footer の後ろに接して続く（余白 `FOOTER_JOIN_MAX_GAP_PX` 以内）、見出しの無い低い帯
 *   （ビューポートの 25% 未満。`<footer>` の外に置いた著作権の行）は footer の一部にする。footer の
 *   後ろに帯が残ると「footer が最後」の構造が崩れる。
 * - まとめた帯の文字（サイトマップのリンク・著作権の行）は footer の content / htmlSnippet に足さない
 *   （位置だけを広げる。`mergeNavigationBands` と同じ）。
 *
 * - A link directory (a sitemap band: at least `FOOTER_DIRECTORY_MIN_LINKS` links, images at most
 *   `FOOTER_DIRECTORY_MAX_IMAGE_SHARE` of the links, no single title heading) directly above the
 *   footer, within `FOOTER_JOIN_MAX_GAP_PX`, becomes part of the footer. When `<footer>` wraps only
 *   the copyright row and the sitemap sits outside it, the footer was split in two. A link-heavy
 *   band with a title (news, popular posts, related links) is not joined.
 * - Heading-less short bands right after the footer (within `FOOTER_JOIN_MAX_GAP_PX`, under a
 *   quarter of the viewport: a copyright row placed outside `<footer>`) become part of the footer;
 *   a band after the footer breaks the "footer is last" structure.
 * - The joined bands' text (sitemap links, copyright row) is not added to the footer's content or
 *   htmlSnippet; only the position widens (as in `mergeNavigationBands`).
 */
import type { DetectedSection } from "../types/section.types";

/** footer とまとめる帯との余白の上限（px）/ Max whitespace (px) between the footer and a joined band */
export const FOOTER_JOIN_MAX_GAP_PX = 48;

/** サイトマップの帯とみなすリンクの数の下限 / Min links of a link directory band */
export const FOOTER_DIRECTORY_MIN_LINKS = 20;

/** サイトマップの帯の画像の数の上限（リンクの数に対する割合）/ Max images per link of a directory */
export const FOOTER_DIRECTORY_MAX_IMAGE_SHARE = 0.25;

/** footer の後ろにまとめる帯の高さの上限（ビューポートの高さの割合）/ Max height of a trailing band */
export const FOOTER_TRAILER_MAX_HEIGHT_RATIO = 0.25;

/** 実測の位置を持つか / Whether the section has a measured position */
function isMeasured(section: DetectedSection): boolean {
  return section.position.measured === true;
}

/**
 * 1 つの題名の見出しを持つか: 最も高いレベルの見出しが 1 つだけ（お知らせ・関連リンクの帯の題名）。
 * サイトマップの列の見出し（同じレベルが複数）や見出しの無い帯は題名を持たない。
 * Whether the band has a single title: its highest heading level occurs once (the title of a news
 * or related-links band). Sitemap column headings (the same level several times) or no heading at
 * all are no title.
 */
function hasSingleTitle(section: DetectedSection): boolean {
  const levels = section.content.headings.map((h) => h.level);
  if (levels.length === 0) return false;
  const top = Math.min(...levels);
  return levels.filter((level) => level === top).length === 1;
}

/** リンクの一覧（サイトマップ）の帯か / Whether the section is a link directory */
function isLinkDirectory(section: DetectedSection): boolean {
  const links = section.content.links.length;
  return (
    links >= FOOTER_DIRECTORY_MIN_LINKS &&
    section.content.images.length <= links * FOOTER_DIRECTORY_MAX_IMAGE_SHARE &&
    !hasSingleTitle(section)
  );
}

/** footer の直上で接するリンクの一覧か / A link directory directly above the footer */
function joinsFromAbove(section: DetectedSection, footer: DetectedSection): boolean {
  const gap = footer.position.startY - section.position.endY;
  return (
    isMeasured(section) &&
    section.type !== "navigation" &&
    section.type !== "hero" &&
    gap >= -FOOTER_JOIN_MAX_GAP_PX &&
    gap <= FOOTER_JOIN_MAX_GAP_PX &&
    isLinkDirectory(section)
  );
}

/**
 * footer（とまとめた帯）の下端 `bottom` に接して続く（余白 `FOOTER_JOIN_MAX_GAP_PX` 以内）、見出しの
 * 無い低い帯か。離れた低い帯はまとめない。
 * A short heading-less band that follows `bottom` (the footer and the bands joined so far) within
 * `FOOTER_JOIN_MAX_GAP_PX`; a distant short band is not joined.
 */
function trailsFooter(section: DetectedSection, bottom: number, viewportHeight: number): boolean {
  const gap = section.position.startY - bottom;
  return (
    isMeasured(section) &&
    gap >= -FOOTER_JOIN_MAX_GAP_PX &&
    gap <= FOOTER_JOIN_MAX_GAP_PX &&
    section.position.height < viewportHeight * FOOTER_TRAILER_MAX_HEIGHT_RATIO &&
    section.content.headings.length === 0
  );
}

/** footer の範囲を、まとめた帯の分だけ広げる / Widens the footer over the joined bands */
function widened(footer: DetectedSection, joined: readonly DetectedSection[]): DetectedSection {
  const startY = Math.min(footer.position.startY, ...joined.map((s) => s.position.startY));
  const endY = Math.max(footer.position.endY, ...joined.map((s) => s.position.endY));
  return { ...footer, position: { ...footer.position, startY, endY, height: endY - startY } };
}

/**
 * footer の直上のリンクの一覧と、後ろに続く低い帯を footer にまとめる。footer が 1 つで実測が
 * あるときだけ。入力は y の順（`orderByMeasuredY` の後）。
 * Joins the link directory directly above the footer and the short bands after it into the
 * footer; only with a single measured footer. Input is in y order (after `orderByMeasuredY`).
 */
export function joinFooterNeighbours(
  sections: readonly DetectedSection[],
  viewportHeight: number
): DetectedSection[] {
  const footers = sections.filter((s) => s.type === "footer");
  const footer = footers[0];
  if (footers.length !== 1 || !footer || !isMeasured(footer)) return [...sections];
  const index = sections.indexOf(footer);
  const above = sections[index - 1];
  const joined = new Set<DetectedSection>();
  if (above && joinsFromAbove(above, footer)) joined.add(above);
  let bottom = footer.position.endY;
  for (const s of sections.slice(index + 1)) {
    if (!trailsFooter(s, bottom, viewportHeight)) break;
    joined.add(s);
    bottom = Math.max(bottom, s.position.endY);
  }
  if (joined.size === 0) return [...sections];
  const merged = widened(footer, [...joined]);
  return sections.filter((s) => !joined.has(s)).map((s) => (s === footer ? merged : s));
}
