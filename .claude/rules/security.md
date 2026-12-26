# セキュリティ要件 / Security Requirements

## 評価方法 / Evaluation Criteria

| 検証項目 / Item                     | 評価方法 / Method                            | ツール / Tool                                        | 目標 / Target                                                             |
| ----------------------------------- | -------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------- |
| HTMLサニタイズ / HTML sanitization  | 自動（Code） + 手動（Human） / Auto + Manual | DOMPurify + コードレビュー / DOMPurify + code review | XSS脆弱性 0件 / 0 XSS vulnerabilities                                     |
| 脆弱性スキャン / Vulnerability scan | 自動（Code） / Auto                          | pnpm audit                                           | High/Critical 0件 / 0 High/Critical                                       |
| SSRF対策 / SSRF prevention          | 自動（Code） / Auto                          | Unit Test                                            | プライベートIP/メタデータブロック100% / 100% private IP/metadata blocking |
| SQLインジェクション / SQL injection | 自動（Code） / Auto                          | Prisma + Unit Test                                   | 脆弱性 0件 / 0 vulnerabilities                                            |
| UUIDv7検証 / UUIDv7 validation      | 自動（Code） / Auto                          | Zod Schema                                           | 無効UUID検出100% / 100% invalid UUID detection                            |

## HTMLサニタイズ（Webページクロール時） / HTML Sanitization (During Web Page Crawling)

### ✅ PASS基準 / PASS Criteria

- ✅ DOMPurify <!-- gen:ver-dompurify -->3.5<!-- /gen:ver-dompurify -->.x でHTMLをサニタイズ / Sanitize HTML with DOMPurify <!-- gen:ver-dompurify -->3.5<!-- /gen:ver-dompurify -->.x
- ✅ 危険なスクリプト参照（`<script>`タグ、`javascript:` URL、イベントハンドラ）が除去されている / Dangerous script references (`<script>` tags, `javascript:` URLs, event handlers) are removed
- ✅ XSS攻撃テストケースが通過（`<script>alert('xss')</script>` 等が無害化） / XSS attack test cases pass (e.g., `<script>alert('xss')</script>` is neutralized)
- ✅ layout.ingest/page.analyzeで取得したHTMLがサニタイズ済み / HTML from layout.ingest/page.analyze is sanitized

### ❌ FAIL基準 / FAIL Criteria

- ❌ DOMPurifyを使用していない / DOMPurify is not used
- ❌ `<script>` タグが残っている / `<script>` tags remain
- ❌ `javascript:` URLが残っている / `javascript:` URLs remain
- ❌ `<script>`、`<iframe>`、`<object>` 等の危険タグが残っている / Dangerous tags like `<script>`, `<iframe>`, `<object>` remain
- **注 / Note**: `<img src>` 等のコンテンツ要素の外部URLはデザイン分析用途で保持される / External URLs in content elements like `<img src>` are preserved for design analysis

### 検証方法 / Verification Method

**自動テスト（Unit Test） / Automated tests (Unit Test)**:

```typescript
import DOMPurify from "dompurify";
import { JSDOM } from "jsdom";

describe("HTMLサニタイズ", () => {
  test("script タグが除去される", () => {
    const window = new JSDOM("").window;
    const purify = DOMPurify(window as any);
    const dirty = '<p>Hello</p><script>alert("XSS")</script>';
    const clean = purify.sanitize(dirty);
    expect(clean).toBe("<p>Hello</p>");
    expect(clean).not.toContain("<script>");
  });

  test("javascript: URLが除去される", () => {
    const window = new JSDOM("").window;
    const purify = DOMPurify(window as any);
    const dirty = "<a href=\"javascript:alert('XSS')\">Click</a>";
    const clean = purify.sanitize(dirty);
    expect(clean).not.toContain("javascript:");
  });
});
```

**手動検証（コードレビュー） / Manual verification (code review)**:

- layout.ingest/page.analyze のコードでDOMPurify使用を確認 / Verify DOMPurify usage in layout.ingest/page.analyze code
- サニタイズ前のHTMLが外部に漏れていないことを確認 / Verify unsanitized HTML is not exposed externally

## レート制限（CWE-770 DoS対策） / Rate Limiting (CWE-770 DoS Prevention)

### ✅ PASS基準 / PASS Criteria

- ✅ Token Bucket + Redis Luaスクリプトによるアトミック制御 / Atomic control via Token Bucket + Redis Lua script
- ✅ 3ティア構成: analysis(10RPM), search(120RPM), default(60RPM) / 3-tier configuration
- ✅ Graceful Degradation: Redis未接続時はインメモリフォールバック / In-memory fallback when Redis unavailable
- ✅ 全<!-- gen:tool-count -->28<!-- /gen:tool-count --> MCPツールに自動適用 / Auto-applied to all <!-- gen:tool-count -->28<!-- /gen:tool-count --> MCP tools

### ❌ FAIL基準 / FAIL Criteria

- ❌ レート制限なしでMCPツールが公開されている / MCP tools exposed without rate limiting
- ❌ Redis障害時にサービス停止 / Service stops on Redis failure

## CSP/ヘッダー / CSP/Headers

> **注 / Note**: helmet.jsは現在の依存関係に含まれていない（MCPサーバー専用構成のため）。
> WebサーバーにHTTPエンドポイントを追加する場合は導入を検討すること。
>
> helmet.js is not currently in dependencies (MCP server-only architecture).
> Consider adding it if HTTP endpoints are introduced.

- Content Security Policy の適用（将来的な実装目標） / Content Security Policy enforcement (future implementation goal)

## 依存関係管理 / Dependency Management

```bash
# 脆弱性スキャン / Vulnerability scan
pnpm audit --audit-level=high

# ライセンスチェック / License check（公開 5 パッケージの production closure / production closure of the 5 published packages）
bash scripts/ci/check-published-license-closure.sh
# gate の仕組みと個別レビュー済み一覧は「品質ゲート」節 / gate mechanics and the individually reviewed list: see "Quality Gate" section
```

### SBOM (Software Bill of Materials)

- CycloneDX 1.6 JSON形式（`pnpm sbom` / CI自動生成） / CycloneDX 1.6 JSON format (`pnpm sbom` / auto-generated in CI)
- EU CRA 2026/9/11脆弱性報告義務対応 / EU CRA vulnerability reporting compliance
- CI: GitHub Artifacts 90日保持 / CI: GitHub Artifacts 90-day retention

### CI ツールの license / CI-tool licenses

CI でだけ実行し、成果物に配布もリンクもしないツール（例: `actionlint` 内蔵の shellcheck = GPL-3.0-or-later）は copyleft の衝突を起こさず、license allowlist にも加えない。 / A tool that only runs in CI and is neither distributed with nor linked into a conveyed artifact (e.g. shellcheck, GPL-3.0-or-later, bundled in `actionlint`) triggers no copyleft conflict and is not added to the license allowlist.

## 品質ゲート（CI必須） / Quality Gate (CI Required)

### ✅ PASS基準（pass^3: 3回連続成功必須） / PASS Criteria (pass^3: must pass 3 consecutive times)

- ✅ `pnpm audit` で High/Critical 脆弱性 0件 / Zero High/Critical vulnerabilities via `pnpm audit`
- ✅ 新規依存のライセンスが以下のポリシーに適合: / New dependency licenses comply with the following policy:
  - **許可（Permissive） / Allowed (Permissive)**: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, CC0-1.0, CC-BY-4.0, Unlicense, 0BSD
  - **許可（その他） / Allowed (Other)**: AGPL-3.0-only（自プロジェクト）, PostgreSQL, Python-2.0, BlueOak-1.0.0
  - **Copyleft互換（CI allowlistに含む） / Copyleft-compatible (included in CI allowlist)**: MPL-2.0（弱コピーレフト。DOMPurify, axe-core等で使用） / MPL-2.0 (weak copyleft; used by DOMPurify, axe-core, etc.)
  - **動的リンク例外 / Dynamic linking exception**: LGPL-3.0-or-later（ネイティブバインディング依存。Sharp/libvips等で使用） / LGPL-3.0-or-later (native binding deps; used by Sharp/libvips, etc.)
  - **個別レビュー済み（allowlist 外） / Individually reviewed (outside the allowlist)**: MIT-0（`@csstools/color-helpers`、`@csstools/css-syntax-patches-for-csstree`。MIT から帰属表示条項を除いた寛容ライセンスで AGPL-3.0-only と互換。package 単位で許可し allowlist には加えない） / MIT-0 (`@csstools/color-helpers`, `@csstools/css-syntax-patches-for-csstree`; a permissive license that is MIT without the notice clause and is compatible with AGPL-3.0-only; allowed per package and not added to the allowlist)
- ✅ DOMPurify のセキュリティテストが通過 / DOMPurify security tests pass

### ❌ FAIL基準 / FAIL Criteria

- ❌ High/Critical 脆弱性が1件でも存在 / Any High/Critical vulnerability exists
- ❌ 禁止ライセンスの依存を追加（GPL-2.0-only, GPL-3.0-only, SSPL, CC-BY-NC-\*, proprietary） / Adding dependencies with prohibited licenses
- ❌ セキュリティテストが失敗 / Security tests fail

### 自動検証（CI） / Automated Verification (CI)

以下はCI（`.github/workflows/ci.yml`）と同期した検証コマンドです。

The following verification commands are synced with CI (`.github/workflows/ci.yml`).

```bash
# 脆弱性スキャン / Vulnerability scan
pnpm audit --audit-level=high
if [ $? -ne 0 ]; then
  echo "❌ High/Critical 脆弱性検出"
  exit 1
fi

# ライセンスチェック / License check
# 公開 5 パッケージ (scripts/publish-targets.sh) の production closure を検査する / inspects the production closure of the 5 published packages
bash scripts/ci/check-published-license-closure.sh
if [ $? -ne 0 ]; then
  echo "❌ 許可されていないライセンス検出、または検査対象が空 / disallowed license, or empty closure"
  exit 1
fi
```

セキュリティ脆弱性（High/Critical）0件でないとマージ不可。
新規依存追加時はライセンス確認必須。
**license gate**: 実体は `scripts/ci/check-published-license-closure.sh`（公開 5 パッケージの production closure を検査し、closure が空・宣言した依存が無い・allowlist 外・解析不能のいずれでも失敗）。allowlist は script 内の `LICENSE_ALLOWLIST`。allowlist 外で許可するものは `scripts/ci/license-closure-eval.mjs` の `REVIEWED` に名前と license の完全一致で載せ、**先に法務レビューの decision を残す**。`LICENSE_ALLOWLIST` への `LGPL-3.0-or-later` の追加は禁止。仕組みの詳細は `

No merge allowed with any High/Critical vulnerabilities.
License verification is mandatory when adding new dependencies.
**License gate**: `scripts/ci/check-published-license-closure.sh` inspects the production closure of the 5 published packages and fails on an empty closure, a missing declared dependency, a license outside the allowlist, or an unreadable listing. The allowlist is `LICENSE_ALLOWLIST` in the script. Anything allowed outside it is listed in `REVIEWED` in `scripts/ci/license-closure-eval.mjs` by exact name and license, **after recording the legal review as a decision**. Adding `LGPL-3.0-or-later` to `LICENSE_ALLOWLIST` remains prohibited.

## エラーメッセージサニタイズ / Error Message Sanitization

- **Server-side log 規範 / Server-side log rule**: `sanitizeErrorMessage` は client response 専用。server-side log には raw message / error object を出す（適用すると root cause が隠蔽される）/ `sanitizeErrorMessage` is client-response only; server-side logs carry the raw message / error object (applying it hides the root cause). 経緯 / History: `
- **page.evaluate 規範 / page.evaluate rule**: Playwright `page.evaluate` の callback は argument-position の無名関数にし、named function を書かない（tsx keepNames の `__name` 注入で browser ReferenceError、`INV-PAGE-EVALUATE-NO-NAME-INJECTION-001`）/ Write the Playwright `page.evaluate` callback as an argument-position anonymous function, never a named function (tsx keepNames injects `__name` → browser ReferenceError). 詳細 / Details: ` §12

### sanitizeErrorMessage パターン / sanitizeErrorMessage Pattern

v0.2.0で `utils/sanitize-error.ts` に統一ユーティリティとして抽出。<!-- gen:sanitize-usage-count -->109<!-- /gen:sanitize-usage-count -->ファイル・<!-- gen:tool-count -->28<!-- /gen:tool-count -->ツールに適用（<!-- gen:sanitize-import-count -->101<!-- /gen:sanitize-import-count -->ファイルでインポート）。

Extracted as a unified utility in `utils/sanitize-error.ts` in v0.2.0. Applied to <!-- gen:sanitize-usage-count -->109<!-- /gen:sanitize-usage-count --> files and <!-- gen:tool-count -->28<!-- /gen:tool-count --> tools (<!-- gen:sanitize-import-count -->101<!-- /gen:sanitize-import-count --> files importing it).

エラーコードから汎用メッセージへ変換するヘルパー関数を使用し、内部構造の漏洩を防止する。

Use a helper function that maps error codes to generic messages, preventing internal structure leakage.

**✅ PASS基準 / PASS Criteria**:

- ✅ Prisma/SQLの内部構造（テーブル名、カラム名、SQL構文）をクライアントレスポンスに含めない / Do not include Prisma/SQL internals (table names, column names, SQL syntax) in client responses
- ✅ サーバーサイドログには `errorInstance.message` を記録（デバッグ用） / Log `errorInstance.message` on server side (for debugging)
- ✅ クライアントレスポンスには固定メッセージのみ返却 / Return only fixed messages in client responses

**❌ FAIL基準 / FAIL Criteria**:

- ❌ `error.message` をそのままクライアントに返却 / Returning raw `error.message` to client
- ❌ スタックトレースやDB構造がレスポンスに含まれる / Stack traces or DB structure included in response

```typescript
// ✅ 良い例 / Good example
function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: string }).code;
    if (code) {
      switch (code) {
        case "P2002":
          return "A record with this value already exists";
        case "P2025":
          return "Record not found";
        default:
          return "Database operation failed";
      }
    }
  }
  return "An internal error occurred";
}

// サーバーログ / Server log
logger.error("Operation failed", { error: errorInstance.message });
// クライアント / Client
return { error: sanitizeErrorMessage(error) };
```

※ 上記は簡略化した例です。詳細は `utils/sanitize-error.ts` を参照。
Note: The above is a simplified example. See `utils/sanitize-error.ts` for full implementation.

### Prisma の catch block / Prisma catch blocks

`$transaction` / `$executeRawUnsafe` / `createMany` などの catch でも、`result.errors[]` を含む client response には生の `error.message` を入れず、必ず `sanitizeErrorMessage(error)` を通す（Prisma のエラーは table 名・column 名を含みうる、CWE-209）。server-side log には raw message と `code` を出す。 / In Prisma catch blocks too, never put a raw `error.message` into a client response (including `result.errors[]`); route it through `sanitizeErrorMessage(error)` (CWE-209). Server-side logs carry the raw message and `code`.

## isDevelopment() ガード原則 / isDevelopment() Guard Principle

### エラーハンドリングでの使用禁止 / Prohibited in Error Handling

エラーハンドリングパス（catchブロック）で `isDevelopment()` ガードを使用しない。本番環境でエラーがサイレント吸収されるリスクを排除する。

Do not use `isDevelopment()` guards in error handling paths (catch blocks). Eliminate the risk of errors being silently absorbed in production.

**✅ PASS基準 / PASS Criteria**:

- ✅ catchブロック内のログは全環境で `logger.warn` / `logger.error` を出力 / Log `logger.warn` / `logger.error` in all environments within catch blocks
- ✅ 正常系のデバッグログ（verbose情報）は `isDevelopment()` ガード内で可 / Debug logs for normal flow (verbose info) may use `isDevelopment()` guard

**❌ FAIL基準 / FAIL Criteria**:

- ❌ catchブロック内で `if (isDevelopment())` によりログ出力を制限 / Restricting log output with `if (isDevelopment())` inside catch blocks
- ❌ 本番環境でエラーが無視される構造 / Structure where errors are ignored in production

```typescript
// ❌ 悪い例 / Bad example
catch (error) {
  if (isDevelopment()) {
    console.error('Failed:', error); // 本番で吸収される / Absorbed in production
  }
}

// ✅ 良い例 / Good example
catch (error) {
  logger.warn('Failed:', { error: (error as Error).message }); // 全環境で出力 / Output in all environments
}
```

## PII配慮ログ出力 / PII-Aware Logging

- profileId などの PII は、本番ログでは `truncateId()`（`src/utils/truncate-id.ts`）で切り詰める。全文を出してよいのは `isDevelopment()` ガード下の debug log だけ。 / Truncate PII such as profileId in production logs with `truncateId()`; full values only in debug logs under an `isDevelopment()` guard.
- **`audit_logs.target_id`**: 切り詰める長さは `AUDIT_LOG_CONSTANTS.TARGET_ID_TRUNCATE_LENGTH`（`src/services/audit-log.service.ts`）が正典。本番コードは `truncateAuditTargetId()` を使い、テストの期待値もこの定数から導く。`"embeddin..."` のような手書きの literal や `substring(0, 8)` は禁止（定数を変えたときに黙って古くなる）。SQL の LIKE prefix（`slice(0, LENGTH) + "%"`）も同じ定数を使う。 / The truncation length of `audit_logs.target_id` comes from `AUDIT_LOG_CONSTANTS.TARGET_ID_TRUNCATE_LENGTH`; production code uses `truncateAuditTargetId()` and tests derive the expected value from the constant. Hand-written literals are forbidden. SQL LIKE prefixes use the same constant.
- **`audit_logs.actor` / `action`**: `src/audit/audit-actions.ts` の定数（`AUDIT_ACTOR_*` / `AUDIT_ACTION_*`）か `getWorkerActorName(workerType)` を import して使う。本番コードにもテストにも literal を直接書かない。`system:embedding-backfill` のような prefix を template literal で組み立てることも禁止（`INV-AUDIT-EMIT-SSOT-IMPORT-001` が AST で検出）。docs とコードが食い違ったらコードが勝つ。 / `audit_logs.actor` / `action` values are imported from `src/audit/audit-actions.ts` or built with `getWorkerActorName(workerType)`; never hardcode or template-construct them in production code or tests (`INV-AUDIT-EMIT-SSOT-IMPORT-001`). Code wins over docs.

コード内のコメントが指す旧節名「Worker actor naming SSOT」「Canonical CWE-209 PII Protection Pattern」「truncateId()」の要点は本節にある。 / Code comments that cite the former sections "Worker actor naming SSOT", "Canonical CWE-209 PII Protection Pattern" and "truncateId()" are covered by this section.

根拠・コード例・cross-ref / Rationale, examples and cross-refs: `

## PII 対称 pending predicate / PII-Symmetric Pending Predicate

embedding backfill の pending 判定は、work 側が PII の data-minimisation（GDPR Art.5(1)(c)）のために embedding を作らない high-PII レコードを、pending 側でも同じ条件で除外する。非対称だと high-PII レコードが永久に pending に残り、page が `completed` にならない。predicate は SSOT 関数（例: `sectionVisualPendingExclusionPredicate`、`src/workers/phases/types.ts`）を使い、WHERE を inline で書かない。PII filter は固定の enum literal（`pii_risk_level = 'high'`）だけを参照し、入力値を文字列に埋め込まない。 / Pending predicates of the embedding backfill must exclude the same high-PII records the work side leaves un-embedded; otherwise those records stay pending forever. Use the SSOT predicate function, never an inline WHERE, and reference only fixed enum literals.

詳細 / Details: ADR-0018 Amendment (PR-C4)、`INV-SECTION-VISUAL-PII-EXCLUDED-TERMINAL-011`、`

## ベクトルデータ検証 / Vector Data Validation

### NaN/Infinity防御 / NaN/Infinity Defense

ベクトルデータ（embedding等）の入出力時に `NaN` や `Infinity` が混入すると、pgvectorクエリ失敗やサイレントな検索精度低下を引き起こす。数値配列を扱う箇所では検証を行うこと。

`NaN` or `Infinity` in vector data (embeddings, etc.) causes pgvector query failures or silent search quality degradation. Validate numeric arrays at input/output boundaries.

**✅ PASS基準 / PASS Criteria**:

- ✅ Embedding生成結果に `NaN`/`Infinity` が含まれないことを検証 / Verify embedding results contain no `NaN`/`Infinity`
- ✅ confidence等のスカラー値計算で `NaN`/`Infinity` を防御（`Math.min`/`Math.max`クランプ、除算前のゼロチェック等） / Defend against `NaN`/`Infinity` in scalar calculations (clamp with `Math.min`/`Math.max`, zero-division checks, etc.)

**❌ FAIL基準 / FAIL Criteria**:

- ❌ `NaN`/`Infinity` を含むベクトルをDBに保存 / Saving vectors containing `NaN`/`Infinity` to DB
- ❌ 除算結果を検証せずにそのまま使用 / Using division results without validation

```typescript
// ✅ 良い例 / Good example
const confidence = totalWeight > 0 ? weightedSum / totalWeight : 0;
const clampedScore = Math.max(0, Math.min(1, score));

// ✅ Embedding検証 / Embedding validation
if (embedding.some((v) => !Number.isFinite(v))) {
  throw new Error("Invalid embedding: contains NaN or Infinity");
}
```

## データセキュリティ / Data Security

- 環境変数で機密情報管理（.envファイル） / Manage secrets via environment variables (.env files)
- 本番ログに機密情報出力禁止 / No secrets in production logs
- RLS（Row Level Security）でデータ分離 / Data isolation via RLS (Row Level Security)
- **PostgreSQL 18.x + pgvector 0.8.x**使用 / Uses **PostgreSQL 18.x + pgvector 0.8.x**
- ポート設定: 26432（標準5432 + オフセット21000） / Port: 26432 (standard 5432 + offset 21000)

## 認証・認可 / Authentication & Authorization

- MCPサーバー専用構成（APIアクセスはMCPプロトコル経由のみ） / MCP server-only architecture (API access via MCP protocol only)

## URL/リソースフェッチ / URL/Resource Fetching

- SSRF対策: プライベートIP、メタデータサービスをブロック / SSRF prevention: block private IPs and metadata services
- ブラウザは必ず `launchChromium()`（`utils/launch-chromium.ts`）で起動する。全リクエスト（リダイレクトの各 hop・iframe・サブリソースを含む）が送信先検査プロキシ（`utils/egress-guard-proxy.ts`）を通り、解決後の IP が公開アドレスの場合だけ接続する。呼び出し元は proxy を指定しない（`INV-SEC-SSRF-EGRESS-GUARD-001`）/ Always start browsers with `launchChromium()`; every request, including each redirect hop, iframes and subresources, goes through the egress guard proxy, which connects only when the resolved IP is public. Callers never set a proxy (`INV-SEC-SSRF-EGRESS-GUARD-001`)
- `launchChromium()` は全ブラウザを Chromium の sandbox を有効にして起動する（`chromiumSandbox: true`）。呼び出し元は切れず（`chromiumSandbox: false` と `--no-sandbox` などは 1 つのダッシュの形も含めて拒否）、sandbox を起動できない host は固定文言のエラーで失敗する。切れるのは operator の環境変数 `REFTRIX_CHROMIUM_SANDBOX=false`（`false`（大文字小文字・前後の空白は無視） のときだけ、起動のたびに warn）だけ（ADR-0058、`INV-SEC-CHROMIUM-SANDBOX-003`） / `launchChromium()` starts every browser with the Chromium sandbox on (`chromiumSandbox: true`); callers cannot turn it off (`chromiumSandbox: false` and `--no-sandbox` etc., single-dash forms included, are refused) and a host that cannot start it fails with a fixed-message error; only the operator's `REFTRIX_CHROMIUM_SANDBOX=false` (`false` (case and surrounding spaces ignored), warns on every launch) turns it off (ADR-0058, `INV-SEC-CHROMIUM-SANDBOX-003`)
- sandbox が必ず掛かるのは renderer。GPU process が sandbox される（Seccomp 2）のは hardware GL のとき・WebGL を使わないブラウザ・`REFTRIX_REQUIRE_GPU_SANDBOX=true` のときだけで、GPU のない host では WebGL を使うブラウザの GPU process は SwiftShader で動き sandbox されない（Seccomp 0、ADR-0058 Amendment 6）。運用者の opt-in `REFTRIX_SOFTWARE_WEBGL=off` は、hardware の WebGL が使えない host で WebGL を切ることで、共有の取り込みブラウザの GPU process をどの host でも sandbox する（ADR-0058 Amendment 7）/ The sandbox always covers the renderer; the GPU process is sandboxed (Seccomp 2) only under hardware GL, in the WebGL-free browsers and under `REFTRIX_REQUIRE_GPU_SANDBOX=true`; on a GPU-less host the GPU process of the browsers that use WebGL runs SwiftShader unsandboxed (Seccomp 0, ADR-0058 Amendment 6); the operator opt-in `REFTRIX_SOFTWARE_WEBGL=off` keeps the shared ingest browser's GPU process sandboxed on every host by turning WebGL off where hardware WebGL is unavailable (ADR-0058 Amendment 7)
- ページ由来の URL を Node から取得するときは `@reftrixmcp/core` の `safeFetch`（リダイレクトを手動で追従し、各 hop の名前解決後の全アドレスを検査）か、hop ごとの `checkEgressHost` を使う。素の `fetch(url, { redirect: "follow" })` は使わない（ADR-0054）/ Node fetches of page-derived URLs use `safeFetch` from `@reftrixmcp/core` (manual redirects; every resolved address of every hop checked) or `checkEgressHost` per hop; never a bare `fetch(url, { redirect: "follow" })` (ADR-0054)
- HTMLサニタイズ必須 / HTML sanitization required
- タイムアウト設定必須（デフォルト30秒） / Timeout required (default 30s)

## SQLインジェクション対策 / SQL Injection Prevention

- Prisma ORM使用（パラメータ化クエリ） / Use Prisma ORM (parameterized queries)
- Raw SQL使用時は必ずパラメータバインド / Always use parameter binding with raw SQL
- UUIDv7バリデーション必須 / UUIDv7 validation required
