# トラブルシューティングガイド / Troubleshooting Guide

**Version**: 0.5.0
**Last Updated**: 2026-04-29

---

## 1. 概要 / Overview

このガイドでは、Reftrixを使用する際によく発生する問題とその解決方法を説明します。

This guide explains common problems that occur when using Reftrix and their solutions.

```mermaid
flowchart TD
    A[問題発生 / Problem Occurs] --> B{問題の種類 / Problem Type}
    B -->|接続 / Connection| C[接続の問題 / Connection Issues]
    B -->|検索 / Search| D[検索の問題 / Search Issues]
    B -->|変換 / Conversion| E[変換の問題 / Conversion Issues]
    B -->|MCP| F[MCPの問題 / MCP Issues]
    B -->|Narrative検索| D2[Narrative検索の問題 / Narrative Search Issues]
    B -->|フレーム分析 / Frame Analysis| D3[フレーム画像分析の問題 / Frame Analysis Issues]
    B -->|バックアップ / Backup| D4[バックアップの問題 / Backup Issues]
    B -->|OOM / メモリ| D5[Ollama Vision OOM / Apple Silicon]
    B -->|その他 / Other| G[その他の問題 / Other Issues]

    C --> H[解決策を試す / Try Solution]
    D --> H
    D2 --> H
    D3 --> H
    D4 --> H
    D5 --> H
    E --> H
    F --> H
    G --> H

    H --> I{解決? / Resolved?}
    I -->|Yes| J[完了 / Done]
    I -->|No| K[サポートに連絡 / Contact Support]
```

---

## 2. 接続の問題 / Connection Issues

### 2.1 MCPサーバーに接続できない / Cannot Connect to MCP Server

**症状 / Symptoms:**

```
Error: Connection refused
または / or
Claude: 「layout.searchというツールが見つかりません」/ "Cannot find tool layout.search"
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                      | 解決策 / Solution                                                                  |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| MCPサーバーがビルドされていない / MCP server not built            | `pnpm build` を実行 / Run `pnpm build`                                             |
| Claude Desktopが再起動されていない / Claude Desktop not restarted | Claude Desktopを完全に再起動 / Fully restart Claude Desktop                        |
| 設定ファイルのパスが誤っている / Config file path is wrong        | claude_desktop_config.jsonのパスを確認 / Verify path in claude_desktop_config.json |

**確認コマンド / Verification Commands:**

```bash
# MCPサーバーを直接実行してエラーを確認 / Run MCP server directly to check errors
node /absolute/path/to/apps/mcp-server/dist/index.js

# データベース接続確認（ポート: 26432）/ Verify database connection (port: 26432)
# パスワード入力を求められます。PGPASSWORDで省略可能 / Password will be prompted. Use PGPASSWORD to skip
PGPASSWORD=<your_password> psql -h localhost -p 26432 -U reftrix -d reftrix

# Redisポート確認（ポート: 27379）/ Verify Redis port (port: 27379)
redis-cli -p 27379 ping
```

---

### 2.2 データベースに接続できない / Cannot Connect to Database

**症状 / Symptoms:**

```
Error: P1001: Can't reach database server at `localhost:26432`
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                             | 解決策 / Solution                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| PostgreSQLが停止 / PostgreSQL is stopped | PostgreSQLを起動 / Start PostgreSQL                                     |
| ポートが異なる / Wrong port              | DATABASE_URLのポートを確認（26432）/ Check port in DATABASE_URL (26432) |
| 認証エラー / Authentication error        | ユーザー名・パスワードを確認 / Verify username and password             |

**確認コマンド / Verification Commands:**

```bash
# PostgreSQLの状態確認 / Check PostgreSQL status
sudo systemctl status postgresql

# PostgreSQL起動 / Start PostgreSQL
sudo systemctl start postgresql

# 接続テスト / Connection test
PGPASSWORD=<your_password> psql -h localhost -p 26432 -U reftrix -d reftrix

# 環境変数確認 / Check environment variables
echo $DATABASE_URL
```

---

### 2.3 データベースマイグレーションが失敗する / Database Migration Fails

**症状 / Symptoms:**

```
Error: Environment variable not found: DATABASE_URL
または / or
Error: P1001: Can't reach database server at `localhost:26432`
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                                  | 解決策 / Solution                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/database/.env` が存在しない / `packages/database/.env` does not exist                                               | `cp .env.local packages/database/.env` を実行 / Run `cp .env.local packages/database/.env`                                                              |
| PostgreSQLがまだ起動完了していない / PostgreSQL not yet ready                                                                 | `docker compose -f docker/docker-compose.yml exec postgres pg_isready -U reftrix -d reftrix` で確認 / Verify with this command                          |
| `.env.local` のみ作成して `packages/database/.env` を作成していない / Only created `.env.local`, not `packages/database/.env` | Prisma CLIは `.env.local` を読めません。`packages/database/.env` が必須です / Prisma CLI cannot read `.env.local`. `packages/database/.env` is required |

> **重要 / Important**: Prisma CLI（`pnpm db:migrate`、`pnpm db:seed`、`pnpm db:studio`）はワークスペースルートの `.env.local` を参照しません。`packages/database/.env` に `DATABASE_URL` が設定されている必要があります。
>
> **Important**: Prisma CLI (`pnpm db:migrate`, `pnpm db:seed`, `pnpm db:studio`) does not read `.env.local` from the workspace root. `DATABASE_URL` must be set in `packages/database/.env`.

---

### 2.4 マイグレーション適用エラー（P3018） / Migration Apply Error (P3018)

**症状 / Symptoms:**

```
Error: P3018
A migration failed to apply.
Database error code: 42601
ERROR: column "search_vector" of relation "..." is a generated column
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                                                   | 解決策 / Solution                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 以前の `prisma migrate dev` 実行で壊れたマイグレーションが生成された / A broken migration was generated by a previous `prisma migrate dev` run | 壊れたマイグレーションを削除 / Delete the broken migration |

**解決手順 / Resolution Steps:**

```bash
# 1. 壊れたマイグレーションを特定・削除（タイムスタンプ名のディレクトリ）
# Identify and delete the broken migration (directory with timestamp name)
ls packages/database/prisma/migrations/
# 意図しないマイグレーション（例: 20260227153328）を削除
# Delete unintended migrations (e.g., 20260227153328)
rm -rf packages/database/prisma/migrations/<timestamp>

# 2. DBをリセットして再実行 / Reset DB and re-run
docker compose -f docker/docker-compose.yml down -v
pnpm docker:up
# pg_isready で接続確認後 / After confirming connection with pg_isready
pnpm db:migrate
pnpm db:seed
```

> **補足 / Note**: このエラーは `prisma migrate dev`（スキーマ差分から新しいマイグレーションを生成するコマンド）が自動生成した壊れたマイグレーションファイルが原因です。`pnpm db:migrate` は `prisma migrate deploy`（既存マイグレーションの適用のみ）を使用するため、通常は発生しません。
>
> This error is caused by broken migration files auto-generated by `prisma migrate dev` (a command that generates new migrations from schema diffs). `pnpm db:migrate` uses `prisma migrate deploy` (applies existing migrations only), so this normally does not occur.

---

### 2.5 データベース認証エラー（P1000） / Database Authentication Error (P1000)

**症状 / Symptoms:**

```
Error: P1000: Authentication failed against database server
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                                               | 解決策 / Solution                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Dockerボリュームが別パスワードで初期化済み / Docker volume initialized with a different password                                           | Dockerボリュームを削除して再作成 / Delete and recreate Docker volume |
| `.env.local` のパスワードと Docker の `POSTGRES_PASSWORD` が不一致 / Password mismatch between `.env.local` and Docker `POSTGRES_PASSWORD` | パスワードを統一 / Align passwords                                   |

> **重要 / Important**: `docker-compose.yml` の `POSTGRES_PASSWORD` は**初回のボリューム作成時のみ**有効です。既存のDockerボリューム（`reftrix_postgres_data`）がある場合、パスワードを変更しても反映されません。
>
> **Important**: `POSTGRES_PASSWORD` in `docker-compose.yml` is only applied during **initial volume creation**. If an existing Docker volume (`reftrix_postgres_data`) exists, password changes will NOT take effect.

**解決手順 / Resolution Steps:**

```bash
# 1. コンテナとボリュームを一括削除（-v でボリュームも削除）
# Remove containers and volumes (-v removes volumes too)
docker compose -f docker/docker-compose.yml down -v

# 2. コンテナを再起動（ボリュームが再作成される）/ Restart containers (volume will be recreated)
pnpm docker:up

# 3. PostgreSQLの起動完了を待機 / Wait for PostgreSQL to be ready
docker compose -f docker/docker-compose.yml exec postgres pg_isready -U reftrix -d reftrix

# 4. マイグレーションを再実行 / Re-run migrations
pnpm db:migrate
```

---

### 2.6 バックアップ・リストアの認証失敗 / Backup/Restore Authentication Failure

**症状 / Symptoms:**

```
pg_dump: error: connection to server at "postgres" (172.x.x.x), port 5432 failed:
  FATAL: password authentication failed for user "reftrix"
```

または / or

```
エラー: PostgreSQL 認証に失敗しました (ホスト: postgres, ユーザー: reftrix)
Error: PostgreSQL authentication failed (host: postgres, user: reftrix)
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                                                                          | 解決策 / Solution                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env.local` の `POSTGRES_PASSWORD` が Docker Compose に読み込まれていない / `POSTGRES_PASSWORD` in `.env.local` not loaded by Docker Compose                         | `docker-compose.yml` が `env_file` 2段階読み込みを使用しているか確認 / Verify `docker-compose.yml` uses `env_file` two-stage loading                                       |
| `environment` ブロックで `POSTGRES_PASSWORD` を定義してしまい `env_file` の値を上書き / `POSTGRES_PASSWORD` defined in `environment` block overrides `env_file` value | `environment` ブロックから `POSTGRES_PASSWORD` を削除し、`env_file` からの読み込みに任せる / Remove `POSTGRES_PASSWORD` from `environment` block, let `env_file` handle it |
| `.env.local` が存在しないため `.env.example` のデフォルト値が使われている / `.env.local` doesn't exist so `.env.example` default value is used                        | `.env.local` を作成して正しい `POSTGRES_PASSWORD` を設定 / Create `.env.local` and set the correct `POSTGRES_PASSWORD`                                                     |
| Dockerボリュームが別のパスワードで初期化済み / Docker volume initialized with a different password                                                                    | ボリュームを削除して再作成（セクション2.5参照）/ Delete and recreate volume (see section 2.5)                                                                              |

> **仕組み / How it works**: Docker Composeは `.env` ファイルのみデフォルトで読み込み、`.env.local` は読みません。Reftrixでは `env_file` ディレクティブで `.env.example`（デフォルト値）→ `.env.local`（ユーザー設定）の2段階読み込みを実現しています。
>
> Docker Compose only reads `.env` by default and does NOT read `.env.local`. Reftrix uses the `env_file` directive to implement two-stage loading: `.env.example` (defaults) → `.env.local` (user overrides).

**確認手順 / Verification Steps:**

```bash
# 1. docker-compose.yml の env_file 設定を確認 / Check env_file config in docker-compose.yml
grep -A 5 "env_file" docker/docker-compose.yml

# 2. .env.local に POSTGRES_PASSWORD が設定されているか確認 / Check POSTGRES_PASSWORD in .env.local
grep POSTGRES_PASSWORD .env.local

# 3. コンテナを再起動して認証テスト / Restart containers and test auth
docker compose -f docker/docker-compose.yml down
docker compose -f docker/docker-compose.yml up -d
docker compose -f docker/docker-compose.yml exec postgres pg_isready -U reftrix -d reftrix

# 4. 認証テスト（実際にクエリを実行）/ Auth test (run an actual query)
PGPASSWORD=<your_password> psql -h localhost -p 26432 -U reftrix -d reftrix -c "SELECT 1"
```

> **補足 / Note**: `pg_isready` は接続性のみ検証し、認証は検証しません。認証の確認には `psql -c "SELECT 1"` を実行してください。バックアップ/リストアスクリプトはこの両方の事前チェックを自動的に行います。
>
> `pg_isready` only checks connectivity, not authentication. Use `psql -c "SELECT 1"` to verify auth. The backup/restore scripts automatically perform both pre-flight checks.

---

### 2.7 ネイティブビルドスクリプトのエラー / Native Build Script Errors

**症状 / Symptoms:**

```
 WARN  The following packages have build scripts that are not authorized...
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                                      | 解決策 / Solution                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `.npmrc` が存在しない、または `onlyBuiltDependencies` が未設定 / `.npmrc` is missing or `onlyBuiltDependencies` is not configured | `.npmrc` に `onlyBuiltDependencies` が設定されていることを確認 / Verify `.npmrc` has `onlyBuiltDependencies` configured |

> **説明 / Explanation**: ReftrixMCPでは `.npmrc` に `onlyBuiltDependencies` を設定しており、`@prisma/client`、`prisma`、`sharp`、`esbuild` のビルドスクリプトが自動的に許可されます。`pnpm approve-builds` は不要です。この設定が正しくない場合は、リポジトリの `.npmrc` ファイルを確認してください。
>
> ReftrixMCP configures `onlyBuiltDependencies` in `.npmrc`, which automatically allows build scripts for `@prisma/client`, `prisma`, `sharp`, and `esbuild`. `pnpm approve-builds` is not needed. If this setting is incorrect, check the `.npmrc` file in the repository.

---

### 2.8 タイムアウトエラー / Timeout Errors

**症状 / Symptoms:**

```
Error: Request timeout
または / or
Error: ETIMEDOUT
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                    | 解決策 / Solution                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| サーバー負荷が高い / Server load is high                                                        | しばらく待ってから再試行 / Wait and retry                                                                                                |
| 大量データ処理中 / Processing large data                                                        | limitを減らして再試行 / Reduce limit and retry                                                                                           |
| ネットワーク問題 / Network issues                                                               | ネットワーク接続を確認 / Check network connection                                                                                        |
| CPU-only環境でスクロールVision分析がタイムアウト / Scroll Vision analysis times out on CPU-only | v0.1.2で修正済み。CPU環境では自動的にタイムアウトが延長されます / Fixed in v0.1.2. Timeout is automatically extended on CPU environments |

---

### 2.9 ブラウザが未取得（固定文言） / Browser Not Installed (Fixed Message)

**症状 / Symptoms:**

```
Browser for page crawling is not installed. Run: npx playwright@1.64.1 install chromium
```

**原因と解決策 / Cause and Solution:**

ページ取得に使う Chromium がこの環境に無い場合、`layout.ingest` は内部 path を含まない上記の固定文言を返します。`page.analyze`（同期実行）の文言は固定文言で始まり、末尾に ` (after N attempt(s))` が付くことがあります。表示された `npx playwright@<版> install chromium` をそのまま実行してください（版が固定されているため、実行ディレクトリは問いません）。元のエラー本文はサーバー側ログに残ります。`PLAYWRIGHT_BROWSERS_PATH` を変えている場合は、MCP サーバーと同じ値を設定した状態で install してください。共有の取り込みブラウザは full 版の Chromium を必要とするため、`--only-shell` で headless shell だけを入れた環境でもこの文言になります（その場合は `--only-shell` なしで入れ直してください。headless shell に黙って切り替えることはありません）。headless shell で運用する意図があるときだけ、環境変数 `REFTRIX_SHARED_BROWSER_BUILD=headless-shell`（worker の環境と MCP クライアントの `env` の両方、再起動が要る。値は `full` か `headless-shell` で大文字小文字・前後の空白は無視、それ以外は警告して full のまま）を設定します。この場合、共有ブラウザのネットワーク処理の sandbox は無効になり、起動のたびに警告が出ます。

When the Chromium used for page crawling is not available in this environment, `layout.ingest` returns the fixed message above, with no internal path. For `page.analyze` (synchronous run) the message starts with the fixed message and may end with ` (after N attempt(s))`. Run the printed `npx playwright@<version> install chromium` as-is (the version is pinned, so the working directory does not matter). The raw error text stays in the server-side log. If you have changed `PLAYWRIGHT_BROWSERS_PATH`, run the install with the same value the MCP server uses. The shared ingest browser needs the full Chromium build, so an environment where only the headless shell was installed with `--only-shell` also gets this message (reinstall without `--only-shell`; it never falls back to the headless shell silently). Only when you intend to run on the headless shell, set `REFTRIX_SHARED_BROWSER_BUILD=headless-shell` (in both the worker environment and the MCP client `env`, restart needed; the value is `full` or `headless-shell`, case and surrounding spaces ignored, anything else warns and keeps full). The shared browser's network-stack sandbox is then off and every launch warns.

---

### 2.10 `Cannot find module 'playwright'`（0.7.0 以前の npm パッケージ） / `Cannot find module 'playwright'` (npm Package 0.7.0 and Earlier)

**症状 / Symptoms:**

```
Error: Cannot find module 'playwright'
```

**原因と解決策 / Cause and Solution:**

0.7.0 以前の npm パッケージ `@reftrixmcp/mcp-server` は `playwright` を実行時の依存として宣言していません（既知の問題）。そのため npm で入れた環境では、ページ取得を使うツールの実行時にこのエラーになります。回避策として、パッケージを install したディレクトリで版を固定して `playwright` を追加し、続けてブラウザを取得してください。

The npm package `@reftrixmcp/mcp-server` 0.7.0 and earlier does not declare `playwright` as a runtime dependency (known issue), so an npm installation fails with this error when a tool that fetches pages runs. As a workaround, add `playwright` with the pinned version in the directory where you installed the package, then get the browser:

```bash
npm install playwright@1.64.1
npx playwright@1.64.1 install chromium
```

---

### 2.11 `--ignore-scripts` で install した後に Prisma client が無い / Prisma Client Missing After Installing with `--ignore-scripts`

**原因と解決策 / Cause and Solution:**

`npm install --ignore-scripts` では Prisma client の生成が走りません。パッケージを install したディレクトリで次を実行してください。

`npm install --ignore-scripts` skips generating the Prisma client. Run the following in the directory where you installed the package:

```bash
npm rebuild @prisma/client
```

### 2.12 社内ページや proxy 経由で解析できない（0.7.1 以降） / Cannot Analyze Intranet Pages or Use a Proxy (0.7.1 and Later)

**原因 / Cause:**

0.7.1 から、ブラウザの全リクエスト（リダイレクト先・iframe・画像などを含む）と、ページ由来の URL を取る Node 側の取得は、名前解決後のアドレスが公開アドレスの場合だけ接続します（SSRF 対策）。そのため次の場合は失敗します。

From 0.7.1, every browser request (including redirect targets, iframes and images) and every Node-side fetch of a page-derived URL connects only when the resolved addresses are public (SSRF defense). The following therefore fail:

- 名前が private・loopback・link-local のアドレスに解決されるページ（社内サイトなど）/ pages whose names resolve to private, loopback or link-local addresses (such as intranet sites)
- 上流の HTTP proxy（企業 proxy）を経由しないと外に出られない環境。ブラウザに proxy を設定することはできません / environments that can only reach the internet through an upstream HTTP proxy; a browser proxy cannot be configured

ブラウザ側では `net::ERR_TUNNEL_CONNECTION_FAILED` や `net::ERR_EMPTY_RESPONSE` として、サーバーの log には `[egress-guard] Blocked browser request` として現れます。現時点では回避する設定はありません。

In the browser this shows up as `net::ERR_TUNNEL_CONNECTION_FAILED` or `net::ERR_EMPTY_RESPONSE`, and in the server log as `[egress-guard] Blocked browser request`. There is currently no setting to bypass it.

---

### 2.13 Chromium の sandbox を起動できない（固定文言） / The Chromium Sandbox Cannot Start (Fixed Message)

**症状 / Symptoms:**

```
The Chromium sandbox could not be started on this host. Enable unprivileged user namespaces or run as a non-root user. An operator who accepts the risk can set REFTRIX_CHROMIUM_SANDBOX=false.
```

**原因 / Cause:**

すべてのブラウザは Chromium の sandbox（renderer の seccomp と user namespace）を有効にして起動します。次のような環境では sandbox を起動できず、sandbox なしに切り替えることはせず、上記の固定文言（内部 path を含まない）で失敗します。元のエラー本文はサーバー側ログに残ります。

All browsers start with the Chromium sandbox (the renderer seccomp filter and user namespaces) on. On the hosts below the sandbox cannot start, and instead of falling back to no sandbox the call fails with the fixed message above (no internal path). The raw error text stays in the server-side log.

- Ubuntu 24.04 以降の AppArmor 制限: `kernel.apparmor_restrict_unprivileged_userns=1`（Playwright が入れた Chromium が非特権の user namespace を作れない）/ the AppArmor restriction on Ubuntu 24.04+: `kernel.apparmor_restrict_unprivileged_userns=1` (the Playwright-installed Chromium cannot create an unprivileged user namespace)
- root での実行（root ユーザーの Chromium は sandbox を起動しません）/ running as root (Chromium does not start its sandbox as root)
- Docker の既定の seccomp profile、`kernel.unprivileged_userns_clone=0`、`user.max_user_namespaces=0` など、非特権の user namespace を禁じる設定 / settings that forbid unprivileged user namespaces, such as Docker's default seccomp profile, `kernel.unprivileged_userns_clone=0` or `user.max_user_namespaces=0`

**解決策 / Solutions:**

1. 一般ユーザー（root 以外）で実行する / run as a non-root user.
2. host で非特権の user namespace を許可する（推奨）/ allow unprivileged user namespaces on the host (preferred):
   - Ubuntu 24.04 以降: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`（永続化は `/etc/sysctl.d/` に書く。または Chromium 用の AppArmor profile を作る）/ Ubuntu 24.04+: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (persist it in `/etc/sysctl.d/`, or write an AppArmor profile for the Chromium binary)
   - `kernel.unprivileged_userns_clone=1`、`user.max_user_namespaces` を 0 より大きくする / set `kernel.unprivileged_userns_clone=1` and `user.max_user_namespaces` above 0
   - Docker: 既定の seccomp を、user namespace を許す profile に変える（`--security-opt seccomp=<profile>`）/ Docker: use a seccomp profile that allows user namespaces (`--security-opt seccomp=<profile>`)
3. **最後の手段**: 上を行えず、この host で信頼できないページの JS を sandbox なしで動かすリスクを運用者が承知する場合だけ、環境変数 `REFTRIX_CHROMIUM_SANDBOX=false`（大文字小文字・前後の空白は無視。`0` や `no` は無効）を置きます。全ブラウザが sandbox なしで起動し、起動のたびに警告が出ます。GPU mode（`LIVE_MOTION_GPU_MODE`）は、この設定の間は観測しません。**worker の環境と、MCP クライアントの `env` の両方に置いてください**（MCP サーバー（stdio）は `.env.local` を読みません）。置いたあとに worker と MCP サーバーを再起動します / **Last resort**: only when none of the above is possible and the operator accepts the risk of running an untrusted page's JS without the sandbox on this host, set `REFTRIX_CHROMIUM_SANDBOX=false` (case and surrounding spaces ignored; `0` or `no` do not count). Every browser then starts without the sandbox and every launch logs a warning. GPU mode (`LIVE_MOTION_GPU_MODE`) does not observe while it is set. **Set it in the worker's environment AND in the MCP client's `env`** (the MCP server (stdio) does not read `.env.local`), then restart the worker and the MCP server.

**共有の取り込みブラウザの GPU（ADR-0058 Amendment 2）/ GPU of the shared ingest browser:**

- **設定する場所**: 共有の取り込みブラウザは worker と MCP サーバー（stdio）の**両方のプロセス**が起動します。下の環境変数は worker の環境と MCP クライアントの `env`（`.mcp.json`。MCP サーバーは `.env.local` を読みません）の**両方**に置き、**両方**を再起動してください（`REFTRIX_CHROMIUM_SANDBOX` と同じ）。最初の起動で、有効な方式（hardware / software + 理由 / require）が 1 回ログに出ます。/ **Where to set them**: the shared ingest browser is launched by **both** the worker and the MCP server (stdio) process. Put the variables below in the worker's environment **and** the MCP client's `env` (`.mcp.json`; the MCP server does not read `.env.local`) and restart **both** (same as `REFTRIX_CHROMIUM_SANDBOX`). The first launch logs the effective mode (hardware / software + reason / require) once.
- 共有の取り込みブラウザは、NVIDIA の GPU があり、空き VRAM が `SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB`（既定 2048、範囲 512..65536）以上のとき hardware GL で起動し、GPU process も sandbox されます。未満、または nvidia-smi があるのに読めないときは従来の `--disable-gpu` で起動します。65536 にすると、nvidia-smi が無い host でも VRAM を問い合わせず共有ブラウザを GPU に載せません。/ The shared ingest browser starts on hardware GL (GPU process sandboxed too) when an NVIDIA GPU is present and at least `SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB` (default 2048, range 512..65536) is free; below that, or when nvidia-smi exists but cannot be read, it starts with `--disable-gpu` as before. 65536 keeps it off the GPU on every host (no VRAM query, nvidia-smi or not).
- ログに `[SharedBrowser] WebGL is not hardware-enabled ...` が 1 回出たら、この host では共有ブラウザの WebGL が hardware ではありません（GPU がない、ドライバがブロックされているなど）。ブラウザは従来どおり動き続けます（GPU process は sandbox されません）。/ One `[SharedBrowser] WebGL is not hardware-enabled ...` warning means WebGL is not hardware in the shared browser on this host (no GPU, a blocklisted driver, ...); it keeps running as before (the GPU process is not sandboxed).
- **GPU のない host（nvidia-smi も GPU の device も無い）**: WebGL が要るブラウザ（共有の取り込みブラウザの既定、`enableGPU`、WebGL アニメーション検出、live motion の GPU mode）は SwiftShader（software）に落ち、その GPU process は sandbox されません。renderer は sandbox されたままです。GPU process も sandbox したい場合は `REFTRIX_REQUIRE_GPU_SANDBOX=true`（下記。共有の取り込みブラウザの WebGL は消えます）。詳細は ADR-0058 Amendment 6。/ **GPU-less host (no nvidia-smi and no GPU device)**: the browsers that need WebGL (the shared ingest browser's default, `enableGPU`, WebGL animation detection, the live-motion GPU mode) fall back to SwiftShader (software) and their GPU process is not sandboxed; the renderer still is. To sandbox the GPU process too, set `REFTRIX_REQUIRE_GPU_SANDBOX=true` (below; WebGL disappears in the shared ingest browser). Details: ADR-0058 Amendment 6.
- **software の WebGL を使わない opt-in（ADR-0058 Amendment 7）**: `REFTRIX_SOFTWARE_WEBGL=off`（worker の環境と MCP クライアントの `env` の両方、両方の再起動が要る）にすると、共有の取り込みブラウザの GPU process はどの host でも sandbox されます。hardware の WebGL が使える host では WebGL のままです。使えない host（GPU が無い・VRAM 不足・縮退中・起動後に GPU process が crash した）では、SwiftShader の代わりに **WebGL を切って** 動き、WebGL を使うサイトの screenshot が空白になり HTML が変わります。起動後に WebGL が hardware でないと分かったブラウザは閉じて作り直します（ログ `did not get hardware WebGL; relaunching it with WebGL off`、そのプロセスでは以後 hardware を試しません）。引数に `--gpu-sandbox-failures-fatal` を含むので、**GPU の sandbox を起動できない host（Docker の既定の seccomp・AppArmor の制限）では、`off` にするとブラウザが起動しません**。`REFTRIX_REQUIRE_GPU_SANDBOX=true` が優先し、`REFTRIX_CHROMIUM_SANDBOX=false` の間は無視されます。`off` では共有ブラウザだけでなく **全ブラウザ** が SwiftShader を禁じて起動します（GPU 引数なしで起動するブラウザと、使える GPU の無い host の全ブラウザは WebGL なしで動き、WebGL アニメーションは検出されず、live motion の GPU mode は 2 つ目のブラウザを起動しなくなります。結果に印は出ません）。`REFTRIX_REQUIRE_GPU_SANDBOX=true` は共有ブラウザだけの設定なので、全ブラウザの GPU process を sandbox したいときは `off` を置いてください。/ **Opt-in that refuses software WebGL (ADR-0058 Amendment 7)**: with `REFTRIX_SOFTWARE_WEBGL=off` (worker environment and MCP client `env`, restart both) the shared ingest browser's GPU process is sandboxed on every host. Where hardware WebGL is available WebGL stays; elsewhere (no GPU, low VRAM, a degrade, a GPU-process crash after launch) it runs **with WebGL off** instead of SwiftShader, so screenshots of WebGL sites go blank and their HTML changes. A browser found without hardware WebGL after launch is closed and relaunched (log `did not get hardware WebGL; relaunching it with WebGL off`; the process does not try hardware again). Its arguments include `--gpu-sandbox-failures-fatal`, so **on a host that cannot start the GPU sandbox (Docker's default seccomp, AppArmor limits) no browser starts with `off`**. `REFTRIX_REQUIRE_GPU_SANDBOX=true` takes precedence; ignored while `REFTRIX_CHROMIUM_SANDBOX=false`. Under `off` **every** browser, not only the shared one, starts with SwiftShader forbidden (browsers launched without GPU args, and all browsers on hosts without a usable GPU, run without WebGL: no WebGL animation is detected and the live-motion GPU mode stops launching its second browser; the results carry no marker). `REFTRIX_REQUIRE_GPU_SANDBOX=true` covers the shared browser only, so set `off` to sandbox the GPU process of every browser.
- GPU process が繰り返し crash して WebGL を失った共有ブラウザは、自動で作り直されます（ログ `lost hardware WebGL ... recreating it`）。/ A shared browser that lost WebGL after repeated GPU-process crashes is recreated automatically (log `lost hardware WebGL ... recreating it`).
- GPU process の sandbox を必須にしたい運用者は `REFTRIX_REQUIRE_GPU_SANDBOX=true`（worker の環境、worker の再起動が要る）を置けます。**GPU のない host・GPU sandbox を起動できない host では WebGL が消え**、WebGL を使うサイトの screenshot が空白になり HTML が変わります。VRAM が足りなくても起動します。`REFTRIX_CHROMIUM_SANDBOX=false` の間は無視されます。/ An operator who requires the GPU-process sandbox can set `REFTRIX_REQUIRE_GPU_SANDBOX=true` (worker environment and MCP client `env`, restart both; a value other than `true` / `false` / empty is ignored with a warning). **On a host without a GPU, or one that cannot start the GPU sandbox, WebGL disappears**: screenshots of WebGL sites go blank and their HTML changes. It launches even when VRAM is short and is ignored while `REFTRIX_CHROMIUM_SANDBOX=false`.
- **貸し出し（ADR-0058 Amendment 3）**: 共有ブラウザの context は 1 か所（`SharedBrowserManager`）が貸し出します。hardware GL の共有ブラウザでは、貸し出し中が `SHARED_BROWSER_GPU_MAX_CONTEXTS`（既定 4、1..32）に達していると新しい貸し出しが `SHARED_BROWSER_LEASE_WAIT_MS`（既定 120000、1000..600000）まで待ち、超えるとジョブが失敗します（ログ `Timed out waiting for a browser context lease`、貸し出し数と最古の経過時間つき）。software では待ちません。 / Contexts on the shared browser are lent from one place (`SharedBrowserManager`). On a hardware-GL shared browser, when the live leases reach `SHARED_BROWSER_GPU_MAX_CONTEXTS` (default 4, 1..32) a new lease waits up to `SHARED_BROWSER_LEASE_WAIT_MS` (default 120000, 1000..600000) and then the job fails (log `Timed out waiting for a browser context lease`, with the lease count and the oldest age); software never waits.
- **クライアントに見える失敗（ADR-0060）**: 貸し出しの timeout は `BROWSER_BUSY`（文言 `Timed out waiting for a browser context lease`、再試行しない）、VRAM の hard cap で閉じられたページは `BROWSER_VRAM_CAP`（文言 `The shared browser page was closed because GPU memory ran out. Retry later.`）。`page.getJobStatus` の `failedCode` / `errorCode` に出ます。閉じ忘れの貸し出しは `SHARED_BROWSER_LEASE_MAX_HOLD_MS`（既定 600000、60000..3600000）を超えるとログ `Reclaiming a context lease` を出して回収されます。`REFTRIX_REQUIRE_GPU_SANDBOX=true` で縮退した（hard cap・作り直しの上限）後は WebGL を無効にした GPU sandbox 付きの引数で起動します（`--disable-gpu` だけにはしません）。既定の標本間隔は 5000ms で、縮退が 1 時間に 3 回を超えるとログ `degraded more than` が出ます（VRAM を使い切るページや process を確認）。 / **What clients see (ADR-0060)**: a lease timeout is `BROWSER_BUSY` (text `Timed out waiting for a browser context lease`, never retried); a page closed by the VRAM hard cap is `BROWSER_VRAM_CAP` (text `The shared browser page was closed because GPU memory ran out. Retry later.`), both in `page.getJobStatus` `failedCode` / `errorCode`. A forgotten lease is reclaimed after `SHARED_BROWSER_LEASE_MAX_HOLD_MS` (default 600000, 60000..3600000) with the log `Reclaiming a context lease`. After a degrade under `REFTRIX_REQUIRE_GPU_SANDBOX=true` (hard cap, recreation cap) the browser starts with WebGL off and the GPU sandbox arguments (never a bare `--disable-gpu`). The default sampling interval is 5000 ms; more than 3 degrades per hour logs `degraded more than` (look for a page or process that exhausts VRAM).
- **VRAM の guard（Amendment 3）**: hardware GL の共有ブラウザに貸し出しがある間、`SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS`（既定 5000）ごとに nvidia-smi を見ます。空きが `SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB`（既定 1024）未満、または 1 ページあたりの増加が `SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB`（既定 3072）超だと、ログ `Degrading the shared browser to software GL` を出して縮退します（実行中のページは続き、新しい貸し出しは `SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS`（既定 300000）の間 software、その後 hardware を試し直します）。空きが `SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB`（既定 256）未満になると（ログ `hard cap`）実行中のページも閉じるので、そのジョブは失敗します。`REFTRIX_REQUIRE_GPU_SANDBOX=true` は soft な縮退をしません（hard cap は働きます）。`SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB=65536` なら guard は働かず全て GPU に載りません。nvidia-smi が読めない host では guard は働きません。これらの変数も worker の環境と MCP クライアントの `env` の**両方**に置き、両方を再起動してください。 / **VRAM guard**: while a hardware-GL shared browser has leases, nvidia-smi is read every `SHARED_BROWSER_VRAM_MONITOR_INTERVAL_MS` (default 5000). Free VRAM under `SHARED_BROWSER_GPU_DEGRADE_FREE_VRAM_MB` (default 1024), or per-page growth over `SHARED_BROWSER_GPU_PAGE_VRAM_LIMIT_MB` (default 3072), logs `Degrading the shared browser to software GL` (in-flight pages continue; new leases get software for `SHARED_BROWSER_GPU_DEGRADE_COOLDOWN_MS`, default 300000, then hardware is tried again). Free VRAM under `SHARED_BROWSER_GPU_CRITICAL_FREE_VRAM_MB` (default 256; log `hard cap`) also closes in-flight pages, so those jobs fail. `REFTRIX_REQUIRE_GPU_SANDBOX=true` skips the soft degrade (the hard cap still acts). With `SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB=65536` the guard never runs and nothing uses the GPU; on a host without a readable nvidia-smi the guard does nothing. Put these variables in **both** the worker environment and the MCP client `env`, and restart both.
- 1 時間に 4 回以上 WebGL を失う（作り直しが上限を超える）と error ログを出し、プロセスを再起動するまで共有ブラウザは GPU なしで起動します。GPU やドライバを直したら再起動してください。/ If WebGL is lost more than 3 times in an hour the manager logs an error and starts the shared browser without the GPU until the process restarts; restart after fixing the GPU or driver.
- hardware GL の VRAM はページ数に比例します（実測 RTX 3060: 1 / 4 / 8 ページで約 0.2 / 0.9 / 1.7GB、重いページはその数倍）。Ollama Vision と同じ GPU を使うので、VRAM が逼迫するなら `SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB` を上げてください。/ Hardware-GL VRAM scales with the page count (measured on an RTX 3060: about 0.2 / 0.9 / 1.7 GB at 1 / 4 / 8 pages, several times that for heavy pages). It shares the GPU with Ollama Vision, so raise `SHARED_BROWSER_GPU_MIN_FREE_VRAM_MB` if VRAM gets tight.

---

## 3. 検索の問題 / Search Issues

### 3.1 Layout/Motion検索結果が表示されない / No Layout/Motion Search Results

**症状 / Symptoms:**

```
検索結果: 0件 / Search results: 0
または / or
Error: NO_RESULTS
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                  | 解決策 / Solution                                                     |
| --------------------------------------------- | --------------------------------------------------------------------- |
| データベースが空 / Database is empty          | layout.ingestでWebページを収集 / Collect web pages with layout.ingest |
| 検索クエリが具体的すぎる / Query too specific | より一般的なキーワードで検索 / Search with more general keywords      |
| フィルタが厳しい / Filters too strict         | フィルタを解除して再検索 / Remove filters and retry                   |
| スペルミス / Typo                             | キーワードを確認 / Check keywords                                     |

**トラブルシューティング手順 / Troubleshooting Steps:**

```mermaid
flowchart TD
    A[検索結果なし / No Results] --> B{データはある? / Data exists?}
    B -->|No| C[layout.ingestでページ収集 / Collect pages with layout.ingest]
    B -->|Yes| D{フィルタ使用? / Using filters?}
    D -->|Yes| E[フィルタを解除 / Remove filters]
    D -->|No| F{具体的なクエリ? / Specific query?}
    F -->|Yes| G[より一般的なキーワードで / Use more general keywords]
    F -->|No| H[英語/日本語を切り替え / Switch EN/JP]
```

**確認コマンド（MCPツール） / Verification Commands (MCP Tools):**

```typescript
// データベースにLayoutパターンがあるか確認 / Check if Layout patterns exist in DB
await layout.search({ query: "hero section", limit: 10 });

// Motionパターン検索 / Motion pattern search
await motion.search({ query: "scroll animation", limit: 10 });
```

---

### 3.2 関連性の低い結果が返る / Irrelevant Results Returned

**症状 / Symptoms:**

```
検索: 「hero section」 / Search: "hero section"
結果: 関係ないセクションが多い / Results: many unrelated sections
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                            | 解決策 / Solution                                         |
| --------------------------------------- | --------------------------------------------------------- |
| 類似概念が混在 / Similar concepts mixed | より具体的なキーワードを追加 / Add more specific keywords |
| タグ付けが不適切 / Improper tagging     | typeフィルタを使用 / Use type filter                      |
| Embeddingの問題 / Embedding issues      | 別の表現で検索 / Search with different phrasing           |

**改善例 / Improvement Example:**

```
悪い例 / Bad: 「section」
良い例 / Good: 「hero section with background video」
```

---

### 3.3 検索が遅い / Slow Search

**症状 / Symptoms:**

```
検索に5秒以上かかる / Search takes more than 5 seconds
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                           | 解決策 / Solution                       |
| -------------------------------------- | --------------------------------------- |
| 大量のデータ / Large data volume       | limitを減らす / Reduce limit            |
| フィルタなし / No filters              | typeフィルタを追加 / Add type filter    |
| サーバー負荷 / Server load             | ピーク時間を避ける / Avoid peak hours   |
| インデックス未作成 / Index not created | マイグレーションを実行 / Run migrations |

**パフォーマンス改善 / Performance Improvement:**

```typescript
// limitを減らす / Reduce limit
await layout.search({ query: "feature grid", limit: 10 });

// フィルタを追加 / Add filters
await layout.search({
  query: "feature section",
  filters: { sectionType: "feature" },
  limit: 20,
});
```

---

### 3.4 narrative.search で結果が0件 / No narrative.search Results

**症状 / Symptoms:**

```
検索結果: 0件 / Search results: 0
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                                | 解決策 / Solution                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `page.analyze` でNARRATIVEフェーズが実行されていない / NARRATIVE phase not executed in `page.analyze`       | `page.analyze` でページを解析（NARRATIVEフェーズが自動実行）/ Analyze page with `page.analyze` (NARRATIVE phase runs automatically) |
| Embedding（Phase 7）が未生成 / Embeddings not generated (Phase 7)                                           | `page.analyze` が完了するまで待機 / Wait for `page.analyze` to complete                                                             |
| `searchMode: 'vector'` で `minSimilarity` が高すぎる / `minSimilarity` too high with `searchMode: 'vector'` | `minSimilarity` を 0.5 以下に設定 / Set `minSimilarity` to 0.5 or lower                                                             |
| `moodCategory` フィルターが該当データなし / `moodCategory` filter has no matching data                      | フィルターを外して検索 / Search without filters                                                                                     |

**確認手順 / Verification Steps:**

```typescript
// 1. フィルターなしで検索してデータ存在確認 / Search without filters to verify data exists
await narrative.search({ query: "design", options: { limit: 5, searchMode: "vector" } });

// 2. MoodCategoryフィルターを変えて試す / Try different MoodCategory filter values
await narrative.search({
  query: "modern design",
  filters: { moodCategory: "tech" }, // 単一enum値（12種類から選択）
  options: { limit: 10 },
});

// 3. ハイブリッド検索に切り替える / Switch to hybrid search
await narrative.search({
  query: "dark theme design",
  options: { searchMode: "hybrid", minSimilarity: 0.4 },
});
```

---

### 3.5 フレーム画像分析（CLS/色変化検出）の問題 / Frame Image Analysis (CLS/Color Change Detection) Issues

**症状 / Symptoms:**

```
frameAnalysis が空 / frameAnalysis is empty
CLS score: 0（期待と異なる）/ CLS score: 0 (unexpected)
Worker Thread エラー / Worker Thread error
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                                | 解決策 / Solution                                                                         |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `enable_frame_capture: false` が指定されている / `enable_frame_capture: false` is specified | `enable_frame_capture: true` を明示的に指定 / Explicitly set `enable_frame_capture: true` |
| `analyze_frames: false` が指定されている / `analyze_frames: false` is specified             | `analyze_frames: true` を指定 / Set `analyze_frames: true`                                |
| ページにスクロール領域がない / Page has no scrollable area                                  | フルページスクリーンショットで確認 / Verify with full-page screenshot                     |
| Worker Threadがメモリ不足 / Worker Thread out of memory                                     | `scroll_px_per_frame` を 30 以上に増加 / Increase `scroll_px_per_frame` to 30+            |

**CLS計算の確認 / CLS Calculation Verification:**

```typescript
// CLS計算を有効にして検出
const result = await motion.detect({
  html: myHtml,
  enable_frame_capture: true,
  analyze_frames: true,
  frame_analysis_options: {
    diff_threshold: 0.1,
    cls_threshold: 0.1, // Core Web Vitals 'good' 閾値
    parallel: true,
  },
});

// CLS分類閾値（Core Web Vitals準拠）:
// - good: < 0.1
// - needs-improvement: >= 0.1 && < 0.25
// - poor: >= 0.25
```

**メモリ不足の対処 / Handling Memory Issues:**

```typescript
// フレーム数を削減 / Reduce frame count
await motion.detect({
  html: myHtml,
  enable_frame_capture: true,
  frame_capture_options: {
    scroll_px_per_frame: 50, // 15→50で約1/3のフレーム数
  },
});

// CI環境ではフレーム分析を無効化 / Disable frame analysis in CI
await motion.detect({
  html: myHtml,
  enable_frame_capture: false, // CI環境推奨
});
```

---

## 4. コード生成の問題 / Code Generation Issues

### 4.1 layout.generate_code失敗 / layout.generate_code Failure

**症状 / Symptoms:**

```
Error: CODE_GENERATION_FAILED
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                           | 解決策 / Solution                                                    |
| ------------------------------------------------------ | -------------------------------------------------------------------- |
| 無効なpatternId / Invalid patternId                    | layout.searchで正しいIDを確認 / Verify correct ID with layout.search |
| サポートされないフレームワーク / Unsupported framework | react/vue/htmlのいずれかを指定 / Specify react, vue, or html         |
| HTMLが複雑すぎる / HTML too complex                    | より単純なセクションを選択 / Select a simpler section                |

**確認コマンド / Verification Commands:**

```typescript
// パターンIDの確認 / Verify pattern ID
const results = await layout.search({ query: "hero section", limit: 10 });
console.log(results.patterns.map((p) => p.id));

// コード生成 / Code generation
await layout.generate_code({
  patternId: "valid-pattern-id",
  options: { framework: "react", typescript: true, tailwind: true },
});
```

---

### 4.2 生成されたコードが動作しない / Generated Code Doesn't Work

**症状 / Symptoms:**

```
TypeScriptエラー / TypeScript errors
または / or
レンダリングエラー / Rendering errors
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                   | 解決策 / Solution                                                            |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| 依存関係不足 / Missing dependencies            | package.jsonに必要なパッケージを追加 / Add required packages to package.json |
| TailwindCSS未設定 / TailwindCSS not configured | tailwind.config.jsを確認 / Check tailwind.config.js                          |
| 型定義不足 / Missing type definitions          | @types/を追加 / Add @types/                                                  |

**解決手順 / Resolution Steps:**

```mermaid
flowchart TD
    A[コードエラー / Code Error] --> B[1. 依存関係を確認 / Check dependencies]
    B --> C[2. TailwindCSS設定確認 / Check TailwindCSS config]
    C --> D[3. 型定義を確認 / Check type definitions]
    D --> E{成功? / Success?}
    E -->|Yes| F[完了 / Done]
    E -->|No| G[生成オプションを調整 / Adjust generation options]
```

---

## 5. MCPの問題 / MCP Issues

### 5.1 MCPツールが認識されない / MCP Tools Not Recognized

**症状 / Symptoms:**

```
Claude: 「layout.searchというツールが見つかりません」/ "Cannot find tool layout.search"
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                      | 解決策 / Solution                      |
| ----------------------------------------------------------------- | -------------------------------------- |
| 設定ファイルが間違っている / Config file is wrong                 | パスを確認 / Verify path               |
| MCPサーバーがビルドされていない / MCP server not built            | `pnpm build` を実行 / Run `pnpm build` |
| Claude Desktopが再起動されていない / Claude Desktop not restarted | 再起動 / Restart                       |

**確認手順 / Verification Steps:**

1. **設定ファイルの確認 / Check Configuration File:**

```json
// ~/Library/Application Support/Claude/claude_desktop_config.json
{
  "mcpServers": {
    "reftrix": {
      "command": "node",
      "args": ["/absolute/path/to/apps/mcp-server/dist/index.js"],
      "env": {
        "NODE_ENV": "development",
        "DATABASE_URL": "postgresql://reftrix:change_me@localhost:26432/reftrix?schema=public"
      }
    }
  }
}
```

> **重要 / Important**: `NODE_ENV` は必須です。設定しないとサーバーが起動しません。/ `NODE_ENV` is required. The server will not start without it.

2. **MCPサーバーのビルド / Build MCP Server:**

```bash
cd apps/mcp-server
pnpm build
ls dist/  # index.js が存在するか確認 / Verify index.js exists
```

3. **Claude Desktopを完全に終了して再起動 / Fully quit and restart Claude Desktop**

---

### 5.2 MCPツール実行エラー / MCP Tool Execution Error

**症状 / Symptoms:**

```
Error: Tool execution failed
または / or
Connection to MCP server lost
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                       | 解決策 / Solution                                                                                 |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| データベース接続エラー / Database connection error | PostgreSQL起動確認（ポート26432）/ Verify PostgreSQL is running (port 26432)                      |
| Redis接続エラー / Redis connection error           | Redis起動確認（ポート27379）/ Verify Redis is running (port 27379)                                |
| タイムアウト / Timeout                             | サーバー負荷を軽減、page.analyzeはtimeoutを延長 / Reduce server load; extend page.analyze timeout |

**デバッグ手順 / Debug Steps:**

```bash
# MCPサーバーを直接実行してエラーを確認 / Run MCP server directly to check errors
node /path/to/apps/mcp-server/dist/index.js

# PostgreSQL接続確認 / Check PostgreSQL connection
PGPASSWORD=<your_password> psql -h localhost -p 26432 -U reftrix -d reftrix
```

---

### 5.3 レート制限エラー / Rate Limit Error

**症状 / Symptoms:**

```
Error: RATE_LIMIT_EXCEEDED
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                       | 解決策 / Solution            |
| -------------------------------------------------- | ---------------------------- |
| リクエストが多すぎる / Too many requests           | 1分待つ / Wait 1 minute      |
| バルク処理の連続実行 / Consecutive bulk operations | 間隔を空ける / Add intervals |

**レート制限について / About Rate Limits:**

> **レート制限仕様 / Rate Limit Specification**: Token Bucketアルゴリズムによるレート制限が実装されています（v0.2.0）。3ティアに分類されます:
>
> | ティア / Tier | RPM | 対象ツール / Tools                                                                                            |
> | ------------- | --- | ------------------------------------------------------------------------------------------------------------- |
> | `analysis`    | 10  | `page.analyze`, `page.batch_analyze`, `layout.ingest`, `accessibility.audit`, `performance.evaluate`          |
> | `search`      | 120 | `layout.search`, `motion.search`, `narrative.search`, `background.search`, `responsive.search`, `part.search` |
> | `default`     | 60  | その他すべてのツール / All other tools                                                                        |
>
> Redis利用時はLuaスクリプトによるアトミック制御、Redis非接続時はインメモリフォールバック。環境変数 `RATE_LIMIT_RPM` でデフォルトティアのRPMを変更可能。`RATE_LIMIT_ENABLED=false` で無効化可能。
>
> Token Bucket rate limiting is implemented (v0.2.0) with 3 tiers. Uses atomic Redis Lua scripts when Redis is available, falls back to in-memory buckets otherwise. Configure default tier RPM via `RATE_LIMIT_RPM` env var. Disable with `RATE_LIMIT_ENABLED=false`.

---

## 6. page.analyzeでDBにデータが保存されない / page.analyze Data Not Saved to Database

**症状 / Symptoms:**

```
page.analyze でジョブIDが返るが、データがDBに保存されない
page.analyze returns a job ID, but data is not saved to the database
```

**以下を確認してください / Check the following:**

### 6.1 ワーカープロセスが起動しているか / Is the worker process running?

`page.analyze` は非同期処理です。ワーカーが起動していないとジョブはキューに滞留し、DB保存は行われません。

`page.analyze` runs asynchronously. Without the worker running, jobs remain queued and are not saved to the database.

**v0.4.0 PR7d-2 以降**: MCP サーバー起動時に `WorkerSupervisor` がワーカーを自動 fork するため、通常は追加起動不要です。ワーカーが稼働していないことを確認してから手動起動してください（同時起動時は Redis-based dual-run guard により後発側が `exit(1)` します）。手動起動時に MCP サーバーも動いている場合は、`REFTRIX_ALLOW_MANUAL_WORKER=true` を設定して opt-out してください。

**v0.4.0 PR7d-2+**: The MCP server auto-forks the worker via `WorkerSupervisor`, so manual start is normally unnecessary. Confirm no existing worker is running before manual start (dual-run guard will `exit(1)` on the later process). If the MCP server is also running, set `REFTRIX_ALLOW_MANUAL_WORKER=true` to opt out.

```bash
# 開発者向け手動起動 / Developer-only manual start
pnpm --filter @reftrixmcp/mcp-server worker:start:page
```

### 6.2 `.env.local` が存在するか / Does `.env.local` exist?

ワーカープロセスは `loadEnvLocal()` で `.env.local` から `DATABASE_URL` を読み込みます。`.mcp.json` の `env` 設定はワーカーには反映されません。

The worker process reads `DATABASE_URL` from `.env.local` via `loadEnvLocal()`. The `env` settings in `.mcp.json` are NOT applied to the worker.

```bash
ls -la .env.local
# 存在しない場合 / If it doesn't exist:
cp .env.example .env.local
```

### 6.3 Redis が起動しているか / Is Redis running?

BullMQジョブキューにはRedisが必要です。

Redis is required for the BullMQ job queue.

```bash
redis-cli -p 27379 ping
# PONG が返れば正常 / PONG means it's running
```

### 6.4 ジョブのステータス確認 / Check job status

Claude で `page.getJobStatus` ツールを使用してジョブIDのステータスを確認してください。

Use the `page.getJobStatus` tool in Claude to check the job status by job ID.

```typescript
// ジョブステータス確認 / Check job status
await page.getJobStatus({ jobId: "your-job-id" });

// ステータスの意味 / Status meanings:
// - waiting: ワーカー未起動またはキュー待ち / Worker not running or queued
// - active: 処理中 / Processing
// - completed: 完了（DB保存済み）/ Completed (saved to DB)
// - failed: 失敗（エラーメッセージを確認）/ Failed (check error message)
```

### 6.5 ナラティブ分析が失敗する / Narrative Analysis Fails

**症状 / Symptoms:**

```
page.analyze のナラティブフェーズでエラーが発生する
Narrative phase fails during page.analyze
または / or
narrative.search で結果が0件（page.analyzeは完了済み）
narrative.search returns 0 results (page.analyze completed)
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                  | 解決策 / Solution                                                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Ollamaが起動していない / Ollama is not running                | `ollama serve` で起動 / Start with `ollama serve`                                                                              |
| Visionモデルが未ダウンロード / Vision model not downloaded    | `ollama pull llama3.2-vision` を実行 / Run `ollama pull llama3.2-vision`                                                       |
| `OLLAMA_BASE_URL` が未設定 / `OLLAMA_BASE_URL` not configured | `.env.local` に `OLLAMA_BASE_URL=http://localhost:11434` を追加 / Add `OLLAMA_BASE_URL=http://localhost:11434` to `.env.local` |

**確認手順 / Verification Steps:**

```bash
# 1. Ollamaが起動しているか確認 / Check if Ollama is running
curl http://localhost:11434/api/tags
# モデル一覧が返れば正常 / Model list returned means it's running

# 2. llama3.2-visionがインストールされているか確認 / Check if llama3.2-vision is installed
ollama list | grep llama3.2-vision
# 表示されない場合 / If not shown:
ollama pull llama3.2-vision

# 3. .env.local の OLLAMA_BASE_URL を確認 / Check OLLAMA_BASE_URL in .env.local
grep OLLAMA_BASE_URL .env.local
```

> **Note / 注意**: ナラティブ分析はオプション機能です。Ollamaが利用できない場合でも、レイアウト分析・モーション検出・品質評価は正常に動作します。
>
> Narrative analysis is an optional feature. Even without Ollama, layout analysis, motion detection, and quality evaluation work normally.

---

### 6.6 Ollama Vision OOM対策 / Ollama Vision OOM Prevention

**症状 / Symptoms:**

```
Embedding生成やPhase後半でメモリ不足（OOM）が発生する
OOM occurs during embedding generation or later phases
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                              | 解決策 / Solution                                                                                                                                                                              |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Visionモデルがメモリを占有し続ける / Vision model keeps occupying memory  | v0.1.2で修正済み。Phase 1/2.5/4完了後にVisionモデルを自動アンロード / Fixed in v0.1.2. Vision model auto-unloads after Phase 1/2.5/4                                                           |
| 16GB RAM環境でVisionが~10.6GBを占有 / Vision occupies ~10.6GB on 16GB RAM | v0.1.2で `keep_alive: "0"` により各Phase完了後に自動解放。冪等（Vision未ロード時はno-op）/ v0.1.2 auto-frees via `keep_alive: "0"` after each phase. Idempotent (no-op when Vision not loaded) |

> **Note / 注意**: v0.1.2以降、Visionモデルは3箇所で自動アンロードされます: (1) Phase 1 (Layout Analysis) 完了後、(2) Phase 2.5 (Scroll Vision Analysis) 完了後、(3) Phase 4 (Narrative) 完了後。手動操作は不要です。
>
> Since v0.1.2, the Vision model is auto-unloaded at 3 points: (1) after Phase 1 (Layout Analysis), (2) after Phase 2.5 (Scroll Vision Analysis), (3) after Phase 4 (Narrative). No manual action required.

---

### 6.7 Apple Siliconでnvidia-smiが見つからない / nvidia-smi Not Found on Apple Silicon

**症状 / Symptoms:**

```
nvidia-smi: command not found
GPU検出ログに警告が表示される / Warning shown in GPU detection logs
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                                                               | 解決策 / Solution                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apple Siliconでは `nvidia-smi` が存在しない / `nvidia-smi` does not exist on Apple Silicon | 正常動作です。Apple SiliconではMetal GPUがメモリをネイティブ管理するため、`nvidia-smi` は不要です / This is normal. Apple Silicon uses Metal GPU for native memory management; `nvidia-smi` is not needed |

> **Note / 注意**: ReftrixはApple Silicon (M1/M2/M3+) のMetal GPUを自動検出します。NVIDIA GPUツールがなくても正常に動作し、追加設定は不要です。
>
> Reftrix auto-detects Apple Silicon (M1/M2/M3+) Metal GPU. It works normally without NVIDIA GPU tools, and no additional configuration is needed.

### 6.8 onnxruntime CUDA検出エラー / onnxruntime CUDA Detection Error {#onnxruntime-cuda-detection}

> **重要な変更 / Important Change**: `onnxruntime-node` は `optionalDependencies` に移動しました。`npm install` / `pnpm install` は onnxruntime-node のインストールに失敗してもエラーにはなりません。ML機能（Embedding生成、DINOv2 visual similarity）は onnxruntime-node がインストールされていない場合、「onnxruntime-node is not available」メッセージとともにgraceful degradeします。非ML機能（`layout.ingest` HTML解析、`quality.evaluate`、`layout.inspect`、`layout.generate_code` 等）は onnxruntime-node なしで動作します。
>
> **Important Change**: `onnxruntime-node` has been moved to `optionalDependencies`. `npm install` / `pnpm install` will succeed even if onnxruntime-node installation fails. ML features (embedding generation, DINOv2 visual similarity) gracefully degrade with an "onnxruntime-node is not available" message when it is not installed. Non-ML features (`layout.ingest` HTML parsing, `quality.evaluate`, `layout.inspect`, `layout.generate_code`, etc.) work without onnxruntime-node.

**症状 / Symptoms:**

```
# ケース1: ML機能使用時にonnxruntime-nodeが未インストール / Case 1: onnxruntime-node not installed when using ML features
OnnxRuntimeUnavailableError: onnxruntime-node is not available. Install it with: pnpm add onnxruntime-node

# ケース2: postinstall が CUDA EP を取得しようとする（GPU 不要の環境でも）/ Case 2: postinstall tries to fetch the CUDA EP (even where no GPU is needed)
onnxruntime-node postinstall: downloading CUDA execution provider ...
```

**原因 / Cause:**

- **ケース1 / Case 1**: `onnxruntime-node` は optional dependency のため、プラットフォームやビルド環境によってはインストールされないことがあります。ML機能を使用するには明示的にインストールが必要です。
- **ケース2 / Case 2**: onnxruntime-node 1.30 の postinstall は、flag が無いと linux/x64 で CUDA EP を NuGet から取得します。この EP は CUDA 13 が必要で、CUDA 12 以前の環境では使えません。（1.21 にあった CUDA 12 を 11 と誤検出する問題は 1.30 にはありません。）

- **Case 1**: `onnxruntime-node` is an optional dependency, so it may not be installed depending on the platform or build environment. Explicit installation is required to use ML features.
- **Case 2**: Without a flag, the onnxruntime-node 1.30 postinstall fetches the CUDA EP from NuGet on linux/x64. That EP needs CUDA 13 and does not work on CUDA 12 or older. (The CUDA 12-as-11 misdetection of 1.21 is gone in 1.30.)

**ML機能を有効化する場合 / To enable ML features:**

```bash
# onnxruntime-node を明示的にインストール / Explicitly install onnxruntime-node
pnpm add onnxruntime-node
# または / or
npm install onnxruntime-node
```

**CUDA EP の取得を止める方法 / How to skip the CUDA EP download:**

| 方法 / Method                                            | コマンド / Command                                                                     | 説明 / Description                                                                                         |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| **環境変数（推奨）/ Environment variable (recommended)** | `ONNXRUNTIME_NODE_INSTALL=skip npm install @reftrixmcp/mcp-server`                     | npm 11 でも警告なし / No warning on npm 11                                                                 |
| **.npmrc**                                               | `.npmrc` に `onnxruntime-node-install=skip` を追加 / Add to `.npmrc`                   | pnpm 向け。npm 11 は未知のキーとして警告 / For pnpm; npm 11 warns about the unknown key                    |
| **npmフラグ / npm flag**                                 | `npm install --onnxruntime-node-install=skip`                                          | npmユーザー向け / For npm users                                                                            |
| **手動CUDA設定 / Manual CUDA setup**                     | `ONNXRUNTIME_NODE_INSTALL=cuda12 node node_modules/onnxruntime-node/script/install.js` | CUDA プロバイダを取得（1.30 の EP は CUDA 13 が必要）/ Fetch the CUDA provider (the 1.30 EP needs CUDA 13) |

> **Note / 注意**: ReftrixMCPのリポジトリには `.npmrc` に `onnxruntime-node-install=skip` が設定済みです。旧キー `onnxruntime-node-install-cuda` も 1.30 で互換として読まれます。flag が無いと linux/x64 では CUDA EP を NuGet から取得します。取得物の検証は TLS だけで、hash の検証はありません。`git clone` 後の `pnpm install` ではこの問題は発生しません。npm パッケージ（`@reftrixmcp/mcp-server`）をインストールする場合に環境変数またはフラグが必要です。
>
> The ReftrixMCP repository already has `onnxruntime-node-install=skip` in `.npmrc` (the old key `onnxruntime-node-install-cuda` is still read by 1.30). Without the flag, linux/x64 fetches the CUDA EP from NuGet, verified by TLS only (no hash check). This issue does not occur after `git clone` + `pnpm install`. The environment variable or flag is needed when installing the npm package (`@reftrixmcp/mcp-server`).

**CUDA GPUを有効化する場合 / To enable CUDA GPU:**

```bash
# 1. onnxruntime-nodeをインストール（未インストールの場合）/ Install onnxruntime-node (if not installed)
pnpm add onnxruntime-node

# 2. CUDAプロバイダをダウンロード / Download CUDA provider
ONNXRUNTIME_NODE_INSTALL=cuda12 node node_modules/onnxruntime-node/script/install.js  # onnxruntime-node 1.30: EP needs CUDA 13

# 3. CUDA 13 ランタイムと cuDNN を入れ、LD_LIBRARY_PATH に追加（CUDA 13 対応ドライバが必要）
#    Install the CUDA 13 runtime and cuDNN and add them to LD_LIBRARY_PATH (needs a CUDA 13 capable driver)
export LD_LIBRARY_PATH="/path/to/cuda-13/lib64:/path/to/cudnn/lib:$LD_LIBRARY_PATH"

# 4. 環境変数を設定 / Set environment variable
export ONNX_EXECUTION_PROVIDER=cuda
```

> **Note / 注意**: CUDA ランタイムと cuDNN はNVIDIA独自のEULAに従います。詳細は各ライセンスを確認してください。
>
> The CUDA runtime and cuDNN are subject to NVIDIA's own EULA. Please review each license for details.

---

## 7. その他の問題 / Other Issues

### 7.1 layout.ingest失敗 / layout.ingest Failure

**症状 / Symptoms:**

```
Error: INGEST_FAILED
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                       | 解決策 / Solution                              |
| ---------------------------------- | ---------------------------------------------- |
| 無効なURL / Invalid URL            | URLフォーマットを確認 / Check URL format       |
| ネットワークエラー / Network error | 接続を確認 / Check connection                  |
| タイムアウト / Timeout             | より軽量なページを選択 / Select a lighter page |
| SSRF対策 / SSRF protection         | パブリックURLのみ使用 / Use public URLs only   |

**使用可能なURL / Allowed URLs:**

- ✅ https://example.com
- ✅ https://awwwards.com/sites/...
- ❌ http://localhost（プライベートIP禁止 / Private IP blocked）
- ❌ http://169.254.169.254（メタデータサービス禁止 / Metadata service blocked）

---

### 7.2 ブラウザの表示問題 / Browser Display Issues

**症状 / Symptoms:**

```
レイアウトが崩れる / Layout is broken
コンポーネントが表示されない / Components don't display
```

**原因と解決策 / Causes and Solutions:**

| 原因 / Cause                                | 解決策 / Solution                                               |
| ------------------------------------------- | --------------------------------------------------------------- |
| 古いブラウザ / Old browser                  | ブラウザを更新 / Update browser                                 |
| キャッシュ / Cache                          | ハードリフレッシュ（Ctrl+Shift+R）/ Hard refresh (Ctrl+Shift+R) |
| JavaScript無効 / JavaScript disabled        | JavaScriptを有効化 / Enable JavaScript                          |
| TailwindCSS未適用 / TailwindCSS not applied | globals.cssを確認 / Check globals.css                           |

---

### 7.3 HTMLサニタイゼーション / HTML Sanitization

**概要 / Overview:**

HTMLに以下のような危険な要素が含まれている場合、DOMPurifyによって自動的に除去されます：

When HTML contains dangerous elements, they are automatically removed by DOMPurify:

| 危険な要素 / Dangerous Element                  | 対処法 / Handling                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------- |
| `<script>` タグ / `<script>` tags               | DOMPurifyで自動削除 / Auto-removed by DOMPurify                        |
| `onclick` 等のイベント / `onclick` events       | 自動削除 / Auto-removed                                                |
| 外部リソース参照 / External resource references | 保持（イベントハンドラは除去済み）/ Preserved (event handlers removed) |
| `javascript:` URL                               | 自動削除 / Auto-removed                                                |

**安全なHTMLに自動変換 / Automatic conversion to safe HTML:**

```html
<!-- 危険なHTML（自動削除）/ Dangerous HTML (auto-removed) -->
<div>
  <script>
    alert("XSS");
  </script>
  <button onclick="malicious()">Click</button>
  <img src="http://external.com/image.png" />
</div>

<!-- 安全なHTML（変換後）/ Safe HTML (after conversion) -->
<div>
  <button>Click</button>
  <img src="http://external.com/image.png" />
</div>
```

---

## 8. エラーコード一覧 / Error Code Reference

### 8.1 検索関連 / Search-related

| コード / Code       | 説明 / Description                            | 対処法 / Solution                  |
| ------------------- | --------------------------------------------- | ---------------------------------- |
| `INVALID_QUERY`     | 空のクエリ / Empty query                      | キーワードを入力 / Enter keywords  |
| `NO_RESULTS`        | 結果なし / No results                         | キーワードを変更 / Change keywords |
| `PATTERN_NOT_FOUND` | パターンが存在しない / Pattern does not exist | IDを確認 / Check ID                |

### 8.2 WebDesign関連 / WebDesign-related

| コード / Code    | 説明 / Description                      | 対処法 / Solution                               |
| ---------------- | --------------------------------------- | ----------------------------------------------- |
| `HTML_TOO_LARGE` | サイズ超過 / Size exceeded              | より単純なページを選択 / Select a simpler page  |
| `INGEST_FAILED`  | ページ収集失敗 / Page collection failed | URLとネットワークを確認 / Check URL and network |

### 8.3 Narrative検索関連 / Narrative Search-related

| コード / Code           | 説明 / Description                                   | 対処法 / Solution                                                                 |
| ----------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| `NO_RESULTS`            | ナラティブ検索結果なし / No narrative search results | フィルターを緩和、`minSimilarity` を下げる / Relax filters, lower `minSimilarity` |
| `INVALID_EMBEDDING`     | Embedding次元数不正 / Invalid embedding dimensions   | 768次元のベクトルを指定 / Specify 768-dim vector                                  |
| `INVALID_MOOD_CATEGORY` | 無効なムードカテゴリ / Invalid mood category         | サポートされるカテゴリを確認 / Check supported categories                         |

### 8.4 フレーム画像分析関連 / Frame Image Analysis-related

| コード / Code          | 説明 / Description                                | 対処法 / Solution                                                                                    |
| ---------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `FRAME_CAPTURE_FAILED` | フレームキャプチャ失敗 / Frame capture failed     | ブラウザの状態を確認、ページの読み込み完了を待つ / Check browser state, wait for page load           |
| `WORKER_TIMEOUT`       | Worker Threadタイムアウト / Worker Thread timeout | フレーム数を削減（`scroll_px_per_frame` を増加）/ Reduce frames (increase `scroll_px_per_frame`)     |
| `OUT_OF_MEMORY`        | メモリ不足 / Out of memory                        | フレーム数削減、または `analyze_frames: false` に設定 / Reduce frames or set `analyze_frames: false` |

### 8.5 コード生成関連 / Code Generation-related

| コード / Code            | 説明 / Description                      | 対処法 / Solution                               |
| ------------------------ | --------------------------------------- | ----------------------------------------------- |
| `CODE_GENERATION_FAILED` | コード生成失敗 / Code generation failed | 単純なパターンを選択 / Select a simpler pattern |

### 8.6 システム関連 / System-related

| コード / Code         | 説明 / Description                      | 対処法 / Solution                |
| --------------------- | --------------------------------------- | -------------------------------- |
| `RATE_LIMIT_EXCEEDED` | レート制限 / Rate limit                 | 1分待つ / Wait 1 minute          |
| `INTERNAL_ERROR`      | 内部エラー / Internal error             | サポートに連絡 / Contact support |
| `VALIDATION_ERROR`    | バリデーションエラー / Validation error | 入力を確認 / Check input         |

---

## 9. ログの確認方法 / How to Check Logs

### 9.1 サーバーログ / Server Logs

```bash
# 開発サーバーのログ / Development server logs
pnpm dev

# ログレベルを詳細に / Increase log verbosity
LOG_LEVEL=debug pnpm dev
```

> **注意 / Note**: MCPサーバーはStdIO transportを使用します。`pnpm dev` で直接MCPサーバーを起動するとStdIOプロトコルと干渉する場合があります。デバッグ目的の場合は、MCPサーバーの stderr 出力を確認するか、セクション 9.3 の方法を使用してください。
>
> The MCP server uses StdIO transport. Running the MCP server directly with `pnpm dev` may interfere with the StdIO protocol. For debugging purposes, check the MCP server's stderr output or use the method described in section 9.3.

### 9.2 ブラウザコンソール / Browser Console

1. ブラウザで `F12` を押す / Press `F12` in browser
2. 「Console」タブを選択 / Select "Console" tab
3. エラーメッセージを確認 / Check error messages

### 9.3 MCPサーバーログ / MCP Server Logs

```bash
# MCPサーバーを直接実行 / Run MCP server directly
node apps/mcp-server/dist/index.js 2>&1 | tee mcp.log
```

---

## 10. よくある質問（FAQ） / Frequently Asked Questions (FAQ)

### Q1: どのブラウザがサポートされていますか？ / Which browsers are supported?

**A:** ReftrixはMCPサーバー + スタンドアロンCLI構成です。`layout.generate_code` で生成したコードを表示する場合は、Chrome 90+, Firefox 88+, Safari 14+, Edge 90+ を推奨します。内部的にはPlaywright（Chromium）でWebページを取得しています。

Reftrix uses an MCP server + standalone CLI architecture. When displaying code generated by `layout.generate_code`, Chrome 90+, Firefox 88+, Safari 14+, Edge 90+ are recommended. Internally, Playwright (Chromium) is used to fetch web pages.

### Q2: 日本語で検索できますか？ / Can I search in Japanese?

**A:** はい、日本語と英語の両方で検索できます。セマンティック検索は多言語対応しています。

Yes, you can search in both Japanese and English. Semantic search supports multiple languages.

### Q3: 商用利用できますか？ / Can I use it commercially?

**A:** Webページのレイアウトパターンは参考用です。実装したコードは自由に使用できます。

Web page layout patterns are for reference. Code you implement is free to use.

### Q4: 収集したWebページの著作権は？ / What about copyright for collected web pages?

**A:** layout.ingestで収集したWebページは参考・分析目的のみです。デザインを参考にして独自実装することを推奨します。

Web pages collected by layout.ingest are for reference and analysis only. Creating your own implementation inspired by the design is recommended.

### Q5: 一度に何件まで収集できますか？ / How many can I collect at once?

**A:** page.batch_analyzeで複数URLを一括解析できます（最大50件、同時1バッチ）。concurrency は 1-5（デフォルト 3）です。進捗は page.getJobStatus に batch_id を渡して確認します。

You can analyze multiple URLs in one batch with page.batch_analyze (up to 50, one batch at a time). concurrency is 1-5 (default 3). Check progress by passing batch_id to page.getJobStatus.

### Q6: レート制限に達した場合は？ / What if I hit the rate limit?

**A:** レスポンスの `retryAfterMs` で示されたミリ秒だけ待ってから再試行してください。レート制限はToken Bucketアルゴリズムで実装されており、analysisツールは10 RPM、searchツールは120 RPM、その他は60 RPMです。`RATE_LIMIT_ENABLED=false` で無効化も可能です。

Wait for the milliseconds indicated by `retryAfterMs` in the response, then retry. Rate limiting uses a Token Bucket algorithm: analysis tools at 10 RPM, search tools at 120 RPM, others at 60 RPM. Disable with `RATE_LIMIT_ENABLED=false`.

### Q7: MCPツールがClaude Desktopで動作しない場合は？ / What if MCP tools don't work in Claude Desktop?

**A:** 設定ファイルのパスが正しいか確認し、MCPサーバーがビルドされているか確認してください。その後、Claude Desktopを完全に再起動してください。

Verify the config file path is correct and the MCP server is built. Then fully restart Claude Desktop.

### Q8: データをバックアップするには？ / How do I back up data?

**A:** `pnpm db:backup` コマンドを使用してください。自動日次バックアップも Docker Compose で有効です（毎日 3:00 AM JST）。

Use the `pnpm db:backup` command. Automatic daily backups are also enabled via Docker Compose (daily at 3:00 AM JST).

```bash
pnpm db:backup                    # 手動バックアップ / Manual backup
pnpm db:restore                   # 最新バックアップからリストア / Restore from latest
```

---

## 11. サポート / Support

### 11.1 問題を報告する前に / Before Reporting an Issue

1. このガイドで解決策を確認 / Check this guide for solutions
2. サーバーログを収集 / Collect server logs
3. エラーメッセージを記録 / Record error messages
4. 再現手順をまとめる / Summarize reproduction steps

### 11.2 報告すべき情報 / Information to Report

- OS・ブラウザのバージョン / OS and browser version
- エラーメッセージ（全文）/ Error message (full text)
- 再現手順 / Reproduction steps
- 関連するログ / Related logs
- スクリーンショット（可能であれば）/ Screenshots (if possible)

### 11.3 連絡先 / Contact

問題が解決しない場合は、GitHubのIssueで報告してください。

If the issue is not resolved, please report it via GitHub Issues.

---

## 関連ガイド / Related Guides

- [はじめに / Getting Started](./01-getting-started.md)
- [MCPツール使用ガイド / MCP Tools Guide](./02-mcp-tools-guide.md)
- [page.analyze詳細ガイド / page.analyze Deep Dive](./03-page-analyze-deep-dive.md)
- [トラブルシューティング / Troubleshooting](./04-troubleshooting.md)
