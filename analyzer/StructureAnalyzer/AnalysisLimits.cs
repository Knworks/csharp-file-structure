namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>解析の共通上限を定義します。</summary>
internal static class AnalysisLimits
{
    #region 定数定義

    /// <summary>文書の UTF-16 コード単位数の上限。</summary>
    internal const int Document = 262_144;

    /// <summary>最上位ノードを一段目とする階層の上限。</summary>
    internal const int Depth = 64;

    /// <summary>構造ノード総数の上限。</summary>
    internal const int Nodes = 10_000;

    #endregion
}
