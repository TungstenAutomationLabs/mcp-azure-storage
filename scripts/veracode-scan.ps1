<#
.SYNOPSIS
  Run a Veracode Pipeline Scan locally.

.DESCRIPTION
  Packages the project source and compiled output, then runs the Veracode
  Pipeline Scanner for fast static analysis feedback. Results stay local --
  nothing is published to GitHub or any public artefact store.

  Credentials are read from .env (VERACODE_API_ID / VERACODE_API_KEY),
  from environment variables, or from parameters -- in that priority order.

  Prerequisites:
    1. Java 8+ on PATH (for the pipeline scanner JAR)
    2. Veracode API credentials in .env or environment (see below)
    3. Node.js and npm installed (for the build step)

.PARAMETER ApiId
  Veracode API ID. Overrides .env and environment.

.PARAMETER ApiKey
  Veracode API Key. Overrides .env and environment.

.PARAMETER SkipBuild
  Skip the npm ci + build step (use if already built).

.EXAMPLE
  .\scripts\veracode-scan.ps1
  .\scripts\veracode-scan.ps1 -SkipBuild
  .\scripts\veracode-scan.ps1 -ApiId "abc123" -ApiKey "def456"
#>
param(
  [string]$ApiId,
  [string]$ApiKey,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
# $PSScriptRoot is the scripts/ directory; go up one level to the project root
$ProjectRoot = Split-Path -Parent $PSScriptRoot
if (-not $ProjectRoot) { $ProjectRoot = Get-Location }
Push-Location $ProjectRoot

try {
  # -- Load credentials from .env if not provided via params/env ------------
  function Read-DotEnv {
    param([string]$Path)
    $result = @{}
    if (Test-Path $Path) {
      Get-Content $Path | ForEach-Object {
        $line = $_.Trim()
        if ($line -and -not $line.StartsWith("#")) {
          $eqIndex = $line.IndexOf("=")
          if ($eqIndex -gt 0) {
            $key = $line.Substring(0, $eqIndex).Trim()
            $value = $line.Substring($eqIndex + 1).Trim()
            # Strip surrounding quotes if present
            if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
                ($value.StartsWith("'") -and $value.EndsWith("'"))) {
              $value = $value.Substring(1, $value.Length - 2)
            }
            $result[$key] = $value
          }
        }
      }
    }
    return $result
  }

  $dotenv = Read-DotEnv (Join-Path $ProjectRoot ".env")

  # Priority: parameter > environment variable > .env file
  if (-not $ApiId) {
    $ApiId = if ($env:VERACODE_API_ID) { $env:VERACODE_API_ID }
             elseif ($dotenv["VERACODE_API_ID"]) { $dotenv["VERACODE_API_ID"] }
             else { "" }
  }
  if (-not $ApiKey) {
    $ApiKey = if ($env:VERACODE_API_KEY) { $env:VERACODE_API_KEY }
              elseif ($dotenv["VERACODE_API_KEY"]) { $dotenv["VERACODE_API_KEY"] }
              else { "" }
  }

  if (-not $ApiId -or -not $ApiKey) {
    Write-Error @"
Veracode API credentials not found.

Add to your .env file:
  VERACODE_API_ID=your-api-id
  VERACODE_API_KEY=your-api-key

Or set environment variables:
  `$env:VERACODE_API_ID  = 'your-api-id'
  `$env:VERACODE_API_KEY = 'your-api-key'

Or pass them as parameters:
  .\scripts\veracode-scan.ps1 -ApiId 'your-api-id' -ApiKey 'your-api-key'
"@
    exit 1
  }

  $java = Get-Command java -ErrorAction SilentlyContinue
  if (-not $java) {
    Write-Error "Java is required for the Veracode Pipeline Scanner. Install Java 8+ and add it to PATH."
    exit 1
  }

  # -- Build if needed -------------------------------------------------------
  if (-not $SkipBuild) {
    Write-Host "`n--- Installing dependencies ---" -ForegroundColor Cyan
    npm ci

    Write-Host "`n--- Building TypeScript ---" -ForegroundColor Cyan
    npm run build
  }

  # -- Download pipeline scanner if not cached -------------------------------
  $scannerDir = Join-Path $ProjectRoot ".veracode"
  $scannerJar = Join-Path $scannerDir "pipeline-scan.jar"

  if (-not (Test-Path $scannerJar)) {
    Write-Host "`n--- Downloading Veracode Pipeline Scanner ---" -ForegroundColor Cyan
    New-Item -ItemType Directory -Force -Path $scannerDir | Out-Null

    $zipPath = Join-Path $scannerDir "pipeline-scan-LATEST.zip"
    Invoke-WebRequest -Uri "https://downloads.veracode.com/securityscan/pipeline-scan-LATEST.zip" -OutFile $zipPath
    Expand-Archive -Path $zipPath -DestinationPath $scannerDir -Force
    Remove-Item $zipPath -Force

    if (-not (Test-Path $scannerJar)) {
      Write-Error "Failed to download pipeline scanner. Check https://docs.veracode.com/r/Pipeline_Scan"
      exit 1
    }
  }

  # -- Package source for scanning ------------------------------------------
  Write-Host "`n--- Packaging source for Veracode ---" -ForegroundColor Cyan
  $zipFile = Join-Path $scannerDir "veracode-upload.zip"
  if (Test-Path $zipFile) { Remove-Item $zipFile -Force }

  # Use PowerShell Compress-Archive (available on Windows and pwsh)
  $filesToInclude = @(
    "src",
    "dist",
    "package.json",
    "package-lock.json",
    "tsconfig.json"
  )

  Compress-Archive -Path $filesToInclude -DestinationPath $zipFile -Force
  $zipSize = [math]::Round((Get-Item $zipFile).Length / 1MB, 2)
  Write-Host "  Upload package: $zipFile ($zipSize MB)" -ForegroundColor Green

  # -- Run pipeline scan -----------------------------------------------------
  Write-Host "`n--- Running Veracode Pipeline Scan ---" -ForegroundColor Cyan
  $resultsFile = Join-Path $scannerDir "results.json"

  & java -jar $scannerJar `
    --veracode_api_id $ApiId `
    --veracode_api_key $ApiKey `
    --file $zipFile `
    --issue_details true `
    --json_output_file $resultsFile

  $exitCode = $LASTEXITCODE

  if (Test-Path $resultsFile) {
    Write-Host "`n--- Results saved to: $resultsFile ---" -ForegroundColor Green
    $results = Get-Content $resultsFile | ConvertFrom-Json
    if ($results.findings) {
      $count = $results.findings.Count
      Write-Host "  Findings: $count" -ForegroundColor $(if ($count -gt 0) { "Yellow" } else { "Green" })
    }
  }

  if ($exitCode -ne 0) {
    Write-Host "`nPipeline scan completed with findings (exit code: $exitCode)" -ForegroundColor Yellow
  } else {
    Write-Host "`nPipeline scan passed -- no policy-violating findings." -ForegroundColor Green
  }

  exit $exitCode

} finally {
  Pop-Location
}
