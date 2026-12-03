# はじめに - Reftrixセットアップガイド / Getting Started - Reftrix Setup Guide

**Version**: 0.5.0
**Updated**: 2026-04-29

---

## 1. 概要 / Overview

このガイドでは、Reftrix MCPサーバーのインストールからセットアップ、動作確認までの手順を説明します。

This guide explains the steps from installing the Reftrix MCP server to setup and verification.

ReftrixはWebデザインを「検索可能なナレッジベース」として集約し、MCPツール + Claudeエージェントを介してレイアウト分析・モーション検出・品質評価を実行するプラットフォームです。Claude DesktopのMCPツールとして利用します。

Reftrix is a platform that aggregates web design as a "searchable knowledge base" and performs layout analysis, motion detection, and quality evaluation via MCP tools + Claude agents. It is used as MCP tools for Claude Desktop.

---

## 2. システム要件 / System Requirements

### 2.1 必須要件 / Required

| 項目 / Item         | 要件 / Requirement                                                                                                                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OS**              | Linux (Ubuntu 20.04+), macOS 12+, Windows 10/11                                                                                                                                                                                                                                          |
| **Node.js**         | 22.23.4 以上（22 系列）、24.22.1 以上（24 系列）、26.12.1 以上（26 系列）/ 22.23.4+, 24.22.1+ or 26.12.1+ (`^22.23.4 \|\| ^24.22.1 \|\| ^26.12.1`)                                                                                                                                       |
| **pnpm**            | 10.x 以上 / 10.x or higher                                                                                                                                                                                                                                                               |
| **PostgreSQL**      | 18.x（pgvector 0.8.x）                                                                                                                                                                                                                                                                   |
| **Redis**           | 7.x 以上（BullMQジョブキュー用）/ 7.x or higher (for BullMQ job queue)                                                                                                                                                                                                                   |
| **Ollama**          | llama3.2-vision モデル（ナラティブ分析・Vision分析用）/ llama3.2-vision model (for narrative & vision analysis)                                                                                                                                                                          |
| **メモリ / Memory** | 16GB RAM 以上推奨（Ollama Vision推論で~10.6GBを一時使用 + Embedding生成に必要。v0.1.2でPhase完了ごとに自動アンロードしメモリを解放）/ 16GB RAM recommended (Ollama Vision temporarily uses ~10.6GB + embedding generation required. v0.1.2 auto-unloads after each phase to free memory) |
| **ディスク / Disk** | 30GB 以上の空き容量（llama3.2-vision: ~7.9GB + ONNXモデル: ~400MB）/ 30GB+ free space (llama3.2-vision: ~7.9GB + ONNX model: ~400MB)                                                                                                                                                     |

### 2.2 推奨環境 / Recommended

| 項目 / Item         | 推奨 / Recommended                                                                                                                                         |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **メモリ / Memory** | 32GB RAM 以上 / 32GB RAM or more                                                                                                                           |
| **CPU**             | 8コア以上 / 8 cores or more                                                                                                                                |
| **SSD**             | 必須（データベースパフォーマンス向上）/ Required (improves database performance)                                                                           |
| **GPU**             | NVIDIA GPU（CUDA 13 対応ドライバ）- Embedding/Vision高速化 / NVIDIA GPU (driver supporting CUDA 13) - Embedding/Vision acceleration                        |
| **Apple Silicon**   | M1/M2/M3+ は自動検出。Metal GPUがネイティブで利用され、追加設定不要 / M1/M2/M3+ auto-detected. Metal GPU used natively, no additional configuration needed |

---

## 3. インストール手順 / Installation Steps

### 3.1 前提条件のインストール / Install Prerequisites

#### Node.js のインストール / Installing Node.js

```bash
# Node Version Manager (nvm) を使用する場合 / Using Node Version Manager (nvm)
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
source ~/.bashrc  # または ~/.zshrc / or ~/.zshrc
nvm install 22.23.4
nvm use 22.23.4
node --version  # v22.23.4 以上を確認 / Verify v22.23.4 or newer
```

#### pnpm のインストール / Installing pnpm

```bash
npm install -g pnpm@10
pnpm --version  # 10.x.x を確認 / Verify 10.x.x
```

#### Ollama のインストール / Installing Ollama

ReftrixはナラティブやVision分析にOllama（llama3.2-vision）を使用します。

Reftrix uses Ollama (llama3.2-vision) for narrative and vision analysis.

```bash
# Linux
curl -fsSL https://ollama.com/install.sh | sh

# macOS（Homebrewの場合 / via Homebrew）
brew install ollama
```

> **Note / 注意**: Linuxでは公式インストールスクリプトがsystemdサービスを自動登録するため、インストール後にOllamaが自動起動します。
>
> On Linux, the official install script registers a systemd service, so Ollama starts automatically after installation.

> **Apple Silicon (M1/M2/M3+)**: OllamaはApple SiliconのMetal GPUを自動で利用します。追加設定は不要です。
>
> Ollama automatically uses Metal GPU on Apple Silicon. No additional configuration is needed.

```bash
# llama3.2-vision モデルをダウンロード（約7.9GB）
# Download the llama3.2-vision model (~7.9GB)
ollama pull llama3.2-vision

# インストール確認 / Verify installation
ollama list
# "llama3.2-vision" が表示されればOK / Should show "llama3.2-vision"
```

Ollamaが起動していない場合:

If Ollama is not running:

```bash
# systemdサービスとして起動 / Start as systemd service
sudo systemctl start ollama

# または直接起動（フォアグラウンド）/ Or start directly (foreground)
ollama serve
```

```bash
# 動作確認 / Verify Ollama is accessible
curl -s http://localhost:11434/api/tags | head -c 200
```

### 3.2 Reftrixのインストール / Installing Reftrix

#### リポジトリのクローン / Clone the Repository

```bash
git clone https://github.com/TKMD/ReftrixMCP.git
cd ReftrixMCP
```

#### 依存関係のインストール / Install Dependencies

```bash
pnpm install
```

> **注意 / Note**: `.npmrc` で `onlyBuiltDependencies` が設定済みのため、`@prisma/client`, `prisma`, `sharp`, `esbuild` のビルドスクリプトは自動的に許可されます。`pnpm approve-builds` は不要です。
>
> `.npmrc` has `onlyBuiltDependencies` pre-configured, so build scripts for `@prisma/client`, `prisma`, `sharp`, `esbuild` are automatically allowed. `pnpm approve-builds` is not needed.

#### Playwrightブラウザのインストール / Install Playwright Browser

Webページのクロール（`page.analyze`、`layout.ingest`）にはChromiumが必要です。

Chromium is required for web page crawling (`page.analyze`, `layout.ingest`).

```bash
pnpm exec playwright install chromium
```

npm パッケージ（`@reftrixmcp/mcp-server`）として使う場合は、どのディレクトリでも次を実行してください。版を固定しているため、同じ revision のブラウザが入ります。

When you use the npm package (`@reftrixmcp/mcp-server`), run the following in any directory. The version is pinned, so the same browser revision is installed.

```bash
npx playwright@1.64.1 install chromium
```

**ブラウザの取得について / Getting the browser**

- (a) ブラウザは本パッケージに含まれず、利用者ご自身が Playwright の配布サーバー（Microsoft）から取得する第三者のソフトウェアです。
- (b) Linux arm64 以外（Linux x64、macOS の Intel / Apple Silicon、Windows x64）では **Google の Chrome for Testing** が入ります。Google の著作物で、Google の利用規約（chrome://terms）に服し、オープンソースではない部品を含みます。Linux arm64 では Chromium が入ります。あわせて ffmpeg（LGPL-2.1-or-later）も取得されます。
- (c) 本プロジェクトの AGPL-3.0-only はこれらのブラウザには及びません。本プロジェクトはブラウザを再配布しません。各ブラウザの利用条件は、取得した利用者に適用されます。
- (d) 版は本パッケージが使う Playwright の版（<!-- gen:ver-playwright -->1.64.1<!-- /gen:ver-playwright -->）に固定しています。版を指定しない `npx playwright install` は別の revision のブラウザを入れることがあります。
- ブラウザは本パッケージの SBOM に含まれません。
- (e) ブラウザは Chromium の sandbox を有効にして起動します。Linux では非特権の user namespace が使えることが前提です（root ではない一般ユーザー、Docker の既定の seccomp ではない、Ubuntu 24.04 以降なら `kernel.apparmor_restrict_unprivileged_userns=0`）。使えない環境では固定文言のエラーになります。対処は [トラブルシューティング 2.13](04-troubleshooting.md) を参照してください。
- (f) **full 版（Google Chrome for Testing。Google の正式ビルドで Chrome 追加利用規約が適用されます。[docs/LICENSE-THIRD-PARTY.md](../LICENSE-THIRD-PARTY.md) を参照）が必要です。** 共有の取り込みブラウザはこのビルド（Playwright の `channel: "chromium"`）で起動し、ネットワーク処理（NetworkService）にも sandbox をかけます。`npx playwright install chromium` は full 版と headless shell の両方を入れます。**`--only-shell` は付けないでください**（full 版が無いと、ブラウザ未導入の固定文言で失敗し、headless shell に黙って切り替えません）。運用者が明示的に headless shell を選ぶ場合だけ、環境変数 `REFTRIX_SHARED_BROWSER_BUILD=headless-shell`（worker の環境と MCP クライアントの `env` の両方）を設定します（ネットワーク処理の sandbox は無効になり、起動のたびに警告が出ます）。

English:

- (a) The browser is not included in this package; it is third-party software you download yourself from Playwright's distribution server (Microsoft).
- (b) On every platform except Linux arm64 (Linux x64, macOS on Intel or Apple Silicon, Windows x64) this installs **Google's Chrome for Testing**, which is Google's software, is subject to Google's Terms of Service (chrome://terms), and contains components that are not open source. On Linux arm64 it installs Chromium. ffmpeg (LGPL-2.1-or-later) is downloaded as well.
- (c) This project's AGPL-3.0-only license does not extend to these browsers, and this project does not redistribute them. Each browser's terms apply to you as the person who downloads it.
- (d) The version is pinned to the Playwright version this package uses (<!-- gen:ver-playwright -->1.64.1<!-- /gen:ver-playwright -->). Running `npx playwright install` without a version may install a browser from a different revision.
- The browser is not part of this package's SBOM.
- (e) The browser starts with the Chromium sandbox on. On Linux this needs unprivileged user namespaces (a non-root user, not Docker's default seccomp, and on Ubuntu 24.04+ `kernel.apparmor_restrict_unprivileged_userns=0`). Where they are unavailable the error is a fixed message; see [Troubleshooting 2.13](04-troubleshooting.md).
- (f) **The full build (Google Chrome for Testing, an official Google build under the Google Chrome Additional Terms of Service; see [docs/LICENSE-THIRD-PARTY.md](../LICENSE-THIRD-PARTY.md)) is required.** The shared ingest browser runs this build (Playwright's `channel: "chromium"`) so that its network service (NetworkService) is sandboxed too. `npx playwright install chromium` installs both the full build and the headless shell. **Do not pass `--only-shell`**: without the full build the call fails with the fixed browser-not-installed message and never silently falls back to the headless shell. Only an operator who explicitly wants the headless shell sets `REFTRIX_SHARED_BROWSER_BUILD=headless-shell` (in both the worker environment and the MCP client `env`; the network-stack sandbox is then off and every launch warns).

npm パッケージを `npm install --ignore-scripts` で入れた場合は Prisma client の生成が走りません。install したディレクトリで次を実行してください。

If you installed the npm package with `npm install --ignore-scripts`, the Prisma client is not generated. Run the following in the directory where you installed it:

```bash
npm rebuild @prisma/client
```

#### 環境変数の設定 / Configure Environment Variables

```bash
cp .env.example .env.local
nano .env.local  # 任意のエディタで編集 / Edit with your preferred editor
```

**.env.local の主要設定 / Key .env.local settings:**

```env
# データベース接続（ポートオフセット: 26432）/ Database connection (port offset: 26432)
DATABASE_URL="postgresql://reftrix:change_me@localhost:26432/reftrix?schema=public"

# Redis接続（ポートオフセット: 27379）/ Redis connection (port offset: 27379)
REDIS_URL="redis://localhost:27379"

# 環境設定 / Environment setting
NODE_ENV=development
```

**Prisma用の環境変数ファイルを作成 / Create environment file for Prisma:**

```bash
# Prisma CLIは .env.local を認識しないため、packages/database/.env が必要です
# Prisma CLI does not read .env.local — packages/database/.env is required
cp .env.local packages/database/.env
```

> **重要 / Important**: Prisma CLIは `.env.local` を読み込みません。`pnpm db:migrate` や `pnpm db:seed` は Prisma 経由で実行されるため、`packages/database/.env` に `DATABASE_URL` が設定されている必要があります。`.env.local` を変更した場合は `packages/database/.env` も更新してください。
>
> **Important**: Prisma CLI does not load `.env.local`. Since `pnpm db:migrate` and `pnpm db:seed` run via Prisma, `DATABASE_URL` must be set in `packages/database/.env`. If you change `.env.local`, also update `packages/database/.env`.

> **Warning**: `change_me` はプレースホルダーです。本番環境では必ず安全なパスワードに変更してください。
>
> **Warning**: `change_me` is a placeholder. Always change it to a secure password in production.

> **重要 / Important**: Reftrixは他プロジェクトとのポート競合を避けるため、21000オフセットを使用しています。
> Reftrix uses a 21000 offset to avoid port conflicts with other projects.
>
> - PostgreSQL: `26432`（標準5432 + 21000 / standard 5432 + 21000）
> - Redis: `27379`（標準6379 + 21000 / standard 6379 + 21000）
> - Prisma Studio: `26555`（標準5555 + 21000 / standard 5555 + 21000）

### 3.3 データベースのセットアップ / Database Setup

#### Dockerを使用する場合（推奨） / Using Docker (Recommended)

> **注意（既存のDockerボリュームがある場合） / Note (if you have existing Docker volumes)**:
> 既にReftrix関連のDockerボリュームが存在する場合（別リポジトリやパスワード変更後など）、パスワード不一致で認証エラー（P1000）が発生します。初回セットアップ前に以下を実行してください:
>
> If Reftrix-related Docker volumes already exist (from another repo or after password changes), authentication will fail (P1000) due to password mismatch. Run the following before first setup:
>
> ```bash
> # 既存のコンテナとボリュームを一括削除（-v でボリュームも削除）
> # Remove existing containers and volumes (-v removes volumes too)
> docker compose -f docker/docker-compose.yml down -v
> ```

```bash
# PostgreSQL + Redis を起動 / Start PostgreSQL + Redis
pnpm docker:up

# PostgreSQLが起動完了するまで待機（約10-15秒）
# Wait for PostgreSQL to be ready (~10-15 seconds)
docker compose -f docker/docker-compose.yml exec postgres pg_isready -U reftrix -d reftrix
# "accepting connections" と表示されるまで再実行 / Re-run until "accepting connections" is shown

# マイグレーション実行 / Run migrations
pnpm db:migrate

# シードデータ投入 / Seed data
pnpm db:seed
```

#### 手動セットアップの場合 / Manual Setup

PostgreSQL 18 + pgvector 0.8 がインストール済みである必要があります。

Requires PostgreSQL 18 + pgvector 0.8 to be already installed.

```bash
# 1. データベースとユーザーの作成（未作成の場合）
#    Create database and user (if not already created)
sudo -u postgres psql -c "CREATE DATABASE reftrix;"
sudo -u postgres psql -c "CREATE USER reftrix WITH PASSWORD 'your_secure_password';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE reftrix TO reftrix;"

# 2. pgvector拡張の有効化 / Enable pgvector extension
sudo -u postgres psql -d reftrix -c "CREATE EXTENSION IF NOT EXISTS vector;"

# 3. マイグレーション実行 / Run migrations
pnpm prisma migrate deploy

# 4. Prisma Client生成 / Generate Prisma Client
pnpm prisma generate
```

**pgvectorの確認 / Verify pgvector:**

```bash
psql -h localhost -p 26432 -U reftrix -d reftrix -c "SELECT extname FROM pg_extension WHERE extname='vector';"
```

正常にインストールされていれば `vector` が表示されます。

If installed correctly, `vector` will be displayed.

---

## 4. MCPサーバーのビルドと設定 / Build and Configure the MCP Server

### 4.1 MCPサーバーのビルド / Build the MCP Server

```bash
# ビルド（全パッケージ）/ Build (all packages)
pnpm build

# または MCPサーバーのみ / Or MCP server only
cd apps/mcp-server
pnpm build
```

### 4.2 ONNXモデル（multilingual-e5-base）/ ONNX Model (multilingual-e5-base)

ReftrixはEmbedding生成に multilingual-e5-base モデル（768次元）を使用します。モデルは初回使用時に `@huggingface/transformers` 経由で自動ダウンロードされます。

Reftrix uses the multilingual-e5-base model (768 dimensions) for embedding generation. The model is automatically downloaded on first use via `@huggingface/transformers`.

| 項目 / Item                        | 詳細 / Details                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| ダウンロードサイズ / Download size | 約400MB / ~400MB                                                                                   |
| キャッシュ先 / Cache location      | `MODEL_CACHE_DIR`（デフォルト: `./.cache/models`）/ `MODEL_CACHE_DIR` (default: `./.cache/models`) |
| 初回所要時間 / First-run time      | 1-3分（ネットワーク速度による）/ 1-3 minutes (depends on network speed)                            |

> **注意 / Note**: 初回のEmbedding操作（`layout.ingest`、`page.analyze`等）はモデルダウンロードのため時間がかかります。2回目以降はキャッシュから読み込まれるため高速です。初回実行時にはインターネット接続が必要です。
>
> The first embedding operation (`layout.ingest`, `page.analyze`, etc.) takes longer due to model download. Subsequent runs load from cache and are fast. An internet connection is required on first run.

### 4.3 DINOv2モデル（visual embedding）/ DINOv2 Model (Visual Embedding)

Part-Level AnalysisのVisual Similarity Search（`part.search` の `searchMode: "visual"`）にはDINOv2 ViT-B/14 ONNXモデルが必要です。以下のコマンドで手動ダウンロードしてください。

Part-Level Analysis Visual Similarity Search (`part.search` with `searchMode: "visual"`) requires the DINOv2 ViT-B/14 ONNX model. Download it manually with the following command.

```bash
pnpm --filter @reftrixmcp/ml download:dinov2
```

| 項目 / Item                        | 詳細 / Details                                                                                                               |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| ダウンロードサイズ / Download size | 約800MB / ~800MB                                                                                                             |
| 保存先 / Save location             | `packages/ml/models/dinov2-base/model.onnx`                                                                                  |
| 検証 / Verification                | SHA-256ハッシュ検証 + ソースホワイトリスト（huggingface.co） / SHA-256 hash verification + source whitelist (huggingface.co) |
| カスタムパス / Custom path         | 環境変数 `DINOV2_MODEL_PATH` で変更可能 / Configurable via `DINOV2_MODEL_PATH` env var                                       |

> **注意 / Note**: DINOv2モデルがない場合でも `page.analyze` は正常に動作します（Graceful Degradation）。text embeddingのみ生成され、visual embeddingはスキップされます。
>
> Without the DINOv2 model, `page.analyze` still works (Graceful Degradation). Only text embeddings are generated; visual embeddings are skipped.

### 4.4 Claude Desktop設定 / Claude Desktop Configuration

Claude DesktopでReftrixのMCPツールを使用するには、設定ファイルを編集します。

To use Reftrix MCP tools in Claude Desktop, edit the configuration file.

**macOS:**

```bash
nano ~/Library/Application\ Support/Claude/claude_desktop_config.json
```

**Linux:**

```bash
nano ~/.config/Claude/claude_desktop_config.json
```

**Windows:**

```
%APPDATA%\Claude\claude_desktop_config.json
```

**設定内容 / Configuration:**

```json
{
  "mcpServers": {
    "reftrix": {
      "command": "node",
      "args": ["/absolute/path/to/reftrix/apps/mcp-server/dist/index.js"],
      "env": {
        "NODE_ENV": "development",
        "DATABASE_URL": "postgresql://reftrix:change_me@localhost:26432/reftrix?schema=public",
        "REDIS_URL": "redis://localhost:27379",
        "OLLAMA_BASE_URL": "http://localhost:11434",
        "OLLAMA_HOST": "http://localhost:11434"
      }
    }
  }
}
```

> **注意 / Note**: `/absolute/path/to/reftrix/` を実際のパスに置き換えてください。/ Replace `/absolute/path/to/reftrix/` with the actual path.

> **重要 / Important**: `NODE_ENV` は必須です。設定しないとサーバーが起動しません。有効な値: `development`, `production`, `test` / `NODE_ENV` is required. The server will not start without it. Valid values: `development`, `production`, `test`

> **Warning**: `change_me` はプレースホルダーです。必ず安全なパスワードに変更してください。/ `change_me` is a placeholder. Always use a secure password.

> **Ollama環境変数 / Ollama env vars**: `OLLAMA_BASE_URL` はMCPサーバープロセスが、`OLLAMA_HOST` はワーカープロセスが使用します。Ollamaをデフォルト以外のポートで実行する場合、両方を同じ値に設定してください。/ `OLLAMA_BASE_URL` is used by the MCP server process; `OLLAMA_HOST` is used by the worker process. Both must match if Ollama runs on a non-default port.

---

## 5. ワーカーの起動 / Start Workers

**v0.4.0 PR7d-2 以降 / v0.4.0 PR7d-2+**: page.analyze ワーカーは MCP サーバー起動時に `WorkerSupervisor` が自動的に fork します。手動起動は通常不要です。手動起動する場合、Redis-based dual-run guard が既存 Worker を検出した場合は `exit(1)` するため、意図的な opt-out として `REFTRIX_ALLOW_MANUAL_WORKER=true` を設定してください（ADR-0011 参照）。

**v0.4.0 PR7d-2+**: The page.analyze worker is auto-forked by `WorkerSupervisor` when the MCP server starts. Manual startup is normally unnecessary. If you do start manually and the MCP server is also running, the Redis-based dual-run guard will `exit(1)`; set `REFTRIX_ALLOW_MANUAL_WORKER=true` to opt out explicitly (see ADR-0011).

```bash
# page.analyzeワーカー手動起動（開発者向け、MCP サーバー未起動時のみ）
# Manual page.analyze worker start (developer-only, when MCP server is not running)
pnpm --filter @reftrixmcp/mcp-server worker:start:page
```

> **Warning / 警告**: ワーカー未起動かつ MCP サーバー未起動の場合、`page.analyze` の結果はDBに保存されません。ジョブはキューに滞留し、ワーカー起動後に処理されます。
>
> **Warning**: Without a running worker (either via MCP server auto-fork or manual start), `page.analyze` results will NOT be saved. Jobs remain queued until a worker starts.

> **重要 / Important**: ワーカープロセスは `.env.local` から `DATABASE_URL` を読み込みます（`loadEnvLocal()` 経由）。`.mcp.json` や `claude_desktop_config.json` の `env` 設定はMCPサーバープロセスにのみ適用され、ワーカープロセスには反映されません。ワーカーが正しくDBに接続するには、プロジェクトルートに `.env.local` が必要です。
>
> **Important**: The worker process reads `DATABASE_URL` from `.env.local` (via `loadEnvLocal()`). The `env` settings in `.mcp.json` or `claude_desktop_config.json` only apply to the MCP server process, not the worker. A `.env.local` file in the project root is required for the worker to connect to the database.

### 5.1 Ollamaの起動確認 / Verify Ollama is Running

ワーカーが正常に動作するためには、Ollamaが起動しており llama3.2-vision モデルが利用可能である必要があります。

The worker requires Ollama to be running with the llama3.2-vision model available.

```bash
# Ollamaが起動しているか確認 / Check if Ollama is running
curl -s http://localhost:11434/api/tags | head -c 200

# モデルが利用可能か確認 / Verify model is available
ollama list
# "llama3.2-vision" が表示されればOK / Should show "llama3.2-vision"
```

> **Note / 注意**: Ollamaのインストールとモデルダウンロードはセクション3.1で完了しています。起動していない場合は `sudo systemctl start ollama` で起動してください。
>
> Ollama installation and model download were completed in section 3.1. If not running, start with `sudo systemctl start ollama`.

---

## 6. 動作確認 / Verification

### 6.1 MCPツールの確認 / Verify MCP Tools

Claude Desktopを再起動し、以下のように依頼してください：

Restart Claude Desktop and make a request like:

```
「このURLのレイアウトを分析して: https://example.com」
"Analyze the layout of this URL: https://example.com"
```

Claudeが `layout.ingest` または `page.analyze` ツールを使用して応答すれば成功です。

If Claude responds using the `layout.ingest` or `page.analyze` tool, the setup is successful.

### 6.2 ヘルスチェック / Health Check

```typescript
// Claude Desktop から / From Claude Desktop
await mcp__reftrix__system_health({ detailed: true });
```

---

## 7. 次のステップ / Next Steps

セットアップが完了したら、以下のガイドを参照して機能を活用してください：

Once setup is complete, refer to the following guides to utilize the features:

- [MCPツール使用ガイド / MCP Tools Usage Guide](./02-mcp-tools-guide.md) - <!-- gen:tool-count -->28<!-- /gen:tool-count -->のMCPツールの使用方法 / How to use the <!-- gen:tool-count -->28<!-- /gen:tool-count --> MCP tools
- [page.analyze詳細ガイド / page.analyze Deep Dive](./03-page-analyze-deep-dive.md) - 統合分析の詳細 / Detailed unified analysis
- [トラブルシューティングガイド / Troubleshooting Guide](./04-troubleshooting.md) - 問題解決 / Problem solving

---

## 8. トラブルシューティング / Troubleshooting

### よくある問題 / Common Issues

#### データベース接続エラー / Database Connection Error

```
Error: P1001: Can't reach database server at `localhost:26432`
```

**解決策 / Solution:**

1. PostgreSQLが起動しているか確認 / Verify PostgreSQL is running
   ```bash
   pnpm docker:up  # または / or sudo systemctl start postgresql
   ```
2. ポート番号が正しいか確認（26432）/ Verify the port number is correct (26432)
3. ユーザー・パスワードが正しいか確認 / Verify username and password

#### MCPサーバーがビルドされていない / MCP Server Not Built

```
Error: Cannot find module '/path/to/apps/mcp-server/dist/index.js'
```

**解決策 / Solution:**

```bash
pnpm build
```

詳細なトラブルシューティングは [トラブルシューティングガイド / Troubleshooting Guide](./04-troubleshooting.md) を参照してください。

---

## 付録 / Appendix

### A. ポート一覧 / Port List

| サービス / Service | ポート / Port | 説明 / Description                                              |
| ------------------ | ------------- | --------------------------------------------------------------- |
| PostgreSQL         | 26432         | データベース（pgvector）/ Database (pgvector)                   |
| Redis              | 27379         | BullMQジョブキューバックエンド / BullMQ job queue backend       |
| Prisma Studio      | 26555         | データベース管理UI / Database management UI                     |
| BullMQ UI          | 21080         | 非同期ジョブ監視ダッシュボード / Async job monitoring dashboard |

### B. 環境変数一覧 / Environment Variables

| 変数名 / Variable                | 説明 / Description                                                                                                                                                                                                                                            | デフォルト値 / Default          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `DATABASE_URL`                   | PostgreSQL接続URL（ポート: 26432）/ PostgreSQL connection URL (port: 26432)                                                                                                                                                                                   | -                               |
| `REDIS_URL`                      | Redis接続URL / Redis connection URL                                                                                                                                                                                                                           | -                               |
| `REDIS_HOST`                     | Redisホスト / Redis host                                                                                                                                                                                                                                      | `localhost`                     |
| `REDIS_PORT`                     | Redisポート / Redis port                                                                                                                                                                                                                                      | `27379`                         |
| `NODE_ENV`                       | 環境（development/production）/ Environment (development/production)                                                                                                                                                                                          | development                     |
| `OLLAMA_BASE_URL`                | Ollama接続URL / Ollama connection URL                                                                                                                                                                                                                         | `http://localhost:11434`        |
| `ONNX_EXECUTION_PROVIDER`        | ONNX実行プロバイダ（cuda/rocm/未設定でCPU）/ ONNX execution provider (cuda/rocm/CPU if unset)                                                                                                                                                                 | -                               |
| `ONNXRUNTIME_NODE_INSTALL`       | onnxruntime-node 1.30 の追加バイナリ取得（skip/cuda12）。CUDA EP は CUDA 13 が必要。`skip` はリポジトリの `.npmrc` による既定 / Extra binary download for onnxruntime-node 1.30 (skip/cuda12); the CUDA EP needs CUDA 13. `skip` is the repo `.npmrc` default | `skip`（clone 時 / repo clone） |
| `WORKER_MAX_JOBS_BEFORE_RESTART` | N件完了後にワーカーを再起動 / Restart worker after N jobs                                                                                                                                                                                                     | `1`                             |

> **注記 / Note**: 上記は主要な環境変数のみです。完全な環境変数リストは `.env.example` を参照してください。
>
> The above lists only the key environment variables. See `.env.example` for the complete list.
>
> **onnxruntime-node（optional dependency）**: `onnxruntime-node` は `optionalDependency` のため、`pnpm install` / `npm install` が既定でインストールします（ML機能 = Embedding生成・DINOv2 visual similarity search を担います）。サポート外プラットフォームでインストールに失敗した場合、または `pnpm install --no-optional` でスキップした場合でも、非ML機能（`layout.ingest` HTML解析、`quality.evaluate`、`layout.inspect` 等）は onnxruntime-node なしで動作します。
>
> **onnxruntime-node (optional dependency)**: `onnxruntime-node` is an `optionalDependency` that `pnpm install` / `npm install` installs by default (it powers the ML features — embedding generation and DINOv2 visual similarity search). If it fails to install on an unsupported platform, or you skip it with `pnpm install --no-optional`, the non-ML features (`layout.ingest` HTML parsing, `quality.evaluate`, `layout.inspect`, etc.) still work without onnxruntime-node.
>
> **CUDA GPU アクセラレーション / CUDA GPU Acceleration**: リポジトリを clone した場合、`.npmrc` により CUDA バイナリのダウンロードはスキップされます。npm パッケージを入れる場合は `ONNXRUNTIME_NODE_INSTALL=skip` を付けてください（npm 11 は `.npmrc` の未知のキーに警告を出すため、環境変数を勧めます）。Embeddingは初期状態でCPUで実行されます。CUDA GPUアクセラレーションの有効化手順は [トラブルシューティング: onnxruntime CUDA検出エラー](04-troubleshooting.md#onnxruntime-cuda-detection) を参照してください。
>
> In a repo clone, `.npmrc` skips the CUDA binary download. When installing the npm package, set `ONNXRUNTIME_NODE_INSTALL=skip` (the environment variable is recommended because npm 11 warns about unknown `.npmrc` keys). Embeddings run on CPU out of the box. For CUDA GPU acceleration setup, see [Troubleshooting: onnxruntime CUDA Detection Error](04-troubleshooting.md#onnxruntime-cuda-detection).

### C. ディレクトリ構造 / Directory Structure

```
reftrix/
├── apps/
│   ├── mcp-server/         # MCPサーバー（28ツール）/ MCP server (28 tools)
│   └── cli/                # スタンドアロンCLI（MCP非依存）/ Standalone CLI (MCP-independent)
├── packages/
│   ├── database/           # Prismaスキーマ・マイグレーション / Prisma schema & migrations
│   ├── core/               # コアドメインロジック / Core domain logic
│   ├── ml/                 # ML/Embeddingサービス / ML/Embedding service
│   ├── webdesign-core/     # Webデザイン解析コア / Web design analysis core
│   └── config/             # 共有設定 / Shared configuration
├── docker/                 # Docker設定 / Docker configuration
├── docs/                   # ドキュメント / Documentation
└── package.json
```
