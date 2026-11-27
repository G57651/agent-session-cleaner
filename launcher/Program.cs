// Agent Session Cleaner - self-contained Windows launcher.
//
// One EXE contains: this launcher, the WPF GUI script, the bundled engine
// (engine.cjs) and a compressed Node.js runtime. On first run the payload is
// unpacked into %LOCALAPPDATA%\AgentSessionCleaner\runtime\<content-hash>\,
// then PowerShell runs the GUI with node.exe + engine.cjs + a writable work
// dir. No console window, no system Node.js install, no CMD wrapper.

using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Agent Session Cleaner")]
[assembly: AssemblyDescription("清理本机 AI Agent 会话数据的图形工具")]
[assembly: AssemblyProduct("Agent Session Cleaner")]
[assembly: AssemblyCompany("Agent Session Cleaner")]
[assembly: AssemblyCopyright("MIT License")]
[assembly: AssemblyVersion("0.2.0.0")]
[assembly: AssemblyFileVersion("0.2.0.0")]

namespace AgentSessionCleaner
{
    internal static class Program
    {
        private const string AppName = "Agent Session Cleaner";
        private const string MutexName = @"Local\AgentSessionCleaner.Launcher";
        private static readonly string LogFile = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "AgentSessionCleaner", "launcher.log");

        internal static void Log(string message)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(LogFile));
                File.AppendAllText(LogFile, DateTime.Now.ToString("s") + " " + message + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        [STAThread]
        private static int Main(string[] args)
        {
            bool createdNew = false;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (NativeMethods.BringExistingWindowToFront()) return 0;
                    // 窗口还没创建好（刚启动的另一实例正在解压/初始化）：
                    // 等几秒再试，避免误开第二个窗口。
                    for (int i = 0; i < 20; i++)
                    {
                        Thread.Sleep(500);
                        if (NativeMethods.BringExistingWindowToFront()) return 0;
                    }
                    return 0;
                }

                try
                {
                    Log("start pid=" + Process.GetCurrentProcess().Id + " exe=" + Assembly.GetExecutingAssembly().Location);
                    return Run(args);
                }
                catch (Exception ex)
                {
                    Log("ERROR " + ex);
                    ShowError("启动失败：" + ex.Message + Environment.NewLine + Environment.NewLine +
                              "如问题持续，请重新下载完整的 AgentSessionCleaner.exe。");
                    return 1;
                }
                finally
                {
                    GC.KeepAlive(mutex);
                }
            }
        }

        private static int Run(string[] args)
        {
            string exePath = Path.GetFullPath(Assembly.GetExecutingAssembly().Location);
            string exeDir = Path.GetDirectoryName(exePath);

            RuntimeLayout layout = RuntimeLayout.Ensure(exePath);

            string ps1 = Path.Combine(layout.Dir, "asc-gui.ps1");
            if (!File.Exists(ps1))
            {
                throw new FileNotFoundException("GUI 脚本缺失，运行时缓存可能不完整。", ps1);
            }

            string powershell = Path.Combine(Environment.SystemDirectory,
                @"WindowsPowerShell\v1.0\powershell.exe");
            if (!File.Exists(powershell))
            {
                throw new FileNotFoundException("找不到 Windows PowerShell 5.1。", powershell);
            }

            // 备份/日志默认落在 EXE 旁边；Program Files 等只读目录自动退回 AppData。
            string launchDir = ChooseLaunchDir(exeDir);

            var psi = new ProcessStartInfo
            {
                FileName = powershell,
                Arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + ps1 + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                WorkingDirectory = layout.Dir,
            };
            psi.EnvironmentVariables["ASC_LAUNCH_DIR"] = launchDir;
            psi.EnvironmentVariables["ASC_NODE_EXE"] = layout.NodeExe;
            psi.EnvironmentVariables["ASC_APP_CJS"] = layout.Engine;
            psi.EnvironmentVariables["ASC_APP_ICON"] = Path.Combine(layout.Dir, "app.ico");
            psi.EnvironmentVariables["ASC_EXE_PATH"] = exePath;
            psi.EnvironmentVariables["ASC_RUNTIME_DIR"] = layout.Dir;

            using (var process = Process.Start(psi))
            {
                if (process == null) throw new InvalidOperationException("无法启动 GUI 进程。");
                // 启动器被结束/崩溃时，GUI 子进程一并结束，避免留下孤儿窗口
                // 与占用 node.exe 的 PowerShell 进程。
                NativeMethods.AttachToKillOnCloseJob(process);
                process.WaitForExit();
                Log("gui exit=" + process.ExitCode);
                return process.ExitCode;
            }
        }

        private static string ChooseLaunchDir(string exeDir)
        {
            if (IsWritable(exeDir)) return exeDir;

            string appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string fallback = Path.Combine(appData, "AgentSessionCleaner", "data");
            Directory.CreateDirectory(fallback);
            return fallback;
        }

        private static bool IsWritable(string dir)
        {
            try
            {
                string probe = Path.Combine(dir, ".asc-write-" + Guid.NewGuid().ToString("N").Substring(0, 8));
                using (var fs = new FileStream(probe, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.DeleteOnClose))
                {
                    fs.WriteByte(0);
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static void ShowError(string message)
        {
            try
            {
                MessageBox.Show(message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            catch
            {
                try { Console.Error.WriteLine(message); } catch { }
            }
        }
    }

    internal sealed class RuntimeLayout
    {
        public string Root { get; private set; }
        public string Dir { get; private set; }
        public string NodeExe { get; private set; }
        public string Engine { get; private set; }

        public static RuntimeLayout Ensure(string exePath)
        {
            string payloadHash = HashSelf(exePath);
            string root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AgentSessionCleaner", "runtime");
            string dir = Path.Combine(root, payloadHash.Substring(0, 16));

            var layout = new RuntimeLayout
            {
                Root = root,
                Dir = dir,
                NodeExe = Path.Combine(dir, "node.exe"),
                Engine = Path.Combine(dir, "engine.cjs"),
            };

            string marker = Path.Combine(dir, ".complete");
            if (File.Exists(marker) && File.Exists(layout.NodeExe) && File.Exists(layout.Engine)
                && File.Exists(Path.Combine(dir, "asc-gui.ps1"))
                && File.Exists(Path.Combine(dir, "app.ico")))
            {
                Program.Log("runtime cached: " + dir);
                return layout;
            }

            Directory.CreateDirectory(root);
            // 直接解到目标目录（不 rename）：rename 会被安全软件/索引器的临时句柄
            // 拒绝（Access denied），原地覆盖更稳；单实例互斥量保证不会并发写。
            Directory.CreateDirectory(dir);
            // node.exe 可能仍被上一次启动的 GUI 占用：此时无法覆盖，但旧文件
            // 与当前 EXE 的载荷内容一致（同哈希目录），直接复用即可。
            bool reuseExisting = File.Exists(layout.NodeExe) && File.Exists(layout.Engine)
                && File.Exists(Path.Combine(dir, "asc-gui.ps1"))
                && File.Exists(Path.Combine(dir, "app.ico"));
            try
            {
                Program.Log("extracting payload to " + dir);
                try { File.Delete(marker); } catch { }
                ExtractPayload(dir);
                if (!File.Exists(layout.NodeExe)
                    || !File.Exists(layout.Engine)
                    || !File.Exists(Path.Combine(dir, "asc-gui.ps1")))
                {
                    throw new InvalidDataException("EXE 内嵌资源不完整。");
                }
                File.WriteAllText(marker, DateTime.UtcNow.ToString("o"));
                Program.Log("runtime ready: " + dir);
            }
            catch (Exception ex)
            {
                if (!reuseExisting)
                {
                    Program.Log("extract failed: " + ex.Message);
                    throw;
                }
                Program.Log("extract skipped (files in use), reusing: " + ex.Message);
            }
            finally
            {
                CleanupOldRuntimes(root, dir);
            }
            return layout;
        }

        private static string HashSelf(string exePath)
        {
            using (var sha = SHA256.Create())
            using (var stream = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
            }
        }

        private static void ExtractPayload(string targetDir)
        {
            var asm = Assembly.GetExecutingAssembly();
            foreach (string name in asm.GetManifestResourceNames())
            {
                if (!name.EndsWith(".gz", StringComparison.OrdinalIgnoreCase)) continue;
                if (!name.StartsWith("Payload.", StringComparison.Ordinal)) continue;
                string fileName = name.Substring("Payload.".Length);
                fileName = fileName.Substring(0, fileName.Length - 3); // strip .gz
                string dest = Path.Combine(targetDir, fileName);

                using (Stream resource = asm.GetManifestResourceStream(name))
                {
                    if (resource == null) throw new InvalidDataException("无法读取内嵌资源：" + name);
                    using (var gz = new GZipStream(resource, CompressionMode.Decompress))
                    using (var output = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 20))
                    {
                        gz.CopyTo(output, 1 << 20);
                    }
                }
            }
        }

        private static void CleanupOldRuntimes(string root, string keepDir)
        {
            try
            {
                foreach (string dir in Directory.GetDirectories(root))
                {
                    if (string.Equals(Path.GetFullPath(dir), Path.GetFullPath(keepDir), StringComparison.OrdinalIgnoreCase)) continue;
                    // 只清理完整解压过的旧版本；.tmp-* 残留在下面单独处理。
                    try
                    {
                        if (File.Exists(Path.Combine(dir, ".complete")) || Path.GetFileName(dir).Contains(".tmp-"))
                        {
                            DeleteDirectoryWithRetry(dir);
                        }
                    }
                    catch
                    {
                        // node.exe 可能仍被上一次的 GUI 占用；下次启动再清理。
                    }
                }
            }
            catch { }
        }

        private static void DeleteDirectoryWithRetry(string dir)
        {
            for (int attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    Directory.Delete(dir, true);
                    return;
                }
                catch
                {
                    if (attempt == 2) throw;
                    Thread.Sleep(150 * (attempt + 1));
                }
            }
        }
    }

    internal static class NativeMethods
    {
        internal const string WindowTitle = "Agent Session Cleaner";

        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        private const int JobObjectExtendedLimitInformation = 9;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll")]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfo);

        [DllImport("kernel32.dll")]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr hObject);

        internal static void AttachToKillOnCloseJob(Process process)
        {
            IntPtr job = IntPtr.Zero;
            IntPtr info = IntPtr.Zero;
            try
            {
                job = CreateJobObject(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return;
                var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                info = Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(limits, info, false);
                SetInformationJobObject(job, JobObjectExtendedLimitInformation, info, (uint)size);
                AssignProcessToJobObject(job, process.Handle);
            }
            catch
            {
                if (job != IntPtr.Zero) CloseHandle(job);
                job = IntPtr.Zero;
            }
            finally
            {
                if (info != IntPtr.Zero) Marshal.FreeHGlobal(info);
            }
            // 故意不关闭 job 句柄：进程退出时句柄随进程关闭，触发 KILL_ON_JOB_CLOSE。
            GC.KeepAlive(job);
        }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        internal static bool BringExistingWindowToFront()
        {
            try
            {
                IntPtr gui = FindWindow(null, NativeMethods.WindowTitle);
                if (gui != IntPtr.Zero)
                {
                    ShowWindowAsync(gui, 9); // SW_RESTORE
                    SetForegroundWindow(gui);
                    return true;
                }

                foreach (var other in Process.GetProcessesByName("powershell"))
                {
                    using (other)
                    {
                        if (!string.Equals(other.MainWindowTitle, NativeMethods.WindowTitle, StringComparison.Ordinal)) continue;
                        ShowWindowAsync(other.MainWindowHandle, 9); // SW_RESTORE
                        SetForegroundWindow(other.MainWindowHandle);
                        return true;
                    }
                }
            }
            catch { }
            return false;
        }
    }
}
