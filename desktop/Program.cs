using System.Security.Cryptography;
using System.Text;

namespace FinancialSoft.Desktop;

internal static class Program
{
    /// <summary>启动当前用户的托盘实例。重复双击交给已有实例打开控制台。</summary>
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        bool hidden = args.Contains("--hidden", StringComparer.Ordinal);
        string? configuredData = Environment.GetEnvironmentVariable("FINSOFT_DATA");
        string dataDirectory = string.IsNullOrWhiteSpace(configuredData)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "FinancialSoft")
            : configuredData.Trim();
        dataDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDirectory));
        string identity = dataDirectory.ToUpperInvariant();
        string key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)));
        string instanceName = $@"Local\FinancialSoft-{key}";
        using var instance = new Mutex(true, instanceName, out bool created);
        using var activation = new EventWaitHandle(false, EventResetMode.AutoReset, instanceName + "-Open");
        if (!created)
        {
            if (!hidden) activation.Set();
            return;
        }

        using var tray = new AppTray(activation, dataDirectory, openConsole: !hidden);
        Application.Run(tray);
    }
}
