# Lumi 2.0 — Registro de cambios

## Fase 2.2 — Voz propia de Lumi en LumiChat (2026-12-03)

Sin commits. Solo cambia **LumiChat**. Probado en el OPPO (CPH2205, Android 13).

**Qué es:** una voz Piper (VITS, *medium*, 22.050 Hz) afinada desde `es_MX/ald/medium` con 1.500 frases
que dijo la voz «Ono_Anna» de Qwen3-TTS (Apache-2.0) en español, entrenada en Google Colab
(`lumichat/voice-training/`). Suena **en el teléfono, sin conexión**, con sherpa-onnx.

| Cambio | Detalle |
|---|---|
| `app/src/main/assets/tts/` (nuevo, ~62 MB) | `lumi.onnx` (el `.onnx` exportado + metadatos de sherpa-onnx: `model_type=vits`, `comment=piper`, `voice=es-419`, `has_espeak=1`…), `tokens.txt` (sin los 5 diptongos ingleses de varios caracteres, que sherpa-onnx no lee) y `espeak-ng-data/` solo con español (1 MB de los 18 MB). Se generan con `voice-training/preparar_voz_sherpa.py` (sin el paquete `onnx`). Huellas de la exportación en uso (la segunda, más entrenada): `.onnx` original `c7974da1…a1ca505`, `lumi.onnx` `4aec0346…81fa0fda` (la primera era `2e0c6cd5…afd2536dc`) |
| `espeak-ng-data.tar.bz2` | 7,25 MB, https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models, SHA-256 `4135ccf82e1f40613491c0874d4945ae9e9c7840933d8e25a6f9e003d9ebf533`, GPL-3.0. Descarga autorizada por el usuario |
| sherpa-onnx **2.0.3 → 1.13.8** | La 2.0.0 quitó espeak-ng (k2-fsa/sherpa-onnx#4055): con ella la voz Piper no convierte texto en sonidos. `sherpa-onnx-1.13.8.aar`, 50,1 MB, SHA-256 `633c24321e06b1fe79feafa03ea16cbc0f8a286641e2da3559bac91bdb13bd96`, descarga autorizada. Actualizados `build.gradle.kts`, `scripts/fetch-sherpa-onnx.ps1` y `WAKE_WORD.md`. El `.aar` 2.0.3 sigue en `app/libs` sin usarse |
| `voice/LumiVoice.kt` (nuevo) | Carga el modelo en un hilo propio, copia `espeak-ng-data` a la memoria de la app la primera vez, genera frase a frase (`maxNumSentences = 1`) y reproduce con `AudioTrack` (`USAGE_ASSISTANT`), ganancia 0,9 contra la saturación. `noise_scale` 0,45 y `noise_w` 0,6 (el modelo trae 0,667 / 0,8) para que suene menos metálica, a petición del usuario. El estilo aplica la velocidad al generar y el tono al reproducir. El receptor de audio es una clase (`Feed`) con `invoke(float[])`: con una lambda, sherpa-onnx no encuentra el método por JNI y la app se cierra |
| `VoiceEngine.kt` | Con «Lumi (voz propia)» elegida (la opción por defecto), la conversación, la interrupción por voz y «Escuchar» usan `LumiVoice`; si el modelo no carga, se usa la voz del sistema |
| Ajustes → Voz | La primera opción pasa a ser «Lumi (voz propia)» (antes «Automática»); las voces del sistema siguen disponibles |
| «Leer en voz alta las respuestas» (nuevo, apagado por defecto) | Con el chat escrito, Lumi dice cada respuesta completa con la voz elegida (`VoiceEngine.readAloud`, sin markdown). Se calla al enviar otro mensaje, al apagar la opción o al abrir una conversación por voz. DataStore `speak_replies` |

**APK:** 124 MB (antes 71 MB).

| Prueba | Resultado |
|---|---|
| `gradle :app:assembleDebug` | Compila sin errores |
| OPPO: Ajustes → Voz → «Escuchar» con «Lumi (voz propia)» | Suena la frase de prueba (73.485 muestras, 3,3 s), sin errores en el registro |
| OPPO: chat escrito «Hola» con «Leer en voz alta» activado | La respuesta se leyó completa (360.563 muestras, 16,4 s). Entre frases hubo un corte de la pista (*underrun*): la frase siguiente tarda más en generarse que en sonar la anterior, así que puede oírse una pausa |
| OPPO: «Hi Lumi» con sherpa-onnx 1.13.8 | El modelo carga y escucha 100 s sin cerrarse. **Detección no probada** tras el cambio |
| Conversación completa con la voz propia, interrupción por voz, estilos Suave/Aguda, tiempo de carga y uso de memoria | **No probado** |

## Fase 2.2 — Correcciones en el OPPO (2026-11-28)

Sin commits. Solo cambia **LumiChat**. Probado en el OPPO (CPH2205, Android 13, idioma es-CO).

| Problema | Causa | Corrección |
|---|---|---|
| La app se cerraba al abrirse con «Hi Lumi» activado | El modelo `-mobile` (formas fijas) hace abortar a onnxruntime en un `Reshape` | Modelo normal `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2` (17,6 MB, `f170013b…9b6561a`, coincide con su `checksum.txt`; descarga autorizada por el usuario), archivos fp32. Además, marca de seguridad: si el proceso muere decodificando, «Hi Lumi» se apaga con aviso en vez de cerrar la app en bucle |
| «Falta el paquete de reconocimiento de voz en español sin conexión» | No hay paquete es-CO; ColorOS bloquea la ventana de descarga de Google | Se elige cualquier paquete de español instalado (es-US, es-MX, es-419, es-ES); si no hay ninguno, el reconocedor de Google **con conexión** (gratis; el audio de la conversación puede ir a Google). Ajustes → Voz muestra cuál se usa. «Hi Lumi» sigue siendo solo en el teléfono |
| Ajustes partía las etiquetas letra a letra con valores largos | `InfoRow` daba todo el ancho al valor | Etiqueta y valor comparten la fila; el valor va a la derecha |

**Voz de Lumi en Ajustes** (`VoiceState.kt` → `VoiceStyle`, `VoiceEngine.kt`, `SettingsRepository.kt`,
`SettingsScreen.kt`, `MainActivity.kt`, `strings.xml`): estilo Natural / Suave / Aguda (anime) (tono y
velocidad de la voz del sistema: 1,0/1,0 · 0,92/0,94 · 1,45/1,08), elección entre las voces en español
instaladas sin conexión (o «Automática») y botón «Escuchar». Se guarda en DataStore (`voice_style`,
`voice_name`); una voz que ya no está instalada vuelve a «Automática». Sin descargas: no cambia el
timbre, solo tono y velocidad.

**APK:** 71 MB (modelo fp32 de 13,9 MB en vez de 4,3 MB).

| Prueba | Resultado |
|---|---|
| `gradle :app:assembleDebug` | Compila sin errores |
| OPPO: abrir la app con «Hi Lumi» activado | No se cierra; registro de fallos vacío |
| OPPO: conversación por micrófono | 3 frases transcritas («Cómo estás»…) y respondidas en voz alta |
| OPPO: «Hi Lumi» | 1 activación registrada en Ajustes, abrió la conversación |
| Falsas activaciones por hora, batería, pantalla apagada | **No medido** |

Observado, sin corregir (fuera de esta tarea): el modelo de Lumi dijo «Me llamo Lumina» y la
respuesta muestra `**negritas**` sin formato en la burbuja.

## Fase 2.2 — Palabra de activación «Hi Lumi» en LumiChat (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Solo cambia **LumiChat**; el Server no cambia.
Decisión del usuario: opción A (sherpa-onnx, detección de palabras clave) con la frase «Hi Lumi».

### Descargas (autorizadas por el usuario)

| Archivo | Origen | Tamaño | Huella SHA-256 |
|---|---|---|---|
| `sherpa-onnx-2.0.3.aar` | release oficial `k2-fsa/sherpa-onnx` v2.0.3 | 52,4 MB | `4c766e2e…a2ec50` (fijada en `scripts/fetch-sherpa-onnx.ps1`) |
| `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01-mobile.tar.bz2` | release oficial `k2-fsa/sherpa-onnx` `kws-models` | 15,7 MB | `2e6ac257…88864d`, coincide con su `checksum.txt` |

Ambos Apache-2.0, sin cuenta ni servicio externo. Detalle en `lumichat/WAKE_WORD.md`.

### Cambios

| Archivos | Qué hace |
|---|---|
| `lumichat/…/voice/WakeWordDetector.kt` | Escucha «Hi Lumi» en el teléfono (sherpa-onnx, modelo `zipformer-gigaspeech-3.3M` en inglés; frase en símbolos `▁HI ▁ LU M I`). Lee el micrófono a 16 kHz en un hilo propio; al detectar la frase suelta el micrófono antes de avisar. Sensibilidad Baja / Normal / Alta (umbral y refuerzo de la frase). No transcribe ni guarda audio |
| `lumichat/…/voice/VoiceEngine.kt`, `VoiceService.kt`, `VoiceState.kt` | Modo «Hi Lumi» opcional en el mismo servicio de micrófono de la 2.1 (primer plano, notificación fija y «Detener»): espera la frase; al oírla suena un tono y se abre la conversación; al terminar vuelve a esperar. El micrófono nunca lo usan los dos a la vez. «Detener», apagar la opción, cerrar sesión o quitar la app de recientes cierran todo. Cuenta activaciones (para medir falsas activaciones por hora) |
| `lumichat/…/ui/SettingsScreen.kt`, `ChatScreen.kt`, `MainActivity.kt`, `data/SettingsRepository.kt`, `res/values/strings.xml` | Ajustes → **Hi Lumi**: interruptor (apagado por defecto, pide el permiso del micrófono), sensibilidad, estado, activaciones y última. En el chat, «Di "Hi Lumi" para hablar» mientras espera. Se reanuda al abrir la app si quedó activado |
| `lumichat/app/build.gradle.kts`, `.gitignore`, `scripts/fetch-sherpa-onnx.ps1`, `app/src/main/assets/kws/`, `WAKE_WORD.md`, `README.md` | Motor como dependencia local (no versionado; el script lo descarga y comprueba la huella); modelo en `assets/kws` (5,2 MB); solo `arm64-v8a`; versión 2.1.0 (código 3). README al día (ya no hay clave de dispositivo) |

**APK:** de 19 MB a 56 MB (librerías nativas de sherpa-onnx 33 MB sin comprimir, como recomienda
Android para cargarlas directamente; modelo 4,3 MB).

**Plan de la Fase 2:** la aceptación «en reposo no hay micrófono abierto» se mantiene con la opción
apagada (por defecto). Con «Hi Lumi» activado el micrófono queda abierto a propósito, con notificación
fija e indicador de Android, y solo para la frase.

### Pruebas

| Tipo | Resultado |
|---|---|
| Símbolos de la frase | El método (Viterbi sobre `bpe.model`) reproduce exactamente los 9 ejemplos del modelo; «HI LUMI» → `▁HI ▁ LU M I` |
| LumiChat | `gradle :app:assembleDebug` (Gradle 8.9, JDK 21): **compila sin errores ni avisos**; APK de debug generado |
| `scripts/fetch-sherpa-onnx.ps1` | Ejecutado: reconoce el archivo presente y verificado |
| Teléfono (OPPO) | **No ejecutado**: detección, falsas activaciones por hora, batería y comportamiento con la pantalla apagada se miden en las pruebas de aceptación |

### Pendiente

- Sesiones de voz en el Server (punto 5 del plan de la Fase 2): hoy la voz viaja como mensajes del
  chat y la presencia ya muestra la actividad; se propone como 2.3 si aporta.
- Medir en el OPPO y ajustar la sensibilidad por defecto.
- Tras reiniciar el teléfono hay que abrir LumiChat una vez (Android no deja abrir el micrófono en
  segundo plano).

### Cómo revertir

Instalar el APK anterior (o apagar «Hi Lumi» en Ajustes, que cierra el micrófono).

## Fase 3.2 — Posponer, aprobar y rechazar desde la notificación del teléfono (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cambian el **Server** y **LumiChat**. Cierra la
Fase 3.

### Cambios

| Archivos | Qué hace |
|---|---|
| `server/src/modules/lumi/events/notice-snooze.ts` | **Posponer**: no crea un aviso nuevo; guarda en el mismo aviso `snoozedUntil` y, a esa hora, vuelve a enviar el push con el mismo id (conserva sus datos, p. ej. la aprobación). Solo avisos de Lumi propios y sin leer; de 5 min a 24 h. Al vencer: si ya se leyó (en Lumia Admin u otro teléfono) no se envía; si su categoría está apagada, tampoco; si cae en el horario de silencio, espera y se envía al terminar (se vuelve a mirar cada 15 min). Barrido cada 30 s, con reclamación atómica por aviso (dos instancias no lo envían dos veces) |
| `server/src/modules/notifications/infrastructure/notification.repository.ts`, `…/automation-adapters.ts` | Campo `snoozedUntil` con índice parcial `notifications_snoozed_until` (se crea al arrancar); `snooze`, `claimDue`, `reschedule`. Constante `LUMI_NOTIFICATION_TYPE` |
| `server/src/routes/lumi-notifications.routes.ts`, `app.context.ts`, `server.ts` | `POST /api/lumi/notifications/:id/snooze` `{ minutes }` (30 por minuto; `admin.access` + `lumi.use`; 404 si no es suyo o no es de Lumi, 409 `NOTICE_ALREADY_READ`). El barrido arranca con el Server |
| `lumichat/…/fcm/LumiNoticeNotifier.kt`, `NoticeActionReceiver.kt` | Botones de la notificación: **Posponer 1 h**, **Marcar como leída** y, si el aviso acompaña una aprobación, **Revisar**. Posponer y marcar los valida el Server con la sesión; si fallan, la notificación se queda |
| `lumichat/…/ui/ApprovalDialog.kt`, `MainActivity.kt`, `data/api/LumiApi.kt`, `res/values/strings.xml` | **Aprobar / rechazar**: «Revisar» abre la app con la aprobación tal como la guardó el Server (tipo, resumen, caducidad). Solo al pulsar «Aprobar» o «Rechazar» se resuelve, con la API de aprobaciones de la 4.1 y el mismo `paramsHash` mostrado (un solo uso; si cambió, el Server la rechaza). Resuelta, se quita la notificación y el aviso se marca como leído. Si ya no está pendiente, lo dice. Nada se ejecuta por recibir el push ni desde la propia notificación |

Sin dependencias ni variables nuevas. Lumia Admin no cambia (los avisos pospuestos siguen sin leer
en su centro de avisos hasta que se leen).

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-notice-snooze.test.ts`) | **6 pasan**: reenvío al vencer una sola vez con su categoría; solo avisos propios de Lumi sin leer; leído mientras estaba pospuesto → no se envía; categoría apagada → no se envía; horario de silencio → espera y se envía al terminar; un fallo del push no detiene el resto; ruta con Fastify real (401/403, validación estricta, 404 ajeno, 409 leído, hora devuelta) |
| Server, integración (`tests/integration/lumi-notice-snooze.integration.test.ts`) | **No ejecutada**: necesita `MONGO_TEST_URI` local (reclamación atómica con dos barridos a la vez, reprogramar) |
| Server, suite completa | 947 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola: 47/47) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| LumiChat | `gradle :app:assembleDebug` (Gradle 8.9, JDK 21): **compila sin errores ni avisos**; APK de debug generado |
| Teléfono (OPPO), push real | **No ejecutados**: se comprueban en las pruebas de aceptación |

### Pendiente

- Solo los avisos con aprobación llevan «Revisar»: hoy, las automatizaciones que Lumi propone (4.3).
  Las demás aprobaciones nacen en una conversación o en Lumia Admin, donde ya se resuelven.
- Posponer tiene un único plazo en la notificación (1 h); el Server acepta de 5 min a 24 h.
- Pendiente de fases anteriores: 2.2 (palabra «Lumi»; necesita descargar un modelo, con permiso).

### Cómo revertir

Volver al commit anterior de `server` e instalar el APK anterior de LumiChat. El campo `snoozedUntil`
puede quedarse (se ignora) y el índice puede borrarse.

## Fase 6.2 — Centro de actividad en Lumia Admin (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cambian el **Server** y **Lumia Admin**. Con esta
fase queda completa la Fase 6.

### Cambios

| Archivos | Qué hace |
|---|---|
| `server/src/modules/lumi/activity/activity.ts` | Foto de **solo lectura** de lo que pide atención: salud (Redis, IA Assistant, Ollama), aprobaciones pendientes (sin `payload`), tareas activas y en pausa con las 5 próximas ejecuciones, objetivos activos (vencidos y sin avances primero), iniciativas abiertas, **errores de los últimos 7 días** (ejecuciones fallidas del gestor de tareas —«se reintentará» o «falló»—, acciones fallidas o sin respuesta del agente de escritorio en hasta 5 equipos activos, y dependencias caídas) y dispositivos. Cada fuente se consulta por separado: si una falla, su sección sale `null`, se lista en `unavailable` y se registra en el log; el resto se sirve igual |
| `server/src/routes/lumi-activity.routes.ts`, `routes/index.ts` | `GET /api/lumi/activity` (30 por minuto). `admin.access` + `lumi.use`; solo datos de quien llama. Los equipos solo con `desktop.devices.read` (y el agente activo); las iniciativas, filtradas por los permisos de quien llama, como en su página. Teléfonos con el mismo criterio de «recibe avisos» que `GET /lumichat/devices`, sin exponer el id de sesión |
| `lumia-admin/app/pages/lumi/actividad.vue` | Página **Lumi → Actividad**: resumen (aprobaciones, errores, tareas activas, objetivos que piden atención) y tarjetas de estado, aprobaciones, errores, tareas, objetivos, iniciativas y dispositivos. **Acciones reales** con las rutas de siempre: aprobar y rechazar (con `paramsHash`, un solo uso), pausar y reanudar tareas; enlaces a cada página y al equipo de un error. Se actualiza cada minuto solo con la pestaña visible |
| `lumia-admin/server/api/admin/lumi/activity.get.ts`, `shared/schemas/lumi.ts` | Proxy BFF validado con zod (`lumiActivitySchema`) |
| `lumia-admin/app/features/shell/navigation.ts`, `docs/modules.md` | Entrada «Actividad» (primera del grupo Lumi) |

Sin dependencias nuevas, sin colecciones nuevas, sin escritura nueva: las acciones usan rutas ya
existentes. LumiChat no cambia.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-activity.test.ts`) | **5 pasan**: resumen de tareas, aprobaciones, objetivos (orden) e iniciativas abiertas; errores de tareas, equipo y salud ordenados, con ventana de 7 días y equipo revocado excluido; fuente caída → solo esa sección no disponible; ruta con Fastify real (401/403, datos del usuario, teléfono con sesión cerrada sin avisos, equipos solo con `desktop.devices.read`, iniciativas con los permisos de quien llama) |
| Server, suite completa | 941 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (533 ms frente a 500; pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify` (contratos, 87 permisos, typecheck, build): OK |
| Navegador, datos reales | **No ejecutados**: se comprueban en las pruebas de aceptación |

### Pendiente

- Los errores son una ventana: las últimas 100 ejecuciones del gestor de tareas y las últimas 20 por
  equipo (hasta 5 equipos). Para el historial completo están Automatizaciones y Dispositivos.
- No hay «reintentar» una ejecución fallida: el gestor de tareas no lo expone y no se inventa aquí.
- Las aprobaciones de acciones en un equipo se aprueban sin «no volver a preguntar»; esa opción
  sigue en Aprobaciones.
- Sin tiempo real: se actualiza cada minuto (o al volver a la pestaña si la foto tiene más de 30 s).
- Pendientes de fases anteriores: 2.2 y 3.2.

### Cómo revertir

Volver al commit anterior de `server` y `lumia-admin`. No hay datos que limpiar.

## Fase 6.1 — Objetivos con pasos, seguimiento y evaluación (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cambian el **Server** y **Lumia Admin**. La Fase 6
se divide en 6.1 (objetivos, esta) y 6.2 (centro de actividad en Lumia Admin).

### Cambios

| Archivos | Qué hace |
|---|---|
| `server/src/modules/lumi/goals/goal.ts` | `identity_db.lumi_goals`: objetivo (título, detalle, fecha límite local opcional, estado `active`/`achieved`/`abandoned`), hasta **12 pasos**, historial de seguimiento (últimos 50 eventos), evaluación y `lastProgressAt`. Máximo **20 activos** por usuario. Escritura optimista: se reemplaza el documento solo si `rev` no cambió (dos cambios a la vez no se pisan; se reintenta) |
| `server/src/modules/lumi/goals/goal.service.ts` | **Tareas derivadas**: un paso puede llevar recordatorio, que es una tarea normal del gestor de tareas (mismo límite de 100, scheduler y avisos); completar o quitar el paso, o abandonar o lograr el objetivo, cierra su recordatorio. Con todos los pasos hechos el objetivo pasa solo a **logrado**. **Plan de la IA**: la IA Assistant (`/generate`) propone hasta 6 pasos; el Server los limpia (sin viñetas, sin repetidos ni los que ya existen) y los deja como **aprobación `goal_plan`** (24 h): no se añade nada hasta aprobarla. **Revisión** (en el barrido de iniciativas, cada 30 min): al vencer la fecha evalúa una vez (pasos hechos / total) y avisa; con una semana sin avances avisa con el siguiente paso (una vez por semana). El estado final lo decide el administrador. Chat: «¿cómo van mis objetivos?» responde por reglas, sin modelo |
| `server/src/routes/lumi-goals.routes.ts`, `routes/index.ts` | `GET/POST /api/lumi/goals`, `GET/PATCH /api/lumi/goals/:id`, `POST …/:id/status`, `POST …/:id/steps`, `PATCH/DELETE …/:id/steps/:stepId`, `POST …/:id/plan` (6 por minuto). `admin.access` + `lumi.use`; cada usuario solo los suyos; entrada validada con zod (`strict`) |
| `server/src/routes/lumi-approvals.routes.ts`, `modules/lumi/actions/pending-action.ts` | Tipo de aprobación `goal_plan`, resuelto por la API de aprobaciones de siempre (un solo uso, hash de parámetros, auditoría). No se enlaza a una conversación (igual que las propuestas de la 4.3) |
| `server/src/modules/lumi/events/lumi-notifier.ts` | Los avisos de objetivos salen por la categoría «Iniciativas de Lumi», con tema `goal:<id>:due` o `goal:<id>:stalled` (deduplicación) |
| `server/src/routes/lumi.routes.ts`, `server/src/app.context.ts` | Orden del chat de objetivos (después de la memoria); servicio `lumiGoals` y revisión en el barrido de iniciativas; avisos solo a quien conserva `admin.access` + `lumi.use` |
| `lumia-admin/app/pages/lumi/objetivos.vue`, `app/features/lumi-admin/components/LumiGoalCard.vue` | Página **Lumi → Objetivos**: crear con fecha y detalle; por objetivo, barra de progreso, pasos con casilla, recordatorio opcional (hora de la tienda) y origen («Propuesto por Lumi»), «Proponer pasos con Lumi» con «Añadir estos pasos» / «Descartar» (resuelve la aprobación con su `paramsHash`), editar, logrado, abandonar (con confirmación), reactivar, evaluación y seguimiento |
| `lumia-admin/server/api/admin/lumi/goals/**`, `shared/schemas/lumi.ts` | 8 proxies BFF validados con zod a la entrada y a la salida. El esquema de aprobaciones acepta `goal_plan` (sin esto, la página Aprobaciones fallaría al haber una propuesta) |
| `lumia-admin/app/pages/lumi/aprobaciones.vue`, `app/features/shell/navigation.ts`, `app/components/ui/BaseCheckbox.vue`, `docs/modules.md` | Etiqueta «Pasos para un objetivo»; entrada «Objetivos» en el menú; `BaseCheckbox` admite `disabled` (opcional, compatible) |

Sin dependencias nuevas. LumiChat no cambia (no interpreta tipos de aprobación).

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-goals.test.ts`) | **11 pasan**: pasos, logrado automático e historial; recordatorio como tarea y cierre al completar, quitar o abandonar; hora pasada rechazada; escritura optimista y límite de activos (también al reactivar); limpieza del plan; proponer no añade, aprobar añade una sola vez con origen Lumi y auditoría, rechazar no añade; sin IA o sin pasos útiles no hay propuesta; evaluación única al vencer con aviso por «Iniciativas» y nueva evaluación con fecha nueva; aviso semanal sin avances y sin aviso si no hay permiso; orden del chat; rutas con Fastify real (401/403, validación, aislamiento por usuario, plan aprobado por la API de aprobaciones) |
| Server, integración (`tests/integration/lumi-goals.integration.test.ts`) | **No ejecutada**: necesita `MONGO_TEST_URI` local |
| Server, suite completa | 936 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify` (contratos, permisos, typecheck, build): OK |
| Navegador, IA real, avisos reales | **No ejecutados**: se comprueban en las pruebas de aceptación |

### Pendiente

- 6.2: centro de actividad completo en Lumia Admin (estado, tareas, aprobaciones, automatizaciones,
  errores, dispositivos) con acciones reales.
- Objetivos sin métricas automáticas: el progreso son los pasos, no datos de la tienda (ventas,
  pedidos). Medir contra datos reales necesita fuentes por objetivo; se propone tras la 6.2.
- Lumi no crea objetivos desde el chat (solo informa); se crean en Lumia Admin.
- Una propuesta de pasos por usuario a la vez (una nueva sustituye a la anterior, como en la 4.1);
  responder «no» en el chat también la descarta.
- La revisión recorre hasta 500 objetivos activos por barrido.

### Cómo revertir

Volver al commit anterior de `server` y `lumia-admin`. La colección `lumi_goals` puede quedarse o
borrarse; los recordatorios ya creados son tareas normales y siguen en Automatizaciones.

## Fase 5.3 — Personalidad versionada (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Solo cambia la **IA Assistant** (`local-ai-assistant`).
Sin cambios en el Server, Lumia Admin ni LumiChat; el contrato de `/chat` no cambia.

### Cambios

| Archivos (local-ai-assistant) | Qué hace |
|---|---|
| `app/prompts/personality.py` | Perfiles versionados e inmutables: `base` (sin perfil, el comportamiento anterior) y `lumi-1`: se llama Lumi, tono cercano y profesional, tutea, primero la respuesta, respuestas cortas, sin emojis ni relleno, dice cuando algo es incierto, una sola pregunta si no entiende, usa recuerdos y resumen con naturalidad |
| `app/prompts/system_prompts.py` | El prompt del chat queda: reglas base (no afirmar acciones, no inventar; **tienen prioridad**, y así lo dice el rótulo del perfil) → perfil → capacidades del Server |
| `app/core/config.py`, `.env.example` | `ASSISTANT_PERSONALITY` (por defecto `lumi-1`). Un valor desconocido **impide arrancar** en lugar de caer en silencio al prompt base |
| `app/services/assistant_service.py` | El chat (normal y streaming) usa el perfil configurado. El modo web, `/generate` y `/select` no cambian |
| `app/api/v1/models.py`, `app/schemas/common.py` | `GET /api/v1/models` añade `personality` (campo nuevo; el Server no consume este endpoint) |
| `README.md` | Sección «Personalidad de Lumi» |

Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| IA Assistant, nuevas (`tests/test_personality.py`) | **6 pasan**: las versiones publicadas no cambian (huella sha256: editar `lumi-1` en sitio hace fallar la prueba); orden reglas → perfil → capacidades; `base` = prompt anterior; perfil desconocido rechazado en el prompt y en la configuración; el perfil llega al chat con `lumi-1` y con `base` no, y nunca a `/generate` |
| IA Assistant, suite completa (`python -m pytest`) | **206 pasan** (se ajustó `test_capabilities_prompt.py` al perfil por defecto) |
| Lint | No hay linter configurado en `local-ai-assistant` (sin ruff ni flake8) |
| Estilo real con Qwen | **No ejecutado**: se comprueba en las pruebas de aceptación |

### Pendiente

- El perfil añade unos 600 caracteres al prompt de sistema en cada turno (unos 150 tokens con un modelo de 2B).
- El modo web conserva su prompt de investigación, sin perfil, para no mezclar estilo con citas.
- Qwen 2B puede seguir el estilo de forma irregular; si `lumi-1` no convence, se crea `lumi-2`, no se edita.
- La versión activa solo se ve en `GET /api/v1/models`; no se guarda con cada respuesta ni se muestra en Lumia Admin.

### Cómo revertir

`ASSISTANT_PERSONALITY=base` en el `.env` de la IA Assistant y reiniciar el contenedor (sin desplegar código).
O volver al commit anterior de `local-ai-assistant`.

## Fase 5.2 — Compactación de conversaciones largas (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Solo cambia el **Server**: usa el `/api/v1/generate`
que la IA Assistant ya tenía y el campo de contexto de siempre. Sin cambios en Lumia Admin ni LumiChat.

### Cambios

| Archivos (server) | Qué hace |
|---|---|
| `src/modules/lumi/conversation/compaction.ts` | Antes, el modelo veía los últimos 12 mensajes y lo anterior se perdía. Ahora, cuando al menos **6 mensajes** han salido de esa ventana desde el último resumen, se resumen en segundo plano (no retrasa la respuesta): la IA Assistant recibe el resumen anterior y esos mensajes y devuelve uno nuevo (≤ 1000 caracteres, viñetas). **Compromisos pendientes por reglas, sin modelo**: «tengo que…», «debo…», «te aviso cuando…» se guardan tal cual (últimos 8), aunque el modelo los omita en el resumen. Incremental e idempotente (`throughSeq`: solo se guarda un resumen que avanza). Si la IA no responde, no se guarda nada y se reintenta en el turno siguiente |
| `src/modules/lumi/conversation/conversation.service.ts` | En cada turno con el modelo de una conversación existente, el resumen y los compromisos van **delante** del contexto (recuerdos y pantalla), rotulados como datos. Al guardar cualquier turno se programa la compactación. Borrar la conversación borra su resumen |
| `src/modules/lumi/services/context-budget.ts`, `src/routes/lumi.routes.ts` | `joinContext`: une resumen, recuerdos y pantalla en ese orden sin pasar de los 2000 caracteres que acepta la IA Assistant (se recorta lo último) |
| `src/app.context.ts` | `identity_db.lumi_conversation_summaries` (uno por conversación, `_id` = id de la conversación) |

Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-compaction.test.ts`) | **9 pasan**: extracción de compromisos del administrador y promesas de Lumi; no resume por debajo del lote; resume solo lo que salió de la ventana y **conserva el compromiso aunque el modelo lo omita**; incremental (parte del resumen anterior y los compromisos siguen); fallo de la IA → nada guardado y reintento correcto; el almacén solo acepta resúmenes que avanzan y de su dueño; limpieza y límite del texto del modelo; el resumen va delante del contexto solo en conversaciones existentes y se borra con la conversación; contexto combinado ≤ 2000 y en orden |
| Server, integración (`tests/integration/lumi-compaction.integration.test.ts`) | **No ejecutada**: necesita `MONGO_TEST_URI` local |
| Server, suite completa | 925 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Resumen real con Qwen | **No ejecutado**: calidad y tiempo del resumen se comprueban en las pruebas de aceptación |

### Pendiente

- 5.3: perfil de personalidad versionado en el prompt de sistema de la IA Assistant.
- Un compromiso ya cumplido sigue en la lista hasta que salgan otros 8 más nuevos (no se sabe por
  reglas si se cumplió). La memoria de la 5.1 sigue siendo el lugar para lo que debe durar.
- Con la ventana llena y un lote aún incompleto (menos de 6 mensajes fuera), esos mensajes no los ve
  el modelo hasta el siguiente resumen.
- Dos instancias del Server podrían resumir la misma conversación a la vez; solo se guarda una (la que
  avanza), la otra llamada a la IA se desperdicia.
- El resumen no se muestra en Lumia Admin ni en LumiChat (es interno del modelo).

### Cómo revertir

Volver al commit anterior de server. La colección `lumi_conversation_summaries` puede quedarse o
borrarse; las conversaciones no cambian.

## Fase 5.1 — Memoria de Lumi: recuerdos con procedencia, versiones y corrección (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cambian **Server** y **Lumia Admin**; LumiChat y la
IA Assistant no (los recuerdos viajan en el campo de contexto que ya existe). La compactación de
conversaciones (5.2) y el perfil de personalidad versionado en la IA Assistant (5.3) quedan para después.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/memory/memory.ts` | `identity_db.lumi_memory`: recuerdos por usuario de cuatro tipos (**preferencia, dato, compromiso, decisión**, clasificados por reglas). Cada uno lleva **procedencia** obligatoria: vía (chat o panel), quién, la frase exacta del chat y su conversación. **Corregir** marca el anterior `superseded` y crea la versión siguiente (`previousId`, `version`); **olvidar** lo marca `forgotten`. Nada se borra. Máximo 100 activos, 300 caracteres y una línea cada uno |
| server | `src/modules/lumi/memory/memory.service.ts`, `src/routes/lumi.routes.ts` | En el chat, antes del modelo y por reglas: «recuerda que…», «ten en cuenta que…», «olvida (lo de)…», «¿qué recuerdas de mí?». Con fecha u hora («recuerda que mañana a las 9…») sigue siendo un recordatorio. Lo mismo dicho de otra forma corrige el recuerdo anterior y lo dice («Antes… Ahora…»). Los recuerdos activos van al modelo **como datos rotulados**, antes del contexto de la pantalla, hasta 700 caracteres (el total no pasa de los 2000 que acepta la IA Assistant). Al guardar el turno, el recuerdo queda enlazado con su conversación |
| server | `src/routes/lumi-memory.routes.ts`, `src/app.context.ts`, `src/routes/index.ts` | `GET/POST /api/lumi/memory`, `PUT/DELETE /api/lumi/memory/:id`, `GET /api/lumi/memory/:id/history` (`admin.access` + `lumi.use`, solo los propios, cuerpos estrictos, 30 escrituras/min) |
| lumia-admin | `app/pages/lumi/memoria.vue`, `server/api/admin/lumi/memory/*`, `shared/schemas/lumi.ts`, `navigation.ts` | Página **Lumi → Memoria**: añadir, corregir (con historial de versiones), olvidar, y ver todo el historial con su procedencia |

Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-memory.test.ts`) | **13 pasan**: órdenes del chat con el texto original; con fecha u hora es recordatorio; clasificación; guardar con procedencia y sin duplicar; **una preferencia corregida reemplaza a la anterior con historial** y el modelo solo recibe la actual; cosas distintas no se pisan; olvidar deja constancia y deja de usarse; aislamiento entre usuarios y límite; enlace con la conversación; bloque de contexto rotulado y acotado; combinación con el contexto de la pantalla ≤ 2000; rutas reales (401/403, añadir en una línea, corregir con historial, versión antigua → 404, olvidar, ajenos → 404, cuerpos inválidos → 400) |
| Server, integración (`tests/integration/lumi-memory.integration.test.ts`) | **No ejecutada**: necesita `MONGO_TEST_URI` local |
| Server, suite completa | 916 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify`: **correcto** |
| Chat real con Qwen | **No ejecutado**: que el modelo use bien los recuerdos se comprueba en las pruebas de aceptación |

### Pendiente

- 5.2: compactación de conversaciones largas (hoy el modelo ve los últimos 12 mensajes) conservando
  los compromisos pendientes.
- 5.3: perfil de personalidad versionado en el prompt de sistema de la IA Assistant.
- Que la IA **proponga** recuerdos (y el Server los valide con confirmación) requiere cambiar la IA
  Assistant; hoy solo se guardan los que el usuario pide.
- La corrección automática compara palabras: dos recuerdos del mismo tipo que solo difieren en una
  palabra se tratan como el mismo. La respuesta siempre dice qué reemplazó, y el historial lo conserva.
- Los recuerdos son texto del propio administrador y van al modelo como datos rotulados; no pasan a
  otros usuarios.

### Cómo revertir

Volver al commit anterior de server y lumia-admin. La colección `lumi_memory` puede quedarse (nada más
la usa) o borrarse.

## Fase 4.3 — Automatizaciones propuestas por Lumi y aprobaciones enlazadas con su conversación (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cierra la Fase 4. Cambian **Server** y **Lumia
Admin**; LumiChat no.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/automation/services/automation-proposals.ts` | **Automatizaciones propuestas**: Lumi propone por su cuenta una automatización como aprobación `create_automation`. Mientras está pendiente, la automatización **no existe** (estado «propuesta»). Hoy hay una sola: la **revisión diaria de iniciativas a las 8:00**, para quien usa Lumi y no la tiene; sin ella el motor de iniciativas no trabaja para ese usuario. Parámetros cerrados del catálogo de propuestas (ligados por el hash). Vive 7 días; aprobada, rechazada o caducada, no se repite en 30 días. Aprobarla crea la rutina con el gestor de tareas de siempre; si el usuario ya la creó, no duplica |
| server | `src/app.context.ts`, `src/modules/lumi/initiatives/services/initiative-scheduler.ts` | Las propuestas se revisan en cada barrido de iniciativas (cada 30 min, mismo lock). Destinatarios: los mismos que los avisos de salud (LumiChat activo o chat en 30 días, con `admin.access` + `lumi.use`). Aviso «Lumi propone una revisión diaria» por el notificador (cuenta como «Iniciativas de Lumi») |
| server | `src/modules/lumi/actions/pending-action.ts`, `src/routes/lumi.routes.ts` | **Auditoría con correlación**: cada aprobación pedida en el chat queda enlazada con su `conversationId` al guardarse el turno (las propuestas de Lumi, no). Con el `executionId` de la 4.1 (que lleva al equipo) queda la cadena usuario → conversación → aprobación → resolución (vía y momento) → ejecución. Nuevos `hadRecent` y `attachConversation` |
| server | `src/routes/lumi-approvals.routes.ts`, `src/modules/lumi/events/lumi-notifier.ts` | La API de aprobaciones resuelve también `create_automation` y devuelve `conversationId`. Tema de deduplicación `approval:<id>` |
| lumia-admin | `app/pages/lumi/aprobaciones.vue`, `shared/schemas/lumi.ts` | Las propuestas aparecen en Lumi → Aprobaciones como «Propuesta de Lumi», con «Aprobar» / «Rechazar» |

Sin dependencias nuevas. Los registros nuevos de `lumi_approvals` llevan `conversationId` (los de la 4.1
se leen como null).

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-proposals.test.ts`) | **7 pasan**: propone solo a quien no tiene la rutina, como pendiente y con aviso (sin crear nada); no repite con una pendiente ni tras rechazarla hasta pasados 30 días; caducada no se aprueba ni se repite; aprobar crea la rutina una vez y guarda el resultado; no duplica si ya existe; una propuesta fuera del catálogo no crea nada; enlace con la conversación (solo recientes, sin enlazar, del usuario y nunca las propuestas); `hadRecent` |
| Server, ruta (`tests/unit/lumi-approvals.test.ts`) | +1: una propuesta se aprueba por la API y crea la rutina una vez (15 en total) |
| Server, integración | Ampliada (enlace y `hadRecent` en Mongo); **no ejecutada**: necesita `MONGO_TEST_URI` local |
| Server, suite completa | 903 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify`: **correcto** |
| Navegador, teléfono y barrido real | **No ejecutados** |

### Pendiente

- El catálogo de propuestas tiene una sola entrada; añadir otras (p. ej. un recordatorio de cierre de
  caja) es declarar su tipo, sus parámetros cerrados y su texto.
- El enlace con la conversación usa una ventana de 2 minutos tras crear la aprobación; dos
  conversaciones del mismo usuario pidiendo aprobaciones a la vez podrían cruzarse.
- No se guarda desde qué dispositivo se resolvió (sí la vía: chat, botón o Admin).
- Fase 3.2: aprobar, rechazar y posponer desde la notificación del teléfono con esta API.

### Cómo revertir

Volver al commit anterior de server y lumia-admin. Las propuestas pendientes dejan de poder
resolverse (el código anterior no conoce `create_automation`) y caducan solas; las rutinas ya creadas
al aprobar se quedan como cualquier otra.

## Fase 4.2 — Caídas de Redis, IA y Ollama, y política A/B/C del catálogo (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). Cambian **Server** y **Lumia Admin**; LumiChat no.
Las automatizaciones propuestas por Lumi y la correlación completa de la auditoría quedan para la 4.3.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/health/health-monitor.ts` | Monitor cada minuto: Redis del Server (`PING`), IA Assistant y Ollama (`GET /api/v1/health/dependencies` de la IA Assistant, endpoint ya existente, con la clave). Una caída cuenta tras **2 fallos seguidos** (con el inicio en el primero); la vuelta, con la primera respuesta. Si la IA Assistant no responde, Ollama queda «sin dato» |
| server | `src/app.context.ts`, `src/server.ts` | Al caer y al volver, un aviso por el notificador de la Fase 3.1 (centro de notificaciones y push sin texto) a quien usa Lumi: dueños de un LumiChat activo y quien habló con Lumi en los últimos 30 días, con `admin.access` + `lumi.use`. Cuenta como «Iniciativas de Lumi» en las preferencias. Cada caída tiene su id: no se guarda dos veces. Log `error` al caer, `info` al volver |
| server | `src/modules/lumi/infrastructure/lumi-assistant.client.ts` | `dependencies()`: lectura de la salud de la IA Assistant con tiempo límite de 5 s |
| server | `src/routes/lumi-notifications.routes.ts` | `GET /api/lumi/health` (`admin.access` + `lumi.use`): estado de los tres componentes según la última ronda |
| server | `src/modules/lumi/tools/*.ts` | Cada herramienta declara su **política** (obligatoria por tipo): `A` consulta (16 lecturas), `B` rutina con política aprobada (`device.music_control`: solo la pestaña de música de Lumia), `C` sensible con aprobación explícita (abrir, pulsar, escribir y poner música en un equipo). `policyViolation`: una consulta no puede tener efecto de control y una B/C debe tenerlo |
| lumia-admin | `app/features/lumi-admin/components/LumiHealthCard.vue`, `server/api/admin/lumi/health.get.ts`, `shared/schemas/lumi.ts`, `pages/lumi/notificaciones.vue` | Tarjeta **Estado de Lumi** en Lumi → Notificaciones: Redis, IA Assistant y Ollama con «Responde», «No responde» (desde cuándo) o «Sin dato» |

Sin dependencias nuevas ni cambios de esquema en Mongo.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-health.test.ts`) | **12 pasan**: una caída avisa una vez tras dos fallos (inicio en el primero) y una vez al volver; un fallo suelto no avisa; sin dato se conserva el estado; componentes independientes; comprobación que lanza o aviso que falla no rompen el monitor; texto en hora de la tienda e id por caída; lectura de `/health/dependencies` (Ollama bien, caído, respuesta rara, 401, sin red); política declarada y coherente en todo el catálogo; ruta real (401/403/estado) |
| Server, suite completa | 895 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify`: **correcto** |
| Caída real de Redis, la IA u Ollama | **No ejecutada**: son las pruebas de aceptación de abajo |

### Pendiente

- Fase 4.3: automatizaciones propuestas por Lumi (`proposed`) que se activan con una aprobación, y la
  conversación y el mensaje enlazados en cada aprobación (correlación completa de la auditoría).
- Si Redis está caído y hay varias instancias del Server, cada una avisa (la deduplicación usa Redis).
  En producción hay una sola.
- Con Redis caído el aviso por SSE solo llega a quien esté conectado a esa instancia; el push y el
  centro de notificaciones no dependen de Redis.
- La política A/B/C se comprueba al declarar (tipos y pruebas); la aprobación de las C la aplican sus
  herramientas con `lumi_approvals` (Fase 4.1), no un control central adicional.

### Cómo revertir

Volver al commit anterior de server y lumia-admin. No hay datos nuevos: los avisos de caídas ya
enviados quedan en el centro de notificaciones como cualquier otro.

## Fase 4.1 — Aprobaciones de Lumi: un solo uso, hash de parámetros y auditoría (2026-11-28)

Sin commits ni despliegue (pendiente de revisión). La Fase 2.2 (palabra «Lumi») espera las mediciones de
la 2.1 en el OPPO, así que se siguió con la Fase 4. Esta primera parte es el núcleo `lumi-approvals`; la
política A/B/C en el catálogo, las automatizaciones propuestas por Lumi y la detección de caídas de
Redis/Ollama quedan para la 4.2. Cambian **Server** y **Lumia Admin**; LumiChat no.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/actions/pending-action.ts` | Las acciones que esperan confirmación (borrar una rutina, actuar en un equipo) pasan a `identity_db.lumi_approvals`. Cada una lleva `paramsHash` (sha256 del tipo y los parámetros en forma canónica); si el registro no coincide, no se ejecuta y queda rechazada. Pasar de `pending` a `approved`/`rejected` es atómico (un solo uso). Caducan a los 10 min; una nueva del mismo tipo sustituye a la anterior (`superseded`). Se guarda quién la resolvió, por qué vía (`chat`, `button`, `api`), cuándo y el resultado, con el id de ejecución del equipo. Retención de 90 días (índice TTL) |
| server | `src/routes/lumi-approvals.routes.ts`, `src/routes/lumi.routes.ts` | `GET /api/lumi/approvals?status=pending\|all` y `POST /api/lumi/approvals/:id/resolve` `{decision, remember?, paramsHash?}` (`admin.access` + `lumi.use`, solo las propias, 30/min). Resolver hace lo mismo que responder «sí»/«no» en el chat. 404 si no es tuya, 409 si cambió (`APPROVAL_CHANGED`) o ya no está pendiente (`APPROVAL_NOT_PENDING`) |
| server | `src/modules/lumi/tools/desktop.tools.ts`, `tool.types.ts`, `desktop-agent/services/lumi-desktop-port.ts` | El «no» del chat queda como rechazo (antes se borraba sin rastro). Al aprobar se guarda el resultado y el `executionId` de la ejecución en el equipo. Nuevo `resolveDesktopApproval` para la API |
| server | `src/modules/lumi/automation/services/automation-commands.ts`, `src/app.context.ts` | El borrado de rutinas guarda su resultado. `resolveApproval` para la API. `services.lumiApprovals` |
| lumia-admin | `app/pages/lumi/aprobaciones.vue`, `server/api/admin/lumi/approvals/*`, `shared/schemas/lumi.ts`, `navigation.ts` | Página **Lumi → Aprobaciones**: pendientes con «Aprobar» / «Rechazar» (y «no volver a preguntar» en las del equipo) e historial con estado, vía y resultado. El proxy exige `paramsHash`: se aprueba exactamente lo que se ve |

Sin dependencias nuevas. `lumi_pending_actions` ya no se usa (se vacía sola en 10 min por su TTL).

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-approvals.test.ts`) | **14 pasan**: hash canónico, un solo uso con registro de quién y cómo, sustitución y botón antiguo, caducidad (`expired`), rechazo y aislamiento entre usuarios, resultado una sola vez y acotado, registro alterado → no se ejecuta; equipo: aprobar ejecuta una vez y guarda el `executionId`, rechazar no ejecuta; rutas reales (401/403, solo las propias y sin `payload`, aprobar una vez y 409 la segunda, 404 ajena, hash distinto → 409, cuerpo con campos de más → 400) |
| Server, integración (`tests/integration/lumi-approvals.integration.test.ts`) | **No ejecutada**: necesita `MONGO_TEST_URI` con un Mongo local (nunca Atlas). Cubre el índice único parcial, dos respuestas simultáneas y la caducidad |
| Server, suite completa | 883 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola). Las del chat del equipo y de música siguen pasando con el nuevo contrato |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify`: **correcto** |
| Navegador y equipo real | **No ejecutados** |

### Pendiente

- Fase 4.2: categoría A/B/C declarada por cada herramienta en el catálogo y aplicada en el Server;
  automatizaciones propuestas por Lumi (`proposed`) que esperan aprobación; caídas de Redis y Ollama
  detectadas y comunicadas.
- Fase 3.2 (ya desbloqueada): aprobar/rechazar y posponer desde la notificación del teléfono, con esta API.
- Aprobar desde Lumia Admin no añade la respuesta a la conversación donde se pidió: se ve en la lista.
- Las aprobaciones de precios de producción (`price-approval`) son otro flujo (de personas, no de Lumi)
  y no se migraron.

### Cómo revertir

Volver al commit anterior de server y lumia-admin. Las pendientes de `lumi_approvals` dejan de verse
(el código anterior usa `lumi_pending_actions`): como mucho se pierde una confirmación de los últimos
10 minutos. La colección `lumi_approvals` puede quedarse o borrarse.

## Fase 2.1 — Modo conversación por voz en LumiChat, sin descargas (2026-11-27)

Sin commits ni despliegue (pendiente de revisión). Solo cambia **LumiChat**: el Server y Lumia Admin no
se tocan (el texto reconocido viaja por el chat de siempre, con `clientMessageId`). Decisión: empezar con
lo que trae Android (sin dependencias ni modelos descargados) y medir en el OPPO antes de decidir si
hace falta sherpa-onnx o whisper.cpp. La palabra «Lumi» queda para la Fase 2.2.

### Cambios

| Archivo (lumichat) | Qué hace |
|---|---|
| `voice/VoiceState.kt` | Máquina de estados explícita: `Disabled → Idle → Listening → Transcribing → Processing → Speaking (→ Interrupted) → Listening`, más `Error`. Las transiciones no válidas se ignoran: un aviso tardío no reabre el micrófono |
| `voice/VoiceEngine.kt` | Reconocedor **del propio teléfono sin conexión** (`createOnDeviceSpeechRecognizer`, Android 12+) y voz del sistema **instalada** en español (`TextToSpeech`, se descartan las voces de red). Si falta cualquiera de los dos no hay modo conversación: nunca se usa el reconocimiento en la nube. Envía el texto con `LumiController.send`, lee la respuesta sin markdown, cierra el micrófono tras 3 silencios seguidos y al cerrar sesión. Mide cada vuelta |
| `voice/BargeInDetector.kt` | Interrupción por voz mientras Lumi habla: `AudioRecord` `VOICE_COMMUNICATION` con `AcousticEchoCanceler` y `NoiseSuppressor` si existen, y un VAD de energía (120 ms por encima del eco + 12 dB). Solo captura en `Speaking`; el audio se analiza en memoria y no se guarda |
| `voice/VoiceService.kt` | Servicio en primer plano tipo `microphone` solo durante la conversación, con notificación fija y botón **Detener**. `START_NOT_STICKY` y se detiene al quitar la app de recientes |
| `data/LumiController.kt` | `send(text, onReply)` devuelve si se envió y avisa con la respuesta final (o el error) |
| `ui/ChatScreen.kt` | Con el campo vacío, el botón de enviar es un micrófono. Durante la conversación, una barra con el estado, lo que se va entendiendo, **Interrumpir** y **Detener** |
| `ui/SettingsScreen.kt`, `MainActivity.kt` | Ajustes → **Voz (prueba)**: reconocedor sin conexión, voz elegida, cancelación de eco, supresión de ruido, interruptor «Interrumpir a Lumi hablando» y las últimas 10 mediciones. Permiso de micrófono pedido al primer uso |
| `LumiChatApp.kt`, `AndroidManifest.xml`, `strings.xml` | Canal «Modo conversación» (sin sonido), permisos `RECORD_AUDIO`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE`, `<queries>` del reconocedor y del TTS |

**Privacidad:** ningún audio sale del teléfono ni se guarda. Sale solo el texto reconocido, igual que si
se escribiera. En reposo no hay servicio ni captura. Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| LumiChat | `gradle --offline :app:assembleDebug :app:lintDebug`: **BUILD SUCCESSFUL**, 0 errores de lint, los mismos 9 avisos de antes (sin avisos del compilador de Kotlin) |
| Pruebas automáticas | **No hay**: LumiChat no tiene infraestructura de pruebas y JUnit no está en la caché de Gradle (instalarla requiere descarga) |
| Teléfono (latencias, interrupción, indicador de micrófono, ColorOS) | **No ejecutadas**: son las pruebas de aceptación de abajo |

### Pendiente

- Fase 2.2: palabra «Lumi» (decidir motor con las mediciones), sesiones de voz en el Server
  (`voice.session.*`, estados de presencia `listening`/`speaking`) y `RECONNECTING`.
- Lumi lee la respuesta cuando está completa (no frase a frase mientras llega): la latencia percibida
  incluye toda la respuesta de la IA.
- La voz es la primera en español instalada; Android no indica si es femenina. Se cambia en los ajustes
  de Texto a voz del sistema.
- El umbral de interrupción es fijo en código (prototipo): si hay falsas interrupciones con el altavoz,
  se ajusta con las mediciones o se apaga el interruptor (queda el botón).
- El interruptor de interrupción por voz no se guarda: vuelve a activado al reiniciar la app.

### Cómo revertir

Reinstalar el APK anterior. No hay datos ni cambios en el Server.

## Fase 3.1 — Avisos de Lumi en el teléfono, deduplicación y preferencias (2026-11-27)

Sin commits ni despliegue (pendiente de revisión). Núcleo de la Fase 3 del plan; «posponer» y
«aprobar/rechazar» desde la notificación quedan para la Fase 3.2 (dependen de las aprobaciones de la Fase 4).

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/events/lumi-notifier.ts` | **Punto único** de los avisos de Lumi (rutinas, recordatorios, seguimientos, iniciativas): deduplica por tema en una ventana de 10 min, guarda en el centro de notificaciones (como antes) y envía push a los teléfonos del usuario según sus preferencias. Un fallo del push no hace fallar el aviso |
| server | `src/modules/lumi/events/event-dedup.ts` | Ventana de deduplicación en Redis (`SET NX PX`, clave `lumia:lumi:dedup:*`), compartida entre instancias; en memoria sin Redis |
| server | `src/modules/lumi/events/notification-preferences.ts` | Preferencias por usuario en `identity_db.lumi_notification_preferences`: push de pedidos, rutinas e iniciativas, y horario de silencio en hora de la tienda (Bogotá, cruza la medianoche). Sin documento: todo activado y sin silencio |
| server | `src/routes/lumi-notifications.routes.ts` | `GET/PUT /api/lumi/notifications/preferences` (`admin.access` + `lumi.use`, cuerpo estricto, solo las del usuario de la sesión) |
| server | `src/modules/notifications/services/push.service.ts`, `push-device.repository.ts` | `notifyUser` (push a los teléfonos de un usuario con sesión viva y `lumi.use`). El push de pedidos respeta las preferencias y el silencio de cada usuario y no se repite para el mismo pedido en 24 h |
| server | `src/modules/lumi/automation/infrastructure/automation-adapters.ts`, `src/app.context.ts` | El motor de automatización, los seguimientos y las iniciativas usan el notificador |
| lumia-admin | `server/api/admin/lumi/notification-preferences/*`, `app/features/lumi-admin/components/NotificationPreferencesCard.vue`, `app/pages/lumi/notificaciones.vue`, `shared/schemas/lumi.ts` | Tarjeta **Avisos en el teléfono** en Lumi → Notificaciones |
| lumichat | `fcm/LumiNoticeNotifier.kt`, `fcm/NoticeActionReceiver.kt`, `fcm/LumiFirebaseMessagingService.kt`, `LumiChatApp.kt`, `AndroidManifest.xml` | Canal «Avisos de Lumi». Al llegar el push se pide el texto al Server con la sesión (sin red: texto genérico) y la notificación ofrece «Marcar como leída» (`PATCH /api/notifications/read`). Un aviso ya leído en Admin no se muestra |
| lumichat | `data/api/LumiApi.kt`, `data/LumiController.kt`, `ui/SettingsScreen.kt`, `MainActivity.kt`, `strings.xml` | Ajustes → **Avisos en este teléfono**: interruptores y horario de silencio (se deshace si el Server lo rechaza) |

**Privacidad:** el push de un aviso de Lumi solo lleva `type`, `notificationId` y `category`. El texto
(que puede ser lo que el usuario escribió en un recordatorio) no pasa por FCM ni se guarda en el teléfono
fuera de la notificación del sistema. Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-notifications.test.ts`) | **12 pasan**: horario de silencio (mismo día, medianoche, límites), esquema estricto, ventana de deduplicación, tema y categoría, push sin texto, dos avisos del mismo tema → uno, ocurrencia repetida, tipo silenciado y silencio nocturno (se guarda sin push), fallo del push, audiencia con preferencias, rutas reales (401/403, valores por defecto, guardar, rechazar campos de más) |
| Server, suite completa | 869 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (pasa sola) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify`: **correcto** |
| LumiChat | `gradle --offline :app:assembleDebug :app:lintDebug`: **BUILD SUCCESSFUL**, 0 errores de lint (los mismos 9 avisos) |
| FCM real, teléfono, navegador y Redis real | **No ejecutados** |

### Pendiente

- Fase 3.2: «posponer» y «aprobar/rechazar» desde la notificación; reglas de importancia más allá de
  las prioridades de iniciativas que ya existen.
- El push de pedidos sigue llevando número, total y artículos (sin datos del cliente), como en la Fase 0.5.
- El horario de silencio usa la zona de la tienda (`America/Bogota`), no la del teléfono.
- Si el texto no se puede leer en 8 s (sin red o sin sesión), el teléfono muestra un aviso genérico sin
  «Marcar como leída».

### Cómo revertir

Volver al commit anterior de server y lumia-admin y reinstalar el APK anterior. La colección
`lumi_notification_preferences` puede quedarse o borrarse: nada más la usa.

## Fase 1.3 — Cierre de la Fase 1: Lumia Admin en vivo, presencia completa y teléfonos (2026-11-27)

Sin commits ni despliegue (pendiente de revisión). Con esto la Fase 1 cubre lo previsto en el plan:
un turno hecho en LumiChat aparece solo en Lumia Admin y al revés, y la presencia tiene los cinco estados.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/modules/lumi/session/session.protocol.ts`, `session.hub.ts` | Presencia `working` (herramienta del Server leyendo o actuando) y `waiting_approval` (acción del equipo esperando «sí»/«no»). `waiting_approval` caduca a los 10 min, como la acción pendiente; los demás, a los 3 min |
| server | `src/routes/lumi.routes.ts` | Los turnos resueltos por herramientas publican `working` → `idle` / `waiting_approval` / `error`. Responder a una confirmación del equipo publica `idle` |
| server | `src/routes/lumi-session.routes.ts` | Nuevo `GET /api/lumi/session/stream` (SSE): los mismos eventos del WebSocket para Lumia Admin. Misma guarda (`admin.access` + `lumi.use`), se cierra al caducar el token de acceso, máximo 5 por usuario |
| server | `src/routes/lumichat.routes.ts`, `push-device.repository.ts` | `GET /api/lumichat/devices` añade `receivesPush` (activo y con la sesión viva, el mismo criterio que el push). La sesión no sale de la API |
| lumia-admin | `server/api/lumi/session/stream.get.ts` | BFF: reenvía el SSE de sesión |
| lumia-admin | `app/features/lumi/composables/useLumiSession.ts`, `useLumi.ts`, `LumiWidget.vue`, `LumiPanel.vue` | La conversación abierta y el historial se recargan solos cuando otro dispositivo guarda un turno (solo si el Server tiene más respuestas de las que se ven, para no perder las tarjetas de esta pestaña). Una conversación borrada en otro dispositivo se cierra con aviso. La cabecera de Lumi dice qué hace Lumi en otro dispositivo |
| lumia-admin | `server/api/admin/lumi/mobile-devices/*`, `app/pages/lumi/telefonos.vue`, `app/features/shell/navigation.ts`, `shared/schemas/lumi.ts` | Página **Lumi → Teléfonos**: teléfonos con LumiChat del usuario, si reciben avisos y botón «Dejar de enviar avisos» |
| lumia-admin | `shared/auth/permissions.ts` | Quitados `music.read` y `music.control`, que el Server ya había retirado (hacían fallar `npm run verify`). No se usaban |
| lumichat | `data/session/SessionClient.kt`, `ui/ChatScreen.kt`, `strings.xml` | Muestra «Consultando datos…» y «Espera tu confirmación» |

Sin dependencias nuevas.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, `tests/unit/lumi-session.test.ts` | **29 pasan** (3 nuevas y 1 ampliada): caducidad de `waiting_approval`, estados nuevos, SSE real (401/403, `ready` con la presencia, solo eventos del propio usuario) y `receivesPush` con sesión revocada |
| Server, suite completa | 857 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (738 ms de 500 con la suite en paralelo); ese archivo solo pasa 47/47 |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Lumia Admin | `npm run verify` (contratos, permisos, `nuxt typecheck`, build): **correcto** |
| LumiChat | `gradle --offline :app:lintDebug :app:assembleDebug`: **BUILD SUCCESSFUL**, 0 errores de lint (los mismos 9 avisos) |
| Presencia de los turnos con herramientas (`lumi.routes.ts`) | Sin prueba automática (esa ruta no tiene arnés de pruebas); revisada a mano |
| Navegador, teléfono y Redis real | **No ejecutados** |

### Pendiente

- Pruebas de aceptación tras desplegar ([DEPLOYMENT.md](DEPLOYMENT.md), Fase 1.3).
- `working` no se publica mientras el equipo ejecuta una acción ya confirmada («sí»): no se sabe que es
  una confirmación hasta tomar la acción pendiente. Termina en `idle`.
- Si, con una acción esperando, el usuario escribe otra cosa, la presencia pasa a `thinking` → `idle`
  aunque la acción siga pendiente hasta caducar.
- LumiChat no dibuja botones para las confirmaciones del equipo: se responde escribiendo «sí» o «no».

### Cómo revertir

Volver al commit anterior de server y lumia-admin y reinstalar el APK anterior. No hay datos nuevos.

## Fase 1.2 — LumiChat con sesión, dispositivos por usuario y WebSocket de sesión (2026-11-27)

Sin commits ni despliegue (pendiente de revisión). Cierra la Fase 1 junto con la 1.1.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| server | `src/routes/lumichat.routes.ts`, `src/modules/notifications/schemas/lumichat.schema.ts` | `/api/lumichat/devices/register` y `/unregister` exigen la sesión del usuario y `admin.access` + `lumi.use`. Nuevas: `GET /api/lumichat/devices` (los míos) y `DELETE /api/lumichat/devices/:id`. Cuerpos estrictos (no se puede enviar `userId`) |
| server | `src/config/env.ts`, `.env.example` | **Retirada** la clave compartida `LUMICHAT_DEVICE_KEY` / `X-Lumi-Device-Key` (sin periodo en paralelo, decisión del usuario). Si sigue en el `.env`, se ignora |
| server | `src/modules/notifications/infrastructure/push-device.repository.ts` | Cada token FCM guarda `userId`, `sessionId` y `appVersion`. Los dispositivos antiguos sin dueño no reciben push |
| server | `src/modules/notifications/services/push.service.ts`, `src/app.context.ts` | El push de pedidos va solo a dispositivos cuya **sesión sigue viva** y cuyo usuario tiene hoy `admin.access` + `lumi.use` + `orders.read`. Cerrar o revocar la sesión corta el push sin más pasos |
| server | `src/modules/identity/middleware/auth.middleware.ts` | `isSessionUsable` / `sessionIsActive`: la misma regla de sesión válida para peticiones, push y WebSocket |
| server | `src/modules/lumi/session/*`, `src/routes/lumi-session.routes.ts` | WebSocket `GET /api/lumi/session` (protocolo v1, [SESSION_PROTOCOL.md](SESSION_PROTOCOL.md)): presencia de Lumi y avisos de conversación por usuario, latido, límites, revalidación de la sesión cada 60 s |
| server | `src/modules/notifications/infrastructure/redis-notification-bus.ts` | Canal configurable; la sesión de Lumi usa `lumia:lumi:session` |
| server | `src/modules/lumi/conversation/conversation.service.ts`, `src/routes/lumi.routes.ts` | Publica `presence` (thinking → idle/error) y `conversation.updated/deleted`. Sin texto de mensajes en los eventos |
| server | `src/routes/index.ts`, `src/routes/lumi-desktop-agent.routes.ts` | `@fastify/websocket` se registra **una vez** para el agente de escritorio y la sesión (dos registros duplicarían cada upgrade) |
| lumichat | `data/auth/SecureCookieJar.kt` | Sesión del Server en cookies cifradas con AES-GCM (clave del Android Keystore) |
| lumichat | `data/api/LumiApi.kt` | Login y 2FA con los endpoints existentes, renovación serializada (una a la vez), chat SSE con `clientMessageId`, conversaciones, dispositivos, contacto del pedido. Solo `https` |
| lumichat | `data/session/SessionClient.kt` | WebSocket de sesión con latido, reconexión con espera creciente (1–30 s), 4401 → renovar, 4403 → login |
| lumichat | `data/LumiController.kt`, `MainActivity.kt`, `ui/LoginScreen.kt`, `ui/ChatScreen.kt`, `ui/SettingsScreen.kt` | Login (solo administradores con `lumi.use`), chat con el **mismo historial que Lumia Admin**, presencia, reintento sin duplicar, pestañas Lumi / Pedidos / Ajustes |
| lumichat | `ui/components/OrderRegistryCard.kt`, `fcm/*`, `data/NotificationStore.kt` | WhatsApp vuelve a funcionar: el contacto se pide a `GET /api/admin/orders/:id` con la sesión al pulsar y no se guarda. Se descartan nombre y WhatsApp guardados por la versión 1 |
| lumichat | `AndroidManifest.xml`, `res/xml/data_extraction_rules.xml`, `build.gradle.kts` | `allowBackup=false`, sin copia ni transferencia de datos, `usesCleartextTraffic=false`. Versión 2.0.0 (code 2) |
| lumichat | `data/DeviceRegistration.kt` | Eliminado (registraba con la clave compartida) |

Sin endpoints de autenticación nuevos ni dependencias nuevas (Server ni Android).

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, nuevas (`tests/unit/lumi-session.test.ts`) | **26 pasan**: hub, conexión (latido, 4400/4401/4403/4408/4429), eventos del servicio, audiencia del push y rutas reales con Fastify + JWT + WebSocket (401/403 antes del upgrade, eventos solo del propio usuario, clave compartida rechazada, `userId` no falsificable, sesión revocada) |
| Server, suite completa | 854 pasan, 1 falla: la prueba de tiempo conocida de `lumi-tools` (799 ms de 500 bajo la suite en paralelo) |
| Server, tipos / lint | `npx tsc --noEmit` y `npx eslint` sobre los archivos tocados: sin errores |
| Integración con Redis real (canal de sesión) | **No ejecutada** (sin Redis en el equipo de desarrollo) |
| LumiChat, compilación | `gradle --offline :app:assembleDebug`: **BUILD SUCCESSFUL** (APK debug de 18,9 MB), sin descargas |
| LumiChat, lint de Android | Ejecutado después (con permiso para descargar `lint-gradle`): 1 error corregido (`androidx.fragment` 1.1.0 de Play Services, fijado a 1.8.5); quedan 0 errores y 9 avisos (versiones nuevas de librerías e icono monocromo) |
| LumiChat en el teléfono (OPPO Reno 5 Lite) | **No ejecutado**: no había dispositivo por adb y el Server de producción aún no tiene estas rutas |

### Pendiente

- Pruebas de aceptación en el teléfono tras desplegar (lista en [DEPLOYMENT.md](DEPLOYMENT.md), Fase 1.2).
- Presencia `working` / `waiting_approval` y gestión de teléfonos en Lumia Admin: hechas en la Fase 1.3.
- La versión 1 de LumiChat deja de registrar el dispositivo en cuanto se despliegue el Server: hay que
  instalar la 2.0.0 en el mismo despliegue.

### Cómo revertir

Volver a desplegar el commit anterior del Server y reinstalar la versión 1 de LumiChat con su clave.
La colección `push_devices` solo gana campos (`userId`, `sessionId`, `appVersion`) y un índice; el
Server anterior los ignora.

## Fase 1.1 — Historial de conversaciones en el Server (2026-11-27)

**Desplegado en producción (M720q) el 2026-11-27**, junto con la Fase 0.5. Migración del historial:
39 conversaciones y 370 mensajes, 0 conflictos, verificación 39/39. Quedan fuera 4 conversaciones sin
dueño (`user_ref` vacío), intactas en `data/assistant.db` de la IA Assistant.

Sin commits (pendiente de revisión). Parte de la Fase 1; faltan dispositivos móviles, WebSocket y
LumiChat.

### Cambios

| Repo | Archivos | Qué hace |
|---|---|---|
| local-ai-assistant | `app/schemas/chat.py`, `app/services/assistant_service.py`, `app/api/v1/chat.py` | `/chat` y `/chat/stream` aceptan `history` (máx. 50 turnos, roles user/assistant, 8 000 caracteres) y `persist=false`. Sin esos campos el comportamiento es el de siempre |
| local-ai-assistant | `scripts/export_conversations.py` | Exporta la SQLite a JSON en modo solo lectura (biblioteca estándar) |
| server | `src/modules/lumi/conversation/conversation.store.ts` | `lumi_conversations` y `lumi_messages` en `identity_db`: dueño, `seq` consecutivo atómico, reserva idempotente por `clientMessageId` (índice único) |
| server | `src/modules/lumi/conversation/conversation.service.ts` | Misma interfaz que el cliente de la IA Assistant (`chat`, `chatStream`, `recordExchange`, listar, ver, borrar). Envía el historial (12 turnos) con `persist=false` y guarda el turno solo al terminar |
| server | `src/routes/lumi.routes.ts`, `src/app.context.ts`, `src/modules/lumi/schemas/lumi.schema.ts`, `src/modules/lumi/infrastructure/lumi-assistant.client.ts` | Las rutas usan el servicio. `clientMessageId` opcional en el cuerpo del chat. Contratos con Lumia Admin sin cambios |
| server | `src/modules/lumi/conversation/conversation.migration.ts`, `scripts/migrate-lumi-conversations.ts` | Importación validada e idempotente del JSON, con simulación por defecto y verificación posterior |

Comportamiento nuevo: listar, ver y borrar conversaciones funcionan aunque la IA Assistant no esté
configurada; reintentar un mensaje con el mismo `clientMessageId` devuelve la respuesta guardada; si el
mismo mensaje se está respondiendo, 409 `LUMI_MESSAGE_IN_PROGRESS`.

### Pruebas

| Tipo | Resultado |
|---|---|
| Server, unitarias | 828 pasan. 1 falla: `lumi-tools` «reconocer una frase es inmediato» (límite 500 ms por 1 000 llamadas). En aislamiento tarda ~195 ms; falla solo por carga con la suite completa en paralelo. No se cambió su umbral |
| Server, nuevas | `lumi-conversations.test.ts` (12), `lumi-conversation-migration.test.ts` (3) |
| Server, integración MongoDB | `lumi-conversations.integration.test.ts` (5): **no ejecutada**, falta `MONGO_TEST_URI` (no se prueba contra producción) |
| IA Assistant | 200 pasan (5 de historial del Server + 2 del exportador) |
| Migración real | **No ejecutada**: requiere la SQLite del M720q y autorización para escribir en Atlas |

### Despliegue (orden)

1. IA Assistant primero (acepta `history`/`persist`; compatible con el Server actual).
2. Server después.
3. Migración: exportar en el contenedor de la IA Assistant, copiar el JSON, simular, `--apply`, borrar
   el JSON. Hasta migrar, las conversaciones antiguas no aparecen en el historial (siguen en la SQLite).

### Cómo revertir

Volver a desplegar la versión anterior del Server: el historial vuelve a leerse de la SQLite (que no se
modifica). Las colecciones nuevas pueden borrarse sin afectar a nada más.

## Fase 0.5 — Correcciones previas (2026-11-27)

Sin commits en `server` (pendiente de tu revisión). LumiChat: commit inicial `78245fb`.

### Cambios

| Tarea | Repo | Archivos | Resultado |
|---|---|---|---|
| Versionar LumiChat | lumichat | `.gitignore` (+ `.kotlin/`), `git init`, commit `78245fb` | 36 archivos; sin `google-services.json`, `local.properties` ni keystores |
| Redis obligatorio en producción | server | `src/config/env.ts` (`assertProductionRequirements`), `src/database/connections/redis.manager.ts`, `.env.example` | Con `NODE_ENV=production`, sin `REDIS_URL`/`REDIS_ENABLED=true` o sin conexión al arrancar, el servidor no arranca. Desarrollo y pruebas sin cambios |
| Notificaciones en tiempo real entre instancias | server | `src/modules/notifications/infrastructure/redis-notification-bus.ts` (nuevo), `services/notification-stream.hub.ts`, `src/app.context.ts` | El hub SSE publica por Redis pub/sub cuando hay Redis; si Redis falla al publicar, entrega en la instancia y lo registra |
| Quitar datos personales del push | server, lumichat | `src/modules/notifications/services/push.service.ts` (`preOrderPushData`), `lumichat/app/src/main/res/values/strings.xml` | El push de pedido nuevo ya no lleva nombre ni WhatsApp del cliente. En LumiChat el botón de WhatsApp queda desactivado con un aviso hasta la Fase 1 (decisión del usuario) |
| Retirar código de música muerto | server | `src/modules/lumi/infrastructure/lumi-assistant.client.ts`, `src/modules/lumi/tools/tool-adapters.ts` | Fuera los métodos `music*` (llamaban a endpoints eliminados en la IA Assistant, `c6825ab`) y las fábricas `createLumiMusicPort` / `readOnlyMusicPort`, que nadie llamaba |
| Reparar los 7 tests rotos | server | `tests/unit/lumi-capability-activation.test.ts`, `tests/unit/lumi-desktop-chat.test.ts` | Suponían las 20 herramientas `music.*` retiradas en `1cb2c97`. Ahora comprueban invariantes del catálogo actual en lugar de recuentos fijos |

### Pruebas

| Tipo | Comando | Resultado |
|---|---|---|
| Unitarias | `npx vitest run` | **814 / 814** (antes: 7 fallos) |
| Nuevas | `tests/unit/redis-required.test.ts`, `tests/unit/push-payload.test.ts` | 5 + 2 pasan |
| Integración con Redis real | `REDIS_TEST_URL=redis://… npm run test:integration` (`notification-bus.integration.test.ts`) | **No ejecutada**: no hay Redis ni Docker en el equipo de desarrollo |
| Tipos / lint | `npx tsc --noEmit`, `npx eslint` sobre los archivos tocados | Sin errores |
| LumiChat | — | **No compilado** (solo cambió un texto de `strings.xml`) |

### Pendiente

- Ejecutar la prueba de integración del bus con un Redis real (p. ej. el del M720q).
- Medir el M720q (comandos en [AUDIT.md](AUDIT.md) §13).
- Antes de desplegar: confirmar que el `.env.production` del M720q tiene `REDIS_ENABLED=true` y un
  `REDIS_URL` alcanzable; si no, el servidor nuevo **no arrancará**.
- El modo «mixto» del selector (catálogo de más de 40 herramientas) no se puede dar con el catálogo
  actual (27) y queda sin prueba; `routeSelectorMenu` no permite inyectar un catálogo.
- Siguen sin uso los tipos `LumiMusicPort`, `LumiMusicState` y el evento de chat `music`: se retiran
  cuando `tool.types.ts` y `lumi.routes.ts` no estén en edición en otra sesión.

### Cómo revertir

- server: `git checkout -- <archivo>` sobre los archivos listados y borrar los tres archivos nuevos
  (`redis-notification-bus.ts`, `redis-required.test.ts`, `push-payload.test.ts`,
  `notification-bus.integration.test.ts`). Sin migraciones ni cambios de datos.
- lumichat: `git revert` del cambio de `strings.xml` cuando se confirme; el commit `78245fb` solo
  añade historial.
