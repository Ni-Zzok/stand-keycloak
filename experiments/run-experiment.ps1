$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker command failed: $LASTEXITCODE" }
}

$env:KEYCLOAK_EXPERIMENT_PROJECT = 'keycloak-bench-' + (Get-Date -Format 'yyyyMMddHHmmss')
$benchArgs = @('compose', '-p', $env:KEYCLOAK_EXPERIMENT_PROJECT, '-f', 'compose.yaml', '-f', 'experiments/compose.yaml')

node experiments/prepare-realms.mjs
if ($LASTEXITCODE -ne 0) { throw 'Realm preparation failed' }
Invoke-Docker compose build bff web

try {
    Invoke-Docker compose stop
    Invoke-Docker @benchArgs up -d --no-build --wait --wait-timeout 240
    $query = "SELECT r.name AS realm, c.credential_data::jsonb AS parameters, count(*) FROM credential c JOIN user_entity u ON c.user_id=u.id JOIN realm r ON u.realm_id=r.id WHERE c.type='password' AND r.name IN ('bench-argon2','bench-pbkdf2') GROUP BY 1,2 ORDER BY 1;"
    $credentials = & docker @benchArgs exec -T db psql -U keycloak -d keycloak -c $query
    if ($LASTEXITCODE -ne 0) { throw 'Credential metadata query failed' }
    $credentials | Set-Content -Encoding UTF8 experiments/credential-metadata.txt
    $credentials | Write-Output
    node experiments/run.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Load experiment failed' }
    $run = Get-ChildItem -LiteralPath experiments/data -Directory | Sort-Object Name -Descending | Select-Object -First 1
    node experiments/summarize.mjs $run.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Summary generation failed' }
} finally {
    try { Invoke-Docker @benchArgs down } finally {
        Invoke-Docker compose up -d --no-build --wait --wait-timeout 240
        Invoke-Docker compose ps
        Remove-Item Env:KEYCLOAK_EXPERIMENT_PROJECT -ErrorAction SilentlyContinue
    }
}
