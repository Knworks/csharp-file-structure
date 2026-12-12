# MVPの配布前検証

対応する検証IDは [実装への引き継ぎ](05_implementation_readiness.md) の G1〜G5。GitHub Actions の `Verify MVP` は PR の head コミットを完全 SHA でチェックアウトする。手動起動では選択したコミットを使う。成果物名は `mvp-<target>-<SHA>` で、`result.json` とインストールに使う VSIX のファイル名にも同じ完全 SHA を記録する。ローカルでの出力先は `out/verification/<target>/<SHA>/`。同じフォルダーに静的検査の SHA-256、統合ログ、該当する性能測定値が入る。[GitHub のホスト型ランナー](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

## ローカル開発

`package.json` と `global.json` で指定する Node.js、npm、.NET SDK を用意し、`npm ci` を実行する。リポジトリを VS Code で開いて F5 を押すと、事前ビルド後に Extension Development Host が起動する。C#・XAML・XML ファイルを開き、アクティビティバーの「C# File Structure」で構造を確認する。

## 自動検証

| VSIX対象 | ネイティブランナー | 回帰・配布確認 |
| --- | --- | --- |
| `win32-x64` | `windows-2025` | G1〜G3、G4、G5。実クリップボードは手動確認 |
| `win32-arm64` | `windows-11-arm` | G1〜G3、G4。実クリップボードは手動確認 |
| `linux-x64` | `ubuntu-24.04` | G1〜G3、G4。認証付きの専用 Xvfb で実クリップボードを確認 |
| `linux-arm64` | `ubuntu-24.04-arm` | G1〜G3、G4。認証付きの専用 Xvfb で実クリップボードを確認 |
| `darwin-x64` | `macos-15-intel` | G1〜G3、G4。実クリップボードは手動確認 |
| `darwin-arm64` | `macos-15` | G1〜G3、G4。実クリップボードは手動確認 |

対象のネイティブ環境で同じ SHA をチェックアウトし、そのコミットの `package.json` と `global.json` で指定する Node.js、npm、.NET SDK を使って実行する。

```sh
npm run verify:target -- <target> <runner>
```

個別の再実行は以下のとおり。

```sh
npm ci
npm run build
npm test
npm run package -- --target <target>
node scripts/verify-vsix.mjs <target> <vsix>
npm run test:vsix -- <target> <vsix>
```

Linux の画面試験は `xvfb-run -a npm run test:integration` と `xvfb-run -a npm run test:vsix -- <target> <vsix>` を使用する。Windows と macOS の回帰は `npm run test:integration -- --without-clipboard` を使う。実クリップボードを使う経路は、専用 X サーバーまたはホストとの共有を無効にした専用の検証環境で実施する。macOS では通常の署名と属性の検査を有効な状態で起動する。

G5 は `windows-2025` 上で Release の `npm run build` の後に `npm run test:performance` を単独で実行する。3 形式各 5,001 ノードを使い、ウォームアップ後の 20 件の昇順 19 番目を判定する。文書・深さ・ノード・選択・XSD の上限と上限 +1、および 3 秒の期限と回復も実行する。ローカルでログを保存する場合は、実行前に環境変数 `CSHARP_FILE_STRUCTURE_TEST_EVIDENCE` を絶対パスに設定する。制限値は [G5](05_implementation_readiness.md#-g5-性能と上限) に従う。

## リリース担当者の実機確認

対象 VSIX と自動検証の `result.json` で SHA と SHA-256 を照合する。手動で確認した実機、OS・CPU、VS Code、支援技術の版、結果、日時、担当者を記録する。対象ランナーを起動できない場合は「未検証」と記録し、上表と同じネイティブ環境で再実行する。

1. Windows 11 x64 実機で `npm run test:vsix -- win32-x64 <vsix>` を実行し、隔離した VS Code 1.148.0 で製品ビューと同梱 Analyzer の起動、前後の選択で全文が変わらないこと、Region 作成と Undo 後の復元を確認する。
2. NVDA（Windows）、VoiceOver（macOS）、Orca（Linux）をそれぞれ起動する。空の隔離プロファイルへ対象 VSIX をインストールし、宣言を複数持つ C#、要素を複数持つ XAML・XML を開く。長いメソッド名または要素名を含める。
3. サイドバー幅を 240 と 400 CSS px に調整し、明・暗・高コントラストで繰り返す。キーボードでツールバー、検索、ツリーへ移動する。操作名、無効理由、対象名と種別、選択と展開状態の読み上げ、フォーカス表示、長い行の表示を確認する。
4. ツールバーの「Previous Item」「Next Item」をキーボードで操作する。検索と折りたたみを反映した順序、単独選択と読み上げ、先頭・末尾の無効理由を確認する。自動移動のオン・オフでエディタがそれぞれ対応箇所を表示・維持し、文書が変化しないことを確認する。
5. 実クリップボードを確認する場合は、ホスト共有や転送が無効であることを事前に記録する。検索したツリーをテキスト、XML、HTML の順にコピーし、同じ隔離環境の空の文書に貼り付け、形式と内容を照合する。分離を確認できない環境は「未検証」として記録する。

| 手動確認 | SHA / VSIXのSHA-256 | OS・CPU / VS Code | 支援技術と版 | 結果・日時・担当・証跡 |
| --- | --- | --- | --- | --- |
| Windows 11 x64の起動 | | | | 未検証 |
| NVDA | | | | 未検証 |
| VoiceOver | | | | 未検証 |
| Orca | | | | 未検証 |
| Windows/macOS 実クリップボード（対象ごとに記録） | | | | 未検証 |

## 配布判定

配布版のバージョンを `package.json` と `package-lock.json` でそろえ、[変更履歴](../CHANGELOG.md) に同じバージョンの項目を記載する。パッケージ検証では VSIX 内のマニフェストと変更履歴のバージョンが一致することを確認する。

Marketplace の検索用メタデータは `package.json` の `displayName`、`description`、`keywords`、`categories` で管理する。対象ファイルと利用者が行える操作に合わせて記載し、VSIX のマニフェストにタグとカテゴリが反映されることを確認する。 [VS Code 拡張機能マニフェスト](https://code.visualstudio.com/api/references/extension-manifest)

拡張機能一覧用の画像は `package.json` の `icon` で指定する。パッケージ検証では、VSIX の Marketplace 用アイコンの参照先と 256 px 四方の PNG が一致することを確認する。

README のスクリーンショットは、拡張機能が描画する Webview を撮影し、`docs/images/` に置く。VSIX 内の README ではリンクが GitHub 上の画像 URL に変換されるため、配布前に既定ブランチへ反映し、拡張機能の詳細画面で画像が表示されることを確認する。

README のライセンス欄で、本体と同梱コンポーネントのライセンスを区別する。Codicons の出典・ライセンス・改変内容を記載する。VSIX に本体の `LICENSE.txt`、`dist/webview/` の Codicons ライセンス、`licenses/` の .NET・Roslyn のライセンスと第三者通知が含まれることをパッケージ検証で確認する。

CI の `automatedVerification` は自動試験の合否を表し、`distribution` は常に `not-verified` を記録する。配布担当者は別途、対象ごとの実機記録にある完全 SHA と VSIX の SHA-256、必須の実機結果、支援技術の版を確認して最終判定を記録する。記録が足りない対象は未検証とする。

同じ SHA・VSIX で静的検査、ネイティブ起動、および対象の G3 が合格し、該当する手動検証の結果が揃った対象を配布できる。Windows x64 は G5 の規定環境での合格と Windows 11 x64 での実機起動を確認する。クロス生成と WSL の結果はネイティブ判定から除く。結果が失敗または未検証の場合は、失敗箇所や環境制約と再実行時の SHA・結果を記録する。Marketplace 公開と一般公開に必要な署名の手続きは配布担当者が行う。
