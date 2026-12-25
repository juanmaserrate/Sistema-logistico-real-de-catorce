process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
/**
 * Prueba la vista dedicada de un reparto (src/torreReparto.ts): recorrido con
 * huecos, paradas, eventos, resumen y el endpoint con una base de mentira.
 * No abre la base ni sale a la red. Usa ademas los dias reales guardados en
 * respaldos/gps-linea-base-2026-12 (solo los lee; si no estan, los saltea).
 *
 *   cd server && npx ts-node scripts/probar_torre_reparto.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import {
    armarReparto, armarRecorrido, limpiarPuntos, medirRecorrido, ratosQuieto, textoHueco, fechaValida,
    registrarRutasReparto, MAX_PUNTOS_RECORRIDO,
} from '../src/torreReparto';
import { puntoDeFila, PuntoVivo } from '../src/torreEnVivo';
import { DEPOSITO } from '../src/salidaReal';
import { distanciaMetros } from '../src/gpsLotes';
import { RespuestaReparto } from '../src/contratosTorre';

let todo = true, cuantos = 0;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    cuantos++;
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const titulo = (t: string) => console.log('\n' + t);

const DIA = '2026-12-14';
const base = Date.parse(DIA + 'T11:00:00.000Z');              // 08:00 de Buenos Aires
const hora = (min: number) => new Date(base + min * 60000);
const M = 1 / 111320;                                         // un metro en grados de latitud
const lejos = (m: number) => DEPOSITO.lat + m * M;            // m metros al norte del deposito
const fila = (min: number, metros: number, spd: number | null = 8, extra: any = {}) =>
    ({ deviceId: 'cel1', latitude: lejos(metros), longitude: DEPOSITO.lng, accuracy: 8, speed: spd, timestamp: hora(min), ...extra });
/** Un punto cada 10 s, de `m0` a `m1` metros. */
const andar = (min0: number, min1: number, m0: number, m1: number, extra: any = {}) => {
    const out: any[] = [], n = Math.round((min1 - min0) * 6);
    for (let i = 0; i <= n; i++) out.push(fila(min0 + i / 6, m0 + ((m1 - m0) * i) / n, m0 === m1 ? 0 : 8, extra));
    return out;
};
const vivos = (fs_: any[]) => fs_.map(puntoDeFila).filter((p) => !!p) as PuntoVivo[];

const parada = (id: number, orden: number, metros: number | null, extra: any = {}) => ({
    id, sequence: orden, plannedSequence: null, status: 'PENDING', actualArrival: null, actualDeparture: null,
    isReturnToBase: false, ruta: null, reasonCode: null, retryCount: 0, retryLog: null, llegadaLat: null, llegadaLng: null,
    client: { name: 'EP ' + id, address: 'Calle ' + id, latitude: metros === null ? null : lejos(metros), longitude: metros === null ? null : DEPOSITO.lng }, ...extra,
});
const ruta = (stops: any[], extra: any = {}, trip: any = {}) => ({
    id: 10, tripId: 100, status: 'IN_PROGRESS', driverId: 'd1', actualStartTime: hora(0), actualEndTime: null, reorderedAt: null,
    driver: { username: 'R8', fullName: 'Reparto 8' }, vehicle: { plate: 'AB123CD' },
    trip: { reparto: 'R8', businessUnit: 'SAE LANUS, SAM', driver: 'PEREZ JUAN', vehicle: null, status: 'OUT_OF_PLANT', vuelta: 1, rutas: ['R8', 'SAM 1'], isManual: false, ...trip },
    stops, ...extra,
});
const unidades = new Map<string, string>([['R8', 'SAE LANUS'], ['SAM 1', 'SAM']]);
const armar = (rutas: any[], puntos: any[], ahora: Date, dia = DIA) =>
    armarReparto({ driverId: 'd1', dia, rutas, puntos, unidadPorRuta: unidades, enVivo: { driverId: 'd1', posicion: null } as any }, ahora) as RespuestaReparto;
const cuantosPuntos = (r: { puntos: any[] }[]) => r.reduce((n, t) => n + t.puntos.length, 0);

function probarRecorrido() {
    titulo('Recorrido y huecos');
    let r = armarRecorrido(limpiarPuntos(vivos([...andar(0, 5, 0, 2400), ...andar(17, 22, 5800, 8000)])));
    esperar('anda, 12 min sin GPS a 3,4 km, sigue: gps + hueco + gps', r.map((t) => t.tipo).join() === 'gps,hueco,gps', r.map((t) => t.tipo));
    esperar('texto del hueco', r[1].texto === 'Sin GPS 12 min (3,4 km)', r[1].texto);
    esperar('minutos, metros y solo los dos extremos', r[1].minutos === 12 && Math.abs((r[1].metros as number) - 3400) < 10 && r[1].puntos.length === 2, r[1]);
    r = armarRecorrido(limpiarPuntos(vivos([...andar(0, 5, 0, 2400), ...andar(25, 30, 2450, 4000)])));
    esperar('20 min callado a 50 m: detenido, no es hueco', r.length === 1 && r[0].tipo === 'gps', r.map((t) => t.tipo));
    const m = medirRecorrido(limpiarPuntos(vivos([...andar(0, 5, 0, 2400), ...andar(25, 30, 2450, 4000)])));
    esperar('esos 20 min cuentan como detenido', Math.round(m.segDetenido / 60) === 20 && Math.round(m.segAndando / 60) === 10 && m.pctConGps === 100, m);
    esperar('hueco corto: en segundos', textoHueco(45, 600) === 'Sin GPS 45 s (600 m)', textoHueco(45, 600));
    esperar('sin puntos: recorrido vacio y sin porcentaje', armarRecorrido([]).length === 0 && medirRecorrido([]).pctConGps === null);

    // Una L con una esquina, un punto por segundo, y 20 min quieto con temblor
    const l: any[] = [];
    for (let i = 0; i <= 3600; i++) {
        const m1 = Math.min(i * 8, 14400), m2 = Math.max(0, i * 8 - 14400);
        l.push(fila(i / 60, m1, 8, { longitude: DEPOSITO.lng + m2 * M / Math.cos(DEPOSITO.lat * Math.PI / 180) }));
    }
    const fin = l[l.length - 1];
    for (let i = 1; i <= 1200; i++) l.push({ ...fin, latitude: fin.latitude + ((i * 7) % 9 - 4) * M, speed: 0.1, timestamp: hora(60 + i / 60) });
    const limpios = limpiarPuntos(vivos(l));
    const rr = armarRecorrido(limpios);
    esperar('4.800 puntos quedan en pocos', cuantosPuntos(rr) < 50, cuantosPuntos(rr));
    esperar('sin perder la esquina', rr[0].puntos.some((p) => distanciaMetros({ lat: p[0], lng: p[1] }, { lat: lejos(14400), lng: DEPOSITO.lng }) < 15));
    esperar('ni el momento en que freno', rr[0].puntos.some((p) => Math.abs(p[2] - hora(60).getTime()) < 5000));
    esperar('el temblor quieto no suma km (28,8 km)', Math.abs(medirRecorrido(limpios).metros - 28800) < 100, medirRecorrido(limpios).metros);

    const dos = limpiarPuntos(vivos([...andar(0, 5, 0, 2400), ...andar(17, 22, 5800, 8000),
        ...andar(3, 16, 9000, 9000, { deviceId: 'cel2' }).slice(0, 6), ...andar(6, 16, 2500, 5700, { deviceId: 'cel2' }).slice(0, 50)]));
    esperar('un segundo celular tapa el hueco y no hace zigzag', dos.every((p, i) => i === 0 || distanciaMetros(dos[i - 1], p) < 1000)
        && armarRecorrido(dos).filter((t) => t.tipo === 'hueco' && (t.minutos as number) > 5).length === 0, armarRecorrido(dos).map((t) => t.texto || t.tipo));
    esperar('un rebote del GPS a 30 km se saca', limpiarPuntos(vivos([...andar(0, 2, 0, 900), fila(2.2, 30000), ...andar(2.5, 5, 1000, 2000)])).every((p) => p.lat < lejos(3000)));
    esperar('un pico de velocidad suelto no es la maxima', medirRecorrido(vivos([fila(0, 0), fila(0.1, 50), fila(0.2, 100, 40), fila(0.3, 150)])).velocidadMaxKmh === 29);
    esperar('quieto 16 min se detecta, 14 no', ratosQuieto(vivos(andar(0, 16, 900, 900))).length === 1 && ratosQuieto(vivos(andar(0, 14, 900, 900))).length === 0);
}

function probarArmado() {
    titulo('Un dia en curso');
    const stops = [
        parada(1, 1, 2400, { plannedSequence: 2, status: 'COMPLETED', ruta: 'R8', actualArrival: hora(5), actualDeparture: hora(15) }),
        parada(2, 2, 4400, { plannedSequence: 1, status: 'UNDELIVERABLE', reasonCode: 'local_cerrado', ruta: 'SAM 1', actualArrival: hora(20), actualDeparture: hora(40) }),
        parada(3, 3, 6400, { status: 'RETRY', retryCount: 1, retryLog: [{ at: hora(45).toISOString(), reason: 'no_habia_nadie', note: null }], ruta: 'SAM 1' }),
        parada(4, 4, null, { ruta: 'R8' }),
        parada(5, 5, 8400, { ruta: 'R8' }),
        parada(9, 6, 0, { isReturnToBase: true }),
    ];
    // Quieto 20 min a mitad de camino (3.400 m), lejos de toda parada
    const puntos = [...andar(-60, -1, 0, 0), ...andar(0, 5, 0, 2400), ...andar(5.2, 15, 2400, 2400), ...andar(15.2, 20, 2420, 4400),
        ...andar(20.2, 40, 4400, 4400), ...andar(40.2, 45, 4420, 5400), ...andar(45.2, 65, 5400, 5400)];
    const ahora = hora(66);
    const r = armar([ruta(stops)], puntos, ahora);
    esperar('cabecera', r.esHoy && r.reparto === 'R8' && r.chofer === 'PEREZ JUAN' && r.usuarioApp === 'R8' && r.vehiculo === 'AB123CD' && r.estado === 'en_viaje', r);
    esperar('trae la ficha en vivo', !!r.enVivo && r.enVivo.driverId === 'd1');
    esperar('todas las paradas, deposito al final', r.paradas.map((p) => p.id).join() === '1,2,3,4,5,9', r.paradas.map((p) => p.id));
    esperar('orden planificado (o el orden, si no hay)', r.paradas.map((p) => p.ordenPlan).join() === '2,1,3,4,5,6', r.paradas.map((p) => p.ordenPlan));
    esperar('minutos en cada parada', r.paradas[0].minutosEnParada === 10 && r.paradas[1].minutosEnParada === 20 && r.paradas[2].minutosEnParada === null);
    esperar('unidad de cada parada', r.paradas[0].unidad === 'SAE LANUS' && r.paradas[1].unidad === 'SAM' && r.paradas[5].unidad === null, r.paradas.map((p) => p.unidad));
    // 1.000 m x 1,35 a 22 km/h = 3,7 min; +15 (EP 3) +15 (EP 4, sin ubicar) + 2.000 m (7,4) = 41
    esperar('estimadas encadenadas', r.paradas[2].etaMin === 4 && r.paradas[3].etaMin === null && r.paradas[4].etaMin === 41, r.paradas.map((p) => p.etaMin));
    esperar('hora estimada de Buenos Aires', r.paradas[2].etaHora === '09:10', r.paradas[2].etaHora);
    esperar('las hechas no llevan estimada; el deposito si', r.paradas[0].etaMin === null && (r.paradas[5].etaMin as number) > 41);
    esperar('lo de antes de arrancar no entra en el recorrido', r.recorrido[0].desde >= hora(0).toISOString(), r.recorrido[0].desde);
    const ev = r.eventos.map((e) => e.texto);
    console.log(r.eventos.map((e) => '       ' + e.t.slice(11, 16) + ' ' + e.tipo + ': ' + e.texto).join('\n'));
    esperar('eventos', ev.indexOf('Arrancó R8') === 0 && ev.indexOf('Entregó en EP 1') > 0 && ev.indexOf('No entregó en EP 2: local cerrado') > 0
        && ev.indexOf('Dejó para más tarde EP 3: no había nadie') > 0, ev);
    esperar('un solo «detenido»: ni las paradas ni el deposito cuentan', r.eventos.filter((e) => e.tipo === 'detenido').length === 1, ev);
    esperar('en orden de hora', r.eventos.every((e, i) => i === 0 || r.eventos[i - 1].t <= e.t));
    esperar('resumen', r.resumen.minEnViaje === 66 && r.resumen.paradasHechas === 2 && r.resumen.paradasTotal === 5 && Math.abs((r.resumen.km as number) - 5.4) < 0.11 && r.resumen.cortes === 0, r.resumen);

    titulo('El mismo dia, ya terminado y mirado al dia siguiente');
    const cerrada = ruta(stops.map((s) => ({ ...s })), { status: 'COMPLETED', actualEndTime: hora(50) });
    const v = armar([cerrada], puntos, hora(24 * 60));
    esperar('sin ficha en vivo ni estimadas', !v.esHoy && v.enVivo === null && v.paradas.every((p) => p.etaMin === null && p.etaHora === null));
    esperar('lo de despues del cierre no se muestra', v.recorrido[v.recorrido.length - 1].hasta <= hora(50).toISOString() && v.resumen.minEnViaje === 50, v.resumen);
    esperar('termina con «fin»', v.estado === 'terminado' && v.eventos[v.eventos.length - 1].texto === 'Terminó R8');

    titulo('Casos raros');
    const corte = armar([ruta([parada(1, 1, 9000)])], [...andar(0, 5, 0, 2400), ...andar(17, 22, 5800, 8000)], hora(22));
    esperar('corte largo: se corta y vuelve', corte.eventos.map((e) => e.tipo).join() === 'inicio,corte_gps,vuelve_gps'
        && corte.eventos[1].texto === 'Se cortó el GPS: 12 min sin datos (3,4 km)', corte.eventos);
    esperar('resumen del corte', corte.resumen.cortes === 1 && corte.resumen.minSinGps === 12 && corte.resumen.pctConGps === 45.5 && Math.abs((corte.resumen.km as number) - 8) < 0.11, corte.resumen);
    const marcada = { status: 'COMPLETED', actualArrival: hora(65), actualDeparture: hora(66), llegadaLat: lejos(9000), llegadaLng: DEPOSITO.lng, llegadaPrecision: 10 };
    const muerto = armar([ruta([parada(1, 1, 9000, marcada)])], andar(0, 5, 0, 2400), hora(70));
    esperar('se cortó a los 5 min y marcó lejos a la hora: 60 min sin GPS', muerto.resumen.minSinGps === 60 && muerto.resumen.cortes === 1 && (muerto.resumen.pctConGps as number) < 10, muerto.resumen);
    const nada = armar([ruta([parada(1, 1, 900)])], [], hora(30));
    esperar('en viaje sin un solo punto', nada.recorrido.length === 0 && nada.resumen.km === null && nada.resumen.pctConGps === null && nada.resumen.minEnViaje === 30, nada.resumen);
    const sinFichar = armar([ruta([parada(1, 1, 2400, { status: 'COMPLETED', actualArrival: hora(5), actualDeparture: hora(6) })], { actualStartTime: null })],
        [...andar(-60, -50, 9000, 0), ...andar(-49, -0.2, 0, 0), ...andar(0, 5, 0, 2400)], hora(7));
    esperar('sin fichar: arranca la ultima vez que estuvo en el deposito', sinFichar.recorrido[0].desde >= hora(-1).toISOString(), sinFichar.recorrido[0].desde);
    esperar('dos viajes: los dos en la lista y las paradas de los dos', (() => {
        const x = armar([ruta([parada(1, 1, 900)]), ruta([parada(2, 1, 900)], { id: 11, actualStartTime: null }, { vuelta: 2 })], [], hora(1));
        return x.viajes.length === 2 && x.paradas.length === 2 && x.paradas[1].etaMin === null;
    })());
    esperar('viaje manual: como si no tuviera', armar([ruta([], {}, { isManual: true })], [], hora(0)) === null);
    esperar('fechas', fechaValida('2026-12-22') && !fechaValida('2026-02-30') && !fechaValida('22/12/2026') && !fechaValida('2026-1-2'));
}

function probarDiasReales() {
    titulo('Dias reales (1 de cada 5 puntos, sin las paradas)');
    const dir = path.join(__dirname, '..', '..', 'respaldos', 'gps-linea-base-2026-12', 'gps');
    const leer = (nombre: string): RespuestaReparto | null => {
        const f = path.join(dir, nombre + '.json');
        if (!fs.existsSync(f)) { console.log('  --   falta ' + f + ', se saltea'); return null; }
        const puntos = JSON.parse(fs.readFileSync(f, 'utf8')).puntos.map((q: any[]) =>
            ({ latitude: q[0], longitude: q[1], timestamp: q[2], speed: q[4], deviceId: q[5], accuracy: null }));
        const dia = nombre.slice(0, 10);
        const t0 = Date.now();
        // Sin horas marcadas: se mira todo lo que mando el celular ese dia
        const r = armar([ruta([], { actualStartTime: null, status: 'COMPLETED' })], puntos, new Date(dia + 'T23:00:00.000Z'), dia);
        const s = r.resumen;
        console.log('  %s: %d puntos, %d dibujados en %d tramos (%d huecos), %d ms', nombre, puntos.length, cuantosPuntos(r.recorrido), r.recorrido.length, r.recorrido.filter((t) => t.tipo === 'hueco').length, Date.now() - t0);
        console.log('       %s km · en viaje %d · andando %d · detenido %d · sin GPS %d min · con GPS %s%% · %d cortes · max %s km/h', s.km, s.minEnViaje, s.minAndando, s.minDetenido, s.minSinGps, s.pctConGps, s.cortes, s.velocidadMaxKmh);
        for (const t of r.recorrido.filter((x) => x.tipo === 'hueco').slice(0, 4)) console.log('       ' + t.desde.slice(11, 16) + ' UTC ' + t.texto);
        esperar(nombre + ': no pasa de ' + MAX_PUNTOS_RECORRIDO + ' puntos', cuantosPuntos(r.recorrido) <= MAX_PUNTOS_RECORRIDO, cuantosPuntos(r.recorrido));
        esperar(nombre + ': tramos en orden', r.recorrido.every((t, i) => t.desde <= t.hasta && (i === 0 || r.recorrido[i - 1].hasta <= t.desde)));
        esperar(nombre + ': andando + detenido + sin GPS = en viaje', Math.abs(s.minAndando + s.minDetenido + s.minSinGps - s.minEnViaje) <= 2, s);
        return r;
    };
    const bueno = leer('2026-12-22_R6');
    if (bueno) esperar('R6 22/12, dia bueno', (bueno.resumen.pctConGps as number) >= 95 && bueno.resumen.cortes === 0, bueno.resumen);
    const rafagas = leer('2026-12-22_R8');
    if (rafagas) esperar('R8 22/12, a rafagas: casi todo sin GPS', (rafagas.resumen.pctConGps as number) < 30 && rafagas.resumen.cortes >= 3, rafagas.resumen);
    const pocos = leer('2026-12-16_R18');
    if (pocos) esperar('R18 16/12, casi sin puntos: 2 cortes largos', (pocos.resumen.pctConGps as number) < 10 && pocos.resumen.cortes === 2, pocos.resumen);
    if (pocos) esperar('   su celular no mide la velocidad: null, no 0', pocos.resumen.velocidadMaxKmh === null, pocos.resumen.velocidadMaxKmh);
    const otro = leer('2026-12-22_R18');
    if (otro) esperar('R18 22/12, dia bueno', (otro.resumen.pctConGps as number) >= 95, otro.resumen);
}

async function probarEndpoint() {
    titulo('El endpoint, con una base de mentira');
    let cadena: any[] = [], camino = '', leidas = 0, pedido: any = null;
    const prisma = {
        route: { findMany: async (a: any) => { leidas++; if (a.where.driverId === 'roto') throw new Error('x'); return a.where.driverId === 'd1' ? [ruta([parada(1, 1, 900)])] : []; } },
        deviceLocation: { findMany: async (a: any) => { pedido = a; return andar(0, 5, 0, 800); } },
        routeTemplate: { findMany: async () => [{ name: 'R8', businessUnit: 'SAE LANUS' }] },
    };
    const app = { get: (c: string, ...f: any[]) => { camino = c; cadena = f; } };
    const requireAuth = (req: any, res: any, next: any) => (req.user ? next() : res.status(401).json({ error: 'sin sesion' }));
    registrarRutasReparto(app, { prisma, requireAuth, leerTorre: async () => { throw new Error('la Torre se cayo'); } });
    const pedir = async (driverId: string, fecha?: string, user: any = { role: 'ADMIN' }) => {
        const r: any = { codigo: 200, cuerpo: null };
        const res: any = { set: () => res, status: (c: number) => { r.codigo = c; return res; }, json: (b: any) => { r.cuerpo = b; return res; } };
        const req = { params: { driverId }, query: fecha === undefined ? {} : { fecha }, user };
        const correr = async (i: number): Promise<void> => { let sigue = false; await cadena[i](req, res, () => { sigue = true; }); if (sigue) await correr(i + 1); };
        await correr(0);
        return r;
    };
    const viejo = console.error; console.error = () => undefined;
    let r = await pedir('d1', DIA);
    esperar('200 con el camino del contrato', camino === '/api/v1/torre/reparto/:driverId' && r.codigo === 200 && r.cuerpo.version === 1 && r.cuerpo.dia === DIA, r);
    esperar('lee de 0 a 24 h de Buenos Aires', pedido.where.driverId === 'd1' && pedido.where.timestamp.gte.toISOString() === DIA + 'T03:00:00.000Z', pedido.where);
    const antes = leidas; await pedir('d1', DIA);
    esperar('dos pantallas a la vez: una sola lectura', leidas === antes);
    r = await pedir('d1');
    esperar('sin fecha = hoy, y si la Torre falla igual responde', r.codigo === 200 && r.cuerpo.esHoy === true && r.cuerpo.enVivo === null, r.codigo);
    r = await pedir('d2', DIA);
    esperar('sin viaje: 404 claro', r.codigo === 404 && r.cuerpo.error === 'Ese chofer no tiene viajes el 14/12/2026.', r);
    esperar('fecha mal escrita: 400', (await pedir('d1', '14-12-2026')).codigo === 400 && (await pedir('d1', '2026-13-01')).codigo === 400);
    esperar('sin sesion: 401', (await pedir('d1', DIA, null)).codigo === 401);
    esperar('chofer y auxiliar: 403', (await pedir('d1', DIA, { role: 'DRIVER' })).codigo === 403 && (await pedir('d1', DIA, { role: 'auxiliar' })).codigo === 403);
    esperar('la base falla: 500', (await pedir('roto', DIA)).codigo === 500);
    console.error = viejo;
    const codigo = fs.readFileSync(path.join(__dirname, '..', 'src', 'torreReparto.ts'), 'utf8');
    esperar('el modulo no escribe en la base', !/\.(create|createMany|update|updateMany|upsert|deleteMany)\s*\(|\$executeRaw|\$queryRaw/.test(codigo));
}

(async () => {
    try {
        probarRecorrido();
        probarArmado();
        probarDiasReales();
        await probarEndpoint();
    } catch (e: any) {
        esperar('sin excepciones', false, String((e && e.stack) || e));
    }
    console.log('\n%d comprobaciones', cuantos);
    console.log(todo ? '\nTODO OK\n' : '\nHAY ERRORES\n');
    process.exit(todo ? 0 : 1);
})();
