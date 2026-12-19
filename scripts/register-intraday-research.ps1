# Register a local, non-elevated research collector for the current interactive user.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
if ((Get-TimeZone).Id -ne 'China Standard Time') {
    throw 'The scheduled times require the Shanghai time zone.'
}
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$hostExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$entry = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'accept-intraday-vwap.mjs')).Path
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$plans = @(
    @{ Name='FinancialSoft-VWAP-2B-Open'; At='09:26'; Mode='--open' }
    @{ Name='FinancialSoft-VWAP-2B-Open-Retry'; At='09:29'; Mode='--retry-open' }
    @{ Name='FinancialSoft-VWAP-2B-Archive'; At='15:20'; Mode='--archive' }
    @{ Name='FinancialSoft-VWAP-2B-Archive-Retry'; At='15:40'; Mode='--retry-archive' }
)
foreach ($plan in $plans) {
    $trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At $plan.At
    $cmd = "& '" + $node.Replace("'","''") + "' '" + $entry.Replace("'","''") + "' " + $plan.Mode + '; exit $LASTEXITCODE'
    $action = New-ScheduledTaskAction -WorkingDirectory $root -Execute $hostExe -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $cmd + '"')
    $description = 'FinancialSoft public market evidence only. No trade, profit calculation or notification.'
    $existing = Get-ScheduledTask -TaskPath '\' -TaskName $plan.Name -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.Description -ne $description -or $existing.Actions.WorkingDirectory -ne $root -or
            $existing.Actions.Execute -ne $hostExe -or !$existing.Actions.Arguments.Contains($entry)) {
            throw ('Task name already in use: ' + $plan.Name)
        }
        Set-ScheduledTask -TaskPath '\' -TaskName $plan.Name -Action $action -Trigger $trigger -Settings $settings
        continue
    }
    Register-ScheduledTask -TaskName $plan.Name -TaskPath '\' -Trigger $trigger -Action $action -Principal $principal -Settings $settings -Description $description
}
