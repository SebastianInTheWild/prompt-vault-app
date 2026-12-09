# Prompt Vault

Selbst gehosteter Speicher für Prompts mit Tags. KI-Clients (z. B. Claude) speichern und lesen Prompts per **MCP**, du pflegst sie in einer **Web-UI** oder per **REST**. Die Prompts liegen als Markdown-Dateien (`prompts/<id>.md`, YAML-Frontmatter + Text) in einem **eigenen, privaten Git-Repo**; jede Änderung wird committet und gepusht. Es gibt keine Datenbank – die Dateien sind die Wahrheit.

## Zwei Repos: Code und Daten

| Repo | Sichtbarkeit | Inhalt |
|---|---|---|
| dieses Repo | öffentlich | Code, Dockerfile, Compose-Dateien, Skripte |
| ein Daten-Repo (z. B. `prompt-vault-data`) | **privat** | nur die Prompts (`prompts/*.md`) |

Zugangsdaten gehören in keines der beiden Repos. Das Zugriffs-Token braucht Rechte **nur auf das Daten-Repo**.

## Schnellstart

1. Ein **privates** Daten-Repo anlegen und ein Fine-grained Personal Access Token erzeugen (nur dieses Repo, *Contents: Read & Write*).
2. Container starten (`docker compose up -d --build`, siehe unten) und hinter einen HTTPS-Reverse-Proxy stellen.
3. Die Web-Oberfläche öffnen. Ist noch nichts konfiguriert, startet der **Einrichtungsassistent**. Er fragt den **Setup-Code** ab, den der Container beim Start ins Log schreibt (Zeile „EINRICHTUNGSMODUS“).
4. Im Assistenten: Daten-Repo und Token eintragen, dann die **Entra-Anbindung** anlegen lassen (oder eine vorhandene App eintragen).
5. Anmelden, unten links **Tokens** öffnen, ein MCP-Token erzeugen und den fertigen Befehl kopieren.

Danach pflegst du alles unter **Einstellungen** (nur für Administratoren). Umgebungsvariablen sind optional und überschreiben die Einstellungen; so gesetzte Felder sind in der Oberfläche gesperrt.

> **Nur hinter einem HTTPS-Reverse-Proxy betreiben.** Tokens laufen als Bearer-Header, das Session-Cookie ist nur mit HTTPS sicher.

## Zugriffsarten

- **Web-UI** unter `/` (Suche, Tag-Filter, Editor), Einrichtung unter `/setup.html`, Einstellungen unter `/settings.html`.
- **REST** unter `/api` (Bearer-Token oder Web-Session): `GET /prompts?q=&tags=a,b`, `POST /prompts`, `GET|PUT|DELETE /prompts/:id`, `GET /tags`.
- **MCP** (Streamable HTTP, stateless) unter `POST /mcp` (nur Bearer-Token) mit den Tools `save_prompt`, `get_prompt`, `search_prompts`, `update_prompt`, `delete_prompt`, `list_tags`.
- `GET /healthz` ohne Auth.

## MCP einbinden

```
claude mcp add --transport http prompt-vault https://<domain>/mcp --header "Authorization: Bearer <API-Token aus der UI>"
```

## Anmeldung über Entra ID und API-Tokens

Du meldest dich mit deinem Microsoft-Konto an und erzeugst in der UI persönliche **API-Tokens** (`pvt_…`) für MCP und REST. Tokens liegen nur als SHA-256-Hash in `/data/tokens.json`, sind einzeln widerrufbar und laufen nach 30/90/365 Tagen ab (oder nie). Ein Token kann selbst keine Tokens oder Einstellungen verwalten.

**Entra-App anlegen lassen:** Im Einrichtungsassistenten startest du eine Geräte-Anmeldung mit einem Entra-Administrator-Konto. Die App legt per Microsoft Graph die App-Registrierung (Single-Tenant), die Rollen *Prompt Vault Benutzer* und *Administrator*, die Unternehmensanwendung (mit „Zuweisung erforderlich“) und ein Client-Secret an und weist dein Konto beiden Rollen zu. Das Admin-Token wird nicht gespeichert. Dasselbe macht `scripts/entra-app.ps1` auf der Kommandozeile (idempotent). Du kannst auch eine vorhandene App von Hand eintragen.

**Wer Zugang hat, pflegst du in Entra:** Entra-Portal → Unternehmensanwendungen → *Prompt Vault* → *Benutzer und Gruppen*. Der Vault verlangt die Rolle im ID-Token und prüft das selbst. Administratoren (Einstellungen) sind Inhaber der Administratorrolle oder in der Administratorenliste. Ist noch gar kein Administrator festgelegt (z. B. bei Konfiguration nur über Umgebungsvariablen), wird der erste berechtigte Benutzer, der sich anmeldet, Administrator und gemerkt – melde dich dann als Erster selbst an.

Hinweis: Entzieht man jemandem die Rolle, kann er sich nicht mehr anmelden und keine neuen Tokens erzeugen. Bereits ausgestellte API-Tokens gelten aber bis zu ihrem Ablauf weiter; halte die Gültigkeit kurz oder entferne den Token in `/data/tokens.json`.

**Sicherheit:** Login per Authorization-Code-Flow mit PKCE, `state` und `nonce`; die ID-Token-Signatur wird gegen die Entra-Schlüssel geprüft, Mandant und Audience kontrolliert. Die Session ist ein signiertes HttpOnly-Cookie (8 Stunden, SameSite=Lax); Schreibzugriffe per Cookie brauchen zusätzlich den Header `X-Requested-With: prompt-vault`; das Cookie gilt nicht für `/mcp`. Der Einrichtungsmodus ist nur offen, solange keine Anmeldung konfiguriert ist, und nur mit Setup-Code (nach 8 Fehlversuchen 1 Minute gesperrt); danach schließt er sich selbst. Geheimnisse (Entra-Secret, Git-Token) liegen in `/data/settings.json` mit AES-256-GCM verschlüsselt (Schlüssel: `SETTINGS_KEY`, sonst das Session-Secret im selben Ordner – das schützt vor versehentlichem Mitkopieren der Datei, nicht vor Zugriff auf das Volume). Repo-URLs sind nur als `https://` erlaubt. Fehlermeldungen enthalten nie Token.

## Deployment

```
docker compose up -d --build        # lokal; Port nur auf 127.0.0.1:3000
```

Für Portainer: `docker-compose.portainer.yml` (Netzwerk `ProxyNetwork`, kein veröffentlichter Port, erwartet ein vorab gebautes Image `prompt-vault:local`). Das Volume `/data` enthält `settings.json`, `tokens.json`, `session-secret` und den Klon des Daten-Repos (`/data/repo`). Ändert sich die Repo-URL, wird der alte Klon als `repo.alt-<zeit>` beiseitegelegt, nie gelöscht.

Alternativ ohne Oberfläche: alles per Umgebungsvariablen setzen (siehe Tabelle) und Entra mit `scripts/entra-app.ps1 -PublicUrl https://<domain>` einrichten.

## Umgebungsvariablen (alle optional)

Eine gesetzte Variable hat Vorrang vor den Einstellungen in der Oberfläche. Leere Werte zählen als „nicht gesetzt“.

| Variable | Bedeutung |
|---|---|
| `REPO_URL` | Clone-URL des privaten Daten-Repos (ohne Zugangsdaten) |
| `GITHUB_TOKEN` | Nur das PAT (Contents: Read & Write); wird per Credential-Helper zur Laufzeit eingesetzt, nie in URL oder `.git/config` |
| `GIT_USER_NAME` / `GIT_USER_EMAIL` | Git-Identität für die Commits |
| `ENTRA_TENANT_ID` / `ENTRA_CLIENT_ID` / `ENTRA_CLIENT_SECRET` | Entra-Anmeldung |
| `PUBLIC_URL` | Öffentliche Adresse ohne Slash; Redirect-URI ist `<PUBLIC_URL>/auth/callback` (fehlt sie, wird sie aus der Anfrage abgeleitet) |
| `REQUIRED_ROLE` | App-Rolle für Benutzer (Standard `PromptVault.User`; `none` schaltet die Prüfung ab) |
| `ADMIN_ROLE` / `ADMIN_USERS` | Administratorrolle bzw. Administratoren (UPN/E-Mail oder Objekt-ID, kommagetrennt) |
| `ALLOWED_USERS` | Zusätzlich erlaubte Konten (kommagetrennt) |
| `AUTH_TOKEN` | Optionaler fester Notfall-Token (≥ 16 Zeichen); gibt Zugriff auf API und Einstellungen |
| `SETUP_CODE` | Fester Setup-Code statt eines zufälligen pro Start |
| `SETTINGS_KEY` | Eigener Schlüssel für die Verschlüsselung gespeicherter Geheimnisse |
| `DATA_DIR` | Datenordner (Standard `./data`, im Image `/data`) |
| `PORT` | Port (Standard 3000) |
| `PROMPTS_DIR`, `GIT_ENABLED`, `GIT_PUSH` | Nur Entwicklung: festen Prompt-Ordner statt Daten-Repo nutzen |

## Entwicklung

```
npm ci
npm test        # Speicher, Git, Auth, Einrichtung (mit Mock für Entra/Graph), Einstellungen, REST, MCP
npx tsc         # Typprüfung
DATA_DIR=./data PROMPTS_DIR=./prompts GIT_ENABLED=false AUTH_TOKEN=$(openssl rand -hex 24) npm run dev
```
