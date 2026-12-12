# 📘 C# File Structure 設計書

作成日：2026-11-28

更新日：2026-11-28（MVP仕様と技術選定を確定）

MVPの実装仕様。合格条件と実行結果は [実装への引き継ぎ](05_implementation_readiness.md) と [技術検証結果](04_technical_validation.md) に記録する。

根拠は [要件定義書](01_requirements.md) のFR-01〜13・Q-01〜09、Roslynと.NETの同梱に関する後続合意、および [技術検証結果](04_technical_validation.md)。PoCで確認した範囲と製品として確認が必要な範囲は、第9章に記載する。

## 1. 🏷️ システム概要

- **アプリ名**：C# File Structure（ID: `csharp-file-structure`）
- **目的**：編集中の単一C#・XAML・XMLファイルを階層表示し、検索、移動、整理、出力を行う。
- **対象ユーザー**：VS Codeデスクトップ版を利用する開発者。
- **範囲**：FR-01〜13。プロジェクト横断解析、参照検索、リネーム、高度なリファクタリングは対象外。
- **実行境界**：Webviewは表示と入力、Extension Hostは文書・状態・編集・出力、.NETプロセスは解析と編集案の生成を担当する。解析プロセスはファイルを直接変更しない。

## 2. 🧰 技術スタック

| 分類 | 採用する技術 |
| --- | --- |
| 拡張機能 | TypeScript 5.9.3、VS Code API 1.148.0以上。HostはCommonJS、Webviewはブラウザー向けES modulesに `tsc` で出力する |
| UI | WebviewView、HTML、CSS、TypeScriptの標準DOM API。アイコンには `@vscode/codicons` 0.0.45のCSSとフォントを同梱。Reactおよび実行時npm依存を使わない |
| 解析 | .NET 10 LTSのコンソールアプリ。SDK 10.0.404、Roslyn 5.0.0、C# 14。XML・XAMLは `System.Xml.XmlReader` と原文タグ境界照合 |
| 通信と編集 | 改行区切りUTF-8 JSON over stdio、シェルなしのNode.js `spawn`、`TextEditor.edit` |
| ビルド・配布 | Node.js 24.24.0、npm 12.2.3、`tsc`、`dotnet publish --self-contained true`、`@vscode/vsce` 4.0.0、GitHub Actions。複数ファイル発行 |
| テスト | TypeScript単体・Analyzerのプロトコル検証はNode.jsの `node:test`、エディタ統合は `@vscode/test-electron` 2.5.2、実Webviewの操作は `playwright-core` 1.65.1。独立したC#検証はコンソールのアサーション |

追加PoCでNode.js 24.22.3のTypeScriptコンパイラとテストを確認した。既存PoCと同じ `@types/node` 22.15.3、`@types/vscode` 1.146.0を初期ロックに使い、必要なAPIが型定義にない場合は製品の最低版以下の範囲で型定義を更新する。NuGetとnpmの依存はバージョンを固定し、ロックファイルで復元する。実行時の.NETはVSIXに同梱する。 [Node.js 24.22.3 LTS](https://nodejs.org/en/blog/release/v24.22.3) [技術検証結果](04_technical_validation.md)

## 3. 🗂️ プロジェクト構造

```text
csharp-file-structure/
├── package.json
├── src/
│   ├── extension.ts
│   ├── models/
│   ├── services/
│   │   ├── analyzerClient.ts
│   │   ├── documentService.ts
│   │   ├── editorService.ts
│   │   ├── structureService.ts
│   │   └── exportService.ts
│   └── views/
│       └── structureViewProvider.ts
├── webview/
│   ├── index.html
│   ├── styles.css
│   └── src/
├── analyzer/
│   ├── StructureAnalyzer.sln
│   ├── StructureAnalyzer/
│   │   ├── Program.cs
│   │   ├── Models/
│   │   ├── Services/
│   │   └── Analyzers/
│   │       ├── CSharpAnalyzer.cs
│   │       └── XmlAnalyzer.cs
│   └── StructureAnalyzer.Tests/
├── tests/
│   ├── unit/
│   ├── integration/
│   └── fixtures/
├── resources/
├── scripts/
├── .github/workflows/
└── docs/
```

AnalyzerClientは通信、StructureServiceは正本の構造・フィルタ・選択、EditorServiceは版照合と編集適用、ExportServiceは直列化を担当する。Analyzerは言語別の解析と編集計画を提供する。WebviewはHostから届くデータを表示する。生成物の `dist/` と `bin/analyzer/` は配布時に作る。

## 4. 🧩 機能設計

前後の項目の選択は要件定義書Q-02に従う。画面と操作の詳細は [UI設計書](03_ui_design.md) を参照。

### 4.1 FR-01 専用構造ビュー

`package.json` の viewsContainers.activitybar と views に専用Webviewを登録する。ViewProviderでWebviewを初期化し、準備完了後に現在の構造・状態を送信する。ツールバー、検索、階層ツリーを表示する。操作可否はHost側の状態に従う。

### 4.2 FR-02 ファイル判定・追従

アクティブなテキストエディタの `file` または `untitled` の文書を使用する。要件定義書Q-01の拡張子・言語IDで判定する。差分・仮想文書やRemoteウィンドウは対象外とする。ファイル切替とビュー再表示では最新の `getText()` をすぐ受け取り、本文変更は最後の変更から200 ms後に解析する。ビュー非表示中は新規解析を開始しない。結果は要求ID・URI・版が一致する場合にのみ採用する。表示・選択の引き継ぎはUI設計書第3章に従う。

### 4.3 FR-03 C#構造表示

Roslynの `CSharpSyntaxTree.ParseText` にC# 14（追加のプリプロセッサ定義なし）を指定して、要件定義書Q-01の宣言を原文順に返す。シグネチャは名前と型引数、パラメーターの修飾子・型・名前、該当する場合の戻り値で構成する。型情報は原文の構文から取得する。複数変数を持つフィールドやイベントは、変数名を並べた一つの宣言ノードとする。

対応するRegionディレクティブを範囲の包含関係で配置する。無効分岐はツリーに含めない。宣言の境界と交差するRegionは除外し、診断を返す。診断付きの解析は確定できた構造と有効な移動先だけを表示して、編集・出力を無効にする。

### 4.4 FR-04 XAML・XML構造表示

`XmlReader` で要素名・名前空間URI・属性・親子関係を取得する。 `IXmlLineInfo` が返すタグ名の行・列を起点に、開始・終了タグを原文と照合し、引用符内の `>` を除外して末尾を求める。タグ範囲は `<` から対応する終了タグの `>` の直後までとし、空要素は自己終了タグの直後までとする。改行位置はXML 1.0のCR・LF・CRLFの規則で求める。PoCではBOM、CR単独、属性内の実体参照や補助文字を含むケースを確認した。

初期版ではDTDを禁止し、外部リソース解決を無効にする。構文エラーまたはタグの原文照合に失敗した場合は診断と空のツリーを返し、編集を禁止する。XAML識別属性は名前空間URIとローカル名で特定し、表示順はUI設計書第3章に従う。

### 4.5 FR-05 検索フィルタ

Hostの構造モデルを対象とする純粋なフィルタ関数で、UI設計書第4章の部分一致を行う。検索語と各候補をJavaScriptの `toLowerCase()` で変換して部分一致を判定する。ロケールやファイル拡張子で挙動を変えない。元の親子関係と原文順を維持し、検索結果のツリーと出力で同じ結果を使う。

### 4.6 FR-06 展開・折りたたみ

ノードID集合によって展開状態を管理する。通常時の展開はウィンドウのセッション内で文書URIごとに保持する。検索時の展開、解除時の復元、再解析での再照合、隠れた選択の解除はUI設計書第3〜4章に従う。

### 4.7 FR-07 エディタへの移動

Hostはナビゲーション要求のURI・版・ノードIDを照合し、現在のエディタで `selectionRange` を表示する。自動移動ではツリーのフォーカスを維持する。UI設計書第4章の明示移動だけがエディタへフォーカスを移す。エディタのカーソル変更はツリーの選択に反映しない。

### 4.8 FR-08 前のアイテムへ移動

HostはWebviewの `stepSelection` 要求を現行のURI・版・リビジョンと照合する。現在表示中の行の順序を使い、選択がある場合はフォーカス行の直前にある行、選択がなければ末尾行を選ぶ。選んだ行を単独選択し、ツリー内のフォーカス位置と範囲選択の起点にする。

### 4.9 FR-09 次のアイテムへ移動

同じ表示順で直後の行、選択がなければ先頭行を選ぶ。検索や読み取り専用の状態でも利用できる。Hostは前後の選択に成功した場合、`autoNavigate` がオンなら単独クリックと同じ経路でエディタに `selectionRange` を表示する。操作ボタンにフォーカスを保ち、編集案は要求しない。

### 4.10 FR-10 Region作成

対象はC#の型内の単一または同一親の連続するメンバー宣言。型内に含まれる既存Regionの中でも作成できる。Region名は前後の空白を除き、空文字・改行を拒否する。選択範囲に所属するコメント・属性を含め、確定できた先頭行の直前と末尾行の直後にディレクティブを挿入する。最初の編集行のインデントと局所の改行を使用し、改行を取得できなければスナップショットの `eol` を使う。元の文書末尾の改行有無を保つ。再解析で対象宣言が意図したRegionに入り、外側の構造・原文が維持されることを照合する。

検索中、構文エラー、Region以外のディレクティブ、曖昧なコメント・範囲、交差するRegion、非連続・別親の選択は拒否する。

### 4.11 FR-11 Region解除

開始・終了ディレクティブが対応するRegion1件を対象とし、両ディレクティブの行のみ削除する。原文の内部コード、入れ子Region、選択範囲外の改行、文書末尾の改行有無を保持する。末尾行の削除で余分な改行が生じる場合は、対象行に接する直前の改行だけを調整する。対象範囲と関係ない原文は変更しない。作成と同じ安全条件を適用し、再解析後に対象の囲みだけが解除されたことを照合する。一括解除とRegion名変更はMVP外。

### 4.12 共通編集トランザクション（FR-10〜11）

1. Hostがアクティブ文書のURI・版、対象エディタ、選択、検索状態、書き込み可否を確認する。ファイルシステムが書き込み不可、`FileStat.permissions` の読み取り専用、またはVS Codeの読取専用表示と判定できる場合は編集しない。
2. Analyzerに最新スナップショットと操作を渡し、対象の編集範囲を原文から求める。操作条件に違反した場合は、理由だけを返して終了する。
3. Analyzerは原文の部分文字列で置換案を組み立て、再解析する。構文・範囲・階層・順序・Regionの対応が期待どおりの場合に限り、URI・版、非重複の置換、拒否理由を返す。個別の判定は§4.10・§4.11を参照。
4. Hostは拒否理由を表示する。Region名の入力を取り消した場合は編集案を要求しない。
5. 適用直前に、URI・版・対象エディタ、選択や検索など適用条件、置換範囲を再照合する。変化があれば案を破棄して再解析する。変更後の全文が元と同じ候補は適用しない。条件を満たす候補は `TextEditor.edit` の単一操作で適用する。戻り値がtrueで、文書版が進み、適用後の本文が期待値と一致した場合にだけ成功とする。期待値はエディタのスナップショットと改行形式を基準に求める。失敗・不一致時は自動再試行や取り消しを行わず、現在の本文を再解析する。
6. 成功後に再解析する。一意に特定できる選択を復元し、標準のUndo/Redoで戻せることを統合テストで確かめる。自動保存は行わない。

同じ文書への編集はHostで直列化する。Webviewから渡る選択IDはHostのスナップショットで解決し、編集範囲はAnalyzerが求める。PoCで確認したのはAnalyzerの置換案の生成・再解析と応答の文書版照合まで。警告画面から適用までの競合、読み取り専用の事前判定、Region作成・解除は製品で検証する。追加PoCでVS Codeの単一編集、版照合、Undo/Redoを確認した。また、セッションの読み取り専用では編集APIがtrueを返しても本文と版が変わらなかった。

### 4.13 FR-12 エクスポート

現在の完全なフィルタ後ツリーを使い、原文順と階層を保つ。出力対象はファイルのベース名と、各行の種別・名前・シグネチャ・戻り値または宣言型。C#のRegion名は出力する。XAML/XML属性は画面の識別属性を含めて出力から除く。本文、絶対パス、内部診断、元ソース範囲を含めない。対象のURI・版・フィルタが確定前に変わったときは取消とし、現状態から再操作する。

| 形式 | 直列化 |
| --- | --- |
| TEXT | 1行目にベース名。以後は深さごとに半角空白2個を足し、`種別 名前` と必要なシグネチャ・型を1行にする |
| XML | XML 1.0。ルートは `structure`、属性は `version="1"` と `file`。各行は `node` の入れ子で、`kind`、`name` と必要な `signature`、`type` を属性にする。子のない行は空要素にできる |
| HTML | `<!doctype html>`、UTF-8の `meta`、ファイル名見出し、ネストした `ul/li`、埋め込みCSS。スクリプト、外部リソース、リンクを出力しない |

すべてLF、ファイルはUTF-8・BOMなし。行内の改行や制御文字で構造を壊さないよう、改行は空白、XML 1.0で認められないコードポイントと不正なサロゲートはU+FFFDに置換し、XML/HTMLでは文字列と属性を文脈に応じてエスケープする。既定名は `<ベース名>.structure.txt`、`.xml`、`.html`。保存ダイアログはローカルファイルを対象とする。現在のソースと同じ実体への保存を拒否する。既存の出力先を選んだ場合は上書きせず、別名を案内する。同じディレクトリに一時ファイルを排他的に作り、書き込みとクローズに成功した後にNode.jsの `fs.link` で新規名を確定する。競合やリンク非対応の場合も元のファイルは維持し、一時ファイルを削除して理由を表示する。

### 4.14 FR-13 クリップボードコピー

FR-12と同じ結果・直列化を使い、TEXT・XML・HTMLすべてを `vscode.env.clipboard.writeText` で文字列としてコピーする。出力先ファイルへの変更はなく、成功・失敗の表示はUI設計書第5章に従う。

## 5. 🗃️ データモデル

永続DBは不要。以下は通信・メモリ上の論理モデル。

| モデル | 主な属性 | 責務 |
| --- | --- | --- |
| DocumentSnapshot | uri, version, language, text, eol | 解析対象の未保存内容を含む版 |
| StructureNode | id, kind, name, signature, declaredType, modifiers, namespaceUri, attributes, children | 共通階層モデル。配列順は原文順 |
| SourceRange | start, end | UTF-16コード単位の半開区間。0始まり |
| NodeRanges | selectionRange, declarationRange, editRange | 移動先・宣言範囲・編集単位を区別。editRangeは不明ならnull |
| AnalysisResult | uri, version, roots, diagnostics, status | 版にひもづく解析結果 |
| ViewState | query, expandedIds, selectedIds, autoNavigate | 表示・操作状態 |
| EditPlan | uri, version, replacements, warnings, rejectionReason | 拒否時は置換を空にする。warningsは旧プロトコルとの互換用 |
| Replacement | range, text | 原文範囲と置換文字列 |

IDはスナップショット内で一意とし、版をまたいだ同一性は保証しない。再選択用に親経路・種類・シグネチャ等を使う場合も曖昧な一致は破棄する。位置の算出は改行や補助文字を含む未加工の原文を基準とし、XAML・XMLのタグ範囲は§4.4の照合で確定する。表示用の範囲、移動先、編集単位を分け、編集範囲を確定できない場合は `editRange` を `null` とする。フィルタ後モデルは正本を変更しない。設定と状態の保存範囲は§10およびUI設計書第3章に従う。

## 6. 🖥️ 画面設計

| 画面・状態 | 目的 | 主要UI・遷移 |
| --- | --- | --- |
| File Structure | 構造の確認・整理 | ファイル名、全展開/折りたたみ、前後の項目への選択移動、Region作成/解除、出力、自動移動、検索、ツリー |
| Unsupported | 非対応ファイルの明示 | 非対応アイコン・メッセージ、操作無効 |
| Empty / Loading / Error | 文書なし・解析中・失敗の区別 | 状態メッセージ、古い文書への編集禁止 |
| Region編集の状態 | 作成・解除の結果を伝える | 拒否や適用失敗は理由を表示する |
| Region名入力 | 作成対象の命名 | VS Code InputBox、取消可能 |
| 出力形式・保存先選択 | ファイル出力・コピー | QuickPick、保存ダイアログ |

WebviewはVS Codeのテーマ変数とキーボード操作を利用し、種類アイコン・シグネチャ・戻り値を区別する。構造ツリー、検索と複数選択、ツールバーの有効・無効条件、警告・拒否の文言と操作の流れは [UI設計書](03_ui_design.md) に記載する。専用アクティビティバーから開き、別ファイルに切り替えると構造を更新する。

## 7. 🗺️ システム構成図

```mermaid
flowchart TD
    U[利用者] --> W[WebviewView]
    W <-->|状態と操作メッセージ| H[Extension Host]
    H <-->|JSON over stdio| A[同梱 .NET Analyzer]
    A --> C[Roslyn CSharpAnalyzer]
    A --> X[XmlAnalyzer]
    A --> P[編集計画と構文検証]
    H <-->|文書取得と編集| V[VS Code Editor API]
    H --> E[ExportService]
    E --> F[ファイル / クリップボード]
```

## 8. 🔌 外部インターフェース

### 8.1 プロセス通信

Hostはウィンドウごとに必要時に同梱実行ファイルをシェルなしで起動し、`hello` が版1を返した場合に文書要求を送る。`shutdown` の応答とプロセス終了を1秒待ち、終了しなければ停止する。Analyzerは逐次処理し、Hostは実行中1件と次の解析候補1件だけを保持する。新しい解析候補が届いたら待機中の候補を置き換える。適用待ちの編集案は一つとし、自動再送しない。

- UTF-8、BOMなし、1行に1個のJSONをLFで区切る。受信ではCRLFも許容する。stdoutはJSON専用、stderrは本文・URIを含めない診断コード専用とする。
- 要求は `protocolVersion: 1`、空でない `requestId`（128 UTF-16コード単位以下）、`method`、必要な `params`。応答は同じプロトコル版・要求IDと、`result` または `error: { code }` の一方。IDを読めない不正JSONに対するエラーはIDを `null` とする。
- `analyze` は `uri, version, language, text, eol` を取り、`uri, version, roots, diagnostics, status` を返す。 `language` は `csharp`、`xaml`、`xml`。`eol` は `lf` または `crlf`。 `status` は `ok`、`partial`、`error`。
- `planEdit` はスナップショットと操作を取り、結果を第5章の `EditPlan` で返す。現行のExtension Hostが送る操作は `wrapRegion`（`ids, name`）と `unwrapRegion`（`ids`は1件）。解析エンジンの既存の `move` と `xsdText` はプロトコル互換性のため内部に残る。拒否では `replacements: []` と理由を返す。
- 上限は要求2 MiB、応答8 MiB、文書262,144 UTF-16コード単位、深さ64（最上位ノードを1とする）、構造ノード10,000（表示前の全ノード）、選択ID128件、XSD 32,768 UTF-16コード単位、通常要求3秒。文書・深さ・ノード上限では診断と空のツリーを返し、編集・出力を無効にする。途中で終わるフレームまたはフレーム上限超過は接続を終了する。
- 最新の要求ID・URI・版と一致しない結果は捨てる。タイムアウト・不正応答・異常終了では保留要求を失敗にし、プロセスを終了する。同じ障害からの自動復旧は500 ms後に1回だけ、現在表示中の最新版の解析を試す。再失敗は「Retry Analysis」を表示し、利用者の再試行まで自動復旧しない。編集中の破棄は応答を捨てる方式とし、プロトコルのキャンセルコマンドは設けない。安全と復旧の検証は引き継ぎのG3・G5に従う。

### 8.2 Webview通信

Webviewから、対象文書を必要としない `ready`、`toggleAutoNavigate`、`setViewColor` と、対象文書に対する `filter`、`select`、`expand`、`navigate`、`stepSelection`、`focus`、`scroll`、`wrapRegion`、`unwrapRegion`、`export`、`retry` を送る。`stepSelection` は表示中の前後の行へ選択を移す操作で、ソースを編集しない。Hostは `state`、`structure`、`error` を返す。対象文書に対する操作はURI・文書版・ビューのリビジョンを含み、操作に応じてノードIDも送る。Hostで現在の表示、選択、操作可否を再照合する。原文全体や解析エンジンパスは渡さない。WebviewはCSPとnonceでスクリプトを制限し、同梱リソースに限定し、文字表示に `textContent` を使う。

### 8.3 配布

| VSIXターゲット | .NET RID | パッケージ検査 | VS Codeでの起動 |
| --- | --- | --- | --- |
| `win32-x64` | `win-x64` | 済 | Windows x64で確認済み |
| `win32-arm64` | `win-arm64` | 済 | 未検証 |
| `linux-x64` | `linux-x64` | 済 | WSL 2上のUbuntu x64でLinux版VS Codeを実行し確認済み |
| `linux-arm64` | `linux-arm64` | 済 | 未検証 |
| `darwin-x64` | `osx-x64` | 済 | 未検証 |
| `darwin-arm64` | `osx-arm64` | 済 | 未検証 |

対象RIDごとに `dotnet publish --self-contained true` で実行ファイル、CoreCLR、Roslynを出力し、対応するVSIXに同梱する。CIではVSIXの対象、RID、実行ファイル形式・CPU・同梱物を照合し、Unixでは実行権限も検査する。実行ビットを維持できるUnixファイルシステムからUnix向けVSIXをパッケージ化する。PoCのVSIXは約38〜40 MiBだった。 [技術検証結果 POC-05](04_technical_validation.md)

製品対象はWindows 11、macOS 15、Ubuntu 24.04 LTSの各x64・ARM64、最低VS Code 1.148.0とする。CIのネイティブ実行と公開可否は [実装への引き継ぎ](05_implementation_readiness.md) のG4に従う。ブラウザー、VS Code Remote、AlpineはMVP外。WSL内で直接起動するLinux版はLinuxとして扱う。利用者の環境には.NETやC#拡張機能を要求しない。

## 9. 🧪 テスト戦略

| 層 | 対象 | 主な検証 |
| --- | --- | --- |
| .NET単体 | C#/XML解析、編集計画 | Region、属性、コメント、条件付きコンパイル、複数宣言、XML混合内容、Unicode、改行、範囲境界 |
| TypeScript単体 | 状態・フィルタ・出力・通信 | 一致と祖先保持、XML/HTMLエスケープ、古い応答、拒否・異常終了 |
| VS Code統合 | FR-01〜13 | ファイル追従、非対応表示、自動移動、検索中拒否、未保存内容、Undo/Redo、出力・コピー |
| 配布検証 | 対応OS | .NET/C#拡張機能なしのクリーン環境でインストール・解析・編集 |

前後の選択では表示順、境界、検索、読み取り専用、本文と版の不変を検証する。Region操作では全文と期待値を照合し、取消や競合では編集を適用しない。PoCと現行仕様は区別する。[技術検証結果](04_technical_validation.md)


| ゲート | 合格条件 | 状態 |
| --- | --- | --- |
| G1 C# | 対応構文、Regionの階層、作成・解除の原文保持 | 並べ替えの検証はPoC・内部プロトコルの記録として扱う |
| G2 XAML/XML | 要素範囲、階層、表示順での選択 | XAMLの描画順・XMLのXSDの検証は旧仕様のPoC記録として扱う |
| G3 統合 | 最新版照合、実エディタ適用、入力取消、Undo/Redo、プロセス障害 | 前後の選択とソース不変、読取専用、競合、Region操作を実Webviewで検証する |
| G4 配布 | サポート対象OS・CPUで外部.NET/C#拡張なしにインストール・起動 | 6対象を生成・検査。Windows x64とWSL上のLinux x64で起動を確認。残りの組み合わせとRemote/WSL拡張ホストは未検証 |
| G5 性能 | 解析時間・起動時間・メモリ・VSIXサイズを測定し、製品目標を決める | PoCのVSIXサイズと追加PoCの起動・解析p95を測定。製品のUI計測・メモリは未実施。合格値は引き継ぎ文書のG5 |

## 10. 🛡️ 非機能要件

| 要件定義書 | 設計対応 | 確認方法 |
| --- | --- | --- |
| 6.1 デザイン | Webviewの階層・タイプアイコン・シグネチャ・戻り値 | 代表ファイルの目視確認 |
| 6.2 ユーザビリティ | 専用ビューに操作を集約、自動移動切替 | UC-01〜05の操作確認 |
| 6.3 ブランド | C# File Structure / `knworks.csharp-file-structure` | マニフェスト、ビュー名、パッケージの拡張機能IDが一致する |

性能の測定条件と合格値は実装への引き継ぎのG5に従う。編集安全策とWebview/IPCの入力検証は§4.12・§8に従う。

### ⚙️ 設定と信頼境界

| キー | 保存範囲・既定 | 挙動 |
| --- | --- | --- |
| `csharpFileStructure.autoNavigate` | ユーザー設定、`true` | UI設計書第4章の自動移動だけを切り替える |
| `csharpFileStructure.showRegionFrames` | ユーザー設定、`false` | 構造ツリーでリージョンとその表示中の子を枠で囲む |
| `csharpFileStructure.colors.*` | 拡張機能のユーザー設定、空文字 | アイコン、名前、型、リージョン、枠の色を `#RRGGBB` で指定する。VS Codeの設定画面と構造ビューのカラーピッカーで同じ設定を共有する |
| `workbench.colorCustomizations` の `csharpFileStructure.*` | VS Codeのテーマ配色 | 拡張機能の色が未指定の場合に適用する。未指定ならテーマ種別ごとの既定値を使う |

配色設定の要求には、対象の色IDと6桁の色コード、またはテーマ色への復帰を示す空文字を含める。Hostは対象と値を検証してユーザー設定を更新し、有効な設定値をWebviewに渡す。配色変更は構造の再解析や文書の編集を行わない。

拡張機能はワークスペースのXSDを読み込まない。非信頼ワークスペースでも構造表示と選択を利用できる。XAMLの実体化やネットワーク取得は行わない。

### 📌 仕様確定後の製品検証

Q-01〜Q-09のMVP仕様は要件定義書第9章で確定した。G1〜G5の試験手順、合格値、失敗時の扱いは [実装への引き継ぎ](05_implementation_readiness.md) を正本とする。PoCの結果を製品の実装合格として扱わない。
