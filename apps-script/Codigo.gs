/**
 * Tazón para Dos · servidor de mesas, anuncios y cola de publicaciones (Google Apps Script, corre con la cuenta dueña del Drive).
 *
 *  - Guarda imágenes en tu Google Drive: portadas que suben los GMs y piezas de los anuncios (post 4:5, historia 9:16).
 *    Quedan visibles «con el enlace» para que la web, Instagram, Facebook y Telegram puedan mostrarlas.
 *  - Publica los anuncios aprobados (colección «anuncios» de Firestore) en Telegram, Facebook e Instagram
 *    y guarda el resultado por red en el mismo anuncio. Nunca publica dos veces en la misma red.
 *  - PROGRAMACIÓN: un anuncio con «publicar_en» (fecha y hora, zona America/Bogota) espera hasta esa hora.
 *    Con «redes» (["facebook","instagram","telegram"]) solo sale en esas redes. Sin esos campos se comporta como antes
 *    (sale en cuanto se aprueba, en todas las redes configuradas, si la fecha del evento no ha pasado).
 *  - COLA DEL PC: la página Publicaciones (:8790) del PC agenda piezas aquí con la clave compartida CLAVE_COLA
 *    (acciones cola_*). Esos anuncios se llaman «pc-<id de la cola>» y la clave solo puede tocar esos
 *    (salvo las acciones cola_navegador_*, que solo tocan «publicado.facebook» de anuncios delegados al navegador).
 *  - RUTA DE FACEBOOK por anuncio: «rutas.facebook» = "api" (por defecto: Graph API desde aquí) o "navegador"
 *    (aquí NO se publica: se marca publicado.facebook = {ok:false, delegado:"navegador"} y el bot de Business Suite
 *    del PC lo recoge con cola_navegador_pendientes / _tomar / _resultado).
 *  - VIDEO: un anuncio con «video» (id de un MP4 en la carpeta de Drive) o «video_rel» (ruta dentro de la carpeta
 *    del podcast, CARPETA_PODCAST_ID; la deja el Estudio TikTok en drive_video.json) sale como Reel en Facebook e Instagram
 *    y con sendVideo en Telegram. Tope de 30 Reels por API en 24 h en la Página de Facebook (contador propio);
 *    Instagram se mira con content_publishing_limit (100 publicaciones por API en 24 h).
 *  - ENCUESTAS DE TELEGRAM: acciones encuesta_crear / encuesta_cerrar / encuesta_estado (clave CLAVE_COLA): sendPoll a
 *    TELEGRAM_CHATS y stopPoll al cerrar (devuelve los votos). Se guardan en Firestore «encuestas/<id>»; revisar() cierra
 *    las que tienen «cierra» vencido. Las pide marca/tools/encuestas.py.
 *
 * Quién puede llamar:
 *  - personas con sesión en la plataforma: se verifica el token de Firebase y el perfil en Firestore
 *    (GMs suben portadas; solo admins suben piezas, publican y usan las acciones cola_*);
 *  - el PC (trabajador de la cola): con la clave CLAVE_COLA de Propiedades del script, solo acciones cola_* y encuesta_*.
 *
 * Errores visibles: cada red guarda en «publicado.<red>»: ok, id, fecha, intentos, error, agotado, proximo_intento.
 * Máximo 3 intentos (10 y 30 minutos entre ellos); un error de token o permisos se marca agotado de una vez.
 * Antes de llamar a una red se marca «en_curso»: si el script se corta a mitad, NO se reintenta solo
 * (queda «desconocido» para que una persona mire la red y pulse reintentar): así nunca sale dos veces.
 *
 * Instalación: ver apps-script/LEEME.md. Las claves de las redes van en Propiedades del script, nunca en el código:
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHATS (separados por coma), META_PAGE_TOKEN, FB_PAGE_ID, IG_USER_ID,
 *   IG_HISTORIA (0 para no publicar la historia), GRAPH_VERSION (por defecto v25.0), CARPETA_ID (opcional),
 *   CLAVE_COLA (la crea la función crearClaveCola; va también en Publicaciones del PC → Ajustes de la cola),
 *   CARPETA_PODCAST_ID (opcional: carpeta «Tazón para Dos - Podcast»; sin ella se busca por nombre y se guarda).
 *   Contador interno (no tocar): REELS_FACEBOOK (fechas de los Reels de Facebook de las últimas 24 h).
 */

const PROYECTO = 'tazon-para-dos';
const FIREBASE_KEY = 'AIzaSyBDE5_lvYBKD8MYAXAimF7QF_SH5QxH36E'; // pública, igual que en la web
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROYECTO}/databases/(default)/documents`;
const CARPETA_NOMBRE = 'Tazón para Dos · Mesas';
const CARPETA_PODCAST_NOMBRES = ['Tazón para Dos - Podcast', 'Tazón para Dos · Podcast']; // respaldo si falta CARPETA_PODCAST_ID
const TIPOS = { portada: 'Portadas', post: 'Anuncios', historia: 'Anuncios', enlace: 'Anuncios' };
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;    // tope de UrlFetchApp y de sendVideo del bot de Telegram
// Graph API: v25.0 funciona hasta jul-2028; la más reciente es v27.0 (4-nov-2026). Se cambia con la propiedad GRAPH_VERSION.
const GRAPH_VERSION_DEF = 'v25.0';
const LIMITE_REELS_24H = 30;                 // Meta: 30 Reels publicados por API en 24 h móviles por Página (solo Facebook)
const ESPERA_CUPO_IG_MIN = 60;               // cupo de Instagram lleno (content_publishing_limit): se vuelve a mirar en 1 h
const IG_SONDEO_MS = 60 * 1000;              // Instagram: estado del contenedor cada minuto…
const IG_ESPERA_MAX_MS = 5 * 60 * 1000;      // …máximo 5 minutos
const FB_REEL_SONDEOS = 6;                   // Reel de Facebook: veces que se mira el estado tras el finish (cada 10 s)
// El código global corre al empezar cada ejecución: Apps Script la corta a los 6 min, no esperar más allá de esto.
const plazoEjecucion = Date.now() + 5.5 * 60 * 1000;
const RUTAS_FACEBOOK = ['api', 'navegador'];
const MAX_INTENTOS = 3;
const ESPERA_MIN = [0, 10, 30];          // minutos de espera después del 1.º y del 2.º fallo
const EN_CURSO_MAX_MIN = 15;             // una publicación «en curso» más vieja que esto quedó cortada
const NAVEGADOR_MAX_MIN = 30;            // el bot del navegador del PC tiene esto para reportar lo que tomó
const TIEMPO_MAX_MS = 4.5 * 60 * 1000;   // Apps Script corta a los 6 min: no empezar redes nuevas después de esto
const ZONA = 'America/Bogota';           // Colombia no tiene horario de verano: siempre UTC-5
const DESFASE = '-05:00';
const REDES_COLA = ['facebook', 'instagram', 'telegram'];
const VERSION = 'encuestas-2026-11';
const prop = (k, d = '') => PropertiesService.getScriptProperties().getProperty(k) || d;
/** La hora actual (en las pruebas se reemplaza para simular el paso del tiempo). */
function ahora() { return new Date(); }

/* ------------------------------------------------------------------ web */
function doPost(e) {
  try {
    const cuerpo = JSON.parse(e.postData.contents);
    if (String(cuerpo.accion || '').indexOf('cola_') === 0) return json(atenderCola(cuerpo));
    if (String(cuerpo.accion || '').indexOf('encuesta_') === 0) return json(atenderEncuesta(cuerpo));
    const persona = verificar(cuerpo.idToken);
    if (cuerpo.accion === 'subir') return json(subir(persona, cuerpo));
    if (cuerpo.accion === 'publicar') {
      if (!persona.esAdmin) throw new Error('Solo administración puede publicar.');
      return json({ ok: true, publicado: publicarAnuncio(cuerpo.anuncioId) });
    }
    throw new Error('Acción desconocida.');
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) });
  }
}

/** ?imagen=<id>: devuelve la imagen en base64 (para dibujarla en un canvas sin problemas de CORS). */
function doGet(e) {
  try {
    const id = e.parameter.imagen;
    if (!id) return json({ ok: true, servicio: 'Tazón para Dos · mesas', version: VERSION, carpeta: carpeta().getUrl() });
    const archivo = DriveApp.getFileById(id);
    if (!dentroDeCarpeta(archivo)) throw new Error('Esa imagen no es de Tazón para Dos.');
    const blob = archivo.getBlob();
    return json({ ok: true, mime: blob.getContentType(), datos: Utilities.base64Encode(blob.getBytes()) });
  } catch (err) {
    return json({ ok: false, error: String(err.message || err) });
  }
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* ------------------------------------------------------------------ quién llama */
function verificar(idToken) {
  if (!idToken) throw new Error('Inicia sesión en la plataforma.');
  const r = UrlFetchApp.fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_KEY}`, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken }), muteHttpExceptions: true,
  });
  const usuario = (JSON.parse(r.getContentText()).users || [])[0];
  if (r.getResponseCode() !== 200 || !usuario) throw new Error('Tu sesión venció. Vuelve a iniciar sesión.');
  const perfil = leerDoc(`usuarios/${usuario.localId}`) || {};
  return { uid: usuario.localId, nombre: perfil.nombre || '', esGm: !!perfil.esGm, esAdmin: !!perfil.esAdmin };
}

/** Compara sin cortar en la primera diferencia (no deja adivinar la clave por el tiempo de respuesta). */
function igualSeguro(a, b) {
  a = String(a || ''); b = String(b || '');
  let dif = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) dif |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return dif === 0;
}

/** Acciones cola_*: con la clave del PC (CLAVE_COLA) o con el token de Firebase de una cuenta de administración. */
function autorizarCola(cuerpo) {
  if (cuerpo.clave !== undefined) {
    const clave = prop('CLAVE_COLA');
    if (clave.length < 20) throw new Error('El script no tiene CLAVE_COLA (ejecuta crearClaveCola en el editor).');
    if (!igualSeguro(cuerpo.clave, clave)) throw new Error('Clave de la cola incorrecta.');
    return { uid: 'pc', nombre: 'PC (cola de publicaciones)', esAdmin: false, esPc: true };
  }
  const persona = verificar(cuerpo.idToken);
  if (!persona.esAdmin) throw new Error('Solo administración puede usar la cola.');
  return persona;
}

/* ------------------------------------------------------------------ Drive */
function carpeta() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('CARPETA_ID');
  if (id) return DriveApp.getFolderById(id);
  const existentes = DriveApp.getFoldersByName(CARPETA_NOMBRE);
  const c = existentes.hasNext() ? existentes.next() : DriveApp.createFolder(CARPETA_NOMBRE);
  props.setProperty('CARPETA_ID', c.getId());
  return c;
}
function subcarpeta(nombre) {
  const raiz = carpeta(), it = raiz.getFoldersByName(nombre);
  return it.hasNext() ? it.next() : raiz.createFolder(nombre);
}
function dentroDeCarpeta(archivo) {
  const raiz = carpeta().getId();
  for (let padres = archivo.getParents(); padres.hasNext();) {
    const p = padres.next();
    if (p.getId() === raiz) return true;
    for (let abuelos = p.getParents(); abuelos.hasNext();) if (abuelos.next().getId() === raiz) return true;
  }
  return false;
}
/* URLs públicas de un archivo de Drive compartido «con el enlace».
 * RIESGO (documentado en LEEME.md): ninguna es una URL oficial y estable de Google para incrustar. lh3 entrega la imagen
 * directo (la usa la web y Meta la descarga bien hoy); «uc?export=download» es el respaldo (redirige, y con archivos
 * grandes o muchas descargas Google puede responder una página HTML de aviso en vez del archivo).
 * ?imagen= del propio script NO sirve como respaldo para Meta: ContentService solo entrega texto (JSON en base64). */
const urlPublica = (id) => `https://lh3.googleusercontent.com/d/${id}`;
const urlDescarga = (id) => `https://drive.google.com/uc?export=download&id=${id}`;

/** ¿Algún anuncio que ya salió en alguna red (publicado.* ok) usa este archivo? (consulta aprobados y cancelados) */
function archivoEnUsoPublicado(id) {
  return ['aprobada', 'cancelada'].some((estado) => consultarAnuncios(estado).some(({ a }) => {
    const usa = Object.keys(a.imagenes || {}).some((k) => a.imagenes[k] && a.imagenes[k].id === id) || idVideo(a) === id;
    return usa && Object.keys(a.publicado || {}).some((k) => k.charAt(0) !== '_' && a.publicado[k] && a.publicado[k].ok);
  }));
}

/** La pieza vieja de un anuncio: a la papelera (30 días), salvo que un anuncio ya publicado la use: esa va a «Anteriores/». */
function retirarAnterior(reemplaza) {
  let v;
  try { v = DriveApp.getFileById(reemplaza); } catch (e) { return ''; /* ya no existe */ }
  if (!dentroDeCarpeta(v)) return '';
  if (archivoEnUsoPublicado(reemplaza)) { v.moveTo(subcarpeta('Anteriores')); return 'anteriores'; }
  v.setTrashed(true);
  return 'papelera';
}

function guardarImagen(subcarpetaNombre, bytes, mime, nombre, descripcion, reemplaza) {
  const archivo = subcarpeta(subcarpetaNombre).createFile(Utilities.newBlob(bytes, mime, nombre));
  archivo.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  archivo.setDescription(descripcion);
  if (reemplaza) retirarAnterior(reemplaza);
  return { id: archivo.getId(), url: urlPublica(archivo.getId()) };
}

/** Instagram solo acepta JPEG: devuelve el id de una copia JPEG (la crea una sola vez, «<nombre>-ig.jpg»). */
function jpegParaInstagram(img) {
  const archivo = DriveApp.getFileById(img.id);
  const blob = archivo.getBlob();
  if (/^image\/jpe?g$/i.test(blob.getContentType() || '')) return img.id;
  const nombre = `${img.id}-ig.jpg`;
  const destino = subcarpeta('Anuncios');
  const ya = destino.getFilesByName(nombre);
  if (ya.hasNext()) return ya.next().getId();
  let jpg;
  try { jpg = blob.getAs('image/jpeg'); } catch (e) {
    throw new Error(`Instagram solo acepta JPEG y no pude convertir la imagen (${blob.getContentType()}). Súbela como JPG.`);
  }
  jpg.setName(nombre);
  const copia = destino.createFile(jpg);
  copia.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  copia.setDescription(`Copia JPEG para Instagram de ${img.id}`);
  return copia.getId();
}

/** El video del anuncio por id: «video» puede ser el id (texto) o { id }. */
function idVideo(a) {
  const v = a && a.video;
  if (!v) return '';
  return String(typeof v === 'string' ? v : v.id || '').trim();
}
/** El video del anuncio por ruta: «video_rel» (o «video.rel») relativa a la carpeta de Drive del podcast,
 *  como la deja el Estudio TikTok en drive_video.json → drive_rel: «<AAAA-MM-DD - Serie>/TikTok/Ep NN-NN · <título>.mp4». */
function relVideo(a) {
  const v = a && a.video;
  return String((a && a.video_rel) || (v && typeof v === 'object' && v.rel) || '').trim();
}
const tieneVideo = (a) => !!(idVideo(a) || relVideo(a));

/** Carpeta raíz del podcast en Drive: propiedad CARPETA_PODCAST_ID o, de respaldo, búsqueda por nombre (y se guarda). */
function carpetaPodcast() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('CARPETA_PODCAST_ID');
  if (id) return DriveApp.getFolderById(id);
  for (let i = 0; i < CARPETA_PODCAST_NOMBRES.length; i++) {
    const it = DriveApp.getFoldersByName(CARPETA_PODCAST_NOMBRES[i]);
    if (it.hasNext()) { const c = it.next(); props.setProperty('CARPETA_PODCAST_ID', c.getId()); return c; }
  }
  throw new Error(`No encuentro la carpeta del podcast en Drive («${CARPETA_PODCAST_NOMBRES[0]}»). Pon su id en la propiedad CARPETA_PODCAST_ID.`);
}
/** Busca «a/b/archivo.mp4» bajando carpeta por carpeta desde la raíz del podcast (nunca sale de ella). */
function archivoPorRuta(rel) {
  const partes = String(rel).replace(/\\/g, '/').split('/').map((x) => x.trim()).filter(String);
  if (!partes.length || partes.some((x) => x === '.' || x === '..')) throw new Error(`Ruta de video no válida: ${rel}`);
  let carpetaActual = carpetaPodcast();
  for (let i = 0; i < partes.length - 1; i++) {
    const it = carpetaActual.getFoldersByName(partes[i]);
    if (!it.hasNext()) throw new Error(`No encuentro la carpeta «${partes[i]}» del video ${rel} en la carpeta del podcast (¿Drive para escritorio terminó de sincronizar?).`);
    carpetaActual = it.next();
  }
  const archivos = carpetaActual.getFilesByName(partes[partes.length - 1]);
  if (!archivos.hasNext()) throw new Error(`No encuentro el video ${rel} en la carpeta del podcast (¿Drive para escritorio terminó de sincronizar?).`);
  return archivos.next();
}
/** Archivo de video validado: por id (dentro de la carpeta de Tazón) o por ruta (dentro de la del podcast), y MP4.
 *  Meta lo descarga por URL pública: si no estaba compartido «con el enlace», se comparte así (solo lectura). */
function archivoVideo(a) {
  let archivo;
  const id = idVideo(a);
  if (id) {
    try { archivo = DriveApp.getFileById(id); } catch (e) { throw new Error(`No encuentro el video ${id} en Drive.`); }
    if (!dentroDeCarpeta(archivo)) throw new Error('Ese video no está en la carpeta de Tazón para Dos (usa video_rel para los del podcast).');
  } else {
    archivo = archivoPorRuta(relVideo(a));
  }
  const mime = archivo.getMimeType();
  if (mime !== 'video/mp4') throw new Error(`El video debe ser MP4 (H.264 + AAC); es ${mime}.`);
  if (archivo.getSharingAccess() !== DriveApp.Access.ANYONE_WITH_LINK) archivo.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  return archivo;
}

function subir(persona, { tipo, nombre, mime, datos, reemplaza }) {
  if (!TIPOS[tipo]) throw new Error('Tipo de imagen desconocido.');
  if (tipo === 'portada' ? !(persona.esGm || persona.esAdmin) : !persona.esAdmin) throw new Error('No tienes permiso para subir esta imagen.');
  // WebP y PNG se aceptan (la web los usa); para Instagram se hace una copia JPEG al publicar (jpegParaInstagram).
  if (!/^image\/(jpeg|png|webp)$/.test(mime || '')) throw new Error('La imagen debe ser JPG, PNG o WebP.');
  const bytes = Utilities.base64Decode(datos || '');
  if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('La imagen pesa demasiado (máximo 6 MB).');
  const limpio = String(nombre || tipo).replace(/[^\w.\-áéíóúñÁÉÍÓÚÑ ]+/g, '').slice(0, 80) || tipo;
  const img = guardarImagen(TIPOS[tipo], bytes, mime, limpio, `Subida por ${persona.nombre || persona.uid} (${persona.uid})`, reemplaza);
  return { ok: true, id: img.id, url: img.url };
}

/* ------------------------------------------------------------------ Firestore (como dueña del proyecto) */
function fs(ruta, opciones) {
  const r = UrlFetchApp.fetch(`${FIRESTORE}/${ruta}`, Object.assign({
    headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}`, 'x-goog-user-project': PROYECTO },
    contentType: 'application/json', muteHttpExceptions: true,
  }, opciones || {}));
  if (r.getResponseCode() === 404) return null;
  if (r.getResponseCode() >= 300) throw new Error(`Firestore ${r.getResponseCode()}: ${r.getContentText().slice(0, 300)}`);
  return JSON.parse(r.getContentText() || '{}');
}
function leerDoc(ruta) { const d = fs(ruta); return d ? deFs(d) : null; }
function deValor(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(deValor);
  if ('mapValue' in v) return deFs(v.mapValue);
  return null;
}
function deFs(d) { const o = {}; Object.keys(d.fields || {}).forEach((k) => { o[k] = deValor(d.fields[k]); }); return o; }
function aValor(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(aValor) } };
  if (typeof v === 'object') { const f = {}; Object.keys(v).forEach((k) => { f[k] = aValor(v[k]); }); return { mapValue: { fields: f } }; }
  return { stringValue: String(v) };
}
/** Escribe solo el campo «publicado.<red>» sin tocar lo demás del anuncio. */
function guardarResultado(anuncioId, red, resultado) {
  const clave = '`' + red.replace(/`/g, '') + '`';
  const cuerpo = { fields: { publicado: { mapValue: { fields: { [red]: aValor(resultado) } } } } };
  fs(`anuncios/${anuncioId}?updateMask.fieldPaths=${encodeURIComponent('publicado.' + clave)}`, { method: 'patch', payload: JSON.stringify(cuerpo) });
}
/** Escribe solo los campos de primer nivel indicados (si el documento no existe, lo crea). */
function guardarCampos(anuncioId, campos) {
  const mascara = Object.keys(campos).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  const fields = {}; Object.keys(campos).forEach((k) => { fields[k] = aValor(campos[k]); });
  fs(`anuncios/${anuncioId}?${mascara}`, { method: 'patch', payload: JSON.stringify({ fields }) });
}

/* ------------------------------------------------------------------ redes */
function destinos() {
  const out = [];
  if (prop('TELEGRAM_BOT_TOKEN') && prop('TELEGRAM_CHATS')) {
    prop('TELEGRAM_CHATS').split(',').map((c) => c.trim()).filter(String).forEach((chat) => out.push([`telegram:${chat}`, (a) => telegram(a, chat)]));
  }
  if (prop('META_PAGE_TOKEN') && prop('FB_PAGE_ID')) out.push(['facebook', facebook]);
  if (prop('META_PAGE_TOKEN') && prop('IG_USER_ID')) {
    out.push(['instagram', (a) => instagram(a, false)]);
    if (prop('IG_HISTORIA', '1') !== '0') out.push(['instagram_historia', (a) => instagram(a, true)]);
  }
  return out;
}
function pedir(url, opciones) {
  const r = UrlFetchApp.fetch(url, Object.assign({ muteHttpExceptions: true }, opciones || {}));
  let j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) { /* no es JSON */ }
  if (r.getResponseCode() >= 300 || j.ok === false || j.error) {
    const m = (j.error && j.error.message) || j.description || r.getContentText().slice(0, 300);
    const codigo = (j.error && j.error.code) || j.error_code;
    throw new Error(`HTTP ${r.getResponseCode()}${codigo ? ` (código ${codigo})` : ''}: ${m}`);
  }
  return j;
}
const imagenBlob = (a, cual) => DriveApp.getFileById(a.imagenes[cual].id).getBlob();
const graph = () => `https://graph.facebook.com/${prop('GRAPH_VERSION', GRAPH_VERSION_DEF)}`;
const tokenMeta = () => prop('META_PAGE_TOKEN');

/* ---- tope de Reels: cuántos salieron por API en las últimas 24 h (propiedad REELS_<RED>, lista de fechas ISO) */
function reelsRecientes(red, momento) {
  let lista = [];
  try { lista = JSON.parse(prop('REELS_' + red.toUpperCase(), '[]')); } catch (e) { lista = []; }
  return lista.filter((t) => { const f = aFecha(t); return f && momento.getTime() - f.getTime() < 24 * 3600e3; }).sort();
}
/** Antes de un Reel: si ya van 30 en 24 h, error «esperar» (no gasta intentos) hasta que se libere el más viejo. */
function revisarCupoReels(red) {
  const momento = ahora(), lista = reelsRecientes(red, momento);
  if (lista.length < LIMITE_REELS_24H) return;
  const libre = new Date(aFecha(lista[0]).getTime() + 24 * 3600e3 + 60000);
  const err = new Error(`${red}: ya van ${lista.length} Reels por API en 24 h (límite ${LIMITE_REELS_24H}). Sale después de ${isoBogota(libre)}.`);
  err.esperarHasta = libre.toISOString();
  throw err;
}
function anotarReel(red) {
  const momento = ahora(), lista = reelsRecientes(red, momento);
  lista.push(momento.toISOString());
  PropertiesService.getScriptProperties().setProperty('REELS_' + red.toUpperCase(), JSON.stringify(lista));
}

/* ---- Telegram */
function telegram(a, chat) {
  if (tieneVideo(a)) {
    const video = archivoVideo(a);
    if (video.getSize() > MAX_VIDEO_BYTES) throw new Error('Telegram: el bot solo sube videos de hasta 50 MB.');
    const rv = pedir(`https://api.telegram.org/bot${prop('TELEGRAM_BOT_TOKEN')}/sendVideo`, {
      method: 'post', payload: { chat_id: chat, caption: (a.texto || '').slice(0, 1024), supports_streaming: 'true', video: video.getBlob() },
    });
    return String(rv.result.message_id);
  }
  // Telegram sigue con el post 4:5 (en el chat se ve más grande que la pieza 1.91:1)
  const r = pedir(`https://api.telegram.org/bot${prop('TELEGRAM_BOT_TOKEN')}/sendPhoto`, {
    method: 'post', payload: { chat_id: chat, caption: (a.texto || '').slice(0, 1024), photo: imagenBlob(a, 'post') },
  });
  return String(r.result.message_id);
}

/* ---- Facebook (Página) */
/** Ruta de Facebook del anuncio: "api" (por defecto) o "navegador" (la publica el bot del PC). */
function rutaFacebook(a) {
  const r = String((a && a.rutas && a.rutas.facebook) || 'api');
  return RUTAS_FACEBOOK.indexOf(r) >= 0 ? r : 'api';
}
/** Enlace del anuncio («enlace» o el de reserva), si hay. */
const enlaceDe = (a) => String((a && (a.enlace || a.reserva)) || '').trim();

function facebook(a) {
  if (tieneVideo(a)) return facebookReel(a);
  // Con enlace y pieza 1.91:1 («imagenes.enlace»): foto 1.91:1 por /photos con el enlace dentro del mensaje.
  // No se usa /feed con «link»: Facebook arma la vista previa con el og:image de la página enlazada (el parámetro
  // «picture» ya no se acepta para dominios ajenos), así que nuestra pieza no saldría. En /photos el enlace del
  // texto queda clicable y la imagen es la nuestra.
  const enlace = enlaceDe(a);
  const conEnlace = !!(enlace && a.imagenes && a.imagenes.enlace && a.imagenes.enlace.id);
  let mensaje = a.texto || '';
  if (enlace && mensaje.indexOf(enlace) < 0) mensaje = (mensaje ? mensaje + '\n\n' : '') + enlace;
  const r = pedir(`${graph()}/${prop('FB_PAGE_ID')}/photos`, {
    method: 'post', payload: { message: mensaje, access_token: tokenMeta(), source: imagenBlob(a, conEnlace ? 'enlace' : 'post') },
  });
  return r.post_id || r.id;
}

/** Reel de Página, flujo oficial: start → subir (file_url al rupload) → finish con video_state=PUBLISHED. */
function facebookReel(a) {
  const video = archivoVideo(a);
  revisarCupoReels('facebook');
  const pagina = prop('FB_PAGE_ID'), token = tokenMeta();
  const inicio = pedir(`${graph()}/${pagina}/video_reels`, { method: 'post', payload: { upload_phase: 'start', access_token: token } });
  const videoId = inicio.video_id;
  const subida = inicio.upload_url || `https://rupload.facebook.com/video-upload/${prop('GRAPH_VERSION', GRAPH_VERSION_DEF)}/${videoId}`;
  try {
    // Meta descarga el MP4 desde la URL pública de Drive (ver el riesgo en urlDescarga / LEEME.md)
    pedir(subida, { method: 'post', headers: { Authorization: `OAuth ${token}`, file_url: urlDescarga(video.getId()) } });
  } catch (err) {
    if (esPermanente(err.message)) throw err;
    // respaldo: subir los bytes (hasta 50 MB por el tope de UrlFetchApp)
    if (video.getSize() > MAX_VIDEO_BYTES) throw new Error(`Facebook no pudo descargar el video desde Drive y pesa más de 50 MB para subirlo directo: ${err.message}`);
    pedir(subida, { method: 'post', contentType: 'application/octet-stream', payload: video.getBlob().getBytes(),
      headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(video.getSize()) } });
  }
  pedir(`${graph()}/${pagina}/video_reels`, { method: 'post', payload: {
    upload_phase: 'finish', video_id: videoId, video_state: 'PUBLISHED', description: (a.texto || '').slice(0, 2200), access_token: token,
  } });
  anotarReel('facebook'); // el finish ya lo pidió publicado: cuenta para el tope aunque Meta siga procesando
  // Estado: GET /{video-id}?fields=status → status.video_status (error / upload_failed / expired = fallo) y
  // status.publishing_phase.publish_status («published» = salió). «ready» NO significa publicado.
  for (let i = 0; i < FB_REEL_SONDEOS; i++) {
    const e = pedir(`${graph()}/${videoId}?fields=status&access_token=${encodeURIComponent(token)}`);
    const st = e.status || {};
    const vs = String(st.video_status || '').toLowerCase();
    if (['error', 'upload_failed', 'expired'].indexOf(vs) >= 0) {
      throw new Error(`Facebook no pudo procesar el Reel (${vs}): ${JSON.stringify(st).slice(0, 200)}`);
    }
    if (String((st.publishing_phase && st.publishing_phase.publish_status) || '').toLowerCase() === 'published') return videoId;
    if (i < FB_REEL_SONDEOS - 1) Utilities.sleep(10000);
  }
  // Meta aceptó el finish pero aún no lo muestra publicado: se da por hecho (reintentar podría duplicarlo).
  return { id: videoId, procesando: true, aviso: 'Meta sigue procesando el Reel: revisa la Página en unos minutos.' };
}

/* ---- Instagram */
/** Hace legibles los errores de Instagram al crear el contenedor (sobre todo «no pude descargar el archivo»). */
function errorInstagram(err, url, cual) {
  const m = String(err.message || err);
  if (/2207052|2207003|9004|could not be fetched|media.*uri|download|Only photo or video/i.test(m)) {
    const e = new Error(`Instagram no pudo descargar ${cual} desde Drive (${url}). Revisa que el archivo siga compartido «con el enlace». Detalle: ${m}`);
    e.descarga = true;
    return e;
  }
  if (/2207026|2207004|aspect ratio/i.test(m)) return new Error(`Instagram rechazó el formato de ${cual} (proporción, duración, tamaño o códec). Detalle: ${m}`);
  return err;
}
/** Cupo de Instagram: GET /{ig}/content_publishing_limit (100 publicaciones por API en 24 h móviles; un carrusel = 1).
 *  Si está lleno, error «esperar» (no gasta intentos). Si la consulta falla, no bloquea: Meta igual lo rechazaría. */
function revisarCupoInstagram() {
  let uso, total;
  try {
    const r = pedir(`${graph()}/${prop('IG_USER_ID')}/content_publishing_limit?fields=quota_usage,config&access_token=${encodeURIComponent(tokenMeta())}`);
    const d = (r.data || [])[0] || {};
    uso = Number(d.quota_usage || 0); total = Number((d.config && d.config.quota_total) || 100);
  } catch (e) { console.error('content_publishing_limit', e); return; }
  if (uso < total) return;
  const libre = new Date(ahora().getTime() + ESPERA_CUPO_IG_MIN * 60000);
  const err = new Error(`instagram: ya van ${uso} de ${total} publicaciones por API en 24 h. Se vuelve a mirar después de ${isoBogota(libre)}.`);
  err.esperarHasta = libre.toISOString();
  throw err;
}
/** Crea el contenedor con la URL principal y, si Instagram no la puede descargar, con la de respaldo. */
function contenedorInstagram(datos, campo, urls, cual) {
  let ultimo;
  for (let i = 0; i < urls.length; i++) {
    try {
      return pedir(`${graph()}/${prop('IG_USER_ID')}/media`, { method: 'post', payload: Object.assign({}, datos, { [campo]: urls[i] }) }).id;
    } catch (err) {
      ultimo = errorInstagram(err, urls[i], cual);
      if (!ultimo.descarga) throw ultimo; // el respaldo solo se prueba si fue un problema de descarga
    }
  }
  throw ultimo;
}
/** Respaldo para video: contenedor con upload_type=resumable y subida por rupload (ig-api-upload): primero con
 *  la cabecera file_url y, si Meta tampoco la descarga, con los bytes (hasta 50 MB). */
function contenedorInstagramResumable(datos, video) {
  const token = tokenMeta();
  const c = pedir(`${graph()}/${prop('IG_USER_ID')}/media`, { method: 'post', payload: Object.assign({}, datos, { upload_type: 'resumable' }) });
  const subida = c.uri || `https://rupload.facebook.com/ig-api-upload/${prop('GRAPH_VERSION', GRAPH_VERSION_DEF)}/${c.id}`;
  try {
    pedir(subida, { method: 'post', headers: { Authorization: `OAuth ${token}`, file_url: urlDescarga(video.getId()) } });
  } catch (err) {
    if (esPermanente(err.message)) throw err;
    if (video.getSize() > MAX_VIDEO_BYTES) throw new Error(`Instagram no pudo descargar el video desde Drive y pesa más de 50 MB para subirlo directo: ${err.message}`);
    pedir(subida, { method: 'post', contentType: 'application/octet-stream', payload: video.getBlob().getBytes(),
      headers: { Authorization: `OAuth ${token}`, offset: '0', file_size: String(video.getSize()) } });
  }
  return c.id;
}
/** Espera el contenedor: status_code EXPIRED | ERROR | FINISHED | IN_PROGRESS | PUBLISHED. Mira enseguida y luego
 *  cada minuto, máximo 5 minutos (y nunca más allá del tiempo que le queda a la ejecución de Apps Script). */
function esperarContenedor(contenedor, esVideo) {
  const esperas = Math.floor(IG_ESPERA_MAX_MS / IG_SONDEO_MS); // 5 esperas de 1 min
  for (let i = 0; ; i++) {
    const e = pedir(`${graph()}/${contenedor}?fields=status_code,status&access_token=${encodeURIComponent(tokenMeta())}`);
    if (e.status_code === 'FINISHED' || e.status_code === 'PUBLISHED') return e.status_code;
    if (e.status_code === 'ERROR' || e.status_code === 'EXPIRED') {
      throw new Error(`Instagram no pudo procesar ${esVideo ? 'el video' : 'la imagen'} (${e.status_code}${e.status ? ': ' + e.status : ''})`);
    }
    if (i >= esperas || Date.now() + IG_SONDEO_MS > plazoEjecucion) {
      throw new Error(`Instagram sigue procesando ${esVideo ? 'el video' : 'la imagen'} (${e.status_code || 'sin estado'}); se reintenta más tarde.`);
    }
    Utilities.sleep(IG_SONDEO_MS);
  }
}
function publicarContenedor(contenedor, estado) {
  if (estado === 'PUBLISHED') return contenedor; // ya estaba publicado
  return pedir(`${graph()}/${prop('IG_USER_ID')}/media_publish`, { method: 'post', payload: { creation_id: contenedor, access_token: tokenMeta() } }).id;
}
function instagram(a, historia) {
  const token = tokenMeta();
  revisarCupoInstagram();
  if (tieneVideo(a) && !historia) {
    // Reel: Instagram descarga el MP4 desde una URL pública y lo procesa (puede tardar minutos)
    const video = archivoVideo(a);
    const datos = { media_type: 'REELS', caption: (a.texto || '').slice(0, 2200), share_to_feed: 'true', access_token: token };
    let cont;
    try {
      cont = contenedorInstagram(datos, 'video_url', [urlDescarga(video.getId())], 'el video');
    } catch (err) {
      if (!err.descarga) throw err;
      cont = contenedorInstagramResumable(datos, video); // Drive no le sirvió el archivo a Meta: subida reanudable
    }
    return publicarContenedor(cont, esperarContenedor(cont, true));
  }
  // Imagen: Instagram la descarga desde una URL pública de Drive y SOLO acepta JPEG (PNG/WebP se convierten antes).
  // La historia (media_type=STORIES) también acepta video_url, pero aquí la historia es siempre la pieza 9:16.
  const id = jpegParaInstagram(a.imagenes[historia ? 'historia' : 'post']);
  const datos = { access_token: token };
  if (historia) datos.media_type = 'STORIES'; else datos.caption = (a.texto || '').slice(0, 2200);
  const contenedor = contenedorInstagram(datos, 'image_url', [urlPublica(id), urlDescarga(id)], historia ? 'la historia' : 'la imagen');
  return publicarContenedor(contenedor, esperarContenedor(contenedor, false));
}

/* ------------------------------------------------------------------ programación (funciones puras: ver pruebas/) */
/** «telegram:@canal» → telegram; «instagram_historia» → instagram. */
function baseRed(clave) {
  const c = String(clave || '');
  if (c.indexOf('telegram:') === 0) return 'telegram';
  if (c === 'instagram_historia') return 'instagram';
  return c;
}
/** ISO con o sin zona. Sin zona se entiende hora de Bogotá. Solo fecha = 00:00 de ese día. */
function aFecha(iso) {
  if (!iso) return null;
  let s = String(iso).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += 'T00:00';
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += DESFASE;
  const t = new Date(s);
  return isNaN(t.getTime()) ? null : t;
}
/** «2026-11-14T10:00:00-05:00» (hora de Bogotá con zona explícita). */
function isoBogota(fecha) { return Utilities.formatDate(fecha, ZONA, "yyyy-MM-dd'T'HH:mm:ss") + DESFASE; }
function fechaBogota(fecha) { return Utilities.formatDate(fecha, ZONA, 'yyyy-MM-dd'); }
const hoyBogota = () => fechaBogota(ahora());

/** ¿Ya le toca? La fecha del EVENTO (campo «fecha») pasada lo descarta; «publicar_en» marca la hora de salida. */
function vencido(a, momento) {
  if (a.fecha && String(a.fecha) < fechaBogota(momento)) return false;
  if (a.publicar_en) { const t = aFecha(a.publicar_en); return !!t && t.getTime() <= momento.getTime(); }
  return true; // anuncios de antes (sin publicar_en): salen en cuanto se aprueban
}

/** Qué hacer con un anuncio: redes a intentar (de las configuradas), redes pedidas que no están configuradas
 *  y redes delegadas al navegador del PC (hoy solo facebook con rutas.facebook = "navegador"). */
function planificar(a, disponibles, momento) {
  if (a.estado !== 'aprobada') return { publicar: false, motivo: 'estado ' + (a.estado || '?'), redes: [], faltantes: [], delegadas: [] };
  if (!vencido(a, momento)) {
    const pasado = a.fecha && String(a.fecha) < fechaBogota(momento);
    return { publicar: false, motivo: pasado ? 'el evento ya pasó' : 'programado para ' + a.publicar_en, redes: [], faltantes: [], delegadas: [] };
  }
  const pedidas = Array.isArray(a.redes) && a.redes.length ? a.redes.map(String) : null;
  const tieneHistoria = !!(a.imagenes && a.imagenes.historia && a.imagenes.historia.url);
  const navegador = rutaFacebook(a) === 'navegador';
  const delegadas = navegador && (!pedidas || pedidas.indexOf('facebook') >= 0) ? ['facebook'] : [];
  const redes = disponibles.filter(([red]) => (!pedidas || pedidas.indexOf(baseRed(red)) >= 0)
    && (red !== 'instagram_historia' || tieneHistoria) && !(navegador && red === 'facebook'));
  const faltantes = pedidas ? pedidas.filter((b) => delegadas.indexOf(b) < 0 && !disponibles.some(([r]) => baseRed(r) === b)) : [];
  return { publicar: true, motivo: '', redes, faltantes, delegadas };
}

/** Último resultado de una red. Si el anuncio volvió a la ruta "api" y Facebook seguía delegado sin tomar, empieza de cero. */
function previoDe(a, red) {
  const p = (a.publicado || {})[red] || {};
  if (red === 'facebook' && p.delegado && !p.ok && !p.en_curso && rutaFacebook(a) === 'api') {
    return { intentos: 0, ruta_anterior: 'navegador', ultimo_error: p.error || p.ultimo_error || '' };
  }
  return p;
}
/** ¿Hay que marcar esta red como delegada al navegador? (no si ya salió, ya está delegada o hay algo en curso/dudoso) */
const faltaDelegar = (previo) => !(previo && (previo.ok || previo.delegado || previo.en_curso || previo.desconocido));

const minutosEntre = (desdeIso, hasta) => { const t = aFecha(desdeIso); return t ? (hasta.getTime() - t.getTime()) / 60000 : Infinity; };

/** Qué hacer con UNA red según su último resultado: listo | agotado | delegado | en_curso | desconocido | esperar | publicar. */
function decidir(previo, momento) {
  previo = previo || {};
  if (previo.ok) return 'listo';
  if (previo.agotado || (previo.intentos || 0) >= MAX_INTENTOS) return 'agotado';
  if (previo.delegado) return 'delegado'; // la publica el navegador del PC: aquí nunca
  if (previo.en_curso) return minutosEntre(previo.en_curso, momento) < EN_CURSO_MAX_MIN ? 'en_curso' : 'desconocido';
  if (previo.proximo_intento) { const t = aFecha(previo.proximo_intento); if (t && t.getTime() > momento.getTime()) return 'esperar'; }
  return 'publicar';
}

/** Facebook delegado al navegador: listo | agotado | tomado (el PC lo está publicando) | cortado (el PC lo tomó y no
 *  respondió: puede haber salido) | esperar | pendiente. */
function estadoNavegador(r, momento) {
  r = r || {};
  if (!r.delegado) return 'no_delegado';
  if (r.ok) return 'listo';
  if (r.agotado || (r.intentos || 0) >= MAX_INTENTOS) return 'agotado';
  if (r.en_curso) return minutosEntre(r.en_curso, momento) < NAVEGADOR_MAX_MIN ? 'tomado' : 'cortado';
  if (r.proximo_intento) { const t = aFecha(r.proximo_intento); if (t && t.getTime() > momento.getTime()) return 'esperar'; }
  return 'pendiente';
}
/** Errores que no se arreglan reintentando: token vencido o sin permisos, bot sin acceso al chat. */
function esPermanente(mensaje) {
  return /\(código (190|10|102|2\d\d)\)|OAuthException|Error validating access token|HTTP 401|HTTP 403|chat not found|bot was kicked|not enough rights/i
    .test(String(mensaje || ''));
}
/** «id» puede ser texto o { id, ...extra } (por ejemplo { id, procesando: true } en un Reel que Meta sigue procesando). */
function resultadoOk(previo, id, momento) {
  const extra = id && typeof id === 'object' ? id : {};
  return Object.assign({}, extra, { ok: true, id: String((extra.id !== undefined ? extra.id : id) || ''), fecha: momento.toISOString(), intentos: ((previo || {}).intentos || 0) + 1 });
}
function resultadoError(previo, err, momento) {
  const error = String((err && err.message) || err).slice(0, 300);
  const intentos = ((previo || {}).intentos || 0) + 1;
  const permanente = esPermanente(error);
  const agotado = permanente || intentos >= MAX_INTENTOS;
  const espera = ESPERA_MIN[Math.min(intentos, ESPERA_MIN.length - 1)];
  return {
    ok: false, error, ultimo_error: error, intentos, agotado, permanente, fecha_error: momento.toISOString(),
    proximo_intento: agotado ? '' : new Date(momento.getTime() + espera * 60000).toISOString(),
  };
}

/** Resumen de una red pedida (facebook / instagram / telegram) a partir de «publicado». */
function resumenRed(a, base) {
  const entradas = Object.keys(a.publicado || {}).filter((k) => k.charAt(0) !== '_' && baseRed(k) === base).map((k) => [k, a.publicado[k] || {}]);
  const ruta = base === 'facebook' ? rutaFacebook(a) : 'api';
  if (!entradas.length) {
    if (a.estado === 'cancelada') return { estado: 'cancelado', ruta };
    return { estado: vencido(a, ahora()) ? 'pendiente' : 'programado', ruta };
  }
  const errores = entradas.filter(([, r]) => !r.ok && r.error).map(([k, r]) => `${k}: ${r.error}`);
  const ids = entradas.filter(([, r]) => r.ok).map(([k, r]) => `${k}=${r.id}`);
  let estado;
  if (entradas.every(([, r]) => r.ok)) estado = 'publicado';
  else if (entradas.every(([, r]) => r.ok || decidir(r, ahora()) === 'agotado' || r.desconocido)) estado = ids.length ? 'parcial' : 'fallido';
  else if (a.estado === 'cancelada') estado = ids.length ? 'parcial' : 'cancelado';
  else if (entradas.some(([, r]) => r.delegado && !r.ok)) estado = 'navegador'; // esperando al bot del PC
  else estado = 'pendiente';
  return {
    estado, ids, ruta, error: errores.join(' | ').slice(0, 600),
    intentos: Math.max.apply(null, entradas.map(([, r]) => r.intentos || 0)),
    sin_config: entradas.some(([, r]) => r.sin_config), desconocido: entradas.some(([, r]) => r.desconocido),
    delegado: entradas.some(([, r]) => r.delegado) ? 'navegador' : '',
    url: entradas.map(([, r]) => r.url || '').filter(String)[0] || '',
    proximo_intento: entradas.map(([, r]) => r.proximo_intento || '').filter(String).sort()[0] || '',
  };
}

/* ------------------------------------------------------------------ publicar */
function publicarAnuncio(anuncioId, opciones) {
  const inicio = Date.now(), limite = (opciones && opciones.limiteMs) || TIEMPO_MAX_MS;
  const lock = LockService.getScriptLock(); // evita que el disparador y el botón publiquen a la vez
  lock.waitLock(60000);
  try {
    const a = leerDoc(`anuncios/${anuncioId}`);
    if (!a) throw new Error('Ese anuncio no existe.');
    const publicado = a.publicado || {};
    const momento = ahora();
    const plan = planificar(a, destinos(), momento);
    if (!plan.publicar) return Object.assign({}, publicado, { _aviso: 'No se publica ahora: ' + plan.motivo });
    // redes pedidas que no están configuradas: error visible y definitivo (el PC puede usar su respaldo)
    plan.faltantes.forEach((base) => {
      if (Object.keys(publicado).some((k) => baseRed(k) === base)) return;
      const r = { ok: false, agotado: true, sin_config: true, intentos: 0, fecha_error: momento.toISOString(),
        error: `${base}: falta configurarla en Propiedades del script (ver LEEME.md)` };
      r.ultimo_error = r.error;
      publicado[base] = r; guardarResultado(anuncioId, base, r);
    });
    // ruta "navegador": aquí no se publica; queda a disposición del bot del PC (cola_navegador_*)
    plan.delegadas.forEach((base) => {
      const previo = publicado[base];
      if (!faltaDelegar(previo)) return;
      const r = { ok: false, delegado: 'navegador', en_curso: false, intentos: 0, agotado: false, fecha_delegado: momento.toISOString() };
      if (previo && (previo.error || previo.ultimo_error)) r.ultimo_error = previo.error || previo.ultimo_error;
      publicado[base] = r; guardarResultado(anuncioId, base, r);
    });
    plan.redes.forEach(([red, fn]) => {
      const previo = previoDe(Object.assign({}, a, { publicado }), red);
      const que = decidir(previo, ahora());
      if (que === 'desconocido') {
        const r = Object.assign({}, previo, { en_curso: '', agotado: true, desconocido: true,
          error: 'Se cortó mientras publicaba: no se sabe si salió. Revisa la red y pulsa «Reintentar» solo si no está.' });
        r.ultimo_error = r.error;
        publicado[red] = r; guardarResultado(anuncioId, red, r); return;
      }
      if (que !== 'publicar') return;
      if (Date.now() - inicio > limite) { publicado._aviso = 'Quedaron redes para la siguiente revisión (tiempo).'; return; }
      // marca «en curso» ANTES de llamar a la red: si el script muere a mitad, no se vuelve a publicar solo
      guardarResultado(anuncioId, red, Object.assign({}, previo, { en_curso: ahora().toISOString() }));
      let resultado;
      try {
        resultado = resultadoOk(previo, fn(a), ahora());
      } catch (err) {
        if (err && err.esperarHasta) {
          // tope de Reels en 24 h: espera sin gastar intentos
          resultado = Object.assign({}, previo, { ok: false, en_curso: '', error: String(err.message), ultimo_error: String(err.message), proximo_intento: err.esperarHasta, tope_reels: true });
        } else {
          resultado = resultadoError(previo, err, ahora());
        }
      }
      publicado[red] = resultado;
      guardarResultado(anuncioId, red, resultado);
    });
    if (!plan.redes.length && !plan.faltantes.length && !plan.delegadas.length) publicado._aviso = 'No hay redes configuradas todavía (Propiedades del script).';
    return publicado;
  } finally {
    lock.releaseLock();
  }
}

/** Anuncios con ese estado (Firestore runQuery): [{ id, a }]. */
function consultarAnuncios(estado, coleccion = 'anuncios') {
  const r = UrlFetchApp.fetch(`${FIRESTORE}:runQuery`, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}`, 'x-goog-user-project': PROYECTO },
    payload: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: coleccion }],
      where: { fieldFilter: { field: { fieldPath: 'estado' }, op: 'EQUAL', value: { stringValue: estado } } },
    } }),
  });
  if (r.getResponseCode() >= 300) throw new Error(r.getContentText().slice(0, 300));
  return JSON.parse(r.getContentText()).filter((x) => x.document).map((x) => ({ id: x.document.name.split('/').pop(), a: deFs(x.document) }));
}

/** Disparador cada 5 minutos: publica lo aprobado que ya venció y reintenta los errores (hasta 3 veces por red). */
function revisar() {
  const inicio = Date.now();
  const momento = ahora(); // fechas y horas se filtran aquí para no necesitar un índice compuesto
  const hechos = [];
  consultarAnuncios('aprobada').forEach(({ id, a }) => {
    if (!vencido(a, momento)) return;
    const plan = planificar(a, destinos(), momento);
    const pendiente = plan.redes.some(([red]) => ['publicar', 'desconocido'].indexOf(decidir(previoDe(a, red), momento)) >= 0)
      || plan.delegadas.some((b) => faltaDelegar((a.publicado || {})[b]))
      || (Array.isArray(a.redes) && a.redes.some((b) => !Object.keys(a.publicado || {}).some((k) => baseRed(k) === b)));
    if (!pendiente) return;
    const restante = TIEMPO_MAX_MS - (Date.now() - inicio);
    if (restante <= 0) return;
    try { publicarAnuncio(id, { limiteMs: restante }); hechos.push(id); } catch (e) { console.error(id, e); }
  });
  try { cerrarEncuestasVencidas(momento); } catch (e) { console.error('encuestas', e); }
  return hechos;
}

/* ------------------------------------------------------------------ cola del PC (acciones cola_*) */
const ID_COLA = /^[\w-]{1,80}$/;
const ID_ANUNCIO = /^[\w-]{1,120}$/;
function idAnuncioCola(cuerpo, persona) {
  // el PC solo toca anuncios «pc-<id>»; una cuenta admin puede pasar «anuncioId» de cualquier anuncio
  if (!persona.esPc && cuerpo.anuncioId) return String(cuerpo.anuncioId);
  if (!ID_COLA.test(String(cuerpo.id || ''))) throw new Error('Id de la cola no válido.');
  return 'pc-' + cuerpo.id;
}
function normalizarRedes(redes) {
  const lista = (Array.isArray(redes) ? redes : []).map(String).filter((r) => REDES_COLA.indexOf(r) >= 0);
  if (!lista.length) throw new Error('Elige al menos una red: facebook, instagram o telegram.');
  return lista.filter((r, i) => lista.indexOf(r) === i);
}
function normalizarRutas(rutas) {
  const fb = String((rutas && rutas.facebook) || 'api');
  if (RUTAS_FACEBOOK.indexOf(fb) < 0) throw new Error('rutas.facebook debe ser "api" o "navegador".');
  return { facebook: fb };
}

function atenderCola(cuerpo) {
  const persona = autorizarCola(cuerpo);
  const accion = cuerpo.accion;
  if (accion === 'cola_probar') return { ok: true, version: VERSION, hora: isoBogota(ahora()), redes: redesConfiguradas(), meta: cuerpo.verificar_meta ? probarMeta() : undefined };
  if (accion === 'cola_estado') {
    const ids = (Array.isArray(cuerpo.ids) ? cuerpo.ids : []).slice(0, 50);
    const out = {};
    ids.forEach((id) => {
      if (!ID_COLA.test(String(id))) return;
      const a = leerDoc(`anuncios/pc-${id}`);
      out[id] = a ? estadoCola(a) : { existe: false };
    });
    return { ok: true, hora: isoBogota(ahora()), anuncios: out };
  }
  if (accion.indexOf('cola_navegador_') === 0) return atenderNavegador(cuerpo, persona);
  const anuncioId = idAnuncioCola(cuerpo, persona);
  if (accion === 'cola_encolar') return Object.assign({ ok: true }, encolar(anuncioId, cuerpo, persona));
  const a = leerDoc(`anuncios/${anuncioId}`);
  if (!a) throw new Error('Ese anuncio no está en la nube.');
  if (accion === 'cola_cancelar') {
    guardarCampos(anuncioId, { estado: 'cancelada', actualizada: ahora().toISOString() });
    return { ok: true, estado: estadoCola(Object.assign(a, { estado: 'cancelada' })) };
  }
  if (accion === 'cola_reintentar') {
    const base = cuerpo.red ? String(cuerpo.red) : '';
    Object.keys(a.publicado || {}).forEach((k) => {
      const r = a.publicado[k] || {};
      if (k.charAt(0) === '_' || r.ok || (base && baseRed(k) !== base)) return;
      // vuelve a 0 intentos; el último error queda guardado para verlo (si la ruta es "navegador" se vuelve a delegar)
      const nuevo = { ok: false, intentos: 0, agotado: false, ultimo_error: r.error || r.ultimo_error || '', reintento: ahora().toISOString() };
      guardarResultado(anuncioId, k, nuevo);
      a.publicado[k] = nuevo;
    });
    const publicado = a.estado === 'aprobada' && vencido(a, ahora()) ? publicarAnuncio(anuncioId) : a.publicado;
    return { ok: true, estado: estadoCola(Object.assign(a, { publicado })) };
  }
  if (accion === 'cola_publicar_ya') {
    if (a.estado !== 'aprobada') throw new Error('El anuncio no está aprobado (¿cancelado?).');
    const cuando = isoBogota(ahora());
    guardarCampos(anuncioId, { publicar_en: cuando, actualizada: ahora().toISOString() });
    const publicado = publicarAnuncio(anuncioId);
    return { ok: true, estado: estadoCola(Object.assign(a, { publicar_en: cuando, publicado })) };
  }
  throw new Error('Acción de cola desconocida.');
}

/* ---- Facebook por navegador (bot de Business Suite del PC). La clave del PC solo toca «publicado.facebook» de
 *      anuncios delegados (rutas.facebook = "navegador"), de cualquier origen (publicador o cola).
 *   cola_navegador_pendientes → { pendientes: [{ anuncioId, titulo, texto, enlace, imagen, imagen_enlace, video, ... }] }
 *   cola_navegador_tomar { anuncioId, forzar? } → marca en_curso (otro PC no lo toma). «cortado» exige forzar:true.
 *   cola_navegador_resultado { anuncioId, ok, url?, id?, error? } → guarda el resultado (error: reintento como la API). */
function itemNavegador(id, a, estado) {
  const r = (a.publicado || {}).facebook || {};
  const img = (k) => (a.imagenes && a.imagenes[k] && a.imagenes[k].url) || '';
  let vid = idVideo(a), errorVideo = '';
  if (!vid && relVideo(a)) { try { vid = archivoVideo(a).getId(); } catch (e) { errorVideo = String(e.message || e); } }
  return {
    anuncioId: id, estado, titulo: a.titulo || '', texto: a.texto || '', enlace: enlaceDe(a),
    imagen: img('post'), imagen_enlace: img('enlace'), historia: img('historia'),
    video: vid ? urlDescarga(vid) : '', video_id: vid, video_rel: relVideo(a), error_video: errorVideo, publicar_en: a.publicar_en || '', fecha: a.fecha || '',
    intentos: r.intentos || 0, ultimo_error: r.error || r.ultimo_error || '', proximo_intento: r.proximo_intento || '',
  };
}
function atenderNavegador(cuerpo, persona) {
  const accion = cuerpo.accion, momento = ahora();
  if (accion === 'cola_navegador_pendientes') {
    const pendientes = [];
    consultarAnuncios('aprobada').forEach(({ id, a }) => {
      if (rutaFacebook(a) !== 'navegador' || !vencido(a, momento)) return;
      const est = estadoNavegador((a.publicado || {}).facebook, momento);
      if (est === 'pendiente' || est === 'cortado' || (cuerpo.todos && est !== 'no_delegado')) pendientes.push(itemNavegador(id, a, est));
    });
    return { ok: true, hora: isoBogota(momento), pendientes };
  }
  const anuncioId = String(cuerpo.anuncioId || '');
  if (!ID_ANUNCIO.test(anuncioId)) throw new Error('Id de anuncio no válido.');
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const a = leerDoc(`anuncios/${anuncioId}`);
    const previo = a && (a.publicado || {}).facebook;
    if (!a || !previo || !previo.delegado || rutaFacebook(a) !== 'navegador') throw new Error('Ese anuncio no tiene Facebook delegado al navegador.');
    const est = estadoNavegador(previo, momento);
    if (accion === 'cola_navegador_tomar') {
      if (a.estado !== 'aprobada') throw new Error('El anuncio ya no está aprobado (¿cancelado?).');
      if (est === 'cortado' && !cuerpo.forzar) throw new Error('El PC lo tomó y no respondió: revisa Facebook y usa forzar:true solo si no salió.');
      if (est !== 'pendiente' && est !== 'cortado') throw new Error(`No se puede tomar: está «${est}».`);
      const r = Object.assign({}, previo, { en_curso: momento.toISOString(), tomado_por: persona.nombre });
      guardarResultado(anuncioId, 'facebook', r);
      return { ok: true, item: itemNavegador(anuncioId, a, 'tomado') };
    }
    if (accion === 'cola_navegador_resultado') {
      if (est === 'listo') throw new Error('Ya estaba publicado.');
      let r;
      if (cuerpo.ok) {
        r = Object.assign(resultadoOk(previo, cuerpo.id || cuerpo.url || '', momento), { delegado: 'navegador', en_curso: false, url: String(cuerpo.url || '').slice(0, 500) });
      } else {
        r = Object.assign(resultadoError(previo, cuerpo.error || 'El navegador no pudo publicar (sin detalle).', momento), { delegado: 'navegador', en_curso: false });
      }
      guardarResultado(anuncioId, 'facebook', r);
      return { ok: true, facebook: r };
    }
  } finally {
    lock.releaseLock();
  }
  throw new Error('Acción de cola desconocida.');
}

/** Crea o actualiza el anuncio «pc-<id>»: imagen a Drive (solo si cambió), texto, redes, ruta de Facebook, video y hora.
 *  Nunca borra «publicado». */
function encolar(anuncioId, cuerpo, persona) {
  const redes = normalizarRedes(cuerpo.redes);
  const t = aFecha(cuerpo.publicar_en);
  if (!t) throw new Error('Fecha y hora de publicación no válidas.');
  const previo = leerDoc(`anuncios/${anuncioId}`);
  const img = cuerpo.imagen || {};
  const campos = {
    id: anuncioId, estado: 'aprobada', origen: persona.esPc ? 'pc' : 'admin', cola_id: String(cuerpo.id || ''),
    titulo: String(cuerpo.titulo || '').slice(0, 200), texto: String(cuerpo.texto || '').slice(0, 6000),
    redes, publicar_en: isoBogota(t), actualizada: ahora().toISOString(), aprobada: (previo && previo.aprobada) || ahora().toISOString(),
  };
  if (cuerpo.rutas !== undefined) campos.rutas = normalizarRutas(cuerpo.rutas);
  if (cuerpo.enlace !== undefined) campos.enlace = String(cuerpo.enlace || '').slice(0, 500);
  if (cuerpo.video !== undefined) {
    campos.video = String(cuerpo.video || '');
    if (campos.video) archivoVideo({ video: campos.video }); // valida: en la carpeta y MP4
  }
  if (cuerpo.video_rel !== undefined) {
    // ruta dentro de la carpeta del podcast (drive_video.json → drive_rel del Estudio TikTok)
    campos.video_rel = String(cuerpo.video_rel || '').slice(0, 500);
    if (campos.video_rel) archivoVideo({ video_rel: campos.video_rel }); // valida: existe y es MP4
  }
  if (!previo) { campos.creada = ahora().toISOString(); campos.publicado = {}; }
  const hash = String(img.hash || '');
  if (!previo || !previo.imagenes || !previo.imagenes.post || !hash || previo.imagen_hash !== hash) {
    // PNG se acepta; para Instagram se hace una copia JPEG al publicar (jpegParaInstagram)
    if (!/^image\/(jpeg|png)$/.test(img.mime || '')) throw new Error('Falta la imagen (JPG o PNG).');
    const bytes = Utilities.base64Decode(img.datos || '');
    if (!bytes.length || bytes.length > MAX_BYTES) throw new Error('La imagen pesa demasiado (máximo 6 MB).');
    const reemplaza = previo && previo.imagenes && previo.imagenes.post && previo.imagenes.post.id;
    const ext = img.mime === 'image/png' ? 'png' : 'jpg';
    campos.imagenes = { post: guardarImagen('Cola', bytes, img.mime, `${anuncioId}.${ext}`, `Cola de publicaciones (${persona.nombre})`, reemplaza) };
    campos.imagen_hash = hash;
  }
  guardarCampos(anuncioId, campos);
  let a = Object.assign({}, previo || {}, campos);
  if (cuerpo.publicar_ya && vencido(a, ahora())) a.publicado = publicarAnuncio(anuncioId);
  return { anuncio: anuncioId, imagen_subida: !!campos.imagenes, estado: estadoCola(a) };
}

function estadoCola(a) {
  const redes = Array.isArray(a.redes) && a.redes.length ? a.redes : REDES_COLA;
  const porRed = {};
  redes.forEach((b) => { porRed[b] = resumenRed(a, b); });
  return { existe: true, estado: a.estado, publicar_en: a.publicar_en || '', rutas: { facebook: rutaFacebook(a) }, video: tieneVideo(a), redes: porRed, aviso: (a.publicado || {})._aviso || '' };
}

function redesConfiguradas() {
  return {
    facebook: !!(prop('META_PAGE_TOKEN') && prop('FB_PAGE_ID')),
    instagram: !!(prop('META_PAGE_TOKEN') && prop('IG_USER_ID')),
    instagram_historia: !!(prop('META_PAGE_TOKEN') && prop('IG_USER_ID')) && prop('IG_HISTORIA', '1') !== '0',
    telegram: !!(prop('TELEGRAM_BOT_TOKEN') && prop('TELEGRAM_CHATS')),
  };
}

/** Solo LEE de Meta (no publica): comprueba que el token sea de la Página correcta y vea la cuenta de Instagram. */
function probarMeta() {
  const out = {};
  const token = prop('META_PAGE_TOKEN');
  if (!token) return { error: 'Falta META_PAGE_TOKEN' };
  try {
    const yo = pedir(`${graph()}/me?fields=id,name&access_token=${encodeURIComponent(token)}`);
    out.facebook = { ok: !prop('FB_PAGE_ID') || String(yo.id) === prop('FB_PAGE_ID'), id: yo.id, nombre: yo.name };
    if (!out.facebook.ok) out.facebook.error = `El token es de «${yo.name}» (${yo.id}), no de FB_PAGE_ID=${prop('FB_PAGE_ID')}. ¿Es un token de USUARIO en vez del de la PÁGINA?`;
  } catch (e) { out.facebook = { ok: false, error: String(e.message || e) }; }
  if (prop('IG_USER_ID')) {
    try {
      const ig = pedir(`${graph()}/${prop('IG_USER_ID')}?fields=id,username&access_token=${encodeURIComponent(token)}`);
      out.instagram = { ok: true, id: ig.id, usuario: ig.username };
    } catch (e) { out.instagram = { ok: false, error: String(e.message || e) }; }
  }
  return out;
}

/* ------------------------------------------------------------------ encuestas de Telegram (acciones encuesta_*) */
// Las pide el PC (marca/tools/encuestas.py) con la clave CLAVE_COLA, o una cuenta de administración.
// Documento Firestore «encuestas/<id>»: pregunta, opciones, anonima, cierra, estado (abierta | cerrada), creada,
// chats: { <chat>: { ok, message_id, en_curso, error, votos, total, cerrada } }, votos (suma por opción), total.
// Telegram no deja leer los votos de una encuesta abierta sin recibir los updates del bot (getUpdates o webhook,
// que ya usa el puente): por eso los votos llegan al cerrarla (stopPoll los devuelve). «cierra» lo cumple revisar().
const TG_PREGUNTA_MAX = 300, TG_OPCION_MAX = 100, TG_OPCIONES_MIN = 2, TG_OPCIONES_MAX = 10;
const tgUrl = (metodo) => `https://api.telegram.org/bot${prop('TELEGRAM_BOT_TOKEN')}/${metodo}`;

function chatsTelegram() {
  const chats = prop('TELEGRAM_CHATS').split(',').map((c) => c.trim()).filter(String);
  if (!prop('TELEGRAM_BOT_TOKEN') || !chats.length) {
    throw new Error('Telegram no está configurado en el script: faltan TELEGRAM_BOT_TOKEN y/o TELEGRAM_CHATS en Propiedades del script.');
  }
  return chats;
}

/** Revisa los límites de Telegram: pregunta 1–300 caracteres, 2–10 opciones de 1–100 caracteres, sin repetir. */
function validarEncuesta(cuerpo) {
  const pregunta = String(cuerpo.pregunta || '').trim();
  if (!pregunta) throw new Error('Falta la pregunta de la encuesta.');
  if (pregunta.length > TG_PREGUNTA_MAX) throw new Error(`La pregunta tiene ${pregunta.length} caracteres; Telegram acepta hasta ${TG_PREGUNTA_MAX}.`);
  const opciones = (Array.isArray(cuerpo.opciones) ? cuerpo.opciones : []).map((o) => String(o || '').trim()).filter(String);
  if (opciones.length < TG_OPCIONES_MIN || opciones.length > TG_OPCIONES_MAX) {
    throw new Error(`Telegram pide entre ${TG_OPCIONES_MIN} y ${TG_OPCIONES_MAX} opciones (llegaron ${opciones.length}).`);
  }
  opciones.forEach((o, i) => { if (o.length > TG_OPCION_MAX) throw new Error(`La opción ${i + 1} tiene ${o.length} caracteres; Telegram acepta hasta ${TG_OPCION_MAX}.`); });
  if (opciones.some((o, i) => opciones.indexOf(o) !== i)) throw new Error('Hay opciones repetidas.');
  let cierra = '';
  if (cuerpo.cierra) {
    const f = aFecha(cuerpo.cierra);
    if (!f) throw new Error('«cierra» no es una fecha válida (usa AAAA-MM-DDTHH:MM, hora de Bogotá).');
    cierra = isoBogota(f);
  }
  return { pregunta, opciones, anonima: cuerpo.anonima !== false, cierra };
}

/** Escribe solo los campos de primer nivel indicados de «encuestas/<id>» (lo crea si no existe). */
function guardarEncuesta(id, campos) {
  const mascara = Object.keys(campos).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  const fields = {}; Object.keys(campos).forEach((k) => { fields[k] = aValor(campos[k]); });
  fs(`encuestas/${id}?${mascara}`, { method: 'patch', payload: JSON.stringify({ fields }) });
}

function sumarVotos(n, chats) {
  const votos = Array(n).fill(0);
  Object.keys(chats || {}).forEach((k) => (chats[k].votos || []).forEach((x, i) => { if (i < n) votos[i] += Number(x) || 0; }));
  return votos;
}

function resumenEncuesta(id, e) {
  const chats = {};
  Object.keys(e.chats || {}).forEach((k) => {
    const c = e.chats[k] || {};
    chats[k] = { ok: !!c.ok, message_id: c.message_id || null, cerrada: c.cerrada || '', votos: c.votos || null, error: c.error || '' };
  });
  return { id, pregunta: e.pregunta, opciones: e.opciones || [], anonima: e.anonima !== false, estado: e.estado || 'abierta', cierra: e.cierra || '',
    creada: e.creada || '', cerrada_en: e.cerrada_en || '', votos: e.votos || sumarVotos((e.opciones || []).length, e.chats), total: e.total || 0, chats };
}

/** sendPoll a cada chat de TELEGRAM_CHATS. Nunca manda dos veces al mismo chat (repetir la acción solo completa los que fallaron). */
function crearEncuestaTelegram(id, cuerpo) {
  const datos = validarEncuesta(cuerpo);
  const chats = chatsTelegram();
  const previa = leerDoc(`encuestas/${id}`);
  const chatsPrevios = (previa && previa.chats) || {};
  if (previa && previa.estado === 'cerrada') throw new Error('Esa encuesta ya se cerró; crea otra con un id nuevo.');
  const yaSalio = Object.keys(chatsPrevios).some((k) => chatsPrevios[k].message_id || chatsPrevios[k].en_curso);
  if (previa && yaSalio && (previa.pregunta !== datos.pregunta || JSON.stringify(previa.opciones) !== JSON.stringify(datos.opciones))) {
    throw new Error('Esa encuesta ya salió en Telegram con otra pregunta u opciones; usa un id nuevo.');
  }
  const porChat = Object.assign({}, chatsPrevios);
  guardarEncuesta(id, Object.assign({}, datos, { estado: 'abierta', creada: (previa && previa.creada) || isoBogota(ahora()), chats: porChat }));
  chats.forEach((chat) => {
    const c = porChat[chat] || {};
    if (c.message_id) return;
    if (c.en_curso) {   // se cortó entre el envío y la respuesta: no se repite, una persona mira el chat
      porChat[chat] = Object.assign({}, c, { ok: false, error: 'desconocido: el envío se cortó; mira el chat antes de repetir (borra la encuesta de la nube para reenviar).' });
      return;
    }
    porChat[chat] = { en_curso: isoBogota(ahora()) };
    guardarEncuesta(id, { chats: porChat });
    try {
      const r = pedir(tgUrl('sendPoll'), {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({ chat_id: chat, question: datos.pregunta, options: datos.opciones.map((t) => ({ text: t })), is_anonymous: datos.anonima }),
      });
      porChat[chat] = { ok: true, message_id: r.result.message_id, poll_id: (r.result.poll && r.result.poll.id) || '', fecha: isoBogota(ahora()) };
    } catch (err) {
      porChat[chat] = { ok: false, error: String(err.message || err).slice(0, 300), fecha: isoBogota(ahora()) };
    }
    guardarEncuesta(id, { chats: porChat });
  });
  const e = leerDoc(`encuestas/${id}`);
  if (!chats.some((chat) => porChat[chat].ok)) {
    throw new Error('Telegram no aceptó la encuesta: ' + chats.map((chat) => `${chat}: ${porChat[chat].error}`).join(' · '));
  }
  return resumenEncuesta(id, e);
}

/** stopPoll en cada chat donde salió: guarda los votos por chat y la suma por opción. */
function cerrarEncuestaTelegram(id, e) {
  const porChat = Object.assign({}, e.chats || {});
  Object.keys(porChat).forEach((chat) => {
    const c = Object.assign({}, porChat[chat]);
    if (!c.message_id || c.cerrada) return;
    try {
      const r = pedir(tgUrl('stopPoll'), { method: 'post', contentType: 'application/json', payload: JSON.stringify({ chat_id: chat, message_id: Number(c.message_id) }) });
      c.votos = (r.result.options || []).map((o) => Number(o.voter_count) || 0);
      c.total = Number(r.result.total_voter_count) || c.votos.reduce((a, b) => a + b, 0);
      c.cerrada = isoBogota(ahora());
      delete c.error;
    } catch (err) {
      const m = String(err.message || err);
      if (/already (been )?closed/i.test(m)) {   // la cerraron a mano en Telegram: el bot ya no puede leer los votos
        c.cerrada = isoBogota(ahora());
        c.error = 'La encuesta ya estaba cerrada en Telegram; anota esos votos a mano en el PC.';
      } else c.error = m.slice(0, 300);
    }
    porChat[chat] = c;
  });
  const votos = sumarVotos((e.opciones || []).length, porChat);
  const todas = Object.keys(porChat).every((k) => !porChat[k].message_id || porChat[k].cerrada);
  const campos = { chats: porChat, votos, total: votos.reduce((a, b) => a + b, 0), estado: todas ? 'cerrada' : 'abierta' };
  if (todas) campos.cerrada_en = isoBogota(ahora());
  guardarEncuesta(id, campos);
  return resumenEncuesta(id, Object.assign({}, e, campos));
}

function atenderEncuesta(cuerpo) {
  autorizarCola(cuerpo);
  const id = String(cuerpo.id || '');
  if (!ID_COLA.test(id)) throw new Error('Id de encuesta no válido.');
  const accion = cuerpo.accion;
  if (['encuesta_crear', 'encuesta_cerrar', 'encuesta_estado'].indexOf(accion) < 0) throw new Error('Acción de encuesta desconocida.');
  if (accion === 'encuesta_estado') {
    const e = leerDoc(`encuestas/${id}`);
    if (!e) throw new Error('Esa encuesta no está en la nube.');
    return { ok: true, configurado: redesConfiguradas().telegram, encuesta: resumenEncuesta(id, e) };
  }
  const lock = LockService.getScriptLock(); // el disparador también cierra encuestas: una cosa a la vez
  lock.waitLock(30000);
  try {
    if (accion === 'encuesta_crear') return { ok: true, encuesta: crearEncuestaTelegram(id, cuerpo) };
    const e = leerDoc(`encuestas/${id}`);
    if (!e) throw new Error('Esa encuesta no está en la nube.');
    if (e.estado === 'cerrada') return { ok: true, encuesta: resumenEncuesta(id, e) };
    chatsTelegram();
    return { ok: true, encuesta: cerrarEncuestaTelegram(id, e) };
  } finally {
    lock.releaseLock();
  }
}

/** Desde revisar(): cierra las encuestas abiertas cuyo «cierra» ya pasó. */
function cerrarEncuestasVencidas(momento) {
  if (!redesConfiguradas().telegram) return [];
  const hechas = [];
  consultarAnuncios('abierta', 'encuestas').forEach(({ id, a }) => {
    const f = aFecha(a.cierra);
    if (!f || f.getTime() > momento.getTime()) return;
    const lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try { cerrarEncuestaTelegram(id, a); hechas.push(id); } catch (e) { console.error('encuesta ' + id, e); } finally { lock.releaseLock(); }
  });
  return hechas;
}

/* ------------------------------------------------------------------ funciones para ejecutar a mano en el editor */
/** Ejecútalo una vez a mano desde el editor: crea la carpeta, pide los permisos y programa la revisión cada 5 minutos. */
function instalar() {
  const c = carpeta();
  ScriptApp.getProjectTriggers().filter((t) => t.getHandlerFunction() === 'revisar').forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('revisar').timeBased().everyMinutes(5).create();
  fs('usuarios?pageSize=1'); // comprueba el acceso a Firestore
  console.log(`Listo. Carpeta: ${c.getUrl()} · revisión cada 5 minutos.`);
}

/** Crea la clave de la cola (si no existe) y la muestra en el registro para copiarla en Publicaciones del PC. */
function crearClaveCola() {
  const props = PropertiesService.getScriptProperties();
  let clave = props.getProperty('CLAVE_COLA');
  if (!clave || clave.length < 20) {
    clave = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props.setProperty('CLAVE_COLA', clave);
  }
  console.log('CLAVE_COLA (cópiala en Publicaciones → Cola → Ajustes; no la compartas): ' + clave);
}

/** Revisa la configuración SIN publicar nada: qué redes están listas y si el token de Meta es el de la Página. */
function diagnostico() {
  console.log('Redes configuradas: ' + JSON.stringify(redesConfiguradas()));
  console.log('CLAVE_COLA: ' + (prop('CLAVE_COLA').length >= 20 ? 'configurada' : 'FALTA (ejecuta crearClaveCola)'));
  console.log('Disparador revisar: ' + (ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === 'revisar') ? 'activo' : 'FALTA (ejecuta instalar)'));
  console.log('Graph API: ' + prop('GRAPH_VERSION', GRAPH_VERSION_DEF) + ' (la más reciente es v27.0) · Reels de Facebook en 24 h: '
    + reelsRecientes('facebook', ahora()).length + '/' + LIMITE_REELS_24H);
  console.log('Carpeta del podcast (video_rel): ' + (prop('CARPETA_PODCAST_ID') || 'sin CARPETA_PODCAST_ID: se busca por nombre al usarla'));
  if (prop('META_PAGE_TOKEN')) console.log('Meta: ' + JSON.stringify(probarMeta()));
}
