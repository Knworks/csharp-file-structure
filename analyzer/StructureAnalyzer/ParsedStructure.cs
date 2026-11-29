namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>解析結果の構造と診断を保持します。</summary>
/// <param name="Roots">原文順の最上位ノード。</param>
/// <param name="Diagnostics">診断一覧。</param>
/// <param name="Status">構造の確定状況。</param>
internal sealed record ParsedStructure(List<StructureNode> Roots, List<AnalysisDiagnostic> Diagnostics, string Status)
{
    #region 内部メソッド

    /// <summary>構造を確定できない場合の解析結果を作成します。</summary>
    /// <param name="code">失敗理由を表す固定の診断コード。</param>
    /// <returns>空のツリーと失敗時の診断。</returns>
    internal static ParsedStructure Failure(string code) => new([], [new AnalysisDiagnostic(code)], "error");

    #endregion
}
