using System.Xml;

namespace Knworks.CSharpFileStructure.Poc;

/// <summary>XMLの解析結果をタグの原文範囲に対応付けます。</summary>
internal static class XmlProbe
{
    /// <summary>名前空間付きXMLの構造を読み取ります。</summary>
    /// <param name="text">解析対象の原文です。</param>
    /// <returns>確定した構造または解析不能の根拠です。</returns>
    internal static Analysis Analyze(string text)
    {
        // VS Code snapshots omit a byte-order mark. Strip a literal leading BOM only from the reader input.
        var lineStarts = XmlLineStarts(text);
        var bom = text.StartsWith('\uFEFF') ? 1 : 0;
        using var reader = XmlReader.Create(new StringReader(text[bom..]), new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = 256 * 1024,
        });
        var lineInfo = (IXmlLineInfo)reader;
        var opened = new Stack<SourceNode>();
        var roots = new List<SourceNode>();
        string? editBlock = null;

        int TagStart(string prefix)
        {
            var start = lineStarts[lineInfo.LineNumber - 1] + lineInfo.LinePosition - 1 - prefix.Length;
            if (lineInfo.LineNumber == 1)
            {
                start += bom;
            }

            if (start < 0 || start >= text.Length || !text.AsSpan(start).StartsWith(prefix + reader.Name, StringComparison.Ordinal))
            {
                throw new FormatException("unmapped-tag");
            }

            return start;
        }

        try
        {
            while (reader.Read())
            {
                if (reader.Depth >= 64)
                {
                    return new Analysis([], ["xml-depth-limit"]);
                }

                switch (reader.NodeType)
                {
                    case XmlNodeType.Element:
                    {
                        var start = TagStart("<");
                        var end = TagEnd(text, start);
                        var empty = reader.IsEmptyElement;
                        var name = reader.Name;
                        var namespaceUri = reader.NamespaceURI;
                        var attributes = new Dictionary<string, string>();
                        while (reader.MoveToNextAttribute())
                        {
                            attributes.Add(reader.Name, reader.Value);
                            if (reader.NamespaceURI == "http://www.w3.org/XML/1998/namespace" && reader.LocalName == "space")
                            {
                                editBlock = "xml-space";
                            }
                        }

                        reader.MoveToElement();
                        opened.TryPeek(out var parent);
                        var node = new SourceNode("Element", name, new SourceRange(start, end))
                        {
                            NamespaceUri = namespaceUri,
                            Attributes = attributes,
                            Parent = parent,
                        };
                        (parent?.Children ?? roots).Add(node);
                        if (empty)
                        {
                            node.EditRange = node.Range;
                        }
                        else
                        {
                            opened.Push(node);
                        }

                        break;
                    }

                    case XmlNodeType.EndElement:
                    {
                        var node = opened.Pop();
                        var range = new SourceRange(node.Range.Start, TagEnd(text, TagStart("</")));
                        var complete = node with { Range = range, EditRange = range };
                        foreach (var child in complete.Children)
                        {
                            child.Parent = complete;
                        }

                        var siblings = complete.Parent?.Children ?? roots;
                        siblings[^1] = complete;
                        break;
                    }

                    case XmlNodeType.Comment:
                    case XmlNodeType.ProcessingInstruction:
                        if (opened.TryPeek(out var owner))
                        {
                            owner.HasUnattachedTrivia = true;
                        }

                        break;
                    case XmlNodeType.Text:
                    case XmlNodeType.CDATA:
                    case XmlNodeType.SignificantWhitespace:
                        // The PoC deliberately rejects edits throughout documents with mixed text.
                        editBlock ??= "mixed-content";
                        break;
                }
            }
        }
        catch (XmlException)
        {
            return new Analysis([], ["invalid-xml-or-dtd"]);
        }
        catch (FormatException)
        {
            return new Analysis([], ["unmapped-tag"]);
        }

        return new Analysis(roots, [], editBlock);
    }

    private static List<int> XmlLineStarts(string text)
    {
        // XML 1.0 normalizes CR and CRLF, but does not treat Unicode line separators as newlines.
        var starts = new List<int> { 0 };
        for (var index = 0; index < text.Length; index++)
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

    private static int TagEnd(string text, int start)
    {
        var quote = '\0';
        for (var index = start + 1; index < text.Length; index++)
        {
            var character = text[index];
            if (quote != '\0')
            {
                if (character == quote)
                {
                    quote = '\0';
                }

                continue;
            }

            if (character is '\'' or '"')
            {
                quote = character;
            }
            else if (character == '>')
            {
                return index + 1;
            }
        }

        throw new FormatException("unmapped-tag");
    }
}
