<#
.SYNOPSIS
Pack a clean, minimal private tar.gz bundle for Google Colab / Linux A100 training.
Output goes strictly OUTSIDE git into D:\86agent\private\ditto_colab_bundle.tar.gz.
#>
param(
    [string]$RunName = "overnight_04",
    [string]$OutPath = "D:\86agent\private\ditto_colab_bundle.tar.gz"
)

$ErrorActionPreference = "Stop"
$Stage = "D:\86agent\private\_colab_stage"
if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path $Stage | Out-Null

$RepSrc = "D:\86agent\private\r007-preparation-20261026\representation-v2"
$RepDst = Join-Path $Stage "representation-v2"

Write-Host "[pack] Copying agent-lab (excluding __pycache__)..."
robocopy "$RepSrc\agent-lab" "$RepDst\agent-lab" /E /XD __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy agent-lab failed ($LASTEXITCODE)" }

Write-Host "[pack] Copying cabt-engine C++ sources (fastenc + ptcgProgram 22)..."
robocopy "$RepSrc\cabt-engine\fastenc" "$RepDst\cabt-engine\fastenc" /E /XD tests /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy fastenc failed ($LASTEXITCODE)" }
robocopy "$RepSrc\cabt-engine\ptcgProgram 22" "$RepDst\cabt-engine\ptcgProgram 22" *.h *.cpp /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy ptcgProgram 22 failed ($LASTEXITCODE)" }

Write-Host "[pack] Copying opponent-pool.json and frozen u106 teacher..."
Copy-Item "D:\86agent\private\r007-preparation-20261026\card-pool-v1\opponent-pool.json" "$Stage\opponent-pool.json"
Copy-Item "D:\86agent\private\mewtwo-r005-20261024\checkpoints\mewtwo-r005-0106.pt" "$Stage\mewtwo-r005-0106.pt"

$RunSrc = "D:\Projects\ditto\runs\$RunName"
if (Test-Path $RunSrc) {
    Write-Host "[pack] Snapshotting current run '$RunName' (Phase 1 final, Phase 2 evals, Phase 3 latest + recent PFSP snapshots)..."
    $RunDst = Join-Path $Stage "runs\$RunName"
    New-Item -ItemType Directory -Force -Path "$RunDst\phase1_distill","$RunDst\phase2_eval","$RunDst\phase3_ppo" | Out-Null

    if (Test-Path "$RunSrc\status.json") { Copy-Item "$RunSrc\status.json" "$RunDst\" }
    if (Test-Path "$RunSrc\phase1_distill\ditto_distill_final.pt") {
        Copy-Item "$RunSrc\phase1_distill\ditto_distill_final.pt" "$RunDst\phase1_distill\"
    }
    if (Test-Path "$RunSrc\phase1_distill\distill_log.jsonl") {
        Copy-Item "$RunSrc\phase1_distill\distill_log.jsonl" "$RunDst\phase1_distill\"
    }
    Get-ChildItem "$RunSrc\phase2_eval\*.json" -ErrorAction SilentlyContinue | Copy-Item -Destination "$RunDst\phase2_eval\"
    if (Test-Path "$RunSrc\phase3_ppo\ditto_ppo_latest.pt") {
        Copy-Item "$RunSrc\phase3_ppo\ditto_ppo_latest.pt" "$RunDst\phase3_ppo\"
    }
    if (Test-Path "$RunSrc\phase3_ppo\ppo_log.jsonl") {
        Copy-Item "$RunSrc\phase3_ppo\ppo_log.jsonl" "$RunDst\phase3_ppo\"
    }
    # Include the last 6 PFSP milestone checkpoints so league diversity transfers seamlessly
    Get-ChildItem "$RunSrc\phase3_ppo\ditto_ppo_u*.pt" -ErrorAction SilentlyContinue |
        Sort-Object Name | Select-Object -Last 6 |
        Copy-Item -Destination "$RunDst\phase3_ppo\"
}

Write-Host "[pack] Creating $OutPath ..."
if (Test-Path $OutPath) { Remove-Item -Force $OutPath }
tar.exe -czf $OutPath -C $Stage .
Remove-Item -Recurse -Force $Stage

$sizeMb = [math]::Round((Get-Item $OutPath).Length / 1MB, 1)
Write-Host "[pack] DONE -> $OutPath ($sizeMb MB)"
Write-Host "[pack] Upload this file privately to Google Drive at: MyDrive/ditto/ditto_colab_bundle.tar.gz"
