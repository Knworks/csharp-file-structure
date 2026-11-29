using System.Xml;
using System.Xml.Linq;
using System.Xml.Schema;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>原文から編集案を作り、再解析した構造と照合します。</summary>
internal static class EditPlanner
{
    #region 内部型

    private sealed record Entry(StructureNode Node, Entry? Parent, List<StructureNode> Siblings, int Index);

    #endregion

    #region 内部メソッド

    /// <summary>選択と交換相手を同じ解析結果で検証し、適用可能な置換だけを返します。</summary>
    /// <param name="snapshot">解析する原文と文書版。</param>
    /// <param name="filtered">構造に検索フィルターが適用されているかどうか。</param>
    /// <param name="kind">移動、Region 作成、Region 解除のいずれか。</param>
    /// <param name="ids">現在の文書版の選択 ID。</param>
    /// <param name="argument">移動方向または Region 名。</param>
    /// <param name="xsd">Host が検証したローカル XSD の原文。</param>
    /// <returns>対象の文書版と置換、警告、拒否理由を含む編集案。</returns>
    internal static EditPlan Create(DocumentSnapshot snapshot, bool filtered, string kind, string[] ids, string? argument, string? xsd)
    {
        EditPlan Reject(string reason) => new(snapshot.Uri, snapshot.Version, [], [], reason);
        var text = snapshot.Text;
        var csharp = snapshot.Language == "csharp";
        if (filtered)
        {
            return Reject("filtered");
        }
        if (kind == "unwrapRegion" && ids.Length != 1)
        {
            return Reject("invalid-unwrap-selection");
        }

        var source = csharp ? SourceText.From(text) : null;
        var syntax = source is null ? null : CSharpSyntaxTree.ParseText(source, new CSharpParseOptions(LanguageVersion.CSharp14)).GetRoot();
        var directives = syntax?.DescendantTrivia(descendIntoTrivia: true).Select(trivia => trivia.GetStructure())
            .OfType<DirectiveTriviaSyntax>().ToArray();
        if (directives?.Any(directive => directive is not (RegionDirectiveTriviaSyntax or EndRegionDirectiveTriviaSyntax)) == true)
        {
            return Reject("non-region-directive");
        }

        var structure = Analyze(snapshot.Language, text);
        if (structure.Status != "ok")
        {
            return Reject(structure.Diagnostics.Any(item => item.Code == "crossing-region") ? "crossing-region" : "invalid-source");
        }

        var entries = Entries(structure.Roots).ToDictionary(entry => entry.Node.Id);
        if (ids.Length == 0 || ids.Distinct().Count() != ids.Length || ids.Any(id => !entries.ContainsKey(id)))
        {
            return Reject("invalid-selection");
        }

        var selection = ids.Select(id => entries[id]).OrderBy(entry => entry.Index).ToArray();
        var first = selection[0];
        if (selection.Any(entry => !ReferenceEquals(entry.Siblings, first.Siblings)))
        {
            return Reject("different-parent");
        }
        if (selection[^1].Index - first.Index + 1 != selection.Length)
        {
            return Reject("non-contiguous");
        }

        var warnings = new List<string>();
        var expected = new List<StructureNode>(first.Siblings);
        EditReplacement replacement;
        if (kind == "move")
        {
            if (first.Parent is null)
            {
                return Reject("root");
            }

            var up = argument == "up";
            var neighbor = up ? first.Index - 1 : selection[^1].Index + 1;
            if (neighbor < 0 || neighbor >= expected.Count)
            {
                return Reject("boundary");
            }

            var start = Math.Min(first.Index, neighbor);
            var units = expected.GetRange(start, selection.Length + 1);
            SourceRange?[] ranges;
            if (syntax is not null && source is not null)
            {
                var container = Container(first);
                var members = Members(syntax);
                if (container?.Kind == "EnumDeclaration")
                {
                    return Reject(members.Values.OfType<EnumMemberDeclarationSyntax>().Any(member =>
                        member.SpanStart >= container.DeclarationRange.Start && member.Span.End <= container.DeclarationRange.End
                        && member.EqualsValue is null) ? "implicit-enum-value" : "unsupported-csharp-unit");
                }
                if (Entries(units).Any(entry => members.TryGetValue(entry.Node.DeclarationRange.Start, out var member)
                    && HasInitializer(member)))
                {
                    return Reject("initializer-order");
                }
                if (!IsType(container) || units.Any(node => !IsMovable(node)))
                {
                    return Reject("unsupported-csharp-unit");
                }

                var comments = syntax.DescendantTrivia().Where(IsComment).ToArray();
                ranges = units.Select(node => node.Kind == "Region"
                    ? RegionRange(node, source, text, comments)
                    : MemberRange(members.GetValueOrDefault(node.DeclarationRange.Start), source, text)).ToArray();
                warnings.Add("csharp-order");
            }
            else
            {
                var document = ReadXml(text);
                var xmlElements = document.Root!.DescendantsAndSelf().ToArray();
                var xmlNodes = Entries(structure.Roots).Select(entry => entry.Node).ToArray();
                if (xmlElements.Length != xmlNodes.Length)
                {
                    return Reject("reparse-mismatch");
                }

                var parent = xmlElements[Array.IndexOf(xmlNodes, first.Parent.Node)];
                if (xmlElements.Any(element => element.Attribute(XNamespace.Xml + "space") is not null))
                {
                    return Reject("xml-space");
                }
                if (xmlElements.Any(element => element.Nodes().Any(node => node is XCData
                    || node is XText value && value.Value.Any(character => character is not (' ' or '\t' or '\r' or '\n')))))
                {
                    return Reject("mixed-content");
                }
                if (parent.Nodes().Any(node => node is XComment or XProcessingInstruction))
                {
                    return Reject("xml-sibling-trivia");
                }

                if (snapshot.Language == "xaml" && (parent.AncestorsAndSelf().Any(IsResource)
                    || units.Select(node => xmlElements[Array.IndexOf(xmlNodes, node)])
                        .Any(element => element.DescendantsAndSelf().Any(IsResource))))
                {
                    return Reject("xaml-resource-order");
                }
                ranges = units.Select(node => (SourceRange?)node.DeclarationRange).ToArray();
                warnings.Add(snapshot.Language == "xaml" ? "xaml-order" : "xml-order");
            }

            if (!SafeRanges(ranges, text))
            {
                return Reject("ambiguous-edit-range");
            }

            var split = up ? 1 : units.Count - 1;
            var left = new SourceRange(ranges[0]!.Value.Start, ranges[split - 1]!.Value.End);
            var right = new SourceRange(ranges[split]!.Value.Start, ranges[^1]!.Value.End);
            replacement = new(new(left.Start, right.End), text[right.Start..right.End]
                + text[left.End..right.Start] + text[left.Start..left.End]);
            expected.RemoveRange(start, units.Count);
            expected.InsertRange(start, units.Skip(split).Concat(units.Take(split)));
        }
        else if (source is null || syntax is null)
        {
            return Reject("csharp-required");
        }
        else if (kind == "wrapRegion")
        {
            var name = argument?.Trim();
            if (string.IsNullOrEmpty(name) || argument!.AsSpan().IndexOfAny("\r\n\u0085\u2028\u2029") >= 0)
            {
                return Reject("invalid-region-name");
            }
            var members = Members(syntax);
            if (!IsType(Container(first)) || selection.Any(entry => entry.Node.Kind == "Region"))
            {
                return Reject("unsupported-region-selection");
            }
            var ranges = selection.Select(entry => MemberRange(members.GetValueOrDefault(entry.Node.DeclarationRange.Start), source, text)).ToArray();
            if (!SafeRanges(ranges, text))
            {
                return Reject("ambiguous-edit-range");
            }
            var start = ranges[0]!.Value.Start;
            var end = ranges[^1]!.Value.End;
            var indent = new string(text[start..end].TakeWhile(character => character is ' ' or '\t').ToArray());
            var line = source.Lines.GetLineFromPosition(start);
            var newline = line.EndIncludingLineBreak > line.End ? text[line.End..line.EndIncludingLineBreak]
                : snapshot.Eol == "crlf" ? "\r\n" : "\n";
            replacement = new(new(start, end), $"{indent}#region {name}{newline}{text[start..end]}{newline}{indent}#endregion");
            var region = new StructureNode("Region", name, default, default);
            region.Children.AddRange(selection.Select(entry => entry.Node));
            expected.RemoveRange(first.Index, selection.Length);
            expected.Insert(first.Index, region);
        }
        else
        {
            if (first.Node.Kind != "Region")
            {
                return Reject("invalid-unwrap-selection");
            }
            var range = first.Node.DeclarationRange;
            var open = source.Lines.GetLineFromPosition(range.Start);
            var close = source.Lines.GetLineFromPosition(range.End - 1);
            if (open.LineNumber >= close.LineNumber || !Horizontal(text[open.Start..range.Start])
                || !Horizontal(text[range.End..close.End]))
            {
                return Reject("ambiguous-edit-range");
            }

            var inside = text[open.EndIncludingLineBreak..close.Start];
            var start = open.Start;
            if (close.End == text.Length)
            {
                if (inside.Length > 0)
                {
                    inside = inside[..(source.Lines[close.LineNumber - 1].End - open.EndIncludingLineBreak)];
                }
                else if (open.LineNumber > 0)
                {
                    start = source.Lines[open.LineNumber - 1].End;
                }
            }
            else if (close.EndIncludingLineBreak == text.Length && start == 0 && inside.Length == 0)
            {
                inside = text[close.End..close.EndIncludingLineBreak];
            }
            replacement = new(new(start, close.EndIncludingLineBreak), inside);
            expected.RemoveAt(first.Index);
            expected.InsertRange(first.Index, first.Node.Children);
        }

        var candidate = text[..replacement.Range.Start] + replacement.Text + text[replacement.Range.End..];
        if (candidate == text)
        {
            return Reject("unchanged");
        }

        var reparsed = Analyze(snapshot.Language, candidate);
        if (reparsed.Status != "ok" || !Matches(structure.Roots, reparsed.Roots, first.Siblings, expected))
        {
            return Reject("reparse-mismatch");
        }

        if (snapshot.Language == "xml")
        {
            var schema = ValidateSchema(candidate, reparsed.Roots[0], xsd);
            if (schema == "xsd-invalid")
            {
                return Reject(schema);
            }
            warnings.Add(schema);
        }

        return new(snapshot.Uri, snapshot.Version, [replacement], [.. warnings], null);
    }

    #endregion

    #region プライベートメソッド

    private static ParsedStructure Analyze(string language, string text) => text.Length > AnalysisLimits.Document
        ? ParsedStructure.Failure("document-limit")
        : language == "csharp" ? CSharpAnalyzer.Analyze(text) : XmlAnalyzer.Analyze(text, language == "xaml");

    private static IEnumerable<Entry> Entries(List<StructureNode> nodes, Entry? parent = null)
    {
        for (var index = 0; index < nodes.Count; index++)
        {
            var entry = new Entry(nodes[index], parent, nodes, index);
            yield return entry;
            foreach (var child in Entries(entry.Node.Children, entry))
            {
                yield return child;
            }
        }
    }

    private static StructureNode? Container(Entry entry)
    {
        var parent = entry.Parent;
        while (parent?.Node.Kind == "Region")
        {
            parent = parent.Parent;
        }
        return parent?.Node;
    }

    private static bool IsType(StructureNode? node) => node?.Kind is "ClassDeclaration" or "StructDeclaration"
        or "RecordDeclaration" or "RecordStructDeclaration" or "InterfaceDeclaration";

    private static bool IsMovable(StructureNode node) => node.Kind switch
    {
        "MethodDeclaration" => node.Children.Count == 0,
        "Region" => node.Children.Count > 0 && node.Children.All(IsMovable),
        _ => false,
    };

    private static Dictionary<int, MemberDeclarationSyntax> Members(SyntaxNode root) =>
        root.DescendantNodes(node => node is CompilationUnitSyntax or BaseNamespaceDeclarationSyntax
            or TypeDeclarationSyntax or EnumDeclarationSyntax).OfType<MemberDeclarationSyntax>()
            .Where(node => node is not GlobalStatementSyntax).ToDictionary(node => node.SpanStart);

    private static bool HasInitializer(MemberDeclarationSyntax member) => member switch
    {
        BaseFieldDeclarationSyntax field => field.Declaration.Variables.Any(variable => variable.Initializer is not null),
        PropertyDeclarationSyntax property => property.Initializer is not null,
        _ => false,
    };

    private static bool SafeRanges(SourceRange?[] ranges, string text)
    {
        for (var index = 0; index < ranges.Length; index++)
        {
            if (ranges[index] is not { } current)
            {
                return false;
            }
            if (index > 0 && (ranges[index - 1]!.Value.End > current.Start
                || !string.IsNullOrWhiteSpace(text[ranges[index - 1]!.Value.End..current.Start])))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsComment(SyntaxTrivia trivia) => trivia.Kind() is SyntaxKind.SingleLineCommentTrivia
        or SyntaxKind.MultiLineCommentTrivia or SyntaxKind.SingleLineDocumentationCommentTrivia
        or SyntaxKind.MultiLineDocumentationCommentTrivia;

    private static bool Horizontal(string text) => text.All(character => character is ' ' or '\t');

    private static SourceRange? MemberRange(MemberDeclarationSyntax? member, SourceText source, string text)
    {
        if (member is null)
        {
            return null;
        }
        var start = member.SpanStart;
        foreach (var trivia in member.GetLeadingTrivia().Reverse())
        {
            if (trivia.IsKind(SyntaxKind.WhitespaceTrivia) || trivia.IsKind(SyntaxKind.EndOfLineTrivia))
            {
                continue;
            }
            if (!IsComment(trivia))
            {
                break;
            }
            var comment = trivia.FullSpan;
            var end = comment.End;
            while (end > comment.Start && text[end - 1] is '\r' or '\n')
            {
                end--;
            }
            if (source.Lines.GetLineFromPosition(start).LineNumber - source.Lines.GetLineFromPosition(end - 1).LineNumber > 1)
            {
                return null;
            }
            start = comment.Start;
        }

        var finish = member.Span.End;
        foreach (var trivia in member.GetTrailingTrivia())
        {
            if (trivia.IsKind(SyntaxKind.EndOfLineTrivia))
            {
                break;
            }
            if (IsComment(trivia))
            {
                finish = trivia.Span.End;
            }
        }
        return WholeLines(new(start, finish), source, text);
    }

    private static SourceRange? RegionRange(StructureNode node, SourceText source, string text, SyntaxTrivia[] comments)
    {
        var range = WholeLines(node.DeclarationRange, source, text);
        if (range is not { } lines)
        {
            return null;
        }
        var preceding = comments.LastOrDefault(comment => comment.Span.End <= lines.Start);
        if (preceding.RawKind != 0 && string.IsNullOrWhiteSpace(text[preceding.Span.End..lines.Start])
            && Horizontal(text[source.Lines.GetLineFromPosition(preceding.SpanStart).Start..preceding.SpanStart]))
        {
            return null;
        }
        return lines;
    }

    private static SourceRange? WholeLines(SourceRange range, SourceText source, string text)
    {
        var start = source.Lines.GetLineFromPosition(range.Start).Start;
        var end = source.Lines.GetLineFromPosition(range.End - 1).End;
        return end >= range.End && Horizontal(text[start..range.Start]) && Horizontal(text[range.End..end])
            ? new SourceRange(start, end) : null;
    }

    private static bool Matches(List<StructureNode> before, List<StructureNode> after, List<StructureNode> changed, List<StructureNode> expected)
    {
        var left = ReferenceEquals(before, changed) ? expected : before;
        return left.Count == after.Count && left.Zip(after).All(pair =>
            pair.First.Kind == pair.Second.Kind && pair.First.Name == pair.Second.Name
            && pair.First.Signature == pair.Second.Signature && pair.First.DeclaredType == pair.Second.DeclaredType
            && pair.First.NamespaceUri == pair.Second.NamespaceUri
            && (pair.First.Attributes ?? []).SequenceEqual(pair.Second.Attributes ?? [])
            && Matches(pair.First.Children, pair.Second.Children, changed, expected));
    }

    private static bool IsResource(XElement element) => element.Name.LocalName == "ResourceDictionary"
        || element.Name.LocalName.EndsWith(".Resources", StringComparison.Ordinal);

    private static XmlReaderSettings ReaderSettings() => new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        MaxCharactersInDocument = AnalysisLimits.Document,
    };

    private static XDocument ReadXml(string text)
    {
        using var reader = XmlReader.Create(new StringReader(text.TrimStart('\uFEFF')), ReaderSettings());
        return XDocument.Load(reader, LoadOptions.PreserveWhitespace);
    }

    private static string ValidateSchema(string candidate, StructureNode root, string? xsd)
    {
        if (xsd is null)
        {
            return "xsd-not-evaluated";
        }

        var schemas = new XmlSchemaSet { XmlResolver = null };
        try
        {
            using var source = XmlReader.Create(new StringReader(xsd.TrimStart('\uFEFF')), ReaderSettings());
            var schema = XmlSchema.Read(source, null);
            if (schema is null || schema.Includes.Count != 0)
            {
                return "xsd-not-evaluated";
            }
            schemas.Add(schema);
            schemas.Compile();
            var localName = root.Name[(root.Name.LastIndexOf(':') + 1)..];
            if (!schemas.GlobalElements.Contains(new XmlQualifiedName(localName, root.NamespaceUri)))
            {
                return "xsd-not-evaluated";
            }
        }
        catch (Exception exception) when (exception is XmlException or XmlSchemaException)
        {
            return "xsd-not-evaluated";
        }

        var settings = ReaderSettings();
        settings.ValidationType = ValidationType.Schema;
        settings.ValidationFlags = XmlSchemaValidationFlags.ProcessIdentityConstraints;
        settings.Schemas = schemas;
        var invalid = false;
        settings.ValidationEventHandler += (_, args) => invalid |= args.Severity == XmlSeverityType.Error;
        using var reader = XmlReader.Create(new StringReader(candidate.TrimStart('\uFEFF')), settings);
        while (reader.Read())
        {
            // 文書末尾まで読み進め、スキーマ検証イベントを受け取ります。
        }
        return invalid ? "xsd-invalid" : "xsd-valid";
    }

    #endregion
}
