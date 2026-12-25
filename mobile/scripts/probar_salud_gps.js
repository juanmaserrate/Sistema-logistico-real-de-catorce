/**
 * Prueba la salud del GPS (src/saludGps.ts), el estado dentro de los lotes
 * (src/gpsLote.ts) y el latido (src/latido.ts) sin celular: el almacenamiento,
 * la red y lo nativo son de mentira.
 *
 *   cd mobile && node scripts/probar_salud_gps.js
 */
const ts = require('typescript');
const fs = require('fs');
const path = require('path');
const Module = require('module');

// ── Celular de mentira ──
const almacen = new Map();
const AsyncStorage = {
    getItem: async (k) => (almacen.has(k) ? almacen.get(k) : null),
    setItem: async (k, v) => { almacen.set(k, v); },
    removeItem: async (k) => { almacen.delete(k); },
    multiGet: async (ks) => ks.map((k) => [k, almacen.has(k) ? almacen.get(k) : null]),
};
const cel = { frente: 'granted', fondo: 'granted', prendida: true, tareas: new Map(), falla: null, consultas: 0 };
const Location = {
    Accuracy: { Balanced: 3 },
    getForegroundPermissionsAsync: async () => {
        cel.consultas++;
        if (cel.falla === 'error') throw new Error('nativo');
        if (cel.falla === 'cuelga') return new Promise(() => {});
        return { status: cel.frente };
    },
    getBackgroundPermissionsAsync: async () => ({ status: cel.fondo }),
    hasServicesEnabledAsync: async () => cel.prendida,
    hasStartedLocationUpdatesAsync: async (t) => cel.tareas.has(t),
    startLocationUpdatesAsync: async (t, o) => { cel.tareas.set(t, o); },
    stopLocationUpdatesAsync: async (t) => { cel.tareas.delete(t); },
};
const definidas = {};
const AppState = { currentState: 'active' };
let red = 'ok';
const pedidos = [];
global.fetch = async (url, opts) => {
    if (red === 'caida') throw new TypeError('Network request failed');
    pedidos.push({ url, ...JSON.parse(opts.body) });
    return { ok: true, status: 200 };
};

const CLAVES = {
    apiBase: 'apiBase', driverId: 'driverId', driverName: 'driverName', deviceId: 'deviceId',
    activeRouteId: 'ruta', gpsConfig: 'config', gpsLoteQueue: 'cola',
};
const falsos = {
    'react-native': { AppState },
    '@react-native-async-storage/async-storage': { __esModule: true, default: AsyncStorage },
    'expo-location': Location,
    'expo-updates': { runtimeVersion: '1.0.0', updateId: 'a1b2c3d4-0000-0000-0000-000000000000' },
    'expo-task-manager': { defineTask: (n, f) => { definidas[n] = f; } },
    './config': { STORAGE_KEYS: CLAVES },
    './locationTask': { BACKGROUND_LOCATION_TASK: 'r14-background-location' },
};
const cargados = {};
function cargar(rel) {
    if (cargados[rel]) return cargados[rel].exports;
    const archivo = path.join(__dirname, '..', 'src', rel + '.ts');
    const js = ts.transpileModule(fs.readFileSync(archivo, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 } }).outputText;
    const m = cargados[rel] = new Module(archivo);
    m.require = (id) => falsos[id] || cargar(id.replace('./', ''));
    m._compile(js, archivo);
    return m.exports;
}
const s = cargar('saludGps');
const g = cargar('gpsLote');
const l = cargar('latido');

let todo = true;
const esperar = (que, ok, detalle) => {
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const igual = (que, r, esperado) => esperar(que, JSON.stringify(r) === JSON.stringify(esperado), r);

// El reloj se adelanta a mano para no esperar de verdad
const relojReal = Date.now;
let adelanto = 0;
Date.now = () => relojReal() + adelanto;
const punto = () => ({ lat: -34.8, lng: -58.4, acc: 5, spd: 8, hdg: 90, t: new Date(Date.now()).toISOString(), r: 7 });
const quien = { deviceId: 'cel-1', deviceLabel: 'Reparto 9', driverId: 'ch-9' };
const ubicacion = () => ({ locations: [{ timestamp: Date.now(), coords: { latitude: -34.8, longitude: -58.4, accuracy: 20 } }] });

(async () => {
    const bien = { permiso: 'siempre', ubicacionPrendida: true, preparado: true };

    console.log('\n1. Que falta');
    igual('todo bien', s.queFalta(bien), []);
    igual('permiso «mientras se usa»', s.queFalta({ ...bien, permiso: 'en_uso' }), ['permiso']);
    igual('sin permiso', s.queFalta({ ...bien, permiso: 'no' }), ['permiso']);
    igual('ubicacion apagada', s.queFalta({ ...bien, ubicacionPrendida: false }), ['ubicacion']);
    igual('bateria sin declarar', s.queFalta({ ...bien, preparado: undefined }), ['bateria']);
    igual('falta todo, en el orden de la pantalla', s.queFalta({ permiso: 'no', ubicacionPrendida: false }), ['ubicacion', 'permiso', 'bateria']);

    console.log('\n2. ¿Arranco o abro «Preparar el celular»?');
    const nada = { permiso: 'no', ubicacionPrendida: false, preparado: false };
    igual('interruptor apagado y falta todo: arranca como siempre', s.decidirArranque(false, nada), 'arrancar');
    igual('interruptor prendido y todo bien', s.decidirArranque(true, bien), 'arrancar');
    igual('interruptor prendido, permiso «mientras se usa»', s.decidirArranque(true, { ...bien, permiso: 'en_uso' }), 'preparar');
    igual('interruptor prendido, ubicacion apagada', s.decidirArranque(true, { ...bien, ubicacionPrendida: false }), 'preparar');
    igual('solo falta la bateria: no frena', s.decidirArranque(true, { ...bien, preparado: false }), 'arrancar');
    igual('no se pudo leer el estado: no frena', s.decidirArranque(true, null), 'arrancar');

    console.log('\n3. Autorreparacion y orden de reinicio');
    const cortado = { corriendo: false, fichadoHoy: true, salidaFichadaHoy: false, hayViajeAbierto: true };
    igual('ficho y se apago: reparar', s.hayQueReparar(cortado), true);
    igual('ya esta andando', s.hayQueReparar({ ...cortado, corriendo: true }), false);
    igual('no ficho', s.hayQueReparar({ ...cortado, fichadoHoy: false }), false);
    igual('ya ficho salida', s.hayQueReparar({ ...cortado, salidaFichadaHoy: true }), false);
    igual('sin viajes abiertos', s.hayQueReparar({ ...cortado, hayViajeAbierto: false }), false);
    const mudo = { sinPuntosMs: 6 * 60000, lejosM: 900, desdeUltimoReinicioMs: 1e9 };
    igual('figura prendido, 6 min sin puntos y a 900 m: esta mudo', s.gpsMudo(mudo), true);
    igual('6 min sin puntos pero en el mismo lugar: esta parado', s.gpsMudo({ ...mudo, lejosM: 40 }), false);
    igual('4 min sin puntos: se espera', s.gpsMudo({ ...mudo, sinPuntosMs: 4 * 60000 }), false);
    igual('ya se reinicio hace 9 min: no se repite', s.gpsMudo({ ...mudo, desdeUltimoReinicioMs: 9 * 60000 }), false);
    igual('ningun punto desde que abrio la app', s.gpsMudo({ ...mudo, lejosM: null }), true);
    igual('metros entre dos puntos', Math.round(s.metrosEntre({ lat: -34.8, lng: -58.4 }, { lat: -34.801, lng: -58.4 })), 111);
    const a = '2026-12-22T10:00:00.000Z', b = '2026-12-22T10:05:00.000Z';
    igual('orden nueva sin ninguna aplicada', s.ordenMasNueva(a, null), true);
    igual('orden mas nueva', s.ordenMasNueva(b, a), true);
    igual('la misma orden no se repite', s.ordenMasNueva(a, a), false);
    igual('una mas vieja no se aplica', s.ordenMasNueva(a, b), false);
    igual('sin orden o con basura', [s.ordenMasNueva(null, a), s.ordenMasNueva('x', a)], [false, false]);

    console.log('\n4. Leer el estado');
    cel.tareas.set('r14-background-location', {});
    igual('todo concedido', await s.leerEstadoCelular(), {
        permiso: 'siempre', ubicacionPrendida: true, gpsCorriendo: true, enPantalla: true, appVersion: '1.0.0+a1b2c3d4', preparado: false,
    });
    cel.fondo = 'denied'; AppState.currentState = 'background';
    let e = await s.leerEstadoCelular();
    esperar('dentro de los 20 s no vuelve a consultar', cel.consultas === 1 && e.permiso === 'siempre', cel.consultas);
    esperar('pero «en pantalla» es siempre el de ahora', e.enPantalla === false, e);
    adelanto += 21000;
    igual('a los 21 s vuelve a mirar', (await s.leerEstadoCelular()).permiso, 'en_uso');
    cel.frente = 'denied';
    igual('con «fresco» mira en el momento', (await s.leerEstadoCelular({ fresco: true })).permiso, 'no');
    await s.marcarPreparado();
    igual('«Ya lo hice» queda guardado', (await s.leerEstadoCelular()).preparado, true);

    console.log('\n5. El estado viaja en cada lote y nunca lo frena');
    await g.enviarEnLotes('https://x', quien, [punto()]);
    igual('el lote lleva el estado', pedidos[0].estado && pedidos[0].estado.permiso, 'no');
    esperar('queda anotada la ultima entrega del GPS', g.ultimaEntregaGps().lugar && g.ultimaEntregaGps().lugar.lat === -34.8);
    adelanto += 21000; cel.falla = 'error';
    await g.enviarEnLotes('https://x', quien, [punto()]);
    esperar('si leer el estado falla, el lote sale igual', pedidos.length === 2 && pedidos[1].points.length === 1 && !pedidos[1].estado, pedidos[1]);
    adelanto += 21000; cel.falla = 'cuelga';
    let t0 = relojReal();
    await g.enviarEnLotes('https://x', quien, [punto()]);
    esperar('si el sistema se cuelga, sale en medio segundo', pedidos.length === 3 && relojReal() - t0 < 900, relojReal() - t0);
    t0 = relojReal();
    await g.enviarEnLotes('https://x', quien, [punto()]);
    esperar('y el siguiente no vuelve a esperar', pedidos.length === 4 && relojReal() - t0 < 100, relojReal() - t0);
    await new Promise((ok) => setTimeout(ok, 3100));
    adelanto += 21000; cel.falla = null;
    await g.enviarEnLotes('https://x', quien, [punto()]);
    esperar('cuando el sistema contesta, el estado vuelve', !!pedidos[4].estado, pedidos[4]);

    console.log('\n6. Latido');
    const cfg = { latido: true, latidoCadaMs: 60000 };
    await l.ajustarLatido(cfg);
    esperar('sin «todo el tiempo» no se prende', !cel.tareas.has('r14-latido'));
    cel.frente = cel.fondo = 'granted';
    await l.ajustarLatido({ ...cfg, latido: false });
    esperar('con el interruptor apagado no se prende', !cel.tareas.has('r14-latido'));
    await l.ajustarLatido(cfg);
    const o = cel.tareas.get('r14-latido');
    esperar('se prende con 60 s / 0 m y sin otro aviso fijo', o && o.timeInterval === 60000 && o.distanceInterval === 0 && !o.foregroundService, o);
    esperar('la tarea principal no se toca', cel.tareas.has('r14-background-location'));
    almacen.set('apiBase', 'https://x/'); almacen.set('driverId', 'ch-9'); almacen.set('driverName', 'Reparto 9');
    almacen.set('deviceId', 'cel-1'); almacen.set('ruta', '7'); almacen.set('config', JSON.stringify(cfg));
    pedidos.length = 0;
    const latir = () => definidas['r14-latido']({ data: ubicacion(), error: null });
    await latir();
    const p = pedidos[0] || {};
    esperar('manda al mismo lugar, sin puntos, con latido y estado',
        p.url === 'https://x/api/v1/tracking/lote' && p.points.length === 0 && p.latido.lat === -34.8 && p.latido.acc === 20 && !!p.latido.t && !!p.estado, p);
    esperar('con el mismo celular, chofer y ruta', p.deviceId === 'cel-1' && p.driverId === 'ch-9' && p.routeId === 7, p);
    await latir();
    esperar('dos seguidos: sale uno solo', pedidos.length === 1, pedidos.length);
    adelanto += 60000; red = 'caida';
    await latir();
    esperar('sin señal se pierde y no se encola', !almacen.has('cola') && (await g.puntosEnCola()) === 0);
    adelanto += 60000; red = 'ok';
    await latir();
    esperar('el siguiente sale normal', pedidos.length === 2, pedidos.length);
    almacen.set('config', JSON.stringify({ latido: false }));
    adelanto += 60000;
    await latir();
    esperar('si se apaga el interruptor, no manda y se apaga sola', pedidos.length === 2 && !cel.tareas.has('r14-latido'));

    almacen.set('config', JSON.stringify(cfg));
    cel.tareas.set('r14-latido', {});
    almacen.delete('driverId');
    adelanto += 60000;
    await latir();
    esperar('si cerro sesion, no manda y se apaga sola', pedidos.length === 2 && !cel.tareas.has('r14-latido'));
    await l.informarEstado();
    esperar('sin sesion tampoco informa el estado', pedidos.length === 2);
    almacen.set('driverId', 'ch-9');

    console.log('\n7. Avisar el estado cuando el GPS no entrega nada');
    cel.prendida = false;
    await l.informarEstado();
    const inf = pedidos[2] || {};
    esperar('ubicacion apagada: sale el estado, sin puntos ni latido', inf.points && inf.points.length === 0 && !inf.latido && inf.estado.ubicacionPrendida === false && inf.driverId === 'ch-9', inf);
    red = 'caida';
    await l.informarEstado();
    esperar('sin señal no rompe', pedidos.length === 3);

    console.log(todo ? '\nTODO OK\n' : '\nHAY ERRORES\n');
    process.exit(todo ? 0 : 1);
})();
