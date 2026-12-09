# E2E "con IA" programado contra producción/staging: relevamiento 2026

Fecha: 2026-12-08. Datos de mantenimiento (licencia, estrellas, último push, última release) sacados de la API de GitHub el mismo día. Todo lo que no pude comprobar va marcado "sin verificar".

## Resumen ejecutivo

- Para checks repetidos en cron, un agente de IA que "navega solo" es caro, lento y no determinista. Un smoke test que a veces falla por una alucinación no sirve como monitor.
- Lo barato y confiable: flujos Playwright deterministas (cron en el box, $0, sin LLM) + IA solo para escribirlos/repararlos (Claude Code con suscripción) y para triage cuando algo falla.
- Performance: Lighthouse CI o sitespeed.io en el mismo box, más los timings que ya da Playwright. Todo postea JSON a Vigía por HTTP.

## 1. Agentes de browser dirigidos por IA

| Herramienta | Licencia | Mantenimiento (2026-12-08) | Cómo corre / LLM |
|---|---|---|---|
| browser-use (github.com/browser-use/browser-use) | MIT | 123k estrellas, push hoy, release 1.0.12 (hoy) | Python, self-hosted. Necesita LLM (API de OpenAI/Anthropic/Gemini u Ollama local). |
| Stagehand (github.com/browserbase/stagehand) | MIT | 26k, push hoy | TS/Node, corre local sobre Playwright/Chromium. Primitivas `act/extract/observe` + caché de acciones. Necesita LLM; Browserbase cloud es opcional (pago). |
| Skyvern (github.com/Skyvern-AI/skyvern) | AGPL-3.0 | 23k, push hoy, v1.0.58 | Self-hosted (Docker) o cloud. Visión + LLM. AGPL: ojo si lo embebés en un servicio, para uso interno no molesta. Pesado para este caso. |
| Playwright MCP (github.com/microsoft/playwright-mcp) | Apache-2.0 | 40k, push 12-07 | Servidor MCP que da browser a un LLM vía árbol de accesibilidad (no screenshots). El LLM lo pone el cliente (Claude Code, etc.). |
| playwright-cli (github.com/microsoft/playwright-cli) | Apache-2.0 | 15k, push 12-07 | CLI de Microsoft para agentes de código; alternativa más barata en tokens que MCP (sin verificar el detalle de ahorro). |
| agent-browser (github.com/vercel-labs/agent-browser) | Apache-2.0 | 55k, push hoy | CLI de browser pensado para agentes. No lo probé; sin verificar su fiabilidad para monitoreo. |
| Shortest (github.com/antiwork/shortest) | MIT | 5.7k, último push 2026-11-29, pero última release v0.4.9 es de abril 2025 | Tests en lenguaje natural sobre Playwright; usa API de Anthropic. Mantenimiento flojo: no lo adoptaría. |
| Midscene.js (github.com/web-infra-dev/midscene) | MIT | 15.9k, push hoy, v1.19.1 (hoy) | TS, sobre Playwright/Puppeteer/Android. Necesita modelo con visión (Qwen-VL, Gemini, GPT, UI-TARS, etc.). Tiene reporte HTML y caché de planes. Bien mantenido. |
| Magnitude (github.com/magnitudedev/magnitude) | Apache-2.0 | 13k, push hoy | TS, framework de tests con agente visual. Necesita LLM con visión. Joven; sin verificar estabilidad en runs repetidos. |
| LaVague (github.com/lavague-ai/LaVague) | Apache-2.0 | último push 2025-01: abandonado | Descartar. |
| TestDriver (github.com/testdriverai/testdriverai) | sin licencia declarada | 341 estrellas, push 2026-09 | Computer-use SDK; chico y de dudosa licencia. Descartar. |

Características comunes de esta categoría:
- Costo por corrida: un flujo de 8-15 pasos con un modelo tipo Sonnet/Haiku o GPT-mini ronda decenas de miles a unos cientos de miles de tokens, o sea del orden de $0.01-$0.30 por flujo (estimación mía, sin verificar). Con 2 apps x 3 flujos x cada 15 min serían ~280 corridas/día: de unos USD 3 a 80/día. Con un modelo local (Ollama) baja a $0 pero cae la fiabilidad (sin verificar).
- Fiabilidad para chequeos repetidos: baja a media. Falsos positivos por decisiones del LLM, latencia variable (30-120 s por flujo) y las mediciones de tiempo quedan contaminadas por el tiempo de "pensar" del modelo. No sirven para medir performance.
- Webhook: todos son código (Python/TS), así que un `fetch` a Vigía al terminar es trivial.
- Stagehand y Midscene tienen caché de acciones: tras la primera corrida reproducen sin LLM. Es la forma sensata de usarlos, pero en la práctica ya te acercás a un test determinista (ver sección 2).

Uso donde sí encajan: exploración puntual, smoke "abierto" semanal (por ej. "¿se puede sacar un turno?") o flujos sobre UIs que cambian mucho. No como monitor cada pocos minutos.

## 2. Híbrido: Playwright determinista + IA para escribir y reparar

### Playwright Test Agents (planner / generator / healer)
- Oficial desde Playwright 1.56. Docs: playwright.dev/docs/test-agents (fuente en github.com/microsoft/playwright, docs/src/test-agents-js.md). Playwright es Apache-2.0, 102k estrellas, release v1.65.2 del 2026-12-01.
- `npx playwright init-agents --loop=claude` genera las definiciones de agentes para Claude Code.
- Planner: explora la app y produce un plan en Markdown. Generator: lo convierte en archivos `.spec.ts`. Healer: corre la suite, y si un test falla, lo inspecciona y lo repara.
- Los agentes corren dentro del cliente de IA (Claude Code), así que usan tu suscripción, no una API aparte. Costo recurrente extra: $0.
- Los tests resultantes son Playwright común: corren sin IA, cuestan $0 por corrida y miden tiempos reales.
- Matiz: el healer arregla selectores rotos, pero puede "arreglar" un test para que pase aunque la app esté realmente rota. Hay que revisar sus diffs en un PR, no dejarlo commitear solo a main.

### Otros
- Checkly (github.com/checkly/checkly-cli, Apache-2.0): monitoring-as-code con Playwright. El CLI es open source pero el servicio que los ejecuta es SaaS; tiene plan gratis limitado (límites exactos sin verificar). Release más reciente verificada: 10.8.1. Útil como referencia de diseño, no como solución $0 self-hosted.
- Octomind: no encontré repo público activo del CLI en GitHub (404 en octomind-dev/octomind-cli). Es producto SaaS; sin verificar el estado. Descartar para el caso $0.
- Midscene/Stagehand en modo caché: ver sección 1, son híbridos "ligeros".
- Snapshots visuales: lost-pixel está archivado (github.com/lost-pixel/lost-pixel). Usar `toHaveScreenshot` de Playwright si hiciera falta.

## 3. Performance / Web Vitals sintético en Linux

| Herramienta | Licencia | Mantenimiento | Notas |
|---|---|---|---|
| Lighthouse (github.com/GoogleChrome/lighthouse) | Apache-2.0 | 31k, push hoy | Lab data: LCP, CLS, TBT, FCP, score. CLI Node, JSON de salida. |
| Lighthouse CI (github.com/GoogleChrome/lighthouse-ci) | Apache-2.0 | 7k, push 12-05, última release v0.16.1 (2026-11-11) | Corre Lighthouse N veces con assertions de presupuesto; salida JSON. Pensado para CI pero anda en cron. |
| sitespeed.io (github.com/sitespeedio/sitespeed.io) | MIT | 5k, push hoy, v44.0.0 (2026-11-30) | Docker oficial. Navegación real, HAR, video, Core Web Vitals, soporta scripts de flujos con login. Puede mandar a Graphite/InfluxDB (sin verificar si tiene webhook HTTP genérico: se puede leer su JSON y postearlo vos). |
| k6 (github.com/grafana/k6) | AGPL-3.0 | 32k, última release v2.4.0 (2026-11-12), push hoy | Load testing. Su módulo browser está integrado en k6 (el repo xk6-browser viejo está archivado). Mide tiempos de request HTTP muy bien; para vitals de un sitio chico sobra. Sin verificar la madurez del módulo browser. |
| Playwright mismo | Apache-2.0 | ver arriba | `page.evaluate` con `PerformanceObserver` / `web-vitals`, `performance.timing`, y duración de cada paso del flujo. Cero herramientas extra. |

Notas:
- Lighthouse en el box de casa mide desde tu conexión residencial, no desde donde están los usuarios. Sirve para tendencia y regresiones, no para números absolutos. Si querés vitals de usuarios reales: Vercel Speed Insights / `web-vitals` enviando a Vigía (fuera de alcance acá, pero es complemento barato).
- Con tráfico bajo, el dato de campo (CrUX) casi no existe: el sintético es lo que tenés.
- Presupuesto de ruido: medir 3-5 corridas y usar la mediana; variación del 10-20% entre corridas es normal (sin verificar el número exacto).

## 4. Claude Code como ejecutor: `claude -p`, cron y Playwright MCP

Cómo se vería: cron en el box lanza `claude -p "corré el flujo X con Playwright MCP y devolveme JSON {ok, pasos, tiempos}" --allowedTools ... --output-format json`, y un script postea el resultado a Vigía.

- Suscripción vs API: los límites de la suscripción son una ventana de 5 horas + un tope semanal, compartidos entre chat y Claude Code (support.claude.com/en/articles/11647753; resúmenes de terceros: spiritt.ai/resources/guides/claude-usage-limits). Una corrida cada 15 min de varios flujos se come el cupo que usás para desarrollar. Si se agota, se frena el monitoreo y tu trabajo interactivo.
- Sin verificar: si las políticas actuales de Anthropic permiten automatización desatendida 24/7 con credenciales de suscripción, o si exigen API key/Agent SDK para eso. Hay que leer los términos antes de apoyarse en esto (ver code.claude.com/docs, páginas de headless y authentication). Es un riesgo de cuenta, no solo de costo.
- Con API: pago por token. Playwright MCP + snapshots de accesibilidad por paso suele sumar decenas de miles de tokens por flujo; lo mismo que arriba, del orden de centavos por flujo con modelos chicos, pero se multiplica por la frecuencia.
- Fiabilidad: igual que cualquier agente LLM (sección 1). Mal monitor primario, bien herramienta de authoring y triage.
- Conclusión: usar Claude Code (suscripción) en modo interactivo/ocasional para escribir y reparar tests, y en modo headless solo bajo demanda, disparado por un fallo, no por reloj.
- Alternativa aún más barata para triage: un job que, ante un fallo, le pasa a Claude el trace/screenshot/log y pide un diagnóstico de 5 líneas, con tope de N diagnósticos/día.

## 5. Hermes Agent en el box

NousResearch/hermes-agent existe (269k estrellas, push hoy, licencia "NOASSERTION" en GitHub, o sea sin SPDX claro: revisar). No evalué en detalle qué soporta para scheduling o browser; sin verificar. Podría actuar de orquestador (leer resultados de Vigía vía MCP y decidir qué hacer), pero para el camino crítico de monitoreo conviene un cron + Node simple, que no dependa de un agente.

## 6. Recomendación para este caso

**Flujos Playwright deterministas en cron en el box (costo $0, sin LLM por corrida), IA solo para autoría y triage de fallos, y todo reportado a Vigía.**

Razones: proyectos chicos y flujos críticos pocos y estables (login, sacar turno, formulario, bot); un monitor debe ser barato, rápido, repetible y dar tiempos reales; los LLM agregan costo, varianza y falsos positivos justo donde más duele.

### Arquitectura

```
[Box Linux, Docker]
  cron/systemd timer (cada 10-15 min flujos críticos; cada 6-24 h Lighthouse)
    -> container mcr.microsoft.com/playwright con repo vigia-e2e
         specs/  <app>/login.spec.ts, booking.spec.ts, form.spec.ts
         custom reporter (~50 líneas TS)
           * por test: ok/fail, duración total, duración por paso (test.step),
             error, URL, ruta de trace/screenshot
           * POST https://<vigia-worker>/ingest  con Authorization: Bearer <token>
             (formato de evento según get_integration_guide de Vigía)
    -> lighthouse-ci (o sitespeed.io en Docker) sobre 3-5 URLs clave
         JSON -> mismo POST con métricas LCP/CLS/TBT/TTFB
  Alertas: Vigía agrupa fallos (event groups); regla "2 fallos seguidos antes de alertar"
  para filtrar flakiness; componentes por app vía upsert_components.

[Triage con IA, solo ante fallo confirmado]
  script: si fallan 2 corridas seguidas -> `claude -p` (o API barata) con el trace,
  screenshot y último deploy de Vercel -> diagnóstico corto adjuntado al evento en Vigía.
  Tope diario para no gastar cupo.

[Autoría, manual con suscripción]
  `npx playwright init-agents --loop=claude` en el repo vigia-e2e;
  planner/generator para escribir flujos nuevos; healer cuando falla tras un cambio
  intencional de UI. Los cambios van por PR y los revisás vos.
```

### Qué habría que construir

1. Repo `vigia-e2e` con config de Playwright, un spec por flujo crítico y por app (4-8 specs en total para empezar).
2. Reporter custom que postea a Vigía (bearer token, un proyecto por app, token creado con `create_ingest_token`).
3. Usuario de prueba dedicado por app (turnos médicos: paciente/turno de prueba con limpieza; CRM: lead de prueba) y datos sintéticos marcados para no ensuciar métricas. Cuidar datos de salud: nunca usar datos reales de pacientes en sintéticos.
4. Cron/systemd + Docker compose en el box, secretos en `.env` fuera del repo.
5. Job Lighthouse CI / sitespeed.io con presupuestos y envío del JSON a Vigía.
6. Heartbeat: el box debe avisar que está vivo (ping a Vigía); si Vigía no recibe señal en X min, alerta (monitorear al monitor). Esto cubre que el box de casa se caiga o pierda internet. Idealmente un segundo chequeo externo mínimo (Cloudflare Worker con Cron Trigger haciendo un `fetch` a las home pages) por si falla todo el box; es gratis en el plan free de Workers (límites sin verificar).
7. Script de triage con IA (opcional, fase 2).

### Qué no hacer
- No poner browser-use/Stagehand/Skyvern como monitor principal por reloj: costo y falsos positivos.
- No depender de Shortest (release de abril 2025) ni LaVague (abandonado).
- No dejar que el healer commitee directo; puede esconder una rotura real.

### Fase opcional
Un test "agéntico" semanal con Midscene o Stagehand sobre 1-2 flujos, para atrapar roturas que los tests deterministas no ven (copy, layout, flujos nuevos). Con modelo barato son centavos por semana.

## Fuentes principales
- github.com/microsoft/playwright (docs/src/test-agents-js.md), playwright.dev/docs/test-agents
- github.com/microsoft/playwright-mcp, github.com/microsoft/playwright-cli
- github.com/browser-use/browser-use, github.com/browserbase/stagehand, github.com/Skyvern-AI/skyvern
- github.com/web-infra-dev/midscene, github.com/magnitudedev/magnitude, github.com/antiwork/shortest, github.com/lavague-ai/LaVague
- github.com/GoogleChrome/lighthouse-ci, github.com/sitespeedio/sitespeed.io, github.com/grafana/k6, github.com/checkly/checkly-cli
- support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work
