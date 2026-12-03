// SPDX-FileCopyrightText: 2025-2026 Reftrix Contributors
// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Standing Regression Suite — INV-LAYOUT-INSPECT-ADVERTISED-SYNC-001
 *
 * **layout.inspect の Zod 入力スキーマと、AI クライアントに広告する JSON Schema の一致**
 * **layout.inspect Zod input schema ⇔ advertised JSON Schema**
 *
 * 契約 / Contract (CO-R2-95 / SVG-PR2 TPA-L-01):
 *   - Zod の最上位プロパティ集合 = 広告 inputSchema.properties の集合（`screenshot` を含む）。
 *     The Zod top-level key set equals the advertised properties (including `screenshot`).
 *   - screenshot の子プロパティ・必須・mimeType の enum・base64 の長さ上限が両者で一致する。
 *     screenshot's children, required list, mimeType enum and base64 length bounds agree.
 *   - 上限は IMAGE_BASE64_MAX_CHARS（SSOT）で、Zod が N を受理し N+1 を拒否する（CO-R2-90 (2)）。
 *     The bound is IMAGE_BASE64_MAX_CHARS (SSOT): Zod accepts N and rejects N+1.
 *   - 広告が正（AI クライアントが使うのは JSON Schema）。ずれたらどちらかを直し、test は合わせない。
 *     The advertised schema is canonical; on drift fix the code, do not bend this test.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { z } from "zod";
import { assertInvName } from "../_setup/inv-assert";
import {
  layoutInspectInputSchema,
  layoutInspectToolDefinition,
} from "../../../../src/tools/layout/inspect";
import { screenshotInputSchema } from "../../../../src/tools/layout/inspect/inspect.schemas";
import { IMAGE_BASE64_MAX_CHARS } from "../../../../src/utils/image-format-gate";

const INV = "INV-LAYOUT-INSPECT-ADVERTISED-SYNC-001";

interface JsonObjectSchema {
  properties?: Record<string, JsonProp>;
  required?: string[];
}
interface JsonProp extends JsonObjectSchema {
  type?: string;
  minLength?: number;
  maxLength?: number;
  enum?: string[];
  minimum?: number;
  exclusiveMinimum?: number;
  maximum?: number;
}

/** 比較に使う制約だけを残す（再帰）/ Keeps only the constraint keys, recursively */
function normalize(node: JsonProp | undefined): unknown {
  if (node === undefined) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ["type", "minLength", "maxLength", "enum"] as const) {
    if (node[key] !== undefined) out[key] = node[key];
  }
  // 整数の下限は minimum と exclusiveMinimum（zod の .positive()）を同じ値に揃え、
  // zod が付ける安全整数の上限は比較から外す
  const minimum =
    node.minimum ?? (node.exclusiveMinimum !== undefined ? node.exclusiveMinimum + 1 : undefined);
  if (minimum !== undefined) out.minimum = minimum;
  if (node.maximum !== undefined && node.maximum !== Number.MAX_SAFE_INTEGER) {
    out.maximum = node.maximum;
  }
  if (node.required) out.required = [...node.required].sort();
  if (node.properties) {
    out.properties = Object.fromEntries(
      Object.keys(node.properties)
        .sort()
        .map((k) => [k, normalize(node.properties?.[k])])
    );
  }
  return out;
}

const advertised = layoutInspectToolDefinition.inputSchema as unknown as JsonObjectSchema;
const zodJson = z.toJSONSchema(layoutInspectInputSchema, { io: "input" }) as JsonObjectSchema;

describe(`${INV}: layout.inspect advertised schema matches Zod`, () => {
  beforeEach(() => assertInvName(expect.getState().currentTestName ?? "", INV));

  it(`${INV}: top-level property set is identical and includes screenshot`, () => {
    const adv = Object.keys(advertised.properties ?? {}).sort();
    const zod = Object.keys(zodJson.properties ?? {}).sort();
    expect(adv).toContain("screenshot");
    expect(adv).toEqual(zod);
  });

  it(`${INV}: the normalized screenshot subtree is identical as a whole`, () => {
    const adv = advertised.properties?.screenshot;
    const zod = zodJson.properties?.screenshot;
    expect(adv).toBeDefined();
    expect(zod).toBeDefined();
    // type / min / max / enum / required / 子プロパティの集合を丸ごと比較する（description と default は除く）
    expect(normalize(adv)).toEqual(normalize(zod));
    expect(adv?.properties?.base64?.maxLength).toBe(IMAGE_BASE64_MAX_CHARS);
  });

  it(`${INV}: screenshot.base64 accepts exactly the cap and rejects cap + 1`, () => {
    const at = screenshotInputSchema.safeParse({ base64: "A".repeat(IMAGE_BASE64_MAX_CHARS) });
    const over = screenshotInputSchema.safeParse({
      base64: "A".repeat(IMAGE_BASE64_MAX_CHARS + 1),
    });
    expect(at.success).toBe(true);
    expect(over.success).toBe(false);
  });
});
