process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
/**
 * Prueba la salud de los celulares (src/saludCelular.ts) y como la usa la
 * Torre (src/torreEnVivo.ts). No abre la base ni sale a la red.
 *
 *   cd server && npx ts-node scripts/probar_salud_celular.ts
 */
import {
    saludDe, limpiarEstado, limpiarLatido, seMovioSinPuntos, latidoConfirmaQuieto, reinicioVigente,
    guardarEstadoCelular, leerEstados, leerReinicio, FilaEstadoCelular, UltimoPunto,
} from '../src/saludCelular';
import { armarEnVivo, consultarEnVivo, registrarRutasTorre } from '../src/torreEnVivo';

let todo = true, cuantos = 0;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    cuantos++;
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const titulo = (t: string) => console.log('\n' + t);

const ahora = new Date('2026-12-28T13:00:00.000Z');
const hace = (seg: number) => new Date(ahora.getTime() - seg * 1000);
const N = (m: number) => m / 111320;       // metros hacia el norte, en grados
const LAT = -34.7, LNG = -58.35;           // lejos del deposito

const fila = (x: Partial<FilaEstadoCelular> = {}): FilaEstadoCelular => ({
    deviceId: 'cel1', driverId: 'd1', permiso: 'siempre', ubicacionPrendida: true, gpsCorriendo: true,
    enPantalla: false, appVersion: '1.0', bateria: null, cargando: null, informadoEn: hace(20),
    latidoEn: null, latidoLat: null, latidoLng: null, latidoPrecisionM: null, ultimoPuntoEn: null, ...x });
const late = (seg: number, metros = 0, acc: number | null = 10) =>
    ({ latidoEn: hace(seg), latidoLat: LAT + N(metros), latidoLng: LNG, latidoPrecisionM: acc });
const punto = (seg: number): UltimoPunto => ({ lat: LAT, lng: LNG, t: hace(seg) });
const quieto = (seg: number) => ({ estado: 'detenido', desde: hace(seg) });
const andando = { estado: 'en_movimiento', desde: null };

titulo('1. La causa y el texto de cada caso');
{
    let s = saludDe(null, punto(10), andando, ahora);
    esperar('app vieja con datos: sin_informar, al día', s.causa === 'sin_informar' && s.frescura === 'al_dia' && s.texto === 'Al día' && !s.informado && !s.late && s.permiso === null, s);
    s = saludDe(fila({ permiso: 'no' }), null, null, ahora);
    esperar('sin permiso', s.causa === 'sin_permiso' && s.frescura === 'sin_datos' && s.texto === 'Sin datos hoy' && s.datoHaceSeg === null, s);
    s = saludDe(fila({ permiso: 'en_uso' }), punto(10), andando, ahora);
    esperar('permiso "en uso" con datos: aviso preventivo, al día', s.causa === 'sin_permiso_siempre' && s.frescura === 'al_dia', s);
    s = saludDe(fila({ ubicacionPrendida: false }), punto(400), null, ahora);
    esperar('ubicación apagada', s.causa === 'ubicacion_apagada' && s.texto === 'Sin datos hace 6 min', s);
    s = saludDe(fila(late(40)), punto(22 * 60), quieto(22 * 60), ahora);
    esperar('estacionado con latido: Detenido · al día, ok', s.causa === 'ok' && s.texto === 'Detenido · al día' && s.datoHaceSeg === 40 && s.puntoHaceSeg === 1320 && s.latidoHaceSeg === 40 && s.late, s);
    s = saludDe(fila({ ...late(40), gpsCorriendo: false }), punto(600), quieto(600), ahora);
    esperar('late, sin puntos y gpsCorriendo false: gps_cortado', s.causa === 'gps_cortado' && s.frescura === 'al_dia', s);
    s = saludDe(fila(late(40, 900)), punto(600), null, ahora);
    esperar('late a 900 m del último punto: gps_cortado', s.causa === 'gps_cortado', s);
    s = saludDe(fila(late(600)), punto(600), quieto(600), ahora);
    esperar('nada hace 10 min: no_responde', s.causa === 'no_responde' && s.texto === 'Sin datos hace 10 min', s);
    s = saludDe(null, punto(600), quieto(600), ahora);
    esperar('app vieja y nada hace 10 min: no_responde', s.causa === 'no_responde' && !s.informado, s);
    esperar('atrasado', saludDe(fila(), punto(200), null, ahora).texto === 'Atrasado 3 min');
    esperar('más de una hora', saludDe(fila(), punto(65 * 60), null, ahora).texto === 'Sin datos hace 1 h 05 min');
    esperar('quieto hace menos de 3 min: Al día', saludDe(fila(), punto(5), quieto(170), ahora).texto === 'Al día');
    esperar('quieto 3 min con punto fresco: Detenido · al día', saludDe(fila(), punto(5), quieto(180), ahora).texto === 'Detenido · al día');
    s = saludDe(fila(late(20 * 3600)), null, null, ahora);
    esperar('un latido de ayer no cuenta', !s.late && s.latidoHaceSeg === null, s);
}

titulo('2. Latido contra último punto');
{
    const l = (seg: number, m: number, acc: number | null = 10) => ({ lat: LAT + N(m), lng: LNG, acc, t: hace(seg) });
    esperar('a 200 m y más nuevo: se movió', seMovioSinPuntos(l(10, 200), punto(100)));
    esperar('a 100 m: no', !seMovioSinPuntos(l(10, 100), punto(100)));
    esperar('más viejo que el punto: no', !seMovioSinPuntos(l(200, 900), punto(100)));
    esperar('ubicación por antena (800 m de precisión): no prueba nada', !seMovioSinPuntos(l(10, 900, 800), punto(100)) && !latidoConfirmaQuieto(l(10, 0, 800), punto(100)));
    esperar('un latido 5 s después del punto no prueba que paró', !latidoConfirmaQuieto(l(95, 20), punto(100)) && latidoConfirmaQuieto(l(40, 20), punto(100)));
}

titulo('3. Lo que llega se valida y se recorta');
{
    const e = limpiarEstado({ permiso: 'siempre', ubicacionPrendida: 'true', gpsCorriendo: 1, enPantalla: false, appVersion: 'v'.repeat(500), bateria: 140, cargando: true, deviceId: 'otro', reinicioPedidoEn: 'x' });
    esperar('solo booleanos de verdad, textos cortos, batería 0-100 y nada de campos ajenos', JSON.stringify(e) === JSON.stringify({ permiso: 'siempre', enPantalla: false, cargando: true, appVersion: 'v'.repeat(80) }), e);
    esperar('batería 55,4 -> 55', (limpiarEstado({ bateria: 55.4 }) as any).bateria === 55);
    esperar('basura -> null', [null, 'x', [], {}, { permiso: 'todo' }].every((x) => limpiarEstado(x) === null));
    const t = hace(5).toISOString();
    esperar('latido bueno', limpiarLatido({ lat: LAT, lng: LNG, acc: 9, t }, ahora.toISOString(), ahora)!.t.toISOString() === t);
    const atras = (seg: number) => new Date(ahora.getTime() - 3 * 3600000 - seg * 1000).toISOString();
    esperar('reloj del celular 3 h atrasado: se corrige', limpiarLatido({ lat: LAT, lng: LNG, t: atras(5) }, atras(0), ahora)!.t.toISOString() === t);
    esperar('hora del futuro: la del servidor', limpiarLatido({ lat: LAT, lng: LNG, t: hace(-900).toISOString() }, null, ahora)!.t.getTime() === ahora.getTime());
    esperar('coordenadas malas -> null', [{ lat: 0, lng: 0 }, { lat: 95, lng: 1 }, { lat: '1', lng: 1 }, null].every((x) => limpiarLatido(x, null, ahora) === null));
    esperar('orden de reinicio: vale 10 minutos', reinicioVigente(hace(599), ahora) === hace(599).toISOString() && reinicioVigente(hace(601), ahora) === null && reinicioVigente(null, ahora) === null);
}

// ─────────────────────────── En la Torre ───────────────────────────
const crudo = (seg: number, extra: any = {}) => ({ deviceId: 'cel1', deviceLabel: 'R8', driverId: 'd1', routeId: 1, latitude: LAT, longitude: LNG,
    accuracy: 8, speed: 0, heading: 0, timestamp: hace(seg), createdAt: hace(seg - 1), isActive: true, ...extra });
const ruta = (id: number, driverId: string, extra: any = {}) => ({ id, tripId: id, status: 'IN_PROGRESS', driverId, actualStartTime: hace(7200), actualEndTime: null, reorderedAt: null,
    driver: { id: driverId, username: 'reparto' + id, fullName: 'Chofer ' + id, role: 'DRIVER' }, vehicle: null,
    trip: { id, reparto: 'R' + id, businessUnit: 'SAE', status: 'OUT_OF_PLANT', vuelta: 1, rutas: [], isManual: false },
    stops: [{ id: id * 10, sequence: 1, status: 'PENDING', client: { name: 'EP 1', address: null, latitude: -34.6, longitude: -58.4 } }], ...extra });
const ultimo = (seg: number, extra: any = {}) => { const c = crudo(seg, extra); return { ...c, ultimaSenal: c.timestamp, ultimaLlegada: c.createdAt, ultimaPrecision: c.accuracy }; };
const entrada = (seg: number, estados: any[] | undefined, extra: any = {}): any => ({ rutas: [ruta(1, 'd1')], ultimos: [ultimo(seg, extra)], recientes: [], sueltos: [], usuariosExtra: [],
    conectados: [], cortesDelDia: null, gps: { intervaloMs: 2000, distanciaM: 5 }, estados });

titulo('4. En la Torre');
{
    let u = armarEnVivo(entrada(50 * 60, undefined), ahora).repartos[0];
    esperar('app vieja, quieto 50 min: sin señal como hoy', u.senal.nivel === 'sin_senal' && u.senal.causa === 'detenido_largo' && u.salud.causa === 'no_responde', u.senal);
    u = armarEnVivo(entrada(50 * 60, [fila(late(30))]), ahora).repartos[0];
    esperar('quieto 50 min y late: buena señal, al día', u.senal.nivel === 'buena' && u.movimiento.estado === 'detenido' && u.salud.texto === 'Detenido · al día' && u.senal.sinDatosSeg === 2999, [u.senal, u.salud]);
    const rapido = { speed: 8 };
    u = armarEnVivo(entrada(240, undefined, rapido), ahora).repartos[0];
    esperar('app vieja, venía andando y calló: sin señal como hoy', u.senal.causa === 'cortado' && u.movimiento.estado === 'sin_datos', u.senal);
    u = armarEnVivo(entrada(240, [fila(late(30, 20))], rapido), ahora).repartos[0];
    esperar('venía andando, frenó y late ahí: detenido, con señal', u.senal.nivel !== 'sin_senal' && u.movimiento.estado === 'detenido' && u.salud.texto === 'Detenido · al día', [u.senal, u.movimiento]);
    u = armarEnVivo(entrada(600, [fila(late(30, 2000))]), ahora).repartos[0];
    esperar('late a 2 km del último punto: sin señal y gps_cortado', u.senal.nivel === 'sin_senal' && u.movimiento.estado === 'sin_datos' && u.salud.causa === 'gps_cortado', [u.senal, u.salud]);
    u = armarEnVivo(entrada(50 * 60, [fila(late(400))]), ahora).repartos[0];
    esperar('dejó de latir hace más de 5 min: vuelve la regla de siempre', u.senal.nivel === 'sin_senal' && u.salud.frescura === 'sin_datos', u.senal);
    u = armarEnVivo({ ...entrada(10, [fila({ permiso: 'no' })]), ultimos: [] }, ahora).repartos[0];
    esperar('sin ningún punto, el estado se encuentra por el chofer: sin_permiso', u.salud.causa === 'sin_permiso' && u.posicion === null, u.salud);
    u = armarEnVivo(entrada(10, [fila(), fila({ deviceId: 'cel2', permiso: 'no', informadoEn: hace(1) })]), ahora).repartos[0];
    esperar('otro celular del chofer no tapa al que está mandando', u.salud.causa === 'ok', u.salud);

    // Sin latido, parado no manda puntos: es lo normal en cada escuela
    u = armarEnVivo(entrada(420, undefined), ahora).repartos[0];
    esperar('app vieja, parado y callado 7 min: al día, sin culpar al celular', u.senal.nivel === 'buena' && u.salud.frescura === 'al_dia' && u.salud.texto === 'Detenido · al día' && u.salud.causa === 'sin_informar' && u.salud.datoHaceSeg! > 400, u.salud);
    u = armarEnVivo(entrada(420, [fila({ permiso: 'en_uso' })]), ahora).repartos[0];
    esperar('con permiso «mientras se usa», parado 7 min: al día, con el aviso del permiso', u.salud.frescura === 'al_dia' && u.salud.causa === 'sin_permiso_siempre', u.salud);
    u = armarEnVivo(entrada(20 * 60 + 10, undefined), ahora).repartos[0];
    esperar('parado y callado 20 min: atrasado', u.senal.nivel === 'debil' && u.salud.frescura === 'atrasado' && u.salud.texto === 'Atrasado 20 min', [u.senal, u.salud]);
    u = armarEnVivo(entrada(50 * 60, undefined), ahora).repartos[0];
    esperar('50 min: ahí sí, sin datos', u.salud.frescura === 'sin_datos', u.salud);
    u = armarEnVivo(entrada(420, undefined, rapido), ahora).repartos[0];
    esperar('venía andando y calló hace 7 min: sin datos', u.salud.frescura === 'sin_datos' && u.salud.causa === 'no_responde', u.salud);

    const varios = entrada(10, [fila(late(30))]);
    varios.rutas = [ruta(1, 'd1'), ruta(2, 'd2'), ruta(3, 'd3'), ruta(4, 'd4', { actualStartTime: null, status: 'PLANNED' })];
    varios.ultimos = [ultimo(10), ultimo(170, { driverId: 'd2', deviceId: 'cel2', speed: 8 }), ultimo(900, { driverId: 'd3', deviceId: 'cel3', speed: 8 })];
    const r = armarEnVivo(varios, ahora);
    esperar('frescura: solo cuenta los que están en viaje', JSON.stringify(r.frescura) === JSON.stringify({ al_dia: 1, atrasado: 1, sin_datos: 1, pctAlDia: 33 }), r.frescura);
    varios.rutas = [ruta(4, 'd4', { actualStartTime: null, status: 'PLANNED' })];
    esperar('sin repartos en viaje: pctAlDia null', armarEnVivo(varios, ahora).frescura.pctAlDia === null);
}

(async () => {
    titulo('5. La tabla (base de mentira)');
    const avisoOriginal = console.warn;
    const avisos: string[] = [];
    console.warn = (...a: any[]) => { avisos.push(a.join(' ')); };
    try {
        const pedidos: any[] = [];
        const base = { estadoCelular: { upsert: async (q: any) => { pedidos.push(q); } } };
        const d = { deviceId: 'cel1', driverId: null, deviceLabel: 'R8', estado: null, latido: null, ultimoPuntoEn: null };
        esperar('sin nada que guardar no va a la base', !(await guardarEstadoCelular(base, d, ahora)) && pedidos.length === 0);
        await guardarEstadoCelular(base, { ...d, latido: { lat: LAT, lng: LNG, acc: null, t: hace(5) } }, ahora);
        const up = pedidos[0].update;
        esperar('solo latido: no toca informadoEn, ultimoPuntoEn ni borra el chofer', up.latidoLat === LAT && !('informadoEn' in up) && !('ultimoPuntoEn' in up) && !('driverId' in up) && pedidos[0].create.deviceId === 'cel1', pedidos[0]);
        await guardarEstadoCelular(base, { ...d, driverId: 'd1', estado: { permiso: 'siempre' }, ultimoPuntoEn: hace(3) }, ahora);
        const u2 = pedidos[1].update;
        esperar('con estado: informadoEn = ahora, chofer y último punto', u2.informadoEn === ahora && u2.driverId === 'd1' && u2.ultimoPuntoEn.getTime() === hace(3).getTime() && !('latidoEn' in u2), u2);
        const rota = { estadoCelular: { upsert: async () => { throw new Error('caida'); }, findMany: async () => { throw new Error('caida'); }, findUnique: async () => { throw new Error('caida'); } } };
        esperar('con la base caída no tira error', (await guardarEstadoCelular(rota, { ...d, ultimoPuntoEn: ahora }, ahora)) === false
            && (await leerEstados(rota, ['cel1'], [])).length === 0 && (await leerReinicio(rota, 'cel1', ahora)) === null && (await leerEstados({}, ['cel1'], [])).length === 0);
        esperar('avisa una sola vez por minuto', avisos.length === 1, avisos);

        let consultas = 0, pedida: any = null;
        const e = entrada(50 * 60, []);
        const prisma = {
            route: { findMany: async () => e.rutas }, trip: { findMany: async () => [] }, user: { findMany: async () => [] },
            $queryRaw: async (p: TemplateStringsArray) => (p.join('?').indexOf('LATERAL') >= 0 ? e.ultimos : []),
            estadoCelular: { findMany: async (q: any) => { consultas++; pedida = q; return [fila(late(30))]; } },
        };
        const deps = { prisma, leerConfigGps: async () => ({ intervaloMs: 2000, distanciaM: 5 }), cortesDeGps: async () => ({}), conectados: () => [] as string[] };
        const r = await consultarEnVivo(deps, ahora);
        esperar('la Torre lee los estados en UNA consulta y los usa', consultas === 1 && r.repartos[0].salud.late && r.repartos[0].senal.nivel === 'buena', [consultas, pedida]);
        const sinTabla = await consultarEnVivo({ ...deps, prisma: { ...prisma, estadoCelular: rota.estadoCelular } }, ahora);
        esperar('si la tabla falla, la Torre sale igual', sinTabla.repartos.length === 1 && !sinTabla.repartos[0].salud.informado);
        const { leerTorre } = registrarRutasTorre({ get() { /* nada */ } }, { ...deps, requireAuth: (_a, _b, n) => n(), io: null, verificarToken: async () => null });
        const antes = consultas;
        const [a, b] = [await leerTorre(), await leerTorre()];
        esperar('leerTorre devuelve la Torre armada y usa el guardado de 2 s', a === b && consultas === antes + 1 && a.repartos.length === 1, consultas - antes);
    } catch (e: any) {
        esperar('sin excepciones', false, String((e && e.stack) || e));
    }
    console.warn = avisoOriginal;
    console.log('\n%d comprobaciones', cuantos);
    console.log(todo ? '\nTODO OK\n' : '\nHAY ERRORES\n');
    process.exit(todo ? 0 : 1);
})();
