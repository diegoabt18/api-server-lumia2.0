# Lumi 2.0 — WebSocket de sesión (protocolo v1)

`GET /api/lumi/session` (WebSocket), que usa LumiChat, y `GET /api/lumi/session/stream` (SSE), que usa
Lumia Admin a través de su BFF. Código: `src/modules/lumi/session/` y
`src/routes/lumi-session.routes.ts`.

## Qué es y qué no es

- Es un **canal de avisos**: dice a todos los dispositivos de un usuario que algo cambió y qué está
  haciendo Lumi. El cliente recarga por HTTP solo lo que cambió.
- **No** transporta el chat: el turno sigue por `POST /api/admin/lumi/chat/stream` (SSE) con
  `clientMessageId`, igual que en Lumia Admin. Así hay un solo camino para permisos, herramientas,
  historial e idempotencia.
- Los eventos **no llevan el texto** de los mensajes ni datos personales: solo ids y estados.

## Autenticación

- Sesión normal del Server: cookie `lumia_access` (o `Authorization: Bearer`). LumiChat envía además
  `X-Lumia-Client: lumichat`, que separa su sesión de las del navegador.
- La guarda corre **antes del upgrade** y exige `admin.access` + `lumi.use`. Sin sesión: HTTP 401;
  sin permiso: HTTP 403. En ninguno de los dos casos se abre el WebSocket.
- Cada 60 s (en el latido) el Server vuelve a comprobar que la sesión sigue viva y que el usuario
  conserva `lumi.use`. Cerrar sesión, revocarla desde el panel o retirar el permiso cierra la conexión.

## Mensajes

Todos son texto JSON con `v` (versión, hoy `1`) y `type`. Los frames binarios se rechazan.

### Del Server al cliente

| `type` | Campos | Cuándo |
|---|---|---|
| `session.ready` | `heartbeatIntervalMs`, `presence` | Al conectar |
| `session.pong` | `at` | Respuesta a `session.ping` |
| `session.error` | `code`, `message` | Mensaje del cliente no admitido (no cierra) |
| `presence` | `state` (tabla siguiente), `conversationId`, `at` | Al empezar y terminar un turno de Lumi en cualquier dispositivo del usuario |
| `conversation.updated` | `conversationId`, `at` | Se guardó un turno (desde Admin, LumiChat o una respuesta automática) |
| `conversation.deleted` | `conversationId`, `at` | Se borró una conversación |

Un cliente debe ignorar los `type` que no conozca (los cambios aditivos no suben la versión).

Estados de `presence`:

| `state` | Cuándo |
|---|---|
| `idle` | Sin turno en curso |
| `thinking` | El modelo está generando la respuesta |
| `working` | Una herramienta del Server está leyendo o actuando (turnos sin modelo) |
| `waiting_approval` | Una acción del equipo espera «sí» o «no» (hasta que se responde o caduca a los 10 min) |
| `error` | El último turno falló |

### Del cliente al Server

| `type` | Cuándo |
|---|---|
| `session.ping` | Cada `heartbeatIntervalMs` (25 s) |

## Límites y cierres

| Código | Motivo | Qué hace el cliente |
|---|---|---|
| 4400 | JSON inválido, frame binario o mensaje > 4 KB | Reconectar con espera |
| 4401 | Sesión caducada o cerrada | `POST /api/auth/refresh` y reconectar |
| 4403 | Sin `lumi.use` | No reconectar; volver al login |
| 4408 | Sin mensajes del cliente en 75 s | Reconectar |
| 4429 | Más de 30 mensajes por minuto | Reconectar con espera |

Además: máximo 30 conexiones nuevas por minuto por IP (rate limit de la ruta).

## SSE para Lumia Admin

`GET /api/lumi/session/stream`, con la misma guarda. Eventos SSE con el mismo JSON (`v` incluido):

| `event` | `data` |
|---|---|
| `ready` | `{ v, presence }` al conectar |
| `presence`, `conversation.updated`, `conversation.deleted` | El evento tal cual |

Latido `: ping` cada 25 s. El stream se cierra al caducar el token de acceso (máx. 15 min) y el
navegador reconecta pasando otra vez por la guarda y la renovación del BFF. Máximo 5 streams por
usuario: al abrir el sexto se cierra el más antiguo. 30 conexiones nuevas por minuto por IP.

## Reparto entre instancias y presencia

- Los eventos se publican en Redis (canal `lumia:lumi:session`, distinto del de notificaciones) y
  cada instancia los entrega a sus conexiones. Lo que llega por Redis se valida antes de reenviarlo.
- Si Redis falla al publicar, el evento se entrega al menos en la instancia que lo generó.
- Cada instancia recuerda la última presencia de cada usuario para enviarla en `session.ready`. Un
  `thinking`, `working` o `error` de más de 3 minutos (o un `waiting_approval` de más de 10) se da por
  perdido (p. ej. una instancia que cayó en mitad de un turno) y se envía `idle`.
- Al reconectar, el cliente recarga la lista y la conversación abierta: los eventos ocurridos sin
  conexión no se reenvían.

## Pendiente

- `working` no se publica mientras el equipo ejecuta una acción ya confirmada con «sí».
- Si con una acción esperando el usuario escribe otra cosa, la presencia vuelve a `idle` aunque la
  acción siga pendiente hasta caducar.
