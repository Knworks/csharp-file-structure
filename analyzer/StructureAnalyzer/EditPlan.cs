namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>特定の文書版に対する置換案、または置換を生成できなかった理由を表します。</summary>
/// <param name="Uri">解析した文書の URI。</param>
/// <param name="Version">解析した文書の版。</param>
/// <param name="Replacements">非重複の置換。拒否した場合は空。</param>
/// <param name="Warnings">適用前に表示する警告のコード。</param>
/// <param name="RejectionReason">拒否理由のコード。置換可能な場合は null。</param>
internal sealed record EditPlan(string Uri, int Version, EditReplacement[] Replacements, string[] Warnings, string? RejectionReason);
