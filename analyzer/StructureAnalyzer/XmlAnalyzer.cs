using System.Xml;

namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>XML リーダーの構造を原文のタグ範囲に対応付けます。</summary>
internal static class XmlAnalyzer
{
    #region 定数定義

    /// <summary>XAML 言語属性の名前空間 URI。</summary>
    private const string c_XamlNamespace = "http://schemas.microsoft.com/winfx/2006/xaml";

    /// <summary>XML 組み込み属性の名前空間 URI。</summary>
    private const string c_XmlNamespace = "http://www.w3.org/XML/1998/namespace";

    #endregion

    #region 内部メソッド

    /// <summary>DTD と外部参照を無効にして要素を解析します。</summary>
    /// <param name="text">解析する XML または XAML の原文。</param>
    /// <param name="xaml">XAML の識別属性を優先する場合は true。</param>
    /// <returns>タグ境界を照合した要素階層または診断。</returns>
    internal static ParsedStructure Analyze(string text, bool xaml)
    {
        var bom = text.StartsWith('\uFEFF') ? 1 : 0;
        var lineStarts = LineStarts(text, bom);
        using var reader = XmlReader.Create(new StringReader(text[bom..]), new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = AnalysisLimits.Document,
        });
        var lineInfo = (IXmlLineInfo)reader;
        var opened = new Stack<StructureNode>();
        var roots = new List<StructureNode>();
        var count = 0;

        try
        {
            while (reader.Read())
            {
                switch (reader.NodeType)
                {
                    case XmlNodeType.Element:
                        if (reader.Depth >= AnalysisLimits.Depth)
                        {
                            return ParsedStructure.Failure("depth-limit");
                        }

                        if (++count > AnalysisLimits.Nodes)
                        {
                            return ParsedStructure.Failure("node-limit");
                        }

                        var node = ReadElement(reader, TagRange(text, lineStarts, lineInfo, reader.Name, "<"), xaml);
                        (opened.TryPeek(out var parent) ? parent.Children : roots).Add(node);
                        if (!reader.IsEmptyElement)
                        {
                            opened.Push(node);
                        }
                        break;

                    case XmlNodeType.EndElement:
                        var element = opened.Pop();
                        var endTag = TagRange(text, lineStarts, lineInfo, reader.Name, "</");
                        var siblings = opened.TryPeek(out var owner) ? owner.Children : roots;
                        siblings[^1] = element with
                        {
                            DeclarationRange = new SourceRange(element.DeclarationRange.Start, endTag.End),
                            EndTagRange = endTag,
                        };
                        break;
                }
            }
        }
        catch (XmlException)
        {
            return ParsedStructure.Failure("invalid-xml-or-dtd");
        }
        catch (FormatException)
        {
            return ParsedStructure.Failure("unmapped-tag");
        }

        return new ParsedStructure(roots, [], "ok");
    }

    /// <summary>要素の名前、属性、識別子を開始タグに対応付けます。</summary>
    /// <param name="reader">要素の開始位置にある XML リーダー。</param>
    /// <param name="tag">原文で確定した開始タグの範囲。</param>
    /// <param name="xaml">XAML の識別属性を優先する場合は true。</param>
    /// <returns>開始タグに対応する要素ノード。</returns>
    private static StructureNode ReadElement(XmlReader reader, SourceRange tag, bool xaml)
    {
        var name = reader.Name;
        var namespaceUri = reader.NamespaceURI;
        var attributes = new List<XmlAttributeInfo>();
        while (reader.MoveToNextAttribute())
        {
            attributes.Add(new XmlAttributeInfo(reader.Name, reader.LocalName, reader.NamespaceURI, reader.Value));
        }

        reader.MoveToElement();
        var identifier = xaml
            ? AttributeValue(attributes, c_XamlNamespace, "Name") ?? AttributeValue(attributes, c_XamlNamespace, "Key")
                ?? AttributeValue(attributes, c_XamlNamespace, "Class") ?? AttributeValue(attributes, "", "Name")
            : AttributeValue(attributes, c_XmlNamespace, "id") ?? AttributeValue(attributes, "", "id")
                ?? AttributeValue(attributes, "", "name");
        return new StructureNode("Element", name, new SourceRange(tag.Start + 1, tag.Start + 1 + name.Length),
            tag, NamespaceUri: namespaceUri, Attributes: attributes, Identifier: identifier, StartTagRange: tag);
    }

    /// <summary>展開名を使って属性値を取得します。</summary>
    /// <param name="attributes">要素に宣言された属性。</param>
    /// <param name="namespaceUri">名前空間 URI。</param>
    /// <param name="localName">接頭辞を除いた属性名。</param>
    /// <returns>該当する属性の値。</returns>
    private static string? AttributeValue(List<XmlAttributeInfo> attributes, string namespaceUri, string localName) =>
        attributes.Find(attribute => attribute.NamespaceUri == namespaceUri && attribute.LocalName == localName)?.Value;

    /// <summary>XML の改行規則に従って行頭の原文位置を求めます。</summary>
    /// <param name="text">タグの原文。</param>
    /// <param name="bom">XML リーダーの入力から取り除いた先頭文字数。</param>
    /// <returns>原文の行頭位置の一覧。</returns>
    private static List<int> LineStarts(string text, int bom)
    {
        var starts = new List<int> { bom };
        for (var index = bom; index < text.Length; index++)
        {
            if (text[index] == '\r' && index + 1 < text.Length && text[index + 1] == '\n')
            {
                index++;
            }

            if (text[index] is '\r' or '\n')
            {
                starts.Add(index + 1);
            }
        }

        return starts;
    }

    /// <summary>タグ名を原文と照合し、引用符の外にあるタグ終端を探します。</summary>
    /// <param name="text">タグの原文。</param>
    /// <param name="lineStarts">各行の先頭位置。</param>
    /// <param name="lineInfo">XML リーダーが返すタグ名の位置。</param>
    /// <param name="name">接頭辞を含む要素名。</param>
    /// <param name="prefix">タグ名の直前にある開始記号。</param>
    /// <returns>タグ記号を含む UTF-16 半開区間。</returns>
    /// <exception cref="FormatException">原文とタグ位置の照合に失敗した場合に送出します。</exception>
    private static SourceRange TagRange(string text, List<int> lineStarts, IXmlLineInfo lineInfo, string name, string prefix)
    {
        var line = lineInfo.LineNumber - 1;
        if (line < 0 || line >= lineStarts.Count)
        {
            throw new FormatException();
        }

        var start = lineStarts[line] + lineInfo.LinePosition - 1 - prefix.Length;
        if (start < 0 || start >= text.Length || !text.AsSpan(start).StartsWith(prefix + name, StringComparison.Ordinal))
        {
            throw new FormatException();
        }

        var quote = '\0';
        for (var index = start + prefix.Length + name.Length; index < text.Length; index++)
        {
            var character = text[index];
            if (quote != '\0')
            {
                if (character == quote)
                {
                    quote = '\0';
                }
            }
            else if (character is '\'' or '"')
            {
                quote = character;
            }
            else if (character == '>')
            {
                return new SourceRange(start, index + 1);
            }
        }

        throw new FormatException();
    }

    #endregion
}
