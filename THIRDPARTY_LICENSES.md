# Third-Party Licenses / サードパーティライセンス

This file lists the third-party dependencies in the production closure of the 5 packages
that ReftrixMCP publishes to npm, along with their respective licenses. ReftrixMCP itself is licensed under the
[GNU Affero General Public License v3.0 (AGPL-3.0-only)](./LICENSE).

このファイルは、ReftrixMCPが npm に公開する 5 つのパッケージの production 依存（閉包）に含まれるサードパーティパッケージとそのライセンスの一覧です。ReftrixMCP自体は [GNU Affero General Public License v3.0 (AGPL-3.0-only)](./LICENSE) でライセンスされています。

This file is a transparency list of those packages and their declared licenses. The full
license texts ship inside each package that npm installs.

このファイルは、それらのパッケージと宣言されたライセンスの透明性のための一覧です。ライセンス全文は、npm がインストールする各パッケージに同梱されています。

---

## License Compatibility Statement / ライセンス互換性に関する声明

All third-party dependencies listed below have been verified for compatibility with
AGPL-3.0-only. Permissive licenses (MIT, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0,
0BSD, BlueOak-1.0.0, CC0-1.0, CC-BY-4.0, MIT-0, Python-2.0) are compatible with
AGPL-3.0 as they impose no copyleft obligations that conflict with the AGPL.

以下に記載されたすべてのサードパーティ依存パッケージは、AGPL-3.0-onlyとの互換性が検証済みです。寛容なライセンス（MIT、ISC、BSD-2-Clause、BSD-3-Clause、Apache-2.0、0BSD、BlueOak-1.0.0、CC0-1.0、CC-BY-4.0、MIT-0、Python-2.0）は、AGPLと矛盾するコピーレフト義務を課さないため、AGPL-3.0と互換性があります。

### Special License Notes / 特記ライセンス事項

- **LGPL-3.0-or-later** (2 packages): `@img/sharp-libvips-linux-x64` and `@img/sharp-libvips-linuxmusl-x64` are pre-built native
  libvips packages. The sharp native addon (a Node.js N-API addon) loads `libvips-cpp.so`,
  an ELF shared library, from this separate package at run time (dynamic linking), so the
  library can be replaced with a modified version. LGPL-3.0-or-later is compatible with
  AGPL-3.0 per the FSF compatibility matrix.

  LGPL-3.0-or-later（2パッケージ）: `@img/sharp-libvips-linux-x64` and `@img/sharp-libvips-linuxmusl-x64` はlibvipsのビルド済みネイティブパッケージです。sharpのネイティブアドオン（Node.js N-APIアドオン）は、この別パッケージにある ELF 共有ライブラリ `libvips-cpp.so` を実行時に読み込みます（動的リンク）。そのためライブラリは修正版に置き換えられます。LGPL-3.0-or-laterはFSF互換性マトリクスに基づきAGPL-3.0と互換性があります。

- **MPL-2.0** (2 packages): The Mozilla Public License 2.0 is a weak copyleft license.
  MPL-2.0 Section 3.3 explicitly permits combining MPL-covered files with files under
  a "Secondary License" (including GPL/AGPL) into a "Larger Work." This makes MPL-2.0
  compatible with AGPL-3.0. The copyleft obligation applies only to individual files,
  not the entire program.

  MPL-2.0（2パッケージ）: Mozilla Public License 2.0は弱いコピーレフトライセンスです。MPL-2.0第3.3条は、MPL適用ファイルを「二次ライセンス」（GPL/AGPLを含む）のファイルと組み合わせて「より大きな著作物」とすることを明示的に許可しています。これによりMPL-2.0はAGPL-3.0と互換性があります。コピーレフト義務は個々のファイルにのみ適用され、プログラム全体には適用されません。

- **Apache-2.0** (25 packages): Compatible with AGPL-3.0 (GPLv3 Section 7 accommodates
  Apache-2.0's patent clause). Where these packages include NOTICE files, their contents
  are preserved in the Apache-2.0 Attribution Notices section below.

  Apache-2.0（25パッケージ）: AGPL-3.0と互換性があります（GPLv3第7条がApache-2.0の特許条項に対応）。これらのパッケージにNOTICEファイルが含まれている場合、その内容は下記のApache-2.0帰属通知セクションに保存されています。

---

## License Summary / ライセンスサマリー

| License                 |   Count | Percentage |
| ----------------------- | ------: | ---------: |
| MIT                     |     201 |      74.2% |
| Apache-2.0              |      25 |       9.2% |
| ISC                     |      13 |       4.8% |
| BSD-2-Clause            |      12 |       4.4% |
| BSD-3-Clause            |       7 |       2.6% |
| BlueOak-1.0.0           |       3 |       1.1% |
| LGPL-3.0-or-later       |       2 |       0.7% |
| MIT-0                   |       2 |       0.7% |
| MPL-2.0                 |       2 |       0.7% |
| (MIT OR CC0-1.0)        |       1 |       0.4% |
| (MPL-2.0 OR Apache-2.0) |       1 |       0.4% |
| 0BSD                    |       1 |       0.4% |
| CC0-1.0                 |       1 |       0.4% |
| **Total**               | **271** |   **100%** |

## Apache-2.0 Attribution Notices / Apache-2.0帰属通知

Per the Apache License 2.0 (Section 4.4), NOTICE file contents from Apache-2.0
licensed dependencies must be preserved. The following NOTICE contents are included:

Apache License 2.0（第4.4条）に基づき、Apache-2.0ライセンスの依存パッケージのNOTICEファイルの内容を保存する必要があります。以下のNOTICE内容が含まれています:

### Playwright (Microsoft)

```
Playwright
Copyright (c) Microsoft Corporation

This software contains code derived from the Puppeteer project
(https://github.com/puppeteer/puppeteer), available under the Apache 2.0 license
(https://github.com/puppeteer/puppeteer/blob/master/LICENSE).
```

---

## Patched Dependency / 変更を加えた依存

`patches/domutils@4.1.2.patch` in this repository modifies domutils 4.1.2 (it adds a re-export to two files). It
applies to this repository's own installs only and is not part of the npm packages. The versions listed in this file
are the ones this repository resolves; an npm install can resolve others (for example parse5 7.3.0 and domutils 3.2.2).

このリポジトリの `patches/domutils@4.1.2.patch` は domutils 4.1.2 を変更します（2 ファイルに再エクスポートを追加）。適用されるのは
このリポジトリでのインストールだけで、npm パッケージには含まれません。この一覧の版はこのリポジトリが解決する版で、npm で入れた
環境では異なることがあります（例: parse5 7.3.0、domutils 3.2.2）。

```text
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## LGPL-3.0-or-later Compliance / LGPL-3.0-or-laterコンプライアンス

The following packages are licensed under LGPL-3.0-or-later:

以下のパッケージはLGPL-3.0-or-laterでライセンスされています:

- `@img/sharp-libvips-linux-x64@1.3.4` (LGPL-3.0-or-later)
- `@img/sharp-libvips-linuxmusl-x64@1.3.4` (LGPL-3.0-or-later)

These are pre-built native packages of the libvips image processing library, used by
sharp. The sharp native addon (a Node.js N-API addon) loads `libvips-cpp.so`, an ELF
shared library shipped in the separate libvips package, at run time. The libvips package
can therefore be replaced with a modified version, which is what the LGPL asks for.

これらはsharpが使用するlibvips画像処理ライブラリのビルド済みネイティブパッケージです。sharpのネイティブアドオン（Node.js N-APIアドオン）は、別パッケージのlibvipsに入っている ELF 共有ライブラリ `libvips-cpp.so` を実行時に読み込みます。そのためlibvipsのパッケージは修正版に置き換えられ、これがLGPLの求める点です。

sharpのlibvipsバイナリはプラットフォーム別のパッケージとして配布されます（上記はこのインストール環境で解決された分）。macOSやlinux arm64などのlibvipsパッケージ（`@img/sharp-libvips-*`）も同じくLGPL-3.0-or-laterで、共有ライブラリとして動的に読み込まれます。Windowsのsharpパッケージ（`@img/sharp-win32-*`）はlibvipsのDLLを同じパッケージに同梱するため`Apache-2.0 AND LGPL-3.0-or-later`と表記されますが、DLLとして動的に読み込まれる点は同じです。wasm32のsharpパッケージ（`@img/sharp-wasm32`、`Apache-2.0 AND LGPL-3.0-or-later AND MIT`）はlibvipsを1つのWebAssemblyモジュールに組み込んでおり、動的リンクではありません。本プロジェクトはいずれのパッケージも同梱・再配布せず、利用者のnpmが公開元から直接取得します。そのためLGPLが頒布者に求める義務（静的に組み込んだ場合に再リンクの手段を提供することを含む）は本プロジェクトには生じません。

sharp's libvips binaries are distributed as platform-specific packages (the ones above are those resolved in this install environment). The libvips packages for other platforms such as macOS and linux arm64 (`@img/sharp-libvips-*`) are likewise LGPL-3.0-or-later and are loaded dynamically as shared libraries. The Windows sharp packages (`@img/sharp-win32-*`) bundle the libvips DLLs in the same package and are therefore labelled `Apache-2.0 AND LGPL-3.0-or-later`; the DLLs are still loaded dynamically. The wasm32 sharp package (`@img/sharp-wasm32`, `Apache-2.0 AND LGPL-3.0-or-later AND MIT`) compiles libvips into a single WebAssembly module, so it is not dynamically linked. This project does not bundle or redistribute any of these packages; the user's npm fetches them directly from their publisher, so the LGPL duties that fall on a distributor (including providing a means to relink a statically combined library) do not arise for this project.

---

## Detailed Package List / パッケージ詳細一覧

Packages are grouped by license type and sorted alphabetically.

パッケージはライセンス種別ごとにグループ化され、アルファベット順にソートされています。

### MIT (201 packages)

- **@acemir/cssom** v0.9.31 - Nikita Vasilyev
  - https://github.com/acemir/CSSOM
- **@asamuzakjp/css-color** v4.1.1 - asamuzaK
  - https://github.com/asamuzaK/cssColor#readme
- **@asamuzakjp/dom-selector** v6.7.6 - asamuzaK
  - https://github.com/asamuzaK/domSelector#readme
- **@asamuzakjp/nwsapi** v2.3.9 - Diego Perini
  - http://javascript.nwbox.com/nwsapi/
- **@babel/helper-string-parser** v7.29.14 - The Babel Team
  - https://babel.dev/docs/en/next/babel-helper-string-parser
- **@babel/helper-validator-identifier** v7.29.7 - The Babel Team
  - https://github.com/babel/babel
- **@babel/parser** v7.29.14 - The Babel Team
  - https://babel.dev/docs/en/next/babel-parser
- **@babel/types** v7.29.14 - The Babel Team
  - https://babel.dev/docs/en/next/babel-types
- **@bull-board/api** v6.20.6 - felixmosh
  - https://github.com/felixmosh/bull-board
- **@bull-board/express** v6.20.6 - felixmosh
  - https://github.com/felixmosh/bull-board
- **@bull-board/ui** v6.20.6 - felixmosh
  - https://github.com/felixmosh/bull-board
- **@csstools/css-calc** v2.1.4
  - https://github.com/csstools/postcss-plugins/tree/main/packages/css-calc#readme
- **@csstools/css-color-parser** v3.1.0
  - https://github.com/csstools/postcss-plugins/tree/main/packages/css-color-parser#readme
- **@csstools/css-parser-algorithms** v3.0.5
  - https://github.com/csstools/postcss-plugins/tree/main/packages/css-parser-algorithms#readme
- **@csstools/css-tokenizer** v3.0.4
  - https://github.com/csstools/postcss-plugins/tree/main/packages/css-tokenizer#readme
- **@hono/node-server** v2.1.11 - Yusuke Wada
  - https://github.com/honojs/node-server
- **@huggingface/jinja** v0.5.11 - Hugging Face
  - https://github.com/huggingface/huggingface.js
- **@img/colour** v1.1.0
  - https://github.com/lovell/colour
- **@ioredis/commands** v1.5.0 - Zihua Li
  - https://github.com/ioredis/commands
- **@modelcontextprotocol/sdk** v1.32.1 - Anthropic, PBC
  - https://modelcontextprotocol.io
- **@msgpackr-extract/msgpackr-extract-linux-x64** v3.0.3 - Kris Zyp
  - http://github.com/kriszyp/msgpackr-extract
- **@standard-schema/spec** v1.1.0 - Colin McDonnell
  - https://standardschema.dev
- **@types/node** v22.19.6
  - https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node
- **@types/trusted-types** v2.0.7
  - https://github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/trusted-types
- **accepts** v2.0.0
  - https://github.com/jshttp/accepts
- **adm-zip** v0.6.1 - Nasca Iacob
  - https://github.com/cthackers/adm-zip
- **agent-base** v7.1.4 - Nathan Rajlich
  - https://github.com/TooTallNate/proxy-agents
- **ajv** v8.20.0 - Evgeny Poberezkin
  - https://ajv.js.org
- **ajv-formats** v3.0.1 - Evgeny Poberezkin
  - https://github.com/ajv-validator/ajv-formats#readme
- **async** v3.2.6 - Caolan McMahon
  - https://caolan.github.io/async/
- **balanced-match** v4.0.4
  - https://github.com/juliangruber/balanced-match
- **bidi-js** v1.0.3 - Jason Johnston
  - https://github.com/lojjic/bidi-js
- **body-parser** v2.4.0
  - https://github.com/expressjs/body-parser
- **brace-expansion** v5.0.12
  - https://github.com/juliangruber/brace-expansion
- **bullmq** v5.66.5 - Taskforce.sh Inc.
  - https://bullmq.io/
- **bytes** v3.1.2 - TJ Holowaychuk
  - https://github.com/visionmedia/bytes.js
- **c12** v3.1.0
  - https://github.com/unjs/c12
- **call-bind-apply-helpers** v1.0.2 - Jordan Harband
  - https://github.com/ljharb/call-bind-apply-helpers#readme
- **call-bound** v1.0.4 - Jordan Harband
  - https://github.com/ljharb/call-bound#readme
- **cheerio** v1.2.0 - Matt Mueller
  - https://cheerio.js.org/
- **chokidar** v4.0.3 - Paul Miller
  - https://github.com/paulmillr/chokidar
- **citty** v0.1.6
  - https://github.com/unjs/citty
- **confbox** v0.2.2
  - https://github.com/unjs/confbox
- **consola** v3.4.2
  - https://github.com/unjs/consola
- **content-disposition** v1.0.1 - Douglas Christopher Wilson
  - https://github.com/jshttp/content-disposition
- **content-type** v1.0.5 - Douglas Christopher Wilson
  - https://github.com/jshttp/content-type
- **content-type** v2.1.0 - Douglas Christopher Wilson
  - https://github.com/jshttp/content-type
- **cookie** v0.7.2 - Roman Shtylman
  - https://github.com/jshttp/cookie
- **cookie-signature** v1.2.2 - TJ Holowaychuk
  - https://github.com/visionmedia/node-cookie-signature
- **cors** v2.8.5 - Troy Goode
  - https://github.com/expressjs/cors
- **cron-parser** v5.10.7 - Harri Siirak
  - https://github.com/harrisiirak/cron-parser
- **cross-spawn** v7.1.2 - André Cruz
  - https://github.com/moxystudio/node-cross-spawn
- **css-tree** v3.1.0 - Roman Dvornov
  - https://github.com/csstree/csstree
- **cssstyle** v5.3.7
  - https://github.com/jsdom/cssstyle
- **culori** v4.0.2 - Dan Burzo
- **data-urls** v6.0.0 - Domenic Denicola
  - https://github.com/jsdom/data-urls
- **debug** v4.4.3 - Josh Junon
  - https://github.com/debug-js/debug
- **decimal.js** v10.6.0 - Michael Mclaughlin
  - https://github.com/MikeMcl/decimal.js
- **define-data-property** v1.1.4 - Jordan Harband
  - https://github.com/ljharb/define-data-property#readme
- **define-properties** v1.2.1 - Jordan Harband
  - https://github.com/ljharb/define-properties
- **defu** v6.1.6
  - https://github.com/unjs/defu
- **depd** v2.0.0 - Douglas Christopher Wilson
  - https://github.com/dougwilson/nodejs-depd
- **destr** v2.0.5
  - https://github.com/unjs/destr
- **dom-serializer** v3.2.0 - Felix Boehm
  - https://github.com/cheeriojs/dom-serializer
- **dunder-proto** v1.0.1 - Jordan Harband
  - https://github.com/es-shims/dunder-proto#readme
- **ee-first** v1.1.1 - Jonathan Ong
  - https://github.com/jonathanong/ee-first
- **effect** v3.22.5
  - https://effect.website
- **empathic** v2.0.0 - Luke Edwards
  - https://github.com/lukeed/empathic
- **encodeurl** v2.0.0
  - https://github.com/pillarjs/encodeurl
- **encoding-sniffer** v0.2.1 - Felix Boehm
  - https://github.com/fb55/encoding-sniffer
- **es-define-property** v1.0.1 - Jordan Harband
  - https://github.com/ljharb/es-define-property#readme
- **es-errors** v1.3.0 - Jordan Harband
  - https://github.com/ljharb/es-errors#readme
- **es-object-atoms** v1.1.1 - Jordan Harband
  - https://github.com/ljharb/es-object-atoms#readme
- **escape-html** v1.0.3
  - https://github.com/component/escape-html
- **escape-string-regexp** v4.0.0 - Sindre Sorhus
  - https://github.com/sindresorhus/escape-string-regexp
- **etag** v1.8.1
  - https://github.com/jshttp/etag
- **eventsource** v3.0.7 - Espen Hovlandsdal
  - https://github.com/EventSource/eventsource#readme
- **eventsource-parser** v3.0.6 - Espen Hovlandsdal
  - https://github.com/rexxars/eventsource-parser#readme
- **express** v5.2.1 - TJ Holowaychuk
  - https://expressjs.com/
- **express-rate-limit** v8.3.0 - Nathan Friedly
  - https://github.com/express-rate-limit/express-rate-limit
- **exsolve** v1.0.8
  - https://github.com/unjs/exsolve
- **fast-check** v3.23.2 - Nicolas DUBIEN
  - https://fast-check.dev/
- **fast-deep-equal** v3.1.3 - Evgeny Poberezkin
  - https://github.com/epoberezkin/fast-deep-equal#readme
- **finalhandler** v2.1.1 - Douglas Christopher Wilson
  - https://github.com/pillarjs/finalhandler
- **forwarded** v0.2.0
  - https://github.com/jshttp/forwarded
- **fresh** v2.0.0 - TJ Holowaychuk
  - https://github.com/jshttp/fresh
- **function-bind** v1.1.2 - Raynos
  - https://github.com/Raynos/function-bind
- **get-intrinsic** v1.3.0 - Jordan Harband
  - https://github.com/ljharb/get-intrinsic#readme
- **get-proto** v1.0.1 - Jordan Harband
  - https://github.com/ljharb/get-proto#readme
- **giget** v2.0.0
  - https://github.com/unjs/giget
- **globalthis** v1.0.4 - Jordan Harband
  - https://github.com/ljharb/System.global
- **gopd** v1.2.0 - Jordan Harband
  - https://github.com/ljharb/gopd#readme
- **has-property-descriptors** v1.0.2 - Jordan Harband
  - https://github.com/inspect-js/has-property-descriptors#readme
- **has-symbols** v1.1.0 - Jordan Harband
  - https://github.com/ljharb/has-symbols#readme
- **hasown** v2.0.2 - Jordan Harband
  - https://github.com/inspect-js/hasOwn#readme
- **hono** v4.13.26 - Yusuke Wada
  - https://hono.dev
- **html-encoding-sniffer** v4.0.0 - Domenic Denicola
  - https://github.com/jsdom/html-encoding-sniffer
- **htmlparser2** v10.1.0 - Felix Boehm
  - https://github.com/fb55/htmlparser2
- **http-errors** v2.0.1 - Jonathan Ong
  - https://github.com/jshttp/http-errors
- **http-proxy-agent** v7.0.2 - Nathan Rajlich
  - https://github.com/TooTallNate/proxy-agents
- **https-proxy-agent** v7.0.6 - Nathan Rajlich
  - https://github.com/TooTallNate/proxy-agents
- **iconv-lite** v0.6.3 - Alexander Shtuchkin
  - https://github.com/ashtuchkin/iconv-lite
- **iconv-lite** v0.7.3 - Alexander Shtuchkin
  - https://github.com/pillarjs/iconv-lite
- **ioredis** v5.9.1 - Zihua Li
  - https://github.com/luin/ioredis
- **ioredis** v5.9.2 - Zihua Li
  - https://github.com/luin/ioredis
- **ip-address** v10.7.4 - Beau Gunderson
  - https://github.com/beaugunderson/ip-address
- **ipaddr.js** v1.9.1 - whitequark
  - https://github.com/whitequark/ipaddr.js
- **is-potential-custom-element-name** v1.0.1 - Mathias Bynens
  - https://github.com/mathiasbynens/is-potential-custom-element-name
- **is-promise** v4.0.0 - ForbesLindesay
  - https://github.com/then/is-promise
- **jiti** v2.6.1
  - https://github.com/unjs/jiti
- **jose** v6.1.3 - Filip Skokan
  - https://github.com/panva/jose
- **jsdom** v27.2.0
  - https://github.com/jsdom/jsdom
- **json-schema-traverse** v1.0.0 - Evgeny Poberezkin
  - https://github.com/epoberezkin/json-schema-traverse#readme
- **lodash** v4.18.1 - John-David Dalton
  - https://lodash.com/
- **lodash.defaults** v4.2.0 - John-David Dalton
  - https://lodash.com/
- **lodash.isarguments** v3.1.0 - John-David Dalton
  - https://lodash.com/
- **luxon** v3.7.2 - Isaac Cambron
  - https://github.com/moment/luxon
- **magicast** v0.3.5
  - https://github.com/unjs/magicast
- **matcher** v4.0.0 - Sindre Sorhus
  - https://github.com/sindresorhus/matcher
- **math-intrinsics** v1.1.0 - Jordan Harband
  - https://github.com/es-shims/math-intrinsics#readme
- **media-typer** v1.1.0 - Douglas Christopher Wilson
  - https://github.com/jshttp/media-typer
- **merge-descriptors** v2.0.0
  - https://github.com/sindresorhus/merge-descriptors
- **mime-db** v1.54.0
  - https://github.com/jshttp/mime-db
- **mime-types** v3.0.2
  - https://github.com/jshttp/mime-types
- **ms** v2.1.3
  - https://github.com/vercel/ms
- **msgpackr** v1.11.5 - Kris Zyp
  - http://github.com/kriszyp/msgpackr
- **msgpackr-extract** v3.0.3 - Kris Zyp
  - http://github.com/kriszyp/msgpackr-extract
- **negotiator** v1.0.0
  - https://github.com/jshttp/negotiator
- **node-abort-controller** v3.1.1 - Steve Faulkner
  - https://github.com/southpolesteve/node-abort-controller#readme
- **node-fetch-native** v1.6.7
  - https://github.com/unjs/node-fetch-native
- **node-gyp-build-optional-packages** v5.2.2 - Mathias Buus
  - https://github.com/prebuild/node-gyp-build
- **nypm** v0.6.2
  - https://github.com/unjs/nypm
- **object-assign** v4.1.1 - Sindre Sorhus
  - https://github.com/sindresorhus/object-assign
- **object-inspect** v1.13.4 - James Halliday
  - https://github.com/inspect-js/object-inspect
- **object-keys** v1.1.1 - Jordan Harband
  - https://github.com/ljharb/object-keys
- **ohash** v2.0.11
  - https://github.com/unjs/ohash
- **on-finished** v2.4.1
  - https://github.com/jshttp/on-finished
- **onnxruntime-common** v1.30.0 - fs-eire
  - https://github.com/Microsoft/onnxruntime
- **onnxruntime-common** v1.31.0-dev.20260911-2a43ec07e - fs-eire
  - https://github.com/Microsoft/onnxruntime
- **onnxruntime-node** v1.30.0 - fs-eire
  - https://github.com/Microsoft/onnxruntime
- **onnxruntime-web** v1.31.0-dev.20260914-8d85527a0 - fs-eire
  - https://github.com/Microsoft/onnxruntime
- **p-limit** v3.1.0 - Sindre Sorhus
  - https://github.com/sindresorhus/p-limit
- **parse5** v8.1.1 - Ivan Nikulin
  - https://parse5.js.org
- **parse5-htmlparser2-tree-adapter** v8.0.2 - Ivan Nikulin
  - https://parse5.js.org
- **parse5-parser-stream** v8.1.1 - Ivan Nikulin
  - https://parse5.js.org
- **parseurl** v1.3.3
  - https://github.com/pillarjs/parseurl
- **path-key** v3.1.1 - Sindre Sorhus
  - https://github.com/sindresorhus/path-key
- **path-to-regexp** v8.4.1
  - https://github.com/pillarjs/path-to-regexp
- **pathe** v2.0.3
  - https://github.com/unjs/pathe
- **perfect-debounce** v1.0.0
  - https://github.com/unjs/perfect-debounce
- **pkce-challenge** v5.0.1 - crouchcd
  - https://github.com/crouchcd/pkce-challenge#readme
- **pkg-types** v2.3.0
  - https://github.com/unjs/pkg-types
- **platform** v1.3.6 - Benjamin Tan
  - https://github.com/bestiejs/platform.js
- **pngjs** v7.0.0
  - https://github.com/lukeapage/pngjs
- **postcss-value-parser** v4.2.0 - Bogdan Chadkin
  - https://github.com/TrySound/postcss-value-parser
- **proxy-addr** v2.0.8 - Douglas Christopher Wilson
  - https://github.com/jshttp/proxy-addr
- **punycode** v2.3.1 - Mathias Bynens
  - https://mths.be/punycode
- **pure-rand** v6.1.0 - Nicolas DUBIEN
  - https://github.com/dubzzz/pure-rand#readme
- **range-parser** v1.2.1 - TJ Holowaychuk
  - https://github.com/jshttp/range-parser
- **raw-body** v3.0.2 - Jonathan Ong
  - https://github.com/stream-utils/raw-body
- **rc9** v2.1.2
  - https://github.com/unjs/rc9
- **readdirp** v4.1.2 - Thorsten Lorenz
  - https://github.com/paulmillr/readdirp
- **redis-errors** v1.2.0 - Ruben Bridgewater
  - https://github.com/NodeRedis/redis-errors#readme
- **redis-info** v3.1.0 - Francois-Guillaume Ribreau
  - https://github.com/FGRibreau/node-redis-info
- **redis-parser** v3.0.0 - Ruben Bridgewater
  - https://github.com/NodeRedis/node-redis-parser#readme
- **require-from-string** v2.0.2 - Vsevolod Strukchinsky
  - https://github.com/floatdrop/require-from-string
- **robots-parser** v3.0.1 - Sam Clarke
  - https://github.com/samclarke/robots-parser
- **router** v2.2.0 - Douglas Christopher Wilson
  - https://github.com/pillarjs/router
- **safer-buffer** v2.1.2 - Nikita Skovoroda
  - https://github.com/ChALkeR/safer-buffer
- **send** v1.2.1 - TJ Holowaychuk
  - https://github.com/pillarjs/send
- **serialize-error** v8.1.0 - Sindre Sorhus
  - https://github.com/sindresorhus/serialize-error
- **serve-static** v2.2.1 - Douglas Christopher Wilson
  - https://github.com/expressjs/serve-static
- **shebang-command** v2.0.0 - Kevin Mårtensson
  - https://github.com/kevva/shebang-command
- **shebang-regex** v3.0.0 - Sindre Sorhus
  - https://github.com/sindresorhus/shebang-regex
- **side-channel** v1.1.1 - Jordan Harband
  - https://github.com/ljharb/side-channel#readme
- **side-channel-list** v1.0.1 - Jordan Harband
  - https://github.com/ljharb/side-channel-list#readme
- **side-channel-map** v1.0.1 - Jordan Harband
  - https://github.com/ljharb/side-channel-map#readme
- **side-channel-weakmap** v1.0.2 - Jordan Harband
  - https://github.com/ljharb/side-channel-weakmap#readme
- **standard-as-callback** v2.1.0 - luin
  - https://github.com/luin/asCallback#readme
- **statuses** v2.0.2
  - https://github.com/jshttp/statuses
- **symbol-tree** v3.2.4 - Joris van der Wel
  - https://github.com/jsdom/js-symbol-tree#symbol-tree
- **tinyexec** v1.0.2 - James Garbutt
  - https://github.com/tinylibs/tinyexec#readme
- **tldts** v7.0.19 - Rémi Berson
  - https://github.com/remusao/tldts#readme
- **tldts-core** v7.0.19 - Rémi Berson
  - https://github.com/remusao/tldts#readme
- **toidentifier** v1.0.1 - Douglas Christopher Wilson
  - https://github.com/component/toidentifier
- **tr46** v6.0.0 - Sebastian Mayr
  - https://github.com/jsdom/tr46
- **type-is** v2.0.1
  - https://github.com/jshttp/type-is
- **type-is** v2.1.0
  - https://github.com/jshttp/type-is
- **undici** v7.30.1
  - https://undici.nodejs.org
- **undici-types** v6.21.0
  - https://undici.nodejs.org
- **unpipe** v1.0.0 - Douglas Christopher Wilson
  - https://github.com/stream-utils/unpipe
- **uuid** v14.0.0
  - https://github.com/uuidjs/uuid
- **vary** v1.1.2 - Douglas Christopher Wilson
  - https://github.com/jshttp/vary
- **w3c-xmlserializer** v5.0.0
  - https://github.com/jsdom/w3c-xmlserializer
- **whatwg-encoding** v3.1.1 - Domenic Denicola
  - https://github.com/jsdom/whatwg-encoding
- **whatwg-mimetype** v4.0.0 - Domenic Denicola
  - https://github.com/jsdom/whatwg-mimetype
- **whatwg-url** v15.1.0 - Sebastian Mayr
  - https://github.com/jsdom/whatwg-url
- **ws** v8.23.1 - Einar Otto Stangvik
  - https://github.com/websockets/ws
- **xmlchars** v2.2.0 - Louis-Dominique Dubeau
  - https://github.com/lddubeau/xmlchars
- **yocto-queue** v0.1.0 - Sindre Sorhus
  - https://github.com/sindresorhus/yocto-queue
- **zod** v4.6.7 - Colin McDonnell
  - https://zod.dev

### Apache-2.0 (25 packages)

- **@huggingface/tokenizers** v0.2.0 - Hugging Face
  - https://github.com/huggingface/tokenizers.js#readme
- **@huggingface/transformers** v4.3.2 - Hugging Face
  - https://github.com/huggingface/transformers.js#readme
- **@img/sharp-linux-x64** v0.35.5 - Lovell Fuller
  - https://sharp.pixelplumbing.com
- **@img/sharp-linuxmusl-x64** v0.35.5 - Lovell Fuller
  - https://sharp.pixelplumbing.com
- **@prisma/client** v6.19.2 - Tim Suchanek
  - https://www.prisma.io
- **@prisma/config** v6.19.2 - Alberto Schiabel
  - https://github.com/prisma/prisma
- **@prisma/debug** v6.19.2 - Tim Suchanek
  - https://www.prisma.io
- **@prisma/engines** v6.19.2 - Tim Suchanek
  - https://github.com/prisma/prisma
- **@prisma/engines-version** v7.1.1-3.c2990dca591cba766e3b7ef5d9e8a84796e47ab7 - Tim Suchanek
  - https://github.com/prisma/engines-wrapper
- **@prisma/fetch-engine** v6.19.2 - Tim Suchanek
  - https://www.prisma.io
- **@prisma/get-platform** v6.19.2 - Tim Suchanek
  - https://www.prisma.io
- **cluster-key-slot** v1.1.2 - Mike Diarmid
  - https://github.com/Salakar/cluster-key-slot#readme
- **denque** v2.1.0 - Invertase
  - https://docs.page/invertase/denque
- **detect-libc** v2.1.2 - Lovell Fuller
  - https://github.com/lovell/detect-libc
- **ejs** v3.1.10 - Matthew Eernisse
  - https://github.com/mde/ejs
- **filelist** v1.0.6 - Matthew Eernisse
  - https://github.com/mde/filelist
- **flatbuffers** v25.9.23 - The FlatBuffers project
  - https://google.github.io/flatbuffers/
- **jake** v10.9.4 - Matthew Eernisse
  - https://github.com/jakejs/jake
- **long** v5.3.2 - Daniel Wirtz
  - https://github.com/dcodeIO/long.js
- **playwright** v1.64.1 - Microsoft Corporation
  - https://playwright.dev
- **playwright-core** v1.64.1 - Microsoft Corporation
  - https://playwright.dev
- **prisma** v6.19.2 - Tim Suchanek
  - https://www.prisma.io
- **sharp** v0.35.5 - Lovell Fuller
  - https://sharp.pixelplumbing.com
- **typescript** v5.9.3 - Microsoft Corp.
  - https://www.typescriptlang.org/
- **xml-name-validator** v5.0.0 - Domenic Denicola
  - https://github.com/jsdom/xml-name-validator

### ISC (13 packages)

- **boolbase** v1.0.0 - Felix Boehm
  - https://github.com/fb55/boolbase
- **guid-typescript** v1.0.9 - nicolas
  - https://github.com/NicolasDeveloper/guid-typescript
- **inherits** v2.0.4
  - https://github.com/isaacs/inherits
- **isexe** v2.0.0 - Isaac Z. Schlueter
  - https://github.com/isaacs/isexe#readme
- **once** v1.4.0 - Isaac Z. Schlueter
  - https://github.com/isaacs/once
- **picocolors** v1.1.1 - Alexey Raspopov
  - https://github.com/alexeyraspopov/picocolors
- **pixelmatch** v6.0.0 - Vladimir Agafonkin
  - https://github.com/mapbox/pixelmatch#readme
- **saxes** v6.0.0 - Louis-Dominique Dubeau
  - https://github.com/lddubeau/saxes
- **semver** v7.8.6 - GitHub Inc.
  - https://github.com/npm/node-semver
- **setprototypeof** v1.2.0 - Wes Todd
  - https://github.com/wesleytodd/setprototypeof
- **which** v2.0.2 - Isaac Z. Schlueter
  - https://github.com/isaacs/node-which
- **wrappy** v1.0.2 - Isaac Z. Schlueter
  - https://github.com/npm/wrappy
- **zod-to-json-schema** v3.25.1 - Stefan Terdell
  - https://github.com/StefanTerdell/zod-to-json-schema

### BSD-2-Clause (12 packages)

- **cheerio-select** v2.1.0 - Felix Boehm
  - https://github.com/cheeriojs/cheerio-select
- **css-select** v5.2.2 - Felix Boehm
  - https://github.com/fb55/css-select
- **css-what** v8.1.0 - Felix Böhm
  - https://github.com/fb55/css-what
- **domelementtype** v3.0.0 - Felix Boehm
  - https://github.com/fb55/domelementtype
- **domhandler** v6.0.1 - Felix Boehm
  - https://github.com/fb55/domhandler
- **domutils** v4.1.2 - Felix Boehm
  - https://github.com/fb55/domutils
- **dotenv** v16.6.1
  - https://github.com/motdotla/dotenv#readme
- **entities** v7.0.1 - Felix Boehm
  - https://github.com/fb55/entities
- **entities** v9.0.0 - Felix Boehm
  - https://github.com/fb55/entities
- **json-schema-typed** v8.0.2 - Remy Rylan
  - https://github.com/RemyRylan/json-schema-typed/tree/main/dist/node
- **nth-check** v2.1.1 - Felix Boehm
  - https://github.com/fb55/nth-check
- **webidl-conversions** v8.0.1 - Domenic Denicola
  - https://github.com/jsdom/webidl-conversions

### BSD-3-Clause (7 packages)

- **deepmerge-ts** v8.0.2 - Rebecca Stevens
  - https://github.com/RebeccaStevens/deepmerge-ts#readme
- **fast-uri** v3.1.9 - Vincent Le Goff
  - https://github.com/fastify/fast-uri
- **global-agent** v4.1.6 - Gajus Kuizinas
  - https://github.com/gajus/global-agent
- **protobufjs** v8.8.1 - Daniel Wirtz
  - https://github.com/protobufjs/protobuf.js
- **qs** v6.16.1
  - https://github.com/ljharb/qs
- **source-map-js** v1.2.2 - Valentin 7rulnik Semirulnik
  - https://github.com/7rulnik/source-map-js
- **tough-cookie** v6.0.0 - Jeremy Stashewsky
  - https://github.com/salesforce/tough-cookie

### BlueOak-1.0.0 (3 packages)

- **@isaacs/nonrecursive-glob-match** v1.1.0
- **lru-cache** v11.2.7 - Isaac Z. Schlueter
  - https://github.com/isaacs/node-lru-cache
- **minimatch** v11.0.10 - Isaac Z. Schlueter
  - https://github.com/isaacs/minimatch

### LGPL-3.0-or-later (2 packages)

- **@img/sharp-libvips-linux-x64** v1.3.4 - Lovell Fuller
  - https://sharp.pixelplumbing.com
- **@img/sharp-libvips-linuxmusl-x64** v1.3.4 - Lovell Fuller
  - https://sharp.pixelplumbing.com

### MIT-0 (2 packages)

- **@csstools/color-helpers** v5.1.0
  - https://github.com/csstools/postcss-plugins/tree/main/packages/color-helpers#readme
- **@csstools/css-syntax-patches-for-csstree** v1.0.25
  - https://github.com/csstools/postcss-plugins/tree/main/packages/css-syntax-patches-for-csstree#readme

### MPL-2.0 (2 packages)

- **@axe-core/playwright** v4.11.0
  - https://github.com/dequelabs/axe-core-npm
- **axe-core** v4.11.1
  - https://www.deque.com/axe/

### (MIT OR CC0-1.0) (1 package)

- **type-fest** v0.20.2 - Sindre Sorhus
  - https://github.com/sindresorhus/type-fest

### (MPL-2.0 OR Apache-2.0) (1 package)

- **dompurify** v3.5.1 - Dr.-Ing. Mario Heiderich, Cure53
  - https://github.com/cure53/DOMPurify

### 0BSD (1 package)

- **tslib** v2.8.1 - Microsoft Corp.
  - https://www.typescriptlang.org/

### CC0-1.0 (1 package)

- **mdn-data** v2.12.2 - Mozilla Developer Network
  - https://developer.mozilla.org

---

## Generation Details / 生成情報

- **Tool / ツール**: `pnpm licenses list --prod --json`
- **Scope / 対象範囲**: Production closure of the 5 packages published to npm, as resolved in the installed tree; development tools are not included / npm に公開する 5 パッケージの production 依存の閉包（インストール済みツリーで解決された分）。開発用ツールは含まない
- **Platform assumption / 前提**: the install tree is linux x64, so only the linux x64 optional native binaries are listed (for example the linux x64 sharp and libvips packages); the binaries for other platforms are not / インストール済みツリーは linux x64 で、optional のネイティブバイナリは linux x64 のものだけを載せる（他のプラットフォームのバイナリは載らない）
- **Total packages / 総パッケージ数**: 271 (name and version pairs)
- **Project License / プロジェクトライセンス**: AGPL-3.0-only
- **SPDX Identifier / SPDX識別子**: AGPL-3.0-only

## Legal Disclaimer / 免責事項

This file is provided for informational and transparency purposes. It does not
constitute legal advice. The accuracy of individual license classifications
depends on the metadata provided by each package's maintainers. If you discover
an error in the license information listed here, please open an issue at:
https://github.com/TKMD/ReftrixMCP/issues

このファイルは情報提供および透明性を目的として提供されており、法的助言を構成するものではありません。個々のライセンス分類の正確性は、各パッケージのメンテナーが提供するメタデータに依存します。ここに記載されたライセンス情報に誤りを発見した場合は、以下のURLからIssueを作成してください:
https://github.com/TKMD/ReftrixMCP/issues
