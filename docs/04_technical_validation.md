# 🧪 C# File Structure 技術検証結果

検証日 2026-11-28

C#の構文解析とRegionの階層化、XAML・XMLの原文範囲取得、隣接ノードの移動案生成、TypeScriptと.NETのプロセス間通信を代表ケースで確認した。自己完結型の解析エンジンをWindows・Linux・macOS向けの6種類のVSIXに同梱し、Windows x64とWSL上のLinux x64ではVS Codeから起動できた。編集については、構文と原文の保持を確認した範囲で採用し、順序で動作が変わるケースの扱いは製品仕様で決める。

## 🎯 検証目的

MVPの実装前に、編集中のC#・XAML・XMLのスナップショットを解析し、取得した位置を使って原文を保持した移動案を作れるかを確認する。解析エンジンの起動から終了までの通信と、.NETを同梱したVSIXの配布経路も検証する。対象は [要件定義書](01_requirements.md) のFR-03・04・08・09とQ-01・02・07・08、および [アーキテクチャ設計書](02_architecture.md) の§4.3・4.4・4.8・4.9・4.12・5・8.1・8.3。PoCは入力文字列から解析結果と編集案を返す構成で、エディタに変更を適用する処理は含まない。

## 🧰 検証環境

| 項目 | 確認した環境 |
| --- | --- |
| Windows | x64、OSビルド10.0.26300 |
| Linux | WSL 2 上の Ubuntu 24.04.3 LTS x64、glibc 2.39。解析エンジンの実行時に `dotnet` はPATHに存在しなかった |
| .NET / C# | Microsoft配布の.NET SDK 10.0.404、対象 `net10.0`、同梱ランタイム10.0.15、C# 14 |
| Roslyn / XML | `Microsoft.CodeAnalysis.CSharp` 5.0.0、.NET 10の `System.Xml.XmlReader` |
| Node.js / TypeScript | Node.js 26.12.1、npm 11.20.0、TypeScript 5.9.3、Node.js標準テストランナー |
| VS Code / パッケージ | VS Code 1.148.0、`@vscode/vsce` 4.0.0、`@vscode/test-electron` 2.5.2。拡張機能APIの型定義は1.146.0 |

## ✅ 検証項目と合格条件

| ID | 項目 | 合格条件 | 結果 |
| --- | --- | --- | --- |
| POC-01 | C#・Region解析 | 宣言とRegionを原文順に階層化し、UTF-16の範囲で切り出した文字列が期待値と一致する | 代表ケース合格 |
| POC-02 | C#の移動 | メソッドのコメント・属性、Regionの両端と内部順を保持する。条件付きコンパイル、所属が曖昧なコメント、検索中などの入力に編集案を返さない | 代表ケース合格 |
| POC-03 | XAML・XMLの範囲と移動 | 名前空間・属性・子要素を取得し、原文を再シリアライズせず、兄弟要素を移動する。曖昧なケースに編集案を返さない | 構文・原文の保持は合格。実行時の意味は未検証 |
| POC-04 | JSON over stdio | UTF-8 JSONを実プロセスと往復し、応答を要求IDと文書版に対応付ける。異常終了や不正応答時に保留要求を失敗させる | 代表ケース合格 |
| POC-05 | Self-contained配布 | 対象ごとにVSIXを生成し、マニフェスト・CPU種別・同梱物を検査する。利用できる環境でVSIX内の解析エンジンを起動する | 6対象の生成・検査に合格。実行範囲は配布結果表を参照 |

## 🔎 検証方法と実行結果

[TypeScriptのテスト](../poc/technical-validation/src/checks.ts) から解析プロセスを起動した。解析結果の座標で原文を切り出し、移動には独立に記述した編集後の全文を期待値として使った。異常系は拒否理由と置換案が空であることを確認した。Windows x64の自己完結型ビルドと、WSL上のLinux x64向けVSIXから取り出した解析エンジンで、それぞれ10件が通過した。

### 🧩 POC-01 Roslynの宣言とRegion

[Roslynの解析コード](../poc/technical-validation/Analyzer/CSharpProbe.cs) は `CSharpSyntaxTree.ParseText` から宣言の `Span` とプリプロセッサディレクティブを取得する。実在するRegionの両端を対応付け、宣言とRegionの包含関係から階層を組み立てた。

- ファイルスコープ名前空間、型、メソッド、2階層のRegionを原文順に取得した。CRLFと補助文字を含む原文について、宣言・編集・Regionの範囲が期待した文字列と一致した。
- C# 14の `field` を使うプロパティを解析し、raw文字列内の `#region` をディレクティブとして扱わないことを確認した。
- 条件付きコンパイルでは選択された分岐の宣言が取れた。宣言範囲と交差するRegionは診断を付けて階層から除外した。
- 初回実行では、構文回復で生成された不完全なメソッドの末尾が改行と重なり、編集範囲の切り出しでプロセスが終了した。構文エラー時に編集範囲を生成しないよう修正し、同じ入力で診断を返すことを確認した。

### ↕️ POC-02 メンバーとRegionの移動

[移動案の生成コード](../poc/technical-validation/Analyzer/MoveProbe.cs) は同一親の隣接単位を選び、範囲間の空白を保持したまま原文の部分文字列を交換する。編集案を再解析し、同じ親で兄弟の原文が期待順に並ぶことを照合した。

- 属性、直前の通常コメントとXMLドキュメントコメント、行末コメントを持つメソッドを、入れ子のRegion全体と交換した。上下の両方向と連続複数選択で、CRLFを含めて期待した全文と一致した。
- 検索中、異なる親の混在、非連続選択、所属が曖昧なコメント、同一行で範囲を分離できない宣言、構文エラー、フィールドの移動を拒否した。
- `#if` と `#pragma` を含む文書で拒否を確認した。PoCはRegion以外のディレクティブを検出すると文書全体の移動を拒否する。許可範囲を広げるには、有効分岐、状態を持つディレクティブ、編集単位との位置関係を個別に評価する必要がある。

### 🏷️ POC-03 XAML・XMLの原文範囲と移動

[XMLの解析コード](../poc/technical-validation/Analyzer/XmlProbe.cs) は `XmlReader` から要素名・属性・名前空間URI・階層を得る。 `IXmlLineInfo` のタグ名位置を原文中で照合し、引用符内の `>` を読み飛ばしてタグ末尾を求める。位置変換にはXML 1.0のCR、LF、CRLFの規則を用いた。

- 自己終了タグ、終了タグ名の後の空白、属性中の実体参照と補助文字、入れ子、BOM、CR単独、コメント内のU+2028を含む原文でソース範囲が一致した。解析結果の属性値が正規化されても、移動案は引用符や実体参照を含む元の表記を保持した。
- ルート、混合内容、CDATA、`xml:space`、同じ親の直下にコメントや処理命令があるケース、XAMLのリソース範囲の移動を拒否した。DTDは禁止し、外部リソースの解決を無効化した。壊れたXMLとDTD付きXMLを入力すると、診断と空のツリーを返した。
- XAMLはXMLとして読み取った。WPFなどで要素を実体化した場合の描画順、リソース・バインディングの意味、XSDなどで定まる要素順は、再解析成功から判定できない。成功した移動案にも順序変更の警告を付けた。

### 🔌 POC-04 TypeScriptと.NETの通信

[TypeScriptクライアント](../poc/technical-validation/src/client.ts) はシェルを介さず同梱の実行ファイルを起動する。[解析プロセス](../poc/technical-validation/Analyzer/Program.cs) はUTF-8の1行1メッセージで `hello`、`analyze`、`planEdit`、`shutdown` に応答する。stdoutをJSON専用にして、フレーム異常に対する診断はstderrに出した。

- 実プロセスで日本語・絵文字・未保存URIを往復させ、複数の保留要求をIDで照合した。URIまたは文書版が変わった応答を採用対象から外せることを確認した。
- 実プロセスに不正なJSON、非互換なプロトコル版、上限超過の文書、未知のメソッド、途中で終わるフレーム、サイズ上限を超えるフレームを渡し、期待したエラー応答または終了を確認した。正常な終了要求とEOFでは終了コード0を確認した。
- 応答逆順、UTF-8文字の途中で分割された読み取り、不正JSON、未登録ID、異常終了、無応答は、障害を再現する別プロセスで確認した。PoCの解析エンジン自体は要求を逐次処理する。
- PoCの上限は入力フレーム2 MiB、出力フレーム8 MiB、本文256 Ki UTF-16コード単位、構造の深さ64。タイムアウトは既定3秒、解析テストでは8秒。これらは試験用の設定値で、製品上限の根拠となる性能測定は未実施。

### 📦 POC-05 VSIXへの自己完結型エンジンの同梱

`dotnet publish --self-contained true` でランタイムとRoslynを含むディレクトリを生成した。[パッケージ化](../poc/technical-validation/package-vsix.mjs) はアプリ本体と対象RIDの公開出力を一時ディレクトリに集め、`vsce package --target` を実行する。[パッケージ検査](../poc/technical-validation/verify-vsix.ps1) では、対象プラットフォーム、.NETのRID、実行ファイル形式とCPU種別、RoslynとCoreCLR、拡張機能のエントリーポイント、Unix実行権限を照合した。

| VSIX対象 | .NET RID | サイズ（バイト） | 実行確認 |
| --- | --- | ---: | --- |
| `win32-x64` | `win-x64` | 42,307,338 | インストール済みVSIXをVS Codeのテストホストで有効化 |
| `win32-arm64` | `win-arm64` | 40,726,129 | 未実行 |
| `linux-x64` | `linux-x64` | 42,377,067 | WSL上で展開した実行ファイルを直接テストし、Linux版VS Codeのテストホストでも有効化 |
| `linux-arm64` | `linux-arm64` | 40,198,154 | 未実行 |
| `darwin-x64` | `osx-x64` | 41,332,624 | 未実行 |
| `darwin-arm64` | `osx-arm64` | 39,046,270 | 未実行 |

Windowsでは [VS Codeの起動テスト](../poc/technical-validation/run-host.mjs) を実行した。隔離プロファイルに入れたVSIXから同梱の実行ファイルを起動し、C#拡張機能が存在しない状態で、.NET 10.0.15、Roslyn 5.0.0.0、X64を応答で確認した。続く解析では、未保存URI、文書版7、クラス名「日本語」、子メソッド `Sample` を取得し、終了コード0でテストを終えた。WSLではVSIXのアーカイブ属性から実行権限 `0755` を確認し、展開したLinux x64の解析エンジンから同じランタイムとRoslynの版を取得した。Linux版VS Code 1.148.0の隔離プロファイルにも同じVSIXをインストールし、同一の解析応答と終了コード0を確認した。Ubuntuのデスクトップ依存ライブラリは試験用ディレクトリに展開してVS Codeに渡した。

## 🛠️ 採用する技術と理由

- **Roslyn 5.0.0と.NET 10 LTS**。C# 14の構文、ディレクティブとコメントを含む構文トリビア、原文のUTF-16単位の範囲を得られた。既存の同梱方針を採用する。Roslyn 5.0.0はPoCで再現できるよう固定した版で、製品版の選定ではサポートと更新状況を再確認する。 [Roslynの構文モデル](https://learn.microsoft.com/en-us/dotnet/csharp/roslyn-sdk/work-with-syntax) [NuGetパッケージ](https://www.nuget.org/packages/Microsoft.CodeAnalysis.CSharp/5.0.0) [.NETサポートポリシー](https://dotnet.microsoft.com/en-us/platform/support/policy)
- **`XmlReader` とタグ境界を特定する原文スキャナ**。標準ライブラリで名前空間と整形式を検証でき、原文を使うことで正規化された属性値からは復元できない表記を保持できた。 [IXmlLineInfo](https://learn.microsoft.com/en-us/dotnet/api/system.xml.ixmllineinfo) [DTD処理の設定](https://learn.microsoft.com/en-us/dotnet/api/system.xml.xmlreadersettings.dtdprocessing) [XML 1.0の改行規則](https://www.w3.org/TR/xml/#sec-line-ends)
- **UTF-8の改行区切りJSONとNode.jsの `spawn`**。シェルなしで同梱プロセスを起動でき、要求IDと文書版で結果を確認できた。ワイヤー形式の基本に採用し、制限値と復旧手順は実運用の測定後に決める。 [Node.jsの子プロセスAPI](https://nodejs.org/api/child_process.html)
- **自己完結型の複数ファイル発行とプラットフォーム別VSIX**。同梱ランタイム、Roslyn、実行ファイルをアーカイブで検査でき、実際の起動も確認できた。Unix向けは実行ビットを維持できるファイルシステムからパッケージ化する。 [.NETの発行方式](https://learn.microsoft.com/en-us/dotnet/core/deploying/) [VS Codeのプラットフォーム別配布](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) [VS Codeの拡張機能テスト](https://code.visualstudio.com/api/working-with-extensions/testing-extension)

## ⚠️ 制約・リスクと未検証事項

| 領域 | 判明した制約・リスク | 未検証事項 |
| --- | --- | --- |
| C#の表示 | 非アクティブ分岐の宣言は現在の構文木に現れない。交差Regionは単一ツリーに無理なく配置できない | プロジェクトごとの定義シンボル、対応構文の網羅、文書変更中の選択維持 |
| C#の移動 | 編集可能な範囲は型直下のメソッドと、同じ条件を満たすメソッドを含むRegionを基準とした。構文が正しくても意味・順序依存は残る | フィールドや列挙値、初期化子、部分型と生成コード、Region作成・解除、別のプリプロセッサ状態での意味 |
| XAML・XML | 解析が成立するのは整形式の範囲。DOMやXML属性値の再シリアライズでは原文表記が変わり得る | 不完全XMLの部分表示、XAML実行時とXSDの順序制約、フレームワーク別の名前属性の表示優先度 |
| 通信と編集 | 変更直前にVS Code側で文書のURI・版を再照合する必要がある。構文木構築の所要時間は入力内容にも依存する | `TextEditor.edit`、Undo/Redo、読み取り専用、編集中の競合、再起動・キャンセル・デバウンス、性能・メモリ、巨大な異常入力 |
| 配布 | 1パッケージは約38〜40 MiBだった。パッケージ検査だけでは実環境の起動を保証できない | macOSとARM64のネイティブ起動、macOSの署名と配布時の実行制約、他のLinux環境・Alpine、Remote/WSL拡張ホストでの対応、VS Codeの製品最低版、署名・Marketplace公開・第三者通知 |

## 📝 要件定義書と設計書への変更提案

| 対象 | 提案 |
| --- | --- |
| 要件定義書 §7・Q-08 | 「RoslynとTree-sitterの選定は未決定」という旧記載を後続合意に合わせる。Roslynと.NETの同梱を採用済みとし、Q-08には未検証の移動条件、XMLの部分解析、実行対象を残す |
| 要件定義書 Q-01・設計書 §4.3・§4.4 | Region交差時は診断を示して編集不可とする。無効分岐の表示は別判断とする。壊れたXMLではエラー表示と編集禁止を初期案にする |
| 要件定義書 Q-02・設計書 §4.8〜§4.12 | 型内の同じ親に属するRegion全体の交換を、Regionの内外への移動と区別する。コメントの所属、状態を持つディレクティブ、`xml:space`、XAMLのリソース範囲を拒否条件として明記する。描画・初期化・スキーマの順序変化には、警告確認または拒否の規則を設ける |
| 設計書 §5 | 範囲を0始まりUTF-16の半開区間に統一し、タグ名位置から原文を照合する条件を追加する。表示範囲、移動先、編集範囲は別管理とし、曖昧な編集範囲は `null` にする |
| 設計書 §8.1・§10 | 1行UTF-8 JSON、応答の `result` と `error` の排他、ID・URI・版の照合、stdoutとstderrの分離、フレーム異常時の終了を追記する。本文と応答の上限、タイムアウト、再起動回数は実測で決める |
| 要件定義書 Q-07・設計書 §8.3 | 6種のRIDとVSIXターゲットの対応を明記する。配布前に対象OS・CPUでインストールと実行を試し、Unix実行権限、OS依存、第三者通知を確認する。1.148.0は検証版として記録し、製品の最低版は別途確定する |

## 🔁 再現手順

.NET SDK 10.0.404、Node.js、npmが使える状態で、リポジトリ内の `poc/technical-validation` を作業ディレクトリにする。以下はWindows x64でのPowerShellの例。VSIXと公開出力はルート配下の `out` に置く。

```powershell
npm ci --ignore-scripts
npm run build
dotnet publish ./Analyzer/Analyzer.csproj -c Release -r win-x64 --self-contained true -o ../../out/poc-win-x64
$env:POC_ANALYZER = (Resolve-Path ../../out/poc-win-x64/StructureAnalyzerPoc.exe).Path
npm test
node ./package-vsix.mjs win32-x64 ../../out/poc-win-x64 ../../out/poc-win32-x64.vsix
./verify-vsix.ps1 -Target win32-x64 -Path ../../out/poc-win32-x64.vsix
```

実際のVS Codeで検証する場合は、 `<Code実行ファイル>` と `<cli.js>` を同じインストールのものに置き換えて実行する。Windowsの版別インストールでは `bin/code.cmd` に記載された `cli.js` のパスを使う。

```powershell
node ./run-host.mjs '<Code実行ファイル>' '<cli.js>' ../../out/poc-win32-x64.vsix
```

他の対象は表のRIDに替えて `dotnet publish` を実行する。Linux・macOS向けの `package-vsix.mjs` はUnixホストで実行し、引数に表のVSIX対象を指定する。MacとARM64のネイティブ実行、実際のエディタ操作、順序変更の意味に関する未決事項が、製品実装と配布に向けた確認事項として残る。

## 🧪 追加PoCの結果

Issue化前の追加検証はWindows x64、.NET SDK 10.0.404、同梱ランタイム10.0.15、Roslyn 5.0.0、Node.js 24.22.3 LTS、npm 11.19.1、VS Code 1.148.0で実行した。WindowsのWPF試験はWindows PowerShellをSTAで起動し、固定したローカルのXAML文字列だけを読み込んだ。

| 追加検証 | 方法と結果 | 製品に残る検証 |
| --- | --- | --- |
| C#の順序依存 | Roslynで並び順だけが異なるコードをコンパイルして実行。フィールド値は `(1, 2)` から `(2, 1)`、暗黙の列挙値は11から1へ変化した。PoCの編集計画で初期化子付きフィールドを拒否した | G1-Bの製品ルール、各構文の網羅 |
| Region | LFとCRLFの同じフィクスチャで、既存Region内にRegionを挿入。Roslynの対応する行を削除すると、コメント・属性・末尾改行なしを含む原文へ完全に戻った | 製品での範囲決定、混在改行、拒否条件とUI経路 |
| XAML | 選択要素または交換相手の子孫にリソース定義を含む二方向の移動を拒否。同一ZIndexのWPFの子を交換すると、ビジュアル順の末尾がBlueからRedに変わった | 製品での検出と警告表示、フレームワーク固有挙動 |
| XML | 実際の編集案から作った整形式XMLで `XmlSchemaSet` が既知の `xs:sequence` 違反を検出。元のXMLは適合し、スキーマにルート宣言がない文書は未評価にした | ローカルパスと信頼境界、スキーマが使えない表示 |
| Editor API | 隔離したVS CodeにWindows x64 VSIXをインストールし、外部C#拡張なしで同梱エンジンの起動を確認。テストドライバーで取消扱い、版の古い案、単一編集、Undo、Redo、読み取り専用の内容維持を確認。セッションの読み取り専用ではAPIがtrueを返しても、本文・版は不変だった | 製品の確認画面、実際の操作競合、読み取り専用、フォーカス |
| Webview自動操作 | 隔離したVS Codeを一時ポートで起動し、Playwrightで実Webviewのフレームを検出。キーボードによるボタン操作、Hostへのメッセージ、Hostの応答による表示更新を確認 | 製品の構造ツリー、検索・選択、支援技術と他OSの実画面 |
| 新規出力先の確定 | Node.jsの `fs.link` で一時ファイルを新規名に確定でき、同じ名前の既存出力がある場合は `EEXIST` で失敗して既存内容が不変だった | 製品の保存ダイアログ、競合表示、各OSのファイルシステム |
| 回帰 | 最新のWindows x64用自己完結ビルドに既存の実プロセステストを再実行し、10件合格。検査したWindows x64 VSIXは42,307,459バイト | 追加変更後の他のRIDとネイティブ起動 |

[追加C#検証](../poc/technical-validation/ReadinessChecks/Program.cs)／[WPF検証](../poc/technical-validation/verify-wpf-order.ps1)／[Editor API検証](../poc/technical-validation/src/host-test.ts)／[実Webview検証](../poc/technical-validation/run-webview-probe.mjs)

### 📏 追加PoCの実測値

[性能計測コード](../poc/technical-validation/src/readiness-benchmark.ts) により、ウォームアップを除く20回の測定を実施した。p95は昇順の19番目。ウォーム解析はNode.jsから同梱.NETプロセスを呼ぶ往復で、Webview描画を含まない。

| 測定 | 入力・結果 |
| --- | --- |
| 起動から `hello` 受信 | 毎回プロセスを新規起動、p95 123 ms |
| C#のウォーム解析 | 98,901 UTF-16コード単位、5,001ノード、p95 120 ms |
| XMLのウォーム解析 | 88,903 UTF-16コード単位、5,001ノード、p95 35 ms |
| 文書長境界 | 262,144コード単位を受理、262,145コード単位を拒否 |

実測から製品の合格値を設定した。3秒の期限内に応答すること、10,000ノードの制限、メモリ、実画面の描画性能は製品テストで確認する。 [実装への引き継ぎ](05_implementation_readiness.md)

### 🔁 追加PoCの再現

以下をWindows x64の `poc/technical-validation` で実行する。.NET SDKは10.0.404、Node.jsは24.22.3を使用する。

```powershell
npm ci --ignore-scripts
npm run build
dotnet run --project ./ReadinessChecks/ReadinessChecks.csproj -c Release
powershell.exe -STA -NoProfile -File ./verify-wpf-order.ps1
dotnet publish ./Analyzer/Analyzer.csproj -c Release -r win-x64 --self-contained true -o ../../out/readiness-win-x64
$env:POC_ANALYZER = (Resolve-Path ../../out/readiness-win-x64/StructureAnalyzerPoc.exe).Path
npm test
node ./dist/readiness-benchmark.js
node ./package-vsix.mjs win32-x64 ../../out/readiness-win-x64 ../../out/readiness-win-x64.vsix
./verify-vsix.ps1 -Target win32-x64 -Path ../../out/readiness-win-x64.vsix
node ./run-host.mjs '<Code実行ファイル>' '<cli.js>' ../../out/readiness-win-x64.vsix
node ./run-webview-probe.mjs '<Code実行ファイル>'
node ./verify-export-placement.mjs
```

前の章の6対象は初回PoCの結果。追加検証で製品実装の合格、各環境のネイティブ起動、Marketplace公開を判定していない。
