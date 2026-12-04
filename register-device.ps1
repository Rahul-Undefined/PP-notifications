# One-time: make the bank recognise the bot's browser, so the bot is never asked for a one-time code.
# Run it yourself in a normal PowerShell window:
#     .\register-device.ps1                 opens the bot's browser; you log in once (with the code) and register the device
#     .\register-device.ps1 -CopyForCloud   copies the saved device state to the clipboard, to paste into the
#                                           GitHub secret FCB_BROWSER_STATE (nothing is printed on screen)

param([string]$Bank = 'FCB', [switch]$CopyForCloud)

$state = Join-Path $env:LOCALAPPDATA ("PositivePayBot\{0}.state.json" -f $Bank.ToLower())

if (-not $CopyForCloud) {
    Push-Location $PSScriptRoot
    try { node src/run.mjs --register --bank $Bank } finally { Pop-Location }
    return
}

if (-not (Test-Path $state)) { Write-Host "No saved state yet. Run .\register-device.ps1 first."; return }
$b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($state))
Set-Clipboard -Value $b64
Write-Host ("Copied ({0:N0} characters; GitHub secrets allow 48,000). Paste it as the secret {1}_BROWSER_STATE, then copy something else to clear the clipboard." -f $b64.Length, $Bank.ToUpper())
