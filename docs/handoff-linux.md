# Handoff: sesión de la Linux (Hermes + Claude Code)

> Para la sesión de Claude Code dedicada a la computadora Linux de Matías. Escrito el 2026-12-08 desde la sesión de Vigía.

## Objetivo

Dejar la Linux de casa (prendida 24/7, misma red que la Mac, RTX 3060 Ti 8 GB, 16 GB RAM) como base del agente personal:

1. **Acceso desde la Mac por SSH** (red local; Tailscale queda para más adelante). Matías instala `openssh-server` y pasa IP + usuario; después corre `ssh-copy-id usuario@IP` una vez.
2. **Hermes Agent** (Nous Research, v1.0.0: fijar esa versión), corriendo como servicio systemd, **con su propio usuario y sin sudo libre**: le van a llegar textos de errores de las apps (no confiables, posible prompt injection).
   - Modelo: **DeepSeek vía OpenRouter**. Los topes de gasto ya están puestos en OpenRouter y la API key la carga Matías en la Linux: no debe pasar por el chat.
   - Celular: **app Hermex** (open source), elegida por Matías. Verificar cómo se conecta con Hermes.
   - MCP de Vigía: `https://vigia.matiasperaltacharro.workers.dev/mcp` con `Authorization: Bearer <token>`. Para Hermes usar el **token de solo lectura** (`vgr_...`, `AGENT_READ_TOKEN`), no el de admin.
3. **Claude Code en la Linux**, manejable desde la Mac, claude.ai y la app de Claude (Remote Control, plan Pro).
4. **Entrada de avisos:** Vigía (Cloudflare) va a mandar webhooks firmados (esquema HMAC V2 de Hermes, modo `deliver_only` para que el aviso llegue al celu sin gastar modelo). Hermes escucha en el puerto 8644: hace falta exponerlo con **Cloudflare Tunnel** (gratis). El lado de Vigía lo construye la sesión de Vigía. Desde acá hace falta pasarle: la URL pública del webhook y el secreto HMAC (por un archivo `chmod 600` en la Mac, nunca por el chat).

## Leer primero

- `/Users/mati/Documents/solvi-projects/vigia/docs/research/hermes-agent.md`: investigación de Hermes (instalación, systemd, MCP, webhooks, cron, modelos).
- `/Users/mati/Documents/solvi-projects/vigia/docs/backlog.md`: filas 3, 3b y 4.

## Reglas

- Costo $0 salvo el consumo de DeepSeek. Un corte de luz en casa es un riesgo aceptado: nada de redundancia.
- Versionar scripts y configuración (sin secretos) en un repo nuevo `~/Documents/solvi-projects/homelab`.
- Para el backlog de Vigía: tocar solo las filas 3, 3b y 4, releyendo el archivo justo antes de editarlo (la sesión de Vigía lo edita en paralelo).
- Confirmar con Matías antes de cualquier cosa difícil de deshacer en la Linux (particiones, firewall, borrar datos).
