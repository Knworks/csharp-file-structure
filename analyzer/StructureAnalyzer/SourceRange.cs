namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>原文の UTF-16 半開区間を表します。</summary>
/// <param name="Start">範囲の先頭位置。</param>
/// <param name="End">範囲末尾の直後の位置。</param>
internal readonly record struct SourceRange(int Start, int End);
