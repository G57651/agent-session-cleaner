Add-Type -AssemblyName System.Drawing
$src = 'C:\Users\cc465\Desktop\agent-session-cleaner\assets\icons'
$dst = 'C:\Users\cc465\Desktop\agent-session-cleaner\assets\icons\wpf'
$map = @{ 'zcode'='zcode.png'; 'claude'='claude.png'; 'kimi'='kimi.png'; 'trae'='trae.png';
          'cline'='cline.png'; 'zed'='zed.png'; 'codex'='codex.png'; 'gemini'='gemini.png';
          'goose'='goose.png'; 'crush'='crush.png'; 'dsh'='wpf\dsh.png'; 'hermes'='wpf\hermes.png' }
foreach ($k in $map.Keys) {
  $in = Join-Path $src $map[$k]
  $img = [System.Drawing.Image]::FromFile($in)
  $w = $img.Width; $h = $img.Height
  $scale = [Math]::Min(1.0, 64.0 / [Math]::Max($w, $h))
  $nw = [int][Math]::Round($w * $scale); $nh = [int][Math]::Round($h * $scale)
  $bmp = New-Object System.Drawing.Bitmap($nw, $nh)
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $gfx.DrawImage($img, 0, 0, $nw, $nh)
  $gfx.Dispose(); $img.Dispose()
  $out = Join-Path $dst "$k.png"
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bytes = (Get-Item $out).Length
  Write-Output "$k ${w}x${h} -> ${nw}x${nh} $bytes B"
  $bmp.Dispose()
}
