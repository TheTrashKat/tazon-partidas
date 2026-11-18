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
 *    (acciones cola_*). Esos anuncios se llaman «pc-<id de la cola>» y la clave solo puede tocar esos.
 *
 * Quién puede llamar:
 *  - personas con sesión en la plataforma: se verifica el token de Firebase y el perfil en Firestore
 *    (GMs suben portadas; solo admins suben piezas, publican y usan las acciones cola_*);
 *  - el PC (trabajador de la cola): con la clave CLAVE_COLA de Propiedades del script, solo acciones cola_*.
 *
 * Errores visibles: cada red guarda en «publicado.<red>»: ok, id, fecha, intentos, error, agotado, proximo_intento.
 * Máximo 3 intentos (10 y 30 minutos entre ellos); un error de token o permisos se marca agotado de una vez.
 * Antes de llamar a una red se marca «en_curso»: si el script se corta a mitad, NO se reintenta solo
 * (queda «desconocido» para que una persona mire la red y pulse reintentar): así nunca sale dos veces.
 *
 * Instalación: ver apps-script/LEEME.md. Las claves de las redes van en Propiedades del script, nunca en el código:
 *   TELEGRAM_BOT_TOKEN, TELEGRAM_CHATS (separados por coma), META_PAGE_TOKEN, FB_PAGE_ID, IG_USER_ID,
 *   IG_HISTORIA (0 para no publicar la historia), GRAPH_VERSION (por defecto v25.0), CARPETA_ID (opcional),
 *   CLAVE_COLA (la crea la función crearClaveCola; va también en Publicaciones del PC → Ajustes de la cola).
 */

const PROYECTO = 'tazon-para-dos';
const FIREBASE_KEY = 'AIzaSyBDE5_lvYBKD8MYAXAimF7QF_SH5QxH36E'; // pública, igual que en la web
const FIRESTORE = `https://firestore.googleapis.com/v1/projects/${PROYECTO}/databases/(default)/documents`;
const CARPETA_NOMBRE = 'Tazón para Dos · Mesas';
const TIPOS = { portada: 'Portadas', post: 'Anuncios', historia: 'Anuncios' };
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_INTENTOS = 3;
const ESPERA_MIN = [0, 10, 30];          // minutos de espera después del 1.º y del 2.º fallo
const EN_CURSO_MAX_MIN = 15;             // una publicación «en curso» más vieja que esto quedó cortada
const TIEMPO_MAX_MS = 4.5 * 60 * 1000;   // Apps Script corta a los 6 min: no empezar redes nuevas después de esto
const ZONA = 'America/Bogota';           // Colombia no tiene horario de verano: siempre UTC-5
const DESFASE = '-05:00';
const REDES_COLA = ['facebook', 'instagram', 'telegram'];
const VERSION = 'cola-2026-11';
const prop = (k, d = '') => PropertiesService.getScriptProperties().getProperty(k) || d;
/** La hora actual (en las pruebas se reemplaza para simular el paso del tiempo). */
function ahora() { return new Date(); }

/* ------------------------------------------------------------------ web */
function doPost(e) {
  try {
    const cuerpo = JSON.parse(e.postData.contents);
    if (String(cuerpo.accion || '').indexOf('cola_') === 0) return json(atenderCola(cuerpo));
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
const urlPublica = (id) => `https://lh3.googleusercontent.com/d/${id}`;

function guardarImagen(subcarpetaNombre, bytes, mime, nombre, descripcion, reemplaza) {
  const archivo = subcarpeta(subcarpetaNombre).createFile(Utilities.newBlob(bytes, mime, nombre));
  archivo.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  archivo.setDescription(descripcion);
  // Una pieza nueva reemplaza la anterior del mismo anuncio: la vieja va a la papelera (se puede recuperar 30 días).
  if (reemplaza) { try { const v = DriveApp.getFileById(reemplaza); if (dentroDeCarpeta(v)) v.setTrashed(true); } catch (e) { /* ya no existe */ } }
  return { id: archivo.getId(), url: urlPublica(archivo.getId()) };
}

function subir(persona, { tipo, nombre, mime, datos, reemplaza }) {
  if (!TIPOS[tipo]) throw new Error('Tipo de imagen desconocido.');
  if (tipo === 'portada' ? !(persona.esGm || persona.esAdmin) : !persona.esAdmin) throw new Error('No tienes permiso para subir esta imagen.');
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
const graph = () => `https://graph.facebook.com/${prop('GRAPH_VERSION', 'v25.0')}`;

function telegram(a, chat) {
  const r = pedir(`https://api.telegram.org/bot${prop('TELEGRAM_BOT_TOKEN')}/sendPhoto`, {
    method: 'post', payload: { chat_id: chat, caption: (a.texto || '').slice(0, 1024), photo: imagenBlob(a, 'post') },
  });
  return String(r.result.message_id);
}
function facebook(a) {
  const r = pedir(`${graph()}/${prop('FB_PAGE_ID')}/photos`, {
    method: 'post', payload: { message: a.texto || '', access_token: prop('META_PAGE_TOKEN'), source: imagenBlob(a, 'post') },
  });
  return r.post_id || r.id;
}
function instagram(a, historia) {
  // Instagram descarga la imagen desde una URL pública: la de Drive (archivo compartido con el enlace). Debe ser JPG.
  const datos = { image_url: a.imagenes[historia ? 'historia' : 'post'].url, access_token: prop('META_PAGE_TOKEN') };
  if (historia) datos.media_type = 'STORIES'; else datos.caption = (a.texto || '').slice(0, 2200);
  const contenedor = pedir(`${graph()}/${prop('IG_USER_ID')}/media`, { method: 'post', payload: datos }).id;
  for (let i = 0; i < 24; i++) {
    const e = pedir(`${graph()}/${contenedor}?fields=status_code&access_token=${encodeURIComponent(prop('META_PAGE_TOKEN'))}`);
    if (e.status_code === 'FINISHED') break;
    if (e.status_code === 'ERROR' || e.status_code === 'EXPIRED') throw new Error(`Instagram no pudo procesar la imagen (${e.status_code})`);
    Utilities.sleep(5000);
  }
  return pedir(`${graph()}/${prop('IG_USER_ID')}/media_publish`, { method: 'post', payload: { creation_id: contenedor, access_token: prop('META_PAGE_TOKEN') } }).id;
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

/** Qué hacer con un anuncio: redes a intentar (de las configuradas) y redes pedidas que no están configuradas. */
function planificar(a, disponibles, momento) {
  if (a.estado !== 'aprobada') return { publicar: false, motivo: 'estado ' + (a.estado || '?'), redes: [], faltantes: [] };
  if (!vencido(a, momento)) {
    const pasado = a.fecha && String(a.fecha) < fechaBogota(momento);
    return { publicar: false, motivo: pasado ? 'el evento ya pasó' : 'programado para ' + a.publicar_en, redes: [], faltantes: [] };
  }
  const pedidas = Array.isArray(a.redes) && a.redes.length ? a.redes.map(String) : null;
  const tieneHistoria = !!(a.imagenes && a.imagenes.historia && a.imagenes.historia.url);
  const redes = disponibles.filter(([red]) => (!pedidas || pedidas.indexOf(baseRed(red)) >= 0)
    && (red !== 'instagram_historia' || tieneHistoria));
  const faltantes = pedidas ? pedidas.filter((b) => !disponibles.some(([r]) => baseRed(r) === b)) : [];
  return { publicar: true, motivo: '', redes, faltantes };
}

const minutosEntre = (desdeIso, hasta) => { const t = aFecha(desdeIso); return t ? (hasta.getTime() - t.getTime()) / 60000 : Infinity; };

/** Qué hacer con UNA red según su último resultado: listo | agotado | en_curso | desconocido | esperar | publicar. */
function decidir(previo, momento) {
  previo = previo || {};
  if (previo.ok) return 'listo';
  if (previo.agotado || (previo.intentos || 0) >= MAX_INTENTOS) return 'agotado';
  if (previo.en_curso) return minutosEntre(previo.en_curso, momento) < EN_CURSO_MAX_MIN ? 'en_curso' : 'desconocido';
  if (previo.proximo_intento) { const t = aFecha(previo.proximo_intento); if (t && t.getTime() > momento.getTime()) return 'esperar'; }
  return 'publicar';
}

/** Errores que no se arreglan reintentando: token vencido o sin permisos, bot sin acceso al chat. */
function esPermanente(mensaje) {
  return /\(código (190|10|102|2\d\d)\)|OAuthException|Error validating access token|HTTP 401|HTTP 403|chat not found|bot was kicked|not enough rights/i
    .test(String(mensaje || ''));
}
function resultadoOk(previo, id, momento) {
  return { ok: true, id: String(id || ''), fecha: momento.toISOString(), intentos: ((previo || {}).intentos || 0) + 1 };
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
  if (!entradas.length) {
    if (a.estado === 'cancelada') return { estado: 'cancelado' };
    return { estado: vencido(a, ahora()) ? 'pendiente' : 'programado' };
  }
  const errores = entradas.filter(([, r]) => !r.ok && r.error).map(([k, r]) => `${k}: ${r.error}`);
  const ids = entradas.filter(([, r]) => r.ok).map(([k, r]) => `${k}=${r.id}`);
  let estado;
  if (entradas.every(([, r]) => r.ok)) estado = 'publicado';
  else if (entradas.every(([, r]) => r.ok || decidir(r, ahora()) === 'agotado' || r.desconocido)) estado = ids.length ? 'parcial' : 'fallido';
  else if (a.estado === 'cancelada') estado = ids.length ? 'parcial' : 'cancelado';
  else estado = 'pendiente';
  return {
    estado, ids, error: errores.join(' | ').slice(0, 600),
    intentos: Math.max.apply(null, entradas.map(([, r]) => r.intentos || 0)),
    sin_config: entradas.some(([, r]) => r.sin_config), desconocido: entradas.some(([, r]) => r.desconocido),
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
    plan.redes.forEach(([red, fn]) => {
      const previo = publicado[red] || {};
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
        resultado = resultadoError(previo, err, ahora());
      }
      publicado[red] = resultado;
      guardarResultado(anuncioId, red, resultado);
    });
    if (!plan.redes.length && !plan.faltantes.length) publicado._aviso = 'No hay redes configuradas todavía (Propiedades del script).';
    return publicado;
  } finally {
    lock.releaseLock();
  }
}

/** Disparador cada 5 minutos: publica lo aprobado que ya venció y reintenta los errores (hasta 3 veces por red). */
function revisar() {
  const inicio = Date.now();
  const r = UrlFetchApp.fetch(`${FIRESTORE}:runQuery`, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}`, 'x-goog-user-project': PROYECTO },
    payload: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'anuncios' }],
      where: { fieldFilter: { field: { fieldPath: 'estado' }, op: 'EQUAL', value: { stringValue: 'aprobada' } } },
    } }),
  });
  if (r.getResponseCode() >= 300) throw new Error(r.getContentText().slice(0, 300));
  const momento = ahora(); // fechas y horas se filtran aquí para no necesitar un índice compuesto
  const hechos = [];
  JSON.parse(r.getContentText()).filter((x) => x.document).forEach((x) => {
    const a = deFs(x.document);
    if (!vencido(a, momento)) return;
    const pendiente = planificar(a, destinos(), momento).redes.some(([red]) => ['publicar', 'desconocido'].indexOf(decidir((a.publicado || {})[red], momento)) >= 0)
      || (Array.isArray(a.redes) && a.redes.some((b) => !Object.keys(a.publicado || {}).some((k) => baseRed(k) === b)));
    if (!pendiente) return;
    const restante = TIEMPO_MAX_MS - (Date.now() - inicio);
    if (restante <= 0) return;
    const id = x.document.name.split('/').pop();
    try { publicarAnuncio(id, { limiteMs: restante }); hechos.push(id); } catch (e) { console.error(id, e); }
  });
  return hechos;
}

/* ------------------------------------------------------------------ cola del PC (acciones cola_*) */
const ID_COLA = /^[\w-]{1,80}$/;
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
      // vuelve a 0 intentos; el último error queda guardado para verlo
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

/** Crea o actualiza el anuncio «pc-<id>»: imagen a Drive (solo si cambió), texto, redes y hora. Nunca borra «publicado». */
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
  if (!previo) { campos.creada = ahora().toISOString(); campos.publicado = {}; }
  const hash = String(img.hash || '');
  if (!previo || !previo.imagenes || !previo.imagenes.post || !hash || previo.imagen_hash !== hash) {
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
  return { existe: true, estado: a.estado, publicar_en: a.publicar_en || '', redes: porRed, aviso: (a.publicado || {})._aviso || '' };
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
  if (prop('META_PAGE_TOKEN')) console.log('Meta: ' + JSON.stringify(probarMeta()));
}
