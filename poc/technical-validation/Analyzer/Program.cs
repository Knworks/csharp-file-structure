using System.Text;
using System.Text.Json;

namespace Knworks.CSharpFileStructure.Poc;

/// <summary>標準入出力の一行フレームを解析処理に渡します。</summary>
internal static class Program
{
    private const int c_ProtocolVersion = 1;
    private const int c_MaxFrameBytes = 2 * 1024 * 1024;
    private const int c_MaxDocumentChars = 256 * 1024;
    private static readonly JsonSerializerOptions s_JsonOptions = new(JsonSerializerDefaults.Web) { MaxDepth = 160 };
    private static readonly UTF8Encoding s_Utf8 = new(false, true);

    private static int Main()
    {
        Console.OutputEncoding = s_Utf8;
        using var input = new BufferedStream(Console.OpenStandardInput());
        try
        {
            while (ReadFrame(input) is { } frame)
            {
                var response = Dispatch(frame, out var stop);
                Console.WriteLine(JsonSerializer.Serialize(response, s_JsonOptions));
                if (stop)
                {
                    break;
                }
            }

            return 0;
        }
        catch (InvalidDataException)
        {
            Console.Error.WriteLine("incomplete-or-oversize-frame");
            return 2;
        }
    }

    private static byte[]? ReadFrame(Stream input)
    {
        using var frame = new MemoryStream();
        for (var next = input.ReadByte(); next >= 0; next = input.ReadByte())
        {
            if (next == '\n')
            {
                return frame.ToArray();
            }

            if (frame.Length == c_MaxFrameBytes)
            {
                throw new InvalidDataException();
            }

            frame.WriteByte((byte)next);
        }

        if (frame.Length > 0)
        {
            throw new InvalidDataException();
        }

        return null;
    }

    private static object Dispatch(byte[] frame, out bool stop)
    {
        stop = false;
        string? requestId = null;
        try
        {
            using var document = JsonDocument.Parse(s_Utf8.GetString(frame));
            var request = document.RootElement;
            requestId = RequiredString(request, "requestId");
            if (string.IsNullOrEmpty(requestId) || requestId.Length > 128)
            {
                return Error(null, "invalid-request-id");
            }

            if (RequiredInt(request, "protocolVersion") != c_ProtocolVersion)
            {
                return Error(requestId, "protocol-version");
            }

            switch (RequiredString(request, "method"))
            {
                case "hello":
                    return Success(requestId, new
                    {
                        protocolVersion = c_ProtocolVersion,
                        runtime = System.Runtime.InteropServices.RuntimeInformation.FrameworkDescription,
                        roslyn = typeof(Microsoft.CodeAnalysis.CSharp.CSharpSyntaxTree).Assembly.GetName().Version?.ToString(),
                        architecture = System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture.ToString(),
                    });
                case "analyze":
                case "planEdit":
                    return Success(requestId, HandleDocument(request));
                case "shutdown":
                    stop = true;
                    return Success(requestId, new { stopping = true });
                default:
                    return Error(requestId, "unknown-method");
            }
        }
        catch (Exception exception) when (exception is JsonException or DecoderFallbackException)
        {
            return Error(requestId, "invalid-json-or-utf8");
        }
        catch (FormatException)
        {
            return Error(requestId, "invalid-params");
        }
    }

    private static object HandleDocument(JsonElement request)
    {
        var parameters = Required(request, "params");
        var uri = RequiredString(parameters, "uri");
        var version = RequiredInt(parameters, "version");
        var text = RequiredString(parameters, "text");
        var language = RequiredString(parameters, "language");
        if (text.Length > c_MaxDocumentChars || version < 0 || language is not ("csharp" or "xml" or "xaml"))
        {
            throw new FormatException();
        }

        if (RequiredString(request, "method") == "analyze")
        {
            var analysis = MoveProbe.Analyze(text, language);
            return new
            {
                uri,
                version,
                roots = analysis.Roots.Select(ToResponseNode),
                analysis.Diagnostics,
                analysis.EditBlock,
            };
        }

        var ids = Required(parameters, "ids");
        var filtered = Required(parameters, "filtered");
        if (ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() > 128
            || filtered.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            throw new FormatException();
        }

        var direction = RequiredString(parameters, "direction");
        var plan = MoveProbe.Plan(text, language, ids.EnumerateArray().Select(ReadString).ToArray(), direction, filtered.GetBoolean());
        return new { uri, version, plan };
    }

    private static object ToResponseNode(SourceNode node) => new
    {
        node.Id,
        node.Kind,
        node.Name,
        node.Range,
        node.EditRange,
        node.NamespaceUri,
        node.Attributes,
        children = node.Children.Select(ToResponseNode).ToArray(),
    };

    private static JsonElement Required(JsonElement value, string name) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var property) ? property : throw new FormatException();

    private static int RequiredInt(JsonElement value, string name)
    {
        var property = Required(value, name);
        return property.ValueKind == JsonValueKind.Number && property.TryGetInt32(out var number) ? number : throw new FormatException();
    }

    private static string RequiredString(JsonElement value, string name) => ReadString(Required(value, name));

    private static string ReadString(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String)
        {
            throw new FormatException();
        }

        try
        {
            return value.GetString() ?? throw new FormatException();
        }
        catch (InvalidOperationException)
        {
            throw new FormatException();
        }
    }

    private static object Error(string? requestId, string code) => new { protocolVersion = c_ProtocolVersion, requestId, error = new { code } };

    private static object Success(string requestId, object result) => new { protocolVersion = c_ProtocolVersion, requestId, result };
}
