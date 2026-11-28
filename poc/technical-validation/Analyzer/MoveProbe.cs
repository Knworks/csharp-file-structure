namespace Knworks.CSharpFileStructure.Poc;

/// <summary>同じ親に属する原文の編集単位から置換案を生成します。</summary>
internal static class MoveProbe
{
    /// <summary>指定した方向の隣接単位との交換を検証します。</summary>
    /// <param name="text">編集前の原文です。</param>
    /// <param name="language">文書の言語です。</param>
    /// <param name="ids">同一スナップショットの選択ノードIdです。</param>
    /// <param name="direction">上または下への移動です。</param>
    /// <param name="filtered">検索絞り込みの適用状態です。</param>
    /// <returns>再解析済みの置換案、または操作を拒否した理由です。</returns>
    internal static EditPlan Plan(string text, string language, string[] ids, string direction, bool filtered)
    {
        if (filtered || ids.Length == 0 || direction is not ("up" or "down"))
        {
            return EditPlan.Reject("invalid-selection-or-filter");
        }

        var analysis = Analyze(text, language);
        if (analysis.Diagnostics.Count > 0 || analysis.EditBlock is not null)
        {
            return EditPlan.Reject(analysis.EditBlock ?? "invalid-source");
        }

        var nodes = Flatten(analysis.Roots).ToDictionary(node => node.Id);
        if (ids.Distinct().Count() != ids.Length || ids.Any(id => !nodes.ContainsKey(id)))
        {
            return EditPlan.Reject("invalid-selection");
        }

        var selected = ids.Select(id => nodes[id]).OrderBy(node => node.Range.Start).ToArray();
        var parent = selected[0].Parent;
        if (parent is null || selected.Any(node => !ReferenceEquals(node.Parent, parent)))
        {
            return EditPlan.Reject("different-parent-or-root");
        }

        var siblings = parent.Children;
        var first = siblings.FindIndex(node => ReferenceEquals(node, selected[0]));
        var last = first + selected.Length - 1;
        if (last >= siblings.Count || !siblings.GetRange(first, selected.Length).SequenceEqual(selected, ReferenceEqualityComparer.Instance))
        {
            return EditPlan.Reject("non-contiguous");
        }

        var up = direction == "up";
        var neighbor = up ? first - 1 : last + 1;
        if (neighbor < 0 || neighbor >= siblings.Count)
        {
            return EditPlan.Reject("boundary");
        }

        var from = up ? neighbor : first;
        var to = up ? last : neighbor;
        var units = siblings.GetRange(from, to - from + 1);
        var csharp = language == "csharp";
        if (csharp)
        {
            var container = parent;
            while (container.Kind == "Region" && container.Parent is { } outer)
            {
                container = outer;
            }

            if (container.Kind is not ("ClassDeclaration" or "StructDeclaration" or "RecordDeclaration" or "RecordStructDeclaration" or "InterfaceDeclaration")
                || units.Any(node => !IsMovableCSharp(node)))
            {
                return EditPlan.Reject("unsupported-csharp-unit");
            }
        }
        else if (parent.HasUnattachedTrivia)
        {
            return EditPlan.Reject("xml-sibling-trivia");
        }
        else if (language == "xaml" && (IsResourceScope(parent) || Flatten(units).Any(IsResourceDeclaration)))
        {
            return EditPlan.Reject("xaml-resource-order");
        }

        if (units.Any(node => node.EditRange is null))
        {
            return EditPlan.Reject("ambiguous-edit-range");
        }

        var ranges = units.Select(node => node.EditRange.GetValueOrDefault()).ToArray();
        for (var index = 1; index < ranges.Length; index++)
        {
            if (ranges[index - 1].End > ranges[index].Start ||
                !string.IsNullOrWhiteSpace(text[ranges[index - 1].End..ranges[index].Start]))
            {
                return EditPlan.Reject("ambiguous-gap");
            }
        }

        var split = up ? 1 : ranges.Length - 1;
        var left = new SourceRange(ranges[0].Start, ranges[split - 1].End);
        var right = new SourceRange(ranges[split].Start, ranges[^1].End);
        var range = new SourceRange(left.Start, right.End);
        var replacement = right.Slice(text) + text[left.End..right.Start] + left.Slice(text);
        var edited = text[..range.Start] + replacement + text[range.End..];
        var reparsed = Analyze(edited, language);
        var newParent = Flatten(reparsed.Roots).SingleOrDefault(node => node.Id == parent.Id);
        var expected = siblings.Take(from).Concat(units.Skip(split)).Concat(units.Take(split)).Concat(siblings.Skip(to + 1));
        if (reparsed.Diagnostics.Count > 0 || newParent is null ||
            !expected.Select(node => node.Range.Slice(text)).SequenceEqual(newParent.Children.Select(node => node.Range.Slice(edited))))
        {
            return EditPlan.Reject("reparse-mismatch");
        }

        return new EditPlan(null, new Replacement(range, replacement), "order-may-change-semantics");
    }

    internal static Analysis Analyze(string text, string language) =>
        language == "csharp" ? CSharpProbe.Analyze(text) : XmlProbe.Analyze(text);

    private static bool IsResourceScope(SourceNode node)
    {
        for (var current = node; current is not null; current = current.Parent)
        {
            if (IsResourceDeclaration(current))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsResourceDeclaration(SourceNode node)
    {
        var localName = node.Name[(node.Name.LastIndexOf(':') + 1)..];
        return localName == "ResourceDictionary" || localName.EndsWith(".Resources", StringComparison.Ordinal);
    }

    private static bool IsMovableCSharp(SourceNode node) => node.Kind switch
    {
        "MethodDeclaration" => node.Children.Count == 0,
        "Region" => node.Children.Count > 0 && node.Children.All(IsMovableCSharp),
        _ => false,
    };

    private static IEnumerable<SourceNode> Flatten(IEnumerable<SourceNode> nodes)
    {
        foreach (var node in nodes)
        {
            yield return node;
            foreach (var child in Flatten(node.Children))
            {
                yield return child;
            }
        }
    }
}
