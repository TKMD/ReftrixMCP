# テスト要件 / Testing Requirements

## 評価メトリクス / Evaluation Metrics

| メトリクス / Metric | 定義 / Definition                                                       | 目標 / Target | 評価方法 / Evaluation Method |
| ------------------- | ----------------------------------------------------------------------- | ------------- | ---------------------------- |
| `pass@1`            | 初回試行で成功 / Pass on first attempt                                  | ≥ 85%         | 自動（Vitest + CI）          |
| `pass^3`            | 3回連続成功（一貫性必須） / 3 consecutive passes (consistency required) | ≥ 70%         | 自動（Vitest + CI）          |
| Statement Coverage  | ステートメントカバレッジ                                                | > 80%         | 自動（Vitest --coverage）    |
| Branch Coverage     | 分岐カバレッジ                                                          | > 70%         | 自動（Vitest --coverage）    |
| Function Coverage   | 関数カバレッジ                                                          | > 85%         | 自動（Vitest --coverage）    |
| E2E Success Rate    | E2Eテスト成功率                                                         | 100%          | 自動（Playwright + CI）      |

## TDD必須 / TDD Required

### ✅ PASS基準（pass^3: 3回連続成功必須） / PASS Criteria (pass^3: 3 consecutive passes required)

1. **Red**: 失敗するテストを先に書く / Write a failing test first
   - ✅ テストファイルのコミットタイムスタンプが実装ファイルより古い / Test file commit timestamp is older than implementation file
   - ✅ テストが最初は失敗することを確認（CIログで検証） / Confirm test initially fails (verified via CI logs)
2. **Green**: テストを通す最小限のコード / Write minimal code to pass the test
   - ✅ すべてのテストが通過（`pnpm test` で 0 failed） / All tests pass (`pnpm test` with 0 failed)
3. **Refactor**: コードを改善 / Improve the code
   - ✅ リファクタリング後もテストが通過（回帰なし） / Tests still pass after refactoring (no regression)
   - ✅ カバレッジが維持または向上 / Coverage maintained or improved

### ❌ FAIL基準 / FAIL Criteria

- ❌ 実装コードが先にコミットされている（TDDサイクル違反） / Implementation code committed before tests (TDD cycle violation)
- ❌ テストが1つでもfailed状態でマージ / Merging with any failed test
- ❌ テストファイルが存在しない実装コード / Implementation code without test files
- ❌ リファクタリングでテストが壊れた（回帰） / Tests broken by refactoring (regression)

### TDD検証方法 / TDD Verification

**自動検証（Git履歴） / Automated Verification (Git History)**:

```bash
# テストファイルが実装ファイルより先にコミットされていることを確認
git log --follow --format="%H %ai" -- tests/search.test.ts
git log --follow --format="%H %ai" -- src/search.ts
```

テストなしのコードはマージ不可。 / Code without tests cannot be merged.

## Test Isolation 規約 / Test Isolation Standards

- **1 test = 1 mock cycle**: 各 `it()` は独立した `beforeEach` で新しい mock を受け取る。1 つの test に複数の mock cycle（`dispose → re-init`、`setup → reset → reload` など）を入れず、`it()` を分ける。 / Each `it()` gets a fresh mock from its own `beforeEach`; split a test that needs two mock cycles into separate `it()` blocks.
- **file 単位で mock が 1 種類なら `vi.mock` + `vi.hoisted`**: `vi.doMock` は hoist されず、同じ file の test 間で timing race を起こす（`1 test = 1 mock cycle` だけでは消えない）。mock あり・なしの describe を同じ file に置かず、file を分ける。factory が参照する mock state は `vi.hoisted(() => ({ ... }))` で作る（hoist されない変数を参照すると TDZ error）。 / When a file has one mock semantic, use file-level `vi.mock` + `vi.hoisted`; `vi.doMock` is not hoisted and races between tests in the same file. Do not co-locate mocked and non-mocked describe blocks; split the file.
- **`vi.doMock` を使うなら** `beforeEach` の先頭で `vi.resetModules()` を呼ぶ（`afterEach` では最初の test を救えない）。 / If `vi.doMock` is used, call `vi.resetModules()` at the head of `beforeEach`.
- **禁止 / Forbidden**: `.skip()` / `.todo()` で flaky test を隠す、`retry: N` で構造的な不具合を隠す、test 本体で `vi.doMock` を呼び直して mock leak を塞ぐ。 / Hiding flaky tests with `.skip()` / `.todo()`, masking structural bugs with `retry: N`, re-calling `vi.doMock` inside test bodies.
- **host の RAM に依存する閾値**: `os.totalmem()` から決まる閾値（`MEMORY_DEGRADATION_THRESHOLD_MB` など）を読む test で絶対値の rss を mock すると、RAM の小さい CI runner だけで結果が変わる。pressure gate を固定の閾値で stub する。 / A test that mocks an absolute rss while reading a threshold derived from `os.totalmem()` flakes only on small CI runners; stub the pressure gate with fixed thresholds.
- **確認 / Check**: mock を含む重要な directory は、file 単独と directory 全体の両方を 10 回連続で通す。turbo 経由なら毎回 `--force` を付ける（cache の再生は実行ではない）。 / For a directory with critical mocks, pass each file alone and the whole directory 10 times in a row; with turbo add `--force` every time.

コード内のコメントが指す旧 §1〜§7 の要点は本節にある。 / Code comments citing the former §1–§7 are covered by this section.

- 根拠・コード例・参照実装 / Rationale, examples and reference implementations: `
- test-infra の L の経緯 / History of test-infra L findings: `

## カバレッジ目標 / Coverage Targets

| 指標 / Indicator           | 目標 / Target                         |
| -------------------------- | ------------------------------------- |
| ステートメント / Statement | > 80%                                 |
| ブランチ / Branch          | > 70%                                 |
| 関数 / Function            | > 85%                                 |
| E2E                        | 主要フロー100% / All major flows 100% |

## テストフレームワーク / Test Frameworks

| 種別 / Type      | ツール / Tool | バージョン / Version               |
| ---------------- | ------------- | ---------------------------------- |
| Unit/Integration | Vitest        | 4.x（全パッケージ / all packages） |
| E2E              | Playwright    | 1.64.1                             |

## Vitest設定 / Vitest Configuration

メモリ枯渇防止のため最大3ワーカー:

Max 3 workers to prevent memory exhaustion:

```bash
pnpm test --maxWorkers=3
```

### vitest.config.mts推奨設定 / Recommended vitest.config.mts

```typescript
import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    pool: "forks",
    maxWorkers: 3, // 各ワーカー約3.5GB消費 / ~3.5GB per worker
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules", "dist"],
    // テスト環境変数設定 / Test environment variables
    env: {
      NODE_ENV: "test",
      MCP_SKIP_RATE_LIMIT: "true",
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html", "lcov"],
      include: ["src/**/*.ts"],
      exclude: ["node_modules/", "dist/", "tests/", "**/*.test.ts", "**/*.config.ts"],
      thresholds: {
        statements: 80,
        branches: 70,
        functions: 85,
        lines: 80,
      },
    },
    // タイムアウト設定 / Timeout configuration
    // Video Mode / Lighthouse 統合テストは60秒必要 / Video Mode / Lighthouse integration tests need 60s
    testTimeout: 60000,
    hookTimeout: 60000,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
});
```

## E2Eテスト（Playwright） / E2E Tests (Playwright)

### ✅ PASS基準（pass@1: 初回成功率 100%） / PASS Criteria (pass@1: 100% first-attempt success rate)

**必須要件 / Required**:

- ✅ Playwright + Chromium使用 / Use Playwright + Chromium
- ✅ スクリーンショット撮影・目視確認 / Screenshot capture and visual verification
- ✅ 保存先: Playwrightの設定に従う（デフォルト: `test-results/`） / Save location follows Playwright config (default: `test-results/`)
- ✅ すべてのE2Eテストが通過（0 failed） / All E2E tests pass (0 failed)

**主要フロー（E2E 100%必須） / Major Flows (E2E 100% required)**:

**MCPサーバー向け / For MCP Server**:

1. ✅ MCPツール実行（layout.ingest, motion.detect, quality.evaluate） / MCP tool execution
2. ✅ Embedding生成・ベクトル検索 / Embedding generation and vector search
3. ✅ HTMLサニタイゼーション・SSRF対策 / HTML sanitization and SSRF protection
4. ✅ エラーハンドリング（無効入力、タイムアウト） / Error handling (invalid input, timeout)

5. ✅ ページ表示・ナビゲーション / Page rendering and navigation
6. ✅ アクセシビリティ検証（WCAG 2.1 AA） / Accessibility verification (WCAG 2.1 AA)
7. ✅ レスポンシブデザイン確認 / Responsive design verification
8. ✅ エラーページ表示 / Error page display

### ❌ FAIL基準 / FAIL Criteria

- ❌ 主要フローのいずれかが通過しない / Any major flow fails
- ❌ スクリーンショットが保存されていない / Screenshots not saved
- ❌ Playwrightの代わりにPuppeteerを使用 / Using Puppeteer instead of Playwright
- ❌ テストが環境依存で不安定（flaky） / Tests are environment-dependent and flaky

### 環境設計（重要） / Environment Design (Important)

**各試行が清潔な環境から開始 / Each trial starts from a clean environment**:

```typescript
// ✅ 良い例: 各テストで独立した状態
test.beforeEach(async ({ page, context }) => {
  // ローカルストレージ・Cookie・キャッシュをクリア
  await context.clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.goto("http://localhost:YOUR_APP_PORT");
});

// ❌ 悪い例: 状態が残る
test("test 1", async ({ page }) => {
  await page.fill("#input", "value1");
  // 次のテストに状態が漏れる可能性
});
```

**テスト対象 / Test Targets**:

- 新規ページ作成時 / When creating new pages
- UIコンポーネントの重要な変更 / Significant UI component changes
- ユーザーフロー / User flows
- フォーム送信・バリデーション / Form submission and validation

### フレームキャプチャ（アニメーション検証） / Frame Capture (Animation Verification)

**デフォルト設定**: 15px/frame、30fps等価、PNG出力

**詳細仕様**: [references/testing-frame-analysis.md](./references/testing-frame-analysis.md)

## テストコマンド / Test Commands

```bash
pnpm test                          # 全テスト（Vitest）
pnpm test:watch                    # ウォッチモード
pnpm test:coverage                 # カバレッジ
pnpm --filter @reftrixmcp/mcp-server test:e2e             # E2Eテスト（CI） / E2E tests (CI)
pnpm --filter @reftrixmcp/mcp-server test:e2e:playwright  # E2Eテスト（ローカルPlaywright） / E2E tests (local Playwright)
```

## 品質ゲート（CI必須） / Quality Gates (CI Required)

- テストカバレッジ 80%以上 / Test coverage above 80%
- E2Eテスト 100%パス / E2E tests 100% pass
- ESLintエラー 0件 / ESLint errors: 0
- TypeScriptエラー 0件 / TypeScript errors: 0
- フォーマット準拠 / Format compliance: `pnpm format:check`
- セキュリティ脆弱性（High/Critical）0件 / Security vulnerabilities (High/Critical): 0

## lint/typecheckの実行 / Running lint/typecheck

タスク完了時は必ず `pnpm lint`、`pnpm typecheck`、`pnpm format:check` を実行してコードの正確性を確認する。

Always run `pnpm lint`, `pnpm typecheck`, `pnpm format:check` upon task completion to verify code correctness.

**test ファイルの ratchet / Test-file ratchet**: `pnpm lint` は最後に `pnpm verify:test-gate`（test の tsc / eslint error を file × code 単位で `scripts/ci/test-gate-baseline.json` に固定）を実行する。rebase 後は再実行し、自分の変更で増えた分は直す。rebase が原因のずれ（他の PR の merge で増減）は rebase commit で baseline を更新する。上限を上げるための更新はしない。/ `pnpm lint` ends with `pnpm verify:test-gate` (test tsc / eslint errors pinned per file and per code in `scripts/ci/test-gate-baseline.json`). After a rebase re-run it: increases from your own change are fixed; drift caused by the rebase is updated in the rebase commit; never raise the baseline.

---

## Standing Regression Suite / 常設 regression suite (最重要 / CRITICAL)

Reftrix は critical なドメインに常設 regression suite を持つ。新しい変更が既存の不変条件（INV-\*）を壊していないことを確かめるもので、失敗は **P0 incident** として扱い、merge しない。 / Reftrix keeps a standing regression suite for its critical domains. It checks that a change does not break existing invariants (INV-\*); a failure is a **P0 incident** and blocks the merge.

### ドメイン / Domains

配置は `apps/mcp-server/tests/regression/standing/<domain>/`。 / Tests live under `apps/mcp-server/tests/regression/standing/<domain>/`.

- **large-page**（代表 `INV-PAGE-QUEUE-001`、owner: pipeline-engineer + capture-embedding-engineer）: 100 parts を超えるページが backfill worker 経由で終端状態（completed / failed / skipped\_\*）に達する。Phase 5 の fork 分離、子プロセスの RSS 閾値、stall recovery、Pre-Return Pause、Embedding backfill Queue。 / Pages over 100 parts reach a terminal state through the backfill worker; Phase 5 fork isolation, child RSS thresholds, stall recovery, Pre-Return Pause, the embedding backfill queue.
- **gdpr-delete**（代表 `INV-DATA-DELETE-002`、owner: pipeline-engineer + legal-compliance-counsel）: `data.delete` 後の screenshot / blob / pgvector / audit_logs の残り方が定義どおり。GDPR Art.17 の同期削除、Art.30 の audit_logs 記録、Screenshot の保持期限（ADR-0041 Amendment 3 / 5、`INV-SCREENSHOT-RETENTION-001` / `-002`）。 / What remains after `data.delete` matches the contract; Art.17 synchronous erasure, Art.30 audit records, screenshot retention.
- **worker-lifecycle**（代表 `INV-WORKER-LOCK-003`、owner: pipeline-engineer）: WorkerSupervisor の再起動、Pre-Return Pause、Redis dual-run lock（`WorkerActiveLockService`）、IPC 境界の Zod 再検証、heartbeat、3-phase shutdown、進捗 watchdog。 / Supervisor restarts, Pre-Return Pause, the Redis dual-run lock, Zod re-validation at the IPC boundary, heartbeat, 3-phase shutdown, the progress watchdog.
- **schema-enum-sync**（代表 `INV-SCHEMA-ENUM-004`、owner: backend-api-developer + platform-engineer）: Prisma schema ↔ TypeScript ↔ Zod ↔ MCP tool spec の enum 値が完全に一致する。 / Enum values match exactly across Prisma, TypeScript, Zod and the MCP tool spec.
- **embedding-integrity**（`INV-EMBEDDING-INTEGRITY-*`）: embedding の書き込みと状態の整合。上の 4 ドメインと同じ扱いで同じ suite に入る。 / Embedding write and status parity; runs in the same suite under the same rules.

### 運用ルール / Operational rules

- 上のドメインに関わる変更は、該当 domain の standing test の追加・更新を**同じ PR に含める**。 / A change in one of these domains includes the standing-test change in the same PR.
- standing test は必ず失敗しうる実行可能なテストにする。`.skip` / `.todo` / `describe.skip` は禁止。失敗したら原因を直すか、ADR を書いて INV-\* を改訂する。 / Standing tests are executable and can fail; `.skip` / `.todo` / `describe.skip` are forbidden. On a failure fix the cause or revise the INV-\* with an ADR.
- 各 standing test は 1 つ以上の INV-\* に対応し、test 内のコメントで明示する（例: `// INV-PAGE-QUEUE-001`）。 / Each standing test maps to at least one INV-\*, named in a comment in the test.
- standing suite は `pnpm test` には含まれない（`vitest.regression-standing.config.ts` で別に走る）。該当する変更では gate に加えて実行する。CI では regression-standing の job が実行する。 / The suite is not part of `pnpm test`; run it in addition to the gate for relevant changes. In CI the regression-standing job runs it.

```bash
# 全ドメイン / all domains
pnpm test:regression:standing

# ドメインを絞る / one domain
pnpm --filter @reftrixmcp/mcp-server exec vitest run --config vitest.regression-standing.config.ts tests/regression/standing/large-page
```

背景 / Background: ADR-0016（standing regression suite）、ADR-0007（large-page）、ADR-0011（worker-lifecycle）。

---

## 真実の源泉 / Source of Truth (for Tests)

**テストはコード化された契約と同列に正典 (T1 Canonical)**。docs と矛盾した時はテストが勝つ。テスト自体を stale なドキュメントに合わせて書き換えることは禁止。

**Tests are T1 Canonical source of truth**, alongside coded contracts. When docs contradict tests, tests win. Never rewrite tests to match stale docs.

詳細は `CLAUDE.md` の "真実の源泉 / Source of Truth Hierarchy" セクション参照。
