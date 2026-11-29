using System.Text.Json;

namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>標準出力に送信する前に、上限内で応答を保持します。</summary>
/// <param name="limit">応答フレームの最大バイト数。</param>
internal sealed class ResponseBuffer(int limit) : MemoryStream
{
    #region 公開メソッド

    /// <inheritdoc/>
    public override void Write(byte[] buffer, int offset, int count)
    {
        CheckLength(count);
        base.Write(buffer, offset, count);
    }

    /// <inheritdoc/>
    public override void Write(ReadOnlySpan<byte> buffer)
    {
        CheckLength(buffer.Length);
        base.Write(buffer);
    }

    #endregion

    #region 内部メソッド

    /// <summary>応答を上限の範囲内で直列化します。</summary>
    /// <param name="value">直列化する応答。</param>
    /// <param name="options">JSON の出力設定。</param>
    /// <returns>応答全体を保持できた場合は true。</returns>
    internal bool TrySerialize(object value, JsonSerializerOptions options)
    {
        try
        {
            JsonSerializer.Serialize(this, value, options);
            return true;
        }
        catch (LimitExceededException)
        {
            return false;
        }
    }

    /// <summary>応答の追加によって上限を超えるかを確認します。</summary>
    /// <param name="count">追加するバイト数。</param>
    /// <exception cref="LimitExceededException">応答が上限を超える場合に送出します。</exception>
    private void CheckLength(int count)
    {
        if (count > limit - Length)
        {
            throw new LimitExceededException();
        }
    }

    #endregion

    /// <summary>応答フレームの上限超過を表します。</summary>
    private sealed class LimitExceededException : IOException;
}
