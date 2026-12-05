# Copies the saved address of the "post to Teams" flow to the clipboard, to paste into the GitHub
# secret TEAMS_WEBHOOK_URL. Nothing is shown on screen. Works only for the Windows user who saved it.

param([string]$Dir = (Join-Path $env:LOCALAPPDATA 'PositivePayBot'))

$file = Join-Path $Dir 'teams-webhook.cred'

if (-not (Test-Path $file)) {
    # The address was saved from inside the Claude desktop app. Windows keeps files written by a
    # packaged app in that app's private folder, so look there and bring the file over.
    $private = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Packages') -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'LocalCache\Local\PositivePayBot\teams-webhook.cred' } |
        Where-Object { Test-Path $_ } | Select-Object -First 1
    if ($private) {
        New-Item -ItemType Directory -Force $Dir | Out-Null
        Copy-Item -LiteralPath $private -Destination $file
    }
}

if (-not (Test-Path $file)) { Write-Host 'No saved Teams flow address on this PC.'; return }

$secure = (Get-Content -LiteralPath $file -Raw).Trim() | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { Set-Clipboard -Value ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }

Write-Host 'Copied. Paste it as the GitHub secret TEAMS_WEBHOOK_URL, then copy something else to clear the clipboard.'
