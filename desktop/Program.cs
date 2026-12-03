using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace FinancialSoft.Desktop;

internal static class Program
{
    private const string DataDirectoryOption = "--data-dir";
    private const string StartupOption = "--startup";
    internal const string PreferencesKey = @"Software\FinancialSoft";
    internal const string StartupDataDirectoryValue = "StartupDataDirectory";
    internal const int StartupCommandLimit = 260;

    /// <summary>启动当前用户的托盘实例。重复双击交给已有实例打开控制台。</summary>
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        bool hidden = args.Contains("--hidden", StringComparer.Ordinal);
        int dataArg = Array.IndexOf(args, DataDirectoryOption);
        if (dataArg >= 0 && (dataArg == args.Length - 1 || !Path.IsPathFullyQualified(args[dataArg + 1])))
            throw new ArgumentException("登录启动的数据目录必须是绝对路径。", DataDirectoryOption);
        bool loginStartup = args.Contains(StartupOption, StringComparer.Ordinal);
        string? configuredData = dataArg >= 0 ? args[dataArg + 1]
            : loginStartup ? ReadStartupDataDirectory() : Environment.GetEnvironmentVariable("FINSOFT_DATA");
        // 无法读取登录启动配置时不能回退到另一套账本。
        if (loginStartup && (string.IsNullOrEmpty(configuredData) || !Path.IsPathFullyQualified(configuredData))) return;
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

        using var tray = new AppTray(activation, dataDirectory, openConsole: !hidden,
            upgradeUnqualifiedStartup: !string.IsNullOrWhiteSpace(configuredData));
        Application.Run(tray);
    }

    private static string? ReadStartupDataDirectory()
    {
        using var preferences = Registry.CurrentUser.OpenSubKey(PreferencesKey);
        return preferences?.GetValue(StartupDataDirectoryValue) as string;
    }

    /// <summary>Run 键只保存短启动命令，账本目录从当前用户的启动配置读取。</summary>
    internal static string StartupCommand(string executable) => $"\"{executable}\" --hidden {StartupOption}";

    /// <summary>识别上一版把账本目录直接写进 Run 键的注册命令。</summary>
    internal static string LegacyStartupCommand(string executable, string dataDirectory)
    {
        // Windows 参数解析会把结束引号前的单个反斜杠读成转义符。
        string directoryArgument = dataDirectory.EndsWith('\\') ? dataDirectory + '\\' : dataDirectory;
        return $"\"{executable}\" --hidden {DataDirectoryOption} \"{directoryArgument}\"";
    }
}
