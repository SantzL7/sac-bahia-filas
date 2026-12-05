[CmdletBinding()]
param(
    [switch]$SemAbrirNavegador,
    [switch]$MostrarCredenciais,
    [ValidateRange(30, 600)]
    [int]$TempoDockerSegundos = 180
)

$ErrorActionPreference = 'Stop'

function New-SacSecret {
    param([Parameter(Mandatory = $true)][int]$Bytes)

    $buffer = New-Object byte[] $Bytes
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($buffer)
    }
    finally {
        $generator.Dispose()
    }
    return [Convert]::ToBase64String($buffer).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Initialize-SacEnvironment {
    param([Parameter(Mandatory = $true)][string]$Path)

    $values = @{}
    $text = ''
    if (Test-Path -LiteralPath $Path) {
        $text = [System.IO.File]::ReadAllText($Path)
        foreach ($line in ($text -split '\r?\n')) {
            $match = [regex]::Match($line, '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$')
            if ($match.Success) {
                $value = $match.Groups[2].Value.Trim()
                if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
                    $value = $value.Substring(1, $value.Length - 2)
                }
                else {
                    $value = [regex]::Replace($value, '\s+#.*$', '').TrimEnd()
                }
                $values[$match.Groups[1].Value] = $value
            }
        }
    }

    $required = [ordered]@{
        DB_PASSWORD = 24
        DB_API_PASSWORD = 24
        DB_WORKER_PASSWORD = 24
        RABBITMQ_PASSWORD = 24
        RABBITMQ_API_PASSWORD = 24
        RABBITMQ_WORKER_PASSWORD = 24
        JWT_SECRET = 48
        STAFF_PASSWORD = 18
        STAFF_USERNAME = 'atendente'
        AWS_SECRET_ID = ''
        AWS_REGION = 'sa-east-1'
    }

    $added = New-Object 'System.Collections.Generic.List[string]'
    foreach ($key in $required.Keys) {
        if (-not $values.ContainsKey($key)) {
            $value = $required[$key]
            if ($value -is [int]) {
                $value = New-SacSecret -Bytes $value
            }
            $values[$key] = [string]$value
            $added.Add(('{0}={1}' -f $key, $value))
        }
    }

    if ($added.Count -gt 0) {
        if ($text -and -not $text.EndsWith("`n")) {
            $text += "`r`n"
        }
        $text += ($added -join "`r`n") + "`r`n"
        [System.IO.File]::WriteAllText($Path, $text, (New-Object System.Text.UTF8Encoding($false)))
    }

    foreach ($key in $required.Keys) {
        if ($key -in @('AWS_SECRET_ID', 'AWS_REGION')) {
            continue
        }
        if ([string]::IsNullOrWhiteSpace($values[$key]) -or $values[$key] -eq 'CHANGE_ME') {
            throw "A chave $key no .env esta vazia ou ainda usa o valor de exemplo. Corrija essa chave preservando as credenciais dos volumes existentes."
        }
    }

    return $values
}

function Protect-SacOutput {
    param(
        [AllowEmptyString()][string]$Text,
        [hashtable]$EnvironmentValues = @{}
    )

    $result = $Text
    foreach ($key in @('DB_PASSWORD', 'DB_API_PASSWORD', 'DB_WORKER_PASSWORD', 'RABBITMQ_PASSWORD', 'RABBITMQ_API_PASSWORD', 'RABBITMQ_WORKER_PASSWORD', 'JWT_SECRET', 'STAFF_PASSWORD')) {
        if ($EnvironmentValues.ContainsKey($key)) {
            $secret = [string]$EnvironmentValues[$key]
            if ($secret) {
                $result = $result.Replace($secret, '[oculto]')
            }
        }
    }
    return $result
}

function Find-SacDocker {
    $command = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }

    $candidates = @()
    if ($env:LOCALAPPDATA) {
        $candidates += Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin\docker.exe'
    }
    if ($env:ProgramFiles) {
        $candidates += Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
    }
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }
    throw 'Docker Desktop nao encontrado. Instale-o com o plugin Compose v2 e suporte a conteineres Linux antes de iniciar.'
}

function Test-SacDockerReady {
    param([Parameter(Mandatory = $true)][string]$Docker)

    try {
        $previousPreference = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $version = & $Docker info --format '{{.ServerVersion}}' 2>$null
        return ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace(($version -join '')))
    }
    catch {
        return $false
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }
}

function Wait-SacDocker {
    param(
        [Parameter(Mandatory = $true)][string]$Docker,
        [Parameter(Mandatory = $true)][int]$TimeoutSeconds
    )

    if (Test-SacDockerReady -Docker $Docker) {
        return
    }

    $desktopCandidates = @()
    if ($env:LOCALAPPDATA) {
        $desktopCandidates += Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\Docker Desktop.exe'
    }
    if ($env:ProgramFiles) {
        $desktopCandidates += Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
    }
    $desktop = $desktopCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($desktop) {
        Write-Host 'Abrindo o Docker Desktop e aguardando o motor de conteineres...'
        Start-Process -FilePath $desktop -WindowStyle Hidden | Out-Null
    }
    else {
        Write-Host 'Aguardando o Docker. Se necessario, abra o Docker Desktop.'
    }

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        Start-Sleep -Seconds 3
        if (Test-SacDockerReady -Docker $Docker) {
            return
        }
    } while ([DateTime]::UtcNow -lt $deadline)

    throw "O Docker nao ficou disponivel em $TimeoutSeconds segundos. Confira se o Docker Desktop iniciou com conteineres Linux e execute novamente."
}

function Show-SacStaffCredentials {
    param([Parameter(Mandatory = $true)][hashtable]$EnvironmentValues)

    if (-not [Environment]::UserInteractive -or [Console]::IsOutputRedirected) {
        Write-Host 'Credenciais nao exibidas: use -MostrarCredenciais em um terminal interativo local.'
        return
    }
    Write-Host ''
    Write-Host 'Acesso local de demonstracao. Nao grave nem compartilhe esta parte da tela.'
    Write-Host ('Usuario: {0}' -f $EnvironmentValues['STAFF_USERNAME'])
    Write-Host ('Senha:   {0}' -f $EnvironmentValues['STAFF_PASSWORD'])
}

function Start-SacApplication {
    param(
        [switch]$SkipBrowser,
        [switch]$ShowCredentials,
        [int]$DockerTimeoutSeconds = 180
    )

    $root = Split-Path -Parent $PSScriptRoot
    $environmentValues = @{}
    Push-Location -LiteralPath $root
    try {
        Write-Host 'SAC Bahia - ambiente local de demonstracao'
        $docker = Find-SacDocker
        Wait-SacDocker -Docker $docker -TimeoutSeconds $DockerTimeoutSeconds
        $env:PATH = (Split-Path -Parent $docker) + [IO.Path]::PathSeparator + $env:PATH
        $environmentValues = Initialize-SacEnvironment -Path (Join-Path $root '.env')

        Write-Host 'Preparando os servicos. O primeiro build precisa de internet e pode levar alguns minutos...'
        $previousPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            & $docker compose --profile observabilidade up -d --build --scale api=2 --wait --wait-timeout 180 2>&1 | ForEach-Object {
                Write-Host (Protect-SacOutput -Text $_.ToString() -EnvironmentValues $environmentValues)
            }
            $composeExitCode = $LASTEXITCODE
        }
        finally {
            $ErrorActionPreference = $previousPreference
        }
        if ($composeExitCode -ne 0) {
            throw 'O Compose nao concluiu a inicializacao. Confira as mensagens acima e execute novamente. Os volumes foram preservados.'
        }

        Write-Host ''
        Write-Host 'Sistema disponivel em https://localhost:8443'
        Write-Host 'O certificado local e autoassinado. Na primeira visita, confirme manualmente a excecao de desenvolvimento no navegador.'
        Write-Host 'O script nao instala certificados nem altera a confianca do Windows.'
        Write-Host 'Logs: http://localhost:8081'
        if ($ShowCredentials) {
            Show-SacStaffCredentials -EnvironmentValues $environmentValues
        }
        else {
            Write-Host 'Para consultar o acesso de Atendimento neste console: .\iniciar.bat -MostrarCredenciais'
        }
        if (-not $SkipBrowser) {
            Start-Process 'https://localhost:8443' | Out-Null
        }
        return 0
    }
    catch {
        Write-Host (Protect-SacOutput -Text ('Falha: ' + $_.Exception.Message) -EnvironmentValues $environmentValues) -ForegroundColor Red
        return 1
    }
    finally {
        Pop-Location
    }
}

# Dot-sourcing exposes the helpers for a focused local check without starting services.
if ($MyInvocation.InvocationName -ne '.') {
    $result = Start-SacApplication -SkipBrowser:$SemAbrirNavegador -ShowCredentials:$MostrarCredenciais -DockerTimeoutSeconds $TempoDockerSegundos
    exit $result
}
