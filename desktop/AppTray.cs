using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;

namespace FinancialSoft.Desktop;

/// <summary>系统托盘管理本机 Node 行情扫描与浏览器沙盒服务，通过私有标准流控制启停与打开控制台。</summary>
internal sealed class AppTray : ApplicationContext
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string AppName = "FinancialSoft";

    private readonly Control dispatcher = new();
    private readonly ContextMenuStrip menu = new();
    private readonly NotifyIcon tray;
    private readonly ToolStripMenuItem scanNow = new("立即全量扫盘");
    private readonly ToolStripMenuItem start = new("恢复自动扫描");
    private readonly ToolStripMenuItem pause = new("暂停自动扫描");
    private readonly ToolStripMenuItem autoStart = new("登录 Windows 后启动");
    private readonly ToolStripMenuItem autoSchedule = new("启动后自动扫描");
    private readonly ToolStripMenuItem exit = new("退出");
    private readonly RegisteredWaitHandle activationRegistration;
    private readonly string legacyStartupCommand = $"\"{Application.ExecutablePath}\" --hidden";
    private readonly string legacyStartupWithDirectory;
    private readonly string startupCommand;
    private readonly string dataDirectory;

    private volatile Process? worker;
    private WorkerJob? workerJob;
    private readonly object workerInput = new();
    private int disposed;
    private bool ready;
    private bool scheduling;
    private bool openWhenReady;
    private bool quitting;
    private int restartAttempts;
    private readonly System.Windows.Forms.Timer restartTimer = new();
    private readonly System.Windows.Forms.Timer quitTimer = new() { Interval = 15000 };

    public AppTray(WaitHandle activation, string dataDirectory, bool openConsole, bool upgradeUnqualifiedStartup)
    {
        this.dataDirectory = dataDirectory;
        startupCommand = Program.StartupCommand(Application.ExecutablePath);
        legacyStartupWithDirectory = Program.LegacyStartupCommand(Application.ExecutablePath, dataDirectory);
        _ = dispatcher.Handle;
        openWhenReady = openConsole;
        var open = new ToolStripMenuItem("打开控制台", null, (_, _) => OpenConsole());
        scanNow.Click += (_, _) => Send("scan");
        start.Click += (_, _) => Send("start");
        pause.Click += (_, _) => Send("pause");
        autoStart.Click += (_, _) => ChangePreference(ToggleStartup);
        autoSchedule.Click += (_, _) => ChangePreference(ToggleAutoSchedule);
        exit.Click += (_, _) => Quit();
        menu.Items.AddRange([
            open, scanNow, new ToolStripSeparator(),
            start, pause, new ToolStripSeparator(),
            autoStart, autoSchedule, new ToolStripSeparator(),
            exit
        ]);
        menu.Opening += (_, _) => ReadPreferences();

        tray = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "A股脉搏 · 启动中",
            ContextMenuStrip = menu,
            Visible = true
        };
        tray.DoubleClick += (_, _) => OpenConsole();
        activationRegistration = ThreadPool.RegisterWaitForSingleObject(activation, (_, _) => Dispatch(OpenConsole),
            null, Timeout.Infinite, false);
        SystemEvents.SessionEnding += OnSessionEnding;
        restartTimer.Tick += (_, _) =>
        {
            restartTimer.Stop();
            if (!quitting && worker is null) StartWorker();
        };
        quitTimer.Tick += (_, _) =>
        {
            quitTimer.Stop();
            ForceWorkerExit(worker);
            ExitThread();
        };
        if (openConsole) ChangePreference(() => UpgradeStartupRegistration(upgradeUnqualifiedStartup));
        else ReadPreferences();
        StartWorker();
    }

    private void StartWorker()
    {
        string baseDirectory = AppContext.BaseDirectory;
        string appDirectory = Path.Combine(baseDirectory, "app");
        string node = Path.Combine(baseDirectory, "runtime", "node.exe");
        var info = new ProcessStartInfo(node)
        {
            WorkingDirectory = appDirectory,
            CreateNoWindow = true,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        info.ArgumentList.Add(Path.Combine(appDirectory, "src", "main.js"));
        info.ArgumentList.Add("--desktop");
        info.Environment["FINSOFT_DATA"] = dataDirectory;
        info.Environment["FINSOFT_AUTO_SCHEDULE"] = autoSchedule.Checked ? "1" : "0";

        var process = new Process { StartInfo = info };
        string? startupError = null;
        process.OutputDataReceived += (_, args) =>
        {
            if (args.Data is { } message) Dispatch(() => OnMessage(process, message));
        };
        process.ErrorDataReceived += (_, args) =>
        {
            if (args.Data is { Length: > 0 } message && !message.StartsWith("(", StringComparison.Ordinal))
                startupError = message;
        };
        process.Exited += (_, _) => _ = Task.Run(() =>
        {
            try { process.WaitForExit(); } // 等待重定向输出读完再判断启动失败原因。
            catch (InvalidOperationException) { return; }
            Dispatch(() => OnWorkerExit(process, startupError));
        });

        try
        {
            worker = process;
            process.Start();
            workerJob?.Dispose();
            workerJob = WorkerJob.TryAttach(process);
            process.StandardInput.AutoFlush = true;
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
            process.EnableRaisingEvents = true;
        }
        catch (Exception error) when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            worker = null;
            workerJob?.Dispose();
            workerJob = null;
            ForceWorkerExit(process);
            process.Dispose();
            ShowTip("无法启动本机行情服务，请检查发布目录中的 app 和 runtime 文件。", ToolTipIcon.Warning);
        }
        UpdateMenu();
    }

    private void OpenConsole()
    {
        if (quitting) return;
        if (ready) { Send("open"); return; }
        openWhenReady = true;
        if (worker is null) StartWorker();
    }

    private bool Send(string command)
    {
        return TrySend(worker, command);
    }

    // 工作进程可能在托盘操作或系统注销的检查与写入之间退出。
    private bool TrySend(Process? process, string command)
    {
        lock (workerInput)
        {
            try
            {
                if (process is null || process.HasExited) return false;
                process.StandardInput.WriteLine(command);
                return true;
            }
            catch (Exception error) when (error is InvalidOperationException or IOException) { return false; }
        }
    }

    // 忽略非协议输出和字段类型错误，后台日志不应中断消息循环。
    private void OnMessage(Process process, string line)
    {
        if (worker != process) return;
        JsonDocument message;
        try { message = JsonDocument.Parse(line); }
        catch (JsonException) { return; }
        using (message)
        {
            JsonElement data = message.RootElement;
            if (data.ValueKind != JsonValueKind.Object) return;
            switch (ReadString(data, "type"))
            {
                case "ready":
                    if (!TryReadBoolean(data, "scheduling", out var initialScheduling)) return;
                    scheduling = initialScheduling;
                    ready = true;
                    restartAttempts = 0;
                    restartTimer.Stop();
                    if (openWhenReady && !quitting)
                    {
                        openWhenReady = false;
                        Send("open");
                    }
                    break;
                case "scheduling":
                    if (!TryReadBoolean(data, "enabled", out var enabled)) return;
                    scheduling = enabled;
                    break;
                case "console":
                    if (!quitting) OpenInBrowser(ReadString(data, "url"));
                    break;
                case "scan_done":
                    string summary = ReadString(data, "summary") ?? "扫盘完成";
                    ShowTip(summary, ToolTipIcon.Info);
                    break;
                case "scan_error":
                    string err = ReadString(data, "message") ?? "扫盘失败";
                    ShowTip(err, ToolTipIcon.Warning);
                    break;
            }
        }
        UpdateMenu();
    }

    private static string? ReadString(JsonElement data, string field) =>
        data.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static bool TryReadBoolean(JsonElement data, string field, out bool flag)
    {
        flag = false;
        if (!data.TryGetProperty(field, out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
        flag = value.GetBoolean();
        return true;
    }

    private void OpenInBrowser(string? url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var address) || address.Scheme != "http" || address.Host != "127.0.0.1") return;
        try { Process.Start(new ProcessStartInfo(address.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { ShowTip("无法打开 Windows 默认浏览器。", ToolTipIcon.Warning); }
    }

    private void OnWorkerExit(Process process, string? startupError)
    {
        if (worker != process) return;
        if (ready) startupError = null;
        worker = null;
        workerJob?.Dispose();
        workerJob = null;
        ready = false;
        scheduling = false;
        process.Dispose();
        if (quitting)
        {
            quitTimer.Stop();
            ExitThread();
            return;
        }

        // 若因端口或目录冲突启动失败，不做无意义重启；否则采用指数退避自动拉起后台服务
        bool nonRetryable = startupError is not null &&
            (startupError.Contains("已被占用", StringComparison.Ordinal) || startupError.Contains("另一个", StringComparison.Ordinal));
        if (!nonRetryable && restartAttempts < 5)
        {
            restartAttempts++;
            int delaySeconds = Math.Min(30, 1 << restartAttempts);
            restartTimer.Interval = delaySeconds * 1000;
            restartTimer.Start();
            ShowTip($"本机服务意外退出，{delaySeconds} 秒后自动重启（第 {restartAttempts}/5 次）。", ToolTipIcon.Warning);
        }
        else
        {
            ShowTip(startupError ?? "本机服务已退出，可从托盘重新打开控制台启动。", ToolTipIcon.Warning);
        }
        UpdateMenu();
    }

    // 系统注销回调返回前给工作进程有限的清理时间。
    private void OnSessionEnding(object? sender, SessionEndingEventArgs e)
    {
        var process = worker;
        if (dispatcher.InvokeRequired)
        {
            bool exitSent = TrySend(process, "exit");
            Dispatch(() => Quit(exitSent));
        }
        else Quit();
        try
        {
            if (process is not null && !process.WaitForExit(9000)) ForceWorkerExit(process);
        }
        catch (InvalidOperationException) { }
    }

    private void Quit(bool exitSent = false)
    {
        if (quitting || Volatile.Read(ref disposed) != 0) return;
        quitting = true;
        restartTimer.Stop();
        UpdateMenu();
        if (worker is null || worker.HasExited) { ExitThread(); return; }
        quitTimer.Start();
        if (!exitSent && !Send("exit"))
        {
            try { worker.StandardInput.Close(); }
            catch (Exception error) when (error is InvalidOperationException or IOException) { }
            if (worker.HasExited) ExitThread();
            return;
        }
        ShowTip("正在释放本软件的行情网关与浏览器沙盒并退出。", ToolTipIcon.Info);
    }

    private static void ForceWorkerExit(Process? process)
    {
        try
        {
            if (process is not null && !process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception) { }
    }

    private void UpdateMenu()
    {
        scanNow.Enabled = ready && !quitting;
        start.Enabled = ready && !scheduling && !quitting;
        pause.Enabled = ready && scheduling && !quitting;
        exit.Enabled = !quitting;
        tray.Text = quitting ? "A股脉搏 · 正在退出" : ready
            ? $"A股脉搏 · 自动扫描{(scheduling ? "运行中" : "已暂停")}" : "A股脉搏 · 服务未就绪";
    }

    private void ReadPreferences()
    {
        using var startup = Registry.CurrentUser.OpenSubKey(RunKey);
        string? registered = startup?.GetValue(AppName) as string;
        using var preferences = Registry.CurrentUser.OpenSubKey(Program.PreferencesKey);
        string? startupDirectory = preferences?.GetValue(Program.StartupDataDirectoryValue) as string;
        autoStart.Checked = (string.Equals(registered, startupCommand, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(startupDirectory, dataDirectory, StringComparison.OrdinalIgnoreCase)) ||
            string.Equals(registered, legacyStartupCommand, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(registered, legacyStartupWithDirectory, StringComparison.OrdinalIgnoreCase);
        // 默认开启启动后自动扫描（仅当显式写入 0 时关闭）
        autoSchedule.Checked = preferences?.GetValue("AutoSchedule") is not 0;
    }

    /// <summary>有明确数据目录的交互启动可以补齐同一路径下的旧登录注册项。</summary>
    private void UpgradeStartupRegistration(bool upgradeUnqualified)
    {
        using var startup = Registry.CurrentUser.OpenSubKey(RunKey, writable: true);
        string? registered = startup?.GetValue(AppName) as string;
        if (startup != null && (string.Equals(registered, legacyStartupWithDirectory, StringComparison.OrdinalIgnoreCase) ||
            (upgradeUnqualified && string.Equals(registered, legacyStartupCommand, StringComparison.OrdinalIgnoreCase))))
            RegisterStartup(startup);
    }

    private void ToggleStartup()
    {
        using var startup = Registry.CurrentUser.CreateSubKey(RunKey);
        if (autoStart.Checked) startup.DeleteValue(AppName, false);
        else RegisterStartup(startup);
    }

    /// <summary>先保存账本目录，Run 写入失败时恢复原启动配置。</summary>
    private void RegisterStartup(RegistryKey startup)
    {
        if (startupCommand.Length > Program.StartupCommandLimit)
            throw new PathTooLongException("程序安装路径过长，无法设置 Windows 登录自启。");

        using var preferences = Registry.CurrentUser.CreateSubKey(Program.PreferencesKey);
        string? previous = preferences.GetValue(Program.StartupDataDirectoryValue) as string;
        preferences.SetValue(Program.StartupDataDirectoryValue, dataDirectory, RegistryValueKind.String);
        try
        {
            startup.SetValue(AppName, startupCommand, RegistryValueKind.String);
        }
        catch
        {
            if (previous == null) preferences.DeleteValue(Program.StartupDataDirectoryValue, false);
            else preferences.SetValue(Program.StartupDataDirectoryValue, previous, RegistryValueKind.String);
            throw;
        }
    }

    private void ToggleAutoSchedule()
    {
        using var preferences = Registry.CurrentUser.CreateSubKey(Program.PreferencesKey);
        preferences.SetValue("AutoSchedule", autoSchedule.Checked ? 0 : 1, RegistryValueKind.DWord);
    }

    private void ChangePreference(Action update)
    {
        try { update(); ReadPreferences(); }
        catch (PathTooLongException error)
        {
            ShowTip(error.Message, ToolTipIcon.Warning);
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException or IOException)
        {
            ShowTip("无法保存当前 Windows 用户配置。", ToolTipIcon.Warning);
        }
    }

    private void ShowTip(string text, ToolTipIcon icon) =>
        tray.ShowBalloonTip(4000, "A股脉搏 · FinancialSoft", string.IsNullOrWhiteSpace(text) ? "操作结束，详情请查看控制台。" : text, icon);

    private void Dispatch(Action action)
    {
        if (Volatile.Read(ref disposed) != 0) return;
        try { dispatcher.BeginInvoke(() => { if (Volatile.Read(ref disposed) == 0) action(); }); }
        catch (InvalidOperationException) when (Volatile.Read(ref disposed) != 0) { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && Interlocked.Exchange(ref disposed, 1) == 0)
        {
            SystemEvents.SessionEnding -= OnSessionEnding;
            restartTimer.Stop();
            restartTimer.Dispose();
            quitTimer.Stop();
            quitTimer.Dispose();
            activationRegistration.Unregister(null);
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            workerJob?.Dispose();
            if (workerJob is null) ForceWorkerExit(worker);
            worker?.Dispose();
            workerJob = null;
            dispatcher.Dispose();
        }
        base.Dispose(disposing);
    }
}
