# Servidor de Apps Script · Tazón para Dos

Este script guarda las imágenes en tu Google Drive y publica los anuncios aprobados en Telegram, Facebook e Instagram. Corre con tu cuenta de Google, así que los archivos quedan en **tu** Drive, en la carpeta **Tazón para Dos · Mesas**:

- `Portadas/` guarda las imágenes que suben los GMs al crear una mesa.
- `Anuncios/` guarda las piezas de cada anuncio: post 4:5, historia 9:16 y, si hay enlace, la pieza 1.91:1 (`enlace`). También guarda las copias JPEG que se hacen para Instagram (`<id>-ig.jpg`).
- `Cola/` guarda las imágenes que agenda la cola de Publicaciones del PC (anuncios `pc-<id>`).
- `Anteriores/` guarda las piezas reemplazadas que todavía usa un anuncio ya publicado (ver «Seguridad»).
- Los videos para Reels (MP4) pueden estar en esta carpeta (en el anuncio va su id, campo `video`) o en la carpeta del podcast (en el anuncio va su ruta, campo `video_rel`; ver «Videos del Estudio TikTok»).

Cada imagen queda compartida como «cualquiera con el enlace puede ver». Así la ven la web, Instagram, Facebook y Telegram, pero no aparece en búsquedas.

## Instalación (una sola vez)

1. Abre el proyecto **Tazón para Dos · Mesas y anuncios** en https://script.google.com. Ya tiene `Código.gs` y `appsscript.json` de esta carpeta.
2. En la barra de arriba elige la función **instalar** y pulsa **Ejecutar**. Google te pide permisos:
   - **Revisar permisos**, eliges tu cuenta.
   - Si sale «Google no ha verificado esta app», pulsas **Configuración avanzada** y luego **Ir a Tazón para Dos · Mesas y anuncios**.
   - Al final pulsas **Permitir**.

   Los permisos son: Drive para guardar las imágenes, Firestore para leer y escribir los anuncios, conexión a internet para las redes y disparadores para la revisión cada 5 minutos.
3. En el registro debe salir `Listo. Carpeta: https://drive.google.com/… · revisión cada 5 minutos.`
4. Ve a **Implementar → Nueva implementación**, tipo **Aplicación web**:
   - Ejecutar como: **Yo**.
   - Quién tiene acceso: **Cualquier usuario**.

   Pulsa **Implementar** y copia la **URL de la aplicación web**, que termina en `/exec`.
5. Esa URL va en tres lugares:
   - en el publicador: constante `SERVIDOR_DEF` de `publicador.js` (o en Ajustes → Avanzado);
   - en la web: `servidorImagenes` de `src/app/firebase.config.ts`;
   - en Publicaciones del PC (:8790) → Cola → Ajustes, junto con la `CLAVE_COLA`.
6. Si vas a usar la cola del PC, ejecuta **crearClaveCola** (ver abajo).

Si cambias el código después, usa **Implementar → Gestionar implementaciones → editar → Versión: nueva**. Así la URL no cambia. Si no haces este paso, la URL `/exec` sigue corriendo el código viejo.

## Funciones para ejecutar a mano en el editor

| Función | Qué hace |
|---|---|
| `instalar` | Crea la carpeta, pide los permisos y programa `revisar` cada 5 minutos (borra disparadores viejos de `revisar`). |
| `crearClaveCola` | Crea la propiedad `CLAVE_COLA` (una sola vez) y la muestra en el registro para copiarla en Publicaciones del PC → Cola → Ajustes. No la compartas. |
| `diagnostico` | No publica nada. Dice qué redes están configuradas, si hay `CLAVE_COLA`, si el disparador está activo, la versión de la Graph API, cuántos Reels de Facebook van en 24 h, la carpeta del podcast y si el token de Meta es el de la Página. |
| `revisar` | Lo que hace el disparador: publica lo aprobado que ya venció y reintenta los errores. |

## Redes (Propiedades del script)

Las claves se guardan en **Configuración del proyecto → Propiedades del script**, nunca en el código:

| Propiedad | Qué es |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token del bot (@BotFather). El bot debe ser administrador del canal y del grupo |
| `TELEGRAM_CHATS` | Canal y grupo separados por coma, por ejemplo `@tazonparados,-1001234567890` |
| `META_PAGE_TOKEN` | Token de larga duración de la Página de Facebook (ver README principal) |
| `FB_PAGE_ID` | Id de la Página de Facebook |
| `IG_USER_ID` | Id de la cuenta profesional de Instagram ligada a la Página |
| `IG_HISTORIA` | `0` para no publicar la historia en Instagram |
| `GRAPH_VERSION` | Opcional, por defecto `v25.0` (constante `GRAPH_VERSION_DEF`). `v25.0` funciona hasta julio de 2028. La más reciente es `v27.0` (4 de noviembre de 2026): para pasarte, pon `v27.0` aquí y ejecuta `diagnostico` |
| `CARPETA_ID` | Opcional: usa otra carpeta de Drive en vez de crear «Tazón para Dos · Mesas» |
| `CLAVE_COLA` | Clave compartida con el PC para las acciones `cola_*`. La crea `crearClaveCola` |
| `CARPETA_PODCAST_ID` | Opcional: id de la carpeta de Drive «Tazón para Dos - Podcast», desde donde se resuelve `video_rel`. Si falta, se busca por nombre y se guarda aquí |
| `REELS_FACEBOOK` | Interna (no tocar): fechas de los Reels de Facebook publicados en las últimas 24 h, para el tope de 30 |

Una red sin sus datos se salta sin error. Si un anuncio de la cola pide una red que no está configurada, queda con error `sin_config`.

## Cómo publica cada red

| Red | Imagen | Video (`video` en el anuncio) |
|---|---|---|
| Telegram | `sendPhoto` con el post 4:5 | `sendVideo` (hasta 50 MB) |
| Facebook, ruta `api` | `/{página}/photos` con el post 4:5. Si el anuncio tiene enlace (`reserva` o `enlace`) y pieza `imagenes.enlace` (1.91:1), usa esa pieza y deja el enlace en el mensaje | Reel de Página (ver «Reels de Facebook») |
| Facebook, ruta `navegador` | No publica: lo deja al bot del PC (ver «Facebook por navegador») | Igual: lo deja al bot del PC |
| Instagram | `/{ig}/media` con `image_url` → espera `status_code=FINISHED` → `media_publish`. **Solo JPEG**: si la pieza es PNG o WebP se hace una copia JPEG (`blob.getAs('image/jpeg')`); si no se puede convertir, error claro sin llamar a Meta | `media_type=REELS` con `video_url` → espera `FINISHED` → `media_publish`. Si Meta no descarga el MP4 de Drive: `upload_type=resumable` y subida por `rupload.facebook.com/ig-api-upload/…` con `file_url` y, si tampoco, con los bytes (hasta 50 MB) |
| Instagram historia | `media_type=STORIES` con la historia 9:16 (también en anuncios con video; la API acepta `video_url` en historias, pero aquí la historia siempre es la imagen) | — |

**Por qué Facebook usa `/photos` y no `/feed` con `link` para la pieza 1.91:1:** en `/feed` Facebook arma la vista previa con el `og:image` de la página enlazada y ya no acepta `picture` para dominios ajenos, así que nuestra pieza no saldría. En `/photos` la imagen es la nuestra y el enlace del texto queda clicable. Si el texto no trae el enlace, el script lo agrega al final.

### Reels de Facebook

Siguen el flujo oficial de Reels de Página:
1. `POST /{página}/video_reels` con `upload_phase=start` devuelve `video_id` y `upload_url` (`rupload.facebook.com/video-upload/…`).
2. Subida al `upload_url` con las cabeceras `Authorization: OAuth <token>` y `file_url` (Meta descarga el MP4 de Drive). Si falla, el script sube el archivo directo: cabeceras `offset: 0` y `file_size`, cuerpo `application/octet-stream`, hasta 50 MB.
3. `POST /{página}/video_reels` con `upload_phase=finish`, `video_id`, `video_state=PUBLISHED` y `description` (el texto).
4. `GET /{video_id}?fields=status`, cada 10 s durante 1 minuto:
   - `status.video_status` igual a `error`, `upload_failed` o `expired` cuenta como fallo;
   - `status.publishing_phase.publish_status = published` confirma que salió;
   - `ready` **no** significa publicado. Si en ese minuto no llega `published`, queda ok con `procesando: true`, porque reintentar podría duplicar el Reel: revisa la Página.

Límites de Meta para Reels de Página:
- 3 a 90 segundos;
- 24 a 60 fps;
- mínimo 540×960 (los del Estudio TikTok son de 1080×1920 a 30 fps);
- 30 Reels por API en 24 h móviles por Página.

El script lleva la cuenta de los 30 en `REELS_FACEBOOK`. Si se llega al tope, Facebook queda en espera hasta que se libera el cupo, **sin gastar intentos**. La duración y los fps no se pueden revisar desde Apps Script: si no cumplen, Meta devuelve el error y queda en el anuncio.

### Cupo de Instagram

Instagram permite **100 publicaciones por API en 24 h móviles** (un carrusel cuenta como una). Antes de cada publicación el script consulta `GET /{ig}/content_publishing_limit`. Si el cupo está lleno, espera 1 hora **sin gastar intentos**. El contenedor se consulta enseguida y luego cada minuto, máximo 5 minutos. Los estados posibles son `IN_PROGRESS`, `FINISHED`, `PUBLISHED`, `ERROR` y `EXPIRED`. Si sigue en proceso después de eso, es un error que se reintenta más tarde.

### Videos del Estudio TikTok (`video_rel`)

El Estudio TikTok deja sus MP4 ya listos para Reels (H.264 High, yuv420p, 1080×1920, 30 fps, AAC 48 kHz, faststart, 5–48 s) y escribe `trabajos\<id>\drive_video.json`. Ese archivo trae `mp4`, `drive_raiz` y `drive_rel`, pero no el id de Drive, porque Drive para escritorio no lo expone. Por eso el anuncio puede llevar, en lugar de `video`:
- `video_rel` = el `drive_rel` tal cual, por ejemplo `2026-11-20 - Mythos/TikTok/Ep 01-02 · La cripta.mp4`;
- o `video: { rel: "…" }`.

El script resuelve la ruta con DriveApp:
1. Parte de la carpeta `CARPETA_PODCAST_ID`. Si esa propiedad no existe, busca «Tazón para Dos - Podcast» por nombre y guarda su id.
2. Baja carpeta por carpeta. No acepta `..` y nunca sale de la carpeta del podcast.
3. Exige MP4.
4. Si el archivo no estaba compartido «con el enlace», lo comparte así (solo lectura), porque Meta lo descarga por URL pública. Para esto la cuenta del script debe poder editar el archivo.

Si la ruta no existe (por ejemplo, Drive para escritorio todavía no termina de sincronizar), el error lo dice y la red se reintenta como cualquier otro error. La cola del PC lo manda en `cola_encolar` como `video_rel`, y el publicador lo acepta en el campo de video.

### Riesgo: URLs públicas de Drive

Instagram y el Reel de Facebook **descargan** el archivo desde una URL pública:
- imágenes: `https://lh3.googleusercontent.com/d/<id>`; si Instagram no la puede descargar, se prueba `https://drive.google.com/uc?export=download&id=<id>`;
- videos: `https://drive.google.com/uc?export=download&id=<id>`.

Meta rechaza las URL cuyo `robots.txt` bloquea a su rastreador (`facebookexternalhit`), y Google puede hacerlo con Drive.

Ninguna es una URL oficial y estable de Google para esto. Google puede cambiarlas, limitar descargas o, con archivos grandes (más de ~100 MB), responder una página HTML de aviso de antivirus en vez del archivo. Si pasa:
- Instagram responde un error que el script traduce a «Instagram no pudo descargar … desde Drive (URL)»;
- en el Reel de Facebook, si falla `file_url`, el script sube los bytes directo (hasta 50 MB);
- en el Reel de Instagram, si falla `video_url`, usa la subida reanudable (`file_url` y luego bytes).

`?imagen=<id>` del propio script **no** sirve de respaldo, porque Apps Script (ContentService) solo entrega texto: devuelve la imagen en base64 dentro de un JSON, que Meta no puede usar. Mantén los videos por debajo de 50 MB y el archivo compartido «con el enlace».

## Ruta de Facebook por anuncio

Cada anuncio puede llevar `rutas.facebook`:
- `"api"` (por defecto): publica el script por la Graph API, como siempre.
- `"navegador"`: el script **no** publica en Facebook. Marca `publicado.facebook = { ok: false, delegado: "navegador", en_curso: false }` y lo deja para el bot de Business Suite del PC. Instagram y Telegram salen por API igual.

En el publicador se elige en **Ajustes → Publicación** (valor por defecto) y en cada anuncio (**Dónde sale → Facebook por**). La cola del PC lo manda en `cola_encolar` como `rutas: { facebook: "navegador" }`.

Si cambias un anuncio de `navegador` a `api` y el PC todavía no lo había tomado, sale por API en la siguiente revisión. Si cambias de `api` a `navegador` y Facebook no había salido, se delega de nuevo con 0 intentos.

## Acciones de la cola del PC (`cola_*`)

Se llaman con `POST` a la URL `/exec`, con cuerpo JSON y `Content-Type: text/plain`. Llevan `clave` (la `CLAVE_COLA`) o `idToken` de una cuenta de administración. Con la clave, el PC solo toca anuncios `pc-<id>`, salvo las acciones `cola_navegador_*`, que solo tocan `publicado.facebook` de anuncios con Facebook delegado.

| Acción | Para qué |
|---|---|
| `cola_probar` | Versión, hora y redes configuradas (`verificar_meta: true` también lee el token de Meta, sin publicar) |
| `cola_estado` `{ ids }` | Estado por red de hasta 50 anuncios `pc-<id>` (`publicado`, `fallido`, `parcial`, `pendiente`, `programado`, `cancelado`, `navegador`) |
| `cola_encolar` `{ id, titulo, texto, redes, publicar_en, imagen, rutas?, enlace?, video?, video_rel?, publicar_ya? }` | Crea o actualiza `pc-<id>`. La imagen (JPG o PNG) solo se sube si cambió su `hash`. `video` es el id de un MP4 en la carpeta. `video_rel` es el `drive_rel` del Estudio TikTok. Los dos se validan al encolar |
| `cola_cancelar` `{ id }` | Cancela (no borra lo que ya salió) |
| `cola_reintentar` `{ id, red? }` | Vuelve a 0 intentos las redes con error y publica (si la ruta es `navegador`, se delega de nuevo) |
| `cola_publicar_ya` `{ id }` | Cambia `publicar_en` a ahora y publica |
| `cola_navegador_pendientes` `{ todos? }` | Lista los anuncios aprobados y vencidos con Facebook delegado y listo para tomar: `anuncioId`, `titulo`, `texto`, `enlace`, `imagen`, `imagen_enlace`, `historia`, `video` (URL), `video_id`, `video_rel`, `error_video`, `intentos`, `ultimo_error`. `estado: "cortado"` = el PC lo tomó hace más de 30 min y no respondió: mira Facebook antes de repetir |
| `cola_navegador_tomar` `{ anuncioId, forzar? }` | Marca `en_curso` para que otro PC no lo tome. Si está «cortado», exige `forzar: true` |
| `cola_navegador_resultado` `{ anuncioId, ok, url?, id?, error? }` | Guarda el resultado. Con `ok: true` queda publicado (con `url`). Con error, se reintenta como la API: 10 y 30 min, hasta 3 intentos |

## Encuestas de Telegram (`encuesta_*`)

El PC (`marca/tools/encuestas.py`, página Encuestas de Publicaciones) crea y cierra la encuesta de Telegram con la misma `CLAVE_COLA`. El resto de redes se anota a mano en el PC.

| Acción | Cuerpo | Qué hace |
|---|---|---|
| `encuesta_crear` | `{id, pregunta, opciones, anonima: true, cierra?}` | `sendPoll` a cada chat de `TELEGRAM_CHATS` y guarda el `message_id` por chat en Firestore `encuestas/<id>`. |
| `encuesta_cerrar` | `{id}` | `stopPoll` en cada chat. Devuelve los votos por opción de cada chat y la suma (`votos`, `total`). |
| `encuesta_estado` | `{id}` | Lee lo guardado: estado, chats y votos si ya se cerró. |

- Límites de Telegram, revisados antes de llamar: pregunta de 1 a 300 caracteres y de 2 a 10 opciones, cada una de 1 a 100 caracteres y sin repetir. `cierra` es una fecha y hora de Bogotá (`AAAA-MM-DDTHH:MM`).
- Si faltan `TELEGRAM_BOT_TOKEN` o `TELEGRAM_CHATS`, la acción responde con el error «Telegram no está configurado…».
- Nunca se manda dos veces al mismo chat:
  - si repites `encuesta_crear`, solo se reintentan los chats que fallaron;
  - si el envío se cortó a mitad (`en_curso`), queda «desconocido» y una persona tiene que mirar el chat;
  - si la pregunta u opciones cambian después de salir, hay que usar otro id.
- Los votos llegan al cerrar. Para leer una encuesta abierta harían falta los updates del bot (`getUpdates` o webhook), y esos los usa el puente.
- `revisar()` (cada 5 min) cierra solo las encuestas abiertas cuyo `cierra` ya pasó. Telegram solo programa el cierre hasta 10 min adelante (`close_date`), por eso lo hace el script.
- Si alguien cierra la encuesta a mano en Telegram, el bot ya no puede leer los votos: ese chat queda con el aviso de anotarlos a mano.
- Los canales solo aceptan encuestas anónimas (`anonima: true`, el valor por defecto).

## Permisos de Meta

Para el token de la Página (ver README principal):
- `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`: fotos y Reels de la Página (es lo que pide la guía de Reels de Meta);
- `instagram_basic`, `instagram_content_publish`: post, historia y Reels de Instagram.

`publish_video` no aparece como requisito en la guía de Reels. Pídelo solo si Meta lo exige en un error.

Si agregas permisos, genera de nuevo el token de la Página y cámbialo en `META_PAGE_TOKEN`. Los tokens que ya existen no ganan permisos nuevos solos.

## Reintentos

- El disparador `revisar` corre **cada 5 minutos**.
- Cada red tiene hasta 3 intentos, con esperas de 10 y 30 minutos.
- Un error de token o de permisos se marca agotado de una vez.
- Antes de llamar a una red, el script marca `en_curso`. Si el script se corta a mitad, esa red no se reintenta sola: queda `desconocido` hasta que una persona revise la red y pulse «Reintentar». Así nada sale dos veces.

## Seguridad

- El script atiende a cualquiera, pero lo primero que hace es verificar el token de sesión de Firebase y leer el perfil en Firestore:
  - los GMs y administradores pueden subir portadas;
  - solo administración puede subir piezas y publicar.
- El PC usa `CLAVE_COLA` en lugar de una sesión. Esa clave solo sirve para las acciones `cola_*` y `encuesta_*`.
- `?imagen=<id>` solo entrega imágenes que estén dentro de la carpeta de Tazón para Dos.
- Cuando un anuncio se edita y su pieza se reemplaza:
  - si algún anuncio que ya salió en alguna red (`publicado.*` ok) usa la pieza vieja, esta se mueve a `Anteriores/` y sigue compartida;
  - si no, va a la papelera de Drive, donde se puede recuperar durante 30 días.

## Pruebas locales

`node apps-script/pruebas/probar_codigo.js` carga `Codigo.gs` con Apps Script, Drive, Firestore, Meta y Telegram simulados. No sale nada a internet. Prueba:
- programación y reintentos;
- rutas de Facebook y acciones `cola_navegador_*`;
- Reels (estados oficiales, respaldo de subida, subida reanudable de Instagram), `video_rel` y el tope de 30;
- el cupo de Instagram (`content_publishing_limit`) y el sondeo del contenedor;
- conversión a JPEG para Instagram y la URL de respaldo;
- que no se borren piezas que usa un anuncio publicado.
- encuestas de Telegram: `sendPoll` por chat sin repetir, límites, `stopPoll` con suma de votos y cierre automático por `cierra`.
