# Agent Session Cleaner - Windows GUI (WPF)
# Generated file. The EXE launcher supplies node.exe + engine.cjs; a standalone
# .cmd build keeps the engine bundle embedded as base64 below.
# Requires Windows PowerShell 5.1+.

$ErrorActionPreference = 'Stop'

# WPF 在 PowerShell 宿主里默认按系统 DPI 拉伸，高分屏会发虚；在创建任何窗口前
# 声明 PerMonitorV2（旧系统回退到 System DPI）。
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AscDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@ | Out-Null
  try { [AscDpi]::SetProcessDpiAwarenessContext((New-Object IntPtr -ArgumentList -4)) | Out-Null }
  catch { [AscDpi]::SetProcessDPIAware() | Out-Null }
} catch { }

Add-Type -AssemblyName PresentationFramework | Out-Null
Add-Type -AssemblyName PresentationCore | Out-Null
Add-Type -AssemblyName WindowsBase | Out-Null
Add-Type -AssemblyName System.Windows.Forms | Out-Null

# EXE 构建时这里为空，应用代码由启动器解压到 ASC_APP_CJS；
# 旧 .cmd 构建时这里带 base64，首次运行解到临时目录。
$EmbeddedBundleB64 = @'
__BUNDLE_B64__
'@

function Show-Fatal([string]$message) {
  try {
    [System.Windows.MessageBox]::Show($message, 'Agent Session Cleaner', 'OK', 'Error') | Out-Null
  } catch {
    try { [System.Windows.Forms.MessageBox]::Show($message, 'Agent Session Cleaner', 'OK', 'Error') | Out-Null } catch { }
  }
}

# --- locate node.exe ---
$NodeJs = $env:ASC_NODE_EXE
if ($NodeJs -and -not (Test-Path -LiteralPath $NodeJs)) { $NodeJs = $null }
if (-not $NodeJs) {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if ($nodeCmd -and $nodeCmd.Source) { $NodeJs = $nodeCmd.Source }
}
if (-not $NodeJs) {
  foreach ($c in @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Volta\bin\node.exe')
  )) {
    if ($c -and (Test-Path -LiteralPath $c)) { $NodeJs = $c; break }
  }
}
if (-not $NodeJs) {
  $nvmRoot = Join-Path $env:APPDATA 'nvm'
  if (Test-Path -LiteralPath $nvmRoot) {
    $latest = Get-ChildItem $nvmRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
    if ($latest) {
      $cand = Join-Path $latest.FullName 'node.exe'
      if (Test-Path -LiteralPath $cand) { $NodeJs = $cand }
    }
  }
}
if (-not $NodeJs) {
  Show-Fatal ('未找到内置 Node 运行时。' + [Environment]::NewLine + [Environment]::NewLine +
    '请重新下载完整的 AgentSessionCleaner.exe，不要单独复制程序目录里的文件。')
  exit 127
}

# 启动前验证版本与 node:sqlite，避免窗口打开后所有库内操作才失败。
$probe = $null
try {
  $probeJson = (& $NodeJs -e "const v=process.versions.node.split('.').map(Number);let s=0;try{require('node:sqlite');s=1}catch{};process.stdout.write(JSON.stringify({v:process.versions.node,ok:(v[0]>22)||(v[0]===22&&v[1]>=13),sqlite:s}))" 2>$null | Out-String).Trim()
  if ($probeJson) { $probe = $probeJson | ConvertFrom-Json }
} catch { }
if (-not $probe) {
  Show-Fatal ('无法启动内置 Node 运行时：' + [Environment]::NewLine + $NodeJs)
  exit 127
}
if (-not $probe.ok) {
  Show-Fatal ('Node 运行时版本过低：v' + [string]$probe.v + '（需要 22.13+）。' + [Environment]::NewLine +
    '请重新下载完整的 AgentSessionCleaner.exe。')
  exit 126
}
if ([int]$probe.sqlite -ne 1) {
  Show-Fatal ('当前 Node 运行时缺少 node:sqlite，无法读取共享会话库。' + [Environment]::NewLine +
    '请重新下载完整的 AgentSessionCleaner.exe。')
  exit 126
}

# --- locate application code + writable work dir ---
$script:CleanupDirs = @()
$AppCjs = $env:ASC_APP_CJS
if ($AppCjs -and -not (Test-Path -LiteralPath $AppCjs)) { $AppCjs = $null }
if (-not $AppCjs) {
  $bundleText = $EmbeddedBundleB64.Trim()
  if (-not $bundleText) {
    Show-Fatal ('应用代码缺失（ASC_APP_CJS 未设置）。请重新下载完整的 AgentSessionCleaner.exe。')
    exit 1
  }
  $appDir = Join-Path $env:TEMP ('AgentSessionCleaner-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  try {
    New-Item -ItemType Directory -Force -Path $appDir | Out-Null
    $AppCjs = Join-Path $appDir 'asc.cjs'
    [IO.File]::WriteAllBytes($AppCjs, [Convert]::FromBase64String($bundleText))
    $script:CleanupDirs += $appDir
  } catch {
    Show-Fatal ('准备应用代码失败: ' + $_.Exception.Message)
    exit 1
  }
}

$WorkDir = Join-Path $env:TEMP ('AgentSessionCleaner-work-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
try {
  New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
  $script:CleanupDirs += $WorkDir
} catch {
  Show-Fatal ('准备工作目录失败: ' + $_.Exception.Message)
  exit 1
}

function Invoke-Asc([string]$AscArguments, [int]$TimeoutSeconds = 300) {
  if ($script:AscBusy) { throw '上一条命令仍在执行，请等待其完成后再操作' }
  $script:AscBusy = $true
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NodeJs
    $psi.Arguments = '"' + $AppCjs + '" ' + $AscArguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    # 双管道并发异步读取（纯 .NET Task，线程池排空）：
    # 同步先读 stdout 再读 stderr 时，stderr 超过管道缓冲会把子进程卡死（GUI 永久无响应）；
    # 而 Register-ObjectEvent 的动作在 WaitForExit() 原生阻塞期间不泵事件，同样收集不到输出。
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    # 500ms 分段等待 + 泵 UI（Flush-UI→PushFrame）：扫描/清理期间窗口保持响应
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while (-not $p.WaitForExit(500)) {
      Flush-UI
      if ((Get-Date) -gt $deadline) {
        try { $p.Kill() } catch { }
        throw ('引擎执行超时（' + $TimeoutSeconds + ' 秒），已终止。')
      }
    }
    try { $p.WaitForExit() } catch { }
    $out = $outTask.GetAwaiter().GetResult()
    $err = $errTask.GetAwaiter().GetResult()
    if ($p.ExitCode -ne 0) { throw ($err.Trim() + ' (exit ' + $p.ExitCode + ')') }
    return $out
  } finally {
    $script:AscBusy = $false
  }
}

function Format-Size($bytes) {
  $n = [long]0
  if ($bytes) { $n = [long]$bytes }
  if ($n -lt 1024) { return "$n B" }
  $u = @('KB', 'MB', 'GB', 'TB'); $v = [double]$n / 1024; $i = 0
  while ($v -ge 1024 -and $i -lt 3) { $v /= 1024; $i++ }
  return ('{0:N1} {1}' -f $v, $u[$i])
}

function Format-Age($days) {
  if (-not $days -or $days -lt 0) { return '-' }
  if ($days -lt 1) { return ([string][math]::Max(1, [int][math]::Round($days * 24)) + 'h') }
  if ($days -lt 30) { return ([string][int][math]::Round($days) + 'd') }
  if ($days -lt 365) { return ([string][int][math]::Round($days / 30) + 'mo') }
  return ('{0:N1}y' -f ($days / 365))
}

[xml]$Xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Agent Session Cleaner" Height="780" Width="1200"
        MinHeight="560" MinWidth="980"
        UseLayoutRounding="True" SnapsToDevicePixels="True"
        Background="#F4F6F9" WindowStartupLocation="CenterScreen">
  <Window.Resources>
    <Style x:Key="TopBtn" TargetType="Button">
      <Setter Property="Background" Value="#FFFFFF"/>
      <Setter Property="BorderBrush" Value="#CFD4DC"/>
      <Setter Property="Foreground" Value="#374151"/>
      <Setter Property="Padding" Value="12,6"/>
      <Setter Property="Margin" Value="0,0,8,6"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border CornerRadius="4" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter Property="BorderBrush" Value="#93A3B8"/>
                <Setter Property="Background" Value="#F5F8FC"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter Property="Background" Value="#E9EEF5"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter Property="Foreground" Value="#9CA3AF"/>
                <Setter Property="Background" Value="#F3F4F6"/>
                <Setter Property="BorderBrush" Value="#DDE1E7"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="TopBtnDanger" TargetType="Button" BasedOn="{StaticResource TopBtn}">
      <Setter Property="Foreground" Value="#B91C1C"/>
      <Setter Property="BorderBrush" Value="#E3B4B4"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border CornerRadius="4" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter Property="BorderBrush" Value="#DC2626"/>
                <Setter Property="Background" Value="#FDECEC"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter Property="Background" Value="#F9DCDC"/>
              </Trigger>
              <Trigger Property="IsEnabled" Value="False">
                <Setter Property="Foreground" Value="#D8A9A9"/>
                <Setter Property="Background" Value="#F7F1F1"/>
                <Setter Property="BorderBrush" Value="#EAD6D6"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="TopIcon" TargetType="TextBlock">
      <Setter Property="FontFamily" Value="Segoe MDL2 Assets"/>
      <Setter Property="FontSize" Value="13"/>
      <Setter Property="VerticalAlignment" Value="Center"/>
      <Setter Property="Margin" Value="0,0,7,0"/>
    </Style>
  </Window.Resources>
  <DockPanel Margin="10">
    <StackPanel DockPanel.Dock="Top" Margin="0,0,0,8">
      <WrapPanel x:Name="ToolBarPanel" Orientation="Horizontal" Margin="0,0,0,2">
        <Button x:Name="BtnScan" AutomationProperties.Name="扫描" Style="{StaticResource TopBtn}" ToolTip="重新扫描全部来源并刷新会话列表（快捷只读操作，不改动任何数据）">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE721;"/>
            <TextBlock Text="扫描" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="BtnClean" AutomationProperties.Name="清理选中" Style="{StaticResource TopBtn}" ToolTip="把勾选的会话移进隔离区 / 删除库内会话：文件可随时恢复；是否在删除前整库备份取决于「设置 → 删除前备份」">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE74D;"/>
            <TextBlock Text="清理选中" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="BtnQuarantineVault" AutomationProperties.Name="隔离库" Style="{StaticResource TopBtn}" ToolTip="打开隔离库：查看全部隔离批次和条目，支持勾选后恢复或永久删除">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE8B7;"/>
            <TextBlock Text="隔离库" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
                <Button x:Name="BtnPurgeEncrypted" AutomationProperties.Name="清空加密会话库" Style="{StaticResource TopBtnDanger}" ToolTip="⚠ 整库清空加密会话库（如 Trae 新版 database.db）——加密库无法按会话拆分，只能整库删除，全部会话历史将不可恢复">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE7BA;"/>
            <TextBlock Text="清空加密库" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="BtnDoctor" AutomationProperties.Name="健康检查" Style="{StaticResource TopBtn}" ToolTip="检查各来源根是否存在、隔离区可写性、磁盘剩余空间，结果写入下方日志">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE946;"/>
            <TextBlock Text="健康检查" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <Button x:Name="BtnSettings" AutomationProperties.Name="设置" Style="{StaticResource TopBtn}" ToolTip="运行日志开关、日志保存路径、Agent 展示方式切换">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE713;"/>
            <TextBlock Text="设置" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
      </WrapPanel>
      <WrapPanel x:Name="FilterPanel" Orientation="Horizontal" Margin="0,0,0,4">
        <TextBlock Text="筛选：" VerticalAlignment="Center" Margin="0,0,4,0" ToolTip="勾选变化后立即自动重新扫描"/>
        <CheckBox x:Name="ChkAll" Content="忽略时间/大小限制" IsChecked="True" VerticalAlignment="Center" Margin="0,0,10,0"
                  ToolTip="默认只把「≥90 天未使用且 ≥10 MB」的会话列为可清理候选；勾选后不做大小/时间过滤，列出全部会话（清理时仍需逐项勾选 + 二次确认）"/>
        <CheckBox x:Name="ChkSubagents" Content="包含子代理" VerticalAlignment="Center" Margin="0,0,10,0"
                  ToolTip="把 Claude agent-*、Qoder / CodeBuddy subagents 等子代理转录也列为候选（默认只列主会话）"/>
        <CheckBox x:Name="ChkAux" Content="包含日志/缓存" VerticalAlignment="Center" Margin="0,0,10,0"
                  ToolTip="把 ZCode log/rollout、Qoder logs、DSH cache 等已知日志/缓存目录也纳入扫描与清理范围"/>
        <CheckBox x:Name="ChkIndexed" Content="包含共享索引来源" VerticalAlignment="Center" Margin="0,0,10,0"
                  ToolTip="Cline / Codex / Continue / OpenClaw 这类带共享索引的来源也纳入候选。注意：清理文件后应用内的索引不会同步，可能留下空条目"/>
        <CheckBox x:Name="ChkForce" Content="显示活跃会话" VerticalAlignment="Center" Margin="0,0,10,0"
                  ToolTip="仅用于查看：列出最近 1 小时内仍有 .lock 的会话（库内会话为最近 10 分钟有写入）。活跃会话一律不可清理，需等它冷却（不再有写入）后才会变为可选"/>
        <Button x:Name="BtnLog" AutomationProperties.Name="查看日志" Style="{StaticResource TopBtn}" ToolTip="弹出窗口查看最近 50 条运行日志（删除 / 恢复历史），支持刷新与打开日志目录">
          <StackPanel Orientation="Horizontal">
            <TextBlock Style="{StaticResource TopIcon}" Text="&#xE90B;"/>
            <TextBlock Text="查看日志" VerticalAlignment="Center"/>
          </StackPanel>
        </Button>
        <TextBlock Text="勾选变化后自动重新扫描" VerticalAlignment="Center" Foreground="#9CA3AF" FontSize="11" Margin="0,0,0,6"/>
      </WrapPanel>
      <TextBlock x:Name="StatusText" Foreground="#6B7280" Margin="0,0,0,4" TextTrimming="CharacterEllipsis"/>
      <ScrollViewer x:Name="TabStrip" DockPanel.Dock="Top" Margin="0,2,0,0"
                    HorizontalScrollBarVisibility="Auto" VerticalScrollBarVisibility="Hidden"
                    Background="#FFFFFF" BorderBrush="#D5DAE2" BorderThickness="0,0,0,1">
        <StackPanel x:Name="TabStripPanel" Orientation="Horizontal"/>
      </ScrollViewer>
    </StackPanel>
    <TextBox x:Name="Log" DockPanel.Dock="Bottom" Height="170" Margin="0,8,0,0"
             Background="#11151B" Foreground="#D7DEE8" FontFamily="Consolas" FontSize="12"
             VerticalScrollBarVisibility="Auto" TextWrapping="Wrap" IsReadOnly="True"/>
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition x:Name="RailCol" Width="0"/>
        <ColumnDefinition Width="*"/>
      </Grid.ColumnDefinitions>
      <ScrollViewer x:Name="RailHost" Grid.Column="0" Width="58" Visibility="Collapsed"
                    HorizontalScrollBarVisibility="Disabled" VerticalScrollBarVisibility="Auto"
                    Background="#FFFFFF" BorderBrush="#E2E6EC" BorderThickness="0,0,1,0">
        <StackPanel x:Name="RailPanel" Orientation="Vertical" Margin="0,8,0,8"/>
      </ScrollViewer>
      <TreeView x:Name="Tree" Grid.Column="1" Background="White"
                VirtualizingPanel.IsVirtualizing="True"
                VirtualizingPanel.VirtualizationMode="Recycling"
                ScrollViewer.CanContentScroll="True"/>
    </Grid>
  </DockPanel>
</Window>
"@

$Reader = New-Object System.Xml.XmlNodeReader $Xaml
$Window = [System.Windows.Markup.XamlReader]::Load($Reader)
$BtnScan = $Window.FindName('BtnScan')
$BtnClean = $Window.FindName('BtnClean')
# BtnRestore 已合并到隔离库
$BtnDoctor = $Window.FindName('BtnDoctor')
# BtnPurge 已合并到隔离库
$BtnPurgeEncrypted = $Window.FindName('BtnPurgeEncrypted')
$BtnQuarantineVault = $Window.FindName('BtnQuarantineVault')
$BtnSettings = $Window.FindName('BtnSettings')
$TabStrip = $Window.FindName('TabStrip')
$TabStripPanel = $Window.FindName('TabStripPanel')
$RailHost = $Window.FindName('RailHost')
$RailPanel = $Window.FindName('RailPanel')
$RailCol = $RailHost.Parent.ColumnDefinitions[0]
$ChkAll = $Window.FindName('ChkAll')
$ChkSubagents = $Window.FindName('ChkSubagents')
$ChkAux = $Window.FindName('ChkAux')
$ChkIndexed = $Window.FindName('ChkIndexed')
$ChkForce = $Window.FindName('ChkForce')
$BtnLog = $Window.FindName('BtnLog')
$StatusText = $Window.FindName('StatusText')
$Tree = $Window.FindName('Tree')
$Log = $Window.FindName('Log')

# 小屏（1366×768 / 125% 缩放）下 780px 高的窗口会被任务栏裁掉底部，
# 启动时按当前显示器工作区收一下尺寸。
try {
  $workArea = [System.Windows.SystemParameters]::WorkArea
  $Window.MaxHeight = [math]::Max(560, $workArea.Height)
  $Window.MaxWidth = [math]::Max(980, $workArea.Width)
  if ($Window.Height -gt $workArea.Height - 24) { $Window.Height = [math]::Max(560, $workArea.Height - 24) }
  if ($Window.Width -gt $workArea.Width - 24) { $Window.Width = [math]::Max(980, $workArea.Width - 24) }
} catch { }

# 窗口/任务栏图标：EXE 启动器把 app.ico 解压到 ASC_APP_ICON；源码运行时
# 回退到从 EXE 自身取 32px 图标。
try {
  $iconPath = $env:ASC_APP_ICON
  if ($iconPath -and (Test-Path -LiteralPath $iconPath)) {
    $iconUri = New-Object System.Uri -ArgumentList $iconPath
    $decoder = New-Object System.Windows.Media.Imaging.IconBitmapDecoder -ArgumentList `
      $iconUri, ([System.Windows.Media.Imaging.BitmapCreateOptions]::PreservePixelFormat), ([System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
    $bestIcon = $null
    foreach ($frame in $decoder.Frames) {
      if (-not $bestIcon -or $frame.PixelWidth -gt $bestIcon.PixelWidth) { $bestIcon = $frame }
    }
    if ($bestIcon) { $Window.Icon = $bestIcon }
  } elseif ($env:ASC_EXE_PATH -and (Test-Path -LiteralPath $env:ASC_EXE_PATH)) {
    Add-Type -AssemblyName System.Drawing | Out-Null
    $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($env:ASC_EXE_PATH)
    if ($ico) {
      $Window.Icon = [System.Windows.Interop.Imaging]::CreateBitmapSourceFromHIcon(
        $ico.Handle, [System.Windows.Int32Rect]::Empty,
        [System.Windows.Media.Imaging.BitmapSizeOptions]::FromEmptyOptions())
    }
  }
} catch { }

# Smoke-test hook for automated builds: validate XAML, icon and a real engine
# round-trip (node.exe + engine.cjs + node:sqlite), then exit without showing UI.
if ($env:ASC_GUI_SMOKE -eq '1') {
  $null = Invoke-Asc 'doctor --json'
  exit 0
}

function Build-ScanArguments {
  $a = 'inventory --json'
  if ($ChkAll.IsChecked) { $a += ' --all' }
  if ($ChkSubagents.IsChecked) { $a += ' --include-subagents' }
  if ($ChkAux.IsChecked) { $a += ' --include-aux' }
  if ($ChkIndexed.IsChecked) { $a += ' --include-indexed' }
  if ($ChkForce.IsChecked) { $a += ' --force' }
  return $a
}

foreach ($chk in @($ChkAll, $ChkSubagents, $ChkAux, $ChkIndexed, $ChkForce)) {
  $chk.Add_Checked({ Invoke-Scan })
  $chk.Add_Unchecked({ Invoke-Scan })
}

$Window.Add_KeyDown({
  param($sender, $e)
  if ($e.Key -eq [System.Windows.Input.Key]::F5 -and -not $script:Scanning) {
    $e.Handled = $true
    Invoke-Scan
  }
})

$script:Selected = @{}
$script:Checks = @{}
$script:Inv = $null
$script:InvById = @{}
$script:ActivityLog = $true
# 两个开关状态存共享哈希：设置对话框里 GetNewClosure() 的事件处理器对 $script:X 的赋值
# 会写进闭包动态模块的作用域，主脚本读不到；哈希是引用类型，改键全局可见。
$script:GuiState = @{ backupBeforeDelete = $true; backupRoot = '' }

function Flush-UI {
  # PushFrame 真泵：处理所有待处理消息（渲染、输入、已排队操作）后返回。
  # 注意：泵会处理输入 → 必须配合 Invoke-Asc 的 AscBusy 防重入守卫。
  $frame = New-Object System.Windows.Threading.DispatcherFrame
  $null = $Window.Dispatcher.BeginInvoke(
    [System.Windows.Threading.DispatcherPriority]::Background,
    [action]{ $frame.Continue = $false }
  )
  [System.Windows.Threading.Dispatcher]::PushFrame($frame)
}

function Log-Line($text) {
  $Log.AppendText(($text + [Environment]::NewLine))
  $Log.ScrollToEnd()
  Flush-UI
}

function Update-Status {
  $bytes = 0
  foreach ($id in $script:Selected.Keys) {
    $item = $script:InvById[$id]
    if ($item) { $bytes += $item.sizeBytes }
  }
  $hint = ''
  if ($script:GuiState.backupBeforeDelete) { $hint = '（删除前自动整库备份）' }
  $StatusText.Text = '已选择 ' + $script:Selected.Count + ' 项 · ' + (Format-Size $bytes) + $hint
}

# ---- 全选：批量勾选/取消一组条目（Agent 级与「全部」级共用）----
# 直接设置每个条目 CheckBox 的 IsChecked：会触发其 Checked/Unchecked 事件，
# $script:Selected 随之同步——与用户逐个手工勾选的行为完全一致；
# 已处于目标状态的复选框设置同值不触发事件，无副作用。
function Set-AgentChecks($ids, $state) {
  foreach ($id in @($ids)) {
    $cb = $script:Checks[$id]
    if ($cb) { $cb.IsChecked = $state }
  }
}

# ---- 右键资源管理器打开 ----
function Get-SessionDir($item) {
  if ($item.kind -eq 'db-session' -and $item.dbFile) { return (Split-Path $item.dbFile -Parent) }
  if (-not $item.primary) { return $null }
  if ($item.isDir) { return [string]$item.primary }
  return (Split-Path $item.primary -Parent)
}

function Get-ShowTarget($item) {
  if ($item.kind -eq 'db-session' -and $item.dbFile) { return [string]$item.dbFile }
  if ($item.primary -and -not $item.isDir) { return [string]$item.primary }
  return $null
}

function Open-InExplorer([string]$path, [bool]$select = $false) {
  if ([string]::IsNullOrWhiteSpace($path)) { Log-Line '没有可打开的路径。'; Flush-UI; return }
  if (-not (Test-Path $path)) { Log-Line ('路径不存在: ' + $path); Flush-UI; return }
  $exe = Join-Path $env:WINDIR 'explorer.exe'
  $arg = if ($select) { "/select,`"$path`"" } else { "`"$path`"" }
  $errors = @()
  # 1) 直接调 explorer.exe（返回码 1 属正常：explorer 复用已有实例）
  try {
    Start-Process -FilePath $exe -ArgumentList $arg -ErrorAction Stop
    Log-Line ('已在资源管理器打开: ' + $path)
    Flush-UI
    return
  } catch { $errors += $_.Exception.Message }
  # 2) Shell.Application COM 兜底（不经过 cmd，避免依赖命令解释器）
  try {
    $shellApp = New-Object -ComObject Shell.Application
    if ($select) {
      $shellApp.Explore((Split-Path $path -Parent))
      $shellApp.Windows() | ForEach-Object { try { $_.Document.SelectItem($path, 1) } catch { } }
    } else {
      $shellApp.Explore($path)
    }
    Log-Line ('已在资源管理器打开: ' + $path)
  } catch {
    Log-Line ('打开失败: ' + (($errors + $_.Exception.Message) -join ' / '))
    Log-Line ('可手动打开: ' + $path)
  }
  Flush-UI
}

function Add-TreeMenu($node, $entries) {
  $menu = New-Object System.Windows.Controls.ContextMenu
  foreach ($en in $entries) {
    $mi = New-Object System.Windows.Controls.MenuItem
    $mi.Header = [string]$en.Label
    # GetNewClosure() 的动态模块作用域链解析不到脚本函数（Open-InExplorer 等），
    # 点击会抛 CommandNotFoundException 且被兜底吞掉——数据挂 Tag，handler 用 $this 取
    $mi.Tag = @([string]$en.Path, [bool]$en.Select)
    $mi.Add_Click({
      $d = $this.Tag
      Open-InExplorer $d[0] $d[1]
    })
    $menu.Items.Add($mi) | Out-Null
  }
  $node.ContextMenu = $menu
  $node.Add_PreviewMouseRightButtonDown({ param($s, $e) $s.IsSelected = $true })
}

function Add-SessionNode($projectNode, $item) {
  $panel = New-Object System.Windows.Controls.StackPanel
  $panel.Orientation = 'Horizontal'
  if ($item.selectable) {
    $cb = New-Object System.Windows.Controls.CheckBox
    $cb.VerticalAlignment = 'Center'
    $cb.Margin = '0,0,6,0'
    $cb.Tag = $item.id
    $panel.Children.Add($cb) | Out-Null
    $script:Checks[$item.id] = $cb
    $cb.Add_Checked({ param($sender, $e) $script:Selected[$sender.Tag] = $true; Update-Status })
    $cb.Add_Unchecked({ param($sender, $e) $script:Selected.Remove($sender.Tag); Update-Status })
  }
  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.VerticalAlignment = 'Center'
  $status = '可选'
  if ($item.readOnly) { $status = '只报告' }
  elseif ($item.recentLock) { $status = '使用中·不可清理' }
  elseif (-not $item.selectable) { $status = '已排除' }
  $pillText = ($item.flags -join ' · ')
  if ($pillText) { $pillText = '   [' + $pillText + ']' }
  $tb.Text = $item.title + '   · ' + (Format-Size $item.sizeBytes) + '   · ' + (Format-Age $item.ageDays) + '   · ' + $status + $pillText
  $tb.ToolTip = $item.primary
  if ($item.note) { $tb.ToolTip = $item.note + [Environment]::NewLine + $item.primary }
  $panel.Children.Add($tb) | Out-Null
  $node = New-Object System.Windows.Controls.TreeViewItem
  $node.Header = $panel
  $node.Tag = $item.id
  # 右键：资源管理器打开
  $sessDir = Get-SessionDir $item
  $entries = @()
  if ($sessDir) {
    $entries += @{ Label = '在资源管理器中打开会话目录'; Path = $sessDir; Select = $false }
  }
  $showTarget = Get-ShowTarget $item
  if ($showTarget -and (Test-Path $showTarget)) {
    $entries += @{ Label = '在资源管理器中显示'; Path = $showTarget; Select = $true }
  }
  if ($entries.Count -gt 0) { Add-TreeMenu $node $entries }
  if ($sessDir) {
    $node.ToolTip = $item.primary + [Environment]::NewLine + '右键可打开会话目录'
  }
  $projectNode.Items.Add($node) | Out-Null
}

# ---- Agent 官方图标（base64 PNG，由 make-gui.mjs 注入）----
# 展示方式（settings.agentView）：'tabs' 分段标签栏 | 'rail' 侧边图标栏，设置对话框可切换。
$AgentIcons = __AGENT_ICONS__
$script:AgentFilter = 'all'
$script:AgentView = 'tabs'
$script:AgentIconCache = @{}
$script:SyncingAgentView = $false

$TabTemplateXaml = @"
<ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="Button">
  <Border CornerRadius="6,6,0,0" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}">
    <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
  </Border>
  <ControlTemplate.Triggers>
    <Trigger Property="IsMouseOver" Value="True">
      <Setter Property="Foreground" Value="#1F2937"/>
      <Setter Property="Background" Value="#F1F4F8"/>
    </Trigger>
  </ControlTemplate.Triggers>
</ControlTemplate>
"@
$TabTemplate = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$TabTemplateXaml)))
$TabActiveTemplateXaml = @"
<ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="Button">
  <Border CornerRadius="6,6,0,0" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}">
    <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
  </Border>
  <ControlTemplate.Triggers>
    <Trigger Property="IsMouseOver" Value="True">
      <Setter Property="Background" Value="#E3EDFF"/>
    </Trigger>
    <Trigger Property="IsPressed" Value="True">
      <Setter Property="Background" Value="#D8E7FF"/>
    </Trigger>
  </ControlTemplate.Triggers>
</ControlTemplate>
"@
$TabActiveTemplate = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$TabActiveTemplateXaml)))
$RailTemplateXaml = @"
<ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="Button">
  <Border CornerRadius="8" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" Padding="{TemplateBinding Padding}">
    <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
  </Border>
  <ControlTemplate.Triggers>
    <Trigger Property="IsMouseOver" Value="True">
      <Setter Property="Background" Value="#F1F4F8"/>
    </Trigger>
  </ControlTemplate.Triggers>
</ControlTemplate>
"@
$RailTemplate = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$RailTemplateXaml)))
$RailActiveTemplateXaml = @"
<ControlTemplate xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" TargetType="Button">
  <Grid>
    <Border CornerRadius="8" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="1" Padding="{TemplateBinding Padding}"/>
    <Border Width="3" CornerRadius="2" Background="#3B82F6" HorizontalAlignment="Left" Margin="-9,5,-0,5" VerticalAlignment="Stretch"/>
    <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
  </Grid>
  <ControlTemplate.Triggers>
    <Trigger Property="IsMouseOver" Value="True">
      <Setter Property="Background" Value="#E3EDFF"/>
    </Trigger>
  </ControlTemplate.Triggers>
</ControlTemplate>
"@
$RailActiveTemplate = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$RailActiveTemplateXaml)))

function Get-AgentIconSource([string]$id) {
  if ($script:AgentIconCache.ContainsKey($id)) { return $script:AgentIconCache[$id] }
  $b64 = $AgentIcons[$id]
  if (-not $b64) { return $null }
  $ms = New-Object System.IO.MemoryStream(, [Convert]::FromBase64String($b64))
  $bmp = New-Object System.Windows.Media.Imaging.BitmapImage
  $bmp.BeginInit()
  $bmp.StreamSource = $ms
  $bmp.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
  $bmp.EndInit()
  $bmp.Freeze()
  $script:AgentIconCache[$id] = $bmp
  return $bmp
}

function Get-AgentIconImage([string]$id, [int]$size = 16) {
  $src = Get-AgentIconSource $id
  if (-not $src) { return $null }
  $img = New-Object System.Windows.Controls.Image
  $img.Source = $src
  $img.Width = $size
  $img.Height = $size
  return $img
}

# 公共配色（冻结，重复构建不抖动）
$ViewAccent = New-Object System.Windows.Media.SolidColorBrush (([System.Windows.Media.Color]::FromRgb(0x3B, 0x82, 0xF6)))
$ViewAccent.Freeze()
$ViewActiveBg = New-Object System.Windows.Media.SolidColorBrush (([System.Windows.Media.Color]::FromRgb(0xEF, 0xF6, 0xFF)))
$ViewActiveBg.Freeze()
$ViewActiveBd = New-Object System.Windows.Media.SolidColorBrush (([System.Windows.Media.Color]::FromRgb(0xBF, 0xDB, 0xFE)))
$ViewActiveBd.Freeze()
$ViewActiveFg = New-Object System.Windows.Media.SolidColorBrush (([System.Windows.Media.Color]::FromRgb(0x1D, 0x4E, 0xD8)))
$ViewActiveFg.Freeze()
$ViewIdleFg = New-Object System.Windows.Media.SolidColorBrush (([System.Windows.Media.Color]::FromRgb(0x6B, 0x72, 0x80)))
$ViewIdleFg.Freeze()
$ViewWhite = [System.Windows.Media.Brushes]::White

function New-AgentTab([string]$id, [string]$label, [int]$count, [bool]$isActive, [string]$bytesLabel, [string]$iconId) {
  $btn = New-Object System.Windows.Controls.Button
  if ($isActive) { $btn.Template = $TabActiveTemplate } else { $btn.Template = $TabTemplate }
  $btn.Tag = $id
  $btn.Padding = '10,6,10,7'
  $btn.BorderThickness = '0,0,0,2'
  $btn.Cursor = [System.Windows.Input.Cursors]::Hand
  if ($isActive) { $btn.Background = $ViewActiveBg; $btn.BorderBrush = $ViewAccent; $btn.Foreground = $ViewActiveFg }
  else { $btn.Background = [System.Windows.Media.Brushes]::Transparent; $btn.BorderBrush = [System.Windows.Media.Brushes]::Transparent; $btn.Foreground = $ViewIdleFg }
  $panel = New-Object System.Windows.Controls.StackPanel
  $panel.Orientation = 'Horizontal'
  $img = Get-AgentIconImage $(if ($iconId) { $iconId } else { $id }) 16
  if ($img) { $img.Margin = '0,0,6,0'; $img.VerticalAlignment = 'Center'; $panel.Children.Add($img) | Out-Null }
  $tb = New-Object System.Windows.Controls.TextBlock
  $tb.Text = $label
  $tb.VerticalAlignment = 'Center'
  $panel.Children.Add($tb) | Out-Null
  $btn.Content = $panel
  $btn.SetValue([System.Windows.Automation.AutomationProperties]::NameProperty,
    $(if ($id -eq 'all') { '全部 Agent' } else { "$label · $count 个工件" }))
  if ($id -ne 'all' -and $bytesLabel) { $btn.ToolTip = "$label · $count 个工件 · $bytesLabel" }
  $btn.Add_Click({ Set-AgentFilter ([string]$this.Tag) })
  return $btn
}

function New-AgentRailButton([string]$id, [string]$label, [int]$count, [bool]$isActive, [string]$bytesLabel, [string]$iconId) {
  $btn = New-Object System.Windows.Controls.Button
  if ($isActive) { $btn.Template = $RailActiveTemplate } else { $btn.Template = $RailTemplate }
  $btn.Tag = $id
  $btn.Width = 40
  $btn.Height = 40
  $btn.Margin = '9,3,0,3'
  $btn.Padding = '4,4'
  $btn.Cursor = [System.Windows.Input.Cursors]::Hand
  if ($isActive) { $btn.Background = $ViewActiveBg; $btn.BorderBrush = $ViewActiveBd; $btn.Foreground = $ViewAccent }
  else { $btn.Background = [System.Windows.Media.Brushes]::Transparent; $btn.BorderBrush = [System.Windows.Media.Brushes]::Transparent; $btn.Foreground = $ViewIdleFg }
  $img = Get-AgentIconImage $(if ($iconId) { $iconId } else { $id }) 24
  if ($img) {
    $btn.Content = $img
  } else {
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = $label.Substring(0, 1)
    $tb.FontSize = 14
    $btn.Content = $tb
  }
  $btn.SetValue([System.Windows.Automation.AutomationProperties]::NameProperty,
    $(if ($id -eq 'all') { '全部 Agent' } else { "$label · $count 个工件" }))
  if ($id -ne 'all' -and $bytesLabel) { $btn.ToolTip = "$label · $count 个工件 · $bytesLabel" }
  $btn.Add_Click({ Set-AgentFilter ([string]$this.Tag) })
  return $btn
}

function Build-AgentControls {
  if (-not $script:Inv) { return }
  if ($script:AgentView -eq 'rail') { Build-Rail } else { Build-TabStrip }
}

function Build-TabStrip {
  $TabStripPanel.Children.Clear()
  $TabStripPanel.Children.Add((New-AgentTab 'all' '全部' -1 ($script:AgentFilter -eq 'all') '')) | Out-Null
  foreach ($s in $script:Inv.sources) {
    $TabStripPanel.Children.Add((New-AgentTab ([string]$s.id) ([string]$s.label) ([int]$s.count) ($script:AgentFilter -eq $s.id) (Format-Size $s.bytes) ([string]$s.icon))) | Out-Null
  }
}

function Build-Rail {
  $RailPanel.Children.Clear()
  $RailPanel.Children.Add((New-AgentRailButton 'all' '全部' -1 ($script:AgentFilter -eq 'all') '')) | Out-Null
  foreach ($s in $script:Inv.sources) {
    $RailPanel.Children.Add((New-AgentRailButton ([string]$s.id) ([string]$s.label) ([int]$s.count) ($script:AgentFilter -eq $s.id) (Format-Size $s.bytes) ([string]$s.icon))) | Out-Null
  }
}

function Apply-AgentView([string]$mode) {
  $script:AgentView = $mode
  if ($mode -eq 'rail') {
    $TabStrip.Visibility = 'Collapsed'
    $RailHost.Visibility = 'Visible'
    $RailCol.Width = New-Object System.Windows.GridLength(58)
  } else {
    $RailHost.Visibility = 'Collapsed'
    $RailCol.Width = New-Object System.Windows.GridLength(0)
    $TabStrip.Visibility = 'Visible'
  }
  Build-AgentControls
  Flush-UI
}

function Set-AgentFilter([string]$id) {
  $script:AgentFilter = $id
  Build-AgentControls
  Build-Tree
  Flush-UI
}

function Build-Tree {
  $Tree.Items.Clear()
  $script:Selected.Clear()
  $script:Checks.Clear()
  $script:InvById = @{}
  $sources = $script:Inv.sources
  if ($script:AgentFilter -ne 'all') {
    $sources = $sources | Where-Object { [string]$_.id -eq $script:AgentFilter }
  }
  foreach ($agent in $sources) {
    $header = New-Object System.Windows.Controls.StackPanel
    $header.Orientation = 'Horizontal'
    $img = Get-AgentIconImage $(if ($agent.icon) { [string]$agent.icon } else { [string]$agent.id })
    if ($img) { $img.Margin = '0,0,6,0'; $header.Children.Add($img) | Out-Null }
    $ht = New-Object System.Windows.Controls.TextBlock
    $ht.Text = $agent.label + '   （' + $agent.count + ' 个工件 · ' + (Format-Size $agent.bytes) + '）'
    $ht.VerticalAlignment = 'Center'
    $header.Children.Add($ht) | Out-Null
    $agentNode = New-Object System.Windows.Controls.TreeViewItem
    $agentNode.Header = $header
    $agentNode.IsExpanded = $true
    foreach ($project in $agent.projects) {
      $projNode = New-Object System.Windows.Controls.TreeViewItem
      $projNode.Header = '[项目] ' + $project.label + '   （' + $project.artifacts.Count + ' 个会话 · ' + (Format-Size $project.bytes) + '）'
      $projNode.IsExpanded = $true
      # 右键：打开项目目录（优先工作区 cwd，否则取第一个会话的数据目录）
      $projDir = $null
      if ($project.cwd -and (Test-Path $project.cwd)) { $projDir = [string]$project.cwd }
      if (-not $projDir -and $project.artifacts.Count -gt 0) { $projDir = Get-SessionDir ($project.artifacts | Select-Object -First 1) }
      if ($projDir) {
        Add-TreeMenu $projNode @(@{ Label = '在资源管理器中打开项目目录'; Path = $projDir; Select = $false })
        $projNode.ToolTip = $projDir + [Environment]::NewLine + '右键可打开项目目录'
      }
      foreach ($item in $project.artifacts) {
        $script:InvById[$item.id] = $item
        Add-SessionNode $projNode $item
      }
      $agentNode.Items.Add($projNode) | Out-Null
    }
    # 先加 Agent 本体，再加其日志/缓存组：与 Agent 平级的根级父项（对齐最上层），
    # 紧跟在本体之后；展开后的子项才是可勾选的清理条目
    $Tree.Items.Add($agentNode) | Out-Null
    # TRAE 宝（solo-lite）：并入 TRAE CN 组，但作为与其平级的根级父项渲染。
    # Where-Object { $_ } 过滤 $null：@($null) 是 1 元素数组，防 JSON 字段缺失时渲染空父节点
    $baoItems = @($agent.bao) | Where-Object { $_ }
    if ($baoItems.Count -gt 0) {
      $baoBytes = 0
      foreach ($bi in $baoItems) { $baoBytes += [long]$bi.sizeBytes }
      $baoHeader = New-Object System.Windows.Controls.StackPanel
      $baoHeader.Orientation = 'Horizontal'
      $baoImg = Get-AgentIconImage $(if ($agent.baoIcon) { [string]$agent.baoIcon } else { [string]$agent.id })
      if ($baoImg) { $baoImg.Margin = '0,0,6,0'; $baoImg.VerticalAlignment = 'Center'; $baoHeader.Children.Add($baoImg) | Out-Null }
      $baoTitle = New-Object System.Windows.Controls.TextBlock
      $baoTitle.Text = 'TRAE 宝   （' + $baoItems.Count + ' 个工件 · ' + (Format-Size $baoBytes) + '）'
      $baoTitle.VerticalAlignment = 'Center'
      $baoHeader.Children.Add($baoTitle) | Out-Null
      $baoNode = New-Object System.Windows.Controls.TreeViewItem
      $baoNode.Header = $baoHeader
      $baoNode.IsExpanded = $true
      $baoNode.ToolTip = 'TRAE 宝（solo-lite）会话元数据：正文在同组的加密会话库内，只能查看、不可单独清理'
      foreach ($b in $baoItems) {
        $script:InvById[$b.id] = $b
        Add-SessionNode $baoNode $b
      }
      $Tree.Items.Add($baoNode) | Out-Null
    }
    foreach ($a in $agent.aux) {
      $script:InvById[$a.id] = $a
      $auxHeader = New-Object System.Windows.Controls.StackPanel
      $auxHeader.Orientation = 'Horizontal'
      $auxImg = Get-AgentIconImage ([string]$agent.id)
      if ($auxImg) { $auxImg.Margin = '0,0,6,0'; $auxImg.VerticalAlignment = 'Center'; $auxHeader.Children.Add($auxImg) | Out-Null }
      $auxTitle = New-Object System.Windows.Controls.TextBlock
      $auxTitle.Text = [string]$a.title + '   （1 个工件 · ' + (Format-Size $a.sizeBytes) + '）'
      $auxTitle.VerticalAlignment = 'Center'
      $auxHeader.Children.Add($auxTitle) | Out-Null
      $auxNode = New-Object System.Windows.Controls.TreeViewItem
      $auxNode.Header = $auxHeader
      $auxNode.IsExpanded = $true
      $auxNode.ToolTip = [string]$a.primary + [Environment]::NewLine + '右键可打开日志目录'
      $auxDir = [string]$a.primary
      if ($a.isDir -and (Test-Path $auxDir)) {
        Add-TreeMenu $auxNode @(@{ Label = '在资源管理器中打开日志目录'; Path = $auxDir; Select = $false })
      }
      Add-SessionNode $auxNode $a
      # 挂载位置：组内有 [项目] 或 TRAE 宝父项时，日志父项保持根级平铺（与 Agent 平级）；
      # 组内只有日志（如 WorkBuddy / CodeBuddy，无项目节点）时挂到 Agent 节点下——
      # 否则 Agent 行没有展开箭头，两行同图标挤在一起，看起来像重叠。
      $auxChildless = (@($agent.projects) | Where-Object { $_ }).Count -eq 0 -and $baoItems.Count -eq 0
      if ($auxChildless) { $agentNode.Items.Add($auxNode) | Out-Null }
      else { $Tree.Items.Add($auxNode) | Out-Null }
    }
    # ---- 全选：Agent 标题行复选框，一键勾选/取消该 Agent 下全部可选条目 ----
    # 收集范围含项目会话、TRAE 宝、日志/缓存（三者都已通过 Add-SessionNode 注册进
    # $script:Checks）；ContainsKey 过滤保证「只报告」「使用中」「已排除」等没有
    # 复选框的条目不参与全选。事件用 $sender.Tag 取本 Agent 的 id 列表，避开
    # PS 5.1 闭包取循环变量的坑（与 Add-SessionNode 的 $sender.Tag 模式一致）。
    $agentSelIds = @()
    foreach ($p2 in @($agent.projects)) {
      if (-not $p2) { continue }
      foreach ($a2 in @($p2.artifacts)) {
        if ($a2 -and $a2.selectable -and $script:Checks.ContainsKey([string]$a2.id)) { $agentSelIds += [string]$a2.id }
      }
    }
    foreach ($b2 in @($agent.bao)) {
      if ($b2 -and $b2.selectable -and $script:Checks.ContainsKey([string]$b2.id)) { $agentSelIds += [string]$b2.id }
    }
    foreach ($a2 in @($agent.aux)) {
      if ($a2 -and $a2.selectable -and $script:Checks.ContainsKey([string]$a2.id)) { $agentSelIds += [string]$a2.id }
    }
    if ($agentSelIds.Count -gt 0) {
      $selAll = New-Object System.Windows.Controls.CheckBox
      $selAll.Content = '全选'
      $selAll.VerticalAlignment = 'Center'
      $selAll.Margin = '12,0,0,0'
      $selAll.FontSize = 11
      $selAll.Foreground = $ViewIdleFg
      $selAll.Tag = $agentSelIds
      $selAll.ToolTip = '一键勾选/取消该 Agent 下全部可选条目（只报告、使用中的条目不参与）'
      $selAll.Add_Checked({ param($sender, $e) Set-AgentChecks $sender.Tag $true })
      $selAll.Add_Unchecked({ param($sender, $e) Set-AgentChecks $sender.Tag $false })
      $header.Children.Add($selAll) | Out-Null
    }
  }
  # ---- 「全部」视图：树顶部全局全选，一键勾选/取消当前视图所有 Agent 的可选条目 ----
  # 放在扫描循环之后：此时 $script:Checks 已填充完毕，可准确判断有无可选条目，
  # 无可选条目时不渲染这行（否则是个点了没反应的摆设）。直接遍历 Checks.Values，
  # 无需 Tag——该复选框永远作用于"当前全部"。
  if ($script:AgentFilter -eq 'all' -and $script:Checks.Count -gt 0) {
    $gHeader = New-Object System.Windows.Controls.StackPanel
    $gHeader.Orientation = 'Horizontal'
    $gCb = New-Object System.Windows.Controls.CheckBox
    $gCb.Content = '全选（全部 Agent）'
    $gCb.VerticalAlignment = 'Center'
    $gCb.FontSize = 11
    $gCb.Foreground = $ViewIdleFg
    $gCb.ToolTip = '一键勾选/取消「全部」视图下所有 Agent 的可选条目'
    $gCb.Add_Checked({ param($sender, $e) foreach ($cb in $script:Checks.Values) { $cb.IsChecked = $true } })
    $gCb.Add_Unchecked({ param($sender, $e) foreach ($cb in $script:Checks.Values) { $cb.IsChecked = $false } })
    $gHeader.Children.Add($gCb) | Out-Null
    $gNode = New-Object System.Windows.Controls.TreeViewItem
    $gNode.Header = $gHeader
    $gNode.Focusable = $false
    $Tree.Items.Insert(0, $gNode) | Out-Null
  }
  Update-Status
}

function Invoke-Scan {
  if ($script:Scanning) { return }
  $script:Scanning = $true
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $script:ScanSw = $sw
  $script:TopButtons = @($BtnScan, $BtnClean, $BtnQuarantineVault, $BtnPurgeEncrypted, $BtnDoctor, $BtnSettings, $BtnLog)
  foreach ($b in $script:TopButtons) { $b.IsEnabled = $false }
  foreach ($chk in @($ChkAll, $ChkSubagents, $ChkAux, $ChkIndexed, $ChkForce)) { $chk.IsEnabled = $false }
  $StatusText.Text = '扫描中…'
  if (-not $script:ScanTimer) {
    $script:ScanTimer = New-Object System.Windows.Threading.DispatcherTimer
    $script:ScanTimer.Interval = [TimeSpan]::FromSeconds(1)
    $script:ScanTimer.Add_Tick({
      if ($script:Scanning -and $script:ScanSw) {
        $StatusText.Text = '扫描中… 已用 ' + [int]$script:ScanSw.Elapsed.TotalSeconds + ' 秒（大目录可能需要几分钟）'
      }
    })
  }
  $script:ScanTimer.Start()
  Flush-UI
  try {
    # 大型会话目录（快照/仓库类）可能远超 2 分钟；900 秒兜底，避免正常扫描被误杀。
    $json = Invoke-Asc (Build-ScanArguments) 900
    $script:Inv = $json | ConvertFrom-Json
    # 只有拿到新数据才清空旧树：扫描失败/超时后旧列表仍在，用户仍可操作。
    $Tree.Items.Clear()
    $script:Selected.Clear()
    $script:Checks.Clear()
    Build-Tree
    Build-AgentControls
    $sw.Stop()
    $StatusText.Text = '扫描完成：' + $script:Inv.summary.totalArtifacts + ' 个工件 · 已发现 Agent ' +
      $script:Inv.sources.Count + ' 个 · 耗时 ' + [math]::Round($sw.Elapsed.TotalSeconds, 1) + ' 秒'
  } catch {
    Log-Line ('扫描失败: ' + $_.Exception.Message)
    $StatusText.Text = '扫描失败（详见日志）'
  } finally {
    # 状态恢复必须放 finally：catch 里再抛异常（或禁用代码本身出错）时，
    # 否则按钮永久禁用、$script:Scanning 卡死，之后所有扫描被静默拒绝
    foreach ($b in $script:TopButtons) { $b.IsEnabled = $true }
    foreach ($chk in @($ChkAll, $ChkSubagents, $ChkAux, $ChkIndexed, $ChkForce)) { $chk.IsEnabled = $true }
    if ($script:ScanTimer) { $script:ScanTimer.Stop() }
    $script:Scanning = $false
    Flush-UI
  }
}

function Invoke-CleanSelected {
  if ($script:Selected.Count -eq 0) {
    [System.Windows.MessageBox]::Show('请先勾选要清理的会话。', '提示') | Out-Null
    return
  }
  $bytes = 0
  foreach ($id in $script:Selected.Keys) {
    $item = $script:InvById[$id]
    if ($item) { $bytes += $item.sizeBytes }
  }
  $hasDb = $false
  foreach ($id in $script:Selected.Keys) {
    $item = $script:InvById[$id]
    if ($item -and $item.kind -eq 'db-session') { $hasDb = $true; break }
  }
  $backupNote = '文件会话 → 隔离区。'
  if ($hasDb) {
    if ($script:GuiState.backupBeforeDelete) {
      $backupNote = '文件会话 → 隔离区；库内会话 → 删除前自动整库备份到：' + [Environment]::NewLine + $script:GuiState.backupRoot + '\<时间戳>'
    } else {
      # 关闭备份时不再出现任何备份提示，只说明去向
      $backupNote = '文件会话 → 隔离区；库内会话 → 直接删除。'
    }
  }
  $confirm = [System.Windows.MessageBox]::Show(
    ('将清理 ' + $script:Selected.Count + ' 项（' + (Format-Size $bytes) + '）。' + [Environment]::NewLine +
     $backupNote + [Environment]::NewLine + [Environment]::NewLine + '继续？'),
    '确认清理', 'YesNo', 'Warning', 'No')
  if ($confirm -ne 'Yes') { return }
  $selFile = Join-Path $WorkDir 'selection.json'
  $sel = @{
    version = 1
    createdAt = (Get-Date).ToString('o')
    # 带上当前筛选状态：二次扫描要按同样口径，否则日志/缓存、子代理等条目会被过滤掉
    options = @{
      all = $true
      includeAux = [bool]$ChkAux.IsChecked
      includeSubagents = [bool]$ChkSubagents.IsChecked
      includeIndexed = [bool]$ChkIndexed.IsChecked
      force = [bool]$ChkForce.IsChecked
    }
    ids = @($script:Selected.Keys)
  }
  $selJson = $sel | ConvertTo-Json -Depth 5
  try {
    [IO.File]::WriteAllText($selFile, $selJson, (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    [System.Windows.MessageBox]::Show(('写入选择文件失败: ' + $_.Exception.Message), '错误', 'OK', 'Error') | Out-Null
    return
  }
  try {
    $out = Invoke-Asc ('clean --selection "' + $selFile + '" --json --apply --yes', 900)
    $cleanResult = $out | ConvertFrom-Json
    Log-Line ('已隔离 ' + $cleanResult.quarantined + ' 个会话文件（' + (Format-Size $cleanResult.quarantinedBytes) + '）')
    Log-Line ('已删除 ' + $cleanResult.dbDeleted + ' 个库内会话')
    foreach ($b in $cleanResult.backups) { Log-Line ('  整库备份: ' + $b) }
    # 客户端索引同步结果：正文清理后应用内会话列表是否也已同步
    $indexNote = ''
    $syncOk = @()
    $syncFail = @()
    foreach ($ix in @($cleanResult.indexSync)) {
      if (-not $ix) { continue }
      if ($ix.error) {
        $syncFail += ([string]$ix.label + ': ' + [string]$ix.error)
        Log-Line ('  ⚠ ' + $ix.label + ' 索引同步失败: ' + $ix.error)
      } elseif ([int]$ix.purged -gt 0) {
        $syncOk += ([string]$ix.label + ' ' + [int]$ix.purged + ' 条')
        Log-Line ('  ✓ ' + $ix.label + ' 索引已同步清理 ' + [int]$ix.purged + ' 条')
      }
    }
    if ($syncOk.Count -gt 0) {
      $indexNote = [Environment]::NewLine + '客户端会话列表已同步清理：' + ($syncOk -join '、')
    }
    if ($syncFail.Count -gt 0) {
      $indexNote = $indexNote + [Environment]::NewLine + '⚠ 以下索引未能同步（正文已清理，应用内可能残留空条目）：' + [Environment]::NewLine + ($syncFail -join [Environment]::NewLine)
    }
    Log-Line '清理完成。'
    # 占用提示：目录里个别文件被应用持有（如 WorkBuddy 正在写日志）时，
    # 其余文件已照常清理，不能报「清理失败」，只需明确告知残留
    $busyNote = ''
    $lockedFiles = 0
    if ($cleanResult.lockedFiles) { $lockedFiles = [int]$cleanResult.lockedFiles }
    $busySkipped = @($cleanResult.skippedBusy)
    if ($lockedFiles -gt 0 -or $busySkipped.Count -gt 0) {
      $busyLines = @()
      if ($lockedFiles -gt 0) {
        $busyLines += ('有 ' + $lockedFiles + ' 个文件正被其他程序占用，本次未清理')
      }
      foreach ($b in $busySkipped) {
        if (-not $b) { continue }
        $busyLines += ('已跳过（被占用）：' + [string]$b.primary)
      }
      $busyLines += '建议完全退出对应应用（如 WorkBuddy / TRAE）后点「扫描」再清理一次。'
      foreach ($bl in $busyLines) { Log-Line ('  ⚠ ' + $bl) }
      $busyNote = [Environment]::NewLine + [Environment]::NewLine + '注意（部分未清理）：' + [Environment]::NewLine + ($busyLines -join [Environment]::NewLine)
    }
    $doneMsg = '清理完成。' + $indexNote + $busyNote
    if ($cleanResult.backups.Count -gt 0) {
      $doneMsg = $doneMsg + [Environment]::NewLine + '数据库备份位置：' + [Environment]::NewLine + ($cleanResult.backups -join [Environment]::NewLine)
    }
    [System.Windows.MessageBox]::Show($doneMsg, '完成') | Out-Null
    Invoke-Scan
  } catch {
    Log-Line ('清理失败: ' + $_.Exception.Message)
    Flush-UI
    [System.Windows.MessageBox]::Show(('清理失败: ' + $_.Exception.Message), '错误', 'OK', 'Error') | Out-Null
  }
}

function Invoke-RestoreLast {
  $restoredSomething = $false
  try {
    $fileOut = Invoke-Asc 'restore --last'
    if ($fileOut.Trim()) { Log-Line $fileOut; $restoredSomething = $true }
  } catch {
    Log-Line ('文件批次恢复失败: ' + $_.Exception.Message)
    Flush-UI
  }
  try {
    $dbOut = Invoke-Asc 'restore-db --last'
    if ($dbOut.Trim()) { Log-Line $dbOut }
    else { Log-Line '数据库备份与主库一致，没有需要恢复的会话。' }
  } catch {
    Log-Line ('数据库恢复失败: ' + $_.Exception.Message)
    Flush-UI
  }
  if ($restoredSomething) { Invoke-Scan }
  Flush-UI
}

function Invoke-Doctor {
  try {
    $json = Invoke-Asc 'doctor --json'
    $d = $json | ConvertFrom-Json
    $exists = @($d.roots | Where-Object { $_.exists }).Count
    Log-Line ('健康检查：Node ' + $d.node + ' · 平台 ' + $d.platform + ' · 磁盘可用 ' + (Format-Size $d.freeBytes) + ' · 来源根 ' + $exists + '/' + $d.roots.Count)
  } catch {
    Log-Line ('健康检查失败: ' + $_.Exception.Message)
    Flush-UI
  }
}

function Invoke-Purge {
  $confirm = [System.Windows.MessageBox]::Show('将永久删除 30 天前的隔离批次（不可恢复）。继续？', '清空隔离区', 'YesNo', 'Warning', 'No')
  if ($confirm -ne 'Yes') { return }
  try {
    $out = Invoke-Asc 'purge --older-than 30 --apply --yes'
    Log-Line $out
  } catch {
    Log-Line ('清空失败: ' + $_.Exception.Message)
    Flush-UI
  }
}

# 整库清空加密会话库（Trae 新版 database.db）——不可恢复，必须输入确认词
function Invoke-PurgeEncrypted {
  $list = ''
  try { $list = Invoke-Asc 'purge-encrypted-db --list' } catch {
    Log-Line ('读取加密库失败: ' + $_.Exception.Message)
    Flush-UI
    return
  }
  if ($list -match '没有发现加密会话库') {
    [System.Windows.MessageBox]::Show('没有发现加密会话库。', '清空加密库', 'OK', 'Information') | Out-Null
    return
  }
  Log-Line $list

  # 删除前备份关闭时，必须让用户看到"这次真的没有退路"
  $backupOff = ($script:GuiState.backupBeforeDelete -ne $true)
  $backupWarn = @()
  if ($backupOff) {
    $backupWarn = @(
      '',
      '⚠⚠ 注意：「删除前备份」当前是【关闭】状态 ⚠⚠',
      '  · 本次删除不会生成任何备份',
      '  · 删除后无法通过任何方式还原（含本工具的备份）',
      '  · 如需保留退路：取消 → 打开「设置」勾选「删除前备份」→ 重新操作'
    )
  }

  # 第一道：强警告（默认按钮是「否」）
  $warn = @(
    '⚠⚠ 危险操作：整库清空加密会话库 ⚠⚠',
    '',
    '即将删除的库：',
    ($list -replace "`r?`n.*清空命令.*", ''),
    '',
    '为什么只能整库删除：',
    '  · 该库已加密（非 SQLite），外部无法解析出单个会话',
    '  · 无法像 ZCode 那样按会话勾选删除',
    '',
    '后果：',
    '  · 该库里【所有】会话历史将一次性全部丢失',
    '  · 【TRAE 宝（我的助理）的全部对话也在同一个库里，会被一起清空】',
    '  · 删除后无法在 Trae 里找回，也无法用本工具的「恢复最近清理」还原对话',
    '  · 备份仅保存加密库文件本身（可用文件替换还原，但本工具不能按会话恢复）'
  ) + $backupWarn + @(
    '',
    '建议：先在 Trae / TRAE 宝 界面里删除不需要的单个会话；确实要清空全部历史时再继续。',
    '',
    '是否继续？'
  )
  $warn = $warn -join [Environment]::NewLine
  $answer = [System.Windows.MessageBox]::Show($warn, '清空加密库 · 危险', 'YesNo', 'Warning', 'No')
  if ($answer -ne 'Yes') { Log-Line '已取消整库清空。'; Flush-UI; return }

  # 第二道：必须输入确认词（对话框提供「复制」按钮，避免手输打错）
  $typed = Show-InputDialog '请输入 DELETE-ENCRYPTED-DB 以确认整库删除（不可恢复）' '确认整库删除' 'DELETE-ENCRYPTED-DB'
  # 严格门控：显式转字符串 + 区分大小写 + 拒绝空值/空串。
  # 不能用 `$typed -ne $null` 之类宽松判断——PowerShell 里空数组/空串的比较容易
  # 落到"假"，从而让取消路径误继续（整库删除不可恢复，这里必须按最保守方式写）。
  $typedText = ''
  if ($typed -is [string]) { $typedText = $typed.Trim() }
  elseif ($null -ne $typed) { $typedText = ([string]$typed).Trim() }
  if ($typedText -cne 'DELETE-ENCRYPTED-DB') {
    if ($typedText) {
      [System.Windows.MessageBox]::Show('确认词不匹配，已取消。', '清空加密库', 'OK', 'Information') | Out-Null
      Log-Line '确认词不匹配，已取消整库清空。'
    } else {
      Log-Line '已取消整库清空。'
    }
    Flush-UI
    return
  }

  try {
    # 执行前再记一次"即将删除"的清单，便于事后追溯（失败时也能看到目标）
    foreach ($line in ($list -split "`r?`n")) {
      if ($line -match '加密会话库') { Log-Line ('即将整库删除: ' + $line.Trim()) }
    }
    $out = Invoke-Asc 'purge-encrypted-db --apply --confirm DELETE-ENCRYPTED-DB'
    Log-Line $out
    [System.Windows.MessageBox]::Show('加密会话库已整库删除。', '完成') | Out-Null
    Invoke-Scan
  } catch {
    Log-Line ('整库清空失败: ' + $_.Exception.Message)
    Flush-UI
    [System.Windows.MessageBox]::Show(('整库清空失败: ' + $_.Exception.Message), '错误', 'OK', 'Error') | Out-Null
  }
}

# 简易文本输入框（WPF 没有内置 InputBox）
# copyText 非空时，输入框右侧出现「复制」按钮：一键把确认词复制到剪贴板。
# 刻意不自动填入输入框——粘贴仍需用户主动操作，保留"手动确认"这一道门控的语义。
function Show-InputDialog([string]$prompt, [string]$title, [string]$copyText = '') {
  [xml]$ix = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="$(Escape-XmlText $title)" Height="218" Width="520" WindowStartupLocation="CenterOwner" ResizeMode="NoResize" Background="#FFF7F7">
  <StackPanel Margin="16">
    <TextBlock Text="$(Escape-XmlText $prompt)" TextWrapping="Wrap" Foreground="#B91C1C" FontWeight="Bold"/>
    <DockPanel Margin="0,12,0,0">
      <Button x:Name="BtnCopy" DockPanel.Dock="Right" Content="复制" Width="64" Height="26" Margin="6,0,0,0"
              ToolTip="把确认词复制到剪贴板，再在左侧输入框按 Ctrl+V 粘贴"/>
      <TextBox x:Name="TxtInput" Padding="6,4" FontFamily="Consolas"/>
    </DockPanel>
    <TextBlock x:Name="TxtHint" Foreground="#6B7280" FontSize="11" Margin="0,4,0,0"/>
    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,12,0,0">
      <Button x:Name="BtnOk" Content="确定" Width="80" Height="28" Margin="0,0,8,0" IsDefault="True"/>
      <Button x:Name="BtnCancel" Content="取消" Width="80" Height="28" IsCancel="True"/>
    </StackPanel>
  </StackPanel>
</Window>
"@
  $w = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $ix))
  $txt = $w.FindName('TxtInput')
  $hint = $w.FindName('TxtHint')
  # 结果显式初始化：绝不让上一次调用的残留值通过门控
  $script:InputResult = $null
  $script:InputCanceled = $false
  $w.FindName('BtnOk').Add_Click({
    $script:InputResult = [string]$txt.Text
    $w.DialogResult = $true
  }) | Out-Null
  $w.FindName('BtnCancel').Add_Click({
    $script:InputCanceled = $true
    $w.DialogResult = $false
  }) | Out-Null
  # 一键复制：确认词手输容易打错（连字符/输入法），复制后用户 Ctrl+V 即可。
  # WPF 剪贴板要求 STA（WPF 主线程已是）；被其他程序短暂占用时重试几次。
  if ($copyText) {
    $w.FindName('BtnCopy').Add_Click({
      $done = $false
      for ($i = 0; $i -lt 5 -and -not $done; $i++) {
        try { [System.Windows.Clipboard]::SetText([string]$copyText); $done = $true }
        catch { Start-Sleep -Milliseconds 60 }
      }
      if ($done) {
        $hint.Text = '已复制到剪贴板：在左侧输入框按 Ctrl+V 粘贴'
        $hint.Foreground = [System.Windows.Media.Brushes]::SeaGreen
        $txt.Focus() | Out-Null
      } else {
        $hint.Text = '复制失败（剪贴板被其他程序占用），请手动输入'
      }
      Flush-UI
    }) | Out-Null
    $w.FindName('BtnCopy').Add_Loaded({ param($s, $e) $s.ToolTip = ('复制确认词：' + $copyText) }) | Out-Null
  } else {
    $w.FindName('BtnCopy').Visibility = 'Collapsed'
  }
  $w.Owner = $Window
  $ok = $w.ShowDialog()
  # 只有"明确点了确定"才返回文本；取消/关闭一律返回 $null。
  # $ok 是 Nullable[bool]：用 -eq $true 判定，避免 $null 被当成成功。
  if (($ok -eq $true) -and ($script:InputCanceled -ne $true)) {
    return [string]$script:InputResult
  }
  return $null
}

# 「查看日志」独立窗口：左栏摘要列表（一条日志一行，时间+动作+结果），右栏详情
# （选中条目的完整明细：涉及条目、路径、备份位置）。数据来自引擎 log --json。
function Invoke-ShowLogWindow {
  $xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="运行日志 - Agent Session Cleaner" Height="640" Width="920"
        WindowStartupLocation="CenterOwner" Background="#F8F9FA">
  <DockPanel Margin="10">
    <StackPanel DockPanel.Dock="Top" Orientation="Horizontal" Margin="0,0,0,8">
      <Button x:Name="BtnLogRefresh" Content="刷新" Width="70" Height="30" Margin="0,0,8,0"/>
      <Button x:Name="BtnLogDir" Content="打开日志目录" Width="110" Height="30"/>
    </StackPanel>
    <Grid>
      <Grid.ColumnDefinitions>
        <ColumnDefinition Width="5*"/>
        <ColumnDefinition Width="8"/>
        <ColumnDefinition Width="4*"/>
      </Grid.ColumnDefinitions>
      <ListBox x:Name="LogList" Grid.Column="0" Background="White" BorderBrush="#D5DAE2" BorderThickness="1"
               ScrollViewer.HorizontalScrollBarVisibility="Disabled"/>
      <TextBox x:Name="LogDetail" Grid.Column="2" IsReadOnly="True" Background="#11151B" Foreground="#D7DEE8"
               FontFamily="Consolas" FontSize="12" VerticalScrollBarVisibility="Auto"
               HorizontalScrollBarVisibility="Disabled" TextWrapping="Wrap" Padding="8"
               BorderBrush="#D5DAE2" BorderThickness="1"/>
    </Grid>
  </DockPanel>
</Window>
'@
  # [xml] 转换必须有：XmlNodeReader 只接受 XmlNode（隔离库窗口打不开的同类根因）
  $w = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$xaml)))
  $w.Owner = $Window
  $list = $w.FindName('LogList')
  $detail = $w.FindName('LogDetail')
  # 记录存共享哈希：reload 在 scriptblock 子作用域里赋值局部变量写不回父作用域，
  # SelectionChanged 读不到（哈希是引用类型，改键全局可见——与 $script:GuiState 同理）
  $logState = @{ records = @() }
  function Get-LogActionName($rec) {
    switch ([string]$rec.action) {
      'clean' { return '清理' }
      'restore' { return '恢复' }
      'restore-db' { return '库内恢复' }
      'purge' { return '清空隔离区' }
      'purge-encrypted-db' { return '清空加密库' }
      default { return [string]$rec.action }
    }
  }
  function New-LogSummaryItem($rec) {
    $t = [string]$rec.time
    try { $t = [datetime]::Parse($t).ToLocalTime().ToString('MM-dd HH:mm') } catch { }
    $sub = ''
    if ([string]$rec.action -eq 'clean') {
      $modeText = '隔离区'
      if ([string]$rec.mode -eq 'permanent') { $modeText = '永久删除' }
      elseif ([string]$rec.mode -eq 'trash') { $modeText = '回收站' }
      $sub = $modeText + ' · 文件 ' + [int]$rec.quarantined + ' 个 · 库内 ' + [int]$rec.dbDeleted + ' 个'
      if ($rec.quarantinedBytes) { $sub += ' · ' + (Format-Size ([long]$rec.quarantinedBytes)) }
    } elseif ([string]$rec.action -eq 'restore') {
      $sub = '成功 ' + [int]$rec.restored + ' · 跳过 ' + [int]$rec.skipped
    } elseif ([string]$rec.action -eq 'restore-db') {
      $sub = '恢复 ' + [int]$rec.restored + ' 个库内会话'
    } elseif ([string]$rec.action -eq 'purge') {
      $sub = '删除 ' + [int]$rec.removed + ' 个批次 · 释放 ' + (Format-Size ([long]$rec.bytes))
    } elseif ([string]$rec.action -eq 'purge-encrypted-db') {
      $sub = '删除 ' + [int]$rec.removed + ' 个加密库'
    }
    $panel = New-Object System.Windows.Controls.StackPanel
    $panel.Margin = '2,4,2,4'
    $l1 = New-Object System.Windows.Controls.TextBlock
    $l1.Text = $t + '   ' + (Get-LogActionName $rec)
    $l1.FontWeight = 'Bold'
    $l2 = New-Object System.Windows.Controls.TextBlock
    $l2.Text = $sub
    $l2.FontSize = 11
    $l2.Foreground = $ViewIdleFg
    $l2.TextTrimming = 'CharacterEllipsis'
    $panel.Children.Add($l1) | Out-Null
    $panel.Children.Add($l2) | Out-Null
    return $panel
  }
  function Format-LogItemLine($it) {
    $title = [string]$it.title
    if (-not $title) { $title = [System.IO.Path]::GetFileName(([string]$it.path).TrimEnd('\')) }
    $sz = ''
    if ($it.sizeBytes) { $sz = '（' + (Format-Size ([long]$it.sizeBytes)) + '）' }
    return ' · ' + $title + $sz + [Environment]::NewLine + '   ' + [string]$it.path
  }
  function Format-LogDetail($rec) {
    $t = [string]$rec.time
    try { $t = [datetime]::Parse($t).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') } catch { }
    $lines = @('时间：' + $t, '动作：' + (Get-LogActionName $rec))
    if ([string]$rec.action -eq 'clean') {
      $modeText = '隔离区'
      if ([string]$rec.mode -eq 'permanent') { $modeText = '永久删除' }
      elseif ([string]$rec.mode -eq 'trash') { $modeText = '回收站' }
      $lines += '方式：' + $modeText
      if ($rec.batch) { $lines += '批次：' + [string]$rec.batch }
    } elseif ([string]$rec.action -eq 'restore') {
      if ($rec.batch) { $lines += '批次：' + [string]$rec.batch }
    }
    # 涉及条目：文件会话与库内会话分组，title 为空回退到路径末段
    $items = @($rec.items)
    $fileItems = @($items | Where-Object { [string]$_.kind -ne 'db-session' })
    $dbItems = @($items | Where-Object { [string]$_.kind -eq 'db-session' })
    if ($fileItems.Count -gt 0) {
      $lines += ''
      $lines += '文件条目 ' + $fileItems.Count + ' 个：'
      foreach ($it in $fileItems) { $lines += (Format-LogItemLine $it) }
    }
    if ($dbItems.Count -gt 0) {
      $lines += ''
      $lines += '库内会话 ' + $dbItems.Count + ' 个：'
      foreach ($it in $dbItems) { $lines += (Format-LogItemLine $it) }
    }
    if (@($rec.backups).Count -gt 0) {
      $lines += ''
      $lines += '备份：'
      foreach ($b in @($rec.backups)) { $lines += ' ' + [string]$b }
    }
    if ([string]$rec.action -eq 'purge') {
      $lines += ''
      foreach ($b in @($rec.batches)) { $lines += '批次：' + [string]$b }
    }
    if ([string]$rec.action -eq 'purge-encrypted-db') {
      $lines += ''
      foreach ($f in @($rec.files)) { $lines += '已删除：' + [string]$f }
    }
    return ($lines -join [Environment]::NewLine)
  }
  $reload = {
    try {
      $resp = (Invoke-Asc 'log --json --limit 50') | ConvertFrom-Json
      # 显式按时间降序（最新在最上）：不依赖引擎返回顺序；[datetime] 解析 ISO 串后
      # 按本地时间比较。排序键逐条 try/catch：个别记录 time 缺失/损坏时落到
      # MinValue（排最后），不能让一条坏记录把整个日志弹窗炸成「读取日志失败」
      $logState.records = @($resp.entries) | Sort-Object {
        $t = [datetime]::MinValue
        try { $t = [datetime]::Parse([string]$_.time) } catch { }
        $t
      } -Descending
      $list.Items.Clear()
      foreach ($rec in $logState.records) { $list.Items.Add((New-LogSummaryItem $rec)) | Out-Null }
      if ($list.Items.Count -gt 0) { $list.SelectedIndex = 0 }
      else { $detail.Text = '还没有运行日志。每次删除/恢复会话后会自动记录；开关在「设置 → 运行日志」。' }
    } catch {
      $detail.Text = '读取日志失败: ' + $_.Exception.Message
    }
  }
  $list.Add_SelectionChanged({
    $i = $list.SelectedIndex
    $recs = $logState.records
    if ($i -ge 0 -and $i -lt @($recs).Count) { $detail.Text = Format-LogDetail $recs[$i] }
  })
  & $reload
  $w.FindName('BtnLogRefresh').Add_Click({ & $reload })
  $w.FindName('BtnLogDir').Add_Click({
    try { $null = Invoke-Asc 'log --open' } catch {
      Log-Line ('打开日志目录失败: ' + $_.Exception.Message); Flush-UI
    }
  })
  $null = $w.ShowDialog()
}

# 设置对话框里的备份提示文本（元素引用由对话框函数写入 $script:Dsx）
function Set-BackupHintText([bool]$enabled) {
  if ($script:Dsx -and $script:Dsx.txtBackupHint) {
    if ($enabled) { $script:Dsx.txtBackupHint.Text = '' }
    else { $script:Dsx.txtBackupHint.Text = '⚠ 已关闭：删除库内会话后无法恢复（文件会话仍会进隔离区，可恢复）' }
  }
}

# 把设置里的「运行日志」开关同步到界面（启动时调用一次；先赋值后挂事件，避免反向写回）
function Load-SettingsIntoUi {
  try {
    $s = Invoke-Asc 'settings --json' | ConvertFrom-Json
    $script:ActivityLog = [bool]$s.activityLog
    $script:GuiState.backupBeforeDelete = [bool]$s.backupBeforeDelete
    $script:GuiState.backupRoot = [string]$s.backupRoot
    Apply-AgentView ([string]$s.agentView)
  } catch {
    Log-Line ('读取设置失败（默认开启运行日志）: ' + $_.Exception.Message)
    $script:ActivityLog = $true
  }
}

function Escape-XmlText([string]$value) {
  if (-not $value) { return '' }
  return $value.Replace('&', '&amp;').Replace('<', '&lt;').Replace('>', '&gt;').Replace('"', '&quot;')
}

# 「设置」对话框：运行日志开关 + 日志保存路径（默认在 EXE 所在目录的 logs\）
# 「隔离库」独立窗口：合并恢复最近清理 + 清空30天前隔离

# 收集隔离库窗口中的勾选，按条目所属批次分组：@{ batchId = @(itemIds...) }。
# 树为两层：批次节点（Tag=batchId）→ 条目节点（Tag=itemId）；树已按当前标签过滤，
# 「全选」因此天然只作用于当前视图的工具。条目 id 只在其所属批次内有效，跨批次
# 勾选必须逐批调用引擎，不能写死 batches[0]。
function Get-VaultCheckedGroups($tree) {
  $byBatch = @{}
  foreach ($TI in $tree.Items) {
    $bid = [string]$TI.Tag
    if (-not $bid) { continue }
    foreach ($child in $TI.Items) {
      $hdr = $child.Header
      if ($hdr -is [System.Windows.Controls.StackPanel]) {
        foreach ($el in $hdr.Children) {
          if ($el -is [System.Windows.Controls.CheckBox] -and $el.IsChecked) {
            $cid = [string]$child.Tag
            if (-not $cid) { continue }
            if (-not $byBatch.ContainsKey($bid)) { $byBatch[$bid] = @() }
            $byBatch[$bid] += $cid
          }
        }
      }
    }
  }
  return $byBatch
}

# 批量勾选/取消隔离库当前视图的全部条目复选框（「全选 / 取消全选」按钮共用）
function Set-VaultChecks($tree, $state) {
  foreach ($TI in $tree.Items) {
    foreach ($child in $TI.Items) {
      $hdr = $child.Header
      if ($hdr -is [System.Windows.Controls.StackPanel]) {
        foreach ($el in $hdr.Children) {
          if ($el -is [System.Windows.Controls.CheckBox]) { $el.IsChecked = $state }
        }
      }
    }
  }
}

function Invoke-ShowQuarantineVault {
  try { $vaultData = Invoke-Asc 'quarantine-vault' | ConvertFrom-Json } catch {
    Log-Line ('隔离库数据加载失败: ' + $_.Exception.Message); Flush-UI
    [System.Windows.MessageBox]::Show(('加载隔离库失败: ' + $_.Exception.Message), '错误', 'OK', 'Error') | Out-Null
    return
  }
  $xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="隔离库" Height="640" Width="820" WindowStartupLocation="CenterOwner" Background="#F8F9FA">
  <DockPanel Margin="10">
    <StackPanel DockPanel.Dock="Top" Orientation="Horizontal" Margin="0,0,0,8">
      <Button x:Name="BtnRestoreSel" Content="恢复选中" Width="90" Height="30" Margin="0,0,8,0"/>
      <Button x:Name="BtnPurgeSel" Content="永久删除选中" Width="110" Height="30" Margin="0,0,8,0" Background="#FFF4F4" Foreground="#B91C1C"/>
    </StackPanel>
    <ScrollViewer DockPanel.Dock="Top" HorizontalScrollBarVisibility="Auto" VerticalScrollBarVisibility="Hidden"
                  Background="#FFFFFF" BorderBrush="#D5DAE2" BorderThickness="0,0,0,1" Margin="0,0,0,8">
      <StackPanel x:Name="VaultTabPanel" Orientation="Horizontal"/>
    </ScrollViewer>
    <StackPanel x:Name="VaultTitleBar" DockPanel.Dock="Top" Orientation="Horizontal" Margin="0,0,0,6"/>
    <TreeView x:Name="VaultTree" Margin="0,0,0,8"/>
  </DockPanel>
</Window>
'@
  # [xml] 转换必须有：XmlNodeReader 构造器只接受 XmlNode，裸字符串直接抛异常，
  # 且本异常在上方 try/catch 之外 → 窗口永不出现（点击「隔离库」无反应的根因）
  $w = [System.Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader ([xml]$xaml)))
  $w.Owner = $Window
  $tree = $w.FindName('VaultTree')
  $tabPanel = $w.FindName('VaultTabPanel')
  # 按 Agent 工具聚合：agent → { label, batchId → { short, mode, items } }；
  # 同时保留「全部」视图的批次聚合（同一批次混多个工具的条目时原样展示）。
  $byAgent = @{}
  $allBatches = @{}
  foreach ($batch in $vaultData.batches) {
    $bid = [string]$batch.batchId
    $allBatches[$bid] = @{
      short = $bid.Substring(0, [Math]::Min(20, $bid.Length))
      mode = [string]$batch.mode
      items = @($batch.items)
    }
    foreach ($item in $batch.items) {
      $ag = [string]$item.agent
      if (-not $ag) { $ag = 'other' }
      $agLabel = [string]$item.agentLabel
      if (-not $agLabel) { $agLabel = '其他' }
      if (-not $byAgent.ContainsKey($ag)) { $byAgent[$ag] = @{ label = $agLabel; batches = @{} } }
      if (-not $byAgent[$ag].batches.ContainsKey($bid)) {
        $byAgent[$ag].batches[$bid] = @{
          short = $bid.Substring(0, [Math]::Min(20, $bid.Length))
          mode = [string]$batch.mode
          items = @()
        }
      }
      $byAgent[$ag].batches[$bid].items += $item
    }
  }
  # ---- 分段式标签栏：与主窗口 Agent 标签同一套模板与配色（$TabTemplate 系列）----
  # 树只渲染当前标签的工具（两层：批次 → 条目）；「全选」作用于当前视图，
  # 选中某个工具时即该工具的全选，文案随之变化。
  function New-VaultTab([string]$id, [string]$label, [int]$count, [bool]$isActive, [string]$iconId) {
    $btn = New-Object System.Windows.Controls.Button
    if ($isActive) { $btn.Template = $TabActiveTemplate } else { $btn.Template = $TabTemplate }
    $btn.Tag = $id
    $btn.Padding = '10,6,10,7'
    $btn.BorderThickness = '0,0,0,2'
    $btn.Cursor = [System.Windows.Input.Cursors]::Hand
    if ($isActive) { $btn.Background = $ViewActiveBg; $btn.BorderBrush = $ViewAccent; $btn.Foreground = $ViewActiveFg }
    else { $btn.Background = [System.Windows.Media.Brushes]::Transparent; $btn.BorderBrush = [System.Windows.Media.Brushes]::Transparent; $btn.Foreground = $ViewIdleFg }
    $panel = New-Object System.Windows.Controls.StackPanel
    $panel.Orientation = 'Horizontal'
    $img = Get-AgentIconImage $iconId 16
    if ($img) { $img.Margin = '0,0,6,0'; $img.VerticalAlignment = 'Center'; $panel.Children.Add($img) | Out-Null }
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = $label
    $tb.VerticalAlignment = 'Center'
    $panel.Children.Add($tb) | Out-Null
    $btn.Content = $panel
    $btn.SetValue([System.Windows.Automation.AutomationProperties]::NameProperty, "$label · $count 项")
    if ($id -ne 'all') { $btn.ToolTip = "$label · $count 项（切到该工具后「全选」只勾选它的条目）" }
    return $btn
  }
  $vaultFilter = 'all'
  $titleBar = $w.FindName('VaultTitleBar')
  $rebuildTabs = {
    $tabPanel.Children.Clear()
    $total = 0
    foreach ($ag in @($byAgent.Keys)) {
      foreach ($bid in @($byAgent[$ag].batches.Keys)) { $total += $byAgent[$ag].batches[$bid].items.Count }
    }
    # 「全部」+ 各工具 tab；绑定放在重建内部——$tabButtons 每次 Clear 后重建，
    # 在外层绑定会在空集合上调用方法。切标签：赋值必须在 handler 自身作用域内
    # （scriptblock 以 & 调用时开子作用域，内部赋值回不到父作用域，PS 动态作用域限制）。
    $bAll = New-VaultTab 'all' '全部' $total ($vaultFilter -eq 'all') ''
    $bAll.Add_Click({
      $vaultFilter = 'all'
      & $rebuildTabs
      & $rebuildTitleBar
      & $rebuildTree
    })
    $tabPanel.Children.Add($bAll) | Out-Null
    foreach ($ag in @($byAgent.Keys | Sort-Object { $byAgent[$_].label })) {
      $info = $byAgent[$ag]
      $cnt = 0
      foreach ($bid in @($info.batches.Keys)) { $cnt += $info.batches[$bid].items.Count }
      $b = New-VaultTab $ag ([string]$info.label) $cnt ($vaultFilter -eq $ag) $ag
      $b.Add_Click({
        $vaultFilter = [string]$this.Tag
        & $rebuildTabs
        & $rebuildTitleBar
        & $rebuildTree
      })
      $tabPanel.Children.Add($b) | Out-Null
    }
  }
  $rebuildTree = {
    $tree.Items.Clear()
    if ($vaultFilter -eq 'all') { $batches = $allBatches } else { $batches = $byAgent[$vaultFilter].batches }
    foreach ($bid in @($batches.Keys | Sort-Object)) {
      $grp = $batches[$bid]
      $batchNode = New-Object System.Windows.Controls.TreeViewItem
      # 批次 id 挂在节点 Tag 上：恢复/删除时按条目所属批次调用，不能写死 batches[0]
      $batchNode.Tag = $bid
      $batchNode.Header = '📦 ' + $grp.short + '  (' + $grp.items.Count + ' 项 · ' + $grp.mode + ')'
      $batchNode.IsExpanded = $true
      foreach ($item in $grp.items) {
        $itemNode = New-Object System.Windows.Controls.TreeViewItem
        $sp = New-Object System.Windows.Controls.StackPanel
        $sp.Orientation = 'Horizontal'
        $cb = New-Object System.Windows.Controls.CheckBox
        $cb.VerticalAlignment = 'Center'; $cb.Margin = '0,0,6,0'
        $sp.Children.Add($cb) | Out-Null
        # aux 条目没有 title：回退显示原始来源路径，否则行内只剩体积、看不出是什么
        # （已恢复的条目由引擎过滤，不会出现在这里）
        $title = [string]$item.title
        if (-not $title -and $item.paths -and @($item.paths).Count -gt 0) { $title = [string]$item.paths[0].from }
        $tb = New-Object System.Windows.Controls.TextBlock
        $tb.Text = $title + '  ·  ' + [math]::Round($item.sizeBytes / 1KB) + ' KB'
        $tb.VerticalAlignment = 'Center'
        $sp.Children.Add($tb) | Out-Null
        $itemNode.Header = $sp
        # 条目 id 挂 Tag：收集勾选时读 $child.Tag
        $itemNode.Tag = [string]$item.id
        $batchNode.Items.Add($itemNode) | Out-Null
      }
      $tree.Items.Add($batchNode) | Out-Null
    }
  }
  # 标题行：当前视图的工具名 + 条目数 + 「全选」复选框（与主窗口 Agent 标题行同模式）。
  # 树已按标签过滤 → 复选框勾选/取消即当前工具（或全部视图）的每 Agent 全选；
  # 切换标签时重建，复选框回到未勾选状态（树的勾选也随重建清空，两边一致）。
  $rebuildTitleBar = {
    $titleBar.Children.Clear()
    $iconId = $vaultFilter
    if ($iconId -eq 'all') { $iconId = '' }
    $icon = Get-AgentIconImage $iconId 16
    if ($icon) { $icon.Margin = '2,0,6,0'; $icon.VerticalAlignment = 'Center'; $titleBar.Children.Add($icon) | Out-Null }
    $label = '全部 Agent'
    if ($vaultFilter -ne 'all') { $label = [string]$byAgent[$vaultFilter].label }
    $cnt = 0
    if ($vaultFilter -eq 'all') {
      foreach ($ag in @($byAgent.Keys)) {
        foreach ($bid in @($byAgent[$ag].batches.Keys)) { $cnt += $byAgent[$ag].batches[$bid].items.Count }
      }
    } else {
      foreach ($bid in @($byAgent[$vaultFilter].batches.Keys)) { $cnt += $byAgent[$vaultFilter].batches[$bid].items.Count }
    }
    $tb = New-Object System.Windows.Controls.TextBlock
    $tb.Text = $label + '   （' + $cnt + ' 项）'
    $tb.VerticalAlignment = 'Center'
    $titleBar.Children.Add($tb) | Out-Null
    $selAll = New-Object System.Windows.Controls.CheckBox
    $selAll.Content = '全选'
    $selAll.Margin = '14,0,0,0'
    $selAll.VerticalAlignment = 'Center'
    $selAll.FontSize = 11
    $selAll.Foreground = $ViewIdleFg
    if ($vaultFilter -eq 'all') { $selAll.ToolTip = '一键勾选/取消当前视图下所有 Agent 的条目' }
    else { $selAll.ToolTip = '一键勾选/取消 ' + $label + ' 的全部条目' }
    $selAll.Add_Checked({ Set-VaultChecks $tree $true })
    $selAll.Add_Unchecked({ Set-VaultChecks $tree $false })
    $titleBar.Children.Add($selAll) | Out-Null
  }
  # 初始渲染：标签栏 + 标题行 + 当前视图（全部）的树
  & $rebuildTabs
  & $rebuildTitleBar
  & $rebuildTree
  # 恢复选中：按条目所属批次分组调用引擎；解析真实结果反馈（可能部分跳过，
  # 如「原路径已存在，拒绝覆盖」）；完成后关窗（下次打开即最新数据）
  $btnRestore = $w.FindName('BtnRestoreSel')
  $btnRestore.Add_Click({
    $byBatch = Get-VaultCheckedGroups $tree
    if ($byBatch.Count -eq 0) { return }
    $okN = 0; $skipN = 0; $firstSkip = ''
    try {
      foreach ($bid in @($byBatch.Keys)) {
        $resp = (Invoke-Asc ('quarantine-restore-items --batch "' + $bid + '" --items "' + ($byBatch[$bid] -join ',') + '"')) | ConvertFrom-Json
        $okN += [int]$resp.restored
        foreach ($r in @($resp.results)) {
          if (-not $r.restored) {
            $skipN++
            if (-not $firstSkip) { $firstSkip = [string]$r.error }
          }
        }
      }
      $msg = '隔离库恢复：成功 ' + $okN + ' · 跳过 ' + $skipN
      if ($firstSkip) { $msg += [Environment]::NewLine + '（' + $firstSkip + '）' }
      Log-Line $msg; Flush-UI
      $w.Close()
    } catch { Log-Line ('恢复失败: ' + $_.Exception.Message); Flush-UI }
  })
  # 永久删除选中：同上按批次分组，二次确认，反馈真实删除数
  $btnPurge = $w.FindName('BtnPurgeSel')
  $btnPurge.Add_Click({
    $result = [System.Windows.MessageBox]::Show('永久删除选中条目？不可恢复。', '确认', 'YesNo', 'Warning')
    if ($result -ne 'Yes') { return }
    $byBatch = Get-VaultCheckedGroups $tree
    if ($byBatch.Count -eq 0) { return }
    $okN = 0
    try {
      foreach ($bid in @($byBatch.Keys)) {
        $resp = (Invoke-Asc ('quarantine-purge-items --batch "' + $bid + '" --items "' + ($byBatch[$bid] -join ',') + '"')) | ConvertFrom-Json
        $okN += [int]$resp.purged
      }
      Log-Line ('隔离库永久删除：' + $okN + ' 项'); Flush-UI
      $w.Close()
    } catch { Log-Line ('永久删除失败: ' + $_.Exception.Message); Flush-UI }
  })
  $null = $w.ShowDialog()
}

function Invoke-ShowSettings {
  $s = $null
  try { $s = Invoke-Asc 'settings --json' | ConvertFrom-Json } catch {
    Log-Line ('读取设置失败: ' + $_.Exception.Message)
    Flush-UI
    [System.Windows.MessageBox]::Show(('读取设置失败: ' + $_.Exception.Message), '设置', 'OK', 'Error') | Out-Null
    return
  }
  $logRootText = Escape-XmlText $s.logRoot
  $settingsFileText = Escape-XmlText $s.settingsFile
  $backupRootText = Escape-XmlText $s.backupRoot
  $quarantineText = Escape-XmlText $s.quarantineDir
  $checkedText = 'False'
  if ($s.activityLog) { $checkedText = 'True' }
  $backupChecked = 'False'
  if ($s.backupBeforeDelete) { $backupChecked = 'True' }
  [xml]$Dxaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="设置 - Agent Session Cleaner" Height="640" Width="720"
        WindowStartupLocation="CenterOwner" ResizeMode="NoResize" Background="#F4F6F9">
  <StackPanel Margin="18">
    <TextBlock Text="运行日志" FontSize="16" FontWeight="Bold" Margin="0,0,0,10"/>
    <CheckBox x:Name="ChkRunLog" Content="开启软件运行日志记录（每次删除 / 恢复会话自动写入日志文件）" IsChecked="$checkedText" VerticalAlignment="Center" ToolTip="关闭后，删除/恢复操作不再写日志文件；已写入的历史日志保留在 logs 下不会被删除"/>
    <TextBlock Text="Agent 展示方式：" Margin="0,16,0,4"/>
    <StackPanel Orientation="Horizontal">
      <RadioButton x:Name="RbRail" Content="侧边图标栏" GroupName="agentview" VerticalAlignment="Center" Margin="0,0,18,0" ToolTip="窗口左侧竖排官方图标栏（类 VS Code 活动栏）；Agent 数量多时扩展性最好，悬停图标可看名称与数量"/>
      <RadioButton x:Name="RbTabs" Content="分段标签栏（默认）" GroupName="agentview" VerticalAlignment="Center" ToolTip="会话树正上方的图标标签条；位置直观、与常见软件一致，Agent 很多时需横向滚动"/>
    </StackPanel>

    <TextBlock Text="删除前备份" FontSize="16" FontWeight="Bold" Margin="0,16,0,8"/>
    <CheckBox x:Name="ChkBackup" Content="删除库内会话前先整库备份（推荐，默认开启）" IsChecked="$backupChecked" VerticalAlignment="Center" ToolTip="开启时：删除前把整个数据库备份到上面的「数据库备份」目录，可用「恢复最近清理」找回。关闭时：直接删除数据库内的会话行，不生成备份，删除后无法恢复（文件会话仍会进隔离区，可恢复）"/>
    <TextBlock x:Name="TxtBackupHint" Text="" Foreground="#B91C1C" FontSize="11" Margin="0,4,0,0" TextWrapping="Wrap"/>

    <TextBlock Text="存储位置（四项均可自定义：点「更改…」选择新位置，「默认」恢复原始路径）" FontSize="16" FontWeight="Bold" Margin="0,18,0,6"/>
    <TextBlock Text="数据库备份（库内会话删除前的整库备份，按时间戳分批）" FontSize="11" Foreground="#6B7280" Margin="0,0,0,3"/>
    <DockPanel Margin="0,0,0,10">
      <Button x:Name="BtnChangeBackup" DockPanel.Dock="Right" Content="更改…" Width="58" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnDefaultBackup" DockPanel.Dock="Right" Content="默认" Width="48" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnOpenBackup" DockPanel.Dock="Right" Content="打开" Width="52" Height="26" Margin="6,0,0,0"/>
      <TextBox x:Name="TxtBackup" Text="${backupRootText}" IsReadOnly="True" Background="White" Padding="5,3" FontFamily="Consolas" FontSize="11"/>
    </DockPanel>
    <TextBlock Text="运行日志（按月分文件 activity-YYYY-MM.jsonl）" FontSize="11" Foreground="#6B7280" Margin="0,0,0,3"/>
    <DockPanel Margin="0,0,0,10">
      <Button x:Name="BtnChangeLog" DockPanel.Dock="Right" Content="更改…" Width="58" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnDefaultLog" DockPanel.Dock="Right" Content="默认" Width="48" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnOpenLog" DockPanel.Dock="Right" Content="打开" Width="52" Height="26" Margin="6,0,0,0"/>
      <TextBox x:Name="TxtLogRoot" Text="${logRootText}" IsReadOnly="True" Background="White" Padding="5,3" FontFamily="Consolas" FontSize="11"/>
    </DockPanel>
    <TextBlock Text="隔离区（清理掉的会话文件暂存在这里，可恢复）" FontSize="11" Foreground="#6B7280" Margin="0,0,0,3"/>
    <DockPanel Margin="0,0,0,10">
      <Button x:Name="BtnChangeQuarantine" DockPanel.Dock="Right" Content="更改…" Width="58" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnDefaultQuarantine" DockPanel.Dock="Right" Content="默认" Width="48" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnOpenQuarantine" DockPanel.Dock="Right" Content="打开" Width="52" Height="26" Margin="6,0,0,0"/>
      <TextBox x:Name="TxtQuarantine" Text="${quarantineText}" IsReadOnly="True" Background="White" Padding="5,3" FontFamily="Consolas" FontSize="11"/>
    </DockPanel>
    <TextBlock Text="设置文件（运行日志开关、展示方式等偏好）" FontSize="11" Foreground="#6B7280" Margin="0,0,0,3"/>
    <DockPanel Margin="0,0,0,10">
      <Button x:Name="BtnChangeSettings" DockPanel.Dock="Right" Content="更改…" Width="58" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnDefaultSettings" DockPanel.Dock="Right" Content="默认" Width="48" Height="26" Margin="6,0,0,0"/>
      <Button x:Name="BtnOpenSettings" DockPanel.Dock="Right" Content="打开" Width="52" Height="26" Margin="6,0,0,0"/>
      <TextBox x:Name="TxtSettingsFile" Text="${settingsFileText}" IsReadOnly="True" Background="White" Padding="5,3" FontFamily="Consolas" FontSize="11"/>
    </DockPanel>
    <TextBlock Text="备份与日志默认随 AgentSessionCleaner.exe 所在目录；若该目录不可写则自动放到当前用户的 AppData。隔离区与设置默认跟随当前用户。改成其它盘符/目录后立即生效，重启后仍保留。" Foreground="#6B7280" FontSize="11" Margin="0,4,0,0" TextWrapping="Wrap"/>

    <StackPanel Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,16,0,0">
      <Button x:Name="BtnCloseSet" Content="关闭" Width="80" Height="28"/>
    </StackPanel>
  </StackPanel>
</Window>
"@
  $Reader2 = New-Object System.Xml.XmlNodeReader $Dxaml
  $Dlg = [System.Windows.Markup.XamlReader]::Load($Reader2)
  $ChkRunLog = $Dlg.FindName('ChkRunLog')
  $ChkBackup = $Dlg.FindName('ChkBackup')
  $TxtBackupHint = $Dlg.FindName('TxtBackupHint')
  $TxtBackup = $Dlg.FindName('TxtBackup')
  $TxtLogRoot = $Dlg.FindName('TxtLogRoot')
  $TxtQuarantine = $Dlg.FindName('TxtQuarantine')
  $TxtSettingsFile = $Dlg.FindName('TxtSettingsFile')
  $RbRail = $Dlg.FindName('RbRail')
  $RbTabs = $Dlg.FindName('RbTabs')
  $BtnOpenLogDir = $Dlg.FindName('BtnOpenLog')
  $BtnOpenBackup = $Dlg.FindName('BtnOpenBackup')
  $BtnOpenQuarantine = $Dlg.FindName('BtnOpenQuarantine')
  $BtnOpenSettings = $Dlg.FindName('BtnOpenSettings')
  $BtnChangeBackup = $Dlg.FindName('BtnChangeBackup')
  $BtnDefaultBackup = $Dlg.FindName('BtnDefaultBackup')
  $BtnChangeLog = $Dlg.FindName('BtnChangeLog')
  $BtnDefaultLog = $Dlg.FindName('BtnDefaultLog')
  $BtnChangeQuarantine = $Dlg.FindName('BtnChangeQuarantine')
  $BtnDefaultQuarantine = $Dlg.FindName('BtnDefaultQuarantine')
  $BtnChangeSettings = $Dlg.FindName('BtnChangeSettings')
  $BtnDefaultSettings = $Dlg.FindName('BtnDefaultSettings')
  $BtnCloseSet = $Dlg.FindName('BtnCloseSet')
  $ChkRunLog.Add_Checked({
    if ($script:SwitchRollback) { return }
    try {
      $null = Invoke-Asc 'settings --activity-log on'
      Log-Line '运行日志：已开启'
      $script:ActivityLog = $true
    } catch {
      Log-Line ('保存设置失败: ' + $_.Exception.Message)
      $script:SwitchRollback = $true
      $ChkRunLog.IsChecked = $false
      $script:SwitchRollback = $false
    }
    Flush-UI
  })
  $ChkRunLog.Add_Unchecked({
    if ($script:SwitchRollback) { return }
    try {
      $null = Invoke-Asc 'settings --activity-log off'
      Log-Line '运行日志：已关闭（之后的删除/恢复不再记录）'
      $script:ActivityLog = $false
    } catch {
      Log-Line ('保存设置失败: ' + $_.Exception.Message)
      $script:SwitchRollback = $true
      $ChkRunLog.IsChecked = $true
      $script:SwitchRollback = $false
    }
    Flush-UI
  })
  $script:SyncingAgentView = $true
  if ($s.agentView -eq 'rail') { $RbRail.IsChecked = $true } else { $RbTabs.IsChecked = $true }
  $script:SyncingAgentView = $false
  $RbRail.Add_Checked({
    if ($script:SyncingAgentView) { return }
    try {
      $null = Invoke-Asc 'settings --agent-view rail'
      Apply-AgentView 'rail'
      Log-Line 'Agent 展示方式：侧边图标栏'
    } catch { Log-Line ('保存设置失败: ' + $_.Exception.Message) }
    Flush-UI
  })
  $RbTabs.Add_Checked({
    if ($script:SyncingAgentView) { return }
    try {
      $null = Invoke-Asc 'settings --agent-view tabs'
      Apply-AgentView 'tabs'
      Log-Line 'Agent 展示方式：分段标签栏'
    } catch { Log-Line ('保存设置失败: ' + $_.Exception.Message) }
    Flush-UI
  })
  # 删除前备份（提示由 Set-BackupHintText 负责）
  $ChkBackup.Add_Checked({
    if ($script:SwitchRollback) { return }
    try {
      $null = Invoke-Asc 'settings --backup-before-delete on'
      $script:GuiState.backupBeforeDelete = $true
      Set-BackupHintText $true
      Log-Line '删除前备份：已开启'
    } catch {
      Log-Line ('保存设置失败: ' + $_.Exception.Message)
      $script:SwitchRollback = $true
      $ChkBackup.IsChecked = $false
      $script:SwitchRollback = $false
      Set-BackupHintText $false
    }
    Flush-UI
  })
  $ChkBackup.Add_Unchecked({
    if ($script:SwitchRollback) { return }
    try {
      $null = Invoke-Asc 'settings --backup-before-delete off'
      $script:GuiState.backupBeforeDelete = $false
      Set-BackupHintText $false
      Log-Line '删除前备份：已关闭（库内删除不可恢复）'
    } catch {
      Log-Line ('保存设置失败: ' + $_.Exception.Message)
      $script:SwitchRollback = $true
      $ChkBackup.IsChecked = $true
      $script:SwitchRollback = $false
      Set-BackupHintText $true
    }
    Flush-UI
  })
  # 打开目录：不存在时先创建（备份/日志/隔离区在首次使用前可能还没有）
  $openDir = {
    param($path, $label)
    try {
      if (-not (Test-Path $path)) { New-Item -ItemType Directory -Force -Path $path | Out-Null }
      Open-InExplorer $path
    } catch { Log-Line ('打开' + $label + '失败: ' + $_.Exception.Message) }
    Flush-UI
  }
  # 四个路径存 script: 哈希而不是闭包变量：GetNewClosure() 捕获的是创建时刻的值，
  # refreshPaths 更新后 handler 里读到的仍是旧值（打开/更改按钮会指向旧目录）
  $script:Dsx = @{
    backup    = [string]$s.backupRoot
    log       = [string]$s.logRoot
    quarantine = [string]$s.quarantineDir
    settings  = [string]$s.settingsFile
    txtBackupHint = $TxtBackupHint
    txtBackup = $TxtBackup
    txtLogRoot = $TxtLogRoot
    txtQuarantine = $TxtQuarantine
    txtSettingsFile = $TxtSettingsFile
    backupBeforeDelete = [bool]$s.backupBeforeDelete
  }
  Set-BackupHintText $script:Dsx.backupBeforeDelete
  $BtnOpenBackup.Add_Click({ & $openDir $script:Dsx.backup '数据库备份目录' })
  $BtnOpenLogDir.Add_Click({ & $openDir $script:Dsx.log '日志目录' })
  $BtnOpenQuarantine.Add_Click({ & $openDir $script:Dsx.quarantine '隔离区' })
  $BtnOpenSettings.Add_Click({
    try {
      if (Test-Path $script:Dsx.settings) {
        # 复用 Open-InExplorer：explorer 的 /select 语法要求 "/select,<路径>" 连写，
        # 这里若写成分开的两个参数（/select, + 路径），选中会失效、行为不可预期
        Open-InExplorer $script:Dsx.settings $true
      } else {
        $parent = Split-Path $script:Dsx.settings -Parent
        if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
        Open-InExplorer $parent
      }
    } catch { Log-Line ('打开设置文件位置失败: ' + $_.Exception.Message) }
    Flush-UI
  })

  # ---- 自定义四项位置 ----
  # 重新读取设置并刷新四个路径框
  $refreshPaths = {
    $cur = Invoke-Asc 'settings --json' | ConvertFrom-Json
    $script:Dsx.backup = [string]$cur.backupRoot
    $script:Dsx.log = [string]$cur.logRoot
    $script:Dsx.quarantine = [string]$cur.quarantineDir
    $script:Dsx.settings = [string]$cur.settingsFile
    $script:Dsx.txtBackup.Text = $script:Dsx.backup
    $script:Dsx.txtLogRoot.Text = $script:Dsx.log
    $script:Dsx.txtQuarantine.Text = $script:Dsx.quarantine
    $script:Dsx.txtSettingsFile.Text = $script:Dsx.settings
    $script:GuiState.backupRoot = $script:Dsx.backup
  }
  $pickFolder = {
    param($title, $initial)
    $fb = New-Object System.Windows.Forms.FolderBrowserDialog
    $fb.Description = $title
    $fb.ShowNewFolderButton = $true
    if ($initial -and (Test-Path $initial)) { $fb.SelectedPath = $initial }
    if ($fb.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { return $fb.SelectedPath }
    return $null
  }
  $applyDir = {
    param($flag, $value, $label)
    # 盘符根目录（C:）的尾反斜杠会转义引号，翻倍后引擎才能收到完整路径
    $quoted = $value -replace '\\$', '\\'
    $out = Invoke-Asc ('settings ' + $flag + ' "' + $quoted + '"')
    $res = $out | ConvertFrom-Json
    if ($value -eq 'default') { Log-Line ($label + '已恢复默认位置') } else { Log-Line ($label + '已改为：' + $value) }
    # 旧位置的数据已搬到新位置，逐条报告
    foreach ($m in @($res.migrated)) {
      if (-not $m -or -not $m.kind) { continue }
      $name = switch ($m.kind) {
        'backup' { '数据库备份' }
        'log' { '运行日志' }
        'quarantine' { '隔离区' }
        default { $m.kind }
      }
      if ($m.moved -gt 0) {
        Log-Line ('  已迁移 ' + $name + ' ' + $m.moved + ' 项：' + $m.from + ' → ' + $m.to)
      }
      if ($m.skipped -gt 0) {
        Log-Line ('  ' + $name + '：' + $m.skipped + ' 项在新目录已存在，已跳过（不覆盖）')
      }
      foreach ($err in @($m.errors)) {
        if ($err) { Log-Line ('  ' + $name + ' 迁移提示：' + $err) }
      }
    }
    if ($res.settingsMoved) {
      Log-Line ('  设置文件已迁移：' + $res.settingsMoved.from + ' → ' + $res.settingsMoved.to)
    }
    & $refreshPaths
    Flush-UI
  }
  $BtnChangeBackup.Add_Click({
    $picked = & $pickFolder '选择数据库备份目录' $script:Dsx.backup
    if ($picked) { try { & $applyDir '--backup-dir' $picked '数据库备份目录' } catch { Log-Line ('修改失败: ' + $_.Exception.Message); Flush-UI } }
  })
  $BtnChangeLog.Add_Click({
    $picked = & $pickFolder '选择运行日志目录' $script:Dsx.log
    if ($picked) { try { & $applyDir '--log-dir' $picked '运行日志目录' } catch { Log-Line ('修改失败: ' + $_.Exception.Message); Flush-UI } }
  })
  $BtnChangeQuarantine.Add_Click({
    $picked = & $pickFolder '选择隔离区目录' $script:Dsx.quarantine
    if ($picked) { try { & $applyDir '--quarantine-dir' $picked '隔离区目录' } catch { Log-Line ('修改失败: ' + $_.Exception.Message); Flush-UI } }
  })
  $BtnChangeSettings.Add_Click({
    $sf = New-Object System.Windows.Forms.SaveFileDialog
    $sf.Title = '选择设置文件位置（.json）'
    $sf.Filter = 'JSON 设置文件 (*.json)|*.json'
    $sf.FileName = 'settings.json'
    try { $sf.InitialDirectory = Split-Path $script:Dsx.settings -Parent } catch { }
    if ($sf.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
      try { & $applyDir '--settings-file' $sf.FileName '设置文件' } catch { Log-Line ('修改失败: ' + $_.Exception.Message); Flush-UI }
    }
  })
  $BtnDefaultBackup.Add_Click({ try { & $applyDir '--backup-dir' 'default' '数据库备份目录' } catch { Log-Line ('恢复失败: ' + $_.Exception.Message) } })
  $BtnDefaultLog.Add_Click({ try { & $applyDir '--log-dir' 'default' '运行日志目录' } catch { Log-Line ('恢复失败: ' + $_.Exception.Message) } })
  $BtnDefaultQuarantine.Add_Click({ try { & $applyDir '--quarantine-dir' 'default' '隔离区目录' } catch { Log-Line ('恢复失败: ' + $_.Exception.Message) } })
  $BtnDefaultSettings.Add_Click({ try { & $applyDir '--settings-file' 'default' '设置文件' } catch { Log-Line ('恢复失败: ' + $_.Exception.Message) } })
  $BtnCloseSet.Add_Click({ $Dlg.Close() })
  $Dlg.Owner = $Window
  $null = $Dlg.ShowDialog()
}

$BtnLog.Add_Click({ Invoke-ShowLogWindow })

$BtnScan.Add_Click({ Invoke-Scan })
$BtnClean.Add_Click({ Invoke-CleanSelected })
# 恢复最近清理已合并到隔离库
$BtnDoctor.Add_Click({ Invoke-Doctor })
# 清空30天前隔离已合并到隔离库
$BtnPurgeEncrypted.Add_Click({ Invoke-PurgeEncrypted })
$BtnQuarantineVault.Add_Click({ Invoke-ShowQuarantineVault })
$BtnSettings.Add_Click({ Invoke-ShowSettings })

# 全局兜底：调度器线程未处理异常写日志（避免静默退出无从诊断）。
# 注意 PS 5.1 不支持 CLR 事件的 += 语法，必须用 add_UnhandledException，否则注册静默失败。
try {
  $Window.Dispatcher.add_UnhandledException({
    param($s, $e)
    try {
      [IO.File]::AppendAllText((Join-Path $env:TEMP 'asc-gui-crash.log'),
        (Get-Date -Format o) + ' ' + $e.Exception.ToString() + [Environment]::NewLine)
    } catch { }
    $e.Handled = $true
  })
} catch {
  try { [IO.File]::AppendAllText((Join-Path $env:TEMP 'asc-gui-crash.log'),
    (Get-Date -Format o) + ' 注册 Dispatcher 兜底失败: ' + $_.Exception.Message + [Environment]::NewLine) } catch { }
}
$Window.Add_Closed({
  $Window.Dispatcher.InvokeShutdown()
  foreach ($dir in @($script:CleanupDirs)) {
    try { Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue } catch { }
  }
})

# Show the window first so it is visible while the initial scan runs, and make
# any startup failure visible instead of silently closing. Dispatcher.Run()
# pumps messages until the window is closed.
try {
  $Window.Show() | Out-Null
  Flush-UI
  Load-SettingsIntoUi
  Invoke-Scan
} catch {
  $msg = $_.Exception.Message
  try {
    [IO.File]::WriteAllText((Join-Path $env:TEMP 'asc-gui-error.log'), ($msg + [Environment]::NewLine + $_.ScriptStackTrace))
  } catch { }
  [System.Windows.MessageBox]::Show(('启动失败: ' + $msg), '错误', 'OK', 'Error') | Out-Null
  exit 1
}
[System.Windows.Threading.Dispatcher]::Run()
foreach ($dir in @($script:CleanupDirs)) {
  try { Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue } catch { }
}
