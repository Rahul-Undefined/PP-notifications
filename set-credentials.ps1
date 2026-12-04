# Saves the view-only bank login for the Screenshot Bot.
# Run this yourself in a normal PowerShell window (not through Claude, and do not paste the password in chat):
#     .\set-credentials.ps1 -Bank FCB
# The login is stored with Windows DPAPI: only this Windows user on this PC can read it back.

param([string]$Bank = 'FCB')

$dir = Join-Path $env:LOCALAPPDATA 'PositivePayBot'
New-Item -ItemType Directory -Force $dir | Out-Null

$company = Read-Host "$Bank company / organisation ID (press Enter if the portal has none)"
$user = Read-Host "$Bank user ID"
$secure = Read-Host "$Bank password" -AsSecureString

$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $fields = @{ userId = $user; password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
    if ($company) { $fields.companyId = $company }
    $json = $fields | ConvertTo-Json -Compress
}
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }

$file = Join-Path $dir ("{0}.cred" -f $Bank.ToLower())
ConvertTo-SecureString $json -AsPlainText -Force | ConvertFrom-SecureString | Set-Content -LiteralPath $file -Encoding ascii
Remove-Variable json, fields

Write-Host "Saved to $file (encrypted for $env:USERNAME on $env:COMPUTERNAME)."
