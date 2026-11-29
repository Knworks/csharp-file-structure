namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>機密情報を含まない診断コードと位置を表します。</summary>
/// <param name="Code">固定の診断識別子。</param>
/// <param name="Range">位置を特定できた場合の診断範囲。</param>
internal sealed record AnalysisDiagnostic(string Code, SourceRange? Range = null);
