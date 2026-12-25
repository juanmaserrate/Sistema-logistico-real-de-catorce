process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
/**
 * Torre de Control 3D: prueba de integracion (PLAN 9.F). No abre la base, no sale a la red,
 * no importa ../src/index.
 *
 *   cd server && npx ts-node scripts/probar_torre_integracion.ts
 *
 * Cuatro controles:
 *  1. Servidor <-> demo: mismos nombres de campos en cada objeto (armarEnVivo vs escenarioEn(0)).
 *  2. Servidor <-> nucleo: la respuesta del servidor pasa por las puras del nucleo sin error.
 *  3. Demo <-> nucleo: contadores y orden de 8.3, tabla de 8.5, flota=25 (8.4) y dos novedades.
 *  4. La pagina: planificacion.html tiene lo de 9.F y no perdio lo que usan otras vistas.
 */
import * as fs from 'fs';
import * as path from 'path';
import { armarEnVivo, RespuestaTorre } from '../src/torreEnVivo';
import { DEPOSITO } from '../src/salidaReal';

let todo = true;
let cuantos = 0;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    cuantos++;
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const titulo = (t: string) => console.log('\n' + t);

// ─────────────────────────── La respuesta del servidor (3 unidades a mano) ───────────────────────────
const ahora = new Date('2026-12-14T13:05:20.412Z');
const ms = ahora.getTime();
const N = (m: number) => m / 111320;

function stop(id: number, seq: number, status: string, extra: any = {}): any {
    return {
        id, sequence: seq, plannedSequence: extra.plannedSequence !== undefined ? extra.plannedSequence : seq, status,
        actualArrival: extra.actualArrival || null, actualDeparture: extra.actualDeparture || null,
        isReturnToBase: !!extra.isReturnToBase, ruta: null,
        reasonCode: extra.reasonCode || null, retryCount: extra.retryCount || 0, retryLog: extra.retryLog || null,
        llegadaLat: extra.llegadaLat === undefined ? null : extra.llegadaLat, llegadaLng: extra.llegadaLng === undefined ? null : extra.llegadaLng,
        client: { name: extra.name || 'P' + id, address: extra.address || null,
            latitude: extra.lat === undefined ? -34.8 - id / 100000 : extra.lat, longitude: extra.lng === undefined ? -58.4 : extra.lng },
    };
}
const DEP = { name: 'REAL DE CATORCE', lat: DEPOSITO.lat, lng: DEPOSITO.lng, isReturnToBase: true };
const A = '0b6f6a52-3c1e-4d0a-9a51-2f1d7c3e8a10', B = '7d2c9e11-88aa-4b7f-b0c3-51e6a9f4d2c7', C = 'c41a7b90-5f3d-4e21-8d6a-0a9b3c2d1e4f';
const X = 'e9f0a1b2-0000-4c3d-9e8f-777766665555';

function entrada(): any {
    const usr = (id: string, username: string, fullName: string) => ({ id, username, fullName, role: 'DRIVER' });
    const tr = (id: number, reparto: string, bu: string, driver: string, extra: any = {}) => ({
        id, reparto, businessUnit: bu, driver, vehicle: null, auxiliar: null, auxiliar2: null, auxiliar3: null,
        status: 'OUT_OF_PLANT', vuelta: 1, rutas: [reparto], isManual: false, ...extra });
    // A: con todo (posicion, proxima, entregadas, no entregada, pospuesta, sin ubicar, reordenado)
    const paradasA = [
        stop(55014, 1, 'COMPLETED', { name: 'JI 912', lat: -34.8265, lng: -58.4011, actualArrival: '2026-12-14T10:31:05.000Z', actualDeparture: '2026-12-14T10:38:40.000Z', llegadaLat: -34.8265, llegadaLng: -58.4007 }),
        stop(55015, 2, 'COMPLETED', { name: 'EP 24', lat: -34.82105, lng: -58.3976, actualArrival: '2026-12-14T10:52:10.000Z', actualDeparture: '2026-12-14T11:03:30.000Z', llegadaLat: -34.8174, llegadaLng: -58.3976 }),
        stop(55016, 3, 'UNDELIVERABLE', { name: 'ES 5', lat: -34.8152, lng: -58.3941, actualArrival: '2026-12-14T11:20:00.000Z', actualDeparture: '2026-12-14T11:22:15.000Z', reasonCode: 'local_cerrado' }),
        stop(55017, 4, 'PENDING', { name: 'EP 61', lat: -34.8071, lng: -58.3899, plannedSequence: 5 }),
        stop(55018, 5, 'PENDING', { name: 'CEC 801', lat: null, lng: null, plannedSequence: 6 }),
        stop(55019, 6, 'RETRY', { name: 'JI 905', lat: -34.8102, lng: -58.3925, plannedSequence: 4, retryCount: 1, retryLog: [{ at: '2026-12-14T11:40:00Z', reason: 'pidio_mas_tarde' }] }),
        stop(55020, 7, 'PENDING', DEP),
    ];
    const rutas = [
        { id: 9123, tripId: 15234, status: 'IN_PROGRESS', driverId: A, actualStartTime: new Date('2026-12-14T09:40:12.000Z'), actualEndTime: null,
          reorderedAt: new Date('2026-12-14T11:30:00.000Z'), driver: usr(A, 'reparto6', 'Gomez Carlos'), vehicle: { plate: 'AB123CD' },
          trip: tr(15234, 'R6', 'SAE BROWN', 'GOMEZ CARLOS', { auxiliar: 'PEREZ LUIS' }), stops: paradasA },
        // B: dos viajes (R22 terminado y CDI en curso)
        { id: 9125, tripId: 15236, status: 'COMPLETED', driverId: B, actualStartTime: new Date('2026-12-14T09:10:00.000Z'), actualEndTime: new Date('2026-12-14T12:20:30.000Z'),
          reorderedAt: null, driver: usr(B, 'martin_lopez', 'Lopez Martin'), vehicle: { plate: 'AE456FG' },
          trip: tr(15236, 'R22', 'SAE BROWN', 'LOPEZ MARTIN', { status: 'COMPLETED' }),
          stops: [stop(55060, 1, 'COMPLETED', { name: 'EP 12', actualArrival: '2026-12-14T10:02:00.000Z' }), stop(55061, 2, 'COMPLETED', { name: 'JI 930', actualArrival: '2026-12-14T10:40:00.000Z' }),
                  stop(55062, 3, 'COMPLETED', { ...DEP, actualArrival: '2026-12-14T12:20:30.000Z' })] },
        { id: 9140, tripId: 15251, status: 'PLANNED', driverId: B, actualStartTime: null, actualEndTime: null,
          reorderedAt: null, driver: usr(B, 'martin_lopez', 'Lopez Martin'), vehicle: { plate: 'AE456FG' },
          trip: tr(15251, 'CDI', 'CDI', 'LOPEZ MARTIN', { vuelta: 2, status: 'PENDING' }),
          stops: [stop(55101, 1, 'ARRIVED', { name: 'CDI ARCO IRIS', lat: -34.7932, lng: -58.3748, actualArrival: '2026-12-14T12:59:10.000Z' }),
                  stop(55102, 2, 'PENDING', { name: 'CDI SOL NACIENTE', lat: -34.7881, lng: -58.3702 })] },
        // C: en viaje sin ningun punto de GPS
        { id: 9131, tripId: 15242, status: 'IN_PROGRESS', driverId: C, actualStartTime: new Date('2026-12-14T09:55:00.000Z'), actualEndTime: null,
          reorderedAt: null, driver: usr(C, 'reparto14', 'Diaz Raul'), vehicle: { plate: 'AD789HI' },
          trip: tr(15242, 'R14', 'SAE LOMAS', 'DIAZ RAUL'),
          stops: [stop(55201, 1, 'ARRIVED', { name: 'JI 915', lat: -34.7702, lng: -58.4051, actualArrival: '2026-12-14T12:53:00.000Z' }),
                  stop(55202, 2, 'PENDING', { name: 'EP 40', lat: -34.7655, lng: -58.4012 })] },
    ];
    const recientes: any[] = [];
    const fin = new Date('2026-12-14T13:05:18.000Z');
    for (let i = 0; i < 180; i++) {
        const atras = i * 2;
        const t = new Date(fin.getTime() - atras * 1000);
        if (t.getTime() < ms - 6 * 60000) break;
        recientes.push({ deviceId: 'r14_k3j9x0q2ab', deviceLabel: 'GOMEZ CARLOS', driverId: A, routeId: 9123,
            latitude: -34.81234 - N(atras * 8.9), longitude: -58.39121, accuracy: 8, speed: 8.9, heading: 147,
            timestamp: t, createdAt: new Date(t.getTime() + 1120), isActive: true });
    }
    for (let i = 0; i < 3; i++) {
        const t = new Date(new Date('2026-12-14T13:04:50.000Z').getTime() - i * 60000);
        recientes.push({ deviceId: 'r14_zz91kq00aa', deviceLabel: 'Reparto 31', driverId: X, routeId: null,
            latitude: DEPOSITO.lat, longitude: DEPOSITO.lng, accuracy: 14, speed: 0, heading: 0, timestamp: t, createdAt: new Date(t.getTime() + 1000), isActive: true });
    }
    recientes.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    const ultA = recientes.filter((r) => r.deviceId === 'r14_k3j9x0q2ab')[0];
    const ultimos = [
        { driverId: A, deviceId: ultA.deviceId, deviceLabel: ultA.deviceLabel, routeId: 9123, latitude: ultA.latitude, longitude: ultA.longitude,
          accuracy: 8, speed: 8.9, heading: 147, timestamp: ultA.timestamp, createdAt: ultA.createdAt, isActive: true,
          ultimaSenal: ultA.timestamp, ultimaLlegada: ultA.createdAt, ultimaPrecision: 8 },
        { driverId: B, deviceId: 'r14_p0m2n8v5cd', deviceLabel: 'LOPEZ MARTIN', routeId: 9140, latitude: -34.79336, longitude: -58.37495,
          accuracy: 12, speed: 0, heading: 0, timestamp: new Date('2026-12-14T12:58:40.000Z'), createdAt: new Date('2026-12-14T12:58:41.300Z'), isActive: true,
          ultimaSenal: new Date('2026-12-14T12:58:40.000Z'), ultimaLlegada: new Date('2026-12-14T12:58:41.300Z'), ultimaPrecision: 12 },
        { driverId: C, deviceId: null, deviceLabel: null, routeId: null, latitude: null, longitude: null, accuracy: null, speed: null, heading: null,
          timestamp: null, createdAt: null, isActive: null, ultimaSenal: null, ultimaLlegada: null, ultimaPrecision: null },
    ];
    const sueltos = [
        { id: 15270, reparto: 'R40', driver: null, vehicle: null, businessUnit: 'SAE', status: 'PENDING', isManual: false, linkedRoute: null },
    ];
    return {
        rutas, ultimos, recientes, sueltos,
        usuariosExtra: [{ id: X, username: 'reparto31', fullName: 'Reparto 31' }],
        conectados: [A, B],
        cortesDelDia: { 9123: { puntos: 5120, cortes: 1, seg: 240 }, 9125: { puntos: 3000, cortes: 1, seg: 90 }, 9131: { puntos: 0, cortes: 0, seg: 0 } },
        gps: { intervaloMs: 2000, distanciaM: 5 },
    };
}

// ─────────────────────────── Cargar la web con require (sin document) ───────────────────────────
const G: any = globalThis as any;
const publico = path.join(__dirname, '../public');
require(path.join(publico, 'js/r14-torre.js'));
require(path.join(publico, 'js/r14-torre-demo.js'));
const P = G.R14Torre && G.R14Torre.puras;
const Demo = G.R14TorreDemo;

// ─────────────────────────── 1. Servidor <-> demo ───────────────────────────
titulo('1. Servidor <-> demo: mismos nombres de campos');
let servidor: RespuestaTorre | null = null;
try { servidor = armarEnVivo(entrada(), ahora); } catch (e: any) { esperar('armarEnVivo no tira error', false, e && e.message); }
const demo0 = Demo.escenarioEn(0, { salud: true });   // el servidor ya manda salud y frescura

function esObjeto(x: any): boolean { return !!x && typeof x === 'object' && !Array.isArray(x); }
/** Union de las claves de todos los objetos de una lista (los null no cuentan). */
function claves(lista: any[]): string[] {
    const s = new Set<string>();
    for (const o of lista) if (esObjeto(o)) for (const k of Object.keys(o)) s.add(k);
    return Array.from(s).sort();
}
function grupos(r: any): Map<string, any[]> {
    const m = new Map<string, any[]>();
    const unidades: any[] = r.repartos || [];
    const viajes: any[] = [];
    const paradas: any[] = [];
    for (const u of unidades) for (const v of u.viajes || []) { viajes.push(v); for (const p of v.paradas || []) paradas.push(p); }
    const de = (campo: string, base: any[]) => base.map((x) => x && x[campo]).filter(esObjeto);
    m.set('raiz', [r]);
    m.set('resumen', [r.resumen]);
    m.set('deposito', [r.deposito]);
    m.set('reglas', [r.reglas]);
    m.set('gps', [r.gps]);
    m.set('unidad', unidades);
    m.set('viaje', viajes);
    m.set('viaje.conteo', de('conteo', viajes));
    m.set('parada', paradas);
    m.set('posicion', de('posicion', unidades));
    m.set('movimiento', de('movimiento', unidades));
    m.set('situacion', de('situacion', unidades));
    m.set('senal', de('senal', unidades));
    m.set('celular', de('celular', unidades));
    m.set('proxima', de('proxima', unidades));
    m.set('celularesSinViaje[]', r.celularesSinViaje || []);
    m.set('viajesSinCelular[]', r.viajesSinCelular || []);
    return m;
}
if (servidor) {
    const gs = grupos(servidor), gd = grupos(demo0);
    gs.forEach((lista, nombre) => {
        const ls = lista, ld = gd.get(nombre) || [];
        if (!ls.length || !ld.length) {
            esperar(nombre + ': hay datos de los dos lados para comparar', false, { servidor: ls.length, demo: ld.length });
            return;
        }
        const ks = claves(ls), kd = claves(ld);
        const soloS = ks.filter((k) => kd.indexOf(k) < 0), soloD = kd.filter((k) => ks.indexOf(k) < 0);
        esperar(nombre + ' (' + ks.length + ' campos)', !soloS.length && !soloD.length, { soloServidor: soloS, soloDemo: soloD });
    });
    // un nivel mas: los objetos dentro de senal (delDia) y de resumen (senal, paradas)
    const sub = (r: any, f: (r: any) => any[]) => claves(f(r));
    const pares: Array<[string, (r: any) => any[]]> = [
        ['senal.delDia', (r) => (r.repartos || []).map((u: any) => u.senal && u.senal.delDia).filter(esObjeto)],
        ['resumen.senal', (r) => [r.resumen && r.resumen.senal]],
        ['resumen.paradas', (r) => [r.resumen && r.resumen.paradas]],
    ];
    for (const [nombre, f] of pares) {
        const ks = sub(servidor, f), kd = sub(demo0, f);
        const soloS = ks.filter((k) => kd.indexOf(k) < 0), soloD = kd.filter((k) => ks.indexOf(k) < 0);
        esperar(nombre + ' (' + ks.length + ' campos)', ks.length > 0 && !soloS.length && !soloD.length, { soloServidor: soloS, soloDemo: soloD });
    }
}

// ─────────────────────────── 2. Servidor <-> nucleo ───────────────────────────
titulo('2. Servidor <-> nucleo: la respuesta pasa por las puras');
if (servidor) {
    const r = servidor;
    const ah = Date.parse(r.servidorAhora);
    let c: any = null;
    const sinError = (que: string, f: () => any) => {
        try { const x = f(); esperar(que + ' no tira error', true); return x; } catch (e: any) { esperar(que + ' no tira error', false, e && e.message); return null; }
    };
    c = sinError('contar', () => P.contar(r.repartos));
    esperar('contar().todos === resumen.repartos (' + r.resumen.repartos + ')', !!c && c.todos === r.resumen.repartos, c);
    esperar('contar(): paradas = resumen.paradas', !!c && c.paradasHechas === r.resumen.paradas.hechas && c.paradasTotal === r.resumen.paradas.total, [c, r.resumen.paradas]);
    for (const criterio of ['atencion', 'numero', 'senal', 'atraso']) {
        const o = sinError('ordenar ' + criterio, () => P.ordenar(r.repartos, criterio, ah));
        esperar('ordenar ' + criterio + ' devuelve las ' + r.repartos.length, !!o && o.length === r.repartos.length, o && o.length);
    }
    const ev = sinError('estadoVisible', () => r.repartos.map((u) => P.estadoVisible(u, u.senal.sinDatosSeg, 0)));
    const textosMalos = (ev || []).filter((e: any) => !e || !e.texto || /undefined|null|NaN/.test(e.texto));
    esperar('estadoVisible: todos con texto limpio', !!ev && !textosMalos.length, ev);
    const av = sinError('avisosDe', () => r.repartos.map((u) => P.avisosDe(u, 0, u.senal.sinDatosSeg)));
    const todosAv = ([] as any[]).concat(...(av || []));
    esperar('avisosDe: la unidad con todo tiene "sin entregar" y "para volver más tarde"',
        !!av && todosAv.some((a: any) => a.n === 5) && todosAv.some((a: any) => a.n === 6), todosAv.map((a: any) => a.texto));
    const hi = sinError('hechosIniciales', () => P.hechosIniciales(r));
    esperar('hechosIniciales: hay hechos y ninguno dice undefined/null/NaN', !!hi && hi.length > 0 && !hi.some((h: any) => /undefined|null|NaN/.test(h.texto)), hi && hi.map((h: any) => h.texto));
}

// ─────────────────────────── 3. Demo <-> nucleo ───────────────────────────
titulo('3. Demo <-> nucleo (8.3, 8.4, 8.5)');
{
    const filas: Array<[number, any]> = [
        [0, { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 31, paradasTotal: 90 }],
        [30, { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 32, paradasTotal: 90 }],
        [75, { todos: 10, enViaje: 8, conAviso: 4, sinSenal: 2, sinSalir: 1, terminaron: 1, paradasHechas: 33, paradasTotal: 90 }],
        [130, { todos: 10, enViaje: 9, conAviso: 4, sinSenal: 2, sinSalir: 0, terminaron: 1, paradasHechas: 34, paradasTotal: 90 }],
        [175, { todos: 10, enViaje: 9, conAviso: 5, sinSenal: 2, sinSalir: 0, terminaron: 1, paradasHechas: 34, paradasTotal: 90 }],
    ];
    const igual = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);
    for (const [t, esp] of filas) {
        const c = P.contar(Demo.escenarioEn(t).repartos);
        esperar('t=' + t + ': ' + [esp.todos, esp.enViaje, esp.conAviso, esp.sinSenal, esp.sinSalir, esp.terminaron].join(' / ') + ' · ' + esp.paradasHechas + ' de 90', igual(c, esp), c);
    }
    const r0 = Demo.escenarioEn(0);
    const orden = P.ordenar(r0.repartos, 'atencion', Date.parse(r0.servidorAhora)).filter((u: any) => u.estado !== 'terminado').map((u: any) => u.reparto);
    esperar('t=0: orden R14, R9, R15, R5, R12, R3, R7, CDI, R18', igual(orden, ['R14', 'R9', 'R15', 'R5', 'R12', 'R3', 'R7', 'CDI', 'R18']), orden);
    const c25 = P.contar(Demo.escenarioEn(0, { flota: 25 }).repartos);
    esperar('flota=25: 25 / 23 / 5 / 3 / 1 / 1 · 166 de 450',
        igual(c25, { todos: 25, enViaje: 23, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 166, paradasTotal: 450 }), c25);
    const h20 = P.hechosEntre(Demo.escenarioEn(19), Demo.escenarioEn(21)).map((h: any) => h.texto);
    esperar('hechosEntre(19, 21) da "R3 entregó en JARDIN DEMO 5"', h20.indexOf('R3 entregó en JARDIN DEMO 5') >= 0, h20);
    const h70 = P.hechosEntre(Demo.escenarioEn(69), Demo.escenarioEn(71)).map((h: any) => h.texto);
    esperar('hechosEntre(69, 71) da "R15 volvió a mandar ubicación"', h70.indexOf('R15 volvió a mandar ubicación') >= 0, h70);
}

// ─────────────────────────── 4. La pagina ───────────────────────────
titulo('4. planificacion.html');
{
    const html = fs.readFileSync(path.join(publico, 'planificacion.html'), 'utf8');
    const veces = (s: string) => html.split(s).length - 1;
    esperar('id="torre-root" aparece una sola vez', veces('id="torre-root"') === 1, veces('id="torre-root"'));
    esperar('id="control-viejo" aparece una sola vez', veces('id="control-viejo"') === 1, veces('id="control-viejo"'));
    const fns = ['onLiveLocationUpdate', 'initControlMap', 'loadControlLiveData', 'startControlAutoRefresh',
        'loadAllActiveRoutesPanel', 'startAllActiveRoutesPolling', 'loadControlTrailAllActive', 'loadControlTrailAndSummary'];
    for (const fn of fns) {
        const re = new RegExp('function ' + fn + '\\s*\\([^)]*\\)\\s*\\{\\s*\\n\\s*if \\(R14_TORRE_NUEVA\\) return;');
        const defs = html.split('function ' + fn + '(').length - 1;
        esperar(fn + ': una definición y la guardia como primera línea', defs === 1 && re.test(html), { defs });
    }
    esperar('no se carga r14-torre-demo.js', html.indexOf('r14-torre-demo') < 0);
    const orden = ['/js/r14-torre.js', '/js/r14-torre-panel.js', '/js/r14-torre-mapa.js'].map((s) => html.indexOf('<script src="' + s));
    esperar('los tres guiones con defer, en orden núcleo, panel, mapa',
        orden.every((i) => i > 0) && orden[0] < orden[1] && orden[1] < orden[2]
        && /<script src="\/js\/r14-torre\.js\?v=\w+" defer><\/script>/.test(html)
        && /<script src="\/js\/r14-torre-panel\.js\?v=\w+" defer><\/script>/.test(html)
        && /<script src="\/js\/r14-torre-mapa\.js\?v=\w+" defer><\/script>/.test(html), orden);
    esperar('los dos CSS de la Torre', /href="\/css\/r14-torre\.css\?v=\w+"/.test(html) && /href="\/css\/r14-torre-mapa\.css\?v=\w+"/.test(html));
    for (const f of ['getMapboxToken', 'ensureMapboxLoaded', 'checkExpiryAlerts']) {
        esperar('sigue definida ' + f, new RegExp('function ' + f + '\\s*\\(').test(html));
    }
    esperar('sigue MAPBOX_STYLE', /MAPBOX_STYLE/.test(html));
    esperar('interruptor R14_TORRE_NUEVA y r14TorreElegir', /const R14_TORRE_NUEVA_POR_DEFECTO = true;/.test(html) && /function r14TorreElegir\(nueva\)/.test(html));
    esperar('botón "Probar la Torre nueva" dentro de #control-viejo', (() => {
        const i = html.indexOf('id="control-viejo"'), j = html.indexOf('Probar la Torre nueva');
        return i > 0 && j > i && j - i < 1500;
    })());
    esperar('handleLogout destruye la Torre', /function handleLogout\(\)[\s\S]{0,900}R14Torre\.destruir\(\)/.test(html));
    esperar('showSection abre y cierra la Torre', /R14Torre\.abrir\(\{ raiz: document\.getElementById\('torre-root'\)/.test(html) && /R14Torre\.cerrar\(\)/.test(html));
    const css = fs.readFileSync(path.join(publico, 'css/planificacion.css'), 'utf8');
    esperar('planificacion.css: #main-view.torre-main', /#main-view\.torre-main\s*\{[^}]*overflow:\s*hidden/.test(css) && /#main-view\.torre-main #torre-root\s*\{\s*height:\s*100%/.test(css));
}

console.log('\n%d comprobaciones', cuantos);
console.log(todo ? 'TODO OK' : 'HAY FALLAS');
if (!todo) process.exitCode = 1;
