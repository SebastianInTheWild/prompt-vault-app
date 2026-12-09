<#
  Legt die Entra-ID-App-Registrierung für den Prompt Vault an (Single-Tenant, Web,
  Redirect-URI /auth/callback) samt Unternehmensanwendung und Client-Secret und
  schreibt die Werte in eine JSON-Datei. Das Secret erscheint nicht auf dem Bildschirm.

  Voraussetzung: Modul Microsoft.Graph.Applications (wird bei Bedarf installiert) und
  ein Konto mit Rechten zum Anlegen von App-Registrierungen.

  Aufruf:  .\scripts\entra-app.ps1
           .\scripts\entra-app.ps1 -PublicUrl https://prompt-vault.example.com
#>
param(
    [string]$PublicUrl    = 'https://prompt-vault.example.com',
    [string]$AppName      = 'Prompt Vault',
    [int]   $SecretMonths = 24,
    [string]$OutFile      = (Join-Path $PSScriptRoot '..\entra-app.json')
)

$ErrorActionPreference = 'Stop'
$PublicUrl = $PublicUrl.TrimEnd('/')

if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Applications)) {
    Write-Host 'Installiere Microsoft.Graph.Applications ...'
    Install-Module Microsoft.Graph.Applications -Scope CurrentUser -Force
}
Import-Module Microsoft.Graph.Applications

Connect-MgGraph -Scopes 'Application.ReadWrite.All' -UseDeviceCode -NoWelcome
$ctx      = Get-MgContext
$tenantId = $ctx.TenantId

if (Get-MgApplication -Filter "displayName eq '$AppName'") {
    throw "Es gibt bereits eine App '$AppName'. Bitte löschen oder -AppName ändern."
}

# Microsoft Graph, delegiert: nur User.Read (Anmeldung + Profil)
$graph = @{
    ResourceAppId  = '00000003-0000-0000-c000-000000000000'
    ResourceAccess = @( @{ Id = 'e1fc684b-dfd6-4b01-bbd6-58ee35e41d6e'; Type = 'Scope' } )
}

$app = New-MgApplication -DisplayName $AppName `
    -SignInAudience 'AzureADMyOrg' `
    -Web @{ RedirectUris = @("$PublicUrl/auth/callback") } `
    -RequiredResourceAccess @($graph)

# Ohne Dienstprinzipal (Unternehmensanwendung) schlägt die Anmeldung mit AADSTS700016 fehl
New-MgServicePrincipal -AppId $app.AppId | Out-Null

$end    = (Get-Date).AddMonths($SecretMonths)
$secret = Add-MgApplicationPassword -ApplicationId $app.Id -PasswordCredential @{
    DisplayName = 'Prompt Vault'
    EndDateTime = $end
}

[ordered]@{
    ENTRA_TENANT_ID     = $tenantId
    ENTRA_CLIENT_ID     = $app.AppId
    ENTRA_CLIENT_SECRET = $secret.SecretText
    PUBLIC_URL          = $PublicUrl
    ALLOWED_USERS       = $ctx.Account
    secret_expires      = $end.ToString('yyyy-MM-dd')
    app_object_id       = $app.Id
} | ConvertTo-Json | Set-Content -Path $OutFile -Encoding utf8

Disconnect-MgGraph | Out-Null

Write-Host ''
Write-Host "Fertig. Werte stehen in: $OutFile" -ForegroundColor Green
Write-Host "Diese Werte als Stack-Variablen in Portainer eintragen (ALLOWED_USERS ggf. anpassen, kommagetrennt)." -ForegroundColor Green
Write-Host "Client-Secret läuft ab am: $($end.ToString('dd.MM.yyyy')) – danach neues Secret erzeugen." -ForegroundColor Yellow
Write-Host 'Die Datei enthält das Client-Secret – nach dem Eintragen löschen.' -ForegroundColor Yellow
