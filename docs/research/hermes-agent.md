# Hermes Agent como agente personal para Vigía

Fecha de la investigación: 2026-12-08. Fuentes: README y docs del repo oficial (leídos vía `gh api`), más el `llms.txt` del sitio de docs.

## 1. Qué es

- **Hermes Agent**, de Nous Research. Repo: https://github.com/NousResearch/hermes-agent (descripción: "The agent that grows with you", ~269k estrellas, último push el mismo día de la investigación).
- Versión: **v1.0.0 "Olympus Release"** publicada 2026-12-08, o sea hoy. Antes, v0.23.6 (2026-12-02) y canaries diarios. Ojo: salió el mismo día, así que es una 1.0 recién cortada. Conviene esperar un par de patches o fijarse en `v0.23.6`. Mi máquina local tiene v0.23.0 instalado.
- Licencia: README y badge dicen **MIT**. GitHub la marca como "NOASSERTION/Other" porque el LICENSE no matchea el template estándar. Sin verificar el texto exacto del LICENSE.
- Mantenimiento: activísimo (releases cada pocos días, docs enormes). Es un agente de terminal, con memoria persistente y skills que el propio agente crea, y un "gateway" que lo conecta a 20+ plataformas de mensajería.
- Docs: https://hermes-agent.nousresearch.com/docs/ (espejo en hermesagent.com/docs). Dominio oficial según el repo; hay página de phishing/dominios oficiales, así que usar solo esos.
- Otros "Hermes": los modelos **Nous Hermes** (LLMs) son otra cosa, y el agente es independiente del modelo. No vi otro proyecto "Hermes agent" que encaje mejor. Este es el correcto.

## 2. Instalación en Linux (24/7)

Requisitos: el instalador trae su propio Python, Node, ripgrep, ffmpeg y un Chromium (vía su "PM" interno). Hace falta curl y git. Docker es opcional (para sandbox del terminal del agente, o para correr todo en contenedor).

```bash
curl -fsSL https://hermesagent.com/install.sh | bash     # equivalente al de nousresearch.com
source ~/.bashrc
hermes setup          # wizard: modelo, tools, gateway
hermes doctor
```

- Datos en `~/.hermes/` (config.yaml, .env, skills, cron/jobs.json, state.db).
- Alternativas: imagen Docker (código en `/opt/hermes`, datos montados en `/opt/data`), Nix/NixOS module, AppImage de desktop (aún sin página de descarga para Linux).
- **Servicio systemd**: `hermes gateway install` (servicio de usuario) + `sudo loginctl enable-linger $USER`; o `sudo hermes gateway install --system` + `sudo hermes gateway start --system` para arrancar en boot sin linger. El unit ya trae `Restart=always`. Hay watchdog opcional (`systemd_watchdog_seconds`). Estado: `hermes gateway status`.
- Para cron robusto bajo systemd los jobs corren en un scope `systemd-run --user`; necesita sesión de usuario (linger).
- Docs: https://hermes-agent.nousresearch.com/docs/getting-started/installation y /docs/user-guide/messaging (sección Linux systemd).

## 3. App móvil y acceso desde el celu

- **No hay app oficial iOS/Android** que yo haya encontrado (verificado en README, docs de instalación y árbol `apps/`: solo `desktop`, `bootstrap-installer`, `shared`). Android tiene un paquete APT para Termux (corre el agente en el teléfono, no sirve de cliente). Una mención en los docs a chats iniciados por "una app de teléfono" (`mobile`, `ios`) sugiere un cliente aparte o futuro; sin verificar.
- Las vías reales para usarlo desde el celu:
  1. **Gateway de mensajería** (la principal): Telegram, WhatsApp (Baileys), Signal, Discord, Slack, Matrix, SMS, email, iMessage (BlueBubbles), ntfy, etc. Salida a internet únicamente: el bot hace polling, sin abrir puertos. Seguridad: allowlist (`TELEGRAM_ALLOWED_USERS=<tu id>`), DM pairing y aprobación de comandos peligrosos.
  2. **Webapp** (`hermes webapp`): la UI de Desktop servida por el gateway a cualquier navegador; con sign-in obligatorio si se expone fuera de loopback (Nous OAuth, usuario/clave, OIDC). Se publica por Tailscale Serve / Cloudflare Tunnel / proxy HTTPS (`hermes webapp register --public-url https://...`). Los docs advierten: acceso al Webapp equivale a shell en el host. Preferir Tailscale o VPN. Sobre HTTP plano se pierden micrófono/portapapeles.
  3. **ntfy** (app móvil de ntfy.sh): sirve para chatear con el agente y para recibir pushes de cron/alertas (`hermes send ntfy:<topic> "..."`). El topic es la identidad: self-host con tokens o topic largo e impredecible.
- Seguridad general: https://hermes-agent.nousresearch.com/docs/user-guide/security (approval mode, allowlists, aislamiento por contenedor, nunca `--yolo` en un host con credenciales).

## 4. MCP, skills, cron y webhooks entrantes

- **Cliente MCP**: stdio y HTTP. Config en `~/.hermes/config.yaml`:
  ```yaml
  mcp_servers:
    vigia:
      url: "https://<tu-worker>/mcp"
      headers:
        Authorization: "Bearer ${VIGIA_MCP_TOKEN}"
  ```
  (o `hermes mcp add vigia --url ...`, que pide el bearer y lo guarda en `.env`). Soporta `${ENV}` en url/headers, OAuth 2.1, mTLS. Doc: /docs/user-guide/features/mcp. Hay modo `trust: untrusted` por server para pedir confirmación en escrituras. Para Vigía conviene marcarlo solo-lectura si el token lo permite.
- **Skills**: formato abierto agentskills.io, el agente las crea y mejora solo; hay un Skills Hub. Importa skills/MCP/memorias desde Claude Code (`hermes import-agent claude-code`). 40+ tools integradas.
- **Cron**: scheduler integrado, lenguaje natural o cron clásico, con zona horaria, y entrega a cualquier plataforma conectada.
  ```bash
  hermes cron create "every 1d at 09:00" "Resumí errores de Vigía de las últimas 24h" --deliver telegram
  ```
  Cada job puede fijar su propio modelo (`--model/--provider`), así que los reportes baratos pueden usar un modelo chico. Doc: /docs/user-guide/features/cron.
- **Webhooks entrantes** (lo que necesitamos para las alertas): adaptador HTTP en el puerto 8644, ruta `POST /webhooks/<nombre>`. Valida HMAC. Esquema recomendado `generic`: headers `X-Webhook-Signature-V2` + `X-Webhook-Timestamp`, firma HMAC-SHA256 hex de `<timestamp>.<body>`, ventana ±300 s (también acepta Standard Webhooks/Svix). Cada ruta puede:
  - `deliver_only: true`: **sin LLM**, renderiza un template y lo manda directo a Telegram/ntfy/etc. (costo $0, sub-segundo, devuelve 502 si falla para que Vigía reintente).
  - Sin `deliver_only`: dispara una corrida del agente con el payload como prompt (puede investigar vía MCP y responder).
  - `cron_job`: dispara un job existente; `filters`, `coalesce` (debounce) y `script` para filtrar. Doc: /docs/user-guide/messaging/webhooks.
  - El payload es contenido no confiable (riesgo de prompt injection): dar a la ruta solo los toolsets mínimos (`toolsets:` por ruta).

## 5. Automatización de navegador

- Toolset `browser` con `browser_exec`: Python sobre CDP (new_tab, goto_url, fill_input, click, js, capture_screenshot, accesibilidad, etc.). Chromium local headless viene empaquetado por defecto, sin API key. También cloud (Browserbase, Browser Use, Firecrawl), tu propio Chrome por CDP, Lightpanda.
- Sirve para E2E checks programados: un cron job con prompt "entrá a X, logueate, verificá Y, avisame si falla". No es Playwright (no hay tests deterministas ni runner): es el modelo manejando el navegador, más caro en tokens y menos reproducible. Para checks fijos conviene un script Playwright propio invocado por cron del sistema, o por un job `no_agent` de Hermes (existen jobs sin LLM). Sin verificar el detalle de `no_agent`.
- Doc: /docs/user-guide/features/browser.

## 6. Modelos y costo

Soporta Nous Portal (suscripción paga, 300+ modelos y Tool Gateway), OpenRouter, OpenAI, Anthropic, Google/Vertex, xAI, MiniMax, Ollama (local y Cloud), cualquier endpoint compatible OpenAI, y modelos locales gestionados (llama.cpp). Cambio con `hermes model`. Tabla de planes: https://hermes-agent.nousresearch.com/docs/integrations/providers

- **Suscripción de Claude**: según los docs, el OAuth de Anthropic "rutea como Claude Code" pero **solo funciona con plan Max y créditos de "extra usage" comprados**; el cupo base de Max NO se consume. **Claude Pro no funciona.** Conclusión: con la suscripción actual no es $0. Sin verificar qué plan tiene el dueño. Además, sin verificar si los términos de Anthropic permiten este uso. Revisar antes.
- Alternativas: `ANTHROPIC_API_KEY` (pago por token), OpenRouter (hay modelos `:free` con límites, calidad variable), Ollama/llama.cpp local ($0 en tokens, pero depende del hardware del equipo: sin GPU, modelos chicos con tool-calling flojo).
- **Camino de bajo costo**: las alertas por webhook con `deliver_only` no usan LLM. El LLM solo se gasta cuando el dueño pregunta o en los cron de reporte. Un modelo barato (o local) para cron y uno mejor a demanda con `/model`.

## 7. Setup recomendado para este caso

Pasos (todo sin verificar en vivo salvo lo marcado, porque no instalé nada):

1. **Instalar y servicio** (equipo Linux): comando de la sección 2, `hermes setup`, luego `sudo hermes gateway install --system && sudo hermes gateway start --system`. Primero probar con `hermes` en terminal.
2. **Modelo**: arrancar con lo más barato disponible (OpenRouter free u Ollama si el hardware da) y decidir después si vale pagar API de Anthropic. Evitar depender del OAuth de Claude (ver sección 6).
3. **Celu**: crear un bot de Telegram con BotFather, poner `TELEGRAM_BOT_TOKEN` y `TELEGRAM_ALLOWED_USERS=<id numérico del dueño>` en `~/.hermes/.env`, y `hermes gateway restart`. Alternativa/complemento: ntfy autoalojado para pushes. Para una UI más rica, `hermes webapp` detrás de Tailscale.
4. **MCP de Vigía**: agregar el bloque `mcp_servers.vigia` de la sección 4 con el bearer en `.env`. Probar pidiendo "listá los grupos de eventos de Vigía". Usar un token de solo lectura si Vigía lo permite. Sin verificar compatibilidad del transporte (Streamable HTTP) con el server de Vigía; es el estándar, debería andar.
5. **Alertas Vigía -> Hermes**: habilitar webhook (`WEBHOOK_ENABLED=true`, `WEBHOOK_PORT=8644`) y crear la ruta con `hermes webhook subscribe vigia-alert ...` (genera URL y secreto HMAC). Dos modos:
   - Aviso simple: ruta `deliver_only: true`, `deliver: telegram`, `prompt: "[{severity}] {project}: {title}"`.
   - Con investigación: ruta sin `deliver_only`, prompt "investigá este incidente con el MCP de Vigía y resumí causa probable", `toolsets` mínimos, `coalesce` por incidente.
6. **Alcanzar el equipo desde Cloudflare**: el Worker de Vigía necesita una URL pública hacia el puerto 8644 de la casa. Opciones: **Cloudflare Tunnel** (`cloudflared`, gratis, encaja con el stack Cloudflare) exponiendo solo `/webhooks/*`, o Tailscale Funnel. No abrir puertos del router. Como la ruta valida HMAC + timestamp, el exponer solo ese path es razonable.
7. **Lado Vigía (backlog #4)**: el webhook saliente aún no existe (`docs/backlog.md`). Diseñarlo para firmar como Hermes espera: header `X-Webhook-Signature-V2` = hex(HMAC-SHA256(secret, `${unixSeconds}.${rawBody}`)) y `X-Webhook-Timestamp`. Idempotency/delivery id para evitar duplicados (Hermes cachea delivery IDs 1 h; formato exacto del header de id, sin verificar). Reintentar ante 5xx/502.
8. **Cron**: reporte diario de salud con `hermes cron create "every 1d at 09:00" ... --deliver telegram` usando el MCP de Vigía. E2E de las apps: empezar con un job de prompt simple con `browser_exec`; si resulta frágil o caro, pasar a scripts Playwright propios.
9. **Endurecer**: `approvals.mode` por defecto (no `off`), allowlists en todo canal, el agente en un usuario Linux sin acceso a otras credenciales, backend de terminal Docker si va a ejecutar comandos, y backup de `~/.hermes` (hermes backup en Settings/CLI; sin verificar el comando).

## Riesgos y pendientes

- 1.0 recién salida: fijar versión y revisar el changelog antes de actualizar. `hermes update` sigue el canal estable.
- Superficie de ataque: webhook público + agente con shell. Mantener toolsets mínimos en la ruta de alertas y tratar el payload de Vigía como no confiable (mensajes de error de usuarios pueden contener inyecciones).
- Costo real depende de la decisión de modelo (sección 6). La suscripción Claude no alcanza por sí sola.
- Sin verificar: LICENSE exacto, existencia de una app móvil oficial en preparación, límites reales de modelos gratis, compatibilidad con el MCP de Vigía, comandos de backup.
