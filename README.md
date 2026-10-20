# Vigía

A small, self-hosted error hub for AI agents. Your apps report unexpected errors to it; coding agents (Claude Code, Codex, ...) read, triage and manage everything through MCP or a REST API. It runs on a single Cloudflare Worker with D1, and fits the free tier.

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
npm run gen-token                # prints a vga_... agent token: paste it as AGENT_TOKEN in .dev.vars
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

The agent token must be at least 24 characters and **must not start with `vgi_`** (that prefix is reserved for project ingest tokens; the hub rejects the agent token if it does, and the wrong token type if you mix them up).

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
npx wrangler secret put AGENT_TOKEN                   # paste a vga_... token (npm run gen-token)
npm run deploy
```

Optionally set `PUBLIC_URL` in `wrangler.jsonc` (`vars`) if the hub sits behind a custom domain, so the served guide uses the right URL.

## Connect your agent

```bash
claude mcp add --transport http vigia https://<your-hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"
```

Other agents can use the same information by URL: `/llms.txt` (API map), `/integrate.md`, `/api/v1/openapi.json`. A Claude Code skill that triggers on "integrate Vigía" lives in [`skills/vigia`](skills/vigia/SKILL.md): copy it to `~/.claude/skills/vigia/`.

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

Vigía es un hub de errores chico y autoalojado, pensado para agentes de IA. Tus apps le reportan los errores inesperados y los agentes de código (Claude Code, Codex, ...) los leen, los priorizan y administran todo por MCP o por una API REST. Corre en un único Cloudflare Worker con D1 y entra en el plan gratuito.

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
npm run gen-token                # imprime un token de agente vga_...: pegalo como AGENT_TOKEN en .dev.vars
npm run db:migrate:local
npm run dev                      # http://localhost:8787
```

El token de agente tiene que tener al menos 24 caracteres y **no puede empezar con `vgi_`** (ese prefijo es de los tokens de ingesta de cada proyecto; el hub rechaza el token equivocado con `wrong_token_type`).

Los ejemplos con `curl` de arriba (crear proyecto, enviar un evento, listar grupos) funcionan igual contra `http://localhost:8787`.

### Deploy a Cloudflare

```bash
npx wrangler login
npx wrangler d1 create vigia                          # copiá el database_id en wrangler.jsonc
npx wrangler d1 migrations apply vigia --remote
npx wrangler secret put AGENT_TOKEN                   # pegá un token vga_... (npm run gen-token)
npm run deploy
```

### Conectar tu agente

```bash
claude mcp add --transport http vigia https://<tu-hub>/mcp --header "Authorization: Bearer <AGENT_TOKEN>"
```

La skill de Claude Code que se activa con "integrá Vigía" está en [`skills/vigia`](skills/vigia/SKILL.md): copiala a `~/.claude/skills/vigia/`.

### Hoja de ruta

- Resumen diario para que un agente lea qué cambió durante la noche.
- Monitores: chequeos HTTP de salud, status pages de proveedores y heartbeats de jobs.
- Avisos urgentes por Telegram.

### Licencia

MIT, ver [LICENSE](LICENSE).
