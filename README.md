# Prompt Vault

Selbst gehosteter Speicher für Prompts mit Tags. Die Prompts liegen als Markdown-Dateien (`prompts/<id>.md`, YAML-Frontmatter + Prompt-Text) in diesem Git-Repo; jede Änderung wird committet und gepusht. Es gibt keine Datenbank – die Dateien sind die Wahrheit.

## Zugriffsarten

- **Web-UI** unter `/` (Suche, Tag-Filter, Editor). Das Token wird beim ersten Aufruf abgefragt.
- **REST** unter `/api` (Bearer-Token): `GET /prompts?q=&tags=a,b`, `POST /prompts`, `GET|PUT|DELETE /prompts/:id`, `GET /tags`.
- **MCP** (Streamable HTTP, stateless) unter `POST /mcp` mit den Tools `save_prompt`, `get_prompt`, `search_prompts`, `update_prompt`, `delete_prompt`, `list_tags`.
- `GET /healthz` ohne Auth.

> **Nur hinter einem HTTPS-Reverse-Proxy betreiben.** Das Token wird im Klartext als Bearer-Header übertragen. Der Container lauscht nur auf `127.0.0.1:3000`.

## Deployment

1. Fine-grained Personal Access Token auf GitHub erzeugen: nur Repo `prompt-vault`, Berechtigung *Contents: Read & Write*.
2. `cp .env.example .env` und ausfüllen (`AUTH_TOKEN` z. B. mit `openssl rand -hex 24`, `REPO_URL` mit dem PAT).
3. `docker compose up -d --build`
4. Reverse-Proxy mit HTTPS (z. B. Nginx Proxy Manager, Caddy, Traefik) auf `127.0.0.1:3000` zeigen lassen.

Beim Start klont der Entrypoint das Repo nach `/data/repo` (Volume `vault-data`), setzt die Git-Identität und startet den Server.

## MCP einbinden

```
claude mcp add --transport http prompt-vault https://<domain>/mcp --header "Authorization: Bearer <AUTH_TOKEN>"
```

## Umgebungsvariablen

| Variable | Standard | Bedeutung |
|---|---|---|
| `AUTH_TOKEN` | – (Pflicht, ≥ 16 Zeichen) | Bearer-Token für `/api` und `/mcp` |
| `PORT` | `3000` | Port des Servers |
| `PROMPTS_DIR` | `./prompts` (Image: `/data/repo/prompts`) | Ordner mit den Prompt-Dateien |
| `GIT_ENABLED` | `true` | Änderungen committen |
| `GIT_PUSH` | `false` (Image: `true`) | nach jedem Commit pushen, beim Start `pull --rebase` |
| `REPO_URL` | – (nur Docker, Pflicht) | Clone-URL inkl. PAT |
| `GIT_USER_NAME` / `GIT_USER_EMAIL` | – | Git-Identität im Container |

## Entwicklung

```
npm ci
npm test        # Store-, Git-, REST- und MCP-End-to-End-Tests
npx tsc         # Typprüfung
AUTH_TOKEN=$(openssl rand -hex 24) npm run dev
```
