// sw.js — Partes IRV-10
const CACHE = 'irv10-v20260717c0';
const FILES = ['./','./index.html','./manifest.json','./icon.png','./lib/jspdf-2.5.1.umd.min.js','./lib/firebase-app-compat-10.12.0.js','./lib/firebase-firestore-compat-10.12.0.js','./lib/firebase-auth-compat-10.12.0.js'];
self.addEventListener('install', function(e){
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE).then(function(c){ return c.addAll(FILES); })
  );
});
self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(
        keys.filter(function(k){ return k !== CACHE; })
            .map(function(k){ return caches.delete(k); })
      );
    }).then(function(){
      return self.clients.claim();
    })
  );
});
// Copia de la página guardada en el móvil: primero './index.html' y, si no está, './'.
function paginaGuardada(){
  return caches.match('./index.html').then(function(r){ return r || caches.match('./'); });
}
self.addEventListener('fetch', function(e){
  if(e.request.mode === 'navigate'){
    var bustedUrl = e.request.url + (e.request.url.indexOf('?') >= 0 ? '&' : '?') + '_sw=' + Date.now();
    // Abre SIEMPRE la copia guardada en el movil, sin esperar a la red (asi abre al instante aunque haya datos o Wi-Fi sin internet real).
    // Por detras, si hay internet, se baja la version mas reciente y se renuevan las copias guardadas ('./index.html' y './', las dos a la
    // vez para que no queden de versiones distintas): la proxima vez que se abra la app se usa la nueva, sin que el tecnico lo note.
    // Si no hay copia guardada (la primera vez), se espera a la red como siempre.
    var refrescar = fetch(bustedUrl, {cache: 'no-store'}).then(function(r){
      if(!r.ok) return r;
      var c1 = r.clone(), c2 = r.clone(), c3 = r.clone();
      return caches.open(CACHE).then(function(c){
        return Promise.all([c.put(e.request, c1), c.put('./index.html', c2), c.put('./', c3)]);
      }).then(function(){ return r; });
    });
    e.waitUntil(refrescar.catch(function(){}));
    e.respondWith(paginaGuardada().then(function(g){
      if(g){ refrescar.catch(function(){}); return g; }
      return refrescar.catch(function(){ return Response.error(); });
    }));
    return;
  }
  // La comprobación de versión de la app (_cb=...) tiene que ir SIEMPRE a la red: si fallara y se contestara con la copia guardada, la app
  // creería que hay una versión nueva y se recargaría sin conexión.
  if(e.request.url.indexOf('_cb=') >= 0){
    e.respondWith(fetch(e.request));
    return;
  }
  e.respondWith(
    caches.match(e.request).then(function(r){
      return r || fetch(e.request).catch(function(){
        return caches.match('./');
      });
    })
  );
});

// ===== Envio de partes y tareas pendientes con la app en segundo plano o cerrada (Background Sync) =====
// La app apunta en IndexedDB ('irv-cola') lo que va a enviar (js/25-cola-envio.js) y pide un "sync". Cuando vuelve internet el navegador
// despierta este service worker, que envia lo apuntado al servidor por su API REST usando la sesion del tecnico (el "refresh token" que la app
// guarda con cada envio). Lo enviado se quita de la cola; lo que falle se queda y se reintenta, y ademas la app lo envia ella sola al abrirse.
// Cada envio escribe siempre sobre el mismo documento, asi que repetirlo no duplica nada.
var COLA_BD = 'irv-cola';
function colaAbrir(){
  return new Promise(function(ok, ko){
    var r = indexedDB.open(COLA_BD, 2);
    r.onupgradeneeded = function(){
      var d = r.result;
      if(!d.objectStoreNames.contains('partes')) d.createObjectStore('partes', {keyPath: 'clave'});
      if(!d.objectStoreNames.contains('tareas')) d.createObjectStore('tareas', {keyPath: 'clave'});
      if(!d.objectStoreNames.contains('registro')) d.createObjectStore('registro', {keyPath: 'id', autoIncrement: true});
    };
    r.onsuccess = function(){ ok(r.result); };
    r.onerror = function(){ ko(r.error); };
  });
}
function colaTodos(db, almacen){
  return new Promise(function(ok, ko){ var q = db.transaction(almacen, 'readonly').objectStore(almacen).getAll(); q.onsuccess = function(){ ok(q.result); }; q.onerror = function(){ ko(q.error); }; });
}
function colaQuitar(db, almacen, clave){
  return new Promise(function(ok, ko){ var t = db.transaction(almacen, 'readwrite'); t.objectStore(almacen).delete(clave); t.oncomplete = function(){ ok(); }; t.onerror = function(){ ko(t.error); }; });
}
// Valores al formato del servidor (API REST de Firestore)
function colaValor(v){
  if(v === null) return {nullValue: null};
  if(typeof v === 'boolean') return {booleanValue: v};
  if(typeof v === 'number'){ if(!isFinite(v)) return {nullValue: null}; return Number.isInteger(v) ? {integerValue: String(v)} : {doubleValue: v}; }
  if(typeof v === 'string') return {stringValue: v};
  if(Array.isArray(v)) return {arrayValue: {values: v.filter(function(x){ return x !== undefined; }).map(colaValor)}};
  if(typeof v === 'object') return {mapValue: {fields: colaCampos(v)}};
  return {nullValue: null};
}
function colaCampos(o){
  var f = {};
  Object.keys(o).forEach(function(k){ if(o[k] !== undefined) f[k] = colaValor(o[k]); });
  return f;
}
function colaRuta(k){ return /^[A-Za-z_][A-Za-z_0-9]*$/.test(k) ? k : '`' + k.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`'; }
// Cambia el "refresh token" de la sesion por un token de acceso valido (uno por sesion y envio)
function colaToken(ses, cache){
  if(cache[ses.refreshToken]) return cache[ses.refreshToken];
  cache[ses.refreshToken] = fetch('https://securetoken.googleapis.com/v1/token?key=' + encodeURIComponent(ses.apiKey), {
    method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'},
    body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(ses.refreshToken)
  }).then(function(r){ if(!r.ok) throw new Error('token ' + r.status); return r.json(); }).then(function(j){ return j.id_token; });
  return cache[ses.refreshToken];
}
function colaBase(ses){ return 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(ses.projectId) + '/databases/(default)/documents'; }
function colaPeticion(url, token, cuerpo, metodo){
  return fetch(url, {method: metodo, headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}, body: JSON.stringify(cuerpo)}).then(function(r){
    if(r.ok) return r;
    return r.text().then(function(t){ var e = new Error('firestore ' + r.status + ' ' + t.slice(0, 160)); e.estado = r.status; throw e; });
  });
}
// Parte: se escriben solo los campos que trae (igual que el guardado normal con "merge")
function colaEnviarParte(it, token){
  var campos = colaCampos(it.datos);
  var mascara = Object.keys(campos).map(function(k){ return 'updateMask.fieldPaths=' + encodeURIComponent(colaRuta(k)); }).join('&');
  return colaPeticion(colaBase(it.ses) + '/partes/' + encodeURIComponent(it.docId) + (mascara ? '?' + mascara : ''), token, {fields: campos}, 'PATCH');
}
// Tarea nueva: solo si todavia no existe (si ya existe es que llego, y no se pisa lo que otros hayan comentado despues).
// Comentario o cierre: cambia sus campos y anade el comentario solo si no estaba (arrayUnion), sobre una tarea que debe existir.
function colaEnviarTarea(it, token){
  if(it.op === 'crear') return colaPeticion(colaBase(it.ses) + '/tareasPendientes/' + encodeURIComponent(it.id) + '?currentDocument.exists=false', token, {fields: colaCampos(it.datos)}, 'PATCH');
  var campos = colaCampos(it.campos);
  var escritura = {
    update: {name: 'projects/' + it.ses.projectId + '/databases/(default)/documents/tareasPendientes/' + it.id, fields: campos},
    updateMask: {fieldPaths: Object.keys(campos).map(colaRuta)},
    updateTransforms: [{fieldPath: 'comentarios', appendMissingElements: {values: [colaValor(it.comentario)]}}],
    currentDocument: {exists: true}
  };
  return colaPeticion(colaBase(it.ses) + ':commit', token, {writes: [escritura]}, 'POST');
}
function colaAvisar(n){
  if(!n) return Promise.resolve();
  return self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(function(l){
    l.forEach(function(c){ try { c.postMessage({tipo: 'irv-cola-enviada', n: n}); } catch(x) {} });
  });
}
// Anota en el registro (lo ve la app tocando la version en la pantalla de entrada) lo que ha hecho este envio. Nunca debe estropear el envio.
function colaAnotar(notas){
  return colaAbrir().then(function(db){
    return new Promise(function(ok){
      var t = db.transaction('registro', 'readwrite'), st = t.objectStore('registro');
      notas.forEach(function(x){ st.put({ts: Date.now(), origen: 'sw', texto: String(x).slice(0, 300)}); });
      t.oncomplete = function(){ db.close(); ok(); }; t.onerror = t.onabort = function(){ db.close(); ok(); };
    });
  }).catch(function(){});
}
// Al volver la conexion el movil avisa de que hay red ANTES de que este lista (la radio aun se esta enganchando): el primer intento suele fallar
// con "Failed to fetch". En vez de rendirse y esperar los ~5 minutos que tarda el navegador en reintentar, se reintenta aqui mismo, con esperas
// cortas, mientras el fallo sea de red (un error del servidor, como un 403, no se reintenta).
var COLA_ESPERAS = [5000, 10000, 20000, 30000];
function colaEsFalloDeRed(e){ return !!e && !e.estado && (e instanceof TypeError || /Failed to fetch|NetworkError|Load failed|network/i.test(String(e.message || e))); }
// Una pasada por la cola: devuelve {enviados, fallos, red} (red = alguno de los fallos fue de red)
function colaUnaPasada(notas){
  return colaAbrir().then(function(db){
    return Promise.all([colaTodos(db, 'partes'), colaTodos(db, 'tareas')]).then(function(r){
      notas.push('en cola: ' + r[0].length + ' parte(s), ' + r[1].length + ' tarea(s)');
      var trabajo = [];
      r[0].forEach(function(it){ trabajo.push({almacen: 'partes', it: it, enviar: colaEnviarParte}); });
      r[1].forEach(function(it){ trabajo.push({almacen: 'tareas', it: it, enviar: colaEnviarTarea}); });
      if(!trabajo.length){ db.close(); return {enviados: 0, fallos: 0, red: false}; }
      var cache = {}, enviados = 0, fallos = 0, red = false, cadena = Promise.resolve();
      trabajo.forEach(function(w){
        cadena = cadena.then(function(){
          if(!w.it.ses || !w.it.ses.refreshToken || !w.it.ses.apiKey || !w.it.ses.projectId){ fallos++; notas.push('SIN SESION apuntada: ' + w.almacen + ' ' + w.it.clave + ' (lo enviara la app al abrirse)'); return; }
          return colaToken(w.it.ses, cache).then(function(tok){ return w.enviar(w.it, tok); }).then(function(){
            enviados++; notas.push('ENVIADO ' + w.almacen + ' ' + w.it.clave); return colaQuitar(db, w.almacen, w.it.clave);
          }).catch(function(e){
            var yaEnviada = e && e.estado === 409 && w.almacen === 'tareas' && w.it.op === 'crear';  // ya existia: llego antes
            var tareaBorrada = e && e.estado === 404 && w.almacen === 'tareas' && w.it.op === 'comentar'; // la tarea ya no existe: no hay donde comentar
            if(yaEnviada || tareaBorrada){ if(yaEnviada) enviados++; notas.push((yaEnviada ? 'YA EXISTIA ' : 'TAREA BORRADA, se descarta ') + w.almacen + ' ' + w.it.clave); return colaQuitar(db, w.almacen, w.it.clave); }
            fallos++; if(colaEsFalloDeRed(e)) red = true;
            notas.push('ERROR ' + w.almacen + ' ' + w.it.clave + ': ' + (e && e.message || e));
          });
        });
      });
      return cadena.then(function(){ db.close(); return {enviados: enviados, fallos: fallos, red: red}; });
    });
  });
}
function colaEnviarTodo(){
  var notas = ['sync recibido: el navegador despierta al service worker'], total = 0;
  function pasada(n){
    return colaUnaPasada(notas).then(function(r){
      total += r.enviados;
      return colaAvisar(r.enviados).then(function(){
        if(r.fallos && r.red && n < COLA_ESPERAS.length){
          notas.push('sin red utilizable todavia: reintento en ' + (COLA_ESPERAS[n] / 1000) + ' s (intento ' + (n + 2) + ')');
          return new Promise(function(ok){ setTimeout(ok, COLA_ESPERAS[n]); }).then(function(){ return pasada(n + 1); });
        }
        if(r.fallos) throw new Error('quedan ' + r.fallos + ' sin enviar');
        return total;
      });
    });
  }
  return pasada(0).then(function(n){
    notas.push('fin: ' + n + ' enviado(s)');
    return colaAnotar(notas).then(function(){ return n; });
  }, function(e){
    notas.push('fin con fallo: ' + (e && e.message || e) + ' (el navegador reintentara mas tarde)');
    return colaAnotar(notas).then(function(){ throw e; });
  });
}self.addEventListener('sync', function(e){
  if(e.tag === 'irv-enviar') e.waitUntil(colaEnviarTodo()); // si falla algo, la promesa rechaza y el navegador vuelve a intentarlo mas tarde
});
