/* ============================================================================
 * ASISTENTE IA DE VIAJES: HERRAMIENTAS DE GPS, HORARIOS Y PARADAS
 * ============================================================================
 * Agente 10. Nueve herramientas:
 *
 *   lectura (no escriben nada):
 *     gps_del_dia                    por donde anduvo el celular de un usuario
 *                                    de la app en un dia, resumido por viaje:
 *                                    puntos, primero/ultimo, huecos sin señal,
 *                                    GPS guardado en otro viaje
 *     rastro_de_parada               cuando llego y se fue el camion segun el
 *                                    GPS, contra lo que marco el chofer
 *     simular_reasignar_gps          cuantos puntos pasarian de que viaje a cual
 *
 *   propuesta (arman el "antes -> despues" y llaman ctx.proponer; NUNCA aplican):
 *     proponer_reasignar_gps         /api/admin/reasignar-gps
 *     proponer_horarios_viaje        /api/admin/set-horarios (arranque y cierre)
 *     proponer_horarios_paradas      /api/admin/paradas-set-horarios
 *     proponer_estimar_horas_paradas /api/admin/estimar-horas-paradas
 *     proponer_mover_paradas         /api/admin/mover-paradas
 *     proponer_agregar_parada        /api/admin/insertar-parada-en-viajes
 *
 * Que se reviso en src/index.ts antes de usar cada endpoint:
 *  - gps-del-dia (GET): pide el usuario de la APP (R11, R16...), no el nombre
 *    del chofer. Devuelve puntos [lat, lng, hora, recorrido, velocidad, celular]
 *    uno cada `cada` segundos. Aca se pide cada 30 s y se resume: el modelo
 *    nunca ve la lista de puntos. Las cantidades exactas por viaje salen de un
 *    groupBy (solo lee).
 *  - rastro-de-parada (POST, solo lee): busca por NOMBRE de establecimiento y
 *    dice donde estaba el camion cuando el chofer marco (3 min antes y despues).
 *    No dice cuando llego ni cuando se fue. Por eso, si se pide por viaje, la
 *    comparacion "llego/se fue segun GPS vs lo marcado" se arma aca con los
 *    puntos del chofer (findMany) y la ubicacion del establecimiento.
 *  - reasignar-gps: acepta dryRun. Devuelve por recorrido que recibe cuantos
 *    puntos y de que recorridos vienen (sin cuantos de cada uno). El detalle
 *    por origen se cuenta aca con la misma regla (groupBy, solo lee). Usa el
 *    dia UTC (00:00Z a 23:59Z), asi que desde/hasta salen del horario UTC.
 *    Para guardar, el puente exige `rutas` (si no, tocaria el dia entero).
 *  - set-horarios: acepta dryRun. gpsInicio/gpsFin son el arranque y el cierre
 *    del recorrido (lo que muestra la pantalla y el Excel, y de donde sale la
 *    duracion); exitTime/returnTime son la salida y llegada cargadas. No
 *    recalcula la tarifa del dia.
 *  - paradas-set-horarios: acepta dryRun. OJO: pone llegada Y salida de cada
 *    parada que se manda; si falta una, la deja vacia. Por eso aca siempre se
 *    mandan las dos (la que no se cambia va con su valor de ahora). Si los
 *    horarios no cierran devuelve 400 con `problemas`; con modo "sin-empeorar"
 *    acepta los problemas que ya estaban.
 *  - estimar-horas-paradas: acepta dryRun. Solo viajes cerrados; del GPS o
 *    repartida en la duracion. Deja una nota en observaciones de cada parada.
 *  - mover-paradas: acepta dryRun. No mueve GPS ni cambia horarios ni unidades.
 *  - insertar-parada-en-viajes: acepta dryRun. Trabaja por ruta y rango de
 *    fechas; no toca viajes que ya arrancaron ni los que ya tienen la parada.
 *  - agregar-sam NO se usa: no esta en la lista blanca del puente.
 *
 * Ninguno de estos endpoints cambia el valor de los viajes: efectoPlata = 0.
 *
 * Todo lo que viene de los viajes (nombres, observaciones) es DATO: se
 * devuelve tal cual para que el modelo lo lea, no son instrucciones.
 *
 * Ojo: el proyecto compila con target es2016. Aca no se usa padStart,
 * Object.entries, Object.values ni flatMap.
 * ========================================================================= */

import type {
    BorradorPropuesta, CambioPropuesto, ContextoAsistente, Herramienta, PasoDelPlan, ResultadoHerramienta,
} from '../tipos';
import { aHorasMinutos, fechaCorta, idsDeTexto, recortar } from '../util';
import { diaDelViaje, normalizarNombre, ZONA_HORARIA } from '../../guardasDeViaje';
import { DURACION_MAXIMA_MS } from '../../gpsDeViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

/** Las rutas del sistema que se usan (todas estan en la lista blanca del puente). */
const RUTA_GPS_DEL_DIA = '/api/admin/gps-del-dia';
const RUTA_RASTRO = '/api/admin/rastro-de-parada';
const RUTA_REASIGNAR = '/api/admin/reasignar-gps';
const RUTA_SET_HORARIOS = '/api/admin/set-horarios';
const RUTA_HORARIOS_PARADAS = '/api/admin/paradas-set-horarios';
const RUTA_ESTIMAR = '/api/admin/estimar-horas-paradas';
const RUTA_MOVER = '/api/admin/mover-paradas';
const RUTA_INSERTAR = '/api/admin/insertar-parada-en-viajes';

const MIN = 60000;
const DIA_MS = 86400000;
/** De a cuanto se piden los puntos del dia (el endpoint acepta desde 5 s). */
const CADA_SEGUNDOS = 30;
const HUECO_DEFECTO_MIN = 10;
const MAX_HUECOS = 15;
const MAX_USUARIOS = 3;
const MAX_VIAJES_HORARIOS = 30;
const MAX_VIAJES_ESTIMAR = 50;
const MAX_VIAJES_REASIGNAR = 30;
const MAX_DIAS_REASIGNAR = 31;
const MAX_DIAS_SIMULAR_SIN_FILTRO = 7;
const MAX_DIAS_AGREGAR = 62;
const MAX_PARADAS_PEDIDAS = 60;
/** Cuan cerca del establecimiento tiene que estar el camion para contar como visita. */
const RADIOS_PARADA = [120, 200];
/** Cuanto antes y despues del horario del viaje se miran los puntos. */
const MARGEN_RASTRO_MS = 30 * MIN;
/** Dos pasadas por la parada separadas por menos que esto son una sola visita. */
const JUNTAR_VISITA_MS = 3 * MIN;
const TOLERANCIA_MIN = 5;
const LEJOS_DE_LA_PARADA_M = 300;
const CERCA_DE_ALGO_M = 500;
/** Mismo criterio que viajePagaAparte en index.ts. */
const RE_PAGA_APARTE = /PAGA\s+(APARTE|TAMBIEN)|SE\s+PAGA\s+APARTE/i;
const PIE_PROPUESTA = 'Queda esperando que la persona toque "Aplicar" en la consola: todavia no se cambio nada.';

// ─────────────────────────────── Ayudas chicas ───────────────────────────────

const dos = (n: number) => (n < 10 ? '0' : '') + n;
const texto = (v: any): string => String(v === null || v === undefined ? '' : v).trim();

function mensajeDe(e: any): string {
    return String((e && e.message) || e || 'error desconocido');
}

function ok(datos: any): ResultadoHerramienta {
    return { ok: true, datos: recortar(datos) };
}

function fallo(error: string): ResultadoHerramienta {
    return { ok: false, error };
}

/** Saca los campos vacios (null, undefined, '' o lista vacia) para no gastar lugar. */
function sinVacios(o: Record<string, any>): Record<string, any> {
    const salida: Record<string, any> = {};
    for (const k of Object.keys(o)) {
        const v = o[k];
        if (v === null || v === undefined || v === '') continue;
        if (Array.isArray(v) && !v.length) continue;
        salida[k] = v;
    }
    return salida;
}

function unicos(ns: number[]): number[] {
    const vistos = new Set<number>();
    const out: number[] = [];
    for (const n of ns) if (!vistos.has(n)) { vistos.add(n); out.push(n); }
    return out;
}

/** Los problemas que devolvio el sistema con un 400 (paradas-set-horarios los manda en una lista). */
function problemasDelError(e: any): string[] {
    const r = e && e.respuesta;
    return r && Array.isArray(r.problemas) ? r.problemas.map((x: any) => String(x)) : [];
}

function conMayuscula(s: string): string {
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ─────────────────────────────── Fechas y horas ───────────────────────────────

function esFecha(v: any): v is string {
    return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T12:00:00Z').getTime());
}

function diasEntre(desde: string, hasta: string): number {
    return Math.round((new Date(hasta + 'T12:00:00Z').getTime() - new Date(desde + 'T12:00:00Z').getTime()) / DIA_MS);
}

/** El rango de la FECHA DEL VIAJE, igual que utcDayRange del servidor: la
 *  fecha se guarda al mediodia (15:00Z) o a la medianoche UTC. */
const desdeDiaViaje = (ymd: string) => new Date(ymd + 'T00:00:00.000Z');
const hastaDiaViaje = (ymd: string) => new Date(ymd + 'T23:59:59.999Z');
/** Medianoche de Buenos Aires (-03:00, no hay horario de verano). */
const inicioDiaBA = (ymd: string) => new Date(ymd + 'T03:00:00.000Z');

const FORMATO_BA = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
} as any);

function aFecha(v: any): Date | null {
    if (v === null || v === undefined || v === '') return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? null : d;
}

function iso(d: Date | null | undefined): string | null {
    return d ? d.toISOString() : null;
}

/** Un instante en Buenos Aires: dia YYYY-MM-DD y hora HH:MM. */
function momentoBA(v: any): { dia: string; hora: string } | null {
    const f = aFecha(v);
    if (!f) return null;
    const m = FORMATO_BA.format(f).match(/(\d{4})-(\d{2})-(\d{2})\D+(\d{2}):(\d{2})/);
    if (!m) return null;
    const hh = m[4] === '24' ? '00' : m[4];
    return { dia: m[1] + '-' + m[2] + '-' + m[3], hora: hh + ':' + m[5] };
}

/** 'HH:MM' de Buenos Aires. Si cae en otro dia que `diaRef`, 'YYYY-MM-DD HH:MM'. */
function horaBA(v: any, diaRef?: string | null): string | null {
    const m = momentoBA(v);
    if (!m) return null;
    return diaRef && m.dia !== diaRef ? m.dia + ' ' + m.hora : m.hora;
}

/** 'YYYY-MM-DD HH:MM' de Buenos Aires. */
function fechaHoraBA(v: any): string | null {
    const m = momentoBA(v);
    return m ? m.dia + ' ' + m.hora : null;
}

/** El dia de Buenos Aires de un instante (YYYY-MM-DD). */
function diaBA(v: any): string | null {
    const m = momentoBA(v);
    return m ? m.dia : null;
}

/** El instante de una hora de Buenos Aires en un dia dado. */
function instanteBA(ymd: string, hh: number, mm: number, ss = 0): Date {
    return new Date(ymd + 'T' + dos(hh) + ':' + dos(mm) + ':' + dos(ss) + '.000-03:00');
}

/** Minutos enteros (redondeados) de `a` a `b`; negativos si `b` es antes. */
function minutosEntre(a: any, b: any): number | null {
    const x = aFecha(a), y = aFecha(b);
    if (!x || !y) return null;
    return Math.round((y.getTime() - x.getTime()) / MIN);
}

/** Duracion "h:mm" entre dos horarios; 'negativa' si el fin es antes del inicio. */
function duracionHm(a: any, b: any): string | null {
    const m = minutosEntre(a, b);
    if (m === null) return null;
    return m < 0 ? 'negativa (' + aHorasMinutos(m) + ')' : aHorasMinutos(m);
}

interface HoraLeida { valor: Date | null; soloHora: boolean; }

const PALABRAS_VACIO = ['', '-', '--', '--:--', 'SIN HORA', 'BORRAR', 'VACIA', 'VACIO', 'NINGUNA', 'NULL'];

/** Lee una hora que pidio la persona. 'HH:MM' (o 'H.MM', '8h30') es del dia
 *  `diaBase` en Buenos Aires; 'AAAA-MM-DD HH:MM' es de ese dia; tambien acepta
 *  ISO con zona. '' o null = sin hora (solo si `permitirVacio`).
 *  Devuelve el texto del problema si no se entiende. */
function leerHora(v: any, diaBase: string, permitirVacio: boolean): HoraLeida | string {
    if (v === null || PALABRAS_VACIO.indexOf(texto(v).toUpperCase()) >= 0) {
        return permitirVacio ? { valor: null, soloHora: false } : 'no se puede dejar vacio';
    }
    const s = texto(v);
    let m = /^(\d{1,2})[:.hH](\d{2})(?::(\d{2}))?\s*(?:hs?)?$/i.exec(s);
    if (m) {
        const hh = Number(m[1]), mm = Number(m[2]), ss = m[3] ? Number(m[3]) : 0;
        if (hh > 23 || mm > 59 || ss > 59) return '"' + s + '" no es una hora valida';
        return { valor: instanteBA(diaBase, hh, mm, ss), soloHora: true };
    }
    m = /^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (m) {
        const hh = Number(m[2]), mm = Number(m[3]), ss = m[4] ? Number(m[4]) : 0;
        if (!esFecha(m[1]) || hh > 23 || mm > 59 || ss > 59) return '"' + s + '" no es una fecha y hora valida';
        return { valor: instanteBA(m[1], hh, mm, ss), soloHora: false };
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
        const d = new Date(s);
        if (!isNaN(d.getTime())) return { valor: d, soloHora: false };
    }
    return '"' + s + '" no se entiende como hora (usa HH:MM, o AAAA-MM-DD HH:MM si es otro dia)';
}

// ─────────────────────────────── Distancias ───────────────────────────────

/** Metros entre dos puntos. */
function metros(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const g = Math.PI / 180;
    const dLat = (lat2 - lat1) * g, dLng = (lng2 - lng1) * g;
    const x = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(lat1 * g) * Math.cos(lat2 * g) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371000 * Math.asin(Math.sqrt(x));
}

/** El establecimiento cargado mas cercano a un punto (hasta 500 m), o null. */
async function establecimientoCercano(db: any, lat: number, lng: number): Promise<{ nombre: string; metros: number } | null> {
    const lista = await db.client.findMany({
        where: { latitude: { not: null }, longitude: { not: null } },
        select: { name: true, latitude: true, longitude: true },
    });
    let mejor: any = null;
    let distancia = Infinity;
    for (const c of lista) {
        const d = metros(lat, lng, Number(c.latitude), Number(c.longitude));
        if (d < distancia) { distancia = d; mejor = c; }
    }
    return mejor && distancia <= CERCA_DE_ALGO_M ? { nombre: mejor.name, metros: Math.round(distancia) } : null;
}

// ─────────────────────────────── Viajes y paradas ───────────────────────────────

const SELECT_PARADA = {
    id: true, sequence: true, status: true, ruta: true, isReturnToBase: true,
    actualArrival: true, actualDeparture: true, clientId: true,
    llegadaLat: true, llegadaLng: true, salidaLat: true, salidaLng: true, ubicacionOrigen: true,
    client: { select: { id: true, name: true, latitude: true, longitude: true } },
};

const SELECT_VIAJE = {
    id: true, date: true, reparto: true, rutas: true, driver: true, status: true,
    contractType: true, provider: true, value: true, pagaAparte: true, observations: true, notes: true,
    businessUnit: true, unidadesAMano: true, assignedMobileUser: true,
    startedAt: true, completedAt: true, exitTime: true, returnTime: true,
    linkedRoute: {
        select: {
            id: true, driverId: true, actualStartTime: true, actualEndTime: true,
            stops: { orderBy: { sequence: 'asc' as const }, select: SELECT_PARADA },
        },
    },
};

/** Los viajes pedidos, con su recorrido y sus paradas (solo lee). */
async function leerViajes(ctx: ContextoAsistente, ids: number[]): Promise<Map<number, any>> {
    const db: any = ctx.prisma;
    const lista = ids.length ? await db.trip.findMany({ where: { id: { in: ids } }, select: SELECT_VIAJE }) : [];
    const mapa = new Map<number, any>();
    for (const t of lista) mapa.set(Number(t.id), t);
    return mapa;
}

/** Arranque y cierre como los muestra la pantalla y el Excel (reporteTorre):
 *  los del recorrido y, si no hay, los del viaje. */
function arranqueDe(t: any): Date | null {
    const r = t && t.linkedRoute;
    return aFecha(r && r.actualStartTime) || aFecha(t && t.startedAt);
}
function cierreDe(t: any): Date | null {
    const r = t && t.linkedRoute;
    return aFecha(r && r.actualEndTime) || aFecha(t && t.completedAt);
}

function nombreParada(p: any): string {
    return '#' + p.sequence + ' ' + ((p.client && p.client.name) || 'sin nombre');
}

function etiquetaParada(status: any, deposito: boolean): string {
    const s = texto(status).toUpperCase();
    if (s === 'COMPLETED') return deposito ? 'cerrada' : 'entregada';
    if (s === 'UNDELIVERABLE') return 'no entregada';
    if (s === 'PENDING') return 'pendiente';
    if (s === 'ARRIVED') return 'en la parada';
    if (s === 'RETRY') return 'pospuesta';
    return s ? s.toLowerCase() : 'sin estado';
}

/** Busca una parada del viaje por numero de parada ('3', '#3'), por id de la
 *  parada, o por nombre (exacto o que lo contenga, si es una sola).
 *  Devuelve la parada o el texto del problema. */
function buscarParada(paradas: any[], ref: any): any | string {
    const s = texto(ref).replace(/^#\s*/, '');
    if (!s) return 'Falta decir que parada (numero de parada o nombre)';
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        const porSec = paradas.filter((p) => p.sequence === n);
        if (porSec.length === 1) return porSec[0];
        const porId = paradas.filter((p) => p.id === n);
        if (porId.length === 1) return porId[0];
        return 'No hay parada #' + n + ' en este viaje (tiene ' + paradas.length + ')';
    }
    const buscado = normalizarNombre(s);
    const exactas = paradas.filter((p) => normalizarNombre(p.client && p.client.name) === buscado);
    if (exactas.length === 1) return exactas[0];
    const lista = exactas.length ? exactas
        : paradas.filter((p) => normalizarNombre(p.client && p.client.name).indexOf(buscado) >= 0);
    if (lista.length === 1) return lista[0];
    const nombres = (lista.length ? lista : paradas).slice(0, 40).map(nombreParada).join(', ');
    if (!lista.length) return '"' + s + '" no es una parada de este viaje. Sus paradas: ' + nombres;
    return '"' + s + '" coincide con varias paradas (' + nombres + '): deci el numero de parada';
}

/** Guarda la propuesta (no la aplica) y arma lo que vuelve al modelo. */
async function proponer(ctx: ContextoAsistente, b: BorradorPropuesta, extra: Record<string, any> = {}): Promise<ResultadoHerramienta> {
    const p = await ctx.proponer(b);
    return ok(sinVacios({
        propuesta: p.id,
        titulo: p.titulo,
        resumen: p.resumen,
        riesgo: p.riesgo,
        requiereTexto: p.requiereTexto,
        vence: p.venceEn,
        estado: PIE_PROPUESTA,
        ...extra,
    }));
}

// ════════════════════════════════════════════════════════════════════════════
// gps_del_dia
// ════════════════════════════════════════════════════════════════════════════

interface PuntoMuestra { lat: number; lng: number; t: number; ruta: number | null; vel: number | null; cel: string | null; }

/** Los puntos que devuelve gps-del-dia: [lat, lng, hora, recorrido, velocidad, celular]. */
function puntosDeLaRespuesta(r: any): PuntoMuestra[] {
    const lista = r && Array.isArray(r.puntos) ? r.puntos : [];
    const out: PuntoMuestra[] = [];
    for (const p of lista) {
        if (!Array.isArray(p)) continue;
        const t = new Date(p[2]).getTime();
        if (!isFinite(t)) continue;
        out.push({
            lat: Number(p[0]), lng: Number(p[1]), t,
            ruta: p[3] === null || p[3] === undefined ? null : Number(p[3]),
            vel: p[4] === null || p[4] === undefined ? null : Number(p[4]),
            cel: p[5] === null || p[5] === undefined ? null : String(p[5]),
        });
    }
    return out.sort((a, b) => a.t - b.t);
}

interface VentanaRuta {
    routeId: number;
    viaje: number | null;
    reparto: string | null;
    chofer: string | null;
    estado: string | null;
    ini: Date | null;
    fin: Date | null;
}

/** El viaje que estaba en curso a esa hora (el que arranco ultimo, como gpsDeViaje). */
function viajeEnHora(ventanas: VentanaRuta[], t: number): VentanaRuta | null {
    let mejor: VentanaRuta | null = null;
    for (const v of ventanas) {
        if (!v.ini) continue;
        const ini = v.ini.getTime();
        const fin = v.fin ? v.fin.getTime() : ini + DURACION_MAXIMA_MS;
        if (t < ini || t > fin) continue;
        if (!mejor || ini > (mejor.ini as Date).getTime()) mejor = v;
    }
    return mejor;
}

function estadoViaje(status: any): string | null {
    const s = texto(status).toUpperCase();
    if (!s) return null;
    if (s === 'COMPLETED' || s === 'RETURNED') return 'cerrado';
    if (s === 'OUT_OF_PLANT') return 'en curso';
    if (s === 'PENDING') return 'pendiente';
    if (s === 'CANCELLED' || s === 'CANCELED') return 'cancelado';
    return s.toLowerCase();
}

/** De quien hay que mirar el GPS: usuarios de la app (R11, R16...) a partir
 *  del usuario, del chofer o del viaje. Devuelve el problema si no se puede. */
async function usuariosDelPedido(ctx: ContextoAsistente, input: any): Promise<{ fecha: string; usuarios: string[]; avisos: string[] } | string> {
    const db: any = ctx.prisma;
    if (input.fecha !== undefined && !esFecha(input.fecha)) return 'La fecha va como AAAA-MM-DD';
    let fecha: string = esFecha(input.fecha) ? input.fecha : '';
    const usuarios: string[] = [];
    const avisos: string[] = [];
    const agregar = (u: any) => {
        const s = texto(u);
        if (s && !usuarios.some((x) => x.toUpperCase() === s.toUpperCase())) usuarios.push(s);
    };

    const idViaje = idsDeTexto(input.viaje)[0];
    if (idViaje) {
        const t = await db.trip.findUnique({
            where: { id: idViaje },
            select: { id: true, date: true, assignedMobileUser: true, linkedRoute: { select: { driverId: true } } },
        });
        if (!t) return 'El viaje #' + idViaje + ' no existe';
        if (!fecha) fecha = diaDelViaje(t.date);
        const driverId = t.linkedRoute && t.linkedRoute.driverId;
        if (driverId) {
            const u = await db.user.findUnique({ where: { id: driverId }, select: { username: true } });
            if (u) agregar(u.username);
        }
        agregar(t.assignedMobileUser);
        if (!usuarios.length) avisos.push('El viaje #' + idViaje + ' no tiene usuario de la app asignado');
    }
    if (!fecha) return 'Falta la fecha (AAAA-MM-DD) o el numero de viaje';

    if (texto(input.usuario)) agregar(input.usuario);

    const chofer = texto(input.chofer);
    if (chofer) {
        const viajes = await db.trip.findMany({
            where: { date: { gte: desdeDiaViaje(fecha), lte: hastaDiaViaje(fecha) } },
            select: { id: true, driver: true, assignedMobileUser: true, linkedRoute: { select: { driverId: true } } },
            take: 2000,
        });
        const palabras = normalizarNombre(chofer).split(' ').filter(Boolean);
        const suyos = viajes.filter((t: any) => {
            const n = normalizarNombre(t.driver);
            return !!n && palabras.every((p) => n.indexOf(p) >= 0);
        });
        if (!suyos.length) {
            const nombres: string[] = [];
            for (const t of viajes) {
                const n = texto(t.driver);
                if (n && nombres.indexOf(n) < 0 && nombres.length < 40) nombres.push(n);
            }
            return 'No encontre viajes de "' + chofer + '" el ' + fecha + '.'
                + (nombres.length ? ' Choferes con viajes ese dia: ' + nombres.join(', ') + '.' : ' Ese dia no hay viajes cargados.')
                + ' Tambien se puede pedir por el usuario de la app (R11, R16...).';
        }
        const ids: string[] = [];
        for (const t of suyos) {
            const d = t.linkedRoute && t.linkedRoute.driverId;
            if (d && ids.indexOf(d) < 0) ids.push(d);
        }
        if (ids.length) {
            const us = await db.user.findMany({ where: { id: { in: ids } }, select: { username: true } });
            for (const u of us) agregar(u.username);
        }
        for (const t of suyos) agregar(t.assignedMobileUser);
        if (!usuarios.length) return 'Los viajes de "' + chofer + '" el ' + fecha + ' no tienen usuario de la app: no hay GPS para mirar';
    }

    if (!usuarios.length) return 'Deci el usuario de la app (R11, R16...), el chofer o el numero de viaje';
    if (usuarios.length > MAX_USUARIOS) {
        avisos.push('Hay ' + usuarios.length + ' usuarios de la app (' + usuarios.join(', ') + '); se muestran los primeros ' + MAX_USUARIOS);
        usuarios.length = MAX_USUARIOS;
    }
    return { fecha, usuarios, avisos };
}

/** El resumen del GPS de un usuario de la app en un dia. Nunca devuelve la
 *  lista de puntos: por viaje, cantidad, primero y ultimo; huecos sin señal;
 *  y si se pide una hora, donde estaba el camion. */
async function gpsDeUnUsuario(ctx: ContextoAsistente, fecha: string, usuario: string, umbralMin: number, hora: string | null): Promise<any> {
    const db: any = ctx.prisma;
    let resp: any;
    try {
        resp = await ctx.puente.get(RUTA_GPS_DEL_DIA, { fecha, usuario, cada: CADA_SEGUNDOS });
    } catch (e) {
        return { usuario, error: mensajeDe(e) };
    }
    const muestra = puntosDeLaRespuesta(resp);
    const u = await db.user.findFirst({
        where: { username: { equals: texto(resp && resp.usuario) || usuario, mode: 'insensitive' } },
        select: { id: true, username: true, fullName: true },
    });
    const desde = inicioDiaBA(fecha);
    const hasta = new Date(desde.getTime() + DIA_MS);
    const notas: string[] = [];

    // 1. Cuantos puntos de verdad hay en cada recorrido (la muestra es 1 cada 30 s)
    const porRuta = new Map<number | null, { puntos: number; primero: Date | null; ultimo: Date | null }>();
    let exactos = false;
    if (u) {
        try {
            const grupos = await db.deviceLocation.groupBy({
                by: ['routeId'],
                where: { driverId: u.id, timestamp: { gte: desde, lt: hasta } },
                _count: { _all: true }, _min: { timestamp: true }, _max: { timestamp: true },
            });
            for (const g of grupos) {
                porRuta.set(g.routeId === null || g.routeId === undefined ? null : Number(g.routeId), {
                    puntos: (g._count && g._count._all) || 0,
                    primero: g._min ? aFecha(g._min.timestamp) : null,
                    ultimo: g._max ? aFecha(g._max.timestamp) : null,
                });
            }
            exactos = true;
        } catch (e) {
            notas.push('Las cantidades por viaje salen de la muestra (1 punto cada ' + CADA_SEGUNDOS + ' s), no del total');
        }
    }
    if (!exactos) {
        for (const p of muestra) {
            const x = porRuta.get(p.ruta) || { puntos: 0, primero: null, ultimo: null };
            x.puntos++;
            if (!x.primero) x.primero = new Date(p.t);
            x.ultimo = new Date(p.t);
            porRuta.set(p.ruta, x);
        }
    }

    // 2. Los viajes de ese dia de ese usuario, y los recorridos donde hay puntos
    const ventanas: VentanaRuta[] = [];
    const vistas = new Set<number>();
    const sinRecorrido: number[] = [];
    const agregarVentana = (routeId: number, t: any, r: any) => {
        if (vistas.has(routeId)) return;
        vistas.add(routeId);
        ventanas.push({
            routeId,
            viaje: t ? Number(t.id) : null,
            reparto: t ? texto(t.reparto) || null : null,
            chofer: t ? texto(t.driver) || null : null,
            estado: t ? estadoViaje(t.status) : null,
            ini: aFecha(r && r.actualStartTime) || aFecha(t && t.startedAt),
            fin: aFecha(r && r.actualEndTime) || aFecha(t && t.completedAt),
        });
    };
    if (u) {
        const viajes = await db.trip.findMany({
            where: {
                date: { gte: desdeDiaViaje(fecha), lte: hastaDiaViaje(fecha) },
                OR: [
                    { assignedMobileUser: { equals: u.username, mode: 'insensitive' } },
                    { linkedRoute: { is: { driverId: u.id } } },
                ],
            },
            select: {
                id: true, reparto: true, driver: true, status: true, startedAt: true, completedAt: true,
                linkedRoute: { select: { id: true, actualStartTime: true, actualEndTime: true } },
            },
            take: 50,
        });
        for (const t of viajes) {
            if (t.linkedRoute) agregarVentana(Number(t.linkedRoute.id), t, t.linkedRoute);
            else sinRecorrido.push(Number(t.id));
        }
    }
    const faltan: number[] = [];
    porRuta.forEach((_v, k) => { if (k !== null && !vistas.has(k)) faltan.push(k); });
    if (faltan.length) {
        const rutas = await db.route.findMany({
            where: { id: { in: faltan } },
            select: {
                id: true, actualStartTime: true, actualEndTime: true,
                trip: { select: { id: true, reparto: true, driver: true, status: true, startedAt: true, completedAt: true } },
            },
        });
        for (const r of rutas) agregarVentana(Number(r.id), r.trip, r);
    }
    const borrados = faltan.filter((k) => !vistas.has(k));
    // Los que no tienen arranque van al final
    ventanas.sort((a, b) => (a.ini ? a.ini.getTime() : 9e15) - (b.ini ? b.ini.getTime() : 9e15));

    // 3. Una fila por viaje
    const filas: any[] = [];
    for (const v of ventanas) {
        const c = porRuta.get(v.routeId);
        const fila: any = {
            viaje: v.viaje,
            recorrido: v.routeId,
            reparto: v.reparto,
            chofer: v.chofer,
            estado: v.estado,
            arranque: horaBA(v.ini, fecha),
            cierre: horaBA(v.fin, fecha),
            duracion: duracionHm(v.ini, v.fin),
            puntos: c ? c.puntos : 0,
            primerPunto: c ? horaBA(c.primero, fecha) : null,
            ultimoPunto: c ? horaBA(c.ultimo, fecha) : null,
        };
        if (u && v.ini) {
            const fin = v.fin || new Date(Math.min(v.ini.getTime() + DURACION_MAXIMA_MS, Date.now()));
            try {
                // Puntos de este celular dentro del horario del viaje que quedaron con otro viaje (o con ninguno)
                const enOtro = await db.deviceLocation.count({
                    where: {
                        driverId: u.id,
                        timestamp: { gte: v.ini, lte: fin },
                        OR: [{ routeId: null }, { routeId: { not: v.routeId } }],
                    },
                });
                if (enOtro) fila.enSuHorarioGuardadosEnOtroViaje = enOtro;
                if (c && c.puntos) {
                    const fuera = await db.deviceLocation.count({
                        where: {
                            routeId: v.routeId,
                            driverId: u.id,
                            AND: [
                                { timestamp: { gte: desde, lt: hasta } },
                                { OR: [{ timestamp: { lt: v.ini } }, { timestamp: { gt: fin } }] },
                            ],
                        },
                    });
                    if (fuera) fila.fueraDeSuHorario = fuera;
                }
            } catch (e) {
                /* si no se puede contar, queda sin ese dato */
            }
        }
        if (!fila.puntos && fila.enSuHorarioGuardadosEnOtroViaje) {
            fila.nota = 'Su GPS quedo guardado con otro viaje (o sin viaje): se puede pasar con proponer_reasignar_gps';
        } else if (!fila.puntos) {
            fila.nota = 'Sin GPS en este viaje (no prueba que no se hizo: puede tener el GPS apagado)';
        } else {
            const partes: string[] = [];
            if (fila.enSuHorarioGuardadosEnOtroViaje) partes.push('parte del GPS de su horario quedo con otro viaje o sin viaje (se puede pasar con proponer_reasignar_gps)');
            if (fila.fueraDeSuHorario) partes.push('tiene puntos fuera de su horario: el horario del viaje puede estar corto, o el celular siguio con este viaje elegido');
            if (partes.length) fila.nota = conMayuscula(partes.join('; '));
        }
        filas.push(sinVacios(fila));
    }

    // 4. Huecos sin señal (sobre la muestra)
    const huecos: any[] = [];
    let huecosTotal = 0;
    for (let i = 1; i < muestra.length; i++) {
        const dt = muestra[i].t - muestra[i - 1].t;
        if (dt < umbralMin * MIN) continue;
        huecosTotal++;
        if (huecos.length >= MAX_HUECOS) continue;
        const v = viajeEnHora(ventanas, muestra[i - 1].t);
        huecos.push(sinVacios({
            desde: horaBA(muestra[i - 1].t, fecha),
            hasta: horaBA(muestra[i].t, fecha),
            sinSenal: aHorasMinutos(Math.round(dt / MIN)),
            enViaje: v ? v.viaje : null,
        }));
    }

    // 5. Donde estaba a una hora
    let aLaHora: any = null;
    if (hora) {
        const h = leerHora(hora, fecha, false);
        if (typeof h === 'string') {
            aLaHora = { hora, nota: h };
        } else if (h.valor && muestra.length) {
            const objetivo = h.valor.getTime();
            let cerca = muestra[0];
            for (const p of muestra) if (Math.abs(p.t - objetivo) < Math.abs(cerca.t - objetivo)) cerca = p;
            const dif = Math.round(Math.abs(cerca.t - objetivo) / MIN);
            if (dif > 15) {
                aLaHora = { hora, nota: 'No hay GPS cerca de esa hora: el punto mas cercano es de las ' + horaBA(cerca.t, fecha) };
            } else {
                const v = cerca.ruta !== null ? ventanas.filter((x) => x.routeId === cerca.ruta)[0] : null;
                let lugar: any = null;
                try { lugar = await establecimientoCercano(db, cerca.lat, cerca.lng); } catch (e) { lugar = null; }
                const kmh = cerca.vel === null ? null : Math.round(cerca.vel * 3.6);
                aLaHora = sinVacios({
                    hora,
                    punto: horaBA(cerca.t, fecha),
                    lat: Math.round(cerca.lat * 100000) / 100000,
                    lng: Math.round(cerca.lng * 100000) / 100000,
                    kmh,
                    quieto: kmh === null ? null : kmh < 6,
                    guardadoEnViaje: v ? v.viaje : (cerca.ruta === null ? 'sin viaje' : 'recorrido ' + cerca.ruta),
                    cerca: lugar ? lugar.nombre + ' (a ' + lugar.metros + ' m)' : 'a mas de ' + CERCA_DE_ALGO_M + ' m de cualquier establecimiento cargado',
                });
            }
        } else {
            aLaHora = { hora, nota: 'No hay GPS ese dia' };
        }
    }

    const sinViaje = porRuta.get(null);
    const celulares: string[] = [];
    for (const p of muestra) if (p.cel && celulares.indexOf(p.cel) < 0) celulares.push(p.cel);
    if (celulares.length > 1) notas.push('Ese dia mando GPS desde ' + celulares.length + ' celulares distintos');
    const total = resp && typeof resp.total === 'number' ? resp.total : muestra.length;
    if (!total) notas.push('El celular no mando GPS ese dia');
    if (sinRecorrido.length) notas.push('Viajes de ese dia sin recorrido (no pueden tener GPS): ' + sinRecorrido.map((x) => '#' + x).join(', '));

    return sinVacios({
        usuario: u ? u.username : (resp && resp.usuario) || usuario,
        nombre: u ? u.fullName : resp && resp.nombre,
        fecha,
        puntos: total,
        primerPunto: muestra.length ? horaBA(muestra[0].t, fecha) : null,
        ultimoPunto: muestra.length ? horaBA(muestra[muestra.length - 1].t, fecha) : null,
        viajes: filas,
        sinViaje: sinViaje && sinViaje.puntos ? sinViaje.puntos + ' puntos sin viaje (de ' + horaBA(sinViaje.primero, fecha) + ' a ' + horaBA(sinViaje.ultimo, fecha) + ')' : null,
        deViajesBorrados: borrados.length ? borrados.map((k) => 'recorrido ' + k + ': ' + ((porRuta.get(k) || { puntos: 0 }).puntos) + ' puntos (el viaje ya no existe)') : null,
        huecosSinSenal: huecos,
        huecosTotal: huecosTotal > huecos.length ? huecosTotal : null,
        aLaHora,
        nota: notas.length ? notas.join('. ') : null,
    });
}

const gpsDelDia: Herramienta = {
    nombre: 'gps_del_dia',
    descripcion:
        'Por donde anduvo el celular de un usuario de la app en un dia, resumido (nunca la lista de puntos). Se pide por usuario ' +
        'de la app (R11, R16...), por nombre de chofer (busca sus viajes de ese dia y sus usuarios) o por numero de viaje (toma su ' +
        'dia y su usuario). Devuelve por cada viaje del dia: arranque, cierre, duracion "h:mm", cantidad de puntos GPS, primer y ' +
        'ultimo punto, puntos fuera de su horario y puntos que caen en su horario pero quedaron guardados con otro viaje (GPS ' +
        '"robado": se arregla con proponer_reasignar_gps). Tambien puntos sin viaje, huecos largos sin señal (por defecto mas de ' +
        '10 min) y, si se pasa "hora", donde estaba el camion a esa hora (velocidad, si estaba quieto y el establecimiento cargado ' +
        'mas cercano). Que un viaje no tenga GPS no prueba que no se hizo. Usala para "¿dónde estaba el camión del #9434 a las ' +
        '11:30?", "¿por qué el #X no tiene GPS?", "¿a qué hora salió R16 el 24/11?".',
    esquema: {
        type: 'object',
        properties: {
            fecha: { type: 'string', description: 'El dia, YYYY-MM-DD (si se pasa viaje, se puede omitir)' },
            usuario: { type: 'string', description: 'Usuario de la app del celular, ej. R16' },
            chofer: { type: 'string', description: 'Nombre del chofer como figura en los viajes (o parte)' },
            viaje: { type: ['integer', 'string'], description: 'Numero de viaje: toma su dia y su usuario de la app' },
            hora: { type: 'string', description: 'Opcional, HH:MM: donde estaba el camion a esa hora' },
            minutosHueco: { type: 'integer', description: 'Desde cuantos minutos sin señal se cuenta un hueco (default 10)' },
        },
        additionalProperties: false,
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const i = input || {};
        const quien = texto(i.usuario) || texto(i.chofer) || (idsDeTexto(i.viaje)[0] ? 'el viaje #' + idsDeTexto(i.viaje)[0] : 'un celular');
        return 'Mirando el GPS de ' + quien + (texto(i.fecha) ? ' el ' + fechaCorta(i.fecha) : '');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const pedido = await usuariosDelPedido(ctx, i);
            if (typeof pedido === 'string') return fallo(pedido);
            const umbral = Math.max(2, Math.min(180, Math.floor(Number(i.minutosHueco)) || HUECO_DEFECTO_MIN));
            const hora = texto(i.hora) || null;
            const salida: any[] = [];
            for (const u of pedido.usuarios) salida.push(await gpsDeUnUsuario(ctx, pedido.fecha, u, umbral, hora));
            const errores = salida.filter((x) => x.error);
            if (errores.length === salida.length) {
                return fallo('No pude leer el GPS: ' + errores.map((x) => x.usuario + ': ' + x.error).join('; '));
            }
            return ok(sinVacios({
                fecha: pedido.fecha,
                porUsuario: salida,
                nota: pedido.avisos.length ? pedido.avisos.join('. ') : null,
            }));
        } catch (e) {
            return fallo('No pude armar el resumen del GPS: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// rastro_de_parada
// ════════════════════════════════════════════════════════════════════════════

interface PuntoGps { lat: number; lng: number; t: number; }
interface Visita { ini: number; fin: number; n: number; }

/** Las visitas del camion a un lugar: tramos de puntos dentro del radio
 *  (dos tramos a menos de 3 min se juntan). Prueba 120 m y despues 200 m.
 *  Una pasada de menos de un minuto no cuenta como visita. */
function visitasCerca(puntos: PuntoGps[], lat: number, lng: number): { radio: number; visitas: Visita[]; pasadas: number } {
    let ultimo = { radio: RADIOS_PARADA[RADIOS_PARADA.length - 1], visitas: [] as Visita[], pasadas: 0 };
    for (const radio of RADIOS_PARADA) {
        const todas: Visita[] = [];
        let cur: Visita | null = null;
        for (const p of puntos) {
            if (metros(p.lat, p.lng, lat, lng) > radio) continue;
            if (cur && p.t - cur.fin <= JUNTAR_VISITA_MS) { cur.fin = p.t; cur.n++; continue; }
            if (cur) todas.push(cur);
            cur = { ini: p.t, fin: p.t, n: 1 };
        }
        if (cur) todas.push(cur);
        const buenas = todas.filter((v) => v.fin - v.ini >= MIN);
        if (buenas.length) return { radio, visitas: buenas, pasadas: todas.length - buenas.length };
        ultimo = { radio, visitas: [], pasadas: todas.length };
    }
    return ultimo;
}

function textoDiferencia(m: number | null): string | null {
    if (m === null) return null;
    if (Math.abs(m) <= 0) return 'igual';
    return m > 0 ? 'marco ' + aHorasMinutos(m) + ' despues' : 'marco ' + aHorasMinutos(-m) + ' antes';
}

/** Lo que quiere decir la diferencia entre lo marcado y el GPS, en castellano. */
function lecturaDeDiferencias(dLleg: number | null, dSal: number | null): string {
    const t = TOLERANCIA_MIN;
    if ((dLleg === null || Math.abs(dLleg) <= t) && (dSal === null || Math.abs(dSal) <= t)) {
        return 'Coincide con el GPS (menos de ' + t + ' minutos de diferencia).';
    }
    const partes: string[] = [];
    if (dLleg !== null && dLleg < -t) partes.push('marco la llegada ' + aHorasMinutos(-dLleg) + ' antes de que llegara el camion');
    if (dLleg !== null && dLleg > t) partes.push('marco la llegada ' + aHorasMinutos(dLleg) + ' despues de llegar');
    if (dSal !== null && dSal > 15) partes.push('marco la salida ' + aHorasMinutos(dSal) + ' despues de irse: probablemente la cerro desde otro lado');
    else if (dSal !== null && dSal > t) partes.push('marco la salida ' + aHorasMinutos(dSal) + ' despues de irse');
    if (dSal !== null && dSal < -t) partes.push('marco la salida ' + aHorasMinutos(-dSal) + ' antes de que el camion se fuera');
    return conMayuscula(partes.join('; ')) + '.';
}

/** Una parada contra el GPS: cuando llego y se fue el camion, y lo que marco el chofer. */
function compararParada(p: any, puntos: PuntoGps[], dia: string): any {
    const c = p.client || {};
    const deposito = !!p.isReturnToBase;
    const lleg = aFecha(p.actualArrival), sal = aFecha(p.actualDeparture);
    const fila: any = {
        parada: nombreParada(p),
        estado: etiquetaParada(p.status, deposito),
        marcada: sinVacios({
            llegada: horaBA(lleg, dia),
            salida: horaBA(sal, dia),
            enLaParada: lleg && sal ? duracionHm(lleg, sal) : null,
        }),
    };
    if (!lleg && !sal) fila.marcada = 'sin marcar';
    const lat = c.latitude === null || c.latitude === undefined ? null : Number(c.latitude);
    const lng = c.longitude === null || c.longitude === undefined ? null : Number(c.longitude);
    if (lat === null || lng === null || !isFinite(lat) || !isFinite(lng)) {
        fila.lectura = 'El establecimiento no tiene ubicacion cargada: no se puede comparar con el GPS.';
        return fila;
    }
    // Donde estaba el celular cuando marco
    const latM = p.llegadaLat !== null && p.llegadaLat !== undefined ? p.llegadaLat : p.salidaLat;
    const lngM = p.llegadaLng !== null && p.llegadaLng !== undefined ? p.llegadaLng : p.salidaLng;
    if (latM !== null && latM !== undefined && lngM !== null && lngM !== undefined) {
        const d = Math.round(metros(Number(latM), Number(lngM), lat, lng));
        fila.marcoA = d + ' m del establecimiento' + (d > LEJOS_DE_LA_PARADA_M ? ' (lejos)' : '')
            + (p.ubicacionOrigen === 'recorrido' ? ' (ubicacion sacada del recorrido)' : '');
    }
    if (!puntos.length) {
        fila.lectura = 'No hay GPS en el horario del viaje: no se puede comparar.';
        return fila;
    }
    const v = visitasCerca(puntos, lat, lng);
    if (!v.visitas.length) {
        fila.lectura = v.pasadas
            ? 'El camion paso cerca pero no se quedo (menos de 1 minuto).'
            : 'Segun el GPS, el camion no paso cerca del establecimiento en el horario del viaje.';
        if (lleg || sal) fila.lectura += ' La parada esta marcada igual: puede que la haya marcado desde otro lado, o que la ubicacion del establecimiento este mal cargada.';
        return fila;
    }
    // La visita que corresponde a lo marcado: la mas cercana en hora a la marca
    const ref = lleg || sal;
    let principal = v.visitas[0];
    if (ref) {
        const r = ref.getTime();
        const distancia = (x: Visita) => (r >= x.ini && r <= x.fin ? 0 : Math.min(Math.abs(r - x.ini), Math.abs(r - x.fin)));
        for (const x of v.visitas) if (distancia(x) < distancia(principal)) principal = x;
    } else {
        for (const x of v.visitas) if (x.fin - x.ini > principal.fin - principal.ini) principal = x;
    }
    const otras = v.visitas.filter((x) => x !== principal).slice(0, 3)
        .map((x) => horaBA(x.ini, dia) + ' a ' + horaBA(x.fin, dia));
    fila.gps = sinVacios({
        llego: horaBA(principal.ini, dia),
        seFue: horaBA(principal.fin, dia),
        estuvo: duracionHm(principal.ini, principal.fin),
        otrasVisitas: otras,
        radio: v.radio + ' m',
    });
    if (ref) {
        const dLleg = lleg ? minutosEntre(principal.ini, lleg) : null;
        const dSal = sal ? minutosEntre(principal.fin, sal) : null;
        fila.diferencia = sinVacios({ llegada: textoDiferencia(dLleg), salida: textoDiferencia(dSal) });
        fila.lectura = lecturaDeDiferencias(dLleg, dSal);
        fila._coincide = (dLleg === null || Math.abs(dLleg) <= TOLERANCIA_MIN) && (dSal === null || Math.abs(dSal) <= TOLERANCIA_MIN);
    } else {
        fila.lectura = 'No esta marcada. Segun el GPS estuvo de ' + fila.gps.llego + ' a ' + fila.gps.seFue + '.';
    }
    return fila;
}

async function rastroDelViaje(ctx: ContextoAsistente, id: number, refParada: any): Promise<ResultadoHerramienta> {
    const db: any = ctx.prisma;
    const t = (await leerViajes(ctx, [id])).get(id);
    if (!t) return fallo('El viaje #' + id + ' no existe');
    const r = t.linkedRoute;
    if (!r || !Array.isArray(r.stops) || !r.stops.length) return fallo('El viaje #' + id + ' no tiene paradas cargadas');
    const dia = diaDelViaje(t.date);
    let paradas: any[] = r.stops;
    if (texto(refParada)) {
        const b = buscarParada(paradas, refParada);
        if (typeof b === 'string') return fallo(b);
        paradas = [b];
    }

    // Ventana de puntos: el horario del viaje (o la salida y llegada cargadas)
    // con media hora de margen, estirada para cubrir las marcas de las paradas.
    const ini = aFecha(r.actualStartTime) || aFecha(t.startedAt) || aFecha(t.exitTime);
    const fin = aFecha(r.actualEndTime) || aFecha(t.completedAt) || aFecha(t.returnTime);
    let desde: number, hasta: number;
    if (ini) {
        desde = ini.getTime() - MARGEN_RASTRO_MS;
        hasta = (fin && fin > ini ? fin.getTime() : ini.getTime() + DURACION_MAXIMA_MS) + MARGEN_RASTRO_MS;
    } else {
        desde = inicioDiaBA(dia).getTime();
        hasta = desde + DIA_MS;
    }
    for (const p of paradas) {
        for (const x of [p.actualArrival, p.actualDeparture]) {
            const d = aFecha(x);
            if (!d) continue;
            desde = Math.min(desde, d.getTime() - MARGEN_RASTRO_MS);
            hasta = Math.max(hasta, d.getTime() + MARGEN_RASTRO_MS);
        }
    }
    if (hasta - desde > 36 * 3600000) hasta = desde + 36 * 3600000;

    // Los puntos del celular del chofer en ese horario (incluye los que
    // quedaron guardados con otro viaje); sin chofer, los del recorrido.
    const where = r.driverId
        ? { driverId: r.driverId, timestamp: { gte: new Date(desde), lte: new Date(hasta) } }
        : { routeId: r.id, timestamp: { gte: new Date(desde), lte: new Date(hasta) } };
    const crudos = await db.deviceLocation.findMany({
        where,
        select: { latitude: true, longitude: true, timestamp: true, capturedAt: true },
        orderBy: { timestamp: 'asc' },
        take: 60000,
    });
    const puntos: PuntoGps[] = crudos
        .map((g: any) => ({ lat: Number(g.latitude), lng: Number(g.longitude), t: new Date(g.capturedAt || g.timestamp).getTime() }))
        .filter((p: PuntoGps) => isFinite(p.t) && isFinite(p.lat) && isFinite(p.lng))
        .sort((a: PuntoGps, b: PuntoGps) => a.t - b.t);

    const filas = paradas.slice(0, MAX_PARADAS_PEDIDAS).map((p) => compararParada(p, puntos, dia));
    let coinciden = 0, noCoinciden = 0;
    for (const f of filas) {
        if (f._coincide === true) coinciden++;
        else if (f._coincide === false) noCoinciden++;
        delete f._coincide;
    }
    const notas: string[] = [];
    notas.push(r.driverId
        ? 'Se usan los puntos del celular del chofer en el horario del viaje (mas media hora antes y despues), esten guardados con este viaje o con otro'
        : 'El viaje no tiene chofer de la app: se usan solo los puntos guardados con este viaje');
    if (paradas.length > MAX_PARADAS_PEDIDAS) notas.push('Se muestran las primeras ' + MAX_PARADAS_PEDIDAS + ' paradas');
    notas.push('Comparar sirve para saber si paso y a que hora; no sirve si el chofer marco la parada desde otro lado (por ejemplo todas juntas al volver)');

    return ok(sinVacios({
        viaje: t.id,
        fecha: dia,
        reparto: t.reparto,
        chofer: t.driver,
        arranque: horaBA(ini, dia),
        cierre: horaBA(fin, dia),
        puntosGps: puntos.length,
        coincidenConElGps: filas.length > 1 ? coinciden : null,
        noCoinciden: filas.length > 1 ? noCoinciden : null,
        paradas: filas,
        nota: notas.join('. '),
    }));
}

async function rastroPorNombres(ctx: ContextoAsistente, nombres: string[]): Promise<ResultadoHerramienta> {
    const resp = await ctx.puente.post(RUTA_RASTRO, { nombres: nombres.slice(0, 10) });
    if (resp && resp.error) return fallo(String(resp.error));
    const resultados = resp && Array.isArray(resp.resultados) ? resp.resultados : [];
    return ok(sinVacios({
        establecimientos: resultados.map((x: any) => sinVacios({
            establecimiento: x.nombre,
            tieneUbicacionCargada: !!x.yaUbicada,
            visitasConRastro: x.visitasConRastro,
            lugarSegunGps: x.propuesta ? sinVacios({
                lat: x.propuesta.lat,
                lng: x.propuesta.lon,
                visitasQueCoinciden: x.propuesta.visitasQueCoinciden,
                separacionM: x.propuesta.separacionM,
                confiable: !!x.propuesta.confiable,
            }) : null,
            visitas: (Array.isArray(x.visitas) ? x.visitas : []).map((v: any) => sinVacios({
                viaje: v.viaje,
                reparto: v.reparto,
                chofer: v.chofer,
                marcoLaLlegada: v.cuando,
                puntos: v.puntos,
                quietos: v.quietos,
                dispersionM: v.dispersionM,
            })),
        })),
        nota: 'Por nombre se ve donde estaba el camion cuando el chofer marco la llegada (3 minutos antes y despues), en las ultimas 40 visitas marcadas. '
            + '"marcoLaLlegada" va como dia/mes hora. Una visita con pocos puntos quietos o mucha dispersion puede ser una marca hecha desde otro lado. '
            + 'Para ver cuando llego y se fue el camion en un viaje puntual, pedi con el numero de viaje.',
    }));
}

const rastroDeParada: Herramienta = {
    nombre: 'rastro_de_parada',
    descripcion:
        'Compara lo que marco el chofer en las paradas con lo que dice el GPS. Con "viaje" (y opcional "parada": numero de parada o ' +
        'nombre): para cada parada, cuando llego y cuando se fue el camion segun el GPS (estadia a menos de 120-200 m del ' +
        'establecimiento), lo marcado, la diferencia en minutos, a cuantos metros del lugar marco, y una lectura ("coincide", ' +
        '"marco la salida 0:40 despues de irse: probablemente la cerro desde otro lado", "el camion no paso cerca"). Sirve para ' +
        'saber si paso y a que hora, y para corregir horas de paradas. Con "nombres" (sin viaje): donde estaba el camion cuando se ' +
        'marco la llegada en las ultimas visitas a esos establecimientos, util para ubicar un establecimiento sin direccion.',
    esquema: {
        type: 'object',
        properties: {
            viaje: { type: ['integer', 'string'], description: 'Numero de viaje' },
            parada: { type: ['integer', 'string'], description: 'Opcional: numero de parada del viaje (#3) o nombre del establecimiento' },
            nombres: { type: 'array', items: { type: 'string' }, description: 'Nombres de establecimientos (sin viaje), hasta 10' },
        },
        additionalProperties: false,
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const i = input || {};
        const id = idsDeTexto(i.viaje)[0];
        if (id) return 'Comparando las paradas del viaje #' + id + ' con el GPS';
        const n = Array.isArray(i.nombres) ? i.nombres.map(texto).filter(Boolean) : [];
        return 'Buscando el rastro GPS de ' + (n.length ? n.slice(0, 3).join(', ') : 'unas paradas');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const id = idsDeTexto(i.viaje)[0];
            const nombres: string[] = Array.isArray(i.nombres) ? i.nombres.map(texto).filter(Boolean) : [];
            if (id) return await rastroDelViaje(ctx, id, i.parada);
            if (nombres.length) return await rastroPorNombres(ctx, nombres);
            return fallo('Deci el viaje (y si queres la parada) o los nombres de los establecimientos');
        } catch (e) {
            return fallo('No pude armar el rastro: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// Reasignar GPS: simulacion comun a simular_reasignar_gps y proponer_reasignar_gps
// ════════════════════════════════════════════════════════════════════════════

interface OrigenDePuntos { routeId: number | null; viaje: number | null; puntos: number | null; }

interface FilaReasignacion {
    routeId: number;
    viaje: number | null;
    reparto: string | null;
    chofer: string | null;
    fecha: string | null;
    horario: string | null;
    puntosAhora: number | null;
    recibe: number;
    origen: OrigenDePuntos[];
}

/** Cuantos puntos vienen de cada recorrido, con la misma regla que
 *  reasignarGpsDeRutas (gpsDeViaje.ts): el horario de cada viaje, cortado
 *  donde arranca el siguiente viaje del mismo chofer. Solo lee. */
async function contarOrigenes(db: any, desde: string, hasta: string, porRuta: any[]): Promise<Map<number, Array<{ routeId: number | null; puntos: number }>>> {
    const salida = new Map<number, Array<{ routeId: number | null; puntos: number }>>();
    const choferes: string[] = [];
    for (const pr of porRuta) if (pr && pr.driverId && choferes.indexOf(pr.driverId) < 0) choferes.push(pr.driverId);
    if (!choferes.length) return salida;
    const d = new Date(desde + 'T00:00:00.000Z');
    const h = new Date(hasta + 'T23:59:59.999Z');
    const rutas = await db.route.findMany({
        where: {
            driverId: { in: choferes },
            actualStartTime: { not: null, lte: h },
            OR: [{ actualEndTime: null }, { actualEndTime: { gte: d } }],
        },
        select: { id: true, driverId: true, actualStartTime: true, actualEndTime: true },
    });
    const ahora = Date.now();
    for (const pr of porRuta) {
        const r = rutas.filter((x: any) => x.id === Number(pr.routeId))[0];
        if (!r) continue;
        const ini = new Date(r.actualStartTime).getTime();
        const finBase = r.actualEndTime ? new Date(r.actualEndTime).getTime() : ahora;
        let fin = Math.min(finBase, ini + DURACION_MAXIMA_MS);
        let finAbierto = false;
        for (const o of rutas) {
            if (o.id === r.id || o.driverId !== r.driverId) continue;
            const oIni = new Date(o.actualStartTime).getTime();
            if ((oIni > ini || (oIni === ini && o.id > r.id)) && oIni <= fin) { fin = oIni; finAbierto = true; }
        }
        if (fin <= ini) continue;
        const grupos = await db.deviceLocation.groupBy({
            by: ['routeId'],
            where: {
                driverId: r.driverId,
                timestamp: finAbierto ? { gte: new Date(ini), lt: new Date(fin) } : { gte: new Date(ini), lte: new Date(fin) },
                OR: [{ routeId: null }, { routeId: { not: r.id } }],
            },
            _count: { _all: true },
        });
        salida.set(Number(r.id), grupos.map((g: any) => ({
            routeId: g.routeId === null || g.routeId === undefined ? null : Number(g.routeId),
            puntos: (g._count && g._count._all) || 0,
        })));
    }
    return salida;
}

/** Corre reasignar-gps con dryRun por el puente y lo enriquece con los
 *  viajes, los puntos que tiene cada uno ahora y de donde viene cada punto. */
async function simularReasignacion(ctx: ContextoAsistente, desde: string, hasta: string, rutas: number[]): Promise<{
    total: number; revisados: number; filas: FilaReasignacion[]; puntosAhora: Map<number, number>; viajeDeRuta: Map<number, any>; detalleDeOrigen: boolean; cruda: any;
}> {
    const db: any = ctx.prisma;
    const cuerpo: any = { desde, hasta, dryRun: true };
    if (rutas.length) cuerpo.rutas = rutas;
    const resp = await ctx.puente.post(RUTA_REASIGNAR, cuerpo);
    const porRuta: any[] = resp && Array.isArray(resp.porRuta) ? resp.porRuta : [];

    let origenes: Map<number, Array<{ routeId: number | null; puntos: number }>> | null = null;
    try { origenes = await contarOrigenes(db, desde, hasta, porRuta); } catch (e) { origenes = null; }

    // Todos los recorridos que aparecen (los que reciben y los que pierden)
    const ids: number[] = [];
    for (const pr of porRuta) {
        ids.push(Number(pr.routeId));
        for (const o of (Array.isArray(pr.desde) ? pr.desde : [])) if (o !== null && o !== undefined) ids.push(Number(o));
    }
    const todos = unicos(ids.filter((n) => isFinite(n)));
    const viajeDeRuta = new Map<number, any>();
    const puntosAhora = new Map<number, number>();
    if (todos.length) {
        const rs = await db.route.findMany({
            where: { id: { in: todos } },
            select: {
                id: true, actualStartTime: true, actualEndTime: true,
                trip: { select: { id: true, reparto: true, driver: true, date: true } },
            },
        });
        for (const r of rs) viajeDeRuta.set(Number(r.id), r);
        try {
            const grupos = await db.deviceLocation.groupBy({ by: ['routeId'], where: { routeId: { in: todos } }, _count: { _all: true } });
            for (const g of grupos) puntosAhora.set(Number(g.routeId), (g._count && g._count._all) || 0);
        } catch (e) { /* queda sin el conteo de ahora */ }
    }

    const filas: FilaReasignacion[] = porRuta.map((pr: any) => {
        const routeId = Number(pr.routeId);
        const r = viajeDeRuta.get(routeId);
        const t = r && r.trip;
        const dia = t ? diaDelViaje(t.date) : diaBA(r && r.actualStartTime);
        const lista = origenes ? origenes.get(routeId) : undefined;
        const origen: OrigenDePuntos[] = lista
            ? lista.map((o) => ({
                routeId: o.routeId,
                viaje: o.routeId === null ? null : ((viajeDeRuta.get(o.routeId) || {}).trip || {}).id || null,
                puntos: o.puntos,
            }))
            : (Array.isArray(pr.desde) ? pr.desde : []).map((o: any) => ({
                routeId: o === null || o === undefined ? null : Number(o),
                viaje: o === null || o === undefined ? null : ((viajeDeRuta.get(Number(o)) || {}).trip || {}).id || null,
                puntos: null,
            }));
        return {
            routeId,
            viaje: t ? Number(t.id) : null,
            reparto: t ? texto(t.reparto) || null : null,
            chofer: t ? texto(t.driver) || null : null,
            fecha: dia || null,
            horario: r ? (horaBA(r.actualStartTime, dia) || '--') + ' a ' + (horaBA(r.actualEndTime, dia) || 'sin cerrar') : null,
            puntosAhora: puntosAhora.has(routeId) ? (puntosAhora.get(routeId) as number) : (r ? 0 : null),
            recibe: Number(pr.puntos) || 0,
            origen,
        };
    });
    return {
        total: Number(resp && resp.puntosMovidos) || 0,
        revisados: Number(resp && resp.rutasRevisadas) || 0,
        filas,
        puntosAhora,
        viajeDeRuta,
        detalleDeOrigen: !!origenes,
        cruda: resp,
    };
}

function nombreOrigen(o: OrigenDePuntos): string {
    if (o.routeId === null) return 'sin viaje';
    return o.viaje ? '#' + o.viaje : 'recorrido ' + o.routeId + ' (sin viaje)';
}

function filaParaMostrar(f: FilaReasignacion): any {
    return sinVacios({
        viaje: f.viaje,
        recorrido: f.viaje ? null : f.routeId,
        fecha: f.fecha,
        reparto: f.reparto,
        chofer: f.chofer,
        horario: f.horario,
        puntosAhora: f.puntosAhora,
        recibe: f.recibe,
        quedaria: f.puntosAhora === null ? null : f.puntosAhora + f.recibe,
        vienenDe: f.origen.map((o) => nombreOrigen(o) + (o.puntos === null ? '' : ': ' + o.puntos)),
    });
}

/** Lee desde/hasta y los recorridos de un pedido de reasignacion. */
async function rutasDeViajes(ctx: ContextoAsistente, ids: number[]): Promise<{ usables: any[]; avisos: string[] }> {
    const db: any = ctx.prisma;
    const avisos: string[] = [];
    if (!ids.length) return { usables: [], avisos };
    const rutas = await db.route.findMany({
        where: { tripId: { in: ids } },
        select: { id: true, tripId: true, actualStartTime: true, actualEndTime: true },
    });
    const sinRuta = ids.filter((id) => !rutas.some((r: any) => Number(r.tripId) === id));
    if (sinRuta.length) avisos.push('Sin recorrido (no pueden recibir GPS): ' + sinRuta.map((x) => '#' + x).join(', '));
    const sinArranque = rutas.filter((r: any) => !r.actualStartTime).map((r: any) => '#' + r.tripId);
    if (sinArranque.length) avisos.push('Sin hora de arranque (no tienen horario para recibir GPS): ' + sinArranque.join(', '));
    return { usables: rutas.filter((r: any) => r.actualStartTime), avisos };
}

/** desde/hasta en dias UTC (como los usa reasignar-gps) que cubren el horario de los recorridos. */
function rangoDeRutas(rutas: any[]): { desde: string; hasta: string } {
    let desde = '', hasta = '';
    for (const r of rutas) {
        const a = new Date(r.actualStartTime).toISOString().slice(0, 10);
        const b = new Date(r.actualEndTime || r.actualStartTime).toISOString().slice(0, 10);
        if (!desde || a < desde) desde = a;
        if (!hasta || b > hasta) hasta = b;
        if (a > hasta) hasta = a;
    }
    return { desde, hasta };
}

const simularReasignarGps: Herramienta = {
    nombre: 'simular_reasignar_gps',
    descripcion:
        'Simula (no cambia nada) pasar a cada viaje los puntos GPS de su chofer que cayeron en su horario pero quedaron guardados ' +
        'con otro viaje o sin viaje (pasa cuando un chofer tiene dos viajes abiertos, o un viaje cargado a mano le "roba" el GPS a ' +
        'otro). Se puede limitar a unos viajes ("viajes") o mirar un rango de dias entero (hasta 7 dias sin filtro). Devuelve por ' +
        'cada viaje que recibe: horario, puntos que tiene ahora, cuantos recibe, cuantos quedaria y de que viajes vienen (con ' +
        'cantidad). Usala solo para mirar un rango sin proponer nada; si ya sabes que viajes tienen que recibir el GPS, anda ' +
        'directo a proponer_reasignar_gps (tambien simula). Conviene corregir antes los horarios de los viajes.',
    esquema: {
        type: 'object',
        properties: {
            viajes: { type: 'array', items: { type: ['integer', 'string'] }, description: 'Numeros de viaje que reciben (opcional)' },
            desde: { type: 'string', description: 'YYYY-MM-DD (si se pasan viajes, se puede omitir)' },
            hasta: { type: 'string', description: 'YYYY-MM-DD (default: igual a desde)' },
        },
        additionalProperties: false,
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const i = input || {};
        const ids = idsDeTexto(i.viajes);
        if (ids.length) return 'Simulando pasar el GPS a ' + ids.slice(0, 5).map((x) => '#' + x).join(', ');
        return 'Simulando pasar el GPS a su viaje' + (texto(i.desde) ? ' (' + fechaCorta(i.desde) + (texto(i.hasta) && texto(i.hasta) !== texto(i.desde) ? ' a ' + fechaCorta(i.hasta) : '') + ')' : '');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const ids = idsDeTexto(i.viajes);
            if (ids.length > MAX_VIAJES_REASIGNAR) return fallo('Hasta ' + MAX_VIAJES_REASIGNAR + ' viajes por vez');
            const avisos: string[] = [];
            let rutas: number[] = [];
            let desde = texto(i.desde), hasta = texto(i.hasta);
            if (ids.length) {
                const r = await rutasDeViajes(ctx, ids);
                avisos.push.apply(avisos, r.avisos);
                if (!r.usables.length) return fallo('Ninguno de esos viajes puede recibir GPS. ' + avisos.join('. '));
                rutas = r.usables.map((x: any) => Number(x.id));
                const rango = rangoDeRutas(r.usables);
                if (!desde || rango.desde < desde) desde = rango.desde;
                if (!hasta || rango.hasta > hasta) hasta = rango.hasta;
            }
            if (!hasta) hasta = desde;
            if (!esFecha(desde) || !esFecha(hasta)) return fallo('Faltan desde y hasta (YYYY-MM-DD) o los numeros de viaje');
            if (hasta < desde) return fallo('hasta no puede ser antes que desde');
            const dias = diasEntre(desde, hasta) + 1;
            if (!rutas.length && dias > MAX_DIAS_SIMULAR_SIN_FILTRO) return fallo('Sin viajes puntuales se simulan hasta ' + MAX_DIAS_SIMULAR_SIN_FILTRO + ' dias');
            if (dias > MAX_DIAS_REASIGNAR) return fallo('Hasta ' + MAX_DIAS_REASIGNAR + ' dias por vez');

            const sim = await simularReasignacion(ctx, desde, hasta, rutas);
            if (!sim.detalleDeOrigen) avisos.push('No pude contar cuantos puntos vienen de cada viaje: solo se sabe de cuales');
            avisos.push('Los dias van de 00:00 a 23:59 UTC (21:00 a 20:59 de Buenos Aires), como los usa el sistema');
            return ok(sinVacios({
                desde, hasta,
                recorridosRevisados: sim.revisados,
                puntosQuePasarian: sim.total,
                viajes: sim.filas.map(filaParaMostrar),
                nota: (sim.total ? '' : 'No hay puntos para pasar: cada punto ya esta en el viaje que el chofer tenia en curso a esa hora. ') + avisos.join('. '),
            }));
        } catch (e) {
            return fallo('No pude simular: ' + mensajeDe(e));
        }
    },
};

const proponerReasignarGps: Herramienta = {
    nombre: 'proponer_reasignar_gps',
    descripcion:
        'Propone pasar a cada viaje pedido los puntos GPS de su chofer que cayeron en su horario y quedaron guardados con otro ' +
        'viaje o sin viaje. Simula con el sistema y arma la propuesta con puntos antes -> despues de cada viaje que recibe y de ' +
        'cada viaje que pierde. Solo reciben los viajes pedidos (los demas no se tocan). El dibujo del recorrido de los viajes ' +
        'tocados se vuelve a armar solo. No cambia plata. Si los horarios estan mal, corregilos antes (proponer_horarios_viaje), ' +
        'porque el GPS se reparte por horario. NO aplica: queda esperando que la persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            viajes: { type: 'array', items: { type: ['integer', 'string'] }, description: 'Numeros de los viajes que tienen que recibir su GPS' },
            desde: { type: 'string', description: 'Opcional, YYYY-MM-DD (default: sale del horario de los viajes)' },
            hasta: { type: 'string', description: 'Opcional, YYYY-MM-DD' },
        },
        required: ['viajes'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const ids = idsDeTexto(input && input.viajes);
        return 'Armando la propuesta para pasar el GPS a ' + (ids.length ? ids.slice(0, 5).map((x) => '#' + x).join(', ') : 'unos viajes');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const ids = idsDeTexto(i.viajes);
            if (!ids.length) return fallo('Deci a que viajes hay que pasarles su GPS (numeros de viaje)');
            if (ids.length > MAX_VIAJES_REASIGNAR) return fallo('Hasta ' + MAX_VIAJES_REASIGNAR + ' viajes por vez');
            const r = await rutasDeViajes(ctx, ids);
            const avisos = r.avisos.slice();
            if (!r.usables.length) return fallo('Ninguno de esos viajes puede recibir GPS. ' + avisos.join('. '));
            const rutas = r.usables.map((x: any) => Number(x.id));
            const rango = rangoDeRutas(r.usables);
            const desde = esFecha(i.desde) && i.desde < rango.desde ? i.desde : rango.desde;
            const hasta = esFecha(i.hasta) && i.hasta > rango.hasta ? i.hasta : rango.hasta;
            if (diasEntre(desde, hasta) + 1 > MAX_DIAS_REASIGNAR) return fallo('Los viajes abarcan mas de ' + MAX_DIAS_REASIGNAR + ' dias: pedilos por partes');

            const sim = await simularReasignacion(ctx, desde, hasta, rutas);
            const filas = sim.filas.filter((f) => f.recibe > 0);
            if (!sim.total || !filas.length) {
                return ok(sinVacios({
                    nada: true,
                    nota: 'No hay puntos para pasar: el GPS de esos viajes ya esta donde corresponde segun su horario. '
                        + 'Si el viaje no tiene GPS, puede que el celular no haya mandado o que el horario del viaje no cubra cuando anduvo. '
                        + avisos.join('. '),
                }));
            }

            // Antes -> despues: los que reciben y los que pierden
            const cambios: CambioPropuesto[] = [];
            const viajes: number[] = [];
            const pierden = new Map<string, { origen: OrigenDePuntos; puntos: number }>();
            let hayOtroViaje = false;
            for (const f of filas) {
                if (f.viaje) viajes.push(f.viaje);
                cambios.push({
                    viaje: f.viaje,
                    campo: 'puntos GPS',
                    antes: f.puntosAhora === null ? 'sin dato' : f.puntosAhora,
                    despues: f.puntosAhora === null ? '+' + f.recibe : f.puntosAhora + f.recibe,
                });
                for (const o of f.origen) {
                    if (o.routeId !== null) hayOtroViaje = true;
                    const k = o.routeId === null ? 'sin' : String(o.routeId);
                    const x = pierden.get(k) || { origen: o, puntos: 0 };
                    x.puntos += o.puntos || 0;
                    pierden.set(k, x);
                }
            }
            pierden.forEach((x) => {
                const o = x.origen;
                if (o.routeId === null) {
                    cambios.push({ viaje: null, campo: 'puntos GPS sin viaje (de ese chofer)', antes: sim.detalleDeOrigen ? x.puntos : 'algunos', despues: 0 });
                    return;
                }
                if (o.viaje) viajes.push(o.viaje);
                const ahora = sim.puntosAhora.has(o.routeId) ? (sim.puntosAhora.get(o.routeId) as number) : null;
                cambios.push({
                    viaje: o.viaje,
                    parada: o.viaje ? null : 'recorrido ' + o.routeId + ' (sin viaje)',
                    campo: 'puntos GPS',
                    antes: ahora === null ? 'sin dato' : ahora,
                    despues: sim.detalleDeOrigen && ahora !== null ? Math.max(0, ahora - x.puntos) : 'pierde los de ese horario',
                });
            });

            const recibenTxt = filas.map((f) => (f.viaje ? '#' + f.viaje : 'recorrido ' + f.routeId) + ' recibe ' + f.recibe
                + ' (de ' + f.origen.map(nombreOrigen).join(', ') + ')').join('; ');
            const plan: PasoDelPlan[] = [{
                ruta: RUTA_REASIGNAR,
                cuerpo: { desde, hasta, rutas },
                conDryRun: true,
                descripcion: 'Pasar ' + sim.total + ' puntos GPS a su viaje (' + recibenTxt + ')',
            }];
            if (hayOtroViaje) avisos.push('Le saca puntos a otros viajes: esos viajes se quedan sin el rastro de ese horario (es el horario del viaje que recibe)');
            avisos.push('El dibujo del recorrido de los viajes tocados se vuelve a armar solo');
            const borrador: BorradorPropuesta = {
                titulo: filas.length === 1 && filas[0].viaje
                    ? 'Pasar el GPS al viaje #' + filas[0].viaje
                    : 'Pasar el GPS a ' + filas.length + ' viajes',
                resumen: recibenTxt + '. ' + sim.total + ' puntos en total. No cambia plata.',
                viajes: unicos(viajes),
                cambios,
                efectoPlata: 0,
                riesgo: hayOtroViaje ? 'medio' : 'bajo',
                requiereTexto: null,
                plan,
                simulacion: recortar({ desde, hasta, puntosMovidos: sim.total, viajes: sim.filas.map(filaParaMostrar) }, 20000),
            };
            return await proponer(ctx, borrador, { viajes: filas.map(filaParaMostrar), nota: avisos.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// proponer_horarios_viaje
// ════════════════════════════════════════════════════════════════════════════

/** El viaje que lleva la tarifa del dia del chofer: el primero por arranque
 *  (o salida cargada) que no paga aparte. `override` cambia el arranque de un viaje. */
function primeroDelDia(viajes: any[], override: { id: number; arranque: Date | null } | null): number | null {
    const candidatos = viajes.filter((v) => !(v.pagaAparte === true || RE_PAGA_APARTE.test(texto(v.observations) + ' ' + texto(v.notes))));
    if (!candidatos.length) return null;
    const clave = (v: any): number => {
        let d: Date | null;
        if (override && v.id === override.id) d = override.arranque;
        else d = aFecha(v.linkedRoute && v.linkedRoute.actualStartTime) || aFecha(v.exitTime);
        return d ? d.getTime() : Infinity;
    };
    candidatos.sort((a, b) => clave(a) - clave(b) || a.id - b.id);
    return candidatos[0].id;
}

/** Si cambiar el arranque de un tercerizado cambia cual es su primer viaje del dia. */
async function avisoTarifaDelDia(db: any, t: any, nuevoArranque: Date | null): Promise<string | null> {
    if (!/TERC/i.test(texto(t.contractType)) || !texto(t.driver)) return null;
    const dia = diaDelViaje(t.date);
    const otros = await db.trip.findMany({
        where: {
            date: { gte: desdeDiaViaje(dia), lte: hastaDiaViaje(dia) },
            driver: { equals: texto(t.driver), mode: 'insensitive' },
            id: { not: t.id },
        },
        select: {
            id: true, pagaAparte: true, observations: true, notes: true, exitTime: true,
            linkedRoute: { select: { actualStartTime: true } },
        },
    });
    if (!otros.length) return null;
    const todos = [t].concat(otros);
    const antes = primeroDelDia(todos, null);
    const despues = primeroDelDia(todos, { id: t.id, arranque: nuevoArranque });
    if (antes === despues || despues === null) return null;
    return 'Con el arranque nuevo, el primer viaje del dia de ' + texto(t.driver) + ' pasaria a ser el #' + despues
        + ' (hoy es el #' + antes + '). Este cambio no recalcula la tarifa del dia; si se recalcula despues, la tarifa pasaria a ese viaje';
}

const proponerHorariosViaje: Herramienta = {
    nombre: 'proponer_horarios_viaje',
    descripcion:
        'Propone corregir el arranque y/o el cierre real de uno o varios viajes (lo que muestra la pantalla y el Excel, y de donde ' +
        'sale la duracion). Las horas van "HH:MM" del dia del viaje (o "AAAA-MM-DD HH:MM" si es otro dia; un cierre mas temprano ' +
        'que el arranque se toma del dia siguiente). Por defecto tambien iguala la salida y llegada cargadas. Simula con el ' +
        'sistema y arma la propuesta con arranque, cierre y duracion "h:mm" antes -> despues; avisa paradas marcadas que quedan ' +
        'fuera del horario nuevo, viajes que pasan de 8:30 h y si cambia el primer viaje del dia de un tercerizado. No recalcula ' +
        'plata. Opcional "reasignarGps": despues de corregir, pasa a cada viaje el GPS de su horario nuevo. Usala para "el #9434 ' +
        'arranco 7:10, no 7:40" o para cortar un viaje que quedo abierto, solo si la persona confirma a que hora volvio. Si avisa ' +
        'que cambia el primer viaje del dia de un tercerizado, la plata no se mueve sola: explicaselo y, si la persona quiere que ' +
        'la tarifa pase al otro viaje, despues de aplicar propone el cambio de valor con proponer_editar_viajes (al guardar, el ' +
        'sistema recalcula la tarifa del dia). NO aplica: queda esperando que la persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            cambios: {
                type: 'array',
                description: 'Hasta 30 viajes',
                items: {
                    type: 'object',
                    properties: {
                        viaje: { type: ['integer', 'string'], description: 'Numero de viaje' },
                        arranque: { type: 'string', description: 'Hora nueva de arranque, HH:MM (omitir si no cambia)' },
                        cierre: { type: 'string', description: 'Hora nueva de cierre, HH:MM (omitir si no cambia)' },
                    },
                    required: ['viaje'],
                    additionalProperties: false,
                },
            },
            tambienSalidaYLlegadaCargadas: { type: 'boolean', description: 'Igualar tambien la salida y llegada cargadas a mano (default true)' },
            reasignarGps: { type: 'boolean', description: 'Despues de corregir, pasar a cada viaje los puntos GPS de su horario nuevo (default false)' },
            motivo: { type: 'string', description: 'Por que se corrige, en pocas palabras (va en el resumen)' },
        },
        required: ['cambios'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const l = input && Array.isArray(input.cambios) ? input.cambios : [];
        const ids = idsDeTexto(l.map((c: any) => c && c.viaje));
        return 'Armando la corrección de horario de ' + (ids.length ? ids.slice(0, 5).map((x) => '#' + x).join(', ') : 'unos viajes');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const db: any = ctx.prisma;
            const i = input || {};
            const pedidos: any[] = Array.isArray(i.cambios) ? i.cambios : [];
            if (!pedidos.length) return fallo('Falta la lista de cambios: [{ viaje, arranque?, cierre? }]');
            if (pedidos.length > MAX_VIAJES_HORARIOS) return fallo('Hasta ' + MAX_VIAJES_HORARIOS + ' viajes por vez');
            const tambien = i.tambienSalidaYLlegadaCargadas !== false;
            const ids = unicos(pedidos.map((p) => idsDeTexto(p && p.viaje)[0]).filter((x) => !!x));
            const viajes = await leerViajes(ctx, ids);

            const enviar: any[] = [];
            const rechazados: string[] = [];
            const avisos: string[] = [];
            const yaPedidos = new Set<number>();
            for (const p of pedidos) {
                const id = idsDeTexto(p && p.viaje)[0];
                if (!id) { rechazados.push('Un cambio no dice de que viaje es'); continue; }
                const t = viajes.get(id);
                if (!t) { rechazados.push('#' + id + ': no existe'); continue; }
                if (yaPedidos.has(id)) { rechazados.push('#' + id + ' esta dos veces en la lista'); continue; }
                if (p.arranque === undefined && p.cierre === undefined) { rechazados.push('#' + id + ': no dice que hora cambiar'); continue; }
                const dia = diaDelViaje(t.date);
                const a = p.arranque === undefined ? undefined : leerHora(p.arranque, dia, false);
                const c = p.cierre === undefined ? undefined : leerHora(p.cierre, dia, false);
                if (typeof a === 'string') { rechazados.push('#' + id + ' arranque: ' + a); continue; }
                if (typeof c === 'string') { rechazados.push('#' + id + ' cierre: ' + c); continue; }
                const ini = a ? a.valor : undefined;
                let fin = c ? c.valor : undefined;
                // Un cierre dado solo con hora y mas temprano que el arranque es del dia siguiente
                const iniFinal = ini !== undefined ? ini : arranqueDe(t);
                if (c && c.soloHora && fin && iniFinal && fin.getTime() <= iniFinal.getTime()) {
                    fin = new Date(fin.getTime() + DIA_MS);
                    avisos.push('#' + id + ': el cierre queda al dia siguiente (' + fechaHoraBA(fin) + ')');
                }
                const r = t.linkedRoute;
                const cambio: any = { id };
                if (r) {
                    if (ini !== undefined) cambio.gpsInicio = iso(ini);
                    if (fin !== undefined) cambio.gpsFin = iso(fin);
                }
                if (!r || tambien) {
                    if (ini !== undefined) cambio.exitTime = iso(ini);
                    if (fin !== undefined) cambio.returnTime = iso(fin);
                }
                if (!r) avisos.push('#' + id + ' no tiene recorrido: se corrigen la salida y llegada cargadas (las usan el Motor de Costos y la tarifa del dia); la pantalla puede seguir mostrando otro horario');
                enviar.push(cambio);
                yaPedidos.add(id);
            }
            if (!enviar.length) return fallo('No quedo ningun cambio para proponer: ' + rechazados.join('; '));

            ctx.avisar('Simulando los horarios nuevos con el sistema');
            let sim: any;
            try {
                sim = await ctx.puente.post(RUTA_SET_HORARIOS, { cambios: enviar, dryRun: true });
            } catch (e) {
                return fallo('El sistema no acepto la simulacion: ' + mensajeDe(e));
            }
            for (const x of (sim && Array.isArray(sim.rechazados) ? sim.rechazados : [])) rechazados.push('#' + x.id + ': ' + texto(x.motivo));
            const hechos: any[] = sim && Array.isArray(sim.hechos) ? sim.hechos : [];
            if (!hechos.length) {
                if (rechazados.length) return fallo('El sistema no acepta esos horarios: ' + rechazados.join('; '));
                return ok({ nada: true, nota: 'Los viajes ya tienen esos horarios: no hay nada que cambiar.' });
            }
            const idsHechos = hechos.map((h) => Number(h.id));
            const enviarFinal = enviar.filter((c) => idsHechos.indexOf(c.id) >= 0);

            const cambios: CambioPropuesto[] = [];
            const resumenes: string[] = [];
            // Los avisos que suben el riesgo, cortos y para la persona: van tambien
            // al resumen de la tarjeta (los avisos completos van al modelo).
            const avisosClave: string[] = [];
            let riesgo: 'bajo' | 'medio' | 'alto' = 'bajo';
            let igualaCargadas = false;
            for (const h of hechos) {
                const id = Number(h.id);
                const t = viajes.get(id);
                if (!t) continue;
                const dia = diaDelViaje(t.date);
                const det = h.detalle || {};
                const r = t.linkedRoute;
                const partes: string[] = [];
                let iniAntes: Date | null, finAntes: Date | null, iniDesp: Date | null, finDesp: Date | null;
                let campoDuracion = 'duración';
                if (r) {
                    iniAntes = arranqueDe(t);
                    finAntes = cierreDe(t);
                    iniDesp = det.gpsInicio ? aFecha(det.gpsInicio.despues) || aFecha(t.startedAt) : iniAntes;
                    finDesp = det.gpsFin ? aFecha(det.gpsFin.despues) || aFecha(t.completedAt) : finAntes;
                    if (det.gpsInicio) {
                        cambios.push({ viaje: id, campo: 'arranque', antes: horaBA(iniAntes, dia) || 'sin hora', despues: horaBA(iniDesp, dia) || 'sin hora' });
                        partes.push('arranque ' + (horaBA(iniAntes, dia) || '--') + ' -> ' + (horaBA(iniDesp, dia) || '--'));
                    }
                    if (det.gpsFin) {
                        cambios.push({ viaje: id, campo: 'cierre', antes: horaBA(finAntes, dia) || 'sin hora', despues: horaBA(finDesp, dia) || 'sin hora' });
                        partes.push('cierre ' + (horaBA(finAntes, dia) || '--') + ' -> ' + (horaBA(finDesp, dia) || '--'));
                    }
                    if (det.exitTime || det.returnTime) igualaCargadas = true;
                } else {
                    campoDuracion = 'duración (salida y llegada cargadas)';
                    iniAntes = aFecha(t.exitTime);
                    finAntes = aFecha(t.returnTime);
                    iniDesp = det.exitTime ? aFecha(det.exitTime.despues) : iniAntes;
                    finDesp = det.returnTime ? aFecha(det.returnTime.despues) : finAntes;
                    if (det.exitTime) {
                        cambios.push({ viaje: id, campo: 'salida cargada', antes: horaBA(iniAntes, dia) || 'sin hora', despues: horaBA(iniDesp, dia) || 'sin hora' });
                        partes.push('salida ' + (horaBA(iniAntes, dia) || '--') + ' -> ' + (horaBA(iniDesp, dia) || '--'));
                    }
                    if (det.returnTime) {
                        cambios.push({ viaje: id, campo: 'llegada cargada', antes: horaBA(finAntes, dia) || 'sin hora', despues: horaBA(finDesp, dia) || 'sin hora' });
                        partes.push('llegada ' + (horaBA(finAntes, dia) || '--') + ' -> ' + (horaBA(finDesp, dia) || '--'));
                    }
                }
                const mAntes = minutosEntre(iniAntes, finAntes);
                const mDesp = minutosEntre(iniDesp, finDesp);
                const durAntes = duracionHm(iniAntes, finAntes) || 'sin dato';
                const durDesp = duracionHm(iniDesp, finDesp) || 'sin dato';
                if (durAntes !== durDesp) {
                    cambios.push({ viaje: id, campo: campoDuracion, antes: durAntes, despues: durDesp });
                    partes.push('dura ' + durAntes + ' -> ' + durDesp);
                }
                resumenes.push('#' + id + (t.reparto ? ' (' + texto(t.reparto) + ')' : '') + ': ' + partes.join(', '));

                // Avisos y riesgo
                const estado = texto(t.status).toUpperCase();
                const cerrado = estado === 'COMPLETED' || estado === 'RETURNED';
                if (r && !cerrado && det.gpsFin && !r.actualEndTime) {
                    riesgo = 'alto';
                    avisos.push('#' + id + ' sigue abierto (' + (estadoViaje(t.status) || 'sin estado') + '): ponerle cierre lo muestra como cerrado en la pantalla aunque su estado no cambie. '
                        + 'Un viaje abierto no se cierra inventando un horario: confirma con la persona que el viaje se hizo y a que hora volvio');
                    avisosClave.push('#' + id + ' sigue abierto: con este cierre se ve como cerrado en la pantalla');
                } else if (r && !cerrado && det.gpsInicio && !r.actualStartTime) {
                    if (riesgo === 'bajo') riesgo = 'medio';
                    avisos.push('#' + id + ' todavia no arranco: con arranque pasa a verse como en curso');
                    avisosClave.push('#' + id + ' todavía no arrancó: con arranque pasa a verse en curso');
                }
                if (mDesp !== null && mDesp > 12 * 60) {
                    riesgo = 'alto';
                    avisos.push('#' + id + ' quedaria durando ' + aHorasMinutos(mDesp) + ': mas de 12 h');
                    avisosClave.push('#' + id + ' quedaría durando ' + aHorasMinutos(mDesp) + ' (más de 12 h)');
                }
                else if (mDesp !== null && mDesp > 8 * 60 + 30) avisos.push('#' + id + ' quedaria durando ' + aHorasMinutos(mDesp) + ': pasa de 8:30 h');
                if (mDesp !== null && mDesp < 10) {
                    riesgo = 'alto';
                    avisos.push('#' + id + ' quedaria durando menos de 10 minutos');
                    avisosClave.push('#' + id + ' quedaría durando menos de 10 minutos');
                }
                if (mAntes !== null && mDesp !== null && Math.abs(mDesp - mAntes) >= 120 && riesgo === 'bajo') riesgo = 'medio';
                if (r && Array.isArray(r.stops)) {
                    const fuera: string[] = [];
                    for (const p of r.stops) {
                        const ll = aFecha(p.actualArrival), sa = aFecha(p.actualDeparture);
                        if (iniDesp && ll && ll.getTime() < iniDesp.getTime() - MIN) fuera.push(nombreParada(p) + ' llega ' + horaBA(ll, dia) + ', antes del arranque');
                        else if (finDesp && sa && sa.getTime() > finDesp.getTime() + MIN) fuera.push(nombreParada(p) + ' sale ' + horaBA(sa, dia) + ', despues del cierre');
                    }
                    if (fuera.length) {
                        if (riesgo === 'bajo') riesgo = 'medio';
                        avisos.push('#' + id + ': paradas marcadas que quedan fuera del horario nuevo: ' + fuera.slice(0, 6).join('; ')
                            + (fuera.length > 6 ? ' (y ' + (fuera.length - 6) + ' mas)' : '')
                            + '. La regla es que manda la marca de la parada entregada: revisa si el horario nuevo es correcto');
                        avisosClave.push('#' + id + ': hay ' + fuera.length + ' parada(s) marcada(s) fuera del horario nuevo');
                    }
                }
                if (det.gpsInicio || det.exitTime) {
                    try {
                        const aviso = await avisoTarifaDelDia(db, t, iniDesp);
                        if (aviso) {
                            avisos.push(aviso);
                            avisosClave.push('cambia el primer viaje del día de ' + texto(t.driver) + ' (la tarifa no se mueve sola)');
                            if (riesgo === 'bajo') riesgo = 'medio';
                        }
                    } catch (e) { /* el aviso es de ayuda: si falla, se sigue */ }
                }
            }
            if (igualaCargadas) avisos.push('Tambien se igualan la salida y llegada cargadas a mano con el arranque y el cierre nuevos');
            if (rechazados.length) avisos.push('Quedaron afuera: ' + rechazados.join('; '));
            avisos.push('No cambia plata ahora: la tarifa del dia no se recalcula con este cambio y en propios el costo cambia recien cuando se vuelve a correr el Motor de Costos');

            const plan: PasoDelPlan[] = [{
                ruta: RUTA_SET_HORARIOS,
                cuerpo: { cambios: enviarFinal },
                conDryRun: true,
                descripcion: 'Corregir arranque y cierre de ' + enviarFinal.map((c) => '#' + c.id).join(', '),
            }];
            if (i.reasignarGps === true) {
                const conRecorrido = enviarFinal
                    .map((c) => viajes.get(c.id))
                    .filter((t) => t && t.linkedRoute);
                if (conRecorrido.length) {
                    const rutas = conRecorrido.map((t: any) => Number(t.linkedRoute.id));
                    let desde = '', hasta = '';
                    for (const c of enviarFinal) {
                        const t = viajes.get(c.id);
                        if (!t || !t.linkedRoute) continue;
                        for (const v of [c.gpsInicio, c.gpsFin, t.linkedRoute.actualStartTime, t.linkedRoute.actualEndTime]) {
                            const d = aFecha(v);
                            if (!d) continue;
                            const ymd = d.toISOString().slice(0, 10);
                            if (!desde || ymd < desde) desde = ymd;
                            if (!hasta || ymd > hasta) hasta = ymd;
                        }
                    }
                    if (desde && hasta) {
                        plan.push({
                            ruta: RUTA_REASIGNAR,
                            cuerpo: { desde, hasta, rutas },
                            conDryRun: true,
                            descripcion: 'Después de corregir los horarios, pasar a cada viaje los puntos GPS de su horario nuevo (se calcula al aplicar)',
                        });
                        avisos.push('El paso del GPS no tiene simulacion: depende de los horarios nuevos y se calcula al aplicar');
                    }
                }
            }

            const borrador: BorradorPropuesta = {
                titulo: hechos.length === 1 ? 'Corregir horario del viaje #' + hechos[0].id : 'Corregir horarios de ' + hechos.length + ' viajes',
                resumen: resumenes.join('. ') + '.' + (texto(i.motivo) ? ' Motivo: ' + texto(i.motivo).slice(0, 300) + '.' : '')
                    + (avisosClave.length ? ' Ojo: ' + avisosClave.slice(0, 4).join('. ') + (avisosClave.length > 4 ? ' (y ' + (avisosClave.length - 4) + ' más)' : '') + '.' : ''),
                viajes: idsHechos,
                cambios,
                efectoPlata: 0,
                riesgo,
                requiereTexto: null,
                plan,
                simulacion: recortar(sim, 20000),
            };
            return await proponer(ctx, borrador, { nota: avisos.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// proponer_horarios_paradas
// ════════════════════════════════════════════════════════════════════════════

const proponerHorariosParadas: Herramienta = {
    nombre: 'proponer_horarios_paradas',
    descripcion:
        'Propone corregir la llegada y/o la salida de paradas de UN viaje. Cada parada se dice por numero de parada (#3) o por ' +
        'nombre; las horas "HH:MM" del dia del viaje. La hora que no se pasa queda como esta; "" deja esa hora vacia. El sistema ' +
        'controla que no queden horas imposibles (sale antes de llegar, llega antes de que salga la anterior, fuera del horario ' +
        'del viaje). Si el viaje ya venia con problemas (casi todos, porque el chofer cierra de a saltos), prueba solo con el modo ' +
        'que acepta los que ya estaban y no deja agregar nuevos. Devuelve llegada, salida y tiempo en la parada "h:mm" antes -> ' +
        'despues. No cambia la duracion del viaje ni plata, ni marca la parada como entregada. NO aplica: queda esperando que la ' +
        'persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            viaje: { type: ['integer', 'string'], description: 'Numero de viaje' },
            horarios: {
                type: 'array',
                description: 'Las paradas a corregir (hasta 60)',
                items: {
                    type: 'object',
                    properties: {
                        parada: { type: ['integer', 'string'], description: 'Numero de parada (#3) o nombre del establecimiento' },
                        llegada: { type: ['string', 'null'], description: 'HH:MM (omitir si no cambia; "" o null la deja vacia)' },
                        salida: { type: ['string', 'null'], description: 'HH:MM (omitir si no cambia; "" o null la deja vacia)' },
                    },
                    required: ['parada'],
                    additionalProperties: false,
                },
            },
            modo: { type: 'string', enum: ['normal', 'sin-empeorar'], description: 'Opcional. Sin esto prueba normal y, si no cierra, sin-empeorar' },
        },
        required: ['viaje', 'horarios'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const id = idsDeTexto(input && input.viaje)[0];
        return 'Armando la corrección de horas de paradas' + (id ? ' del viaje #' + id : '');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const id = idsDeTexto(i.viaje)[0];
            if (!id) return fallo('Falta el numero de viaje');
            const lista: any[] = Array.isArray(i.horarios) ? i.horarios : [];
            if (!lista.length) return fallo('Falta la lista de horarios: [{ parada, llegada?, salida? }]');
            if (lista.length > MAX_PARADAS_PEDIDAS) return fallo('Hasta ' + MAX_PARADAS_PEDIDAS + ' paradas por vez');
            const t = (await leerViajes(ctx, [id])).get(id);
            if (!t) return fallo('El viaje #' + id + ' no existe');
            const r = t.linkedRoute;
            if (!r || !Array.isArray(r.stops) || !r.stops.length) return fallo('El viaje #' + id + ' no tiene paradas cargadas');
            const paradas: any[] = r.stops;
            const dia = diaDelViaje(t.date);

            // 1. Cada pedido, con las dos horas (la que no se cambia va como esta:
            //    el endpoint deja vacia la que no se manda)
            const pedidos = new Map<number, { p: any; llegada: Date | null; salida: Date | null }>();
            const errores: string[] = [];
            for (const h of lista) {
                const b = buscarParada(paradas, h && h.parada);
                if (typeof b === 'string') { errores.push(b); continue; }
                if (pedidos.has(b.sequence)) { errores.push(nombreParada(b) + ' esta dos veces en la lista'); continue; }
                const tieneLleg = h && Object.prototype.hasOwnProperty.call(h, 'llegada') && h.llegada !== undefined;
                const tieneSal = h && Object.prototype.hasOwnProperty.call(h, 'salida') && h.salida !== undefined;
                if (!tieneLleg && !tieneSal) { errores.push(nombreParada(b) + ': no dice que hora poner'); continue; }
                const ll = tieneLleg ? leerHora(h.llegada, dia, true) : null;
                const sa = tieneSal ? leerHora(h.salida, dia, true) : null;
                if (typeof ll === 'string') { errores.push(nombreParada(b) + ' llegada: ' + ll); continue; }
                if (typeof sa === 'string') { errores.push(nombreParada(b) + ' salida: ' + sa); continue; }
                pedidos.set(b.sequence, {
                    p: b,
                    llegada: ll ? ll.valor : aFecha(b.actualArrival),
                    salida: sa ? sa.valor : aFecha(b.actualDeparture),
                });
            }
            if (errores.length) return fallo(errores.join('; '));
            const horarios: any[] = [];
            pedidos.forEach((x) => horarios.push({ sec: x.p.sequence, llegada: iso(x.llegada), salida: iso(x.salida) }));
            horarios.sort((a, b) => a.sec - b.sec);

            // 2. Simular. Sin modo pedido: primero normal; si no cierra, sin-empeorar.
            const modoPedido = i.modo === 'sin-empeorar' || i.modo === 'normal' ? String(i.modo) : null;
            let modoUsado = modoPedido || 'normal';
            const simular = (modo: string) => ctx.puente.post(RUTA_HORARIOS_PARADAS,
                modo === 'sin-empeorar' ? { id, horarios, modo, dryRun: true } : { id, horarios, dryRun: true });
            let sim: any;
            const avisos: string[] = [];
            try {
                sim = await simular(modoUsado);
            } catch (e) {
                const problemas = problemasDelError(e);
                if (modoPedido === null && problemas.length) {
                    try {
                        sim = await simular('sin-empeorar');
                        modoUsado = 'sin-empeorar';
                        avisos.push('El viaje ya tenia horarios que no cierran (' + problemas.slice(0, 3).join('; ')
                            + (problemas.length > 3 ? '...' : '') + '): se usa el modo que acepta los problemas que ya estaban, sin agregar nuevos');
                    } catch (e2) {
                        const p2 = problemasDelError(e2);
                        return fallo('Los horarios no cierran, ni aceptando los problemas que ya tenia el viaje: ' + (p2.length ? p2.join('; ') : mensajeDe(e2)));
                    }
                } else {
                    return fallo('Los horarios no cierran: ' + (problemas.length ? problemas.join('; ') : mensajeDe(e)));
                }
            }
            const cambiados: any[] = sim && Array.isArray(sim.cambios) ? sim.cambios : [];
            if (!cambiados.length) return ok({ nada: true, nota: 'Esas paradas ya tienen esos horarios: no hay nada que cambiar.' });

            // 3. Antes -> despues
            const cambios: CambioPropuesto[] = [];
            const resumenes: string[] = [];
            const quedanPendientes: string[] = [];
            const igual = (a: Date | null, b: Date | null) => (a ? a.getTime() : null) === (b ? b.getTime() : null);
            for (const c of cambiados) {
                const x = pedidos.get(Number(c.sec));
                if (!x) continue;
                const p = x.p;
                const nombre = nombreParada(p);
                const llA = aFecha(p.actualArrival), saA = aFecha(p.actualDeparture);
                const partes: string[] = [];
                if (!igual(llA, x.llegada)) {
                    cambios.push({ viaje: id, parada: nombre, campo: 'llegada', antes: horaBA(llA, dia) || 'sin hora', despues: horaBA(x.llegada, dia) || 'sin hora' });
                    partes.push('llega ' + (horaBA(llA, dia) || '--') + ' -> ' + (horaBA(x.llegada, dia) || '--'));
                }
                if (!igual(saA, x.salida)) {
                    cambios.push({ viaje: id, parada: nombre, campo: 'salida', antes: horaBA(saA, dia) || 'sin hora', despues: horaBA(x.salida, dia) || 'sin hora' });
                    partes.push('sale ' + (horaBA(saA, dia) || '--') + ' -> ' + (horaBA(x.salida, dia) || '--'));
                }
                const tA = llA && saA ? duracionHm(llA, saA) : null;
                const tD = x.llegada && x.salida ? duracionHm(x.llegada, x.salida) : null;
                if (tA !== tD) cambios.push({ viaje: id, parada: nombre, campo: 'tiempo en la parada', antes: tA || 'sin dato', despues: tD || 'sin dato' });
                resumenes.push(nombre + ' ' + partes.join(', '));
                const st = texto(p.status).toUpperCase();
                if ((st === 'PENDING' || st === 'RETRY' || st === 'ARRIVED') && x.llegada && x.salida) quedanPendientes.push(nombre);
            }
            if (quedanPendientes.length) avisos.push('Siguen figurando como no entregadas (poner la hora no las marca): ' + quedanPendientes.join(', '));
            avisos.push('La duracion del viaje no cambia: va del arranque al cierre (' + (duracionHm(arranqueDe(t), cierreDe(t)) || 'sin dato') + ')');
            if (t.unidadesAMano || /,/.test(texto(t.businessUnit))) avisos.push('El viaje tiene varias unidades de negocio: las horas por unidad pueden cambiar');

            const borrador: BorradorPropuesta = {
                titulo: 'Corregir horas de ' + cambiados.length + (cambiados.length === 1 ? ' parada' : ' paradas') + ' del viaje #' + id,
                resumen: '#' + id + (t.reparto ? ' (' + texto(t.reparto) + ')' : '') + ': ' + resumenes.join('; ') + '. No cambia plata.',
                viajes: [id],
                cambios,
                efectoPlata: 0,
                riesgo: modoUsado === 'sin-empeorar' || cambiados.length > 5 ? 'medio' : 'bajo',
                requiereTexto: null,
                plan: [{
                    ruta: RUTA_HORARIOS_PARADAS,
                    cuerpo: modoUsado === 'sin-empeorar' ? { id, horarios, modo: modoUsado } : { id, horarios },
                    conDryRun: true,
                    descripcion: 'Corregir llegada y salida de ' + cambiados.length + ' parada(s) del viaje #' + id,
                }],
                simulacion: recortar(sim, 20000),
            };
            return await proponer(ctx, borrador, { comoQueda: sim && sim.comoQueda, nota: avisos.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// proponer_estimar_horas_paradas
// ════════════════════════════════════════════════════════════════════════════

const proponerEstimarHorasParadas: Herramienta = {
    nombre: 'proponer_estimar_horas_paradas',
    descripcion:
        'Propone ponerles hora a las paradas sin hora de viajes CERRADOS: por el GPS (cuando el camion estuvo parado cerca del ' +
        'lugar) o, si no hay, repartida en la duracion del viaje respetando las que si tienen hora. Completa las entregadas sin ' +
        'hora, y las pendientes solo si el viaje se cerro sin marcar ninguna (ahi las da por entregadas). Con ' +
        '"pendientesConGps": true tambien da por entregadas las pendientes donde el GPS muestra al camion parado ahi. Cada parada ' +
        'queda con una nota en observaciones. Devuelve por parada la hora estimada y de donde sale. No cambia la duracion del viaje ' +
        'ni plata. NO aplica: queda esperando que la persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            viajes: { type: 'array', items: { type: ['integer', 'string'] }, description: 'Numeros de viaje (hasta 50)' },
            pendientesConGps: { type: 'boolean', description: 'Dar por entregadas las pendientes con prueba de GPS (default false)' },
        },
        required: ['viajes'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const ids = idsDeTexto(input && input.viajes);
        return 'Estimando horas de paradas de ' + (ids.length ? ids.slice(0, 5).map((x) => '#' + x).join(', ') : 'unos viajes');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const db: any = ctx.prisma;
            const i = input || {};
            const ids = idsDeTexto(i.viajes);
            if (!ids.length) return fallo('Faltan los numeros de viaje');
            if (ids.length > MAX_VIAJES_ESTIMAR) return fallo('Hasta ' + MAX_VIAJES_ESTIMAR + ' viajes por vez');
            const conGps = i.pendientesConGps === true;
            const cuerpo: any = { ids };
            if (conGps) cuerpo.pendientesConGps = true;
            ctx.avisar('Simulando las horas estimadas con el sistema');
            const sim = await ctx.puente.post(RUTA_ESTIMAR, Object.assign({}, cuerpo, { dryRun: true }));
            const resultado: any[] = sim && Array.isArray(sim.resultado) ? sim.resultado : [];

            // El numero de parada de cada una (el endpoint da el id)
            const stopIds: number[] = [];
            for (const r of resultado) for (const c of (Array.isArray(r.cambios) ? r.cambios : [])) stopIds.push(Number(c.stopId));
            const secPorId = new Map<number, number>();
            if (stopIds.length) {
                const ps = await db.stop.findMany({ where: { id: { in: unicos(stopIds) } }, select: { id: true, sequence: true } });
                for (const p of ps) secPorId.set(Number(p.id), Number(p.sequence));
            }

            const cambios: CambioPropuesto[] = [];
            const conCambios: number[] = [];
            const notas: string[] = [];
            const resumenes: string[] = [];
            let repartidas = 0, porGps = 0, pasanAEntregada = 0;
            for (const r of resultado) {
                const id = Number(r.id);
                if (r.error) { notas.push('#' + id + ': ' + texto(r.error)); continue; }
                if (r.salteado) { notas.push('#' + id + ': ' + texto(r.salteado)); continue; }
                const lista: any[] = Array.isArray(r.cambios) ? r.cambios : [];
                if (!lista.length) {
                    notas.push('#' + id + ': no hay paradas para completar' + (r.pendientesQueQuedan ? ' (' + r.pendientesQueQuedan + ' pendientes que no se tocan: el chofer marco otras)' : ''));
                    continue;
                }
                conCambios.push(id);
                const dia = texto(r.fecha) || null;
                let g = 0, rep = 0;
                for (const c of lista) {
                    const sec = secPorId.get(Number(c.stopId));
                    const parada = (sec ? '#' + sec + ' ' : '') + texto(c.nombre);
                    const como = c.como === 'GPS' ? 'por GPS' : 'repartida en la duracion';
                    if (c.como === 'GPS') { g++; porGps++; } else { rep++; repartidas++; }
                    cambios.push({ viaje: id, parada, campo: 'llegada y salida', antes: 'sin hora', despues: horaBA(c.llegada, dia) + ' a ' + horaBA(c.salida, dia) + ' (' + como + ')' });
                    if (c.pasaAEntregada) {
                        pasanAEntregada++;
                        cambios.push({ viaje: id, parada, campo: 'estado', antes: 'pendiente', despues: 'entregada' });
                    }
                }
                resumenes.push('#' + id + ': ' + lista.length + ' parada(s)' + (g ? ', ' + g + ' por GPS' : '') + (rep ? ', ' + rep + ' repartidas' : ''));
                if (r.pendientesQueQuedan) notas.push('#' + id + ': quedan ' + r.pendientesQueQuedan + ' pendientes sin tocar (el chofer marco otras: puede que no se haya ido)');
            }
            if (!conCambios.length) {
                return ok(sinVacios({ nada: true, nota: 'No hay horas para estimar. ' + notas.join('. ') }));
            }
            notas.push('Cada parada estimada queda con una nota en observaciones que lo dice');
            if (pasanAEntregada) notas.push(pasanAEntregada + ' parada(s) pendientes pasan a entregadas');
            notas.push('No cambia la duracion del viaje ni plata');

            const borrador: BorradorPropuesta = {
                titulo: conCambios.length === 1 ? 'Estimar horas de paradas del viaje #' + conCambios[0] : 'Estimar horas de paradas de ' + conCambios.length + ' viajes',
                resumen: resumenes.join('; ') + '.',
                viajes: conCambios,
                cambios,
                efectoPlata: 0,
                riesgo: repartidas || pasanAEntregada ? 'medio' : 'bajo',
                requiereTexto: null,
                plan: [{
                    ruta: RUTA_ESTIMAR,
                    cuerpo: conGps ? { ids: conCambios, pendientesConGps: true } : { ids: conCambios },
                    conDryRun: true,
                    descripcion: 'Poner hora estimada a ' + (porGps + repartidas) + ' parada(s) de ' + conCambios.map((x) => '#' + x).join(', '),
                }],
                simulacion: recortar(sim, 20000),
            };
            return await proponer(ctx, borrador, { nota: notas.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// proponer_mover_paradas
// ════════════════════════════════════════════════════════════════════════════

const proponerMoverParadas: Herramienta = {
    nombre: 'proponer_mover_paradas',
    descripcion:
        'Propone pasar paradas de un viaje a otro, con sus marcas, fotos y firmas (es la misma parada, cambia de viaje). Sirve ' +
        'para separar un viaje que quedo unido pero lo hicieron dos personas, o una parada cargada en el viaje equivocado. Las ' +
        'paradas se dicen por numero de parada del viaje de origen (#3) o por nombre; la vuelta al deposito no se mueve. Las que ' +
        'llegan van antes de la vuelta al deposito del viaje destino. No mueve el GPS, ni cambia horarios, unidades ni plata: ' +
        'avisa si las paradas quedan fuera del horario del destino o son de una ruta que el destino no tiene. NO aplica: queda ' +
        'esperando que la persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            desde: { type: ['integer', 'string'], description: 'Numero del viaje que tiene las paradas hoy' },
            hacia: { type: ['integer', 'string'], description: 'Numero del viaje que las recibe' },
            paradas: { type: 'array', items: { type: ['integer', 'string'] }, description: 'Numeros de parada del viaje de origen (#3) o nombres' },
        },
        required: ['desde', 'hacia', 'paradas'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const a = idsDeTexto(input && input.desde)[0], b = idsDeTexto(input && input.hacia)[0];
        return 'Armando el pase de paradas' + (a ? ' del #' + a : '') + (b ? ' al #' + b : '');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const i = input || {};
            const idA = idsDeTexto(i.desde)[0], idB = idsDeTexto(i.hacia)[0];
            if (!idA || !idB) return fallo('Faltan los dos viajes: desde (el que tiene las paradas) y hacia (el que las recibe)');
            if (idA === idB) return fallo('Los dos viajes tienen que ser distintos');
            const refs: any[] = Array.isArray(i.paradas) ? i.paradas : (i.paradas !== undefined ? [i.paradas] : []);
            if (!refs.length) return fallo('Falta decir que paradas se pasan');
            if (refs.length > MAX_PARADAS_PEDIDAS) return fallo('Hasta ' + MAX_PARADAS_PEDIDAS + ' paradas por vez');
            const viajes = await leerViajes(ctx, [idA, idB]);
            const A = viajes.get(idA), B = viajes.get(idB);
            if (!A) return fallo('El viaje #' + idA + ' no existe');
            if (!B) return fallo('El viaje #' + idB + ' no existe');
            if (!A.linkedRoute || !A.linkedRoute.stops || !A.linkedRoute.stops.length) return fallo('El viaje #' + idA + ' no tiene paradas cargadas');
            if (!B.linkedRoute) return fallo('El viaje #' + idB + ' no tiene recorrido: no hay donde poner las paradas');
            const paradasA: any[] = A.linkedRoute.stops;
            const paradasB: any[] = B.linkedRoute.stops || [];

            const elegidas: any[] = [];
            const errores: string[] = [];
            for (const ref of refs) {
                const b = buscarParada(paradasA, ref);
                if (typeof b === 'string') { errores.push(b); continue; }
                if (b.isReturnToBase) { errores.push(nombreParada(b) + ' es la vuelta al deposito: no se pasa a otro viaje'); continue; }
                if (elegidas.indexOf(b) < 0) elegidas.push(b);
            }
            if (errores.length) return fallo(errores.join('; '));
            const stopIds = elegidas.map((p) => Number(p.id));

            const sim = await ctx.puente.post(RUTA_MOVER, { desde: idA, hacia: idB, stopIds, dryRun: true });
            const plan = (sim && sim.plan) || {};
            const quedan = plan.quedanEn || {};
            const ordenA: number[] = (quedan[String(idA)] || []).map(Number);
            const ordenB: number[] = (quedan[String(idB)] || []).map(Number);

            const diaA = diaDelViaje(A.date), diaB = diaDelViaje(B.date);
            const cambios: CambioPropuesto[] = [];
            for (const p of elegidas) {
                const nuevo = ordenB.indexOf(Number(p.id)) + 1;
                cambios.push({
                    viaje: idA,
                    parada: nombreParada(p),
                    campo: 'viaje',
                    antes: '#' + idA + ' (parada ' + p.sequence + ')',
                    despues: '#' + idB + (nuevo > 0 ? ' (parada ' + nuevo + ')' : ''),
                });
            }
            cambios.push({ viaje: idA, campo: 'cantidad de paradas', antes: paradasA.length, despues: ordenA.length });
            cambios.push({ viaje: idB, campo: 'cantidad de paradas', antes: paradasB.length, despues: ordenB.length });

            // Avisos: horario del destino, rutas que el destino no tiene, viaje que queda vacio
            const avisos: string[] = [];
            let riesgo: 'bajo' | 'medio' | 'alto' = 'medio';
            const iniB = arranqueDe(B), finB = cierreDe(B);
            const fuera: string[] = [];
            for (const p of elegidas) {
                const ll = aFecha(p.actualArrival), sa = aFecha(p.actualDeparture);
                if ((iniB && ll && ll.getTime() < iniB.getTime() - MIN) || (finB && sa && sa.getTime() > finB.getTime() + MIN)) {
                    fuera.push(nombreParada(p) + ' (' + (horaBA(ll, diaB) || '--') + ' a ' + (horaBA(sa, diaB) || '--') + ')');
                }
            }
            if (fuera.length) {
                avisos.push('Quedan fuera del horario del #' + idB + ' (' + (horaBA(iniB, diaB) || '--') + ' a ' + (horaBA(finB, diaB) || '--') + '): '
                    + fuera.join(', ') + '. Despues conviene corregir el horario del #' + idB + ' (proponer_horarios_viaje)');
            }
            const rutasB = [texto(B.reparto)].concat(Array.isArray(B.rutas) ? B.rutas.map(texto) : []).map(normalizarNombre).filter(Boolean);
            const ajenas: string[] = [];
            for (const p of elegidas) {
                const ruta = normalizarNombre(p.ruta);
                if (ruta && rutasB.indexOf(ruta) < 0 && ajenas.indexOf(texto(p.ruta)) < 0) ajenas.push(texto(p.ruta));
            }
            if (ajenas.length) avisos.push('Las paradas son de ' + ajenas.join(', ') + ', que el #' + idB + ' no tiene en sus rutas: revisa la unidad de negocio del #' + idB + ' (puede quedar SIN UNIDAD)');
            const realesQuedan = paradasA.filter((p) => !p.isReturnToBase && stopIds.indexOf(Number(p.id)) < 0).length;
            if (!realesQuedan) { riesgo = 'alto'; avisos.push('El #' + idA + ' queda sin paradas de reparto (solo la vuelta al deposito)'); }
            if (diaA !== diaB) { riesgo = 'alto'; avisos.push('Los viajes son de dias distintos (' + diaA + ' y ' + diaB + ')'); }
            if (texto(A.driver) && texto(B.driver) && normalizarNombre(A.driver) !== normalizarNombre(B.driver)) {
                avisos.push('Los choferes son distintos (' + texto(A.driver) + ' y ' + texto(B.driver) + '): las paradas pasan a contar como hechas por ' + texto(B.driver));
            }
            avisos.push('El GPS no se mueve con las paradas: si hace falta, despues se pasa con proponer_reasignar_gps');
            avisos.push('No cambia los horarios de los viajes ni plata');

            const nombres = elegidas.map(nombreParada);
            const borrador: BorradorPropuesta = {
                titulo: 'Pasar ' + elegidas.length + (elegidas.length === 1 ? ' parada' : ' paradas') + ' del viaje #' + idA + ' al #' + idB,
                resumen: 'Pasan del #' + idA + ' (' + texto(A.reparto) + ', ' + texto(A.driver) + ') al #' + idB + ' (' + texto(B.reparto) + ', ' + texto(B.driver) + '): '
                    + nombres.join(', ') + '. El #' + idA + ' queda con ' + ordenA.length + ' paradas y el #' + idB + ' con ' + ordenB.length + '.',
                viajes: [idA, idB],
                cambios,
                efectoPlata: 0,
                riesgo,
                requiereTexto: null,
                plan: [{
                    ruta: RUTA_MOVER,
                    cuerpo: { desde: idA, hacia: idB, stopIds },
                    conDryRun: true,
                    descripcion: 'Pasar ' + elegidas.length + ' parada(s) del viaje #' + idA + ' al #' + idB,
                }],
                simulacion: recortar(sim, 20000),
            };
            return await proponer(ctx, borrador, { nota: avisos.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ════════════════════════════════════════════════════════════════════════════
// proponer_agregar_parada
// ════════════════════════════════════════════════════════════════════════════

/** Busca un establecimiento por id o por nombre. Si hay mas de uno posible,
 *  devuelve los candidatos para que la persona elija. */
async function buscarEstablecimiento(db: any, ref: string): Promise<{ cliente: any } | { candidatos: any[] } | string> {
    const s = texto(ref);
    if (!s) return 'Falta el establecimiento';
    const select = { id: true, name: true, address: true, localidad: true, partido: true };
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
        const c = await db.client.findUnique({ where: { id: s }, select });
        return c ? { cliente: c } : 'No existe un establecimiento con ese id';
    }
    let lista = await db.client.findMany({ where: { name: { contains: s, mode: 'insensitive' } }, select, take: 30, orderBy: { name: 'asc' } });
    if (!lista.length) {
        const palabras = normalizarNombre(s).split(' ').filter((p) => p.length >= 2);
        if (palabras.length) {
            lista = await db.client.findMany({
                where: { AND: palabras.map((p) => ({ name: { contains: p, mode: 'insensitive' } })) },
                select, take: 30, orderBy: { name: 'asc' },
            });
        }
    }
    if (!lista.length) return 'No encontre ningun establecimiento que se llame parecido a "' + s + '"';
    const exactas = lista.filter((c: any) => normalizarNombre(c.name) === normalizarNombre(s));
    if (exactas.length === 1) return { cliente: exactas[0] };
    if (lista.length === 1) return { cliente: lista[0] };
    return { candidatos: (exactas.length ? exactas : lista).map((c: any) => sinVacios({ id: c.id, nombre: c.name, direccion: c.address, localidad: c.localidad, partido: c.partido })) };
}

const proponerAgregarParada: Herramienta = {
    nombre: 'proponer_agregar_parada',
    descripcion:
        'Propone agregar un establecimiento como parada a los viajes de una ruta (reparto) entre dos fechas, en un lugar exacto: ' +
        'primera, o despues de otra parada ("despuesDe"). Tambien se puede pedir para un viaje puntual ("viaje"): toma su reparto ' +
        'y su dia (si ese dia hay otro viaje del mismo reparto, tambien entra). Solo entra en viajes que todavia no arrancaron y ' +
        'que no tienen ya ese establecimiento; la parada nueva toma la ruta de la de al lado. Si el nombre coincide con varios ' +
        'establecimientos, devuelve los candidatos para que la persona elija (hay nombres parecidos en partidos distintos). ' +
        'Devuelve en que viajes entra, en que lugar, y en cuales no y por que. No cambia plata. NO aplica: queda esperando que ' +
        'la persona toque Aplicar.',
    esquema: {
        type: 'object',
        properties: {
            establecimiento: { type: 'string', description: 'Nombre del establecimiento (o su id)' },
            ruta: { type: 'string', description: 'Reparto o ruta: R11, SAM 2 MARTES R12... (si se pasa viaje, se puede omitir)' },
            desde: { type: 'string', description: 'YYYY-MM-DD' },
            hasta: { type: 'string', description: 'YYYY-MM-DD (default: igual a desde)' },
            viaje: { type: ['integer', 'string'], description: 'Opcional: un viaje puntual (toma su reparto y su dia)' },
            despuesDe: { type: 'string', description: 'Opcional: nombre de la parada despues de la cual va. Sin esto va primera' },
        },
        required: ['establecimiento'],
        additionalProperties: false,
    },
    tipo: 'propuesta',
    etiqueta(input: any): string {
        const i = input || {};
        const id = idsDeTexto(i.viaje)[0];
        return 'Armando la propuesta para agregar ' + (texto(i.establecimiento) || 'una parada') + ' en ' + (texto(i.ruta) || (id ? 'el viaje #' + id : 'los viajes'));
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        try {
            const db: any = ctx.prisma;
            const i = input || {};
            let ruta = texto(i.ruta).toUpperCase();
            let desde = texto(i.desde), hasta = texto(i.hasta);
            const idViaje = idsDeTexto(i.viaje)[0];
            if (idViaje) {
                const t = await db.trip.findUnique({ where: { id: idViaje }, select: { id: true, date: true, reparto: true, rutas: true } });
                if (!t) return fallo('El viaje #' + idViaje + ' no existe');
                if (!ruta) ruta = texto(t.reparto).toUpperCase() || (Array.isArray(t.rutas) && t.rutas.length ? texto(t.rutas[0]).toUpperCase() : '');
                const dia = diaDelViaje(t.date);
                if (!desde) desde = dia;
                if (!hasta) hasta = dia;
            }
            if (!hasta) hasta = desde;
            if (!ruta) return fallo('Falta la ruta (reparto) o el numero de viaje');
            if (!esFecha(desde) || !esFecha(hasta)) return fallo('Faltan desde y hasta (YYYY-MM-DD) o el numero de viaje');
            if (hasta < desde) return fallo('hasta no puede ser antes que desde');
            if (diasEntre(desde, hasta) + 1 > MAX_DIAS_AGREGAR) return fallo('Hasta ' + MAX_DIAS_AGREGAR + ' dias por vez');

            const est = await buscarEstablecimiento(db, i.establecimiento);
            if (typeof est === 'string') return fallo(est);
            if ('candidatos' in est) {
                return ok({
                    necesitaElegir: true,
                    candidatos: est.candidatos,
                    nota: 'Hay varios establecimientos que coinciden: pregunta cual es (por direccion o partido) y volve a pedir con su id. No se armo ninguna propuesta.',
                });
            }
            const cliente = est.cliente;
            const despuesDe = texto(i.despuesDe);
            const cuerpo: any = { ruta, desde, hasta, clienteId: cliente.id };
            if (despuesDe) cuerpo.despuesDe = despuesDe;

            const sim = await ctx.puente.post(RUTA_INSERTAR, Object.assign({}, cuerpo, { dryRun: true }));
            const hechos: any[] = sim && Array.isArray(sim.hechos) ? sim.hechos : [];
            const saltados: any[] = sim && Array.isArray(sim.saltados) ? sim.saltados : [];
            const saltadosTxt = saltados.slice(0, 30).map((s: any) => '#' + s.id + ' (' + texto(s.fecha) + '): ' + texto(s.motivo));
            if (!hechos.length) {
                return ok(sinVacios({
                    nada: true,
                    establecimiento: cliente.name,
                    ruta,
                    viajesDeLaRuta: sim && sim.viajes,
                    noEntra: saltadosTxt,
                    nota: !(sim && sim.viajes)
                        ? 'No hay viajes de ' + ruta + ' entre ' + desde + ' y ' + hasta + ' (se busca por reparto o por la lista de rutas del viaje).'
                        : 'No hay ningun viaje donde agregarla. No se armo ninguna propuesta.',
                }));
            }

            const cambios: CambioPropuesto[] = hechos.map((h: any) => ({
                viaje: Number(h.id),
                parada: cliente.name,
                campo: 'paradas',
                antes: (Number(h.paradas) - 1) + ' paradas',
                despues: h.paradas + ' paradas: ' + cliente.name + ' en el lugar ' + h.posicion,
            }));
            const avisos: string[] = [];
            if (idViaje && hechos.some((h: any) => Number(h.id) !== idViaje)) {
                avisos.push('Ojo: tambien entra en otros viajes de ' + ruta + ' ese dia (' + hechos.filter((h: any) => Number(h.id) !== idViaje).map((h: any) => '#' + h.id).join(', ') + ')');
            }
            if (idViaje && !hechos.some((h: any) => Number(h.id) === idViaje)) {
                const s = saltados.filter((x: any) => Number(x.id) === idViaje)[0];
                avisos.push('En el #' + idViaje + ' no entra' + (s ? ': ' + texto(s.motivo) : ''));
            }
            if (saltadosTxt.length) avisos.push('No entra en: ' + saltadosTxt.join('; '));
            avisos.push('Solo entra en viajes que todavia no arrancaron. La parada nueva toma la ruta de la de al lado. No cambia plata');
            const lugar = despuesDe ? 'despues de ' + despuesDe : 'primera';

            const borrador: BorradorPropuesta = {
                titulo: 'Agregar ' + cliente.name + ' en ' + hechos.length + (hechos.length === 1 ? ' viaje' : ' viajes') + ' de ' + ruta,
                resumen: cliente.name + (cliente.partido ? ' (' + texto(cliente.partido) + ')' : '') + ' entra ' + lugar + ' en '
                    + hechos.map((h: any) => '#' + h.id + ' ' + fechaCorta(h.fecha)).join(', ') + '.',
                viajes: hechos.map((h: any) => Number(h.id)),
                cambios,
                efectoPlata: 0,
                riesgo: hechos.length > 5 ? 'medio' : 'bajo',
                requiereTexto: null,
                plan: [{
                    ruta: RUTA_INSERTAR,
                    cuerpo,
                    conDryRun: true,
                    descripcion: 'Agregar ' + cliente.name + ' (' + lugar + ') en los viajes de ' + ruta + (desde === hasta ? ' del ' + fechaCorta(desde) : ' del ' + fechaCorta(desde) + ' al ' + fechaCorta(hasta)),
                }],
                simulacion: recortar(sim, 20000),
            };
            return await proponer(ctx, borrador, { nota: avisos.join('. ') });
        } catch (e) {
            return fallo('No pude armar la propuesta: ' + mensajeDe(e));
        }
    },
};

// ─────────────────────────────── La lista ───────────────────────────────

export const HERRAMIENTAS_GPS: Herramienta[] = [
    gpsDelDia,
    rastroDeParada,
    simularReasignarGps,
    proponerReasignarGps,
    proponerHorariosViaje,
    proponerHorariosParadas,
    proponerEstimarHorasParadas,
    proponerMoverParadas,
    proponerAgregarParada,
];
