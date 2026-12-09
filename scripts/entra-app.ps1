<#
  Richtet die Entra-ID-Anmeldung für den Prompt Vault ein und kann beliebig oft laufen:

    * App-Registrierung (Single-Tenant, Web, Redirect-URI <PublicUrl>/auth/callback) anlegen,
      falls es sie unter diesem Namen noch nicht gibt
    * App-Rolle "PromptVault.User" ergänzen
    * Unternehmensanwendung anlegen und "Zuweisung erforderlich" einschalten
    * das angemeldete Konto der Rolle zuweisen
    * mit -NeuesSecret (oder bei neuer App) ein Client-Secret erzeugen und in eine JSON-Datei
      schreiben (erscheint nicht auf dem Bildschirm)

  Danach pflegst du den Zugang im Entra-Portal:
    Unternehmensanwendungen > Prompt Vault > Benutzer und Gruppen > Benutzer/Gruppe hinzufügen

  Voraussetzung: Modul Microsoft.Graph.Applications (wird bei Bedarf installiert) und ein Konto,
  das App-Registrierungen und App-Rollenzuweisungen verwalten darf.

  Aufruf:  .\scripts\entra-app.ps1
           .\scripts\entra-app.ps1 -NeuesSecret
           .\scripts\entra-app.ps1 -PublicUrl https://prompt-vault.example.com
#>
param(
    [string]$PublicUrl    = 'https://prompt-vault.example.com',
    [string]$AppName      = 'Prompt Vault',
    [string]$RoleValue    = 'PromptVault.User',
    [int]   $SecretMonths = 24,
    [switch]$NeuesSecret,
    [string]$OutFile      = (Join-Path $PSScriptRoot '..\entra-app.json')
)

$ErrorActionPreference = 'Stop'
$PublicUrl = $PublicUrl.TrimEnd('/')
$redirect  = "$PublicUrl/auth/callback"

if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Applications)) {
    Write-Host 'Installiere Microsoft.Graph.Applications ...'
    Install-Module Microsoft.Graph.Applications -Scope CurrentUser -Force
}
Import-Module Microsoft.Graph.Applications

Connect-MgGraph -Scopes 'Application.ReadWrite.All', 'AppRoleAssignment.ReadWrite.All' -UseDeviceCode -NoWelcome
$ctx      = Get-MgContext
$tenantId = $ctx.TenantId
$me       = Invoke-MgGraphRequest -Method GET -Uri 'https://graph.microsoft.com/v1.0/me?$select=id,userPrincipalName,displayName'

# --- App-Registrierung -------------------------------------------------------------------------
$app = Get-MgApplication -Filter "displayName eq '$AppName'" | Select-Object -First 1
$neu = $false
if (-not $app) {
    $graph = @{
        ResourceAppId  = '00000003-0000-0000-c000-000000000000'
        ResourceAccess = @( @{ Id = 'e1fc684b-dfd6-4b01-bbd6-58ee35e41d6e'; Type = 'Scope' } )   # User.Read
    }
    $app = New-MgApplication -DisplayName $AppName -SignInAudience 'AzureADMyOrg' `
        -Web @{ RedirectUris = @($redirect) } -RequiredResourceAccess @($graph)
    $neu = $true
    Write-Host "App-Registrierung '$AppName' angelegt."
} else {
    Write-Host "App-Registrierung '$AppName' existiert bereits - ergänze fehlende Teile."
    $uris = @($app.Web.RedirectUris)
    if ($uris -notcontains $redirect) {
        Update-MgApplication -ApplicationId $app.Id -Web @{ RedirectUris = @($uris + $redirect) }
        Write-Host "Redirect-URI $redirect ergänzt."
    }
}

# --- App-Rolle ---------------------------------------------------------------------------------
$role = @($app.AppRoles) | Where-Object { $_.Value -eq $RoleValue } | Select-Object -First 1
if (-not $role) {
    $roleId = [guid]::NewGuid().ToString()
    $bestehend = @($app.AppRoles | ForEach-Object {
        @{ Id = $_.Id; AllowedMemberTypes = @($_.AllowedMemberTypes); Description = $_.Description
           DisplayName = $_.DisplayName; IsEnabled = $_.IsEnabled; Value = $_.Value }
    })
    $neueRolle = @{
        Id = $roleId; AllowedMemberTypes = @('User'); IsEnabled = $true; Value = $RoleValue
        DisplayName = 'Prompt Vault Benutzer'; Description = 'Darf den Prompt Vault nutzen und API-Tokens erzeugen.'
    }
    Update-MgApplication -ApplicationId $app.Id -AppRoles @($bestehend + $neueRolle)
    Write-Host "App-Rolle $RoleValue angelegt."
} else {
    $roleId = $role.Id
    Write-Host "App-Rolle $RoleValue vorhanden."
}

# --- Unternehmensanwendung: Zuweisung erforderlich ---------------------------------------------
# Ohne Dienstprinzipal schlägt die Anmeldung mit AADSTS700016 fehl.
$sp = Get-MgServicePrincipal -Filter "appId eq '$($app.AppId)'" | Select-Object -First 1
if (-not $sp) {
    $sp = New-MgServicePrincipal -AppId $app.AppId
    Write-Host 'Unternehmensanwendung angelegt.'
}
if (-not $sp.AppRoleAssignmentRequired) {
    Update-MgServicePrincipal -ServicePrincipalId $sp.Id -AppRoleAssignmentRequired:$true
    Write-Host 'Zuweisung erforderlich: eingeschaltet.'
}

# --- angemeldetes Konto der Rolle zuweisen -----------------------------------------------------
$zugewiesen = Get-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $sp.Id -All |
    Where-Object { $_.PrincipalId -eq $me.id -and $_.AppRoleId -eq $roleId }
if (-not $zugewiesen) {
    New-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $sp.Id `
        -PrincipalId $me.id -ResourceId $sp.Id -AppRoleId $roleId | Out-Null
    Write-Host "Konto $($me.userPrincipalName) der Rolle zugewiesen."
} else {
    Write-Host "Konto $($me.userPrincipalName) ist der Rolle bereits zugewiesen."
}

# --- Client-Secret -----------------------------------------------------------------------------
$secretText = $null
$end = $null
if ($neu -or $NeuesSecret) {
    $end    = (Get-Date).AddMonths($SecretMonths)
    $secret = Add-MgApplicationPassword -ApplicationId $app.Id -PasswordCredential @{
        DisplayName = 'Prompt Vault'; EndDateTime = $end
    }
    $secretText = $secret.SecretText
}

$out = [ordered]@{
    ENTRA_TENANT_ID = $tenantId
    ENTRA_CLIENT_ID = $app.AppId
    PUBLIC_URL      = $PublicUrl
    REQUIRED_ROLE   = $RoleValue
    app_object_id   = $app.Id
}
if ($secretText) {
    $out.ENTRA_CLIENT_SECRET = $secretText
    $out.secret_expires      = $end.ToString('yyyy-MM-dd')
}
$out | ConvertTo-Json | Set-Content -Path $OutFile -Encoding utf8

Disconnect-MgGraph | Out-Null

Write-Host ''
Write-Host "Fertig. Werte stehen in: $OutFile" -ForegroundColor Green
if ($secretText) {
    Write-Host "Client-Secret läuft ab am: $($end.ToString('dd.MM.yyyy')) - danach mit -NeuesSecret ein neues erzeugen." -ForegroundColor Yellow
    Write-Host 'Die Datei enthält das Client-Secret - nach dem Eintragen in Portainer löschen.' -ForegroundColor Yellow
} else {
    Write-Host 'Es wurde kein neues Secret erzeugt (App existierte schon). Mit -NeuesSecret kannst du eins anlegen.' -ForegroundColor Yellow
}
Write-Host 'Weitere Benutzer: Entra-Portal > Unternehmensanwendungen > Prompt Vault > Benutzer und Gruppen.' -ForegroundColor Green
