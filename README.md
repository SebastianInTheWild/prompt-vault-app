# Prompt Vault

Selbst gehosteter Speicher für Prompts mit Tags. Die Prompts liegen als Markdown-Dateien (`prompts/<id>.md`, YAML-Frontmatter + Prompt-Text) in diesem Git-Repo; jede Änderung wird committet und gepusht. Es gibt keine Datenbank – die Dateien sind die Wahrheit.

## Zugriffsarten

- **Web-UI** unter `/` (Suche, Tag-Filter, Editor). Anmeldung über Microsoft Entra ID; ohne Entra-Konfiguration wird der `AUTH_TOKEN` abgefragt.
- **REST** unter `/api` (Bearer-Token oder Web-Session): `GET /prompts?q=&tags=a,b`, `POST /prompts`, `GET|PUT|DELETE /prompts/:id`, `GET /tags`.
- **MCP** (Streamable HTTP, stateless) unter `POST /mcp` (nur Bearer-Token) mit den Tools `save_prompt`, `get_prompt`, `search_prompts`, `update_prompt`, `delete_prompt`, `list_tags`.
- `GET /healthz` ohne Auth.

## Anmeldung über Entra ID und API-Tokens

Du meldest dich in der Web-UI mit deinem Microsoft-Konto an und erzeugst dort persönliche **API-Tokens** (`pvt_…`) für MCP und REST. Tokens werden nur als SHA-256-Hash in `/data/tokens.json` gespeichert (Volume, nicht im Git-Repo), sind einzeln widerrufbar und laufen nach 30/90/365 Tagen ab (oder nie). Ein Token kann selbst keine Tokens verwalten.

Einrichtung:

1. App-Registrierung anlegen: `pwsh .\scripts\entra-app.ps1` (Device-Code-Login, legt App, Unternehmensanwendung und Secret an, schreibt `entra-app.json`; Datei danach löschen).
2. Die Werte als Umgebungsvariablen setzen: `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`, `PUBLIC_URL`, `ALLOWED_USERS`.
3. Neu starten, in der UI anmelden, unten links **Tokens** öffnen und ein Token erzeugen. Die UI zeigt direkt den fertigen `claude mcp add`-Befehl.

Sicherheit: Login per Authorization-Code-Flow mit PKCE, `state` und `nonce`; die ID-Token-Signatur wird gegen die Entra-Schlüssel geprüft, Mandant und Audience werden kontrolliert. Wer nicht in `ALLOWED_USERS` steht, kommt nicht hinein (der Dienst startet ohne diese Liste gar nicht erst). Die Session ist ein signiertes HttpOnly-Cookie (8 Stunden, SameSite=Lax); Schreibzugriffe per Cookie brauchen zusätzlich den Header `X-Requested-With: prompt-vault`. Das Cookie gilt nicht für `/mcp`.

> **Nur hinter einem HTTPS-Reverse-Proxy betreiben.** Das Token wird im Klartext als Bearer-Header übertragen. Der Container lauscht nur auf `127.0.0.1:3000`.

## Deployment

1. Fine-grained Personal Access Token auf GitHub erzeugen: nur Repo `prompt-vault`, Berechtigung *Contents: Read & Write*.
2. `cp .env.example .env` und ausfüllen (Entra-Werte bzw. `AUTH_TOKEN` z. B. mit `openssl rand -hex 24`, `GITHUB_TOKEN` mit dem PAT als reinen Token).
3. `docker compose up -d --build`
4. Reverse-Proxy mit HTTPS (z. B. Nginx Proxy Manager, Caddy, Traefik) auf `127.0.0.1:3000` zeigen lassen.

Beim Start klont der Entrypoint das Repo nach `/data/repo` (Volume `vault-data`), setzt die Git-Identität und startet den Server.

## MCP einbinden

```
claude mcp add --transport http prompt-vault https://<domain>/mcp --header "Authorization: Bearer <API-Token aus der UI>"
```

## Umgebungsvariablen

| Variable | Standard | Bedeutung |
|---|---|---|
| `ENTRA_TENANT_ID` / `ENTRA_CLIENT_ID` / `ENTRA_CLIENT_SECRET` | – | Entra-Anmeldung (alle drei zusammen mit `PUBLIC_URL` und `ALLOWED_USERS`) |
| `PUBLIC_URL` | – | Öffentliche Adresse ohne Slash, Redirect-URI ist `<PUBLIC_URL>/auth/callback` |
| `ALLOWED_USERS` | – | Erlaubte Konten (UPN/E-Mail oder Objekt-ID, kommagetrennt) |
| `AUTH_TOKEN` | – (≥ 16 Zeichen) | Optionaler fester Token für `/api` und `/mcp`; Pflicht, wenn Entra nicht konfiguriert ist |
| `DATA_DIR` | `./data` (Image: `/data`) | Ablage für `tokens.json` und `session-secret` |
| `TOKENS_FILE` / `SESSION_SECRET` | – | Optional: eigener Pfad bzw. fester Session-Schlüssel (≥ 32 Zeichen) |
| `PORT` | `3000` | Port des Servers |
| `PROMPTS_DIR` | `./prompts` (Image: `/data/repo/prompts`) | Ordner mit den Prompt-Dateien |
| `GIT_ENABLED` | `true` | Änderungen committen |
| `GIT_PUSH` | `false` (Image: `true`) | nach jedem Commit pushen, beim Start `pull --rebase` |
| `REPO_URL` | – (nur Docker, Pflicht) | Clone-URL ohne Zugangsdaten, z. B. `https://github.com/SebastianInTheWild/prompt-vault.git` |
| `GITHUB_TOKEN` | – (nur Docker) | Nur das PAT (Contents: Read & Write). Wird per Git-Credential-Helper zur Laufzeit eingesetzt und steht nicht in der URL. Ohne diese Variable muss `REPO_URL` die Zugangsdaten enthalten. |
| `GIT_USER_NAME` / `GIT_USER_EMAIL` | – | Git-Identität im Container |

## Entwicklung

```
npm ci
npm test        # Store-, Git-, REST- und MCP-End-to-End-Tests
npx tsc         # Typprüfung
AUTH_TOKEN=$(openssl rand -hex 24) npm run dev
```
