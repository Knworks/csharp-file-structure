namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>XML 属性の修飾名と展開名を保持します。</summary>
/// <param name="Name">接頭辞を含む属性名。</param>
/// <param name="LocalName">接頭辞を除いた属性名。</param>
/// <param name="NamespaceUri">属性の名前空間 URI。</param>
/// <param name="Value">実体参照を解決した属性値。</param>
internal sealed record XmlAttributeInfo(string Name, string LocalName, string NamespaceUri, string Value);
