# Copies the saved address of the "post to Teams" flow to the clipboard, to paste into the GitHub
# secret TEAMS_WEBHOOK_URL. Nothing is shown on screen. Works only for the Windows user who saved it.

$file = Join-Path $env:LOCALAPPDATA 'PositivePayBot\teams-webhook.cred'
if (-not (Test-Path $file)) { Write-Host 'No saved Teams flow address on this PC.'; return }

$secure = (Get-Content -LiteralPath $file -Raw).Trim() | ConvertTo-SecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { Set-Clipboard -Value ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }

Write-Host 'Copied. Paste it as the GitHub secret TEAMS_WEBHOOK_URL, then copy something else to clear the clipboard.'
