# Generate assets/app.ico (multi-size) + assets/app-256.png without external tools.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path $PSScriptRoot -Parent
$assets = Join-Path $root 'assets'
$icoPath = Join-Path $assets 'app.ico'
$pngPath = Join-Path $assets 'app-256.png'

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = [single]($r * 2)
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc(($x + $w - $d), $y, $d, $d, 270, 90)
  $p.AddArc(($x + $w - $d), ($y + $h - $d), $d, $d, 0, 90)
  $p.AddArc($x, ($y + $h - $d), $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

function New-IconPng([int]$size) {
  $s = [single]$size
  $bmp = New-Object System.Drawing.Bitmap -ArgumentList $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  $pad = [single]($s * 0.035)
  $radius = [single]($s * 0.21)
  $path = New-RoundedPath $pad $pad ($s - 2 * $pad) ($s - 2 * $pad) $radius
  $rect = New-Object System.Drawing.RectangleF -ArgumentList 0, 0, $s, $s
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush -ArgumentList `
    $rect, ([System.Drawing.Color]::FromArgb(255, 37, 99, 235)), ([System.Drawing.Color]::FromArgb(255, 14, 165, 233)), ([single]45)
  $g.FillPath($brush, $path)

  # 柔和的右上高光，16px 下几乎不可见，但大图标更有层次。
  $highlight = New-Object System.Drawing.SolidBrush -ArgumentList ([System.Drawing.Color]::FromArgb(26, 255, 255, 255))
  $g.FillEllipse($highlight, [single]($s * 0.50), [single](-$s * 0.10), [single]($s * 0.72), [single]($s * 0.72))

  # 扫帚：所有坐标以 256px 画布为基准，再按目标尺寸缩放。
  $k = $s / 256.0
  $state = $g.Save()
  $g.TranslateTransform([single]($s * 0.50), [single]($s * 0.52))
  $g.RotateTransform([single](-35))

  $handleWidth = [single][Math]::Max(1.0, 15 * $k)
  $white = [System.Drawing.Color]::White
  $pen = New-Object System.Drawing.Pen -ArgumentList $white, $handleWidth
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawLine($pen, [single]0, [single](-72 * $k), [single]0, [single](20 * $k))

  $bristles = [System.Drawing.PointF[]]::new(4)
  $bristles[0] = New-Object System.Drawing.PointF -ArgumentList ([single](-27 * $k)), ([single](18 * $k))
  $bristles[1] = New-Object System.Drawing.PointF -ArgumentList ([single](27 * $k)), ([single](18 * $k))
  $bristles[2] = New-Object System.Drawing.PointF -ArgumentList ([single](37 * $k)), ([single](92 * $k))
  $bristles[3] = New-Object System.Drawing.PointF -ArgumentList ([single](-37 * $k)), ([single](92 * $k))
  $g.FillPolygon([System.Drawing.Brushes]::White, $bristles)

  # 三道蓝色缝隙，让小尺寸也能看出“刷毛”。
  if ($size -ge 24) {
    $gapPen = New-Object System.Drawing.Pen -ArgumentList ([System.Drawing.Color]::FromArgb(205, 29, 78, 216)), ([single][Math]::Max(1.0, 5 * $k))
    $gapPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $gapPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    foreach ($x in @(-18, 0, 18)) {
      $g.DrawLine($gapPen, [single]($x * $k), [single](31 * $k), [single]($x * $k), [single](84 * $k))
    }
    $gapPen.Dispose()
  }

  $g.Restore($state)
  $pen.Dispose()
  $brush.Dispose()
  $highlight.Dispose()
  $path.Dispose()
  $g.Dispose()

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  if ($size -eq 256) { [IO.File]::WriteAllBytes($pngPath, $ms.ToArray()) }
  $bytes = $ms.ToArray()
  $ms.Dispose()
  $bmp.Dispose()
  return ,$bytes
}

$sizes = @(16, 20, 24, 32, 40, 48, 64, 128, 256)
$images = New-Object System.Collections.ArrayList
foreach ($size in $sizes) {
  [void]$images.Add([byte[]](New-IconPng $size))
}

$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter -ArgumentList $ms
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$sizes.Count)

$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $size = $sizes[$i]
  $data = [byte[]]$images[$i]
  $dim = if ($size -ge 256) { 0 } else { $size }
  $bw.Write([byte]$dim)
  $bw.Write([byte]$dim)
  $bw.Write([byte]0)
  $bw.Write([byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$data.Length)
  $bw.Write([UInt32]$offset)
  $offset += $data.Length
}
foreach ($data in $images) { $bw.Write([byte[]]$data) }
$bw.Flush()
[IO.File]::WriteAllBytes($icoPath, $ms.ToArray())
$bw.Dispose()
$ms.Dispose()

Write-Output "wrote $icoPath ($([Math]::Round((Get-Item $icoPath).Length / 1024, 1)) KB)"
Write-Output "wrote $pngPath"
