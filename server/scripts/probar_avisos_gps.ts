process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
// Sin credenciales: aunque algo saliera mal, de aca no puede salir un mail ni un archivo
for (const v of ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MAIL_FROM', 'MAIL_TO', 'SP_DRIVE_ID']) delete process.env[v];
/**
 * Prueba la calidad del GPS y los avisos (src/calidadGps.ts, src/avisosGps.ts):
 * la cuenta con los datos reales guardados, la decision de mandar el mail, las
 * alertas con una Torre inventada y los relojes con una base de mentira.
 * No abre la base ni sale a la red.
 *
 *   cd server && npx ts-node scripts/probar_avisos_gps.ts [carpeta donde dejar el Excel y el mail]
 */
import * as fs from 'fs';
import * as path from 'path';
import { AVISOS_GPS_POR_DEFECTO, ConfigAvisosGps, EVENTO_ALERTAS, EVENTO_REINICIAR_GPS } from '../src/contratosTorre';
import {
    PuntoCalidad, armarCalidad, armarExcelCalidad, calidadDelDia, causaDeUnidad, diaBA, limitesDelDia, marcasDeParadas, nivelDe,
    rangoPedido, registrarCalidadGps, soloOficina, validarConfigAvisos, ventanasDelDia,
} from '../src/calidadGps';
import { armarAlertas, armarMail, diasPorCerrar, iniciarAvisosGps, tocaMandarMail, tocaSubirExcel } from '../src/avisosGps';

let todo = true, cuantos = 0;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    cuantos++;
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const titulo = (t: string) => console.log('\n' + t);

// Cualquier intento de salir a la red se cuenta y se corta
let salidas = 0;
(globalThis as any).fetch = async () => { salidas++; throw new Error('sin red en las pruebas'); };

const MIN = 60000;
const N = (m: number) => m / 111320;        // ~metros hacia el norte
const P = (seg: number, m: number): PuntoCalidad => ({ lat: -34.8 + N(m), lng: -58.4, t: Date.parse('2026-12-22T12:00:00Z') + seg * 1000 });
const V = (a: number, b: number) => ({ ini: P(a, 0).t, fin: P(b, 0).t });

const CARPETA = path.join(__dirname, '..', '..', 'respaldos', 'gps-linea-base-2026-12', 'gps');
function real(dia: string, u: string) {
    const x = JSON.parse(fs.readFileSync(path.join(CARPETA, `${dia}_${u}.json`), 'utf8'));
    const pts: PuntoCalidad[] = x.puntos.map((q: any) => ({ lat: q[0], lng: q[1], t: Date.parse(q[2]) }));
    const l = limitesDelDia(dia);
    return { pts, medida: calidadDelDia(pts, [{ ini: l.ini.getTime(), fin: l.fin.getTime() }]) };
}

function unidad(id: string, salud: any = {}, extra: any = {}): any {
    return {
        driverId: id, reparto: id.toUpperCase(), chofer: 'Chofer ' + id, usuarioApp: id.toUpperCase(), dePrueba: false, estado: 'en_viaje',
        viajeActual: 1, viajes: [{ routeId: 1, inicio: '2026-12-22T11:00:00.000Z' }],
        situacion: { codigo: 'en_camino', texto: '', paradaId: null, desde: null },
        salud: { causa: 'ok', detalle: 'El celular reporta bien.', accion: null, frescura: 'al_dia', datoHaceSeg: 10, ...salud },
        ...extra,
    };
}
const torreDe = (...repartos: any[]): any => ({ repartos });
const callado = (seg: number | null) => ({ causa: 'no_responde', detalle: 'El celular no responde.', accion: 'Llamalo.', frescura: 'sin_datos', datoHaceSeg: seg });
const cortado = { causa: 'gps_cortado', detalle: 'El GPS se cortó.', accion: 'Pedile que abra la app R14: se repara sola.' };
const quieto = (min: number, ahora: Date) => ({ situacion: { codigo: 'detenido', texto: '', paradaId: null, desde: new Date(ahora.getTime() - min * MIN).toISOString() } });

/** Una base de mentira, con lo justo que usan los dos archivos. */
function baseFalsa(cfg: any) {
    const ajustes = new Map<string, string>([['gps_avisos', JSON.stringify(cfg)]]);
    const calidad = new Map<string, any>();
    const puntos: any[] = [];
    const estado = { rutas: [] as any[], consultasGps: 0, reinicio: null as Date | null, ajustes, calidad, puntos, rota: false };
    const prisma: any = {
        appSettings: {
            findUnique: async ({ where }: any) => {
                if (estado.rota) throw new Error('base caída');
                return ajustes.has(where.key) ? { key: where.key, value: ajustes.get(where.key) } : null;
            },
            upsert: async ({ where, create, update }: any) => { ajustes.set(where.key, ajustes.has(where.key) ? update.value : create.value); },
            updateMany: async ({ where, data }: any) => {
                if (!ajustes.has(where.key) || ajustes.get(where.key) === where.value.not) return { count: 0 };
                ajustes.set(where.key, data.value); return { count: 1 };
            },
            create: async ({ data }: any) => { ajustes.set(data.key, data.value); },
        },
        route: { findMany: async ({ where }: any) => estado.rutas.filter((r) => r.date >= where.date.gte && r.date <= where.date.lte) },
        deviceLocation: { findMany: async ({ where }: any) => {
            estado.consultasGps++;
            return puntos.filter((p) => p.driverId === where.driverId && p.timestamp >= where.timestamp.gte && p.timestamp < where.timestamp.lt);
        } },
        calidadGpsDia: {
            findMany: async ({ where }: any) => [...calidad.values()].filter((f) => f.dia >= where.dia.gte && (where.dia.lt ? f.dia < where.dia.lt : f.dia <= where.dia.lte)),
            upsert: async ({ where, create, update }: any) => {
                const k = where.dia_driverId.dia + '|' + where.dia_driverId.driverId;
                calidad.set(k, calidad.has(k) ? { ...calidad.get(k), ...update } : { ...create });
            },
        },
        estadoCelular: {
            findMany: async () => [{ driverId: 'r8', appVersion: '1.2.3' }],
            updateMany: async ({ where, data }: any) => {
                const tope = where.OR[1].reinicioPedidoEn.lte;
                if (estado.reinicio && estado.reinicio > tope) return { count: 0 };
                estado.reinicio = data.reinicioPedidoEn; return { count: 1 };
            },
        },
    };
    return { prisma, estado };
}
function appFalsa() {
    const rutas: Record<string, any[]> = {};
    const app: any = {
        get: (r: string, ...h: any[]) => { rutas['GET ' + r] = h; },
        post: (r: string, ...h: any[]) => { rutas['POST ' + r] = h; },
    };
    const pedir = async (cual: string, req: any) => {
        const res: any = { codigo: 200, cuerpo: undefined, cabeceras: {} as any };
        res.status = (c: number) => { res.codigo = c; return res; };
        res.set = (k: string, v: string) => { res.cabeceras[k] = v; return res; };
        res.json = res.send = (x: any) => { res.cuerpo = x; return res; };
        for (const h of rutas[cual]) { let sigue = false; await h({ query: {}, headers: {}, ...req }, res, () => { sigue = true; }); if (!sigue) break; }
        return res;
    };
    return { app, rutas, pedir };
}

(async () => {
    titulo('1. La cuenta, con casos chicos');
    const andando = [0, 10, 20, 30].map((s) => P(s, s * 10));
    let m = calidadDelDia(andando, [V(0, 30)]);
    esperar('puntos seguidos: 100 %, sin cortes', m.pctConGps === 100 && m.cortes === 0 && m.puntos === 4, m);
    m = calidadDelDia([P(0, 0), P(30, 300), P(1230, 340)], [V(0, 1230)]);
    esperar('20 min quieto y callado no cuenta en contra', m.pctConGps === 100 && m.minSinGps === 0, m);
    m = calidadDelDia([P(0, 0), P(30, 300), P(630, 3000)], [V(0, 630)]);
    esperar('10 min andando sin GPS: 30 s de 630 s = 4,8 %, 1 corte', m.pctConGps === 4.8 && m.minSinGps === 10 && m.cortes === 1, m);
    m = calidadDelDia([P(0, 0), P(200, 900)], [V(0, 200)]);
    esperar('un hueco de menos de 5 min cuenta como sin GPS pero no como corte', m.pctConGps === 0 && m.cortes === 0 && m.minSinGps === 3, m);
    m = calidadDelDia([P(0, 0), P(600, 5000), P(630, 5300)], [V(300, 630)]);
    esperar('de un hueco que empezó antes del viaje cuenta solo la parte de adentro', m.minSinGps === 5 && m.puntos === 2, m);
    m = calidadDelDia([P(0, 0), P(600, 5000)], [V(700, 900)]);
    esperar('fuera del viaje no cuenta nada', m.pctConGps === null && m.minAndando === 0, m);
    m = calidadDelDia(andando, [V(0, 30), V(0, 20)]);
    esperar('dos viajes que se pisan no cuentan doble', m.minEnViaje === 1 && calidadDelDia([P(0, 0), P(600, 5000)], [V(0, 600), V(0, 600)]).minSinGps === 10, m);
    esperar('sin puntos no se rompe', calidadDelDia([], [V(0, 30)]).pctConGps === null);
    // El celular se muere a la hora y el chofer sigue marcando paradas
    const una = Array.from({ length: 361 }, (_, i) => P(i * 10, i * 50));
    const marca = (seg: number, m2: number, prec = 10) => ({ actualArrival: new Date(P(seg, 0).t), llegadaLat: P(0, m2).lat, llegadaLng: -58.4, llegadaPrecision: prec });
    m = calidadDelDia(una, [V(0, 18000)], marcasDeParadas([marca(7200, 25000), marca(14400, 40000)]));
    esperar('se cortó a la hora y marcó paradas lejos hasta las 4 h: 25 %, 180 min sin GPS, 1 corte', m.pctConGps === 25 && m.minSinGps === 180 && m.cortes === 1 && m.puntos === 361, m);
    for (const [que, xs] of [['al lado del último punto', [marca(14400, 18000)]], ['por antena (900 m)', [marca(14400, 40000, 900)]],
        ['por la oficina, sin ubicación', [{ actualArrival: new Date(P(14400, 0).t), llegadaLat: null, llegadaLng: null }]]] as [string, any[]][]) {
        m = calidadDelDia(una, [V(0, 18000)], marcasDeParadas(xs));
        esperar(`una marca ${que} no prueba nada`, m.pctConGps === 100 && m.minSinGps === 0, m);
    }
    const ahoraV = new Date('2026-12-22T15:00:00Z');
    let vs = ventanasDelDia([{ ini: new Date('2026-12-22T11:00:00Z'), fin: null }, { ini: null, fin: null }], '2026-12-22', ahoraV);
    esperar('viaje sin fin: hasta ahora', vs.length === 1 && vs[0].fin === ahoraV.getTime(), vs);
    vs = ventanasDelDia([{ ini: new Date('2026-12-20T11:00:00Z'), fin: null }], '2026-12-20', ahoraV);
    esperar('viaje de otro día que quedó abierto: tope de 16 h', vs[0].fin === Date.parse('2026-12-21T03:00:00Z'), vs);

    titulo('2. La cuenta, con los datos reales');
    const casos: [string, string, (p: number) => boolean, string][] = [
        ['2026-12-22', 'R6', (p) => p > 90, 'por encima de 90'], ['2026-12-22', 'R18', (p) => p > 90, 'por encima de 90'],
        ['2026-12-22', 'R8', (p) => p < 50, 'muy por debajo de 90'], ['2026-12-16', 'R18', (p) => p < 50, 'muy por debajo de 90'],
    ];
    for (const [dia, u, ok, que] of casos) {
        const r = real(dia, u).medida;
        esperar(`${dia} ${u}: ${r.pctConGps} % (${r.minAndando} min andando, ${r.minSinGps} sin GPS, ${r.cortes} cortes), ${que}`, r.pctConGps != null && ok(r.pctConGps), r);
    }

    titulo('3. ¿Toca mandar el mail?');
    const cfgMail: ConfigAvisosGps = { ...AVISOS_GPS_POR_DEFECTO, mail: true };
    const base = { cfg: cfgMail, ahora: new Date('2026-12-22T18:05:00Z'), ultimoEnvio: '2026-12-21' as string | null, bajos: 2, destinatarios: ['a@b.com'], mailListo: true };
    esperar('15:05, prendido, con dos por debajo: sí', tocaMandarMail(base).mandar);
    esperar('primera vez (sin marca): sí', tocaMandarMail({ ...base, ultimoEnvio: null }).mandar);
    esperar('14:59: no', !tocaMandarMail({ ...base, ahora: new Date('2026-12-22T17:59:00Z') }).mandar);
    esperar('00:05: no (la medianoche no es las 24)', !tocaMandarMail({ ...base, ahora: new Date('2026-12-22T03:05:00Z') }).mandar);
    esperar('ya salió hoy: no', !tocaMandarMail({ ...base, ultimoEnvio: '2026-12-22' }).mandar);
    esperar('21:30 (ya es otro día en Londres) y salió hoy: no', !tocaMandarMail({ ...base, ahora: new Date('2026-12-23T00:30:00Z'), ultimoEnvio: '2026-12-22' }).mandar);
    esperar('apagado: no', !tocaMandarMail({ ...base, cfg: AVISOS_GPS_POR_DEFECTO }).mandar);
    esperar('nadie por debajo: no', !tocaMandarMail({ ...base, bajos: 0 }).mandar);
    esperar('sin destinatarios: no', !tocaMandarMail({ ...base, destinatarios: [] }).mandar);
    esperar('mail sin configurar: no', !tocaMandarMail({ ...base, mailListo: false }).mandar);
    const cfgXls = { ...AVISOS_GPS_POR_DEFECTO, excel: true }, sab = new Date('2026-12-26T07:00:00Z');
    esperar('Excel: sábado 04:00 sí; ya subido, viernes, 02:00 o apagado no',
        tocaSubirExcel({ cfg: cfgXls, ahora: sab, ultimo: '2026-12-19', sharepointListo: true })
        && !tocaSubirExcel({ cfg: cfgXls, ahora: sab, ultimo: '2026-12-26', sharepointListo: true })
        && !tocaSubirExcel({ cfg: cfgXls, ahora: new Date('2026-12-25T15:00:00Z'), ultimo: null, sharepointListo: true })
        && !tocaSubirExcel({ cfg: cfgXls, ahora: new Date('2026-12-26T05:00:00Z'), ultimo: null, sharepointListo: true })
        && !tocaSubirExcel({ cfg: AVISOS_GPS_POR_DEFECTO, ahora: sab, ultimo: null, sharepointListo: true }));

    titulo('4. Configuración');
    esperar('por defecto: solo alertas', AVISOS_GPS_POR_DEFECTO.alertas && !AVISOS_GPS_POR_DEFECTO.mail && !AVISOS_GPS_POR_DEFECTO.excel && !AVISOS_GPS_POR_DEFECTO.autoReinicio);
    esperar('"false" escrito como texto se rechaza', validarConfigAvisos({ mail: 'false' }).errores.length === 1);
    esperar('un mail mal escrito se rechaza (no cae en los de siempre)', validarConfigAvisos({ destinatarios: ['juan@'] }).errores.length === 1);
    esperar('hora 25:00 se rechaza; 9:05 queda 09:05', validarConfigAvisos({ hora: '25:00' }).errores.length === 1 && validarConfigAvisos({ hora: '9:05' }).cambios.hora === '09:05');

    titulo('5. Alertas con una Torre inventada');
    const ahora = new Date('2026-12-22T15:00:00Z');
    const cfg = AVISOS_GPS_POR_DEFECTO;
    const torre = torreDe(unidad('r1'), unidad('r2', callado(420)), unidad('r3', {}, quieto(16, ahora)), unidad('r4', callado(1200)),
        unidad('r5', callado(900), { estado: 'terminado' }), unidad('r6', {}, quieto(14, ahora)), unidad('r7', callado(3000), { dePrueba: true }),
        unidad('r9', callado(null)), unidad('r10', callado(420), quieto(40, ahora)));
    const al = armarAlertas(torre, cfg, ahora);
    esperar('alta primero y la más vieja primero', al.map((a) => a.driverId).join() === 'r9,r4,r2,r10,r3', al.map((a) => a.id));
    const r2 = al.filter((a) => a.driverId === 'r2')[0];
    esperar('sin datos: id, título, causa y minutos', r2.id === 'sin_datos:r2' && r2.titulo === 'R2 · sin datos hace 7 min' && r2.minutos === 7 && r2.causa === 'no_responde', r2);
    const r3 = al.filter((a) => a.driverId === 'r3')[0];
    esperar('detenido: prioridad baja', r3.prioridad === 'baja' && r3.titulo === 'R3 · detenido hace 16 min', r3);
    esperar('nunca mandó nada: cuenta desde que arrancó el viaje', al[0].minutos === 240 && al[0].titulo.includes('4 h 00 min'), al[0]);
    esperar('todas dicen qué hacer', al.every((a) => !!a.titulo && !!a.detalle && !!a.accion));
    esperar('5 minutos justos todavía no; con minutosAlerta 10, 7 min tampoco',
        !armarAlertas(torreDe(unidad('r2', callado(300))), cfg, ahora).length && !armarAlertas(torreDe(unidad('r2', callado(420))), { ...cfg, minutosAlerta: 10 }, ahora).length);
    const g = armarAlertas(torreDe(unidad('r8', { ...cortado, puntoHaceSeg: 420, datoHaceSeg: 30 }), unidad('r6', { ...cortado, puntoHaceSeg: 280 })), cfg, ahora);
    esperar('GPS cortado aunque el celular lata: alerta alta desde el último punto', g.length === 1 && g[0].id === 'sin_datos:r8' && g[0].prioridad === 'alta' && g[0].titulo === 'R8 · sin GPS hace 7 min' && g[0].causa === 'gps_cortado', g);
    esperar('una ficha sin salud no rompe', !armarAlertas(torreDe({ ...unidad('r2'), salud: undefined }), cfg, ahora).length);
    esperar('"no responde" con el viaje terminado no se guarda como causa',
        causaDeUnidad(unidad('r2', callado(900), { estado: 'terminado' })) === null && causaDeUnidad(unidad('r2', cortado)) === cortado.detalle);

    titulo('6. El reloj de las alertas');
    {
        const { prisma, estado } = baseFalsa({ autoReinicio: true });
        const emitidos: any[] = [];
        const io = { to: (sala: string | string[]) => ({ emit: (ev: string, d: any) => emitidos.push({ sala: String(sala), ev, d }) }) };
        let actual = torreDe(unidad('r2', callado(420)));
        const { app, pedir } = appFalsa();
        const conSesion = (req: any, _res: any, next: any) => { req.user = req.user || { role: 'ADMIN' }; next(); };
        const a = iniciarAvisosGps(app, { prisma, requireAuth: conSesion, io, leerTorre: async () => actual, logAction: async () => {} });
        const t = (min: number) => new Date(ahora.getTime() + min * MIN);
        esperar('antes de la primera revisión no dice que está todo bien', (await pedir('GET /api/v1/torre/alertas', {})).codigo === 503);
        await a.revisarAlertas(t(0));
        esperar('avisa solo a torre3d, la sala que pide sesión', emitidos.length === 1 && emitidos[0].sala === 'torre3d' && emitidos[0].ev === EVENTO_ALERTAS && emitidos[0].d.alertas.length === 1, emitidos);
        actual = torreDe(unidad('r2', callado(481)));
        await a.revisarAlertas(t(1));
        esperar('un minuto después, sin cambios: no vuelve a avisar', emitidos.length === 1, emitidos.length);
        const r = await pedir('GET /api/v1/torre/alertas', {});
        esperar('pero la ruta ya dice 8 min', r.cuerpo.alertas[0].minutos === 8, r.cuerpo);
        esperar('un chofer no la puede ver', (await pedir('GET /api/v1/torre/alertas', { user: { role: 'DRIVER' } })).codigo === 403);
        actual = torreDe(unidad('r8', { ...cortado, puntoHaceSeg: 200 }));
        await a.revisarAlertas(t(2));
        const ordenes = () => emitidos.filter((e) => e.ev === EVENTO_REINICIAR_GPS);
        esperar('se fue la alerta: avisa la lista vacía', emitidos.some((e) => e.ev === EVENTO_ALERTAS && !e.d.alertas.length));
        esperar('GPS cortado: orden a la sala del chofer y hora guardada', ordenes().length === 1 && ordenes()[0].sala === 'driver:r8' && !!estado.reinicio, ordenes());
        await a.revisarAlertas(t(3)); await a.revisarAlertas(t(11));
        esperar('antes de 10 min no la repite', ordenes().length === 1);
        await a.revisarAlertas(t(12));
        esperar('a los 10 min sí', ordenes().length === 2);
        a.detener();
        const b = iniciarAvisosGps(appFalsa().app, { prisma, requireAuth: conSesion, io, leerTorre: async () => actual, logAction: async () => {} });
        await b.revisarAlertas(t(13));
        esperar('servidor reiniciado: tampoco la repite', ordenes().length === 2);
        estado.ajustes.set('gps_avisos', '{}');
        await b.revisarAlertas(t(40));
        esperar('con el reinicio automático apagado no manda', ordenes().length === 2);
        {
            const x = appFalsa();
            let caida = false;
            const y = iniciarAvisosGps(x.app, { prisma, requireAuth: conSesion, io: null, leerTorre: async () => { if (caida) throw new Error('Torre caída'); return torreDe(); }, logAction: async () => {} });
            const codigo = async () => { await y.revisarAlertas(t(41)); return (await x.pedir('GET /api/v1/torre/alertas', {})).codigo; };
            const bien = await codigo(); caida = true;
            const mal = await codigo(); caida = false;
            estado.ajustes.set('gps_avisos', '{"alertas":false}');
            const apagadas = await codigo();
            estado.ajustes.set('gps_avisos', '{}');
            esperar('la ruta: 200 con la lista, 503 si no se pudo armar, 404 si están apagadas', bien === 200 && mal === 503 && apagadas === 404, [bien, mal, apagadas]);
            y.detener();
        }
        esperar('este reloj no lee los puntos de GPS', estado.consultasGps === 0);
        b.detener();
        const antes = emitidos.length;
        const c = iniciarAvisosGps(appFalsa().app, { prisma, requireAuth: conSesion, io, leerTorre: null, logAction: async () => {} });
        await c.revisarAlertas(t(50)); c.detener();
        const d = iniciarAvisosGps(appFalsa().app, { prisma, requireAuth: conSesion, io, leerTorre: async () => { throw new Error('Torre caída'); }, logAction: async () => {} });
        await d.revisarAlertas(t(50)); d.detener();
        esperar('sin Torre, o con la Torre caída, no pasa nada', emitidos.length === antes);
    }

    titulo('7. El reloj del día: guardado, cierre y mail');
    {
        const { prisma, estado } = baseFalsa({ mail: true, destinatarios: ['prueba@prueba.test'] });
        // R8 real del 22-dic y R6 real, con el viaje abierto
        for (const u of ['R6', 'R8']) {
            estado.rutas.push({ date: new Date('2026-12-22T00:00:00Z'), driverId: u.toLowerCase(), actualStartTime: new Date('2026-12-22T10:00:00Z'), actualEndTime: null,
                driver: { username: u, fullName: 'Chofer ' + u }, trip: { reparto: u, driver: null, status: 'OUT_OF_PLANT' } });
            for (const p of real('2026-12-22', u).pts) estado.puntos.push({ driverId: u.toLowerCase(), deviceId: 'cel-' + u, latitude: p.lat, longitude: p.lng, timestamp: new Date(p.t) });
        }
        const { app, pedir } = appFalsa();
        const leerTorre: any = async () => torreDe(unidad('r8', cortado), unidad('r6'));
        const pasa = (req: any, _r: any, n: any) => { req.user = { role: 'ADMIN' }; n(); };
        const a = iniciarAvisosGps(app, { prisma, requireAuth: pasa, io: null, leerTorre, logAction: async () => {} });

        // El mail "configurado" con datos falsos: la red esta cortada, solo se cuentan los intentos
        for (const v of ['MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MAIL_FROM']) process.env[v] = 'falso';
        await a.revisarDia(new Date('2026-12-22T17:30:00Z'));
        esperar('14:30: no guarda ni manda', !estado.calidad.size && salidas === 0);
        await a.revisarDia(new Date('2026-12-22T18:05:00Z'));
        const f8 = () => estado.calidad.get('2026-12-22|r8');
        esperar('15:05: guarda el día sin cerrar, con la causa', estado.calidad.size === 2 && f8().cerrado === false && f8().causaPrincipal === cortado.detalle && f8().appVersion === '1.2.3', f8());
        esperar('y prueba mandar el mail una vez', salidas === 1, salidas);
        await a.revisarDia(new Date('2026-12-22T18:10:00Z')); await a.revisarDia(new Date('2026-12-22T22:00:00Z'));
        esperar('después no lo repite, aunque haya fallado', salidas === 1, salidas);
        a.detener();
        const b = iniciarAvisosGps(appFalsa().app, { prisma, requireAuth: pasa, io: null, leerTorre, logAction: async () => {} });
        await b.revisarDia(new Date('2026-12-22T22:05:00Z'));
        esperar('servidor reiniciado: tampoco', salidas === 1, salidas);
        await b.revisarDia(new Date('2026-12-23T03:05:00Z'));
        esperar('00:05: cierra el día y conserva la causa', f8().cerrado === true && f8().causaPrincipal === cortado.detalle && salidas === 1, f8());
        await b.revisarDia(new Date('2026-12-23T18:05:00Z'));
        esperar('al otro día, sin repartos: no manda', salidas === 1 && estado.ajustes.get('gps_mail_ultimo') === '"2026-12-23"', salidas);
        estado.rota = true;
        await b.revisarDia(new Date('2026-12-24T18:05:00Z'));
        estado.rota = false;
        esperar('con la base caída no rompe ni manda', salidas === 1);
        b.detener();

        const clave = 'r14-basestop-2026';
        const vista = await pedir('GET /api/admin/gps-avisos/vista-previa-mail', { query: { key: clave, fecha: '2026-12-22' } });
        esperar('vista previa: está R8 y no R6, y no manda nada', vista.cuerpo.includes('<b>R8</b>') && !vista.cuerpo.includes('<b>R6</b>') && salidas === 1, vista.cuerpo);
        esperar('sin la clave: 403', (await pedir('GET /api/admin/gps-avisos', {})).codigo === 403
            && (await pedir('POST /api/admin/gps-avisos', { body: { mail: true } })).codigo === 403
            && (await pedir('GET /api/admin/gps-avisos/vista-previa-mail', {})).codigo === 403);
        const post = await pedir('POST /api/admin/gps-avisos', { body: { key: clave, umbralDiario: 85 } });
        esperar('cambiar una cosa no toca las demás', post.cuerpo.ahora.config.umbralDiario === 85 && post.cuerpo.ahora.config.mail === true && !('key' in JSON.parse(estado.ajustes.get('gps_avisos')!)), post.cuerpo);
        esperar('escapa los nombres en el mail', !armarMail([{ ...f8(), chofer: '<script>' }], '2026-12-22', 90).html.includes('<script>'));
        const mudo = { ...f8(), usuarioApp: 'R99', reparto: 'R99', puntos: 0, pctConGps: null, minSinGps: 0, minEnViaje: 300 };
        const mm = armarMail([mudo], '2026-12-22', 90);
        esperar('el que no mandó nada en todo el viaje alcanza para que salga el mail', mm.cantidad === 1 && mm.html.includes('R99') && !mm.html.includes('no hubo ningún'), mm);
        esperar('recién salido (10 min) y sin puntos: todavía no', armarMail([{ ...mudo, minEnViaje: 10 }], '2026-12-22', 90).cantidad === 0);
        esperar('cierre: solo los días que faltan', diasPorCerrar('2026-12-23', [{ dia: '2026-12-22', cerrado: false }, { dia: '2026-12-21', cerrado: true }]).join() === '2026-12-16,2026-12-17,2026-12-18,2026-12-19,2026-12-20,2026-12-22');
        if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], 'mail.html'), vista.cuerpo);

        const otra = appFalsa();
        registrarCalidadGps(otra.app, { prisma, requireAuth: pasa, leerTorre });
        const q = await otra.pedir('GET /api/v1/torre/calidad-gps', { query: { desde: '2026-12-16', hasta: '2026-12-22' } });
        esperar('ruta de calidad: peores primero', q.cuerpo.celulares.map((c: any) => c.usuarioApp).join() === 'R8,R6' && q.cuerpo.celulares[0].nivel === 'mal' && q.cuerpo.umbralPct === 85, q.cuerpo);
        esperar('fechas mal escritas: 400', (await otra.pedir('GET /api/v1/torre/calidad-gps', { query: { desde: 'ayer' } })).codigo === 400
            && 'error' in rangoPedido({ desde: '2026-02-30' }, ahora) && 'error' in rangoPedido({ desde: '2025-01-01', hasta: '2026-01-01' }, ahora));
        const x = await otra.pedir('GET /api/v1/torre/calidad-gps.xlsx', { query: { desde: '2026-12-16', hasta: '2026-12-22' } });
        esperar('ruta del Excel: baja un archivo', Buffer.isBuffer(x.cuerpo) && x.cuerpo.slice(0, 2).toString() === 'PK', x.codigo);
    }
    esperar('los choferes no pasan el control', (() => { let paso = false; const res: any = { status: () => res, json: () => res }; soloOficina({ user: { role: 'driver' } }, res, () => { paso = true; }); return !paso; })());

    titulo('8. El Excel, con los datos reales de la semana');
    {
        const filas = fs.readdirSync(CARPETA).filter((f) => f.endsWith('.json')).map((f) => f.replace('.json', '').split('_')).map(([dia, u]) => {
            const { masLargos, ...md } = real(dia, u).medida;
            return { ...md, dia, driverId: u, usuarioApp: u, chofer: 'Chofer de prueba ' + u, reparto: 'REPARTO ' + u.slice(1), cerrado: true, causaPrincipal: u === 'R8' ? 'Le falta el permiso «Permitir todo el tiempo»: el GPS se corta cuando guarda el celular.' : null };
        }).filter((f) => f.puntos > 0);
        const dias = filas.map((f) => f.dia).sort();
        const r = armarCalidad(filas, new Map(), { desde: dias[0], hasta: dias[dias.length - 1], umbral: 90, ahora: new Date('2026-12-26T07:00:00Z') });
        const libro = await armarExcelCalidad(r);
        const XLSX = require('xlsx');
        const hoja: any[][] = XLSX.utils.sheet_to_json(XLSX.read(libro).Sheets['Calidad GPS'], { header: 1, blankrows: true });
        const cab = hoja.findIndex((x) => x && x.includes('Promedio con GPS'));
        const col = hoja[cab].indexOf('Promedio con GPS');
        const proms = hoja.slice(cab + 1).map((x) => x[col]).filter((x) => typeof x === 'number');
        esperar(`una fila por celular (${r.celulares.length}) y peores primero`, hoja.length - cab - 1 === r.celulares.length && proms.length > 0 && proms.every((p, i) => !i || p >= proms[i - 1]), proms);
        console.log('     peores: ' + r.celulares.slice(0, 5).map((c) => `${c.usuarioApp} ${c.ult7.pctConGps} %`).join(' · '));
        esperar('sin repartos también se arma', (await armarExcelCalidad({ ...r, celulares: [] })).length > 1000);
        if (process.argv[2]) fs.writeFileSync(path.join(process.argv[2], 'calidad.xlsx'), libro);
    }
    esperar('niveles: 90 bien, 89,9 y 70 regular, 69,9 mal', nivelDe(90, 90) === 'bien' && nivelDe(89.9, 90) === 'regular' && nivelDe(70, 90) === 'regular' && nivelDe(69.9, 90) === 'mal' && nivelDe(null, 90) === 'sin_datos');
    esperar('el día de Buenos Aires a las 23:30', diaBA(new Date('2026-12-23T02:30:00Z')) === '2026-12-22');

    console.log(`\n${todo ? 'TODO BIEN' : 'HAY FALLAS'}: ${cuantos} controles`);
    process.exit(todo ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
