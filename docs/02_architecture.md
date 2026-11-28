# 📘 C# File Structure 設計書

作成日：2026-11-28

状態：基本設計案（採用技術方針合意済み、PoC・詳細仕様承認前）

根拠：[要件定義書](01_requirements.md) FR-01〜13、Q-01〜09、および後続のRoslyn・.NET同梱方式の合意。後続合意は要件定義書の旧技術選定記載に優先する。以下で「暫定」とした事項は設計提案であり、確定要件ではない。

## 1. 🏷️ システム概要

- **アプリ名**：C# File Structure（ID: `csharp-file-structure`）
- **目的**：編集中の単一C#・XAML・XMLファイルを階層表示し、検索、移動、整理、出力を行う。
- **対象ユーザー**：VS Codeデスクトップ版を利用する開発者。
- **範囲**：FR-01〜13。プロジェクト横断解析、参照検索、リネーム、高度なリファクタリングは対象外。
- **実行境界**：Webviewは表示と入力、Extension Hostは文書・状態・編集・出力、.NETプロセスは解析と編集案の生成を担当する。解析プロセスはファイルを直接変更しない。

## 2. 🧰 技術スタック

| 分類 | 技術 | 状態・理由 |
| --- | --- | --- |
| 拡張機能 | TypeScript / VS Code API | 合意済み |
| UI | WebviewView / HTML / CSS / TypeScript | 合意済み。Reactは導入しない暫定案 |
| C#解析 | Microsoft.CodeAnalysis.CSharp (Roslyn) | 合意済み。構文解析のみ、CompilationやMSBuild不要 |
| 解析プロセス | .NET コンソールアプリ | 合意済み。ランタイム同梱 |
| XML/XAML | .NET System.Xml.XmlReader と原文位置追跡処理 | 暫定。正確な範囲取得が難しければ別パーサーを比較 |
| 通信 | UTF-8 JSON over stdio | 合意済み。改行区切りのメッセージ形式は暫定 |
| 編集 | TextEditor.edit | 合意済みのVS Code API利用を具体化 |
| ビルド | esbuild / dotnet publish / vsce | 暫定 |
| テスト | Vitest / xUnit / @vscode/test-electron | 暫定 |
| 配布 | Self-contained / platform-specific VSIX / GitHub Actions | 合意済み。single-file化は実測後に判断 |

.NETはサポート中のLTSを候補とし、SDK・Roslyn・VS Code最低バージョンはPoC前に固定する。バージョン番号は未確認のため確定しない。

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

レイヤー単位の構成案。AnalyzerClientはプロセス通信のみ、StructureServiceは正本の構造・フィルタ・選択管理、EditorServiceは文書の版照合と編集適用、ExportServiceは構造の直列化を担当する。C#側では言語別解析と編集計画の生成を分離し、共通モデルを返す。Webviewは解析ライブラリや直接ファイルアクセスを持たない。生成物の `dist/`、`bin/analyzer/` は配布時に作る。

## 4. 🧩 機能設計

以下の細則はQ-01〜09への暫定回答を含む。承認前に実装仕様として固定しない。

### 4.1 FR-01 専用構造ビュー

`package.json` の viewsContainers.activitybar と views に専用Webviewを登録する。ViewProviderでWebviewを初期化し、準備完了後に現在の構造・状態を送信する。ツールバー、検索、階層ツリーを表示する。操作可否はHost側の状態に従う。

### 4.2 FR-02 ファイル判定・追従

入力はアクティブなTextDocument。拡張子を大文字小文字を区別せず判定し、未保存文書はlanguageIdを用いる案。ファイル切替・文書変更・ビュー表示時に解析要求を発行する。変更通知はデバウンスし、最新のURI・version・要求IDに一致する応答だけを採用する。ビュー非表示時は解析を抑制する案。対象外・文書なし・解析失敗では前の構造をクリアし、状態メッセージを表示する。未保存変更はgetText()から取得し、ディスクを読み直さない。

### 4.3 FR-03 C#構造表示

RoslynのCSharpSyntaxTree.ParseTextで現在の文字列を解析。型・名前空間・メンバー宣言から種類、名前、宣言型、引数、戻り値、修飾子、位置を抽出する。対応候補はQ-01の一覧（名前空間、class、struct、interface、record、enum、enum member、field、const、property、constructor、destructor、method、event、delegate、indexer、operator）。ローカル変数・処理文は対象外案。複数変数を含む宣言は編集単位を共有し、個別移動を禁止する案。Regionはdirective triviaを対応付けて実在範囲から構築する。ネストを保持し、宣言境界とRegion境界が交差する場合の表示・編集はPoCで決める。無効な条件付きコンパイル分岐は通常の宣言として扱えないため、表示範囲をQ-01で決定する。ソース順で出力し、自動分類は行わない。

### 4.4 FR-04 XAML・XML構造表示

XMLを名前空間付き要素として解析し、要素名、属性、子要素、開始/終了位置を抽出する。XAMLではx:Name、x:Key、x:Classを優先する案。要素位置は開始タグから対応終了タグまで（空要素は自己終了タグまで）。XmlReaderの行位置だけで正確な全範囲は保証できないため、原文スキャナとの照合または代替パーサーをPoCで検証する。DTD処理を禁止し外部リソース解決を無効にする。コメント・テキストの表示はQ-01に従う。不完全な文書は確実な範囲だけ表示するかエラー表示し、編集は禁止する案。

### 4.5 FR-05 検索フィルタ

Hostの構造モデルを対象とする純粋なフィルタ関数で、名前・型・シグネチャ・Region・属性の大文字小文字を区別しない部分一致を行う暫定案。一致ノードと祖先、一致した親の子孫を保持しソース順を維持する。結果をツリーと出力で共有する。空文字で全構造へ戻す。検索入力は文書を変更しない。

### 4.6 FR-06 展開・折りたたみ

ノードID集合によって展開状態を管理する。個別・一括操作は表示だけを変更する。検索時は一致経路を展開し、解除後に元の展開状態を復元する案。再解析時は同一宣言を推定して状態を引き継ぐが、対応が曖昧なら選択を解除する。文書をまたぐ状態保持の期間はQ-05で決める。

### 4.7 FR-07 エディタへの移動

Webviewの選択要求に対し、HostはURI・version・ノードIDを照合し、selectionRangeへエディタを移動・revealRangeする。自動移動OFFでは選択のみ。ONでも通常クリックはツリーのフォーカスを維持し、Enter/ダブルクリックは明示移動する案。複数選択時は自動移動を抑制する案。エディタカーソル変更によるツリー選択更新は実装しない。

### 4.8 FR-08 C#上下移動

選択ノードID、方向、文書版を入力。同じ親の連続した編集単位を、隣接する兄弟単位と交換する。Regionは開始・終了directiveを含む全範囲を移動し、内部順序は変えない。検索中は必ず拒否する。暫定安全規則：異なる親・Region内部外部の境界をまたぐ移動、条件付きコンパイル境界、重複・不明確な範囲、非連続選択を拒否。兄弟のRegion全体と隣接メンバーの交換は、Region内部への出入りではないため許可候補とする。コメント・属性は所属が明確な範囲のみ一緒に移動し、曖昧なコメントやdirectiveは拒否する。順序依存フィールド、列挙値、初期化子付きプロパティ、順序依存メンバーを含むRegionは意味変化リスクがあり、警告・拒否規則をQ-02で決める。

### 4.9 FR-09 XAML・XML上下移動

FR-08と同じ隣接交換を兄弟要素に適用する。属性・子要素・名前空間宣言を含む原文を保持する。ルート要素は移動対象外。混合内容やCDATA、コメントの所属が曖昧な場合は拒否する暫定案。XAMLの描画順、Resourcesの依存順、XMLスキーマの要素順への影響は意味解析で保証できないため、Q-02で警告・許容方針を承認する。

### 4.10 FR-10 Region作成

C#の単一または同一親の連続メンバー選択とRegion名を入力。選択範囲の先頭行と末尾行に原文の改行・インデントに合わせてdirectiveを挿入する。メンバー本文は変更しない。暫定規則：空名・改行を含む名前、非連続選択、交差するRegion、条件付きコンパイル境界、不明確な範囲、検索中を拒否。既存Region内の作成を許可する案。XAML/XMLでは無効。

### 4.11 FR-11 Region解除

選択Regionに対応する開始・終了directiveの行だけを削除し、内部コード・入れ子Regionを保持する。対応が不明なRegionや検索中は拒否する案。複数Region同時解除はQ-03で決定する。

### 4.12 共通編集トランザクション（FR-08〜11）

1. Hostが選択・検索状態・アクティブ文書・版を確認する。
2. Analyzerへ最新スナップショットと操作を渡し、元の構造から編集範囲を再計算させる。
3. Analyzerは非重複の置換範囲と置換テキスト、拒否理由または警告を返す。移動は原文の部分文字列を交換し、文書全体の整形・再シリアライズをしない。
4. 変更案を再解析し、対象の階層・順序・Region対応を確認する。構文エラー文書の編集を原則拒否する暫定案。構文検証は意味保存の保証ではない。
5. Hostは警告確認後もURI・version・対象エディタを再照合し、範囲が有効である場合だけTextEditor.editの単一操作で適用する。編集失敗時は再試行せず再解析する。
6. 成功後に再解析し、可能なら移動したノードを再選択する。自動保存せず標準Undo/Redoで戻せることを確認する。

解析・編集要求が並行しても同一文書の編集を直列化する。Webviewから渡された範囲や実行コマンドは信頼せず、Hostのモデルから解決する。

### 4.13 FR-12 エクスポート

Hostのフィルタ後ツリーを入力とし、TEXT（階層罫線）、XML（file/nodeの階層と構造属性）、HTML（CSS内蔵の単一ファイル）へ変換する。折りたたみ状態は出力に影響させない案。ソース本文は含めない。UTF-8、保存ダイアログ、既定名 `<元ファイル名>.structure.<拡張子>` を暫定採用。XML・HTMLは適切にエスケープし、構造情報を実行可能なマークアップにしない。保存キャンセル・失敗時は元ソースに影響させない。

### 4.14 FR-13 クリップボードコピー

FR-12と同じフィルタ結果・シリアライザーを用い、vscode.env.clipboard.writeTextで文字列をコピーする。3形式対応を暫定採用。HTMLはHTMLソース文字列であり、リッチテキスト貼付を保証しない。失敗時は通知し、文書を変更しない。

## 5. 🗃️ データモデル

永続DBは不要。以下は通信・メモリ上の論理モデル案。

| モデル | 主な属性 | 責務 |
| --- | --- | --- |
| DocumentSnapshot | uri, version, language, text, eol | 解析対象の未保存内容を含む版 |
| StructureNode | id, kind, name, signature, declaredType, modifiers, attributes, children | 共通階層モデル。配列順は原文順 |
| SourceRange | start, end | UTF-16コード単位の半開区間。0始まり |
| NodeRanges | selectionRange, declarationRange, editRange | 移動先・宣言範囲・編集単位を区別。editRangeは不明ならnull |
| AnalysisResult | uri, version, roots, diagnostics, status | 版にひもづく解析結果 |
| ViewState | query, expandedIds, selectedIds, autoNavigate | 表示・操作状態 |
| EditPlan | uri, version, replacements, warnings, rejectionReason | 編集案または拒否理由 |
| Replacement | range, text | 原文範囲と置換文字列 |

IDはスナップショット内で一意とし、版をまたいだ同一性は保証しない。再選択用に親経路・種類・シグネチャ等を使う場合も曖昧な一致は破棄する。UTF-16とCRLF/LFの変換は原文を基準とする。フィルタ後モデルは正本を変更しない。設定はVS Codeの設定機構を用いる案で、状態保存範囲はQ-05/09に残す。

## 6. 🖥️ 画面設計

| 画面・状態 | 目的 | 主要UI・遷移 |
| --- | --- | --- |
| File Structure | 構造の確認・整理 | ファイル名、全展開/折りたたみ、上下移動、Region作成/解除、出力、自動移動、検索、ツリー |
| Unsupported | 非対応ファイルの明示 | 非対応アイコン・メッセージ、操作無効 |
| Empty / Loading / Error | 文書なし・解析中・失敗の区別 | 状態メッセージ、古い文書への編集禁止 |
| Region名入力 | 作成対象の命名 | VS Code InputBox案、取消可能 |
| 出力形式・保存先選択 | ファイル出力・コピー | QuickPick、保存ダイアログ案 |

WebviewはVS Codeのテーマ変数とキーボード操作を利用し、種類アイコン・シグネチャ・戻り値を区別する。複数選択はCtrl/Cmd・Shiftを候補とし、選択やツリー描画の細則はUI設計で決める。専用アクティビティバーから開き、別ファイルに切り替えると構造を更新する。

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

Hostが拡張機能のインストールディレクトリ内の実行ファイルをshellなしで起動する。起動は必要時、終了は拡張機能のdeactivate時。標準出力はJSON応答専用、標準エラーは診断用。UTF-8の1行1メッセージ案（JSON文字列内部の改行はエスケープ）。要求にはprotocolVersion、requestId、method、paramsを含め、応答は同じIDとresultまたはerrorを返す。要求の候補はhello、analyze、planEdit、shutdown。helloでプロトコル互換性を確認。応答順に依存せずIDと文書版で照合し、タイムアウト・プロセス終了・不正応答は保留要求を失敗させる。終了後の再起動は回数制限付きとし、編集中の文書を勝手に変更しない。通信仕様の最終スキーマと制限値はPoCで固定する。

### 8.2 Webview通信

Webviewからready、filter、select、expand、navigate、move、wrapRegion、unwrapRegion、export、toggleAutoNavigateを送信する案。Hostからstate、structure、errorを返す。操作メッセージには文書URI・version・node IDsを含め、型と操作可否をHostで検証する。Webviewには必要な構造情報だけを送り、原文全体は送らない。CSP、nonce、ローカルリソース制限、textContent等による安全な表示を使用する。

### 8.3 配布

| VSIXターゲット候補 | .NET RID候補 |
| --- | --- |
| win32-x64 / win32-arm64 | win-x64 / win-arm64 |
| darwin-x64 / darwin-arm64 | osx-x64 / osx-arm64 |
| linux-x64 / linux-arm64 | linux-x64 / linux-arm64 |

GitHub Actionsで対象RIDのself-contained publish、対応するVSIXへの同梱、テスト、パッケージ検査を行う。配布ファイルの実行権限、ライセンス・第三者通知、ランタイム更新を確認する。各OS・CPUの実動作、Linuxのシステム依存、macOS実行制約は未検証。対象CPU、Remote/WSL、Alpine等はQ-07で確定する。ブラウザ版はローカルプロセスを起動できない構成のため対象外。利用者への.NET SDK/Runtime・C#拡張機能の追加インストールは要求しない。

## 9. 🧪 テスト戦略

| 層 | 対象 | 主な検証 |
| --- | --- | --- |
| .NET単体 | C#/XML解析、編集計画 | Region、属性、コメント、条件付きコンパイル、複数宣言、XML混合内容、Unicode、改行、範囲境界 |
| TypeScript単体 | 状態・フィルタ・出力・通信 | 一致と祖先保持、XML/HTMLエスケープ、古い応答、拒否・異常終了 |
| VS Code統合 | FR-01〜13 | ファイル追従、非対応表示、自動移動、検索中拒否、未保存内容、Undo/Redo、出力・コピー |
| 配布検証 | 対応OS | .NET/C#拡張機能なしのクリーン環境でインストール・解析・編集 |

要件定義書の38件の受け入れ条件を統合テスト計画に引き継ぐ。PoCではC#とXMLの代表例・境界例について、期待する原文の差分と編集結果を比較する。安全規則違反時に原文が不変であることも必須。解析時間・起動時間・メモリ・VSIXサイズを測るが数値合格基準は未決定。以下は設計確定ゲート。

| ゲート | 合格条件 | 状態 |
| --- | --- | --- |
| G1 C# | Region対応、コメント・属性保持、連続移動、危険境界拒否 | 未実施 |
| G2 XML | 正確な全要素範囲、兄弟移動、混合内容拒否 | 未実施 |
| G3 統合 | 最新版照合、未保存編集、Undo/Redo、プロセス障害 | 未実施 |
| G4 配布 | 合意対象OSで外部.NET/C#拡張なしに動作 | 未実施 |
| G5 性能 | 実測値を取得し目標を合意する | 未実施 |

## 10. 🛡️ 非機能要件

| 要件定義書 | 設計対応 | 確認方法 |
| --- | --- | --- |
| 6.1 デザイン | Webviewの階層・タイプアイコン・シグネチャ・戻り値 | 代表ファイルの目視確認 |
| 6.2 ユーザビリティ | 専用ビューに操作を集約、自動移動切替 | UC-01〜05の操作確認 |
| 6.3 ブランド | C# File Structure / csharp-file-structure | 表示名・パッケージIDの確認。publisher未確定 |

性能・可用性等の数値目標は要件にないため追加しない。編集安全策やWebview/IPCの入力検証は機能実現上の設計判断であり、新規の非機能要件ではない。

### 設計判断と未決事項

| 対応 | 状態・次の確認 |
| --- | --- |
| Q-01 | C#対応構文、無効分岐、Region交差、XML不完全構文をPoCで検証 |
| Q-02 | 順序依存の警告・拒否、コメント所属、編集境界を承認・検証 |
| Q-03 | Region作成/解除の細則を承認 |
| Q-04 | フィルタ条件・祖先/子孫保持を承認 |
| Q-05 | 選択・展開・フォーカス・自動更新をUI設計で承認 |
| Q-06 | 出力スキーマ・コピー形式・属性の扱いを承認 |
| Q-07 | 製品名/IDは後続合意を反映。publisher・VS Code最低版・CPU・Remote範囲未決 |
| Q-08 | Roslyn同梱方針は合意済み。XMLライブラリ・実動作・配布は未検証 |
| Q-09 | 設定範囲・性能目標を承認 |

本書は10章のテンプレートを維持。FR-01〜13の設計対応を記載した。実装、PoC、Mermaidのレンダリング確認は未実施。要件定義書の旧版は変更していない。
