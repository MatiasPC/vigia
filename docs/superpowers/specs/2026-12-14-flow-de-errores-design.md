# Flow de errores: de Vigía a Claude · Diseño

> Fecha: 2026-12-14 · Estado: borrador para revisión de Matías.
> **[Decidido]** = lo dijo Matías · **[Mi decisión]** = lo resolví yo, se puede cambiar · **[Verificar]** = se confirma al construir.
> Reemplaza a Hermes como destino de los avisos en `2026-12-09-vigia-v1-design.md`.

## 1. Para qué

Matías quiere enterarse de un error el mismo día, sin revisar a mano y sin gastar de más. **[Decidido]** Cuando entra un error, un agente de Claude decide si es real o un falso positivo. Si es real, se propone una solución, se prueba, y se da por buena si el error no vuelve.

**Etapas [Decidido]:**
1. **Aviso y análisis.** Es lo que detalla este documento.
2. **Arreglo y verificación.** Esbozada en la sección 7; lleva su propio diseño después del piloto.
3. **Panel visual simple** con los errores resueltos. Solo cuando el flow ande bien solo.

**No-objetivos de la etapa 1:** tocar código de los proyectos, abrir PRs, marcar issues como resueltos, panel.

**Sería un fracaso si:** un error real se descarta como ruido sin que Matías lo vea; una tormenta de errores vacía la cuota de Claude; o el texto de un visitante anónimo logra darle órdenes al agente.

## 2. Formas consideradas

| | A favor | En contra |
|---|---|---|
| **A. Vigía dispara una rutina de Claude (elegida)** | Minutos de demora; solo gasta si hay algo nuevo; nada que mantener prendido | La API de disparo es experimental |
| B. Rutina 3 veces por día | No toca Vigía | Horas de demora; gasta aunque no haya nada |
| C. Claude Code en la Linux | Sin API experimental | Mantenimiento; depende de la luz y la red de casa |

## 3. Quién hace qué

- **Vigía** (este repo, genérico): detecta, agrupa, avisa una vez y guarda estado y veredictos. No sabe de prompts ni de PRs.
- **`vigia-flow`** (repo nuevo y privado): instrucciones de los agentes, criterios y runbook. Cambiarlo no toca lo que recibe errores. **[Mi decisión: el nombre]**

```
app ── error ──> Vigía ── issue nuevo ──> rutina "análisis" (Haiku)
                   ^                          │ lee el issue y el código
                   └────── veredicto ─────────┤
                                              └─ real o dudoso ──> push + mail
8:30  rutina "reporte diario": resumen + analiza lo que haya quedado sin veredicto
```

## 4. Cambios en Vigía

**4.1 Webhook con formato `claude-routine`.** Un webhook suma `format`: `standard` (el de hoy, por defecto) o `claude-routine`.
- Solo acepta URLs `https://api.anthropic.com/v1/claude_code/routines/<id>/fire` y pide el token de esa rutina. El token se guarda como los secretos de webhook actuales y nunca se devuelve.
- Manda `Authorization: Bearer`, `anthropic-version` y `{"text": "<json>"}`. El texto lleva solo campos armados por Vigía (tipo, proyecto, resumen, id del issue). **Nunca el título del error**: el agente lo lee de la API, donde llega marcado como dato no confiable.
- Espera hasta 15 s y **no reintenta**: la API no es idempotente y un reintento abriría dos corridas. Lo que falle lo levanta el reporte de las 8:30.

**4.2 Aviso `issue.regressed`.** Hoy, un issue resuelto que vuelve se reabre pero no avisa. Sale con las mismas reglas que `issue.new`: solo producción, severidad error o critical, y los topes existentes.

**4.3 Tope diario por webhook.** En `claude-routine`: 10 avisos de issues y 5 de caídas por día UTC, configurables. Pasado el tope no dispara más ese día y queda en el registro de entregas como `skipped`.

**4.4 Veredictos.** Tabla nueva `issue_triage` (migración 0008), una fila por análisis:

| Campo | Contenido |
|---|---|
| `verdict` | `real`, `noise` o `unclear` |
| `summary`, `cause`, `next_step` | texto corto; `cause` puede ser "causa no clara" |
| `session_url` | link a la corrida de Claude |
| `created_at` | fecha |

- `POST /api/v1/issues/{id}/triage` y tool `triage_issue`. `get_issue` muestra el historial; `list_issues` muestra el último veredicto y acepta `triage=pending`.
- `noise` deja el issue en `ignored` por 14 días. Excepción: los de severidad `critical` y los de uptime quedan abiertos aunque el veredicto sea ruido.
- Un issue con veredicto que regresa vuelve a estar pendiente.
- Las filas se borran junto con su issue (90 días).

**4.5 Token de análisis `vgt_`.** Secreto opcional `AGENT_TRIAGE_TOKEN`: lee todo y solo puede escribir veredictos. Con el token de admin, un texto malicioso que engañe al agente podría borrar monitores o crear tokens; con este, lo peor es silenciar issues no críticos por 14 días, a la vista en el reporte.

## 5. Repo `vigia-flow` y rutinas

Contenido: `prompts/analisis.md`, `prompts/reporte-diario.md`, `criterios.md` y `README.md` (cómo crear, pausar y rotar tokens). El prompt guardado en cada rutina solo dice qué archivo seguir, así los cambios quedan versionados.

**Rutina de análisis** (Haiku 5.5, disparo por API), con `vigia-flow` y los 4 repos de los proyectos:
1. Toma el id del aviso y lee el issue en Vigía. Si ya tiene veredicto vigente, termina.
2. Busca en el código los archivos del componente. Solo lectura: no edita, no crea ramas.
3. Decide según `criterios.md`:
   - **real:** un usuario vio algo roto, se perdió una operación o falló una integración;
   - **noise:** extensiones, bots, sesión vencida, pruebas ("vigia check"), un corte aislado que se recuperó solo;
   - **unclear:** no alcanza la evidencia. Ante la duda, nunca `noise`.
4. Guarda el veredicto.
5. `real` o `unclear`: push y mail, solo a Matías, con qué pasó, a quién afecta, causa probable y próximo paso. `noise`: sin aviso, va al reporte diario.

Ante una caída, primero comprueba si el sitio ya volvió y avisa en todos los casos.

**Reporte diario** (la rutina actual, 8:30): analiza los pendientes, lista los veredictos del día anterior **incluido todo lo descartado como ruido**, e informa si hubo entregas fallidas o topes alcanzados.

**Acceso:** un entorno de nube propio con red limitada al hub. El token va como secreto de red del entorno, que el agente nunca ve, en vez de escrito en el prompt. **[Verificar]** que el secreto se pueda mandar como `Authorization: Bearer`; si no, va como variable del entorno.

## 6. Orden, limpieza y piloto

**Limpieza incluida:**
- rotar el token de lectura `vgr_`, que hoy está en el prompt y en los logs de cada corrida;
- cerrar los 11 issues de prueba;
- sacar a Hermes de `llms.txt` y del backlog;
- pausar UptimeFlare, sin borrarlo, una vez que una caída de prueba llegue por el flow.

**Lo que hace Matías a mano:** generar el token de disparo en claude.ai (solo se puede desde la web) y cargar los secretos.

**Prueba de punta a punta:** un error de prueba, una regresión y una caída en `vigia-sandbox`, más un error con texto que intente dar órdenes. Antes del piloto, los 3 errores reales del 14/12 se analizan a mano con las mismas instrucciones.

**Pasa a etapa 2 cuando:** haya al menos 10 issues reales de producción analizados, Matías coincida con 9 de cada 10, y ningún error real haya quedado como ruido. Si Haiku no llega, se prueba Sonnet antes de cambiar el diseño.

**Costo:** $0 en Cloudflare (un pedido saliente por aviso). En Claude, usa la cuota de la suscripción: como mucho 15 análisis por día más el reporte.

## 7. Lo que sigue (esbozo)

**Etapa 2.** Un veredicto `real` dispara una segunda rutina con un modelo más capaz. Reproduce el error con un test que falla, lo arregla y abre un PR. Matías mergea **[Mi decisión]**. Desplegado el arreglo, el issue pasa a resuelto y empieza una ventana de observación de 7 días, más larga si el error era esporádico. Si no vuelve, queda verificado; si vuelve, `issue.regressed` reinicia el flow.

**Etapa 3.** Panel de solo lectura: errores resueltos, causa, PR, días sin reaparecer y aciertos del análisis. Es un proyecto aparte que consume la API de Vigía, como ya estaba decidido en el diseño v1. Los veredictos se guardan desde la etapa 1 para que tenga historia.

## 8. Riesgos

- **La API de disparo cambia:** el reporte diario sigue andando sin ella; se pierde inmediatez, no errores.
- **Se agota la cuota de Claude:** el disparo falla, queda registrado y se analiza a la mañana siguiente.
- **Timeouts de Vercel:** la función muere antes de reportar. No lo cubre esta etapa; queda en el backlog.
- **`whatsapp-webhook` de turnos-medicos** no reporta hasta que se despliegue la versión con Vigía. También queda en el backlog.
