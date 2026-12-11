<#
.SYNOPSIS
Open the local Live HUD using the configured checkpoint, or generate a config with explicit overrides.
#>
param(
    [string]$Checkpoint = (Join-Path $PSScriptRoot "..\..\runs\tick4_spec_d_large\M50\ditto_ppo_u0240.pt"),
    [string]$ModelLabel,
    [string]$DeckName = "hammers",
    [int]$Port = 8768,
    [string]$RuntimePython = (Join-Path $PSScriptRoot "..\..\.venv\Scripts\python.exe"),
    [string]$ScorerPython = (Join-Path $PSScriptRoot "..\..\.venv\Scripts\python.exe"),
    [string]$FridaRoot = "",
    [string]$CardsPath = (Join-Path $PSScriptRoot "..\..\.local_engine\ditto-me6-v3\live-card-map.json"),
    [string]$MewRoot = (Join-Path $PSScriptRoot "..\..\.local_engine\ditto-me6-v3\build-1\dll\source")
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$CacheDir = Join-Path $RepoRoot ".cache"
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$ConfigPath = Join-Path $CacheDir "ditto-live-config.json"
$Overrides = @($PSBoundParameters.Keys | Where-Object { $_ -ne "Port" })
if ((Test-Path -LiteralPath $ConfigPath) -and $Overrides.Count -eq 0) {
    $Existing = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Start-Process "http://localhost:$Port/"
    & $Existing.scorer_python -X utf8 -u (Join-Path $RepoRoot "live\hud.py") --config $ConfigPath --port $Port
    exit $LASTEXITCODE
}

foreach ($pair in @(
    @("RuntimePython", $RuntimePython),
    @("ScorerPython",  $ScorerPython),
    @("CardsPath",     $CardsPath),
    @("MewRoot",       $MewRoot),
    @("Checkpoint",    $Checkpoint)
)) {
    if (-not (Test-Path $pair[1])) {
        throw "[ditto-hud] Missing $($pair[0]): $($pair[1])"
    }
}
if ($FridaRoot -and -not (Test-Path $FridaRoot)) {
    throw "[ditto-hud] Missing FridaRoot: $FridaRoot"
}

$CkptResolved = (Resolve-Path $Checkpoint).Path
$Sha = (Get-FileHash -Path $CkptResolved -Algorithm SHA256).Hash.ToLowerInvariant()
if (-not $ModelLabel) {
    $ModelLabel = if ($Sha -eq "6c185879d23f59ddfc6f310f5121ee304c645acd8b6e47941d3f6a5bfbd63a97") {
        "Ditto 6 - Spec-D Large u240"
    } else {
        [System.IO.Path]::GetFileNameWithoutExtension($CkptResolved)
    }
}

$Config = [ordered]@{
    python                 = $RuntimePython
    scorer_python          = $ScorerPython
    scorer_command         = @($ScorerPython, "-X", "utf8", (Join-Path $RepoRoot "live\scorer.py"))
    process_id             = 0
    window_id              = 0
    frida_root             = $FridaRoot
    deck_name              = $DeckName
    cards_path             = $CardsPath
    mew_root               = $MewRoot
    checkpoint             = $CkptResolved
    checkpoint_sha256      = $Sha
    model_label            = $ModelLabel
    logging_session_id     = "ditto-live-" + (Get-Date -Format "yyyyMMdd-HHmmss")
    allow_unknown_opponent = $true
    input_contract         = "mew-live-public-v2"
    encoder_semantics      = "raw-prize-v2"
    tactical_allocation    = $false
    search                 = @{ enabled = $false }
}
[System.IO.File]::WriteAllText($ConfigPath, ($Config | ConvertTo-Json -Depth 5))
Write-Host "[ditto-hud] Config written -> $ConfigPath"
Write-Host "[ditto-hud] Checkpoint: $CkptResolved ($($Sha.Substring(0,8)))"
Write-Host "[ditto-hud] Opening http://localhost:$Port/ ..."

Start-Process "http://localhost:$Port/"
& $ScorerPython -u (Join-Path $RepoRoot "live\hud.py") --config $ConfigPath --port $Port
