using System.Text;
using System.Text.Json;

namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>UTF-8 NDJSON の要求を順番に処理します。</summary>
internal sealed class AnalyzerProtocol
{
    #region 定数定義

    /// <summary>対応する通信契約の版。</summary>
    private const int c_ProtocolVersion = 1;

    /// <summary>改行区切りを除いた要求のバイト数上限。</summary>
    private const int c_RequestLimit = 2 * 1024 * 1024;

    /// <summary>改行区切りを除いた応答のバイト数上限。</summary>
    private const int c_ResponseLimit = 8 * 1024 * 1024;

    #endregion

    #region フィールド

    /// <summary>不正なバイト列を拒否する UTF-8 デコーダー。</summary>
    private static readonly UTF8Encoding s_StrictUtf8 = new(false, true);

    /// <summary>深さ上限まで構造ノードを送信する JSON 設定。</summary>
    private static readonly JsonSerializerOptions s_JsonOptions = new(JsonSerializerDefaults.Web) { MaxDepth = 256 };

    /// <summary>ハンドシェイクが完了したかどうか。</summary>
    private bool m_Initialized;

    /// <summary>終了応答の送信後に処理を打ち切るかどうか。</summary>
    private bool m_Shutdown;

    #endregion

    #region 内部メソッド

    /// <summary>EOF または終了要求まで標準入出力を処理します。</summary>
    /// <param name="input">要求を読み取るストリーム。</param>
    /// <param name="output">応答を書き込むストリーム。</param>
    /// <returns>正常に完了した場合は 0、フレームを打ち切った場合は 1。</returns>
    internal int Run(Stream input, Stream output)
    {
        using var buffered = new BufferedStream(input);
        using var frame = new MemoryStream();
        using var response = new ResponseBuffer(c_ResponseLimit);
        while (!m_Shutdown)
        {
            int next;
            while ((next = buffered.ReadByte()) is not (-1 or '\n'))
            {
                // CRLF の末尾区切りとして使用する CR だけを上限に含めません。
                if (frame.Length >= c_RequestLimit && (frame.Length > c_RequestLimit || next != '\r'))
                {
                    Console.Error.WriteLine("request-frame-limit");
                    return 1;
                }
                frame.WriteByte((byte)next);
            }

            if (next == -1)
            {
                if (frame.Length == 0)
                {
                    return 0;
                }

                Console.Error.WriteLine("incomplete-request-frame");
                return 1;
            }

            var length = (int)frame.Length;
            var bytes = frame.GetBuffer();
            if (length > 0 && bytes[length - 1] == '\r')
            {
                length--;
            }

            if (!response.TrySerialize(Handle(bytes.AsSpan(0, length)), s_JsonOptions))
            {
                Console.Error.WriteLine("response-frame-limit");
                return 1;
            }

            response.WriteTo(output);
            output.WriteByte((byte)'\n');
            output.Flush();
            frame.SetLength(0);
            response.SetLength(0);
        }

        return 0;
    }

    /// <summary>フレームのエンベロープと引数を検証し、対応する処理を実行します。</summary>
    /// <param name="frame">改行区切りを除いた UTF-8 の要求。</param>
    /// <returns>要求に対応した v1 の応答。</returns>
    private object Handle(ReadOnlySpan<byte> frame)
    {
        string? id = null;
        try
        {
            using var json = JsonDocument.Parse(s_StrictUtf8.GetString(frame));
            var request = json.RootElement;
            id = BoundedString(Property(request, "requestId"), 128);
            var protocolVersion = Property(request, "protocolVersion");
            if (id is null || protocolVersion.ValueKind != JsonValueKind.Number || !protocolVersion.TryGetInt32(out var version))
            {
                return Error(id, "invalid-request");
            }

            if (version != c_ProtocolVersion)
            {
                return Error(id, "unsupported-version");
            }

            var parameters = Property(request, "params");
            var method = BoundedString(Property(request, "method"), 128);
            return method switch
            {
                "hello" when NoParameters(parameters) => Initialize(id),
                "shutdown" when NoParameters(parameters) => Shutdown(id),
                "analyze" or "planEdit" when !m_Initialized => Error(id, "handshake-required"),
                "analyze" when Snapshot(parameters) is { } snapshot => Analyze(id, snapshot),
                "planEdit" when Snapshot(parameters) is { } snapshot && ValidEdit(parameters, snapshot) =>
                    Result(id, PlanEdit(parameters, snapshot)),
                "hello" or "shutdown" or "analyze" or "planEdit" or null => Error(id, "invalid-request"),
                _ => Error(id, "unknown-method"),
            };
        }
        catch (Exception exception) when (exception is JsonException or DecoderFallbackException or InvalidOperationException)
        {
            return Error(id, "invalid-request");
        }
    }

    /// <summary>対応プロトコルを返して文書要求を許可します。</summary>
    /// <param name="id">ハンドシェイクの要求 ID。</param>
    /// <returns>プロトコル版を含む応答。</returns>
    private object Initialize(string id)
    {
        m_Initialized = true;
        return Result(id, new { protocolVersion = c_ProtocolVersion });
    }

    /// <summary>応答を書き込んだ後にプロセスを終了するように設定します。</summary>
    /// <param name="id">終了要求の ID。</param>
    /// <returns>終了を受理したことを表す応答。</returns>
    private object Shutdown(string id)
    {
        m_Shutdown = true;
        return Result(id, new { });
    }

    /// <summary>文書の上限を確認して対応言語の構造を解析します。</summary>
    /// <param name="id">解析要求の ID。</param>
    /// <param name="snapshot">検証済みの文書。</param>
    /// <returns>文書版と解析結果を含む応答。</returns>
    private static object Analyze(string id, DocumentSnapshot snapshot)
    {
        var structure = snapshot.Text.Length > AnalysisLimits.Document
            ? ParsedStructure.Failure("document-limit")
            : snapshot.Language == "csharp"
                ? CSharpAnalyzer.Analyze(snapshot.Text)
                : XmlAnalyzer.Analyze(snapshot.Text, snapshot.Language == "xaml");
        return Result(id, new { snapshot.Uri, snapshot.Version, structure.Roots, structure.Diagnostics, structure.Status });
    }

    /// <summary>共通の文書パラメーターを検証します。</summary>
    /// <param name="value">JSON の文書パラメーター。</param>
    /// <returns>各項目が有効な場合の文書スナップショット。</returns>
    private static DocumentSnapshot? Snapshot(JsonElement value)
    {
        var uri = StringValue(Property(value, "uri"));
        var version = Property(value, "version");
        var language = StringValue(Property(value, "language"));
        var text = StringValue(Property(value, "text"));
        var eol = StringValue(Property(value, "eol"));
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var parsedUri) || parsedUri.Scheme is not ("file" or "untitled")
            || version.ValueKind != JsonValueKind.Number || !version.TryGetInt32(out var number) || number < 1
            || language is not ("csharp" or "xaml" or "xml") || text is null || eol is not ("lf" or "crlf"))
        {
            return null;
        }

        return new DocumentSnapshot(uri!, number, language, text, eol);
    }

    /// <summary>編集手順の種類、選択 ID、入力上限を検証します。</summary>
    /// <param name="parameters">編集操作を含む要求パラメーター。</param>
    /// <param name="snapshot">編集対象の文書。</param>
    /// <returns>有効な編集要求の場合は true。</returns>
    private static bool ValidEdit(JsonElement parameters, DocumentSnapshot snapshot)
    {
        var xsd = Property(parameters, "xsdText");
        var filtered = Property(parameters, "filtered");
        var operation = Property(parameters, "operation");
        var ids = Property(operation, "ids");
        if (snapshot.Text.Length > AnalysisLimits.Document || filtered.ValueKind is not (JsonValueKind.True or JsonValueKind.False)
            || (xsd.ValueKind != JsonValueKind.Undefined && (snapshot.Language != "xml"
                || xsd.ValueKind != JsonValueKind.String || xsd.GetString()!.Length > 32_768))
            || ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() > 128)
        {
            return false;
        }

        if (ids.EnumerateArray().Any(value => StringValue(value) is not { Length: > 0 }))
        {
            return false;
        }

        return StringValue(Property(operation, "kind")) switch
        {
            "move" => StringValue(Property(operation, "direction")) is "up" or "down",
            "wrapRegion" => StringValue(Property(operation, "name")) is not null,
            "unwrapRegion" => true,
            _ => false,
        };
    }

    /// <summary>検証済みの要求を編集計画に変換します。</summary>
    private static EditPlan PlanEdit(JsonElement parameters, DocumentSnapshot snapshot)
    {
        var operation = Property(parameters, "operation");
        var kind = Property(operation, "kind").GetString()!;
        var ids = Property(operation, "ids").EnumerateArray().Select(value => value.GetString()!).ToArray();
        return EditPlanner.Create(snapshot, Property(parameters, "filtered").GetBoolean(), kind, ids,
            StringValue(Property(operation, kind == "move" ? "direction" : "name")),
            StringValue(Property(parameters, "xsdText")));
    }

    /// <summary>引数の省略または空のオブジェクトを確認します。</summary>
    /// <param name="value">要求のパラメーター。</param>
    /// <returns>引数が指定されていない場合は true。</returns>
    private static bool NoParameters(JsonElement value) =>
        value.ValueKind == JsonValueKind.Undefined || (value.ValueKind == JsonValueKind.Object && !value.EnumerateObject().Any());

    /// <summary>JSON オブジェクトから指定された項目を取得します。</summary>
    /// <param name="element">取得対象の JSON 値。</param>
    /// <param name="name">取得する項目名。</param>
    /// <returns>指定された項目。取得できない場合は未定義の JSON 値。</returns>
    private static JsonElement Property(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) ? value : default;

    /// <summary>JSON 文字列を他の値から区別して取得します。</summary>
    /// <param name="value">取得対象の JSON 値。</param>
    /// <returns>文字列として指定された値。</returns>
    private static string? StringValue(JsonElement value) => value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    /// <summary>空文字列を除き、文字数上限内の JSON 文字列を取得します。</summary>
    /// <param name="value">取得対象の JSON 値。</param>
    /// <param name="limit">許容する UTF-16 コード単位数。</param>
    /// <returns>長さの条件を満たす文字列。</returns>
    private static string? BoundedString(JsonElement value, int limit) =>
        StringValue(value) is { Length: > 0 } text && text.Length <= limit ? text : null;

    /// <summary>成功応答のエンベロープを組み立てます。</summary>
    /// <param name="id">処理した要求の ID。</param>
    /// <param name="result">要求に対応した結果。</param>
    /// <returns>結果を含む v1 の応答。</returns>
    private static object Result(string id, object result) => new { protocolVersion = c_ProtocolVersion, requestId = id, result };

    /// <summary>固定のエラーコードを持つ失敗応答を組み立てます。</summary>
    /// <param name="id">読み取り可能な場合の要求 ID。</param>
    /// <param name="code">失敗理由を表す固定のコード。</param>
    /// <returns>エラーコードを含む v1 の応答。</returns>
    private static object Error(string? id, string code) => new { protocolVersion = c_ProtocolVersion, requestId = id, error = new { code } };

    #endregion
}
