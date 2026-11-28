using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Knworks.CSharpFileStructure.Poc;

/// <summary>Roslynの宣言とRegionを原文の範囲で照合します。</summary>
internal static class CSharpProbe
{
    /// <summary>宣言とRegionの階層を取り出します。</summary>
    /// <param name="text">解析対象の原文です。</param>
    /// <returns>原文順のノードと編集可否の根拠です。</returns>
    internal static Analysis Analyze(string text)
    {
        var source = SourceText.From(text);
        var tree = CSharpSyntaxTree.ParseText(source, new CSharpParseOptions(LanguageVersion.CSharp14));
        var root = tree.GetCompilationUnitRoot();
        var diagnostics = tree.GetDiagnostics()
            .Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error)
            .Select(diagnostic => diagnostic.Id).ToList();
        var declarations = root.DescendantNodes(node => node is CompilationUnitSyntax
            or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax or EnumDeclarationSyntax)
            .OfType<MemberDeclarationSyntax>()
            .Where(member => member is not GlobalStatementSyntax)
            .Select(member => new SourceNode(member.Kind().ToString(), MemberName(member), Range(member.Span))
            {
                EditRange = diagnostics.Count == 0 && member is MethodDeclarationSyntax ? MethodRange(member, source, text) : null,
            }).ToList();
        var directives = root.DescendantTrivia(descendIntoTrivia: true)
            .Select(trivia => trivia.GetStructure()).OfType<DirectiveTriviaSyntax>().ToArray();
        var comments = root.DescendantTrivia().Where(IsComment).ToArray();
        var regions = new List<SourceNode>();
        var opened = new Stack<RegionDirectiveTriviaSyntax>();
        foreach (var directive in directives.Where(directive => directive.IsActive))
        {
            if (directive is RegionDirectiveTriviaSyntax start)
            {
                opened.Push(start);
            }
            else if (directive is EndRegionDirectiveTriviaSyntax end && opened.TryPop(out var startRegion))
            {
                var range = new SourceRange(startRegion.SpanStart, end.Span.End);
                if (declarations.Any(node => node.Range.Overlaps(range)
                    && !node.Range.Contains(range) && !range.Contains(node.Range)))
                {
                    diagnostics.Add("crossing-region");
                    continue;
                }

                var regionName = text[startRegion.RegionKeyword.Span.End..source.Lines.GetLineFromPosition(startRegion.SpanStart).End].Trim();
                var lineStart = source.Lines.GetLineFromPosition(range.Start).Start;
                var lineEnd = source.Lines.GetLineFromPosition(range.End - 1).End;
                var preceding = comments.LastOrDefault(comment => comment.Span.End <= lineStart);
                var adjacentComment = preceding.RawKind != 0
                    && string.IsNullOrWhiteSpace(text[preceding.Span.End..lineStart])
                    && string.IsNullOrWhiteSpace(text[source.Lines.GetLineFromPosition(preceding.SpanStart).Start..preceding.SpanStart]);
                regions.Add(new SourceNode("Region", regionName, range)
                {
                    EditRange = adjacentComment || lineEnd < range.End ? null : new SourceRange(lineStart, lineEnd),
                });
            }
        }

        var roots = new List<SourceNode>();
        var parents = new Stack<SourceNode>();
        foreach (var node in declarations.Concat(regions).OrderBy(node => node.Range.Start).ThenByDescending(node => node.Range.End))
        {
            while (parents.TryPeek(out var previous) && !previous.Range.Contains(node.Range))
            {
                parents.Pop();
            }

            if (parents.TryPeek(out var parent))
            {
                node.Parent = parent;
                parent.Children.Add(node);
            }
            else
            {
                roots.Add(node);
            }

            if (parents.Count == 64)
            {
                return new Analysis([], ["csharp-depth-limit"]);
            }

            parents.Push(node);
        }

        var editBlock = directives.Any(directive => directive is not (RegionDirectiveTriviaSyntax or EndRegionDirectiveTriviaSyntax))
            ? "non-region-directive"
            : null;
        return new Analysis(roots, diagnostics, editBlock);
    }

    private static SourceRange? MethodRange(MemberDeclarationSyntax member, SourceText source, string text)
    {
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

            // Documentation trivia can include its terminating newline.
            var commentLastLine = source.Lines.GetLineFromPosition(trivia.Span.End - 1).LineNumber;
            if (source.Lines.GetLineFromPosition(start).LineNumber - commentLastLine > 1)
            {
                return null;
            }

            start = trivia.SpanStart;
        }

        var end = member.Span.End;
        foreach (var trivia in member.GetTrailingTrivia())
        {
            if (trivia.IsKind(SyntaxKind.EndOfLineTrivia))
            {
                break;
            }

            if (IsComment(trivia))
            {
                end = trivia.Span.End;
            }
        }

        var lineStart = source.Lines.GetLineFromPosition(start).Start;
        var lineEnd = source.Lines.GetLineFromPosition(end - 1).End;
        if (end > lineEnd || !string.IsNullOrWhiteSpace(text[lineStart..start]) || !string.IsNullOrWhiteSpace(text[end..lineEnd]))
        {
            return null;
        }

        return new SourceRange(lineStart, lineEnd);
    }

    private static bool IsComment(SyntaxTrivia trivia) => trivia.Kind() is
        SyntaxKind.SingleLineCommentTrivia or SyntaxKind.MultiLineCommentTrivia
        or SyntaxKind.SingleLineDocumentationCommentTrivia or SyntaxKind.MultiLineDocumentationCommentTrivia;

    private static SourceRange Range(TextSpan span) => new(span.Start, span.End);

    private static string MemberName(MemberDeclarationSyntax member) => member switch
    {
        BaseNamespaceDeclarationSyntax value => value.Name.ToString(),
        BaseTypeDeclarationSyntax value => value.Identifier.ValueText,
        DelegateDeclarationSyntax value => value.Identifier.ValueText,
        BaseFieldDeclarationSyntax value => string.Join(", ", value.Declaration.Variables.Select(variable => variable.Identifier.ValueText)),
        MethodDeclarationSyntax value => value.Identifier.ValueText,
        ConstructorDeclarationSyntax value => value.Identifier.ValueText,
        DestructorDeclarationSyntax value => value.Identifier.ValueText,
        PropertyDeclarationSyntax value => value.Identifier.ValueText,
        EventDeclarationSyntax value => value.Identifier.ValueText,
        EnumMemberDeclarationSyntax value => value.Identifier.ValueText,
        IndexerDeclarationSyntax => "this",
        OperatorDeclarationSyntax value => value.OperatorToken.Text,
        ConversionOperatorDeclarationSyntax value => value.Type.ToString(),
        _ => member.Kind().ToString(),
    };
}
