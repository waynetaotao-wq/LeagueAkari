// [lolps] 对局时保持桌面干净：独立运行的小助手程序（Windows）。
//
// 它只做三件事：
//   1. 看一眼当前最前面的窗口属于哪个程序；
//   2. 让资源管理器的桌面图标列表显示或隐藏；
//   3. 把自己的一块纯黑窗口垫在游戏窗口的正下方。
// 不读写任何其他进程的内存，不注入，不发送任何按键或鼠标事件，也不打开游戏进程的句柄
// （进程名取自系统的进程列表）。这是与反作弊边界相关的硬约束，改动时务必保持。
//
// 由 LeagueAkari 主进程启动，并用标准输入牵着：收到 exit，或者标准输入被关闭（主进程退出、
// 崩溃、被结束），都会先把动过的东西恢复原样再退出。没有标准输入时会立刻退出，所以它不会
// 在没人管的情况下留在后台。
//
// 用 Windows 自带的 C# 5 编译器编译（scripts/build-desktop-focus-helper.mjs），所以这里只用
// C# 5 的写法。改完这个文件必须重新编译并提交 resources/akari-desktop-focus.exe。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace AkariDesktopFocus
{
    internal static class Native
    {
        public const int SW_HIDE = 0;
        public const int SW_SHOWNA = 8;
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int WS_POPUP = unchecked((int)0x80000000);
        public const int WM_MOUSEACTIVATE = 0x0021;
        public const int MA_NOACTIVATE = 3;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOZORDER = 0x0004;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public const uint SWP_HIDEWINDOW = 0x0080;
        public const uint MONITOR_DEFAULTTONEAREST = 2;
        public const uint GW_HWNDNEXT = 2;

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MONITORINFO
        {
            public int Size;
            public RECT Monitor;
            public RECT Work;
            public uint Flags;
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr FindWindow(string className, string title);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string className, string title);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr window);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr window);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr window, int command);

        [DllImport("user32.dll")]
        public static extern bool ShowWindowAsync(IntPtr window, int command);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
        public static extern int GetWindowLong(IntPtr window, int index);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr window, uint command);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr window, out RECT rect);

        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);

        [DllImport("user32.dll")]
        public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
    }

    internal sealed class Options
    {
        public string Command = "";
        public int ParentProcessId;
        public int TargetProcessId;
        public readonly List<string> GameProcessNames = new List<string>();
        public bool HideIcons;
        public bool Backdrop;
        public int IntervalMs = 150;
        public int GraceMs = 250;
        public string MarkerPath = "";
        public bool Force;

        public static Options Parse(string[] args)
        {
            Options options = new Options();
            if (args.Length > 0) options.Command = args[0];
            for (int index = 1; index + 1 < args.Length; index += 2)
            {
                string key = args[index];
                string value = args[index + 1];
                if (key == "--parent-pid") options.ParentProcessId = ParseInt(value, 0);
                else if (key == "--target-pid") options.TargetProcessId = ParseInt(value, 0);
                else if (key == "--game") { if (value.Trim().Length > 0) options.GameProcessNames.Add(value.Trim()); }
                else if (key == "--icons") options.HideIcons = value == "1";
                else if (key == "--backdrop") options.Backdrop = value == "1";
                else if (key == "--interval") options.IntervalMs = Clamp(ParseInt(value, 150), 50, 2000);
                else if (key == "--grace") options.GraceMs = Clamp(ParseInt(value, 250), 0, 5000);
                else if (key == "--marker") options.MarkerPath = value;
                else if (key == "--force") options.Force = value == "1";
            }
            return options;
        }

        static int ParseInt(string text, int fallback)
        {
            int value;
            return int.TryParse(text, out value) ? value : fallback;
        }

        static int Clamp(int value, int min, int max)
        {
            return value < min ? min : (value > max ? max : value);
        }
    }

    /// <summary>向主进程报告状态：一行一条，只用 ASCII。主进程不在了就写不出去，忽略即可。</summary>
    internal static class Report
    {
        static readonly object Gate = new object();
        static StreamWriter writer;

        public static void Line(string text)
        {
            lock (Gate)
            {
                try
                {
                    if (writer == null)
                    {
                        writer = new StreamWriter(Console.OpenStandardOutput(), new ASCIIEncoding());
                        writer.AutoFlush = true;
                    }
                    writer.WriteLine(text);
                }
                catch (Exception)
                {
                }
            }
        }
    }

    /// <summary>
    /// 桌面图标：资源管理器里一个叫 FolderView 的列表窗口。这里只临时把它藏起来，不改 Windows
    /// 的「显示桌面图标」设置，所以资源管理器一重启它就自己回来。
    /// </summary>
    internal sealed class DesktopIcons
    {
        readonly string markerPath;
        IntPtr hiddenList = IntPtr.Zero;
        bool hiddenByUs;
        int verifyAfterTick;

        public DesktopIcons(string markerPath)
        {
            this.markerPath = markerPath;
        }

        public static IntPtr FindList()
        {
            IntPtr view = IntPtr.Zero;
            IntPtr progman = Native.FindWindow("Progman", null);
            if (progman != IntPtr.Zero) view = Native.FindWindowEx(progman, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (view == IntPtr.Zero)
            {
                // 壁纸幻灯片等情况下，图标视图挂在某个 WorkerW 窗口下面。
                IntPtr worker = IntPtr.Zero;
                while ((worker = Native.FindWindowEx(IntPtr.Zero, worker, "WorkerW", null)) != IntPtr.Zero)
                {
                    view = Native.FindWindowEx(worker, IntPtr.Zero, "SHELLDLL_DefView", null);
                    if (view != IntPtr.Zero) break;
                }
            }
            return view == IntPtr.Zero ? IntPtr.Zero : Native.FindWindowEx(view, IntPtr.Zero, "SysListView32", null);
        }

        /// <summary>用户自己在 Windows 里关掉了「显示桌面图标」。</summary>
        public static bool HiddenBySetting()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced"))
                {
                    object value = key == null ? null : key.GetValue("HideIcons");
                    return value is int && (int)value == 1;
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        public void EnsureHidden()
        {
            int now = Environment.TickCount;
            if (hiddenByUs)
            {
                // 隐藏是异步送达的，刚发出去的那一小会儿不重复检查。
                if (unchecked(now - verifyAfterTick) < 0) return;
                if (Native.IsWindow(hiddenList) && !Native.IsWindowVisible(hiddenList)) return;
                // 资源管理器重启过，或者别人把它重新显示了：按新的状态重来。
                hiddenByUs = false;
            }

            IntPtr list = FindList();
            if (list == IntPtr.Zero) return;
            // 本来就看不见（用户自己关掉了桌面图标）：不是我们藏的，结束时也不替他打开。
            if (!Native.IsWindowVisible(list)) return;

            WriteMarker();
            Native.ShowWindowAsync(list, Native.SW_HIDE);
            hiddenList = list;
            hiddenByUs = true;
            verifyAfterTick = unchecked(now + 1000);
            Report.Line("icons hidden");
        }

        public void Restore()
        {
            if (!hiddenByUs) return;
            hiddenByUs = false;
            if (Native.IsWindow(hiddenList)) Native.ShowWindowAsync(hiddenList, Native.SW_SHOWNA);
            DeleteMarker();
            Report.Line("icons shown");
        }

        /// <summary>退出前用：恢复之后稍等一下，确认资源管理器已经照办。</summary>
        public void RestoreAndWait()
        {
            IntPtr list = hiddenList;
            bool wasHidden = hiddenByUs;
            Restore();
            if (!wasHidden) return;
            for (int attempt = 0; attempt < 20; attempt++)
            {
                if (!Native.IsWindow(list) || Native.IsWindowVisible(list)) return;
                Thread.Sleep(25);
            }
        }

        void WriteMarker()
        {
            if (markerPath.Length == 0) return;
            try
            {
                File.WriteAllText(markerPath, "hidden");
            }
            catch (Exception)
            {
            }
        }

        void DeleteMarker()
        {
            DeleteMarker(markerPath);
        }

        public static void DeleteMarker(string path)
        {
            if (path.Length == 0) return;
            try
            {
                File.Delete(path);
            }
            catch (Exception)
            {
            }
        }
    }

    /// <summary>
    /// 垫在游戏窗口下面的纯黑窗口。它不会被激活，也不出现在任务栏和 Alt+Tab 里；点它没有反应，
    /// 所以误点到游戏外面时焦点仍然留在游戏里。
    /// </summary>
    internal sealed class BackdropForm : Form
    {
        public const string WindowTitle = "LeagueAkari Desktop Focus Backdrop";

        public BackdropForm()
        {
            Text = WindowTitle;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            ControlBox = false;
            MinimizeBox = false;
            MaximizeBox = false;
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Color.Black;
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams parameters = base.CreateParams;
                parameters.Style = Native.WS_POPUP;
                parameters.ExStyle |= Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
                return parameters;
            }
        }

        protected override void WndProc(ref Message message)
        {
            if (message.Msg == Native.WM_MOUSEACTIVATE)
            {
                message.Result = (IntPtr)Native.MA_NOACTIVATE;
                return;
            }
            base.WndProc(ref message);
        }
    }

    internal sealed class Watcher
    {
        enum Kind
        {
            Game,
            Neutral,
            Other
        }

        readonly Options options;
        readonly DesktopIcons icons;
        readonly int ownProcessId = Process.GetCurrentProcess().Id;
        BackdropForm backdrop;
        IntPtr backdropHandle = IntPtr.Zero;
        bool backdropShown;
        bool backdropFailed;
        Native.RECT backdropRect;
        IntPtr backdropGame = IntPtr.Zero;
        int backdropCheckedTick;

        IntPtr classifiedWindow = IntPtr.Zero;
        Kind classifiedKind = Kind.Other;
        IntPtr gameWindow = IntPtr.Zero;
        bool active;
        bool otherPending;
        int otherSinceTick;
        int parentCheckedTick = Environment.TickCount;

        public volatile string StopReason;

        public Watcher(Options options)
        {
            this.options = options;
            icons = new DesktopIcons(options.MarkerPath);
        }

        public void Tick()
        {
            int now = Environment.TickCount;
            if (StopReason == null && options.ParentProcessId > 0 && unchecked(now - parentCheckedTick) >= 2000)
            {
                parentCheckedTick = now;
                if (!ProcessExists(options.ParentProcessId)) StopReason = "parent-gone";
            }
            if (StopReason != null) return;

            IntPtr foreground = Native.GetForegroundWindow();
            Kind kind = Classify(foreground);

            if (kind == Kind.Game)
            {
                gameWindow = foreground;
                otherPending = false;
                active = true;
            }
            else if (active)
            {
                // 游戏窗口已经没了（对局结束）：不用等，直接恢复。
                bool gameGone = !Native.IsWindow(gameWindow);
                if (kind == Kind.Other || gameGone)
                {
                    if (!otherPending)
                    {
                        otherPending = true;
                        otherSinceTick = now;
                    }
                    if (gameGone || unchecked(now - otherSinceTick) >= options.GraceMs)
                    {
                        active = false;
                        otherPending = false;
                    }
                }
                else
                {
                    otherPending = false;
                }
            }

            Apply(now);
        }

        void Apply(int now)
        {
            if (options.HideIcons)
            {
                if (active) icons.EnsureHidden();
                else icons.Restore();
            }
            if (options.Backdrop)
            {
                if (active) ShowBackdrop(now);
                else HideBackdrop();
            }
        }

        Kind Classify(IntPtr window)
        {
            if (window == IntPtr.Zero) return Kind.Neutral;
            if (window == classifiedWindow) return classifiedKind;

            uint processId;
            Native.GetWindowThreadProcessId(window, out processId);
            Kind kind;
            if (processId == 0) kind = Kind.Neutral;
            else if (processId == (uint)ownProcessId) kind = Kind.Neutral;
            else if (options.TargetProcessId > 0 && processId == (uint)options.TargetProcessId) kind = Kind.Game;
            else if (IsGameProcess((int)processId)) kind = Kind.Game;
            else if (processId == (uint)options.ParentProcessId && IsTopmost(window)) kind = Kind.Neutral;
            else kind = Kind.Other;

            classifiedWindow = window;
            classifiedKind = kind;
            return kind;
        }

        bool IsGameProcess(int processId)
        {
            if (options.GameProcessNames.Count == 0) return false;
            try
            {
                // 进程名来自系统的进程列表，不需要打开那个进程。
                using (Process process = Process.GetProcessById(processId))
                {
                    string name = process.ProcessName;
                    foreach (string candidate in options.GameProcessNames)
                    {
                        if (string.Equals(name, candidate, StringComparison.OrdinalIgnoreCase)) return true;
                    }
                }
            }
            catch (Exception)
            {
            }
            return false;
        }

        static bool IsTopmost(IntPtr window)
        {
            return (Native.GetWindowLong(window, Native.GWL_EXSTYLE) & Native.WS_EX_TOPMOST) != 0;
        }

        static bool ProcessExists(int processId)
        {
            try
            {
                using (Process process = Process.GetProcessById(processId))
                {
                    return true;
                }
            }
            catch (ArgumentException)
            {
                return false;
            }
            catch (Exception)
            {
                return true;
            }
        }

        void ShowBackdrop(int now)
        {
            Native.MONITORINFO info = new Native.MONITORINFO();
            info.Size = Marshal.SizeOf(typeof(Native.MONITORINFO));
            IntPtr monitor = Native.MonitorFromWindow(gameWindow, Native.MONITOR_DEFAULTTONEAREST);
            Native.RECT game;
            if (monitor == IntPtr.Zero || !Native.GetMonitorInfo(monitor, ref info) || !Native.GetWindowRect(gameWindow, out game))
            {
                HideBackdrop();
                return;
            }

            Native.RECT screen = info.Monitor;
            // 游戏本身已经铺满这块屏幕：没有可遮的地方，不放窗口。
            if (game.Left <= screen.Left && game.Top <= screen.Top && game.Right >= screen.Right && game.Bottom >= screen.Bottom)
            {
                HideBackdrop();
                return;
            }

            if (backdrop == null)
            {
                backdrop = new BackdropForm();
                backdropHandle = backdrop.Handle;
            }

            bool moved = !backdropShown || backdropGame != gameWindow || !SameRect(backdropRect, screen);
            // 平时每秒只确认一次自己还紧贴在游戏窗口下面，避免无谓地反复调整层级。
            bool recheck = unchecked(now - backdropCheckedTick) >= 1000;
            if (!moved && !recheck) return;
            if (!moved && Native.IsWindowVisible(backdropHandle) && NextVisibleBelow(gameWindow) == backdropHandle)
            {
                backdropCheckedTick = now;
                return;
            }

            bool placed = Native.SetWindowPos(
                backdropHandle,
                gameWindow,
                screen.Left,
                screen.Top,
                screen.Right - screen.Left,
                screen.Bottom - screen.Top,
                Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
            backdropCheckedTick = now;
            if (!placed)
            {
                // 没能垫到游戏窗口下面（例如游戏以更高的权限运行）：宁可不遮，也不能盖到游戏上面去。
                if (!backdropFailed)
                {
                    backdropFailed = true;
                    Report.Line("backdrop failed");
                }
                HideBackdrop();
                return;
            }
            backdropRect = screen;
            backdropGame = gameWindow;
            if (!backdropShown)
            {
                backdropShown = true;
                Report.Line("backdrop shown");
            }
        }

        void HideBackdrop()
        {
            if (!backdropShown) return;
            backdropShown = false;
            if (backdropHandle != IntPtr.Zero)
            {
                // 显示和隐藏都走 SetWindowPos：进程第一次调用 ShowWindow 时，系统可能按启动参数改写它。
                Native.SetWindowPos(
                    backdropHandle,
                    IntPtr.Zero,
                    0,
                    0,
                    0,
                    0,
                    Native.SWP_HIDEWINDOW | Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOZORDER | Native.SWP_NOACTIVATE);
            }
            Report.Line("backdrop hidden");
        }

        static bool SameRect(Native.RECT a, Native.RECT b)
        {
            return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
        }

        /// <summary>层级里排在这个窗口下面的第一个看得见的窗口（中间常夹着输入法之类看不见的窗口）。</summary>
        static IntPtr NextVisibleBelow(IntPtr window)
        {
            IntPtr next = Native.GetWindow(window, Native.GW_HWNDNEXT);
            for (int step = 0; step < 200 && next != IntPtr.Zero && !Native.IsWindowVisible(next); step++)
            {
                next = Native.GetWindow(next, Native.GW_HWNDNEXT);
            }
            return next;
        }

        public void Shutdown()
        {
            active = false;
            try
            {
                HideBackdrop();
                if (backdrop != null)
                {
                    backdrop.Dispose();
                    backdrop = null;
                    backdropHandle = IntPtr.Zero;
                }
            }
            catch (Exception)
            {
            }
            icons.RestoreAndWait();
        }
    }

    internal static class Program
    {
        const int ExitOk = 0;
        const int ExitUsage = 2;
        const int ExitBusy = 3;

        [STAThread]
        static int Main(string[] args)
        {
            Options options = Options.Parse(args);
            if (options.Command == "watch") return Watch(options);
            if (options.Command == "restore") return RestoreOnce(options);
            Report.Line("usage");
            return ExitUsage;
        }

        /// <summary>
        /// 补救用：上一次没来得及恢复（小助手被强行结束）时，把桌面图标重新显示出来。
        /// 没有标记文件说明不是我们藏的，除非明确要求（force），否则不动。
        /// </summary>
        static int RestoreOnce(Options options)
        {
            bool marked = options.MarkerPath.Length > 0 && File.Exists(options.MarkerPath);
            if (!marked && !options.Force)
            {
                Report.Line("result nothing-to-restore");
                return ExitOk;
            }
            if (DesktopIcons.HiddenBySetting())
            {
                DesktopIcons.DeleteMarker(options.MarkerPath);
                Report.Line("result hidden-by-setting");
                return ExitOk;
            }
            IntPtr list = DesktopIcons.FindList();
            if (list == IntPtr.Zero)
            {
                Report.Line("result not-found");
                return ExitOk;
            }
            if (Native.IsWindowVisible(list))
            {
                DesktopIcons.DeleteMarker(options.MarkerPath);
                Report.Line("result already-visible");
                return ExitOk;
            }
            Native.ShowWindowAsync(list, Native.SW_SHOWNA);
            for (int attempt = 0; attempt < 40 && !Native.IsWindowVisible(list); attempt++) Thread.Sleep(25);
            bool visible = Native.IsWindowVisible(list);
            if (visible) DesktopIcons.DeleteMarker(options.MarkerPath);
            Report.Line(visible ? "result restored" : "result failed");
            return ExitOk;
        }

        static int Watch(Options options)
        {
            if (!options.HideIcons && !options.Backdrop)
            {
                Report.Line("usage");
                return ExitUsage;
            }

            // 同一时间只允许一个在工作，免得两个互相打架（上一个正在收尾时稍等它一下）。
            bool owned = false;
            Mutex single = new Mutex(false, @"Local\AkariDesktopFocusHelper");
            try
            {
                try
                {
                    owned = single.WaitOne(3000);
                }
                catch (AbandonedMutexException)
                {
                    owned = true;
                }
                if (!owned)
                {
                    Report.Line("busy");
                    return ExitBusy;
                }

                Watcher watcher = new Watcher(options);
                Thread reader = new Thread(delegate()
                {
                    string reason = "stdin-closed";
                    try
                    {
                        using (StreamReader input = new StreamReader(Console.OpenStandardInput()))
                        {
                            string line;
                            while ((line = input.ReadLine()) != null)
                            {
                                if (line.Trim() == "exit")
                                {
                                    reason = "exit-command";
                                    break;
                                }
                            }
                        }
                    }
                    catch (Exception)
                    {
                        reason = "stdin-error";
                    }
                    watcher.StopReason = reason;
                });
                reader.IsBackground = true;
                reader.Start();

                System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
                timer.Interval = options.IntervalMs;
                string lastError = null;
                timer.Tick += delegate
                {
                    try
                    {
                        watcher.Tick();
                    }
                    catch (Exception error)
                    {
                        // 同一种错误只报一次，免得每一拍都往日志里写。
                        string name = error.GetType().Name;
                        if (name != lastError)
                        {
                            lastError = name;
                            Report.Line("error " + name);
                        }
                    }
                    if (watcher.StopReason != null)
                    {
                        timer.Stop();
                        Application.ExitThread();
                    }
                };

                try
                {
                    Report.Line("ready " + BuildInfo.SourceHash);
                    timer.Start();
                    Application.Run();
                }
                finally
                {
                    // 不管怎么结束，动过的东西都要恢复原样。
                    watcher.Shutdown();
                    Report.Line("stopped " + (watcher.StopReason ?? "unknown"));
                }
                return ExitOk;
            }
            finally
            {
                if (owned)
                {
                    try
                    {
                        single.ReleaseMutex();
                    }
                    catch (Exception)
                    {
                    }
                }
                single.Dispose();
            }
        }
    }
}
