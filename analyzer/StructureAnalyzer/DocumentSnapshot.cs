namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>解析対象の文書を表します。</summary>
/// <param name="Uri">対象文書の URI。</param>
/// <param name="Version">エディタの文書版。</param>
/// <param name="Language">解析に使用する言語。</param>
/// <param name="Text">未保存の変更を含む原文。</param>
/// <param name="Eol">エディタが報告する改行形式。</param>
internal sealed record DocumentSnapshot(string Uri, int Version, string Language, string Text, string Eol);
