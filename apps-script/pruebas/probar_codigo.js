/* Pruebas locales de Codigo.gs (Node 18+, sin dependencias):   node apps-script/pruebas/probar_codigo.js
 *
 * Carga Codigo.gs en un contexto aislado con Apps Script SIMULADO: Firestore en memoria, Drive en memoria,
 * Graph API de Meta y Telegram falsos (cuentan llamadas, pueden fallar a pedido) y un reloj que se adelanta a mano.
 * No sale nada a internet: cualquier URL no simulada hace fallar la prueba. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const CODIGO = fs.readFileSync(path.join(__dirname, '..', 'Codigo.gs'), 'utf8');
const FS_RAIZ = 'https://firestore.googleapis.com/v1/projects/tazon-para-dos/databases/(default)/documents';

function crearMundo(propiedades) {
  const m = {
    props: Object.assign({}, propiedades),
    docs: {},                 // ruta -> fields (formato Firestore)
    archivos: {},             // id -> {nombre, papelera}
    llamadas: [],             // [red, url]
    envios: [],               // [url, opciones] de cada llamada a Meta / Telegram (para revisar qué se mandó)
    estadoFb: { video_status: 'ready', publishing_phase: { publish_status: 'published' } }, // GET /{video}?fields=status
    estadosIg: [],            // status_code que irá devolviendo el contenedor de Instagram (después: FINISHED)
    cuotaIg: 0,               // quota_usage de content_publishing_limit
    carpetasFaltan: [],       // nombres de carpeta que «no existen» en Drive
    fallos: {},               // red -> [mensajes de error para las próximas llamadas]
    reloj: Date.parse('2026-11-14T15:00:00Z'), // 10:00 en Bogotá
    sigId: 1,
    votosTg: {},              // chat -> votos por opción que devolverá stopPoll
  };
  const respuesta = (codigo, cuerpo) => ({ getResponseCode: () => codigo, getContentText: () => (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)) });

  function partirRuta(campo) { // publicado.`telegram:@x` -> ['publicado', 'telegram:@x']
    const out = []; let i = 0;
    while (i < campo.length) {
      if (campo[i] === '`') { const j = campo.indexOf('`', i + 1); out.push(campo.slice(i + 1, j)); i = j + 2; }
      else { const j = campo.indexOf('.', i); if (j < 0) { out.push(campo.slice(i)); break; } out.push(campo.slice(i, j)); i = j + 1; }
    }
    return out;
  }
  function firestore(url, op) {
    const metodo = (op.method || 'get').toLowerCase();
    if (url === FS_RAIZ + ':runQuery') {
      const q = JSON.parse(op.payload).structuredQuery;
      const col = q.from[0].collectionId, f = q.where.fieldFilter;
      const docs = Object.keys(m.docs).filter((r) => r.split('/')[0] === col && r.split('/').length === 2)
        .filter((r) => { const v = m.docs[r][f.field.fieldPath]; return v && v.stringValue === f.value.stringValue; })
        .map((r) => ({ document: { name: `${FS_RAIZ}/${r}`, fields: m.docs[r] } }));
      return respuesta(200, docs.length ? docs : [{ readTime: 'x' }]);
    }
    const [rutaCruda, consulta] = url.slice(FS_RAIZ.length + 1).split('?');
    const ruta = decodeURIComponent(rutaCruda);
    if (metodo === 'get') {
      if (/pageSize/.test(consulta || '')) return respuesta(200, {});
      return m.docs[ruta] ? respuesta(200, { name: ruta, fields: m.docs[ruta] }) : respuesta(404, { error: { code: 404 } });
    }
    if (metodo === 'patch') {
      const cuerpo = JSON.parse(op.payload).fields;
      const mascara = (consulta || '').split('&').filter((x) => x.startsWith('updateMask.fieldPaths=')).map((x) => decodeURIComponent(x.split('=')[1]));
      if (!mascara.length) { m.docs[ruta] = cuerpo; return respuesta(200, {}); }
      const doc = m.docs[ruta] || (m.docs[ruta] = {});
      mascara.forEach((campo) => {
        const partes = partirRuta(campo);
        let origen = cuerpo, destino = doc;
        for (let i = 0; i < partes.length - 1; i++) {
          origen = origen[partes[i]].mapValue.fields;
          if (!destino[partes[i]] || !destino[partes[i]].mapValue) destino[partes[i]] = { mapValue: { fields: {} } };
          destino[partes[i]].mapValue.fields = destino[partes[i]].mapValue.fields || {};
          destino = destino[partes[i]].mapValue.fields;
        }
        const ult = partes[partes.length - 1];
        if (origen[ult] === undefined) delete destino[ult]; else destino[ult] = origen[ult];
      });
      return respuesta(200, {});
    }
    throw new Error('Firestore simulado: método ' + metodo);
  }
  function red(nombre, exito) {
    m.llamadas.push(nombre);
    const f = m.fallos[nombre];
    if (f && f.length) {
      const msg = f.shift();
      return respuesta(400, { error: { message: msg.texto, code: msg.codigo } });
    }
    return respuesta(200, exito);
  }
  const UrlFetchApp = {
    fetch(url, op) {
      op = op || {};
      if (url.startsWith(FS_RAIZ)) return firestore(url, op);
      if (url.startsWith('https://identitytoolkit.googleapis.com/')) {
        const tok = JSON.parse(op.payload).idToken;
        return tok === 'token-admin' ? respuesta(200, { users: [{ localId: 'admin1' }] })
          : tok === 'token-gm' ? respuesta(200, { users: [{ localId: 'gm1' }] }) : respuesta(400, { error: { message: 'INVALID' } });
      }
      if (url.includes('api.telegram.org') || url.includes('facebook.com')) m.envios.push([url, op]);
      if (url.includes('api.telegram.org/bot') && /sendPoll$/.test(url)) { const n = m.sigId++; return red('telegram_encuesta', { ok: true, result: { message_id: 900 + n, poll: { id: 'poll' + n } } }); }
      if (url.includes('api.telegram.org/bot') && /stopPoll$/.test(url)) {
        const v = m.votosTg[JSON.parse(op.payload).chat_id] || [];
        return red('telegram_cerrar', { ok: true, result: { id: 'poll', is_closed: true, options: v.map((n, i) => ({ text: 'o' + i, voter_count: n })), total_voter_count: v.reduce((a, b) => a + b, 0) } });
      }
      if (url.includes('api.telegram.org/bot') && /sendVideo$/.test(url)) return red('telegram_video', { ok: true, result: { message_id: 78 } });
      if (url.includes('api.telegram.org')) return red('telegram', { ok: true, result: { message_id: 77 } });
      if (url.startsWith('https://rupload.facebook.com/ig-api-upload/')) return red('instagram_subida', { success: true });
      if (url.startsWith('https://rupload.facebook.com/')) return red('facebook_subida', { success: true });
      if (url.includes('graph.facebook.com')) {
        if (/\/video_reels$/.test(url)) {
          if (op.payload.upload_phase === 'start') return red('facebook_reel_inicio', { video_id: 'vr1', upload_url: 'https://rupload.facebook.com/video-upload/v25.0/vr1' });
          return red('facebook_reel_fin', { success: true });
        }
        if (/\/vr1\?fields=status&/.test(url)) return respuesta(200, { status: m.estadoFb });
        if (/\/content_publishing_limit\?/.test(url)) return respuesta(200, { data: [{ quota_usage: m.cuotaIg, config: { quota_total: 100, quota_duration: 86400 } }] });
        if (/\/photos$/.test(url)) return red('facebook', { id: 'foto1', post_id: 'pag_post1' });
        if (/\/media$/.test(url)) {
          const tipo = op.payload && op.payload.media_type;
          const id = 'cont' + (m.sigId++);
          const extra = op.payload.upload_type === 'resumable' ? { uri: 'https://rupload.facebook.com/ig-api-upload/v25.0/' + id } : {};
          return red(tipo === 'STORIES' ? 'instagram_historia' : tipo === 'REELS' ? 'instagram_reel' : 'instagram', Object.assign({ id }, extra));
        }
        if (/status_code/.test(url)) return respuesta(200, { status_code: m.estadosIg.length ? m.estadosIg.shift() : 'FINISHED' });
        if (/media_publish$/.test(url)) return respuesta(200, { id: 'ig' + (m.sigId++) });
        if (/\/me\?/.test(url)) return respuesta(200, { id: m.props.FB_PAGE_ID, name: 'Tazón para Dos' });
      }
      throw new Error('URL no simulada (la prueba NO debe salir a internet): ' + url);
    },
  };
  const archivo = (id) => ({
    getId: () => id, setSharing() { m.archivos[id].compartido = true; }, setDescription() {}, setTrashed(v) { m.archivos[id].papelera = v; },
    getSharingAccess: () => (m.archivos[id].compartido ? 1 : 'PRIVATE'),
    getMimeType: () => m.archivos[id].mime || 'image/jpeg', getSize: () => m.archivos[id].tam || 3,
    moveTo(carpeta) { m.archivos[id].movido = carpeta.nombre || 'raiz'; },
    getBlob: () => ({
      id, getBytes: () => [1, 2, 3], getContentType: () => m.archivos[id].mime || 'image/jpeg',
      getAs(tipo) {
        if (m.archivos[id].noConvierte) throw new Error('Conversión no soportada');
        const b = { bytes: [9], mime: tipo, nombre: 'x', setName(n) { b.nombre = n; return b; } }; return b;
      },
    }),
    getParents: () => { let d = false; return { hasNext: () => !d, next: () => { d = true; return carpetaRaiz; } }; },
  });
  const carpetaRaiz = {
    getId: () => 'carpeta1', getUrl: () => 'https://drive/carpeta1',
    getFoldersByName: (n) => ({ hasNext: () => m.carpetasFaltan.indexOf(n) < 0, next: () => Object.assign(Object.create(carpetaRaiz), { nombre: n }) }), createFolder: () => carpetaRaiz,
    createFile(blob) { const id = 'arch' + (m.sigId++); m.archivos[id] = { nombre: blob.nombre, papelera: false, mime: blob.mime }; return archivo(id); },
    getFilesByName(n) { const ids = Object.keys(m.archivos).filter((k) => m.archivos[k].nombre === n); return { hasNext: () => ids.length > 0, next: () => archivo(ids.shift()) }; },
  };
  const contexto = {
    console: { log() {}, error() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in m.props ? m.props[k] : null), setProperty: (k, v) => { m.props[k] = v; } }) },
    UrlFetchApp,
    ScriptApp: { getOAuthToken: () => 'tok', getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create() {} }) }) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ texto: t, setMimeType() { return this; } }) },
    DriveApp: {
      Access: { ANYONE_WITH_LINK: 1 }, Permission: { VIEW: 1 },
      getFolderById: () => carpetaRaiz,
      getFoldersByName: (n) => ({ hasNext: () => m.carpetasFaltan.indexOf(n) < 0, next: () => carpetaRaiz }),
      createFolder: () => carpetaRaiz,
      getFileById: (id) => { if (!m.archivos[id]) throw new Error('no existe'); return archivo(id); },
    },
    Utilities: {
      sleep() {},
      base64Decode: (s) => Array.from(Buffer.from(s, 'base64')),
      base64Encode: (b) => Buffer.from(b).toString('base64'),
      newBlob: (bytes, mime, nombre) => ({ bytes, mime, nombre }),
      getUuid: () => 'aaaaaaaa-bbbb-cccc-dddd-' + String(m.sigId++).padStart(12, '0'),
      formatDate(fecha, zona, formato) {
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zona, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
          .formatToParts(fecha).map((x) => [x.type, x.value]));
        return formato.replace("'T'", 'T').replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute).replace('ss', p.second);
      },
    },
  };
  vm.createContext(contexto);
  vm.runInContext(CODIGO, contexto, { filename: 'Codigo.gs' });
  contexto.ahora = () => new Date(m.reloj);
  m.ctx = contexto;
  m.ev = (expr) => vm.runInContext(expr, contexto);
  m.adelantar = (min) => { m.reloj += min * 60000; };
  m.doc = (ruta) => (m.docs[ruta] ? contexto.deFs({ fields: m.docs[ruta] }) : null);
  m.poner = (ruta, obj) => { m.docs[ruta] = contexto.aValor(obj).mapValue.fields; };
  m.post = (cuerpo) => JSON.parse(contexto.doPost({ postData: { contents: JSON.stringify(cuerpo) } }).texto);
  m.cuenta = (nombre) => m.llamadas.filter((x) => x === nombre).length;
  m.poner('usuarios/admin1', { nombre: 'Admin', esAdmin: true });
  m.poner('usuarios/gm1', { nombre: 'GM', esGm: true });
  return m;
}

const TODAS = { META_PAGE_TOKEN: 'EAAx', FB_PAGE_ID: '111', IG_USER_ID: '222', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHATS: '@canal', CLAVE_COLA: 'k'.repeat(32) };
const IMG = { mime: 'image/jpeg', datos: Buffer.from('jpg-falso').toString('base64'), hash: 'h1' };
let ok = 0, fallas = 0;
function prueba(nombre, fn) {
  try { fn(); ok++; console.log('  ✓ ' + nombre); } catch (e) { fallas++; console.log('  ✗ ' + nombre + '\n      ' + (e.stack || e).split('\n').slice(0, 3).join('\n      ')); }
}

console.log('Codigo.gs · pruebas con Apps Script simulado (no sale nada a internet)');

prueba('aFecha: sin zona es hora de Bogotá; con Z se respeta; basura = null', () => {
  const m = crearMundo(TODAS);
  assert.strictEqual(m.ctx.aFecha('2026-11-14T10:00').toISOString(), '2026-11-14T15:00:00.000Z');
  assert.strictEqual(m.ctx.aFecha('2026-11-14T10:00:00Z').toISOString(), '2026-11-14T10:00:00.000Z');
  assert.strictEqual(m.ctx.aFecha('2026-11-14').toISOString(), '2026-11-14T05:00:00.000Z');
  assert.strictEqual(m.ctx.aFecha('mañana'), null);
  assert.strictEqual(m.ctx.isoBogota(new Date('2026-11-14T15:30:00Z')), '2026-11-14T10:30:00-05:00');
});

prueba('vencido: publicar_en futuro espera, pasado sale; evento pasado nunca; sin publicar_en sale (compatibilidad)', () => {
  const m = crearMundo(TODAS), t = new Date(m.reloj);
  assert.strictEqual(m.ctx.vencido({ publicar_en: '2026-11-14T10:05' }, t), false);
  assert.strictEqual(m.ctx.vencido({ publicar_en: '2026-11-14T10:00' }, t), true);
  assert.strictEqual(m.ctx.vencido({ publicar_en: '2026-11-14T09:00', fecha: '2026-11-13' }, t), false);
  assert.strictEqual(m.ctx.vencido({ fecha: '2026-11-14' }, t), true);
  assert.strictEqual(m.ctx.vencido({ fecha: '2026-11-13' }, t), false);
  assert.strictEqual(m.ctx.vencido({}, t), true);
});

prueba('revisar() publica solo lo vencido, solo en las redes pedidas, y deja programado lo futuro', () => {
  const m = crearMundo(TODAS);
  const img = { post: { id: 'x', url: 'https://lh3/x' } };
  m.archivos.x = { nombre: 'x' };
  m.poner('anuncios/pc-ya', { estado: 'aprobada', origen: 'pc', redes: ['facebook'], publicar_en: '2026-11-14T09:59', imagenes: img, texto: 'hola', publicado: {} });
  m.poner('anuncios/pc-luego', { estado: 'aprobada', origen: 'pc', redes: ['facebook', 'instagram'], publicar_en: '2026-11-14T12:00', imagenes: img, publicado: {} });
  m.poner('anuncios/pc-pendiente', { estado: 'pendiente', redes: ['facebook'], publicar_en: '2026-11-14T08:00', imagenes: img, publicado: {} });
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 1, 'solo una publicación en Facebook');
  assert.strictEqual(m.cuenta('instagram') + m.cuenta('telegram'), 0, 'no toca redes no pedidas');
  assert.strictEqual(m.doc('anuncios/pc-ya').publicado.facebook.ok, true);
  assert.strictEqual(JSON.stringify(m.doc('anuncios/pc-luego').publicado), '{}');
  m.adelantar(125); // 12:05
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 2);
  assert.strictEqual(m.cuenta('instagram'), 1);
  assert.strictEqual(m.cuenta('instagram_historia'), 0, 'sin imagen de historia no hay historia');
});

prueba('compatibilidad: anuncio del publicador (sin publicar_en ni redes) sale en todas las redes configuradas', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/2026-11-21-mesa', { estado: 'aprobada', fecha: '2026-11-21', inicio: '14:00', texto: 't',
    imagenes: { post: { id: 'p', url: 'u1' }, historia: { id: 'h', url: 'u2' } }, publicado: {} });
  const r = m.post({ accion: 'publicar', idToken: 'token-admin', anuncioId: '2026-11-21-mesa' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(Object.keys(r.publicado).sort(), ['facebook', 'instagram', 'instagram_historia', 'telegram:@canal']);
  assert.ok(Object.values(r.publicado).every((x) => x.ok));
});

prueba('idempotencia: revisar dos veces y «publicar» otra vez no repite nada', () => {
  const m = crearMundo(TODAS);
  m.archivos.x = {};
  m.poner('anuncios/pc-a', { estado: 'aprobada', redes: ['facebook', 'telegram'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } }, publicado: {} });
  m.ctx.revisar(); m.ctx.revisar();
  m.post({ accion: 'publicar', idToken: 'token-admin', anuncioId: 'pc-a' });
  m.post({ accion: 'cola_publicar_ya', clave: TODAS.CLAVE_COLA, id: 'a' });
  assert.strictEqual(m.cuenta('facebook'), 1);
  assert.strictEqual(m.cuenta('telegram'), 1);
});

prueba('reintentos: espera 10 y 30 min, se agota al 3.º fallo, queda visible, y «reintentar» lo revive', () => {
  const m = crearMundo(TODAS);
  m.archivos.x = {};
  m.fallos.facebook = [{ texto: 'servidor caído' }, { texto: 'servidor caído' }, { texto: 'servidor caído' }];
  m.poner('anuncios/pc-b', { estado: 'aprobada', redes: ['facebook'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } }, publicado: {} });
  m.ctx.revisar();
  let f = m.doc('anuncios/pc-b').publicado.facebook;
  assert.strictEqual(f.intentos, 1); assert.strictEqual(f.agotado, false); assert.ok(f.proximo_intento);
  m.adelantar(5); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 1, 'respeta la espera de 10 min');
  m.adelantar(6); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 2);
  m.adelantar(20); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 2, 'la 2.ª espera es de 30 min');
  m.adelantar(11); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 3);
  f = m.doc('anuncios/pc-b').publicado.facebook;
  assert.strictEqual(f.agotado, true); assert.strictEqual(f.intentos, 3); assert.match(f.error, /servidor caído/);
  m.adelantar(120); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 3, 'agotado: no insiste');
  const est = m.post({ accion: 'cola_estado', clave: TODAS.CLAVE_COLA, ids: ['b'] });
  assert.strictEqual(est.anuncios.b.redes.facebook.estado, 'fallido');
  assert.match(est.anuncios.b.redes.facebook.error, /servidor caído/);
  const r = m.post({ accion: 'cola_reintentar', clave: TODAS.CLAVE_COLA, id: 'b', red: 'facebook' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.estado.redes.facebook.estado, 'publicado');
  assert.strictEqual(m.cuenta('facebook'), 4);
  assert.match(m.doc('anuncios/pc-b').publicado.facebook.id, /pag_post1/);
});

prueba('error de token (código 190) se agota al primer intento (no gasta reintentos)', () => {
  const m = crearMundo(TODAS);
  m.archivos.x = {};
  m.fallos.facebook = [{ texto: 'Error validating access token: Session has expired', codigo: 190 }];
  m.poner('anuncios/pc-c', { estado: 'aprobada', redes: ['facebook'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } }, publicado: {} });
  m.ctx.revisar();
  const f = m.doc('anuncios/pc-c').publicado.facebook;
  assert.strictEqual(f.agotado, true); assert.strictEqual(f.permanente, true); assert.match(f.error, /código 190/);
});

prueba('red pedida sin configurar: error visible «sin_config» y agotado (el PC puede usar su respaldo)', () => {
  const m = crearMundo({ CLAVE_COLA: TODAS.CLAVE_COLA, TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHATS: '@canal' });
  m.archivos.x = {};
  m.poner('anuncios/pc-d', { estado: 'aprobada', redes: ['facebook', 'telegram'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } }, publicado: {} });
  m.ctx.revisar();
  const a = m.doc('anuncios/pc-d');
  assert.strictEqual(a.publicado.facebook.sin_config, true);
  assert.strictEqual(a.publicado['telegram:@canal'].ok, true);
  const est = m.post({ accion: 'cola_estado', clave: TODAS.CLAVE_COLA, ids: ['d'] }).anuncios.d.redes;
  assert.strictEqual(est.facebook.estado, 'fallido'); assert.strictEqual(est.facebook.sin_config, true);
  assert.strictEqual(est.telegram.estado, 'publicado');
  m.ctx.revisar(); assert.strictEqual(m.cuenta('telegram'), 1);
});

prueba('corte a mitad («en_curso» viejo) NO se republica: queda «desconocido» hasta que alguien reintente', () => {
  const m = crearMundo(TODAS);
  m.archivos.x = {};
  m.poner('anuncios/pc-e', { estado: 'aprobada', redes: ['facebook'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } },
    publicado: { facebook: { en_curso: '2026-11-14T14:40:00Z' } } });
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 0);
  const f = m.doc('anuncios/pc-e').publicado.facebook;
  assert.strictEqual(f.desconocido, true); assert.strictEqual(f.agotado, true);
  // en curso reciente (otra ejecución publicando): tampoco se toca
  m.poner('anuncios/pc-f', { estado: 'aprobada', redes: ['facebook'], publicar_en: '2026-11-14T09:00', imagenes: { post: { id: 'x', url: 'u' } },
    publicado: { facebook: { en_curso: '2026-11-14T14:58:00Z' } } });
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 0);
  assert.ok(m.doc('anuncios/pc-f').publicado.facebook.en_curso);
});

prueba('cola_encolar: crea «pc-<id>», sube la imagen una vez, actualiza sin re-subir, programa y cancela', () => {
  const m = crearMundo(TODAS);
  const base = { accion: 'cola_encolar', clave: TODAS.CLAVE_COLA, id: 'c20261114-1', titulo: 'Mesa', texto: 'Hola', redes: ['facebook', 'instagram'], publicar_en: '2026-11-14T18:00', imagen: IMG };
  let r = m.post(base);
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.imagen_subida, true);
  assert.strictEqual(r.estado.redes.facebook.estado, 'programado');
  r = m.post(Object.assign({}, base, { texto: 'Hola 2', imagen: { hash: 'h1' } }));
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.imagen_subida, false, 'misma imagen: no se vuelve a subir');
  const a = m.doc('anuncios/pc-c20261114-1');
  assert.strictEqual(a.texto, 'Hola 2'); assert.strictEqual(a.publicar_en, '2026-11-14T18:00:00-05:00'); assert.strictEqual(a.origen, 'pc');
  r = m.post(Object.assign({}, base, { imagen: { mime: 'image/jpeg', datos: IMG.datos, hash: 'h2' } }));
  assert.strictEqual(r.imagen_subida, true);
  assert.strictEqual(Object.values(m.archivos).filter((x) => x.papelera).length, 1, 'la imagen vieja va a la papelera');
  m.ctx.revisar(); assert.strictEqual(m.llamadas.length, 0, 'aún no es la hora');
  r = m.post({ accion: 'cola_cancelar', clave: TODAS.CLAVE_COLA, id: 'c20261114-1' });
  assert.strictEqual(r.estado.estado, 'cancelada');
  m.adelantar(600); m.ctx.revisar(); assert.strictEqual(m.llamadas.length, 0, 'cancelado: nunca sale');
});

prueba('cola_encolar con publicar_ya / cola_publicar_ya publican en el momento', () => {
  const m = crearMundo(TODAS);
  let r = m.post({ accion: 'cola_encolar', clave: TODAS.CLAVE_COLA, id: 'g', texto: 't', redes: ['telegram'], publicar_en: '2026-11-14T10:00', imagen: IMG, publicar_ya: true });
  assert.strictEqual(r.estado.redes.telegram.estado, 'publicado', JSON.stringify(r));
  m.post({ accion: 'cola_encolar', clave: TODAS.CLAVE_COLA, id: 'h', texto: 't', redes: ['facebook'], publicar_en: '2026-12-01T10:00', imagen: IMG });
  r = m.post({ accion: 'cola_publicar_ya', clave: TODAS.CLAVE_COLA, id: 'h' });
  assert.strictEqual(r.estado.redes.facebook.estado, 'publicado', JSON.stringify(r));
  assert.strictEqual(m.doc('anuncios/pc-h').publicar_en, '2026-11-14T10:00:00-05:00');
});

prueba('seguridad: clave mala, sin CLAVE_COLA, id raro, GM y token inválido son rechazados; la clave no toca anuncios del publicador', () => {
  const m = crearMundo(TODAS);
  assert.match(m.post({ accion: 'cola_probar', clave: 'x'.repeat(32) }).error, /incorrecta/);
  assert.match(m.post({ accion: 'cola_estado', clave: TODAS.CLAVE_COLA.slice(0, -1) }).error, /incorrecta/);
  assert.match(m.post({ accion: 'cola_encolar', clave: TODAS.CLAVE_COLA, id: '../usuarios/x', redes: ['facebook'], publicar_en: '2026-11-14T10:00', imagen: IMG }).error, /no válido/);
  m.poner('anuncios/2026-11-21-mesa', { estado: 'aprobada', fecha: '2026-11-21', publicado: {} });
  const r = m.post({ accion: 'cola_cancelar', clave: TODAS.CLAVE_COLA, anuncioId: '2026-11-21-mesa', id: 'otro' });
  assert.match(r.error, /no está en la nube/);
  assert.strictEqual(m.doc('anuncios/2026-11-21-mesa').estado, 'aprobada', 'la clave del PC no cancela anuncios del publicador');
  assert.match(m.post({ accion: 'cola_probar', idToken: 'token-gm' }).error, /administración/);
  assert.match(m.post({ accion: 'cola_probar', idToken: 'nada' }).error, /sesión/);
  assert.ok(m.post({ accion: 'cola_probar', idToken: 'token-admin' }).ok);
  const sin = crearMundo({ META_PAGE_TOKEN: 'x', FB_PAGE_ID: '1' });
  assert.match(sin.post({ accion: 'cola_probar', clave: '' }).error, /CLAVE_COLA/);
  assert.match(m.post({ accion: 'cola_encolar', clave: TODAS.CLAVE_COLA, id: 'z', redes: ['tiktok'], publicar_en: '2026-11-14T10:00', imagen: IMG }).error, /al menos una red/);
});

prueba('cola_probar informa redes configuradas y verifica el token de Meta solo leyendo', () => {
  const m = crearMundo(TODAS);
  const r = m.post({ accion: 'cola_probar', clave: TODAS.CLAVE_COLA, verificar_meta: true });
  assert.ok(r.ok); assert.deepStrictEqual(r.redes, { facebook: true, instagram: true, instagram_historia: true, telegram: true });
  assert.strictEqual(r.meta.facebook.ok, true);
  assert.strictEqual(m.llamadas.length, 0, 'probar no publica');
});

prueba('crearClaveCola crea una clave larga una sola vez', () => {
  const m = crearMundo({});
  m.ctx.crearClaveCola(); const k = m.props.CLAVE_COLA;
  assert.ok(k.length >= 40); m.ctx.crearClaveCola(); assert.strictEqual(m.props.CLAVE_COLA, k);
});

/* ---------------------------------------------------------------- rutas de Facebook (api | navegador) */
const CLAVE = TODAS.CLAVE_COLA;
const anuncioMesa = (extra) => Object.assign({ estado: 'aprobada', fecha: '2026-11-21', inicio: '14:00', texto: 'Hola mesa', reserva: 'https://tpd.co/m/1',
  imagenes: { post: { id: 'p', url: 'u1' }, historia: { id: 'h', url: 'u2' } }, publicado: {} }, extra || {});

prueba('ruta navegador: el script NO publica en Facebook, lo delega; las demás redes salen por API', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/mesa-nav', anuncioMesa({ rutas: { facebook: 'navegador' } }));
  const r = m.post({ accion: 'publicar', idToken: 'token-admin', anuncioId: 'mesa-nav' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(m.cuenta('facebook'), 0, 'no llama a Graph para Facebook');
  assert.strictEqual(m.cuenta('instagram'), 1); assert.strictEqual(m.cuenta('telegram'), 1);
  const f = m.doc('anuncios/mesa-nav').publicado.facebook;
  assert.strictEqual(f.ok, false); assert.strictEqual(f.delegado, 'navegador'); assert.strictEqual(f.en_curso, false);
  m.ctx.revisar(); m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 0, 'revisar tampoco');
  assert.strictEqual(m.doc('anuncios/mesa-nav').publicado.facebook.delegado, 'navegador');
});

prueba('ruta navegador sin Meta configurado: no queda «sin_config» (no hace falta token)', () => {
  const m = crearMundo({ CLAVE_COLA: CLAVE, TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHATS: '@canal' });
  m.archivos.x = {};
  m.poner('anuncios/pc-n', { estado: 'aprobada', redes: ['facebook', 'telegram'], rutas: { facebook: 'navegador' }, publicar_en: '2026-11-14T09:00',
    imagenes: { post: { id: 'x', url: 'u' } }, publicado: {} });
  m.ctx.revisar();
  const a = m.doc('anuncios/pc-n');
  assert.strictEqual(a.publicado.facebook.delegado, 'navegador'); assert.ok(!a.publicado.facebook.sin_config);
  const est = m.post({ accion: 'cola_estado', clave: CLAVE, ids: ['n'] }).anuncios.n.redes;
  assert.strictEqual(est.facebook.estado, 'navegador'); assert.strictEqual(est.facebook.ruta, 'navegador');
});

prueba('cola_navegador_*: el PC lista, toma (una sola vez) y reporta ok con URL', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/mesa-nav', anuncioMesa({ rutas: { facebook: 'navegador' } }));
  m.poner('anuncios/mesa-api', anuncioMesa({}));
  m.ctx.revisar();
  let l = m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE });
  assert.ok(l.ok, JSON.stringify(l));
  assert.deepStrictEqual(l.pendientes.map((x) => x.anuncioId), ['mesa-nav']);
  assert.strictEqual(l.pendientes[0].enlace, 'https://tpd.co/m/1'); assert.strictEqual(l.pendientes[0].imagen, 'u1');
  const t = m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav' });
  assert.ok(t.ok, JSON.stringify(t));
  assert.match(m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav' }).error, /tomado/);
  assert.strictEqual(m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE }).pendientes.length, 0, 'tomado: no se lista');
  const r = m.post({ accion: 'cola_navegador_resultado', clave: CLAVE, anuncioId: 'mesa-nav', ok: true, url: 'https://facebook.com/p/1' });
  assert.ok(r.ok, JSON.stringify(r));
  const f = m.doc('anuncios/mesa-nav').publicado.facebook;
  assert.strictEqual(f.ok, true); assert.strictEqual(f.url, 'https://facebook.com/p/1'); assert.strictEqual(f.delegado, 'navegador');
  assert.match(m.post({ accion: 'cola_navegador_resultado', clave: CLAVE, anuncioId: 'mesa-nav', ok: true }).error, /Ya estaba/);
  m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook'), 1, 'solo la de mesa-api (por API)');
});

prueba('cola_navegador: error reintenta con espera; tomado sin respuesta queda «cortado» y pide forzar', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/mesa-nav', anuncioMesa({ rutas: { facebook: 'navegador' } }));
  m.ctx.revisar();
  m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav' });
  m.post({ accion: 'cola_navegador_resultado', clave: CLAVE, anuncioId: 'mesa-nav', ok: false, error: 'Business Suite no cargó' });
  let f = m.doc('anuncios/mesa-nav').publicado.facebook;
  assert.strictEqual(f.intentos, 1); assert.strictEqual(f.delegado, 'navegador'); assert.match(f.error, /Business Suite/);
  assert.strictEqual(m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE }).pendientes.length, 0, 'espera 10 min');
  m.adelantar(11);
  assert.strictEqual(m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE }).pendientes.length, 1);
  m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav' });
  m.adelantar(31);
  const l = m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE }).pendientes;
  assert.strictEqual(l[0].estado, 'cortado');
  assert.match(m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav' }).error, /forzar/);
  assert.ok(m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: 'mesa-nav', forzar: true }).ok);
  assert.strictEqual(m.cuenta('facebook'), 0);
});

prueba('cola_navegador: la clave del PC no toca anuncios sin Facebook delegado ni ids raros', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/mesa-api', anuncioMesa({}));
  m.ctx.revisar();
  assert.match(m.post({ accion: 'cola_navegador_resultado', clave: CLAVE, anuncioId: 'mesa-api', ok: true }).error, /no tiene Facebook delegado/);
  assert.match(m.post({ accion: 'cola_navegador_tomar', clave: CLAVE, anuncioId: '../usuarios/x' }).error, /no válido/);
  assert.match(m.post({ accion: 'cola_navegador_pendientes', clave: 'x'.repeat(32) }).error, /incorrecta/);
  assert.strictEqual(m.doc('anuncios/mesa-api').publicado.facebook.ok, true);
});

prueba('cambiar de navegador a api: lo delegado sin tomar sale por API; de api a navegador se delega', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.poner('anuncios/mesa-nav', anuncioMesa({ rutas: { facebook: 'navegador' } }));
  m.ctx.revisar();
  m.poner('anuncios/mesa-nav', Object.assign(m.doc('anuncios/mesa-nav'), { rutas: { facebook: 'api' } }));
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook'), 1);
  assert.strictEqual(m.doc('anuncios/mesa-nav').publicado.facebook.ok, true);
  // de api (que falló y se agotó) a navegador: se delega de nuevo
  m.fallos.facebook = [{ texto: 'x', codigo: 190 }];
  m.poner('anuncios/mesa-b', anuncioMesa({}));
  m.ctx.revisar();
  assert.strictEqual(m.doc('anuncios/mesa-b').publicado.facebook.agotado, true);
  m.poner('anuncios/mesa-b', Object.assign(m.doc('anuncios/mesa-b'), { rutas: { facebook: 'navegador' } }));
  m.ctx.revisar();
  const f = m.doc('anuncios/mesa-b').publicado.facebook;
  assert.strictEqual(f.delegado, 'navegador'); assert.strictEqual(f.intentos, 0); assert.match(f.ultimo_error, /código 190/);
});

prueba('cola_encolar acepta rutas.facebook y rechaza rutas desconocidas', () => {
  const m = crearMundo(TODAS);
  const base = { accion: 'cola_encolar', clave: CLAVE, id: 'r1', texto: 't', redes: ['facebook'], publicar_en: '2026-11-14T10:00', imagen: IMG, publicar_ya: true };
  const r = m.post(Object.assign({}, base, { rutas: { facebook: 'navegador' } }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.estado.redes.facebook.estado, 'navegador');
  assert.strictEqual(m.cuenta('facebook'), 0);
  assert.match(m.post(Object.assign({}, base, { id: 'r2', rutas: { facebook: 'paloma' } })).error, /api" o "navegador/);
});

/* ---------------------------------------------------------------- Facebook con enlace (pieza 1.91:1) */
prueba('Facebook con enlace y pieza «enlace»: /photos con la pieza 1.91:1 y el enlace en el mensaje; Telegram sigue con el 4:5', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {}; m.archivos.e = {};
  m.poner('anuncios/mesa-e', anuncioMesa({ texto: 'Sin enlace en el texto', imagenes: { post: { id: 'p', url: 'u1' }, historia: { id: 'h', url: 'u2' }, enlace: { id: 'e', url: 'u3' } } }));
  m.ctx.revisar();
  const fb = m.envios.find(([u]) => /\/photos$/.test(u))[1].payload;
  assert.strictEqual(fb.source.id, 'e'); assert.match(fb.message, /https:\/\/tpd\.co\/m\/1$/);
  const tg = m.envios.find(([u]) => /sendPhoto$/.test(u))[1].payload;
  assert.strictEqual(tg.photo.id, 'p');
  // sin pieza de enlace: el post 4:5
  const m2 = crearMundo(TODAS); m2.archivos.p = {}; m2.archivos.h = {};
  m2.poner('anuncios/mesa', anuncioMesa({})); m2.ctx.revisar();
  assert.strictEqual(m2.envios.find(([u]) => /\/photos$/.test(u))[1].payload.source.id, 'p');
});

/* ---------------------------------------------------------------- video / Reels */
prueba('video: Reel de Página (start → rupload con file_url → finish PUBLISHED), Reel de IG y sendVideo', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {}; m.archivos.vid = { mime: 'video/mp4', tam: 10e6 };
  m.poner('anuncios/mesa-v', anuncioMesa({ video: 'vid' }));
  const r = m.post({ accion: 'publicar', idToken: 'token-admin', anuncioId: 'mesa-v' });
  assert.ok(Object.keys(r.publicado).filter((k) => k[0] !== '_').every((k) => r.publicado[k].ok), JSON.stringify(r.publicado));
  assert.strictEqual(m.cuenta('facebook'), 0, 'no usa /photos');
  assert.strictEqual(m.cuenta('facebook_reel_inicio'), 1); assert.strictEqual(m.cuenta('facebook_subida'), 1); assert.strictEqual(m.cuenta('facebook_reel_fin'), 1);
  const subida = m.envios.find(([u]) => u.startsWith('https://rupload'))[1];
  assert.match(subida.headers.file_url, /uc\?export=download&id=vid/); assert.match(subida.headers.Authorization, /^OAuth /);
  const fin = m.envios.filter(([u]) => /video_reels$/.test(u))[1][1].payload;
  assert.strictEqual(fin.video_state, 'PUBLISHED'); assert.strictEqual(fin.video_id, 'vr1'); assert.strictEqual(fin.description, 'Hola mesa');
  assert.strictEqual(r.publicado.facebook.id, 'vr1');
  const ig = m.envios.find(([, o]) => o.payload && o.payload.media_type === 'REELS')[1].payload;
  assert.match(ig.video_url, /id=vid/); assert.strictEqual(ig.caption, 'Hola mesa');
  assert.strictEqual(m.cuenta('instagram_reel'), 1); assert.strictEqual(m.cuenta('instagram_historia'), 1, 'la historia sigue siendo imagen');
  assert.strictEqual(m.cuenta('telegram_video'), 1); assert.strictEqual(m.cuenta('telegram'), 0);
  assert.strictEqual(JSON.parse(m.props.REELS_FACEBOOK).length, 1); assert.ok(!m.props.REELS_INSTAGRAM, 'Instagram usa content_publishing_limit');
  assert.strictEqual(m.archivos.vid.compartido, true, 'el video queda compartido con el enlace');
  assert.ok(m.envios.every(([u]) => !/graph\.facebook\.com\/v26|graph\.facebook\.com\/v2[0-4]/.test(u)), 'usa GRAPH_VERSION_DEF');
});

prueba('video: si Meta no descarga el MP4 por file_url, se suben los bytes; MP4 inválido o fuera de la carpeta = error claro', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {}; m.archivos.vid = { mime: 'video/mp4', tam: 10e6 }; m.archivos.mov = { mime: 'video/quicktime' };
  m.fallos.facebook_subida = [{ texto: 'could not fetch file_url' }];
  m.poner('anuncios/mesa-v', anuncioMesa({ video: 'vid', redes: ['facebook'] }));
  m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook_subida'), 2);
  const bytes = m.envios.filter(([u]) => u.startsWith('https://rupload'))[1][1];
  assert.strictEqual(bytes.headers.offset, '0'); assert.strictEqual(bytes.headers.file_size, String(10e6));
  assert.strictEqual(m.doc('anuncios/mesa-v').publicado.facebook.ok, true);
  m.poner('anuncios/mesa-m', anuncioMesa({ video: { id: 'mov' }, redes: ['telegram'] }));
  m.ctx.revisar();
  assert.match(m.doc('anuncios/mesa-m').publicado['telegram:@canal'].error, /MP4/);
});

prueba('tope de 30 Reels en 24 h: espera sin gastar intentos y sale cuando se libera el cupo', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {}; m.archivos.vid = { mime: 'video/mp4', tam: 1e6 };
  const base = Date.parse('2026-11-14T15:00:00Z');
  m.props.REELS_FACEBOOK = JSON.stringify(Array.from({ length: 30 }, (_, i) => new Date(base - (23 * 60 - i) * 60000).toISOString()));
  m.poner('anuncios/mesa-v', anuncioMesa({ video: 'vid', redes: ['facebook'] }));
  m.ctx.revisar();
  let f = m.doc('anuncios/mesa-v').publicado.facebook;
  assert.strictEqual(m.cuenta('facebook_reel_inicio'), 0);
  assert.strictEqual(f.ok, false); assert.strictEqual(f.intentos || 0, 0); assert.match(f.error, /límite 30/); assert.ok(f.proximo_intento);
  m.adelantar(30); m.ctx.revisar(); assert.strictEqual(m.cuenta('facebook_reel_inicio'), 0, 'todavía no se libera');
  m.adelantar(35); m.ctx.revisar();
  assert.strictEqual(m.cuenta('facebook_reel_inicio'), 1);
  f = m.doc('anuncios/mesa-v').publicado.facebook;
  assert.strictEqual(f.ok, true); assert.strictEqual(f.intentos, 1);
});

/* ---------------------------------------------------------------- Instagram solo JPEG y URL de respaldo */
prueba('Instagram: PNG se convierte a una copia JPEG una sola vez; WebP que no convierte = error claro sin llamar a Meta', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = { mime: 'image/png' }; m.archivos.h = { mime: 'image/png' };
  m.poner('anuncios/mesa-png', anuncioMesa({ redes: ['instagram'] }));
  m.ctx.revisar();
  const urls = m.envios.filter(([u]) => /\/media$/.test(u)).map(([, o]) => o.payload.image_url);
  const copias = Object.keys(m.archivos).filter((k) => /-ig\.jpg$/.test(m.archivos[k].nombre || ''));
  assert.strictEqual(copias.length, 2, 'una copia por pieza');
  assert.ok(urls.every((u) => copias.some((c) => u.endsWith('/d/' + c))), urls.join(','));
  m.post({ accion: 'cola_reintentar', idToken: 'token-admin', anuncioId: 'mesa-png' });
  assert.strictEqual(Object.keys(m.archivos).filter((k) => /-ig\.jpg$/.test(m.archivos[k].nombre || '')).length, 2, 'no duplica copias');
  const m2 = crearMundo(TODAS);
  m2.archivos.p = { mime: 'image/webp', noConvierte: true }; m2.archivos.h = {};
  m2.poner('anuncios/mesa-w', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m2.ctx.revisar();
  assert.match(m2.doc('anuncios/mesa-w').publicado.instagram.error, /solo acepta JPEG.*image\/webp/);
  assert.strictEqual(m2.cuenta('instagram'), 0);
});

prueba('Instagram: si no descarga la imagen de lh3 prueba la URL de respaldo; si tampoco, error legible', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {};
  m.fallos.instagram = [{ texto: 'Media could not be fetched from this uri', codigo: 9004 }];
  m.poner('anuncios/mesa-i', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m.ctx.revisar();
  const urls = m.envios.filter(([u]) => /\/media$/.test(u)).map(([, o]) => o.payload.image_url);
  assert.deepStrictEqual(urls, ['https://lh3.googleusercontent.com/d/p', 'https://drive.google.com/uc?export=download&id=p']);
  assert.strictEqual(m.doc('anuncios/mesa-i').publicado.instagram.ok, true);
  const m2 = crearMundo(TODAS);
  m2.archivos.p = {};
  m2.fallos.instagram = [{ texto: 'Media could not be fetched from this uri', codigo: 9004 }, { texto: 'Media could not be fetched from this uri', codigo: 9004 }];
  m2.poner('anuncios/mesa-i', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m2.ctx.revisar();
  assert.match(m2.doc('anuncios/mesa-i').publicado.instagram.error, /^Instagram no pudo descargar la imagen desde Drive/);
});

/* ---------------------------------------------------------------- guardarImagen no borra lo publicado */
prueba('subir con «reemplaza»: si un anuncio ya publicado usa la imagen va a Anteriores/, si no a la papelera', () => {
  const m = crearMundo(TODAS);
  m.archivos.viejo = {}; m.archivos.suelto = {};
  m.poner('anuncios/mesa-pub', anuncioMesa({ imagenes: { post: { id: 'viejo', url: 'u' } }, publicado: { facebook: { ok: true, id: '1' } } }));
  const datos = Buffer.from('jpg').toString('base64');
  let r = m.post({ accion: 'subir', idToken: 'token-admin', tipo: 'post', mime: 'image/jpeg', datos, reemplaza: 'viejo' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(!m.archivos.viejo.papelera, 'no va a la papelera'); assert.strictEqual(m.archivos.viejo.movido, 'Anteriores');
  r = m.post({ accion: 'subir', idToken: 'token-admin', tipo: 'enlace', mime: 'image/jpeg', datos, reemplaza: 'suelto' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(m.archivos.suelto.papelera, true);
});

/* ---------------------------------------------------------------- video_rel (carpeta del podcast) */
const REL = '2026-11-20 - Mythos/TikTok/Ep 01-02 · La cripta.mp4';
prueba('video_rel: busca la carpeta del podcast por nombre (y guarda CARPETA_PODCAST_ID), baja por la ruta y comparte el MP4', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.h = {}; m.archivos.pod = { nombre: 'Ep 01-02 · La cripta.mp4', mime: 'video/mp4', tam: 5e6 };
  m.poner('anuncios/mesa-r', anuncioMesa({ video_rel: REL, redes: ['facebook', 'telegram'] }));
  m.ctx.revisar();
  const a = m.doc('anuncios/mesa-r');
  assert.strictEqual(a.publicado.facebook.ok, true, JSON.stringify(a.publicado));
  assert.strictEqual(a.publicado['telegram:@canal'].ok, true);
  assert.strictEqual(m.props.CARPETA_PODCAST_ID, 'carpeta1', 'se guarda la carpeta encontrada por nombre');
  assert.match(m.envios.find(([u]) => u.startsWith('https://rupload'))[1].headers.file_url, /id=pod$/);
  assert.strictEqual(m.cuenta('telegram_video'), 1);
  assert.strictEqual(m.archivos.pod.compartido, true);
  // con CARPETA_PODCAST_ID no se busca por nombre (aunque el nombre no exista)
  const m2 = crearMundo(Object.assign({ CARPETA_PODCAST_ID: 'carpeta1' }, TODAS));
  m2.carpetasFaltan = ['Tazón para Dos - Podcast', 'Tazón para Dos · Podcast'];
  m2.archivos.p = {}; m2.archivos.pod = { nombre: 'Ep 01-02 · La cripta.mp4', mime: 'video/mp4' };
  m2.poner('anuncios/mesa-r', anuncioMesa({ video: { rel: REL }, redes: ['telegram'] }));
  m2.ctx.revisar();
  assert.strictEqual(m2.doc('anuncios/mesa-r').publicado['telegram:@canal'].ok, true);
});

prueba('video_rel: «..», carpeta o archivo que no están y carpeta del podcast ausente dan errores claros', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.pod = { nombre: 'Ep 01-02 · La cripta.mp4', mime: 'video/mp4' };
  const err = (rel, prep) => {
    const w = crearMundo(TODAS); w.archivos.p = {}; w.archivos.pod = { nombre: 'Ep 01-02 · La cripta.mp4', mime: 'video/mp4' };
    if (prep) prep(w);
    w.poner('anuncios/x', anuncioMesa({ video_rel: rel, redes: ['telegram'] })); w.ctx.revisar();
    return w.doc('anuncios/x').publicado['telegram:@canal'].error;
  };
  assert.match(err('../Mesas/x.mp4'), /Ruta de video no válida/);
  assert.match(err('Otra/TikTok/Ep 01-02 · La cripta.mp4', (w) => { w.carpetasFaltan = ['Otra']; }), /No encuentro la carpeta «Otra»/);
  assert.match(err('2026-11-20 - Mythos/TikTok/no-existe.mp4'), /No encuentro el video .*no-existe\.mp4/);
  assert.match(err(REL, (w) => { w.carpetasFaltan = ['Tazón para Dos - Podcast', 'Tazón para Dos · Podcast']; }), /CARPETA_PODCAST_ID/);
  assert.strictEqual(m.cuenta('telegram_video'), 0);
});

prueba('cola_encolar acepta video_rel (lo valida) y cola_navegador_pendientes entrega su URL', () => {
  const m = crearMundo(TODAS);
  m.archivos.pod = { nombre: 'Ep 01-02 · La cripta.mp4', mime: 'video/mp4' };
  const base = { accion: 'cola_encolar', clave: CLAVE, id: 'v1', texto: 't', redes: ['facebook'], rutas: { facebook: 'navegador' }, publicar_en: '2026-11-14T10:00', imagen: IMG };
  assert.match(m.post(Object.assign({}, base, { video_rel: 'x/no.mp4' })).error, /No encuentro el video/);
  const r = m.post(Object.assign({}, base, { video_rel: REL, publicar_ya: true }));
  assert.ok(r.ok, JSON.stringify(r)); assert.strictEqual(r.estado.video, true);
  const l = m.post({ accion: 'cola_navegador_pendientes', clave: CLAVE }).pendientes;
  assert.strictEqual(l[0].video_rel, REL); assert.match(l[0].video, /id=pod$/);
});

/* ---------------------------------------------------------------- estado oficial del Reel de Facebook */
prueba('Reel de Facebook: «ready» sin publish_status=published no es publicado; upload_failed es error', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.vid = { mime: 'video/mp4' };
  m.estadoFb = { video_status: 'ready', publishing_phase: { publish_status: 'not_published' } };
  m.poner('anuncios/v1', anuncioMesa({ video: 'vid', redes: ['facebook'] }));
  m.ctx.revisar();
  const f = m.doc('anuncios/v1').publicado.facebook;
  assert.strictEqual(f.ok, true); assert.strictEqual(f.procesando, true, 'aceptado pero sin confirmar'); assert.strictEqual(f.id, 'vr1');
  assert.strictEqual(m.envios.filter(([u]) => /vr1\?fields=status/.test(u)).length, 6);
  const m2 = crearMundo(TODAS);
  m2.archivos.p = {}; m2.archivos.vid = { mime: 'video/mp4' };
  m2.estadoFb = { video_status: 'upload_failed' };
  m2.poner('anuncios/v1', anuncioMesa({ video: 'vid', redes: ['facebook'] }));
  m2.ctx.revisar();
  assert.match(m2.doc('anuncios/v1').publicado.facebook.error, /upload_failed/);
  const m3 = crearMundo(TODAS);
  m3.archivos.p = {}; m3.archivos.vid = { mime: 'video/mp4' };
  m3.poner('anuncios/v1', anuncioMesa({ video: 'vid', redes: ['facebook'] }));
  m3.ctx.revisar();
  const f3 = m3.doc('anuncios/v1').publicado.facebook;
  assert.strictEqual(f3.ok, true); assert.ok(!f3.procesando, 'published = salió');
});

/* ---------------------------------------------------------------- Instagram: cupo, estados y subida reanudable */
prueba('Instagram: content_publishing_limit lleno espera sin gastar intentos; con cupo sale', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {};
  m.cuotaIg = 100;
  m.poner('anuncios/i', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m.ctx.revisar();
  let f = m.doc('anuncios/i').publicado.instagram;
  assert.strictEqual(m.cuenta('instagram'), 0); assert.strictEqual(f.intentos || 0, 0); assert.match(f.error, /100 de 100/);
  m.cuotaIg = 40; m.adelantar(61); m.ctx.revisar();
  f = m.doc('anuncios/i').publicado.instagram;
  assert.strictEqual(f.ok, true); assert.strictEqual(f.intentos, 1);
});

prueba('Instagram: IN_PROGRESS se sondea (máx. 5 esperas), PUBLISHED no repite media_publish, sin terminar = error reintentable', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {};
  m.estadosIg = ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED'];
  m.poner('anuncios/i', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m.ctx.revisar();
  assert.strictEqual(m.doc('anuncios/i').publicado.instagram.ok, true);
  assert.strictEqual(m.envios.filter(([u]) => /status_code/.test(u)).length, 3);
  const m2 = crearMundo(TODAS);
  m2.archivos.p = {}; m2.estadosIg = ['PUBLISHED'];
  m2.poner('anuncios/i', anuncioMesa({ redes: ['instagram'], imagenes: { post: { id: 'p', url: 'u1' } } }));
  m2.ctx.revisar();
  assert.strictEqual(m2.doc('anuncios/i').publicado.instagram.ok, true);
  assert.strictEqual(m2.envios.filter(([u]) => /media_publish$/.test(u)).length, 0);
  const m3 = crearMundo(TODAS);
  m3.archivos.p = {}; m3.archivos.vid = { mime: 'video/mp4' };
  m3.estadosIg = Array(10).fill('IN_PROGRESS');
  m3.poner('anuncios/i', anuncioMesa({ video: 'vid', redes: ['instagram'] }));
  m3.ctx.revisar();
  const f = m3.doc('anuncios/i').publicado.instagram;
  assert.match(f.error, /sigue procesando el video/); assert.strictEqual(f.agotado, false);
  assert.strictEqual(m3.envios.filter(([u]) => /status_code/.test(u)).length, 6, '1 + 5 esperas de 1 min');
});

prueba('Instagram Reel: si no descarga el MP4 de Drive, usa upload_type=resumable por rupload (ig-api-upload) con file_url', () => {
  const m = crearMundo(TODAS);
  m.archivos.p = {}; m.archivos.vid = { mime: 'video/mp4', tam: 2e6 };
  m.fallos.instagram_reel = [{ texto: 'Media could not be fetched from this uri', codigo: 9004 }];
  m.poner('anuncios/i', anuncioMesa({ video: 'vid', redes: ['instagram'] }));
  m.ctx.revisar();
  assert.strictEqual(m.doc('anuncios/i').publicado.instagram.ok, true, JSON.stringify(m.doc('anuncios/i').publicado));
  const reanudable = m.envios.find(([, o]) => o.payload && o.payload.upload_type === 'resumable');
  assert.ok(reanudable); assert.strictEqual(reanudable[1].payload.media_type, 'REELS'); assert.ok(!reanudable[1].payload.video_url);
  const sub = m.envios.find(([u]) => u.startsWith('https://rupload.facebook.com/ig-api-upload/'))[1];
  assert.match(sub.headers.file_url, /id=vid/); assert.match(sub.headers.Authorization, /^OAuth /);
  // si tampoco por file_url: bytes
  const m2 = crearMundo(TODAS);
  m2.archivos.p = {}; m2.archivos.vid = { mime: 'video/mp4', tam: 2e6 };
  m2.fallos.instagram_reel = [{ texto: 'Media could not be fetched from this uri', codigo: 9004 }];
  m2.fallos.instagram_subida = [{ texto: 'could not fetch file_url' }];
  m2.poner('anuncios/i', anuncioMesa({ video: 'vid', redes: ['instagram'] }));
  m2.ctx.revisar();
  assert.strictEqual(m2.doc('anuncios/i').publicado.instagram.ok, true);
  assert.strictEqual(m2.envios.filter(([u]) => u.includes('ig-api-upload'))[1][1].headers.file_size, String(2e6));
});

/* ---------------------------------------------------------------- encuestas de Telegram (encuesta_*) */
const DOS_CHATS = Object.assign({}, TODAS, { TELEGRAM_CHATS: '@canal, -100200' });
const encuesta = (extra) => Object.assign({ accion: 'encuesta_crear', clave: CLAVE, id: 'enc-1', pregunta: '¿Qué género jugamos?', opciones: ['Fantasía', 'Terror', 'Ciencia ficción'] }, extra);
const pollsEnviados = (m) => m.envios.filter(([u]) => /sendPoll$/.test(u)).map(([, o]) => JSON.parse(o.payload));

prueba('encuesta_crear: sendPoll anónimo a cada chat, guarda message_id por chat y no repite al llamar otra vez', () => {
  const m = crearMundo(DOS_CHATS);
  const r = m.post(encuesta());
  assert.ok(r.ok, JSON.stringify(r));
  const env = pollsEnviados(m);
  assert.deepStrictEqual(env.map((p) => p.chat_id), ['@canal', '-100200']);
  assert.deepStrictEqual(env[0].options, [{ text: 'Fantasía' }, { text: 'Terror' }, { text: 'Ciencia ficción' }]);
  assert.strictEqual(env[0].is_anonymous, true); assert.strictEqual(env[0].question, '¿Qué género jugamos?');
  const d = m.doc('encuestas/enc-1');
  assert.strictEqual(d.estado, 'abierta'); assert.ok(d.chats['@canal'].message_id > 0); assert.ok(d.chats['-100200'].message_id > 0);
  assert.strictEqual(r.encuesta.chats['@canal'].ok, true);
  assert.ok(m.post(encuesta()).ok);
  assert.strictEqual(pollsEnviados(m).length, 2, 'repetir encuesta_crear no manda otra encuesta');
  assert.match(m.post(encuesta({ pregunta: 'Otra pregunta' })).error, /otra pregunta u opciones/);
});

prueba('encuesta_crear: si un chat falla queda el error y repetir completa solo ese chat', () => {
  const m = crearMundo(DOS_CHATS);
  m.fallos.telegram_encuesta = [{ texto: 'Bad Request: chat not found', codigo: 400 }];
  const r = m.post(encuesta());
  assert.ok(r.ok);
  assert.match(r.encuesta.chats['@canal'].error, /chat not found/); assert.strictEqual(r.encuesta.chats['-100200'].ok, true);
  m.post(encuesta());
  assert.strictEqual(pollsEnviados(m).length, 3);
  assert.strictEqual(pollsEnviados(m)[2].chat_id, '@canal');
  const todo = crearMundo(TODAS);
  todo.fallos.telegram_encuesta = [{ texto: 'Forbidden: bot is not a member', codigo: 403 }];
  assert.match(todo.post(encuesta()).error, /Telegram no aceptó la encuesta.*not a member/);
});

prueba('encuesta_crear: envío cortado («en_curso») no se repite: queda «desconocido»', () => {
  const m = crearMundo(TODAS);
  m.poner('encuestas/enc-1', { pregunta: '¿Qué género jugamos?', opciones: ['Fantasía', 'Terror', 'Ciencia ficción'], estado: 'abierta', chats: { '@canal': { en_curso: '2026-11-14T09:00:00-05:00' } } });
  assert.match(m.post(encuesta()).error, /desconocido/);
  assert.strictEqual(pollsEnviados(m).length, 0);
});

prueba('encuesta_*: límites de Telegram, sin Telegram configurado, clave mala e id raro dan errores claros sin llamar a Telegram', () => {
  const m = crearMundo(TODAS);
  assert.match(m.post(encuesta({ pregunta: 'x'.repeat(301) })).error, /301 caracteres.*300/);
  assert.match(m.post(encuesta({ pregunta: '  ' })).error, /Falta la pregunta/);
  assert.match(m.post(encuesta({ opciones: ['Solo una'] })).error, /entre 2 y 10/);
  assert.match(m.post(encuesta({ opciones: Array.from({ length: 11 }, (_, i) => 'op' + i) })).error, /entre 2 y 10/);
  assert.match(m.post(encuesta({ opciones: ['a', 'b'.repeat(101)] })).error, /opción 2 tiene 101/);
  assert.match(m.post(encuesta({ opciones: ['a', 'a'] })).error, /repetidas/);
  assert.match(m.post(encuesta({ cierra: 'mañana' })).error, /cierra/);
  assert.match(m.post(encuesta({ clave: 'x'.repeat(32) })).error, /incorrecta/);
  assert.match(m.post(encuesta({ id: '../usuarios/x' })).error, /no válido/);
  assert.match(m.post(encuesta({ accion: 'encuesta_borrar' })).error, /desconocida/);
  assert.match(m.post({ accion: 'encuesta_crear', idToken: 'token-gm', id: 'x' }).error, /administración/);
  const sin = crearMundo({ CLAVE_COLA: CLAVE, META_PAGE_TOKEN: 'x', FB_PAGE_ID: '1' });
  assert.match(sin.post(encuesta()).error, /Telegram no está configurado.*TELEGRAM_BOT_TOKEN/);
  assert.strictEqual(m.envios.length + sin.envios.length, 0);
  assert.strictEqual(m.doc('encuestas/enc-1'), null, 'no se guarda nada si la encuesta no es válida');
});

prueba('encuesta_cerrar: stopPoll en cada chat, suma votos por opción; cerrar otra vez no llama; encuesta_estado los devuelve', () => {
  const m = crearMundo(DOS_CHATS);
  m.post(encuesta({ cierra: '2026-11-20T18:00' }));
  assert.strictEqual(m.doc('encuestas/enc-1').cierra, '2026-11-20T18:00:00-05:00');
  const est = m.post({ accion: 'encuesta_estado', clave: CLAVE, id: 'enc-1' });
  assert.ok(est.ok); assert.strictEqual(est.encuesta.estado, 'abierta'); assert.strictEqual(est.configurado, true);
  m.votosTg = { '@canal': [5, 2, 1], '-100200': [1, 0, 3] };
  const r = m.post({ accion: 'encuesta_cerrar', clave: CLAVE, id: 'enc-1' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(r.encuesta.votos, [6, 2, 4]); assert.strictEqual(r.encuesta.total, 12); assert.strictEqual(r.encuesta.estado, 'cerrada');
  assert.deepStrictEqual(r.encuesta.chats['@canal'].votos, [5, 2, 1]);
  const paradas = m.envios.filter(([u]) => /stopPoll$/.test(u)).map(([, o]) => JSON.parse(o.payload));
  assert.deepStrictEqual(paradas.map((p) => p.chat_id), ['@canal', '-100200']); assert.strictEqual(typeof paradas[0].message_id, 'number');
  assert.ok(m.post({ accion: 'encuesta_cerrar', clave: CLAVE, id: 'enc-1' }).ok);
  assert.strictEqual(m.cuenta('telegram_cerrar'), 2, 'cerrar dos veces no repite stopPoll');
  assert.deepStrictEqual(m.post({ accion: 'encuesta_estado', clave: CLAVE, id: 'enc-1' }).encuesta.votos, [6, 2, 4]);
  assert.match(m.post(encuesta()).error, /ya se cerró/);
  assert.match(m.post({ accion: 'encuesta_estado', clave: CLAVE, id: 'no-existe' }).error, /no está en la nube/);
});

prueba('encuesta_cerrar: si un chat falla sigue abierta y reintentar cierra solo ese; «already closed» pide anotar a mano', () => {
  const m = crearMundo(DOS_CHATS);
  m.post(encuesta());
  m.votosTg = { '@canal': [1, 1, 0], '-100200': [0, 2, 0] };
  m.fallos.telegram_cerrar = [{ texto: 'Bad Request: poll has already been closed', codigo: 400 }, { texto: 'Too Many Requests', codigo: 429 }];
  const r = m.post({ accion: 'encuesta_cerrar', clave: CLAVE, id: 'enc-1' }).encuesta;
  assert.match(r.chats['@canal'].error, /a mano/); assert.ok(r.chats['@canal'].cerrada);
  assert.match(r.chats['-100200'].error, /Too Many/); assert.strictEqual(r.estado, 'abierta');
  const r2 = m.post({ accion: 'encuesta_cerrar', clave: CLAVE, id: 'enc-1' }).encuesta;
  assert.strictEqual(r2.estado, 'cerrada'); assert.deepStrictEqual(r2.votos, [0, 2, 0]);
  assert.strictEqual(m.cuenta('telegram_cerrar'), 3);
});

prueba('revisar() cierra las encuestas con «cierra» vencido y deja las demás abiertas', () => {
  const m = crearMundo(TODAS);
  m.post(encuesta({ id: 'ya', cierra: '2026-11-14T10:30' }));
  m.post(encuesta({ id: 'luego', cierra: '2026-11-15T10:00' }));
  m.post(encuesta({ id: 'sin-fecha' }));
  m.votosTg = { '@canal': [3, 1, 0] };
  m.ctx.revisar();
  assert.strictEqual(m.doc('encuestas/ya').estado, 'abierta', 'aún no son las 10:30');
  m.adelantar(45);
  m.ctx.revisar();
  assert.strictEqual(m.doc('encuestas/ya').estado, 'cerrada'); assert.deepStrictEqual(m.doc('encuestas/ya').votos, [3, 1, 0]);
  assert.strictEqual(m.doc('encuestas/luego').estado, 'abierta'); assert.strictEqual(m.doc('encuestas/sin-fecha').estado, 'abierta');
  assert.strictEqual(m.cuenta('telegram_cerrar'), 1);
});

console.log(`\n${ok} pruebas bien, ${fallas} con fallas`);
process.exit(fallas ? 1 : 0);
