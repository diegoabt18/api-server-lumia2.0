# Lumi 2.0 — Variables de entorno para producción (M720q)

Estado a 2026-11-28, tras las fases 1.2 a 6.2. Fuente: el esquema de cada proyecto
(`server/src/config/env.ts`, `lumia-admin/nuxt.config.ts`, `local-ai-assistant/app/core/config.py`) y
sus `.env.example`. Aquí no hay valores secretos: solo qué poner y por qué.

Orden de arranque: **Redis/Mongo (compose del Server) → Server → IA Assistant → Lumia Admin**. Las
redes Docker `server_lumia-network` (Server) y `searxng_default` (SearXNG) deben existir antes de la IA
Assistant y de Lumia Admin.

## Variables que deben coincidir entre proyectos

| Valor | Server (`.env.production`) | IA Assistant (`.env`) | Lumia Admin (`.env`) |
|---|---|---|---|
| Clave de servicio Server ↔ IA | `LUMI_ASSISTANT_API_KEY` | `API_KEY` | — |
| URL de la IA vista desde el Server | `LUMI_ASSISTANT_URL=http://local-ai-assistant-api:8000` | `API_PORT=8000` | — |
| Contraseña de Redis (si se usa) | `REDIS_PASSWORD` (compose) **y** dentro de `REDIS_URL` | `REDIS_PASSWORD` | — |
| Secreto de IP real del navegador | `EDGE_PROXY_SECRET` | — | `NUXT_EDGE_PROXY_SECRET` |
| Nombres de cookie | `COOKIE_ACCESS_NAME` / `COOKIE_REFRESH_NAME` | — | `NUXT_SERVER_ACCESS_COOKIE_NAME` / `NUXT_SERVER_REFRESH_COOKIE_NAME` |
| URL del Server vista desde el Admin | contenedor `server-api`, `PORT=3001` | — | `NUXT_API_BASE_URL=http://server-api:3001` |

## 1. Server (`server/.env.production`)

Se carga con `npm run docker:prod` (`--env-file .env.production`). El mismo archivo alimenta las
variables del compose (`API_BIND_ADDRESS`, `PORT`, `REDIS_PASSWORD`, `MONGO_ROOT_*`).

### Obligatorias (sin ellas no arranca)

| Variable | Valor en producción |
|---|---|
| `NODE_ENV` | `production` |
| `MONGO_AUTH_URI`, `MONGO_CATALOG_URI`, `MONGO_SALES_URI`, `MONGO_PRODUCTION_URI` | URIs de producción (Atlas). Nunca usar estas en un Server local |
| `JWT_SECRET` | Mínimo 16 caracteres (recomendado ≥ 32 aleatorios). Rotarlo cierra todas las sesiones |
| `REDIS_ENABLED` | `true` (Lumi 2.0: obligatorio en producción) |
| `REDIS_URL` | `redis://redis:6379`, o `redis://:<contraseña>@redis:6379` si hay `REDIS_PASSWORD` |

### Para Lumi (sin ellas Lumi no funciona entero)

| Variable | Valor | Qué pasa si falta |
|---|---|---|
| `LUMI_ASSISTANT_URL` | `http://local-ai-assistant-api:8000` | `/admin/lumi/*` responde 503; sin plan de objetivos ni chat |
| `LUMI_ASSISTANT_API_KEY` | Igual que `API_KEY` de la IA Assistant (≥ 16) | La IA rechaza las llamadas (401) |
| `LUMI_ASSISTANT_TIMEOUT_MS` | `120000` (por defecto) | — |
| `LUMI_AUTOMATION_ENABLED` | `true` (por defecto) | Sin tareas, recordatorios, iniciativas, propuestas ni revisión de objetivos |
| `LUMI_AUTOMATION_TICK_MS` | `30000` (por defecto) | — |
| `FCM_ENABLED` | `true` | Ningún aviso llega a LumiChat (pedidos, Lumi, salud, objetivos) |
| `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` | Service account de Firebase (la clave con `\n`) | Igual que arriba |
| `LUMI_SELECTOR_ENABLED` | `false` (por defecto; añade ~6 s por mensaje) | — |

### Web, cookies y seguridad

| Variable | Valor | Nota |
|---|---|---|
| `APP_URL` | `https://api.lumiadalistore.com` | |
| `FRONTEND_URL` | `https://lumiadalistore.com` | |
| `CORS_ORIGINS` | `https://lumiadalistore.com,https://www.lumiadalistore.com` | |
| `COOKIE_DOMAIN` | El dominio de la tienda (p. ej. `.lumiadalistore.com`) | |
| `COOKIE_SECURE` | `true` (o sin definir: en producción ya es `true`) | |
| `TRUST_PROXY` | `loopback,uniquelocal` (por defecto) | No poner `true` |
| `EDGE_PROXY_SECRET` | ≥ 32 caracteres aleatorios, igual que `NUXT_EDGE_PROXY_SECRET` del Admin | **Falta hoy** en `.env.production`. Sin él, el Server registra la IP del contenedor del Admin en vez de la del navegador |
| `SWAGGER_ENABLED` | Sin definir (desactivado en producción) | |
| `LOG_LEVEL` | `info` | |
| `HOST` / `PORT` | `0.0.0.0` / `3001` | |
| `API_BIND_ADDRESS` (compose) | `127.0.0.1` (por defecto) | Solo cambiarlo si el Desktop Agent entra por la LAN (`192.168.1.12`) |

### Con cuidado: no añadir sin pensarlo

| Variable | Por qué |
|---|---|
| `TWO_FACTOR_ENCRYPTION_KEY` | Hoy no está y se deriva de `JWT_SECRET`. Añadirla ahora deja ilegibles los 2FA ya activados: si alguien tiene 2FA, no la definas sin migrar |
| `ADMIN_AUDIT_SIGNING_KEY` | Hoy no está y se deriva de `JWT_SECRET`. Añadirla ahora rompe la verificación de la cadena de auditoría anterior. Recomendable, pero como decisión aparte |
| `DB_SEED_DISABLED` / `DB_SEED_FORCE` | En producción `true` / `false` |

### Opcionales según módulos

- **Correo:** `EMAIL_ENABLED`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`,
  `SALES_NOTIFY_EMAIL`.
- **Google:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `AUTH_LOCAL_ENABLED`.
- **Desktop Agent:** `DESKTOP_AGENT_ENABLED=true` y `DESKTOP_GRANT_SIGNING_KEY` (43 caracteres
  base64url, obligatoria en producción con el agente). Sin ellas, la tarjeta «Equipos» de Actividad
  dice que el agente no está activo. Hoy no están en `.env.production`.
- **MercadoPago:** `MERCADOPAGO_ENABLED=false` (preparado, desactivado).
- **Límites:** `RATE_LIMIT_*`, `LOGIN_*`, `TWO_FACTOR_MAX_FAILURES`, `ORDER_*`, `STORE_*`, `UPLOADS_DIR`,
  `LOGS_DIR`: los valores por defecto sirven.

### Retiradas

- `LUMICHAT_DEVICE_KEY` (Fase 1.2): se ignora. **Sigue en `.env.production`**: bórrala.

## 2. IA Assistant (`local-ai-assistant/.env` en el M720q)

Contenedor `local-ai-assistant-api`, sin puertos publicados, en las redes `server_lumia-network` y
`searxng_default`. El compose fuerza `API_HOST=0.0.0.0` dentro del contenedor.

| Variable | Valor en producción | Nota |
|---|---|---|
| `API_KEY` | Igual que `LUMI_ASSISTANT_API_KEY` del Server | `python3 -c "import secrets; print(secrets.token_urlsafe(32))"` |
| `API_PORT` | `8000` | Debe cuadrar con `LUMI_ASSISTANT_URL` |
| `CORS_ORIGINS` | `[]` | Solo la llama el Server |
| `DATABASE_URL` | `sqlite:///./data/assistant.db` | Volumen `./data` |
| `OLLAMA_BASE_URL` | `http://<IP del puente de server_lumia-network>:11434` | Ollama corre en el host (systemd), **no** `127.0.0.1` dentro del contenedor |
| `OLLAMA_MODEL` | `qwen3.5:2b-q4_K_M` | |
| `OLLAMA_TIMEOUT_SECONDS` / `OLLAMA_MAX_CONCURRENT` / `OLLAMA_QUEUE_TIMEOUT_SECONDS` | `120` / `2` / `60` | |
| `ASSISTANT_PERSONALITY` | `lumi-1` (Fase 5.3) | Un valor distinto de `lumi-1` o `base` **impide arrancar** |
| `SEARXNG_BASE_URL` | `http://searxng-core:8080` | |
| `REDIS_HOST` / `REDIS_PORT` | `server-redis-1` / `6379` | |
| `REDIS_PASSWORD` | La misma del Redis del Server (vacía si no tiene) | |
| `REDIS_DB` / `REDIS_SSL` / `REDIS_KEY_PREFIX` | `0` / `false` / `local-ai-assistant:` | |
| `MUSIC_ENABLED` | `false`, salvo que uses la música en el M720q | Con `true`, revisar `MUSIC_*` y `COMPOSE_FILE` / `MUSIC_PULSE_SOCKET` del `.env.example` |
| `RESEARCH_*`, `EVIDENCE_*`, `VERIFICATION_*`, `CHAT_*`, `USAGE_RETENTION_DAYS` | Los valores del `.env.example` | |

`APP_NAME`, `SELECTOR_MAX_TOKENS`, `SELECTOR_NUM_CTX`, `WEB_HISTORY_CHARS` y `WEB_HISTORY_MESSAGES`
existen en `config.py` pero no en el `.env.example`: los valores por defecto sirven.

## 3. Lumia Admin (`lumia-admin/.env` en el M720q)

Contenedor `lumia-admin`, publicado solo en `127.0.0.1:3100` y unido a `server_lumia-network`. Todas
son de servidor (BFF) salvo las `NUXT_PUBLIC_*`.

| Variable | Valor en producción | Nota |
|---|---|---|
| `NUXT_API_BASE_URL` | `http://server-api:3001` | Nombre del contenedor del Server de producción |
| `NUXT_API_TIMEOUT_MS` | `15000` | |
| `NUXT_SERVER_ACCESS_COOKIE_NAME` / `NUXT_SERVER_REFRESH_COOKIE_NAME` | `lumia_access` / `lumia_refresh` | Igual que el Server |
| `NUXT_SESSION_COOKIE_SECURE` | `true` | |
| `NUXT_ALLOWED_ORIGINS` | Vacío (solo el mismo origen) | Añadir el dominio público solo si se publica por otro origen |
| `NUXT_EDGE_PROXY_SECRET` | Igual que `EDGE_PROXY_SECRET` del Server | **Falta hoy** en el `.env` de desarrollo; añadirla en ambos |
| `LUMIA_ADMIN_PORT` | `3100` | Puerto del host (solo loopback) |
| `SERVER_DOCKER_NETWORK` | `server_lumia-network` | |
| `NUXT_PUBLIC_STORE_CURRENCY` / `_LOCALE` / `_TIMEZONE` | `COP` / `es-CO` / `America/Bogota` | |

`SERVER_CONTRACTS_DIR` y `SERVER_PERMISSION_REGISTRY` solo los usan los scripts de `npm run verify`;
no hacen falta en el contenedor.

## 4. LumiChat (APK Android)

No usa variables de entorno.

- `app/build.gradle.kts`: `DEFAULT_API_URL = https://api.lumiadalistore.com`. Se puede cambiar en los
  ajustes de la app.
- `app/google-services.json`: del mismo proyecto de Firebase que `FCM_PROJECT_ID` del Server; si no,
  no llegan avisos. Ver `FIREBASE_SETUP.md`.
- Desde la Fase 1.2 ya no lleva clave de dispositivo: registra el teléfono con la sesión del usuario.
- «Hi Lumi» (Fase 2.2): antes de compilar, `scripts/fetch-sherpa-onnx.ps1` descarga el motor (52 MB,
  no versionado, huella comprobada). Para compilar desde la terminal: Gradle 8.9 con JDK 17 o 21 (el JDK 25
  de Android Studio no sirve). Ver `lumichat/WAKE_WORD.md`.

## Comprobación tras levantar

```bash
docker logs --tail 200 server-api 2>&1 | grep -iE "redis|invalid environment|skipped"
docker logs --tail 200 local-ai-assistant-api 2>&1 | grep -iE "error|personality"
```

En Lumia Admin → Lumi → Actividad, la tarjeta Estado debe mostrar Redis, IA Assistant y Ollama
«Responde».
