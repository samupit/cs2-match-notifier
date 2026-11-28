# Stores the Worker's secrets in Cloudflare. Run from the worker folder:  .\scripts\set-secrets.ps1
# Optional: .\scripts\set-secrets.ps1 -Only GITHUB_TOKEN   (set just one secret)
param([string]$Only = "")

$ErrorActionPreference = "Stop"

function Set-WorkerSecret([string]$Name, [string]$Prompt) {
    Write-Host ""
    Write-Host $Prompt -ForegroundColor Cyan
    npx wrangler secret put $Name
}

if ($Only) {
    Set-WorkerSecret $Only "Paste the value for $Only (input is hidden), then press Enter:"
    exit
}

Set-WorkerSecret "DISCORD_TOKEN" "1/2  Paste your Discord BOT TOKEN (Developer Portal > Bot > Reset Token). Input is hidden:"
Set-WorkerSecret "DISCORD_PUBLIC_KEY" "2/2  Paste your Discord PUBLIC KEY (Developer Portal > General Information):"

# INGEST_SECRET: random, shared between the Worker and GitHub Actions.
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$secret = -join ($bytes | ForEach-Object { $_.ToString("x2") })
$tmp = Join-Path $env:TEMP ("ingest-" + [guid]::NewGuid().ToString("N") + ".json")
Set-Content -Path $tmp -Value ('{"INGEST_SECRET":"' + $secret + '"}') -Encoding ascii
try { npx wrangler secret bulk $tmp } finally { Remove-Item $tmp -Force }

$out = Join-Path (Split-Path $PSScriptRoot -Parent) "..\ingest-secret.txt"
Set-Content -Path $out -Value $secret -Encoding ascii -NoNewline
Write-Host ""
Write-Host "Done. INGEST_SECRET was also saved to ingest-secret.txt (git-ignored);" -ForegroundColor Green
Write-Host "you'll paste it into GitHub in the next step." -ForegroundColor Green
