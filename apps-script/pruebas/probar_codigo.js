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
    fallos: {},               // red -> [mensajes de error para las próximas llamadas]
    reloj: Date.parse('2026-11-14T15:00:00Z'), // 10:00 en Bogotá
    sigId: 1,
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
      if (url.includes('api.telegram.org')) return red('telegram', { ok: true, result: { message_id: 77 } });
      if (url.includes('graph.facebook.com')) {
        if (/\/photos$/.test(url)) return red('facebook', { id: 'foto1', post_id: 'pag_post1' });
        if (/\/media$/.test(url)) {
          const historia = op.payload && op.payload.media_type === 'STORIES';
          return red(historia ? 'instagram_historia' : 'instagram', { id: 'cont' + (m.sigId++) });
        }
        if (/status_code/.test(url)) return respuesta(200, { status_code: 'FINISHED' });
        if (/media_publish$/.test(url)) return respuesta(200, { id: 'ig' + (m.sigId++) });
        if (/\/me\?/.test(url)) return respuesta(200, { id: m.props.FB_PAGE_ID, name: 'Tazón para Dos' });
      }
      throw new Error('URL no simulada (la prueba NO debe salir a internet): ' + url);
    },
  };
  const archivo = (id) => ({
    getId: () => id, setSharing() {}, setDescription() {}, setTrashed(v) { m.archivos[id].papelera = v; },
    getBlob: () => ({ getBytes: () => [1, 2, 3], getContentType: () => 'image/jpeg' }),
    getParents: () => { let d = false; return { hasNext: () => !d, next: () => { d = true; return carpetaRaiz; } }; },
  });
  const carpetaRaiz = {
    getId: () => 'carpeta1', getUrl: () => 'https://drive/carpeta1',
    getFoldersByName: () => ({ hasNext: () => true, next: () => carpetaRaiz }), createFolder: () => carpetaRaiz,
    createFile(blob) { const id = 'arch' + (m.sigId++); m.archivos[id] = { nombre: blob.nombre, papelera: false }; return archivo(id); },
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
      getFolderById: () => carpetaRaiz, getFoldersByName: () => ({ hasNext: () => true, next: () => carpetaRaiz }),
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

console.log(`\n${ok} pruebas bien, ${fallas} con fallas`);
process.exit(fallas ? 1 : 0);
