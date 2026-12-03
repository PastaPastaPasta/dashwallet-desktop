# Installed-app release smoke on testnet, Windows (GitHub runner only). Starts the installed
# dashpay-desktop.exe and drives it through UI Automation, which WebView2 exposes for the page: the
# release build opens no DevTools port, so WebDriver cannot attach to it. Steps as macos-flow.sh:
# first launch, create a wallet, Add wallet > restore the throwaway phrase of testnet-restore.json
# from its height, a receive address, Swap, Shielded, and Pay up to the review sheet once the faucet
# payment has synced (cancelled there; nothing is broadcast).
#
#   powershell -File ci/rc-smoke/windows-flow.ps1 -Exe <installed exe> -Out <dir>
#
# Writes Out\NN-<step>.png, Out\app.log (DW_LOG=info), Out\steps.tsv, Out\summary.md, and a UIA dump
# of the window on each failure. Phrase screens are never captured.
param(
    [Parameter(Mandatory)] [string] $Exe,
    [Parameter(Mandatory)] [string] $Out,
    [int] $SyncSeconds = 1200
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -Namespace RcSmoke -Name Native -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int cmd);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, System.UIntPtr extra);
'@
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$fixture = Get-Content -Raw (Join-Path $PSScriptRoot 'testnet-restore.json') | ConvertFrom-Json
$pass = "rc smoke $($env:GITHUB_RUN_ID) pass"
$data = Join-Path $env:RUNNER_TEMP 'dw-smoke-data'
if (Test-Path $data) { Remove-Item -Recurse -Force $data }
New-Item -ItemType Directory -Force -Path $data | Out-Null

$env:DW_LOG = 'info'
$proc = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput (Join-Path $Out 'app.out.log') -RedirectStandardError (Join-Path $Out 'app.log') `
    -ArgumentList @("--datadir=$data", '--network=testnet', '--window-size=1280x800', '--theme=light')
Write-Host "launched $Exe (pid $($proc.Id))"

$TS = [System.Windows.Automation.TreeScope]
$AE = [System.Windows.Automation.AutomationElement]
$script:hwnd = [IntPtr]::Zero
$script:root = $null

function Front {
    [void][RcSmoke.Native]::ShowWindow($script:hwnd, 9)
    [void][RcSmoke.Native]::SetWindowPos($script:hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x43)
    [void][RcSmoke.Native]::SetForegroundWindow($script:hwnd)
}
function Elements {
    $script:root.FindAll($TS::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}
function Texts($e) {
    $c = $e.Current
    $t = @($c.Name, $c.HelpText)
    try { $t += $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}
    $t | Where-Object { $_ }
}
function Hit($e, [string] $re) {
    foreach ($t in (Texts $e)) { if ([regex]::IsMatch($t, $re)) { return $true } }
    return $false
}
function Poll([int] $seconds, [scriptblock] $probe) {
    $until = (Get-Date).AddSeconds($seconds)
    do {
        $v = & $probe
        if ($null -ne $v) { return $v }
        Start-Sleep -Milliseconds 400
    } while ((Get-Date) -lt $until)
    return $null
}
function WaitFor([string] $re, [int] $seconds = 60) {
    $e = Poll $seconds { foreach ($x in (Elements)) { if (Hit $x $re) { return $x } }; $null }
    if ($null -eq $e) { throw "timed out waiting for /$re/" }
    return $e
}
function Present([string] $re) {
    foreach ($x in (Elements)) { if (Hit $x $re) { return $true } }
    return $false
}
$pressable = @('ControlType.Button', 'ControlType.CheckBox', 'ControlType.RadioButton', 'ControlType.Hyperlink', 'ControlType.TabItem', 'ControlType.MenuItem', 'ControlType.ListItem')
function Click($e) {
    Front
    $r = $e.Current.BoundingRectangle
    $x = [int]($r.X + $r.Width / 2); $y = [int]($r.Y + $r.Height / 2)
    [void][RcSmoke.Native]::SetCursorPos($x, $y)
    [RcSmoke.Native]::mouse_event(0x2, 0, 0, 0, [UIntPtr]::Zero)
    [RcSmoke.Native]::mouse_event(0x4, 0, 0, 0, [UIntPtr]::Zero)
}
function Press([string] $re, [int] $seconds = 60, [string] $type = '') {
    $e = Poll $seconds {
        $all = @(Elements | Where-Object { $_.Current.IsEnabled -and (Hit $_ $re) })
        $ranked = @($all | Where-Object { if ($type) { $_.Current.ControlType.ProgrammaticName -eq $type } else { $pressable -contains $_.Current.ControlType.ProgrammaticName } })
        if (-not $type) { $ranked += @($all | Where-Object { $pressable -notcontains $_.Current.ControlType.ProgrammaticName }) }
        if ($ranked.Count -gt 0) { $ranked[0] } else { $null }
    }
    if ($null -eq $e) { throw "nothing enabled matches /$re/" }
    $kind = $e.Current.ControlType.ProgrammaticName
    $o = $null
    if ($kind -eq 'ControlType.CheckBox' -and $e.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$o)) { $o.Toggle() }
    elseif ($kind -ne 'ControlType.RadioButton' -and $kind -ne 'ControlType.TabItem' -and $e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$o)) { $o.Invoke() }
    else { Click $e }
    Write-Host "pressed $kind '$($e.Current.Name)'"
}
function Fields([string] $kind) {
    @(Elements | Where-Object {
        $c = $_.Current
        @('ControlType.Edit', 'ControlType.ComboBox', 'ControlType.Spinner') -contains $c.ControlType.ProgrammaticName -and
            (($kind -eq 'secure') -eq $c.IsPassword)
    })
}
function Field([string] $spec) {
    $kind, $arg = $spec -split ':', 2
    $f = Poll 60 {
        $all = Fields $kind
        if ($arg -match '^\d+$') { if ($all.Count -gt [int]$arg) { $all[[int]$arg] } else { $null } }
        else { $m = @($all | Where-Object { Hit $_ $arg }); if ($m.Count -gt 0) { $m[0] } else { $null } }
    }
    if ($null -eq $f) { throw "no field $spec" }
    return $f
}
function SendText([string] $text) {
    $escaped = [regex]::Replace($text, '[+^%~(){}\[\]]', '{$0}')
    [System.Windows.Forms.SendKeys]::SendWait($escaped)
}
function Value($f) {
    try { return $f.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { return $null }
}
# Types as a user does (keys into the focused field); a secure field cannot be read back.
function SetText([string] $spec, [string] $text) {
    $f = Field $spec
    for ($i = 0; $i -lt 3; $i++) {
        Front
        $f.SetFocus()
        Start-Sleep -Milliseconds 200
        [System.Windows.Forms.SendKeys]::SendWait('^a{BACKSPACE}')
        SendText $text
        Start-Sleep -Milliseconds 400
        if ($f.Current.IsPassword) { break }
        $v = Value $f
        if ($null -ne $v -and $v.Length -eq $text.Length) { break }
    }
    $v = Value $f
    if (-not $f.Current.IsPassword -and ($null -eq $v -or $v.Length -ne $text.Length)) { throw "$spec holds $($v.Length) characters, not $($text.Length)" }
    Write-Host "typed into $spec"
}
function TextsMatching([string] $re) {
    @(Elements | Where-Object { @('ControlType.Text', 'ControlType.ListItem') -contains $_.Current.ControlType.ProgrammaticName -and [regex]::IsMatch($_.Current.Name, $re) } | ForEach-Object { $_.Current.Name })
}
function Dump([string] $file) {
    $lines = foreach ($x in (Elements)) {
        $c = $x.Current
        $t = ((Texts $x) -join ' | ') -replace '\s+', ' '
        # Lowercase single words could be a recovery phrase: never written to a dump.
        if ($t -cmatch '^[a-z]{3,8}$') { $t = '<word>' }
        "$($c.ControlType.ProgrammaticName)$(if (-not $c.IsEnabled) { ' [disabled]' }) $t"
    }
    $lines | Set-Content -Path $file -Encoding utf8
}
$script:n = 0
function Shot([string] $name) {
    $script:n++
    $file = Join-Path $Out ('{0:d2}-{1}.png' -f $script:n, $name)
    try {
        Front
        Start-Sleep -Milliseconds 500
        $r = $script:root.Current.BoundingRectangle
        $bmp = New-Object System.Drawing.Bitmap ([int]$r.Width), ([int]$r.Height)
        [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
        $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
    } catch { Write-Host "screenshot ${name}: $_" }
    return (Split-Path -Leaf $file)
}
$script:fails = 0
"" | Set-Content (Join-Path $Out 'steps.tsv')
function Step([string] $name, [scriptblock] $body) {
    $t0 = Get-Date
    try {
        $detail = (& $body | Select-Object -Last 1)
        $s = Shot $name
        "$name`tPASS`t$([int]((Get-Date) - $t0).TotalSeconds)`t$detail`t$s" | Add-Content (Join-Path $Out 'steps.tsv')
        Write-Host "PASS ${name}: $detail"
        return $true
    } catch {
        $msg = "$($_.Exception.Message)" -replace '\s+', ' '
        $s = Shot "$name-failed"
        try { Dump (Join-Path $Out "uia-$name.txt") } catch {}
        "$name`tFAIL`t$([int]((Get-Date) - $t0).TotalSeconds)`t$msg`t$s" | Add-Content (Join-Path $Out 'steps.tsv')
        Write-Host "FAIL ${name}: $msg"
        $script:fails++
        return $false
    }
}
function Skip([string] $name, [string] $why) {
    "$name`tSKIP`t0`t$why`t" | Add-Content (Join-Path $Out 'steps.tsv'); Write-Host "SKIP ${name}: $why"
}
function Alive { $proc.Refresh(); if ($proc.HasExited) { throw "the app exited with $($proc.ExitCode)" } }

$ok = Step 'first-launch' {
    # The app's own top-level window, not Process.MainWindowHandle, which can pick a small helper window.
    $byPid = New-Object System.Windows.Automation.PropertyCondition($AE::ProcessIdProperty, $proc.Id)
    $w = Poll 180 {
        Alive
        $m = @($AE::RootElement.FindAll($TS::Children, $byPid) | Where-Object { $_.Current.Name -like 'DashPay Desktop*' -and $_.Current.BoundingRectangle.Width -gt 400 })
        if ($m.Count) { $m[0] } else { $null }
    }
    if ($null -eq $w) { throw 'no window after 180 s' }
    $script:root = $w
    $script:hwnd = [IntPtr]$w.Current.NativeWindowHandle
    Front
    [void](WaitFor '^(DashPay Desktop is an early release|Welcome to DashPay Desktop)$' 120)
    "window '$($w.Current.Name)'; first screen up"
}
if (-not $ok) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; exit 1 }
$ok = Step 'welcome' {
    if (Present '^DashPay Desktop is an early release$') { Press '^I understand$' 30 }
    [void](WaitFor '^Create a new wallet$' 60)
    'Welcome'
}
if (-not $ok) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; exit 1 }

$created = Step 'create-wallet' {
    Press '^Create a new wallet$' 30
    [void](WaitFor '^Choose a passphrase$' 60)
    SetText 'secure:0' $pass
    SetText 'secure:1' $pass
    Press '^Continue$' 30 'ControlType.Button'
    [void](WaitFor '^Your recovery phrase$' 90)
    Start-Sleep -Seconds 1
    $words = @(TextsMatching '^[a-z]{3,8}$')
    if ($words.Count -ne 12) { throw "read $($words.Count) phrase words, not 12" }
    Press '^I have written down my recovery phrase$' 30
    Press '^Continue$' 30 'ControlType.Button'
    [void](WaitFor '^Verify your recovery phrase$' 60)
    Start-Sleep -Seconds 1
    $slots = @(TextsMatching '^Word [0-9]+$')
    if ($slots.Count -lt 1) { throw 'no verify slots' }
    foreach ($s in $slots) {
        $i = [int]($s -replace '\D', '') - 1
        Press "^$($words[$i])$" 20 'ControlType.Button'
        Start-Sleep -Milliseconds 500
    }
    [void](WaitFor '^Your wallet is ready$' 120)
    "12-word phrase, $($slots.Count) words verified, wallet created"
}
if ($created) {
    [void](Step 'created-overview' { Press '^Open wallet$' 30; [void](WaitFor '^Receive$' 60); 'Overview of the created wallet' })
} else { Skip 'created-overview' 'create failed' }

[void](Step 'restore-wallet' {
    Press '^Settings$' 30
    Press '^Wallets$' 30
    Press '^Add wallet' 30
    Press '^Restore from recovery phrase$' 30
    Start-Sleep -Seconds 2
    if (Present '^Unlock wallet$') { SetText 'secure:0' $pass; Press '^Unlock$' 30 'ControlType.Button' }
    [void](WaitFor '^Restore a wallet$' 60)
    SetText 'edit:0' $fixture.phrase | Out-Null
    Press '^Continue$' 60 'ControlType.Button'
    [void](WaitFor '^Restore options$' 60)
    Press '^A block height' 30
    SetText 'edit:Block height' ([string]$fixture.scanHeight)
    [void](Shot 'restore-options')
    Press '^Restore wallet$' 30 'ControlType.Button'
    [void](WaitFor '^Your wallet is ready$' 180)
    Press '^Open wallet$' 30
    [void](WaitFor '^Receive$' 60)
    "restored from height $($fixture.scanHeight)"
})
[void](Step 'receive-address' {
    Press '^Receive$' 30
    $a = Poll 90 { $t = @(TextsMatching '^y[1-9A-HJ-NP-Za-km-z]{33}$'); if ($t.Count) { $t[0] } else { $null } }
    if (-not $a) { throw 'no testnet address shown' }
    "testnet address $a"
})
[void](Step 'swap-dex' {
    Press '^Swap$' 30
    [void](WaitFor '^(Swap is available on Mainnet only\.|Buy Dash|Sell Dash)$' 60)
    Start-Sleep -Seconds 3; Alive
    "Swap rendered: $((WaitFor '^(Swap is available on Mainnet only\.|Buy Dash|Sell Dash)$' 30).Current.Name)"
})
[void](Step 'shielded' {
    Press '^Receive$' 30
    $shielded = Poll 20 { $x = @(Elements | Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $_.Current.Name -eq 'Shielded' -and $_.Current.IsEnabled }); if ($x.Count) { $x[0] } else { $null } }
    if ($shielded) {
        Press '^Shielded$' 10 'ControlType.Button'
        [void](WaitFor '^Your Shielded address$' 60)
        Start-Sleep -Seconds 3
        'Receive > Shielded rendered'
    } else {
        Press '^Home$' 30
        Press '^Transfer$' 30
        [void](WaitFor 'Shielded' 60)
        Start-Sleep -Seconds 2
        'Receive > Shielded not enabled yet; Home > Transfer sheet rendered'
    }
})
Front; [System.Windows.Forms.SendKeys]::SendWait('{ESC}'); Start-Sleep -Seconds 1
[void](Step 'send-form' { Press '^Pay$' 30; [void](WaitFor '^(Pay to|Pay to an address)$' 60); 'Pay form open' })
[void](Step 'send-review' {
    SetText 'edit:Dash address|Pay to' $fixture.firstAddress
    SetText 'edit:^Amount' '0.01'
    Write-Host "waiting up to ${SyncSeconds}s for the synced balance to enable Review"
    try { Press '^Review$' $SyncSeconds 'ControlType.Button' } catch { throw "Review never enabled: the restored wallet showed no spendable balance within ${SyncSeconds}s" }
    [void](WaitFor '^Confirm payment$' 120)
    'review sheet (Confirm payment) shown'
})
try { Press '^Cancel$' 10 'ControlType.Button' } catch {}
[void](Step 'still-running' { Alive; "process $($proc.Id) alive" })

Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
$rows = Get-Content (Join-Path $Out 'steps.tsv') | Where-Object { $_ } | ForEach-Object { $c = $_ -split "`t"; "| $($c[0]) | $($c[1]) | $($c[2]) | $($c[3] -replace '\|', '/') | $($c[4]) |" }
@('| step | result | s | detail | screenshot |', '|---|---|---|---|---|') + $rows | Set-Content (Join-Path $Out 'summary.md') -Encoding utf8
Get-Content (Join-Path $Out 'summary.md')
if ($script:fails -gt 0) { exit 1 }
