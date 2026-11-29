namespace Knworks.CSharpFileStructure.StructureAnalyzer;

/// <summary>
/// 標準入出力で構造解析の要求を処理します。
/// </summary>
public static class Program
{
    #region 公開メソッド

    /// <summary>
    /// プロセスを開始します。
    /// </summary>
    /// <returns>プロセスの終了コード。</returns>
    public static int Main()
    {
        try
        {
            return new AnalyzerProtocol().Run(Console.OpenStandardInput(), Console.OpenStandardOutput());
        }
        catch (IOException)
        {
            Console.Error.WriteLine("transport-failure");
            return 1;
        }
        catch (Exception)
        {
            Console.Error.WriteLine("analyzer-failure");
            return 1;
        }
    }

    #endregion
}
