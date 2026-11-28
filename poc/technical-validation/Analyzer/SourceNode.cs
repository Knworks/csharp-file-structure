namespace Knworks.CSharpFileStructure.Poc;

/// <summary>原文のUTF-16範囲と、表示および移動に必要な情報を保持します。</summary>
internal sealed record SourceNode(string Kind, string Name, SourceRange Range)
{
    public string Id => $"{Kind}:{Range.Start}";
    public SourceRange? EditRange { get; set; }
    public bool HasUnattachedTrivia { get; set; }
    public string? NamespaceUri { get; init; }
    public Dictionary<string, string>? Attributes { get; init; }
    public SourceNode? Parent { get; set; }
    public List<SourceNode> Children { get; } = [];
}

internal readonly record struct SourceRange(int Start, int End)
{
    internal bool Contains(SourceRange other) => Start <= other.Start && other.End <= End;
    internal bool Overlaps(SourceRange other) => Start < other.End && other.Start < End;
    internal string Slice(string text) => text[Start..End];
}

internal sealed record Analysis(List<SourceNode> Roots, List<string> Diagnostics, string? EditBlock = null);
internal sealed record EditPlan(string? RejectionReason, Replacement? Replacement, string? Warning = null)
{
    internal static EditPlan Reject(string reason) => new(reason, null);
}

internal sealed record Replacement(SourceRange Range, string Text);
