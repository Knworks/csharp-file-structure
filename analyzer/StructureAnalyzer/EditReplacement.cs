namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>適用前の原文に対する置換を表します。</summary>
/// <param name="Range">置換する原文の範囲。</param>
/// <param name="Text">置換後の文字列。</param>
internal sealed record EditReplacement(SourceRange Range, string Text);
