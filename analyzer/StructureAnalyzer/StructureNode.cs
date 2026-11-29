namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>原文中の宣言または要素を表します。</summary>
/// <param name="Kind">宣言または要素の種別。</param>
/// <param name="Name">表示用の名前。</param>
/// <param name="SelectionRange">ナビゲーション時の選択範囲。</param>
/// <param name="DeclarationRange">宣言全体または要素全体の範囲。</param>
/// <param name="Signature">名前と引数からなる表示用シグネチャ。</param>
/// <param name="DeclaredType">原文で宣言された型または戻り値の型。</param>
/// <param name="Modifiers">原文順の修飾子。</param>
/// <param name="NamespaceUri">XML 要素の名前空間 URI。</param>
/// <param name="Attributes">原文順の XML 属性。</param>
/// <param name="Identifier">XML または XAML の識別属性の値。</param>
/// <param name="StartTagRange">XML の開始タグ全体の範囲。</param>
/// <param name="EndTagRange">XML の終了タグ全体の範囲。</param>
internal sealed record StructureNode(
    string Kind,
    string Name,
    SourceRange SelectionRange,
    SourceRange DeclarationRange,
    string? Signature = null,
    string? DeclaredType = null,
    string[]? Modifiers = null,
    string? NamespaceUri = null,
    List<XmlAttributeInfo>? Attributes = null,
    string? Identifier = null,
    SourceRange? StartTagRange = null,
    SourceRange? EndTagRange = null)
{
    #region プロパティ

    /// <summary>スナップショット内で一意になる構造ノードの識別子を取得します。</summary>
    public string Id => $"{Kind}:{DeclarationRange.Start}";

    /// <summary>確定した編集単位の範囲を取得します。</summary>
    /// <value>編集範囲は編集計画で決定するため、常に null。</value>
    public SourceRange? EditRange => null;

    /// <summary>原文順の子ノードを取得します。</summary>
    public List<StructureNode> Children { get; } = [];

    #endregion
}
