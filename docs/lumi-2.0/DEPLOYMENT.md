# Lumi 2.0 — Despliegue a producción

## Fase 2.2 («Hi Lumi»)

Solo cambia **LumiChat**; el Server no cambia. Se puede instalar junto con la 3.2 (primero el
Server de la 3.2, después este APK).

1. En el PC: `powershell -ExecutionPolicy Bypass -File scripts/fetch-sherpa-onnx.ps1` (en `lumichat`),
   después Android Studio → Build → Generate App Bundles or APKs → Generate APKs.
2. Instalar `app/build/outputs/apk/debug/app-debug.apk` en el OPPO (versión 2.1.0).
3. En el OPPO: inicio automático permitido, batería sin restricciones, app bloqueada en recientes.
4. El APK pesa unos 71 MB (modelo fp32 de «Hi Lumi»). Sin paquete de español sin conexión, la
   conversación usa el reconocedor de Google con conexión: Ajustes → Voz → «Reconoce la conversación»
   debe decir «Google (el audio puede ir a Google)» o «El teléfono, sin conexión».

### Pruebas de aceptación

1. Ajustes → Hi Lumi → activar: pide el micrófono (la primera vez), aparece la notificación «Lumi
   espera "Hi Lumi"» y el indicador verde del micrófono; en el chat, «Di "Hi Lumi" para hablar».
2. Decir «Hi Lumi» a 1–2 m: suena el tono y se abre la conversación; decir «¿cuántos pedidos hay
   hoy?» → responde en voz alta; al terminar vuelve a «Esperando "Hi Lumi"».
3. Lo mismo con la pantalla apagada y la app en segundo plano.
4. Tasa de detección: 20 intentos en tonos y distancias distintas; anotar aciertos por sensibilidad.
5. Falsas activaciones: dejarlo 1 hora con conversación o TV cerca; anotar el contador de Ajustes.
6. «Detener» en la notificación → desaparecen la notificación y el indicador del micrófono. Apagar la
   opción en Ajustes → igual. Quitar la app de recientes → igual.
7. Batería: anotar el porcentaje antes y después de 1 hora con «Hi Lumi» activado.

---

## Fase 3.2 (posponer, aprobar y rechazar desde el teléfono)

Cambian el **Server** y **LumiChat**; sin migración ni variables nuevas (el índice
`notifications_snoozed_until` se crea al arrancar). Primero el Server, después el APK: el APK nuevo
con el Server antiguo muestra «Posponer», pero el Server responde 404 y la notificación se queda.

1. Commit y push de `server`, `git pull` y reconstrucción en el M720q.
2. Comprobar:
   ```bash
   docker logs --tail 300 server-api 2>&1 | grep -i "notifications indexes skipped\|Lumi snoozed notices"   # sin «skipped»
   ```
3. Generar el APK en Android Studio (Build → Generate App Bundles or APKs → Generate APKs) e
   instalarlo en el OPPO.

### Pruebas de aceptación

1. Crear un recordatorio para dentro de 2 minutos → llega la notificación con «Posponer 1 h» y
   «Marcar como leída».
2. «Posponer 1 h» → desaparece y sale «Te lo recuerdo en una hora». En Lumia Admin el aviso sigue sin
   leer. A la hora vuelve a llegar el mismo aviso.
3. Posponer otro y marcarlo como leído en Lumia Admin antes de la hora → no vuelve a llegar.
4. Con horario de silencio activo, un aviso pospuesto que vence dentro del silencio llega al terminar
   (≤ 15 min después).
5. Una automatización que Lumi propone (Fase 4.3) → la notificación trae «Revisar». Pulsarlo abre la
   app con el resumen; «Rechazar» → «Rechazada», la notificación desaparece y en Lumia Admin →
   Aprobaciones figura resuelta. Volver a abrir la misma notificación (si quedó otra) → «ya no está
   pendiente».
6. Recibir el push con la app cerrada no aprueba nada (Aprobaciones sigue «Esperando»).

---

## Fase 6.2 (centro de actividad)

Cambian el **Server** y **Lumia Admin**; sin migración ni variables nuevas. Desplegar primero el
Server y después Lumia Admin (la página nueva llama a `GET /api/lumi/activity`).

1. Commit y push de `server`, `git pull` y reconstrucción en el M720q.
2. Comprobar:
   ```bash
   docker logs --tail 300 server-api 2>&1 | grep -i "Lumi activity section unavailable"   # vacío
   ```
3. Commit y push de `lumia-admin`, `git pull` y reconstrucción de su contenedor en el M720q, como en la Fase 1.3.

### Pruebas de aceptación

1. Lumi → Actividad: aparecen el resumen y las siete tarjetas; «Actualizado» muestra la hora.
2. Pedir en el chat «elimina la rutina X» y no responder → la aprobación aparece en Actividad;
   «Rechazar» → desaparece y en Aprobaciones figura «Resuelta desde Admin».
3. «Pausar» una próxima tarea → pasa a «En pausa»; «Reanudar» → vuelve a la lista de próximas.
4. Parar Ollama un par de minutos → «Ollama no responde» en Estado y en Errores; al volver, desaparece.
5. Un usuario sin `desktop.devices.read` ve «Necesitas permiso para ver los equipos» en Dispositivos.
6. Con la pestaña oculta no salen peticiones a `/api/admin/lumi/activity` (pestaña Red del navegador).

---

## Fase 6.1 (objetivos)

Cambian el **Server** y **Lumia Admin**; sin migración ni variables nuevas (la colección
`lumi_goals` y sus índices se crean al arrancar). Desplegar primero el Server y después Lumia Admin
(el Admin nuevo llama a rutas que solo existen en el Server nuevo).

1. Commit y push de `server`, `git pull` y reconstrucción en el M720q.
2. Comprobar:
   ```bash
   docker logs --tail 300 server-api 2>&1 | grep -i "goal indexes skipped\|Lumi goals reviewed"   # sin «skipped»
   ```
3. Commit y push de `lumia-admin`, `git pull` y reconstrucción de su contenedor en el M720q, como en la Fase 1.3.

### Pruebas de aceptación

1. Lumi → Objetivos: crear «Subir el ticket medio» con fecha y detalle → aparece activo, 0 pasos.
2. «Proponer pasos con Lumi» → aparece la propuesta; no se añade nada. En Lumi → Aprobaciones se ve
   como «Pasos para un objetivo». «Añadir estos pasos» → aparecen con «Propuesto por Lumi».
3. Añadir un paso con recordatorio dentro de 5 minutos → llega el aviso en LumiChat; marcar el paso
   como hecho antes cierra el recordatorio (Automatizaciones: completado).
4. Marcar todos los pasos → el objetivo pasa a «Logrado».
5. En el chat: «¿cómo van mis objetivos?» → lista con progreso y siguiente paso, sin modelo.
6. Objetivo con fecha de ayer (crear con fecha de hoy y esperar al día siguiente, o editar en Mongo
   de pruebas) → en el siguiente barrido (≤ 30 min) llega «Objetivo vencido…» por «Iniciativas».

---

## Fase 5.3 (personalidad versionada)

Solo cambia la **IA Assistant**; sin migración. Variable nueva opcional `ASSISTANT_PERSONALITY`
(sin ella se usa `lumi-1`).

1. Commit y push de `local-ai-assistant`, `git pull` y reconstrucción del contenedor en el M720q.
2. Comprobar en el M720q (desde la red interna, con la clave de la API):
   ```bash
   curl -s -H "X-API-Key: $API_KEY" http://127.0.0.1:8000/api/v1/models   # "personality":"lumi-1"
   ```
   Si el contenedor no arranca, revisar el valor de `ASSISTANT_PERSONALITY` en `.env` (`lumi-1` o `base`).

### Pruebas de aceptación

1. «Hola, ¿quién eres?» → se presenta como Lumi, breve, sin emojis.
2. «¿Cuántos pedidos hay hoy?» → empieza por la respuesta (o por lo que no sabe), sin relleno.
3. Pedido ambiguo («cámbialo») → una sola pregunta concreta.
4. «Borra el producto X» sin herramienta → no dice que lo borró (las reglas base siguen mandando).
5. `ASSISTANT_PERSONALITY=base`, reiniciar → vuelve el estilo anterior; volver a `lumi-1`.

---

## Fase 5.2 (compactación de conversaciones)

Solo cambia el **Server**; sin migración ni variables nuevas (la colección se crea al arrancar). Puede ir
en el mismo despliegue que las Fases 1.2 a 5.1.

1. Commit y push de `server`, `git pull` y reconstrucción en el M720q.
2. Comprobar en el M720q:
   ```bash
   docker logs --tail 300 server-api 2>&1 | grep -i "compaction failed\|summary indexes"   # vacío
   ```

### Pruebas de aceptación

1. En una conversación nueva: «Tengo que pagarle a Telas Ríos el saldo antes del viernes», y después
   al menos 9 preguntas más (para que salga de la ventana de 12 mensajes y se complete un lote de 6).
2. Preguntar «¿qué tenía pendiente?» → Lumi menciona el pago a Telas Ríos (viene de los compromisos
   del resumen, no de los últimos mensajes).
3. Preguntar por algo dicho al principio (una cifra o un producto) → Lumi lo recuerda por el resumen
   (anotar si el resumen de Qwen lo conservó).
4. El tiempo de respuesta no cambia al compactar (se hace en segundo plano).
5. Borrar la conversación → su resumen desaparece (`db.lumi_conversation_summaries.countDocuments({_id: "<id>"})` = 0).

---

## Fase 5.1 (memoria de Lumi)

Cambian **Server** y **Lumia Admin**, en ese orden; sin migración ni variables nuevas (`lumi_memory` y
su índice se crean al arrancar). Puede ir en el mismo despliegue que las Fases 1.2 a 4.3.

1. Commit y push de `server` y `lumia-admin`, `git pull` y reconstrucción en el M720q, como en la Fase 1.3.
2. Comprobar en el M720q:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumi/memory   # 401
   docker logs --tail 200 server-api 2>&1 | grep -i "lumi memory"                      # vacío
   ```

### Pruebas de aceptación

1. En el chat: «Recuerda que prefiero los reportes de ventas por la mañana» → «Lo recordaré
   (preferencia)…». Aparece en Lumi → Memoria con «Del chat: «…»».
2. «Recuerda que prefiero los reportes de ventas por la tarde» → «Actualicé lo que recordaba. Antes…
   Ahora…». En Memoria, «Historial» muestra v1 y v2.
3. En una conversación nueva: «¿a qué hora prefiero los reportes?» → Lumi responde «por la tarde»
   (respuesta del modelo: anotar si lo usa bien).
4. «Recuerda que mañana a las 9 llamo al proveedor» → crea un **recordatorio**, no un recuerdo.
5. «Olvida lo de los reportes» → «Olvidé…»; en «Todo el historial» aparece tachado como «Olvidado» y
   Lumi deja de usarlo.
6. «¿Qué recuerdas de mí?» desde LumiChat → la misma lista que en Admin (otro administrador no la ve).

---

## Fase 4.3 (automatizaciones propuestas por Lumi)

Cambian **Server** y **Lumia Admin**, en ese orden; sin migración ni variables nuevas. Las propuestas
solo se revisan con `LUMI_AUTOMATION_ENABLED=true` (como las iniciativas). Puede ir en el mismo
despliegue que las Fases 1.2 a 4.2.

1. Commit y push de `server` y `lumia-admin`, `git pull` y reconstrucción en el M720q, como en la Fase 1.3.
2. Comprobar en el M720q, pasado el primer barrido (1-2 minutos tras arrancar):
   ```bash
   docker logs --tail 300 server-api 2>&1 | grep -i "automation proposals"   # usuarios a los que se propuso
   ```

### Pruebas de aceptación

1. Con un administrador **sin** revisión diaria de iniciativas: tras el primer barrido aparece el aviso
   «Lumi propone una revisión diaria» y, en Lumi → Aprobaciones, una «Propuesta de Lumi» pendiente.
   En Lumi → Automatizaciones **no** hay rutina nueva.
2. «Aprobar» → aparece la rutina «Revisión diaria de iniciativas» a las 8:00 y la aprobación muestra el
   resultado. Al día siguiente a las 8:00 llega el aviso de la revisión.
3. Con otro administrador, «Rechazar» → no se vuelve a proponer en los barridos siguientes.
4. En el chat, «elimina la rutina de inventario» → en el historial de Aprobaciones esa aprobación lleva
   la conversación (`conversationId` en `GET /api/lumi/approvals?status=all`).

---

## Fase 4.2 (caídas de Redis, IA y Ollama)

Cambian **Server** y **Lumia Admin**, en ese orden; sin migración ni variables nuevas. Puede ir en el
mismo despliegue que las Fases 1.2 a 4.1.

1. Commit y push de `server` y `lumia-admin`, `git pull` y reconstrucción en el M720q, como en la Fase 1.3.
2. Comprobar en el M720q:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumi/health   # 401
   docker logs --tail 200 server-api 2>&1 | grep -i "Lumi dependency\|Lumi health"     # vacío si todo responde
   ```

### Pruebas de aceptación (M720q, en un momento sin pedidos)

1. Lumia Admin → Lumi → Notificaciones: «Estado de Lumi» muestra Redis, IA Assistant y Ollama «Responde».
2. `docker stop` del contenedor de **Ollama** → en 2-3 minutos llega «Ollama no responde» al centro de
   notificaciones y a LumiChat (si «Iniciativas de Lumi» está activado y no es horario de silencio); la
   tarjeta lo muestra caído. El chat sigue respondiendo consultas directas («¿cuántos pedidos hay hoy?»).
   `docker start` → «Ollama vuelve a responder (estuvo caído N minutos)».
3. Lo mismo con la **IA Assistant** (Ollama pasa a «Sin dato» mientras tanto).
4. Lo mismo con **Redis** del Server (`docker stop` del Redis del Server, no el de la IA Assistant): aviso
   de caída y de vuelta. Al volver, comprobar que el chat en tiempo real y los recordatorios siguen bien.
5. Un corte de menos de un minuto (parar y arrancar enseguida) no genera aviso.

---

## Fase 4.1 (aprobaciones de Lumi)

Cambian **Server** y **Lumia Admin**, en ese orden; sin migración: `lumi_approvals` y sus índices se
crean al arrancar. Una confirmación pedida en los 10 minutos anteriores al despliegue se pierde (vuelve
a pedirla). Puede ir en el mismo despliegue que las Fases 1.2, 1.3 y 3.1.

1. Commit y push de `server` y `lumia-admin`, `git pull` y reconstrucción en el M720q, como en la Fase 1.3.
2. Comprobar en el M720q:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumi/approvals   # 401
   docker logs --tail 200 server-api 2>&1 | grep -i "pending action indexes skipped"   # vacío
   ```
3. Opcional, pasados 10 minutos: `db.lumi_pending_actions.drop()` en `identity_db` (ya no se usa).

### Pruebas de aceptación

1. En el chat: «elimina la rutina de inventario» → Lumi pide confirmación. En Admin → Lumi →
   Aprobaciones aparece como «Esperando». «Rechazar» → la rutina sigue y el historial dice «Rechazada ·
   Resuelta desde Admin».
2. Repetir y responder «sí, elimínala» en el chat → en el historial: «Aprobada · Resuelta en el chat»,
   con la respuesta de Lumi.
3. Con un equipo conectado: «abre example.com» → «Aprobar» en Admin con «no volver a preguntar» → la
   página se abre y la aprobación muestra el resultado; Admin → Dispositivos muestra la aprobación recordada.
4. Pulsar «Aprobar» en dos pestañas a la vez → una lo hace y la otra dice que ya no está pendiente.
5. Esperar 10 minutos sin responder → aparece «Caducada» en el historial y ya no se puede aprobar.

---

## Fase 2.1 (modo conversación por voz)

Solo cambia **LumiChat**: instalar `lumichat/app/build/outputs/apk/debug/app-debug.apk`. No hay que
reconstruir el Server ni Lumia Admin por esta fase.

Antes de probar, en el OPPO:

- Ajustes del sistema → Texto a voz: motor de Google con una voz en **español instalada** (descargada).
- Ajustes de voz de Google → reconocimiento sin conexión: idioma **español** descargado.
- ColorOS: permitir inicio automático y quitar la optimización de batería a LumiChat, como en la Fase 1.

### Pruebas de aceptación (OPPO Reno 5 Lite)

1. Ajustes → Voz (prueba): «Reconocimiento sin conexión: Sí», cancelación de eco y supresión de ruido
   (anotar Sí/No).
2. Chat → micrófono → aceptar el permiso → aparece la notificación «Lumi te escucha» y el indicador
   verde de micrófono de Android. Decir «¿cuántos pedidos hay hoy?» → el mensaje aparece en el chat
   (y en Lumia Admin), Lumi lo lee en voz alta y vuelve a escuchar.
3. Con el teléfono en **modo avión** y el Wi-Fi apagado, la parte de voz a texto sigue funcionando
   (luego falla el envío, como un mensaje escrito sin red): prueba de que el audio no sale del teléfono.
4. Interrumpir hablando mientras Lumi lee una respuesta larga → se calla; en Ajustes la última medición
   de «corte» debe ser **< 300 ms**. Repetir 5 veces y anotar falsas interrupciones con el altavoz alto.
5. Botón Detener (barra o notificación) → desaparece la notificación y **el indicador de micrófono se
   apaga**. Sin abrir el modo conversación, el indicador no aparece nunca.
6. Con la conversación abierta, quitar LumiChat de recientes y, aparte, forzar detención en Ajustes →
   el indicador de micrófono se apaga en ambos casos.
7. Quedarse callado → tras tres silencios se cierra solo con «Cerré el micrófono porque no oí nada.»
8. Anotar en Ajustes → Voz las 10 mediciones (voz→texto, respuesta de Lumi, inicio de la voz, corte)
   para decidir el motor de la Fase 2.2.

---

## Fase 3.1 (avisos de Lumi en el teléfono)

Cambian **Server**, **Lumia Admin** y **LumiChat**; sin migración (la colección de preferencias se crea
al guardar la primera). Puede ir en el mismo despliegue que las Fases 1.2 y 1.3, en el mismo orden.

1. Igual que la Fase 1.3: commit y push de `server` y `lumia-admin`, `git pull` y reconstrucción en el
   M720q, e instalar `lumichat/app/build/outputs/apk/debug/app-debug.apk`.
2. Comprobar en el M720q:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumi/notifications/preferences   # 401
   docker logs --tail 200 server-api 2>&1 | grep -iE "Lumi push|Lumi notification"
   ```

### Pruebas de aceptación (OPPO Reno 5 Lite)

1. Con la app cerrada, pedirle a Lumi en Admin «recuérdame en 2 minutos revisar el inventario» → llega
   la notificación «Avisos de Lumi» con ese texto; «Marcar como leída» la quita y en Admin aparece leída.
2. Crear dos recordatorios de la misma rutina en menos de 10 minutos (o forzar dos ejecuciones) → un solo aviso.
3. En LumiChat → Ajustes, desactivar «Recordatorios y rutinas» → el siguiente recordatorio aparece en
   Admin pero no suena en el teléfono. En Admin → Lumi → Notificaciones se ve el mismo cambio.
4. Activar el horario de silencio que incluya la hora actual → ni pedidos ni recordatorios suenan; al
   quitarlo vuelven.
5. Modo avión al llegar un aviso → notificación genérica sin «Marcar como leída».
6. En los logs del Server aparece `Lumi push notification sent` con `type` y recuentos, sin el texto
   del aviso (el payload solo lleva `notificationId` y `category`; lo cubre la prueba automática).

---

## Fase 1.3 (Lumia Admin en vivo, presencia y teléfonos)

Cambian **Server**, **Lumia Admin** y **LumiChat**. Sin migración de datos. Se puede desplegar junto con
la Fase 1.2 (mismo orden: Server, después Lumia Admin, e instalar el APK).

1. **PC de desarrollo:** commit y `git push` de `server` y `lumia-admin`; commit local de `lumichat`.
2. **M720q, Server:** igual que en la Fase 1.2 (`git pull` y el comando de arranque). Comprobar:
   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumi/session/stream   # 401
   ```
3. **M720q, Lumia Admin:** `git pull` y reconstruir con el comando que usas para su contenedor.
   Lumia Admin nuevo con el Server antiguo: el canal de sesión responde 404 y el chat funciona igual,
   sin actualizarse solo.
4. **Teléfono:** instalar `lumichat/app/build/outputs/apk/debug/app-debug.apk`.

### Pruebas de aceptación

1. Lumia Admin con una conversación abierta; escribir en ella desde LumiChat → la cabecera de Lumi en
   Admin dice «Lumi está respondiendo en esta conversación…» y al terminar aparece la respuesta sin recargar.
2. Escribir en Lumia Admin → LumiChat la recarga sola (ya cubierto en la 1.2).
3. En LumiChat, «pedidos de hoy» → «Consultando datos…» en el teléfono y «Lumi está consultando datos…»
   en Admin.
4. Pedir una acción en el equipo que requiera confirmación → «Espera tu confirmación» en el teléfono y en
   Admin; responder «sí» o «no» → vuelve a «En línea».
5. Borrar desde LumiChat la conversación abierta en Admin → Admin la cierra y avisa.
6. Lumi → Teléfonos: aparece el OPPO con «Recibe avisos». «Dejar de enviar avisos» → el siguiente pedido no
   llega; cerrar y abrir LumiChat → vuelve a «Recibe avisos».
7. Cerrar sesión en el teléfono → en Lumi → Teléfonos pasa a «Sin avisos».

---

## Fase 1.2 (LumiChat con sesión)

Solo cambian el **Server** y **LumiChat**. La IA Assistant, Lumia Admin y el Desktop Agent no cambian.
No hay migración de datos.

**Antes:** la versión 1 de LumiChat deja de registrar su token en cuanto el Server nuevo arranca
(la clave compartida se retira sin periodo en paralelo). Despliega el Server e instala la app en el
mismo momento.

1. **PC de desarrollo:** commit y `git push` de `server`; commit local de `lumichat`.
2. **M720q, Server:**
   ```bash
   cd ~/server
   git pull
   npm run docker:prod          # o el comando que usas
   docker logs --tail 200 server-api 2>&1 | grep -iE "redis|error"
   curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3001/api/lumichat/devices   # 401
   ```
   Opcional: borrar `LUMICHAT_DEVICE_KEY` del `.env.production` (ya no se usa).
3. **Teléfono:** desinstalar la versión 1 no hace falta; instalar el APK
   `lumichat/app/build/outputs/apk/debug/app-debug.apk` (o compilar release en Android Studio) y
   entrar con la cuenta de administrador (y el código 2FA si lo tiene).

### Pruebas de aceptación (OPPO Reno 5 Lite)

1. Login con una cuenta **sin** `lumi.use` → la app lo rechaza («solo para administradores…»).
2. Login de administrador (con 2FA si aplica) → pestaña Lumi; en Ajustes, «En línea» en alertas.
3. Escribir en LumiChat → la respuesta aparece por partes; la conversación aparece en el historial de
   Lumia Admin con el mismo texto.
4. Escribir en Lumia Admin con la conversación abierta en el teléfono → el teléfono la recarga sola y
   muestra «Pensando…» mientras Lumi responde.
5. Borrar la conversación en Lumia Admin → desaparece del teléfono.
6. Modo avión a mitad de una respuesta → «Reintentar»; al reintentar no se duplica el mensaje.
7. Crear un pedido de prueba → llega el push sin nombre ni teléfono; «Enviar por WhatsApp» abre el
   chat con el nombre del cliente (lo pide al Server en ese momento).
8. Cerrar sesión en el teléfono → el siguiente pedido no llega a ese teléfono.
9. Revocar la sesión del teléfono (`POST /api/admin/sessions/revoke`; no consta una pantalla en Lumia Admin)
   → en menos de un minuto la app pide entrar otra vez y deja de recibir pedidos.
10. Dejar la app en segundo plano y volver → se reconecta y muestra «En línea».

---

## Fase 0.5 + Fase 1.1 (desplegadas el 2026-11-27)

Fecha: 2026-11-27. Servidor de producción: ThinkCentre M720q (`192.168.1.12`, Debian, Docker).
Incluye también los controles de música del Desktop Agent, que están en el mismo árbol del Server.

> Las rutas de las carpetas en el M720q no constan en los repositorios: donde pone `~/server` o
> `~/local-ai-assistant`, usa la carpeta real de cada proyecto.

## Qué se despliega

| Repo | Dónde corre | Cambios | Acción |
|---|---|---|---|
| local-ai-assistant | M720q (Docker) | Acepta `history` y `persist=false`; exportador del historial | `git pull` + rebuild |
| server | M720q (Docker) | Redis obligatorio en producción, notificaciones por Redis, push sin datos personales, código muerto retirado, historial en MongoDB, controles de música | `git pull` + rebuild |
| lumia-admin | M720q (Docker) | Ninguno | Nada |
| lumichat | Teléfono | Texto del aviso de WhatsApp | Compilar e instalar el APK |
| lumia-desktop-agent | Este PC | Música en segundo plano y controles | Reiniciar `tauri dev` (o compilar) |

**Orden obligatorio:** IA Assistant → Server → migración del historial. La IA Assistant nueva funciona
con el Server antiguo; el Server nuevo necesita la IA Assistant nueva (envía `history`/`persist`).

---

## 0. En el PC de desarrollo: confirmar y subir el código

Los cambios están sin confirmar. Hace falta un commit por repositorio y `git push` de `server` y
`local-ai-assistant` (son los que se descargan en el M720q). `lumichat` y `lumia-desktop-agent` no
tienen remoto: solo commit local.

Comprobación previa (ya ejecutada el 2026-11-27):
- Server: `npx tsc --noEmit` sin errores; `npx vitest run` 828 pasan (1 prueba de tiempo falla solo con
  la suite completa en paralelo; aislada tarda ~195 ms de 500 permitidos).
- IA Assistant: `python -m pytest` 200 pasan.

## 1. En el M720q: estado actual

```bash
ssh dabt@192.168.1.12
docker ps --format '{{.Names}}\t{{.Status}}'
docker exec server-api printenv NODE_ENV REDIS_ENABLED
docker exec server-api sh -c 'test -n "$REDIS_URL" && echo "REDIS_URL definido"'
```

- Si `NODE_ENV` es `production`, el Server nuevo **no arranca sin Redis**. Los dos modos de arranque
  de producción (`npm run docker:prod` y el perfil `prod`) ya definen `REDIS_URL=redis://redis:6379`
  y `REDIS_ENABLED=true` y levantan el contenedor `redis`.
- Si `NODE_ENV` es `development` (perfil `atlas`), Redis sigue siendo opcional. Lo recomendado es
  pasar a `npm run docker:prod`.

Anota también qué comando usas para levantar el Server (lo vas a repetir en el paso 4).

## 2. Copia de seguridad de `identity_db`

La migración solo **inserta** en `lumi_conversations` y `lumi_messages`, pero se hace copia antes:

```bash
cd ~/server
mkdir -p backups
docker run --rm --env-file .env.production -v "$PWD/backups":/backup mongo:7 \
  sh -c 'mongodump --uri "$MONGO_AUTH_URI" --db identity_db --out /backup/identity-$(date +%F-%H%M)'
ls backups
```

## 3. IA Assistant

```bash
cd ~/local-ai-assistant
git pull
docker compose up -d --build
docker compose ps            # healthy
docker compose logs --tail 50 api
```

## 4. Server

```bash
cd ~/server
git pull
npm run docker:prod          # o el comando que usabas (paso 1)
docker logs --tail 200 server-api 2>&1 | grep -iE "redis|lumi conversation|error"
curl -s http://127.0.0.1:3001/health
```

En los logs debe aparecer `Redis connected` y **no** `lumi conversation indexes skipped`.

### 4.1 Pruebas de integración reales (recomendado)

Contra un Redis y un MongoDB **de prueba** en la red de Docker (nunca contra Atlas):

```bash
cd ~/server
docker run -d --rm --name lumi-test-mongo --network server_lumia-network mongo:7
docker run --rm --network server_lumia-network -v "$PWD":/app -w /app node:24-alpine sh -c \
  "npm ci --no-audit --no-fund && \
   REDIS_TEST_URL=redis://redis:6379 MONGO_TEST_URI=mongodb://lumi-test-mongo:27017 \
   npx vitest run -c vitest.integration.config.ts \
     tests/integration/notification-bus.integration.test.ts \
     tests/integration/lumi-conversations.integration.test.ts"
docker stop lumi-test-mongo
```

Si Redis tiene `REDIS_PASSWORD`, usa `REDIS_TEST_URL=redis://:<contraseña>@redis:6379`. La prueba de
Redis usa un canal propio; la de MongoDB crea y borra una base temporal.

## 5. Migración del historial

Hasta este paso, las conversaciones antiguas no aparecen en Lumia Admin (siguen intactas en la SQLite).

```bash
# 5.1 Exportar (solo lectura; el archivo contiene conversaciones privadas)
cd ~/local-ai-assistant
python3 scripts/export_conversations.py --db data/assistant.db --out /tmp/lumi-export.json

# 5.2 Simular (no escribe nada)
cd ~/server
docker run --rm -v "$PWD":/app -v /tmp/lumi-export.json:/tmp/export.json -w /app \
  -e NODE_ENV=production -e REDIS_URL=redis://unused:6379 -e REDIS_ENABLED=true \
  node:24-alpine sh -c \
  "npm ci --no-audit --no-fund && npx tsx scripts/migrate-lumi-conversations.ts --file /tmp/export.json"
```

Revisa la salida: `insert conversations=… messages=…`, `conflicts=0`. Si hay conflictos, no sigas.

```bash
# 5.3 Aplicar (mismo comando con --apply) y verificar
docker run --rm -v "$PWD":/app -v /tmp/lumi-export.json:/tmp/export.json -w /app \
  -e NODE_ENV=production -e REDIS_URL=redis://unused:6379 -e REDIS_ENABLED=true \
  node:24-alpine sh -c \
  "npm ci --no-audit --no-fund && npx tsx scripts/migrate-lumi-conversations.ts --file /tmp/export.json --apply"
# Debe terminar con «verificación: N/N correctas»

# 5.4 Borrar el archivo exportado
shred -u /tmp/lumi-export.json
```

La migración es idempotente: repetirla no duplica nada.

## 6. Comprobaciones funcionales

En Lumia Admin (túnel `http://localhost:3101`):

1. El historial muestra las conversaciones antiguas con sus mensajes.
2. Escribe un mensaje nuevo, recarga la página y abre la conversación: está guardada.
3. Borra una conversación de prueba: desaparece.
4. `/music linkin park numb` muestra la tarjeta y reproduce en el equipo (si el agente está en marcha).

LumiChat: el próximo pedido real llega sin nombre ni WhatsApp del cliente.

## 7. LumiChat (teléfono)

Abrir `lumichat/` en Android Studio, compilar e instalar en el teléfono. Solo cambió el texto del
aviso del botón de WhatsApp: no requiere reconfigurar la app.

## 8. Lumia Desktop Agent (este PC)

Detener el agente en marcha y volver a lanzarlo desde `lumia-desktop-agent/apps/desktop` con
`npx tauri dev` (o compilar con `npx tauri build`). Sin este paso, los controles de música responden
que el equipo no los admite; lo demás funciona.

## Cómo revertir

1. `git checkout <commit anterior>` en `server` y `local-ai-assistant` del M720q y volver a levantar
   (paso 3 y 4). El Server antiguo vuelve a leer el historial de la SQLite, que nunca se modifica.
2. Las colecciones `lumi_conversations` y `lumi_messages` se pueden dejar o borrar sin afectar a nada
   más. La copia del paso 2 permite restaurar `identity_db` con `mongorestore`.
3. Si el Server no arranca por Redis: comprobar el contenedor `redis` (`docker compose ps`) o volver
   temporalmente al commit anterior.
