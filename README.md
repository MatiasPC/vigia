# Vigía

A small, self-hosted error hub for AI agents. Your apps report unexpected errors to it; coding agents (Claude Code, Codex, ...) read, triage and manage everything through MCP or a REST API. It runs on a single Cloudflare Worker with D1 on Cloudflare's free plan, with per-project ingest limits (60 events a minute, 2000 a day) so one project's error storm cannot use up the free quotas; see [Limits](#limits).

- **Ingest**: `POST /api/v1/events` with a per-project `vgi_...` token. Events are grouped by fingerprint and redacted for emails and long digit runs.
- **Agent API + MCP**: projects, a service/component catalog, events, groups, tokens. Ten MCP tools mirror the REST API.
- **Agent-first docs**: the hub serves `/integrate.md` (an integration guide a coding agent follows end to end), `/llms.txt` and `/api/v1/openapi.json`.
- **Zero-dependency reporter**: `/snippets/reporter.ts`, one file for Node, Edge and Deno.

Integrating a project is one message to your coding agent:

> Integrate Vigía in this project: `https://<your-hub>/integrate.md`

## Quickstart (5 minutes, local)

```bash
npm i
cp .dev.vars.example .dev.vars
npm run gen-token                # writes new vga_ (admin) and vgr_ (read-only) tokens to ~/.config/vigia/*.new (mode 600) and prints how to add them to .dev.vars; it never prints the values
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

The agent token must be at least 24 characters and **must not start with `vgi_` or `vgr_`** (`vgi_` is reserved for project ingest tokens, `vgr_` for the optional read-only `AGENT_READ_TOKEN`, which works only for GET routes and the read MCP tools; the hub rejects the wrong token type if you mix them up).

```bash
export HUB=http://localhost:8787
export AGENT_TOKEN=vga_...

# 1. Create a project (returns its first ingest token, shown once)
curl -s -X POST $HUB/api/v1/projects \
  -H "Authorization: Bearer $AGENT_TOKEN" -H "Content-Type: application/json" \
  -d '{"slug":"demo","name":"Demo app"}'

# 2. Send an event with the ingest token from step 1
curl -s -X POST $HUB/api/v1/events \
  -H "Authorization: Bearer vgi_..." -H "Content-Type: application/json" \
  -d '{"service":"web","component":"home","type":"error","severity":"error","message":"Something failed"}'

# 3. Triage: what is failing most in the last 24 hours
curl -s "$HUB/api/v1/events/groups?project=demo&since=24h" -H "Authorization: Bearer $AGENT_TOKEN"
```

## Deploy to Cloudflare

```bash
npx wrangler login
npx wrangler d1 create vigia                          # copy the database_id into wrangler.jsonc
npx wrangler d1 migrations apply vigia --remote
npx wrangler secret put AGENT_TOKEN < ~/.config/vigia/agent-token.new             # from npm run gen-token
npx wrangler secret put AGENT_READ_TOKEN < ~/.config/vigia/agent-read-token.new   # optional: read-only agents
npm run deploy
```

`PUBLIC_URL` in `wrangler.jsonc` (`vars`) is the URL the hub prints in its guide, `llms.txt`, OpenAPI and MCP texts (never the request's Host); change it if you deploy under another name or a custom domain. The hub only answers https: a tokenless plain-http `GET`/`HEAD` gets a `308` to https; any plain-http request carrying a token, and any other method, gets `403 https_required` (rotate a token sent that way). Loopback hosts are exempt for `wrangler dev`.

## Connect your agent

```bash
claude mcp add --transport http vigia https://<your-hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"
```

Other agents can use the same information by URL: `/llms.txt` (API map), `/integrate.md`, `/api/v1/openapi.json`. A Claude Code skill that triggers on "integrate Vigía" lives in [`skills/vigia`](skills/vigia/SKILL.md): copy it to `~/.claude/skills/vigia/`.

## Limits

Each project may send **60 events a minute** and **2000 events per UTC day**. These keep the hub inside the free D1 and Workers quotas even during an error storm, or if someone floods an app's public client-error route.

| Past the limit | The hub answers |
| --- | --- |
| 60 events in the current minute | `429 rate_limited`, `Retry-After` = seconds until the next minute |
| 2000 events today (UTC) | `429 daily_budget_exceeded` until 00:00 UTC, `Retry-After` = seconds until then. The first refusal of the day stores one `critical` event in the project (`vigia` / `ingest-budget`), so you find out |

Refused events are neither stored nor counted, and refusals write nothing to D1 apart from that one alert. The reporter backs off by itself: after a 429 it pauses for `Retry-After`, and it sends at most 30 events a minute per process (the rest only go to the app's console). Both numbers are constants in `src/config.ts` (`RATE_LIMIT_PER_MINUTE`, `DAILY_EVENT_BUDGET`).

## Tokens

| Token | Format | Use |
| --- | --- | --- |
| Agent | `vga_...` (your choice, at least 24 chars, never `vgi_`) | Everything except ingest: projects, tokens, components, reading events, `/mcp` |
| Ingest | `vgi_...` (one or more per project) | Only `POST /api/v1/events`, from your app's server. Never expose it to a browser |

## Roadmap

- Daily digest endpoint for an agent to read what changed overnight.
- Monitors: HTTP health checks, provider status pages, job heartbeats.
- Urgent notifications over Telegram.

## License

MIT, see [LICENSE](LICENSE).

---

## Español

Vigía es un hub de errores chico y autoalojado, pensado para agentes de IA. Tus apps le reportan los errores inesperados y los agentes de código (Claude Code, Codex, ...) los leen, los priorizan y administran todo por MCP o por una API REST. Corre en un único Cloudflare Worker con D1 en el plan gratuito de Cloudflare, con límites de ingesta por proyecto (60 eventos por minuto y 2000 por día) para que la tormenta de errores de un proyecto no agote las cuotas gratis; ver [Límites](#límites).

- **Ingesta**: `POST /api/v1/events` con un token `vgi_...` por proyecto. Los eventos se agrupan por fingerprint y se les tapan los emails y las secuencias largas de dígitos.
- **API de agente + MCP**: proyectos, catálogo de service/component, eventos, grupos y tokens. Diez tools MCP replican la API REST.
- **Documentación para agentes**: el hub sirve `/integrate.md` (una guía que un agente de código sigue de punta a punta), `/llms.txt` y `/api/v1/openapi.json`.
- **Reporter sin dependencias**: `/snippets/reporter.ts`, un solo archivo para Node, Edge y Deno.

Integrar un proyecto es un mensaje a tu agente de código:

> Integrá Vigía en este proyecto: `https://<tu-hub>/integrate.md`

### Inicio rápido (5 minutos, local)

```bash
npm i
cp .dev.vars.example .dev.vars
npm run gen-token                # escribe tokens nuevos vga_ (admin) y vgr_ (solo lectura) en ~/.config/vigia/*.new (modo 600) e imprime cómo sumarlos a .dev.vars; nunca imprime los valores
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

El token de agente tiene que tener al menos 24 caracteres y **no puede empezar con `vgi_` ni `vgr_`** (`vgi_` es de los tokens de ingesta de cada proyecto y `vgr_` del `AGENT_READ_TOKEN` opcional de solo lectura, que sirve solo para rutas GET y las tools MCP de lectura; el hub rechaza el token equivocado).

Los ejemplos con `curl` de arriba (crear proyecto, enviar un evento, listar grupos) funcionan igual contra `http://localhost:8787`.

### Deploy a Cloudflare

```bash
npx wrangler login
npx wrangler d1 create vigia                          # copiá el database_id en wrangler.jsonc
npx wrangler d1 migrations apply vigia --remote
npx wrangler secret put AGENT_TOKEN < ~/.config/vigia/agent-token.new             # de npm run gen-token
npx wrangler secret put AGENT_READ_TOKEN < ~/.config/vigia/agent-read-token.new   # opcional: agentes de solo lectura
npm run deploy
```

### Conectar tu agente

```bash
claude mcp add --transport http vigia https://<tu-hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"
```

La skill de Claude Code que se activa con "integrá Vigía" está en [`skills/vigia`](skills/vigia/SKILL.md): copiala a `~/.claude/skills/vigia/`.

### Límites

Cada proyecto puede mandar **60 eventos por minuto** y **2000 eventos por día UTC**. Así el hub se mantiene dentro de las cuotas gratis de D1 y Workers aunque haya una tormenta de errores o alguien inunde la ruta pública de errores de cliente de una app.

| Pasado el límite | El hub responde |
| --- | --- |
| 60 eventos en el minuto actual | `429 rate_limited`, `Retry-After` = segundos hasta el minuto siguiente |
| 2000 eventos en el día (UTC) | `429 daily_budget_exceeded` hasta las 00:00 UTC, `Retry-After` = segundos hasta entonces. El primer rechazo del día guarda un evento `critical` en el proyecto (`vigia` / `ingest-budget`), para que te enteres |

Los eventos rechazados no se guardan ni se cuentan, y los rechazos no escriben nada en D1 salvo ese único aviso. El reporter se frena solo: después de un 429 hace una pausa de `Retry-After`, y manda como mucho 30 eventos por minuto por proceso (el resto solo va a la consola de la app). Los dos números son constantes en `src/config.ts` (`RATE_LIMIT_PER_MINUTE`, `DAILY_EVENT_BUDGET`).

### Hoja de ruta

- Resumen diario para que un agente lea qué cambió durante la noche.
- Monitores: chequeos HTTP de salud, status pages de proveedores y heartbeats de jobs.
- Avisos urgentes por Telegram.

### Licencia

MIT, ver [LICENSE](LICENSE).
