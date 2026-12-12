# Backlog de Vigía y alrededores

> Lista viva: acá cae todo lo que Matías va tirando, para no perder nada. Se ordena por prioridad, no por fecha.
> Estados: 💡 idea · 🔎 investigando · 🛠 en desarrollo · ✅ hecho · ⏸ en pausa
> Decisiones de fondo: costo $0 (Cloudflare free o self-hosted en la Linux 24/7); un corte de luz en casa es un riesgo aceptado a esta escala.

## Ahora

| # | Qué | Estado | Notas |
|---|---|---|---|
| 1 | **Monitores de uptime + dashboard** (estados, tiempos de respuesta) | ✅ en prod (2026-12-08) | UptimeFlare en Cloudflare free, repo privado `MatiasPC/uptimeflare` (`~/Documents/solvi-projects/uptimeflare`, ver `README-solvi.md`). Dashboard https://uptimeflare-8r0.pages.dev con Basic Auth (credencial en `~/.config/vigia/uptimeflare-dashboard.txt`). Monitores: turnos-medicos `/` y `/login`, más la página de prueba. Deploy local con wrangler (workflows de GitHub desactivados). Pendiente: medir el CPU de cada corrida al sumar sitios |
| 2 | **UptimeFlare → Vigía** (caído / volvió queda registrado junto a los errores) | ✅ probado (2026-12-08) | Callbacks en `uptime.config.ts`: la caída se informa al 2.º chequeo fallido (critical, service `uptime`, component = página, URL y motivo en metadata) y la recuperación como info con los minutos caída. Probado contra `tools/test-target` (proyecto `vigia-sandbox`): caída informada ~1,5 min después de tirarla y recuperación a los segundos de levantarla, un solo evento por cada una |
| 3 | **Agente personal en la Linux** (Hermes Agent, Nous Research) | 🔎 ✔ investigado | v1.0.0 salió el 2026-12-08: fijar versión. Instalación con script + servicio systemd. **Celular: app Hermex** (open source, elegida por Matías). Tiene cliente MCP HTTP con headers (sirve para Vigía), cron y webhooks entrantes con HMAC. **Modelo:** la suscripción de Claude solo sirve con Max + extra usage; si no, API key, OpenRouter (modelos gratis con límites) u Ollama local. Ver `docs/research/hermes-agent.md` |
| 4 | **Vigía avisa al agente** (incidente nuevo, y otro aviso al resolverse) | 💡 | Reemplaza "Telegram" del diseño original. Webhook saliente de Vigía firmado con el esquema V2 de Hermes; con `deliver_only` el aviso llega al celu sin gastar LLM. Vigía está en la nube y Hermes en casa: el puerto del webhook (8644) necesita Cloudflare Tunnel (gratis) o similar. Depende de 3 |
| 3b | **Claude Code en la Linux, manejable desde la Mac y el celu** | 💡 | Conexión por SSH: por IP local si la Mac está en la red de casa; Tailscale solo si hace falta entrar desde afuera. Claude Code en la Linux con Remote Control, para usarlo desde esta sesión, claude.ai y la app de Claude, con el plan Pro. Hermes queda para lo 24/7: avisos al celu y crons. **Modelo: DeepSeek por API** (decisión de Matías, 2026-12-08: el modelo local no da la talla), con tope de gasto (ya puesto en OpenRouter; la key la carga Matías en la Linux) |

## Después

| # | Qué | Estado | Notas |
|---|---|---|---|
| 5 | **Pruebas E2E con IA** sobre los sistemas (flujos clave: login, sacar turno, formularios) + velocidades | 🔎 ✔ investigado | Flujos Playwright deterministas en cron en la Linux ($0, sin IA por corrida), con tiempos por paso y un reporter que postea a Vigía. La IA escribe y repara los tests con los agentes oficiales de Playwright (planner/generator/healer) dentro de Claude Code, por PR revisado, y diagnostica solo tras 2 fallos seguidos. Velocidad de página: Lighthouse CI o sitespeed.io en Docker. Descartados como monitor: agentes de browser con IA en cada corrida (costo por flujo y falsos positivos). Ver `docs/research/ai-e2e-testing.md` |
| 6 | **Resumen diario** (digest + informe por el agente) | 💡 | Fase 2 del diseño original; ahora lo arma el agente personal |
| 7 | **Producción de adp, crm-opting, terraza-marina y turnos-medicos mandando errores** | ✅ (2026-12-12) | Servidor y navegador (`v.js`) confirmados en prod en los cuatro, con un error de prueba en cada uno. adp estuvo 2 días "integrado" sin reportar: el PR #39 nunca se había mergeado y el reporte diario lo mostraba como "sin eventos". De ahí el paso 12 de `integrate.md`. Edge Functions de turnos-medicos: ver lo pendiente del 2026-12-08 (`whatsapp-webhook`) |
| 7b | **`essenza.cc` sin `www` no resuelve** (turnos-medicos) | 💡 | Visto el 2026-12-08: el apex no tiene registro DNS; quien tipea `essenza.cc` no llega. `www.essenza.cc` anda (Vercel). Agregar el apex en Vercel/DNS con redirect a www |
| 9 | **Reemplazar Sentry por Vigía** (Sentry free llegó al límite; solo turnos-medicos lo usa) | 💡 | Faltan: (1) ✅ captura automática de lo no previsto: `onRequestError` en el server y `v.js` en el navegador, en prod desde 2026-12-12; (2) stacks legibles del navegador (Sentry usa source maps; Vigía no guarda stack del navegador a propósito); (3) tracing de performance (hoy 10 % en Sentry): se cubre con UptimeFlare + Playwright (#5); (4) alertas (vía Hermes, #4). No hace falta: replay, breadcrumbs, datos de usuario (datos clínicos). Retención Vigía: 14 días de eventos, 90 de contadores |
| 8 | Velocidad real de usuarios (Web Vitals) | 💡 | Vercel Speed Insights es pago en Hobby/Pro: buscar alternativa gratis si hace falta |
| 10 | **Acotar el almacenamiento de filas de `issues` por proyecto** | 💡 | Cada fila pesa ~3,5 KB, se escribe aun pasado el tope de `stored_bytes` y se guarda 90 días. Opciones: tope diario por proyecto de issues nuevos de cualquier origen con un issue de desborde, guardar `sample` solo bajo el tope de `stored_bytes`, o contar los bytes de issues en `stored_bytes`. Prioridad: antes de sumar más proyectos |
| 11 | **El reporte diario distingue "sin errores" de "no conectado"** | ✅ (2026-12-12) | Hecho en el prompt de la rutina "Vigía: reporte diario" (claude.ai, trig_019vxoKEyS8UU3HSeSwRZK57): "Proyectos no conectados" cuenta como requiere atención; "vigia check" va a Ruido. Idea original: Un proyecto con catálogo y `last_event_at: null` varios días después de integrarse es casi siempre un PR sin mergear o un deploy sin variables, no una app sana. Que el reporte lo marque como "requiere atención" en vez de "sin eventos" |
| 12 | **Cerrar issues desde el MCP** (resolver / ignorar) | ✅ (2026-12-12) | PR #2: `PATCH /api/v1/issues/{id}` y tool `update_issue` (resolved / ignored con `ignore_for` / open), desplegado. Idea original: Hoy no hay tool para cambiar el estado de un issue: las pruebas de integración ("vigia check…") quedan abiertas y aparecen en el reporte diario |

## Descartado (y por qué)

- **Vercel Alerts:** requiere Pro + Observability Plus, necesita tráfico de base y no ve Supabase ni los crons.
- **SaaS pagos (Better Stack, etc.):** costo.
- **Ping "estoy vivo" de la Linux:** riesgo de corte aceptado.
- **Gatus / Uptime Kuma en la Linux:** también gratis, pero UptimeFlare en Cloudflare no requiere mantenimiento.
