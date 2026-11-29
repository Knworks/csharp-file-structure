using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;

namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>Roslyn の構文から宣言と有効な Region を抽出します。</summary>
internal static class CSharpAnalyzer
{
    #region 内部メソッド

    /// <summary>宣言、Region、構文診断を UTF-16 の位置に対応付けます。</summary>
    /// <param name="text">解析する C# の原文。</param>
    /// <returns>原文順の構造と診断。</returns>
    internal static ParsedStructure Analyze(string text)
    {
        var source = SourceText.From(text);
        var tree = CSharpSyntaxTree.ParseText(source, new CSharpParseOptions(LanguageVersion.CSharp14));
        var root = tree.GetCompilationUnitRoot();
        var diagnostics = tree.GetDiagnostics()
            .Where(diagnostic => diagnostic.Severity == DiagnosticSeverity.Error)
            .Select(diagnostic => new AnalysisDiagnostic(diagnostic.Id, Range(diagnostic.Location.SourceSpan)))
            .ToList();
        var declarations = root.DescendantNodes(node => node is CompilationUnitSyntax
            or BaseNamespaceDeclarationSyntax or TypeDeclarationSyntax or EnumDeclarationSyntax)
            .OfType<MemberDeclarationSyntax>()
            .Select(CreateDeclaration)
            .OfType<StructureNode>()
            .Take(AnalysisLimits.Nodes + 1)
            .ToList();
        if (declarations.Count > AnalysisLimits.Nodes)
        {
            return ParsedStructure.Failure("node-limit");
        }

        var regions = new List<StructureNode>();
        var opened = new Stack<RegionDirectiveTriviaSyntax>();
        foreach (var trivia in root.DescendantTrivia(descendIntoTrivia: true))
        {
            switch (trivia.GetStructure())
            {
                case RegionDirectiveTriviaSyntax { IsActive: true } start:
                    opened.Push(start);
                    break;
                case EndRegionDirectiveTriviaSyntax { IsActive: true } end when opened.TryPop(out var start):
                    var range = new SourceRange(start.SpanStart, end.Span.End);
                    var name = text[start.RegionKeyword.Span.End..source.Lines.GetLineFromPosition(start.SpanStart).End].Trim();
                    regions.Add(new StructureNode("Region", name, Range(start.Span), range));
                    if (regions.Count + declarations.Count > AnalysisLimits.Nodes)
                    {
                        return ParsedStructure.Failure("node-limit");
                    }
                    break;
            }
        }

        var roots = new List<StructureNode>();
        var parents = new Stack<StructureNode>();
        var crossingRegions = FindCrossingRegions(declarations, regions);
        // 宣言と交差する Region を除いてから、範囲の包含関係で階層を組み立てます。
        var validRegions = regions.Where(region =>
        {
            if (!crossingRegions.Contains(region.DeclarationRange))
            {
                return true;
            }

            diagnostics.Add(new AnalysisDiagnostic("crossing-region", region.SelectionRange));
            return false;
        });
        foreach (var node in declarations.Concat(validRegions)
                     .OrderBy(node => node.DeclarationRange.Start).ThenByDescending(node => node.DeclarationRange.End))
        {
            while (parents.TryPeek(out var previous) && !Contains(previous.DeclarationRange, node.DeclarationRange))
            {
                parents.Pop();
            }

            if (parents.Count >= AnalysisLimits.Depth)
            {
                return ParsedStructure.Failure("depth-limit");
            }

            (parents.TryPeek(out var parent) ? parent.Children : roots).Add(node);
            parents.Push(node);
        }

        return new ParsedStructure(roots, diagnostics, diagnostics.Count == 0 ? "ok" : "partial");
    }

    /// <summary>宣言の内側に片側の境界だけが入る Region を見つけます。</summary>
    /// <param name="declarations">対象の宣言ノード。</param>
    /// <param name="regions">開始と終了が対応する Region ノード。</param>
    /// <returns>宣言と交差する Region 全体の範囲。</returns>
    private static HashSet<SourceRange> FindCrossingRegions(List<StructureNode> declarations, List<StructureNode> regions)
    {
        var boundaries = regions.SelectMany(region => new[]
        {
            (Position: region.DeclarationRange.Start, IsStart: true, Range: region.DeclarationRange),
            (Position: region.DeclarationRange.End, IsStart: false, Range: region.DeclarationRange),
        }).OrderBy(boundary => boundary.Position);
        var ordered = declarations.Select(node => node.DeclarationRange)
            .OrderBy(range => range.Start).ThenByDescending(range => range.End).ToArray();
        var enclosing = new Stack<SourceRange>();
        var crossing = new HashSet<SourceRange>();
        var index = 0;
        foreach (var boundary in boundaries)
        {
            while (index < ordered.Length && ordered[index].Start < boundary.Position)
            {
                var declaration = ordered[index++];
                while (enclosing.TryPeek(out var previous) && previous.End <= declaration.Start)
                {
                    enclosing.Pop();
                }
                enclosing.Push(declaration);
            }

            while (enclosing.TryPeek(out var previous) && previous.End <= boundary.Position)
            {
                enclosing.Pop();
            }

            // 最も内側の宣言は、境界を含む宣言の中で開始位置が最も後で、終了位置が最も前です。
            if (enclosing.TryPeek(out var inner) && (boundary.IsStart
                ? inner.End < boundary.Range.End
                : inner.Start > boundary.Range.Start))
            {
                crossing.Add(boundary.Range);
            }
        }

        return crossing;
    }

    /// <summary>半開区間に別の区間全体が含まれるかを判定します。</summary>
    /// <param name="outer">包含する側の範囲。</param>
    /// <param name="inner">包含される側の範囲。</param>
    /// <returns>区間全体が含まれる場合は true。</returns>
    private static bool Contains(SourceRange outer, SourceRange inner) =>
        outer.Start <= inner.Start && inner.End <= outer.End;

    /// <summary>Roslyn の構文範囲を結果モデルの半開区間に変換します。</summary>
    /// <param name="span">原文の構文範囲。</param>
    /// <returns>UTF-16 コード単位の半開区間。</returns>
    private static SourceRange Range(TextSpan span) => new(span.Start, span.End);

    /// <summary>表示対象の構文宣言を構造ノードに変換します。</summary>
    /// <param name="member">Roslyn の宣言構文。</param>
    /// <returns>識別位置がある対応宣言のノード。</returns>
    private static StructureNode? CreateDeclaration(MemberDeclarationSyntax member)
    {
        return member switch
        {
            BaseNamespaceDeclarationSyntax value => Node(value, Text(value.Name), value.Name.Span),
            TypeDeclarationSyntax value => Named(value, value.Identifier, parameters: value.ParameterList?.Parameters,
                typeParameters: Text(value.TypeParameterList)),
            EnumDeclarationSyntax value => Named(value, value.Identifier),
            DelegateDeclarationSyntax value => Named(value, value.Identifier, Text(value.ReturnType), value.ParameterList.Parameters,
                Text(value.TypeParameterList)),
            BaseFieldDeclarationSyntax value => Field(value),
            MethodDeclarationSyntax value => Named(value, value.Identifier, Text(value.ReturnType), value.ParameterList.Parameters,
                Text(value.TypeParameterList), Text(value.ExplicitInterfaceSpecifier?.Name)),
            ConstructorDeclarationSyntax value => Named(value, value.Identifier, parameters: value.ParameterList.Parameters),
            DestructorDeclarationSyntax value => Named(value, value.Identifier, parameters: value.ParameterList.Parameters, prefix: "~"),
            PropertyDeclarationSyntax value => Named(value, value.Identifier, Text(value.Type),
                qualifier: Text(value.ExplicitInterfaceSpecifier?.Name)),
            EventDeclarationSyntax value => Named(value, value.Identifier, Text(value.Type),
                qualifier: Text(value.ExplicitInterfaceSpecifier?.Name)),
            EnumMemberDeclarationSyntax value => Named(value, value.Identifier),
            IndexerDeclarationSyntax value => Callable(value, "this", value.ThisKeyword.Span, Text(value.Type),
                value.ParameterList.Parameters, brackets: true, qualifier: Text(value.ExplicitInterfaceSpecifier?.Name)),
            OperatorDeclarationSyntax value => Callable(value, $"operator {(value.CheckedKeyword.RawKind == 0 ? "" : "checked ")}{value.OperatorToken.Text}",
                value.OperatorToken.Span, Text(value.ReturnType), value.ParameterList.Parameters,
                qualifier: Text(value.ExplicitInterfaceSpecifier?.Name)),
            ConversionOperatorDeclarationSyntax value => Callable(value,
                $"{value.ImplicitOrExplicitKeyword.Text} operator {(value.CheckedKeyword.RawKind == 0 ? "" : "checked ")}{Text(value.Type)}",
                value.ImplicitOrExplicitKeyword.Span, Text(value.Type), value.ParameterList.Parameters,
                qualifier: Text(value.ExplicitInterfaceSpecifier?.Name)),
            _ => null,
        };
    }

    /// <summary>複数の変数をひとつのフィールドまたはイベント宣言にまとめます。</summary>
    /// <param name="member">フィールドまたはフィールド形式イベントの構文。</param>
    /// <returns>先頭の有効な変数を選択位置に持つノード。</returns>
    private static StructureNode? Field(BaseFieldDeclarationSyntax member)
    {
        var names = member.Declaration.Variables.Select(variable => variable.Identifier)
            .Where(identifier => !identifier.IsMissing).ToArray();
        if (names.Length == 0)
        {
            return null;
        }

        var kind = member.Modifiers.Any(SyntaxKind.ConstKeyword) ? "ConstantDeclaration" : null;
        return Node(member, string.Join(", ", names.Select(identifier => identifier.ValueText)), names[0].Span,
            declaredType: Text(member.Declaration.Type), kind: kind);
    }

    /// <summary>名前トークンを持つ宣言のノードを作成します。</summary>
    /// <param name="member">対象の宣言構文。</param>
    /// <param name="identifier">選択範囲になる名前トークン。</param>
    /// <param name="declaredType">表示用の宣言型。</param>
    /// <param name="parameters">宣言に含まれる引数。</param>
    /// <param name="typeParameters">表示用の型引数。</param>
    /// <param name="qualifier">明示的に実装するインターフェース名。</param>
    /// <param name="prefix">名前の先頭に追加する記号。</param>
    /// <returns>名前を確定できた宣言のノード。</returns>
    private static StructureNode? Named(MemberDeclarationSyntax member, SyntaxToken identifier, string? declaredType = null,
        SeparatedSyntaxList<ParameterSyntax>? parameters = null, string? typeParameters = null, string? qualifier = null,
        string prefix = "")
    {
        if (identifier.IsMissing)
        {
            return null;
        }

        var name = prefix + identifier.ValueText;
        return parameters is { } arguments
            ? Callable(member, name, identifier.Span, declaredType, arguments, typeParameters, qualifier: qualifier)
            : Node(member, name, identifier.Span, Qualify(name + typeParameters, qualifier), declaredType);
    }

    /// <summary>引数を原文順に並べて呼出可能な宣言のノードを作成します。</summary>
    /// <param name="member">対象の宣言構文。</param>
    /// <param name="name">表示用の名前。</param>
    /// <param name="selection">識別位置の構文範囲。</param>
    /// <param name="declaredType">表示用の宣言型。</param>
    /// <param name="parameters">宣言に含まれる引数。</param>
    /// <param name="typeParameters">表示用の型引数。</param>
    /// <param name="brackets">インデクサーの引数を角括弧で囲む場合は true。</param>
    /// <param name="qualifier">明示的に実装するインターフェース名。</param>
    /// <returns>引数と選択範囲を含む宣言ノード。</returns>
    private static StructureNode? Callable(MemberDeclarationSyntax member, string name, TextSpan selection, string? declaredType,
        SeparatedSyntaxList<ParameterSyntax> parameters, string? typeParameters = null, bool brackets = false, string? qualifier = null)
    {
        var arguments = string.Join(", ", parameters.Select(parameter => string.Join(" ",
            parameter.Modifiers.Select(modifier => modifier.Text)
                .Append(Text(parameter.Type)).Append(parameter.Identifier.Text).Where(part => !string.IsNullOrEmpty(part)))));
        var signature = Qualify(name + typeParameters, qualifier) + (brackets ? $"[{arguments}]" : $"({arguments})");
        return Node(member, name, selection, signature, declaredType);
    }

    /// <summary>明示的なインターフェース実装の名前を修飾します。</summary>
    /// <param name="name">修飾前の表示名。</param>
    /// <param name="qualifier">指定されたインターフェース名。</param>
    /// <returns>インターフェースの指定を反映した表示名。</returns>
    private static string Qualify(string name, string? qualifier) => qualifier is null ? name : $"{qualifier}.{name}";

    /// <summary>コメントなどのトリビアを除き、表示用の構文文字列を抽出します。</summary>
    /// <param name="node">表示に使う構文ノード。</param>
    /// <returns>空白を整えた構文文字列。</returns>
    private static string? Text(SyntaxNode? node) =>
        node?.ReplaceTrivia(node.DescendantTrivia(), static (_, _) => default).NormalizeWhitespace().ToString();

    /// <summary>識別位置を確定できる宣言を結果モデルに変換します。</summary>
    /// <param name="member">対象の宣言構文。</param>
    /// <param name="name">表示用の名前。</param>
    /// <param name="selection">ナビゲーション先の構文範囲。</param>
    /// <param name="signature">表示用のシグネチャ。</param>
    /// <param name="declaredType">表示用の宣言型。</param>
    /// <param name="kind">Roslyn の構文種別を置き換える表示種別。</param>
    /// <returns>名前と識別位置を確定できた宣言ノード。</returns>
    private static StructureNode? Node(MemberDeclarationSyntax member, string? name, TextSpan selection,
        string? signature = null, string? declaredType = null, string? kind = null)
    {
        if (string.IsNullOrEmpty(name) || selection.IsEmpty)
        {
            return null;
        }

        return new StructureNode(kind ?? member.Kind().ToString(), name, Range(selection), Range(member.Span),
            signature, declaredType, member.Modifiers.Select(modifier => modifier.Text).ToArray());
    }

    #endregion
}
