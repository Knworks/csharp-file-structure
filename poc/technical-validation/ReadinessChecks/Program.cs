using System.Reflection;
using System.Xml;
using System.Xml.Schema;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Text;
using Knworks.CSharpFileStructure.Poc;

VerifyCSharpOrdering();
VerifyRegionRoundTrip();
VerifyXmlSchema();
VerifyXamlResources();

static void VerifyCSharpOrdering()
{
    const string first = "public static int First = Second + 1;";
    const string second = "public static int Second = First + 1;";
    Check(ObservedValues(first, second, "Zero, Ten = 10, Next") == (1, 2, 11), "original behavior");
    Check(ObservedValues(second, first, "Zero, Next, Ten = 10") == (2, 1, 1), "reordered behavior");

    var fields = CSharpProbe.Analyze("class Example {\n" + first + "\n" + second + "\n}");
    Check(fields.Diagnostics.Count == 0, "field fixture must parse");
    var source = "class Example {\n" + first + "\n" + second + "\n}";
    var plan = MoveProbe.Plan(source, "csharp", [fields.Roots[0].Children[0].Id], "down", false);
    Check(plan is { RejectionReason: "unsupported-csharp-unit", Replacement: null }, "initializer edit must be rejected");

    Console.WriteLine("CSORDER PASS field values (1,2)->(2,1), implicit enum value 11->1");
}

static (int First, int Second, int EnumValue) ObservedValues(string left, string right, string members)
{
    var syntax = CSharpSyntaxTree.ParseText("public static class Example { " + left + right
        + " } public enum Numbers { " + members + " }");
    var compilation = CSharpCompilation.Create(Guid.NewGuid().ToString("N"), [syntax],
        [MetadataReference.CreateFromFile(typeof(object).Assembly.Location)],
        new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));
    using var stream = new MemoryStream();
    var result = compilation.Emit(stream);
    Check(result.Success, string.Join(Environment.NewLine, result.Diagnostics));
    var assembly = Assembly.Load(stream.ToArray());
    var type = assembly.GetType("Example", throwOnError: true)!;
    return ((int)type.GetField("First")!.GetValue(null)!,
        (int)type.GetField("Second")!.GetValue(null)!,
        Convert.ToInt32(Enum.Parse(assembly.GetType("Numbers", throwOnError: true)!, "Next")));
}

static void VerifyRegionRoundTrip()
{
    foreach (var eol in new[] { "\n", "\r\n" })
    {
        var original = string.Join(eol, "class Example", "{", "    #region Existing",
            "    // Keep this comment", "    [System.Obsolete]", "    void A() {}", "    #endregion", "}");
        var originalSource = SourceText.From(original);
        var commentAt = original.IndexOf("    //", StringComparison.Ordinal);
        var methodAt = original.IndexOf("    void", StringComparison.Ordinal);
        var start = originalSource.Lines.GetLineFromPosition(commentAt).Start;
        var end = originalSource.Lines.GetLineFromPosition(methodAt).EndIncludingLineBreak;
        var wrapped = original[..start] + "    #region Added" + eol + original[start..end]
            + "    #endregion" + eol + original[end..];
        var tree = CSharpSyntaxTree.ParseText(wrapped);
        var analysis = CSharpProbe.Analyze(wrapped);
        var existing = analysis.Roots[0].Children.Single();
        Check(analysis.Diagnostics.Count == 0 && existing.Name == "Existing"
            && existing.Children.Single().Name == "Added"
            && existing.Children.Single().Children.Single().Name == "A", "nested region hierarchy");
        var inner = existing.Children.Single();
        var wrappedSource = tree.GetText();
        var open = wrappedSource.Lines.GetLineFromPosition(inner.Range.Start);
        var close = wrappedSource.Lines.GetLineFromPosition(inner.Range.End - 1);
        var added = tree.GetRoot().DescendantTrivia(descendIntoTrivia: true)
            .Select(trivia => trivia.GetStructure()).OfType<RegionDirectiveTriviaSyntax>()
            .Single(node => node.ToString().Contains("Added", StringComparison.Ordinal));
        Check(added.SpanStart == inner.Range.Start, "expected real region start");
        var unwrapped = wrapped[..open.Start] + wrapped[open.EndIncludingLineBreak..close.Start]
            + wrapped[close.EndIncludingLineBreak..];
        Check(unwrapped == original && !original.EndsWith(eol, StringComparison.Ordinal), "exact source restoration");
    }

    Console.WriteLine("REGION PASS nested wrap/unwrap restores LF and CRLF with comments/attribute and no final newline");
}

static void VerifyXmlSchema()
{
    const string schema = """
        <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
          <xs:element name="r">
            <xs:complexType><xs:sequence>
              <xs:element name="before" />
              <xs:element name="after" />
            </xs:sequence></xs:complexType>
          </xs:element>
        </xs:schema>
        """;
    const string original = "<r><before/><after/></r>";
    var root = XmlProbe.Analyze(original).Roots.Single();
    var plan = MoveProbe.Plan(original, "xml", [root.Children[0].Id], "down", false);
    var replacement = plan.Replacement ?? throw new InvalidOperationException("expected well-formed candidate");
    var edited = original[..replacement.Range.Start] + replacement.Text + original[replacement.Range.End..];
    Check(edited == "<r><after/><before/></r>", "sequence candidate");
    Check(XmlProbe.Analyze(edited).Diagnostics.Count == 0, "well-formed reordered XML");

    var schemaSet = new XmlSchemaSet { XmlResolver = null };
    using var schemaReader = XmlReader.Create(new StringReader(schema), ReaderSettings());
    schemaSet.Add(null, schemaReader);
    schemaSet.Compile();
    Check(SchemaResult(schemaSet, original) == "valid", "original schema validity");
    Check(SchemaResult(schemaSet, edited) == "invalid", "changed XML rejected by known schema");
    Check(SchemaResult(schemaSet, "<unrelated/>") == "unavailable", "wrong root must not look valid");
    Console.WriteLine("XSD PASS original valid; reordered well-formed XML fails known xs:sequence; uncovered root is unavailable");
}

static string SchemaResult(XmlSchemaSet schemas, string xml)
{
    using var rootReader = XmlReader.Create(new StringReader(xml), ReaderSettings());
    rootReader.MoveToContent();
    if (!schemas.GlobalElements.Contains(new XmlQualifiedName(rootReader.LocalName, rootReader.NamespaceURI)))
    {
        return "unavailable";
    }

    var settings = ReaderSettings();
    settings.Schemas = schemas;
    settings.ValidationType = ValidationType.Schema;
    settings.ValidationFlags = XmlSchemaValidationFlags.ProcessIdentityConstraints;
    var valid = true;
    settings.ValidationEventHandler += (_, args) => valid &= args.Severity != XmlSeverityType.Error;
    using var reader = XmlReader.Create(new StringReader(xml), settings);
    while (reader.Read())
    {
        // Validation takes place as the reader visits each node.
    }

    return valid ? "valid" : "invalid";
}

static XmlReaderSettings ReaderSettings() => new() { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };

static void VerifyXamlResources()
{
    const string source = "<w:Grid xmlns:w=\"urn:controls\"><w:Button/><w:Panel><w:Panel.Resources>"
        + "<w:ResourceDictionary/></w:Panel.Resources></w:Panel></w:Grid>";
    var root = XmlProbe.Analyze(source).Roots.Single();
    foreach (var (index, direction) in new[] { (0, "down"), (1, "up") })
    {
        var plan = MoveProbe.Plan(source, "xaml", [root.Children[index].Id], direction, false);
        Check(plan is { RejectionReason: "xaml-resource-order", Replacement: null },
            "resource subtree must be protected whether selected or adjacent");
    }

    Console.WriteLine("XAML PASS nested resource definition prevents the swap in both directions");
}

static void Check(bool expected, string scenario)
{
    if (!expected)
    {
        throw new InvalidOperationException(scenario);
    }
}
