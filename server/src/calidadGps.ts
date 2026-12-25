/* ============================================================================
 * CALIDAD DEL GPS POR CELULAR Y POR DIA
 * ============================================================================
 * De todo lo que un camion anduvo en sus viajes del dia, cuanto tuvo GPS.
 *
 * Es la misma cuenta con la que se midio la linea de base de dic-2026
 * (respaldos/gps-linea-base-2026-12/gps_huecos.js):
 *   - dos puntos seguidos a 30 s o menos: hubo GPS
 *   - mas de 30 s y se movio mas de 150 m: anduvo SIN GPS
 *   - mas de 30 s y casi no se movio: estaba detenido, no cuenta en contra
 * Solo cuenta lo que pasa adentro de los viajes (del inicio al fin; si no
 * tiene fin, hasta ahora).
 *
 * La cola (del ultimo punto en adelante) cuenta como sin GPS solo si hay prueba
 * de que el camion siguio: una parada marcada mas de 5 min despues y a mas de
 * 150 m, con la ubicacion que tomo el celular al marcar. Sin esa prueba no se
 * sabe si se movio, y no se cuenta.
 *
 * Aca estan las cuentas (puras), la lectura y el guardado en CalidadGpsDia, el
 * Excel y las dos rutas de consulta. Los relojes estan en avisosGps.ts.
 * ========================================================================= */
import * as path from 'path';
import {
    AVISOS_GPS_POR_DEFECTO, CORTE_LARGO_SEG, HUECO_ANDANDO_M, HUECO_SEG,
    CalidadCelular, CalidadDia, ConfigAvisosGps, LeerTorre, NivelCalidad, RespuestaCalidad, UnidadTorreR1,
} from './contratosTorre';
import { DURACION_MAXIMA_MS } from './gpsDeViaje';
import { distanciaMetros, PRECISION_MAXIMA_M } from './gpsLotes';
import { esCuentaDePrueba } from './reporteTorre';
import { ROLES_DE_LA_APP } from './torreEnVivo';

export const REGULAR_DESDE_PCT = 70;
const DIAS_MAXIMOS = 92;
const DIA_MS = 24 * 3600 * 1000;
const BA_MS = 3 * 3600 * 1000;      // Buenos Aires es UTC-3 todo el año

// ─────────────────────────── Fechas de Buenos Aires ───────────────────────────

/** 'AAAA-MM-DD' de Buenos Aires. */
export function diaBA(d: Date): string {
    return new Date(d.getTime() - BA_MS).toISOString().slice(0, 10);
}
/** Minutos desde la medianoche de Buenos Aires. */
export function minutosBA(d: Date): number {
    const ba = new Date(d.getTime() - BA_MS);
    return ba.getUTCHours() * 60 + ba.getUTCMinutes();
}
export function sumarDias(dia: string, n: number): string {
    return new Date(Date.parse(dia + 'T00:00:00.000Z') + n * DIA_MS).toISOString().slice(0, 10);
}
/** 0 domingo ... 6 sabado. */
export function diaDeSemana(dia: string): number {
    return new Date(dia + 'T00:00:00.000Z').getUTCDay();
}
export function esDia(s: any): s is string {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const t = Date.parse(s + 'T00:00:00.000Z');
    return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}
/** De la medianoche a la medianoche de Buenos Aires. */
export function limitesDelDia(dia: string): { ini: Date; fin: Date } {
    const ini = new Date(Date.parse(dia + 'T00:00:00.000Z') + BA_MS);
    return { ini, fin: new Date(ini.getTime() + DIA_MS) };
}

// ─────────────────────────── La cuenta (pura) ───────────────────────────

export interface PuntoCalidad { lat: number; lng: number; t: number /* ms */ }
export interface Ventana { ini: number; fin: number /* ms */ }
export interface CorteGps { desde: string; min: number; metros: number }
export interface MedidaDia {
    minEnViaje: number; minAndando: number; minSinGps: number;
    pctConGps: number | null; cortes: number; puntos: number;
    masLargos: CorteGps[];
}

/** Junta los viajes que se pisan, para no contar dos veces el mismo minuto. */
export function unirVentanas(ventanas: Ventana[]): Ventana[] {
    const res: Ventana[] = [];
    for (const v of ventanas.filter((x) => x.fin > x.ini).sort((a, b) => a.ini - b.ini)) {
        const ult = res[res.length - 1];
        if (ult && v.ini <= ult.fin) ult.fin = Math.max(ult.fin, v.fin);
        else res.push({ ini: v.ini, fin: v.fin });
    }
    return res;
}

/** La ventana de cada viaje: de inicio a fin; sin fin, hasta ahora. Nunca se
 *  sale del dia ni dura mas que un viaje posible (uno que quedo abierto). */
export function ventanasDelDia(viajes: { ini: Date | null; fin: Date | null }[], dia: string, ahora: Date): Ventana[] {
    const lim = limitesDelDia(dia);
    const res: Ventana[] = [];
    for (const v of viajes) {
        if (!v.ini) continue;
        const ini = v.ini.getTime();
        const fin = Math.min(v.fin ? v.fin.getTime() : ahora.getTime(), ini + DURACION_MAXIMA_MS, ahora.getTime(), lim.fin.getTime());
        res.push({ ini: Math.max(ini, lim.ini.getTime()), fin });
    }
    return unirVentanas(res);
}

/** Donde y cuando marco cada parada, segun el celular en ese momento. Lo que marco
 *  la oficina no trae ubicacion y no cuenta: no prueba donde estaba el camion. */
export function marcasDeParadas(paradas: any[]): PuntoCalidad[] {
    const res: PuntoCalidad[] = [];
    for (const s of paradas) {
        for (const [hora, lat, lng, prec] of [
            [s.actualArrival, s.llegadaLat, s.llegadaLng, s.llegadaPrecision],
            [s.actualDeparture, s.salidaLat, s.salidaLng, s.salidaPrecision],
        ]) {
            if (!hora || typeof lat !== 'number' || typeof lng !== 'number') continue;
            if (typeof prec === 'number' && prec > PRECISION_MAXIMA_M) continue;
            res.push({ lat, lng, t: new Date(hora).getTime() });
        }
    }
    return res;
}

/** La ultima marca que prueba que siguio andando despues del ultimo punto. */
function marcaTrasElUltimoPunto(ultimo: PuntoCalidad | undefined, marcas: PuntoCalidad[]): PuntoCalidad | null {
    if (!ultimo) return null;
    let res: PuntoCalidad | null = null;
    for (const m of marcas) {
        if (m.t - ultimo.t <= CORTE_LARGO_SEG * 1000 || distanciaMetros(ultimo, m) <= HUECO_ANDANDO_M) continue;
        if (!res || m.t > res.t) res = m;
    }
    return res;
}

/** Calidad de un dia: puntos de UN chofer y las ventanas de sus viajes.
 *  minAndando = con GPS + sin GPS. Un hueco que empieza antes del viaje cuenta
 *  solo por la parte que cae adentro. `marcas`: las de marcasDeParadas, para la cola. */
export function calidadDelDia(puntos: PuntoCalidad[], ventanas: Ventana[], marcas: PuntoCalidad[] = []): MedidaDia {
    const vs = unirVentanas(ventanas);
    const p = puntos.filter((x) => isFinite(x.lat) && isFinite(x.lng) && isFinite(x.t)).sort((a, b) => a.t - b.t);
    const cantidad = p.filter((x) => vs.some((v) => x.t >= v.ini && x.t <= v.fin)).length;
    const cola = marcaTrasElUltimoPunto(p[p.length - 1], marcas);
    if (cola) p.push(cola);
    const adentro = (a: number, b: number) => vs.reduce((s, v) => s + Math.max(0, Math.min(b, v.fin) - Math.max(a, v.ini)), 0) / 1000;
    let conGps = 0, sinGps = 0;
    const cortes: CorteGps[] = [];
    for (let i = 1; i < p.length; i++) {
        const seg = adentro(p[i - 1].t, p[i].t);
        if (seg <= 0) continue;
        if ((p[i].t - p[i - 1].t) / 1000 <= HUECO_SEG) { conGps += seg; continue; }
        const metros = distanciaMetros(p[i - 1], p[i]);
        if (metros <= HUECO_ANDANDO_M) continue;    // detenido
        sinGps += seg;
        if (seg > CORTE_LARGO_SEG) cortes.push({ desde: new Date(p[i - 1].t).toISOString(), min: Math.round(seg / 60), metros: Math.round(metros) });
    }
    const andando = conGps + sinGps;
    return {
        minEnViaje: Math.round(vs.reduce((s, v) => s + v.fin - v.ini, 0) / 60000),
        minAndando: Math.round(andando / 60),
        minSinGps: Math.round(sinGps / 60),
        pctConGps: andando > 0 ? Math.round(conGps / andando * 1000) / 10 : null,
        cortes: cortes.length,
        puntos: cantidad,
        masLargos: cortes.sort((a, b) => b.min - a.min).slice(0, 5),
    };
}

export function nivelDe(pct: number | null, umbral: number): NivelCalidad {
    if (pct == null) return 'sin_datos';
    if (pct >= umbral) return 'bien';
    return pct >= REGULAR_DESDE_PCT ? 'regular' : 'mal';
}

/** Promedio simple de los dias que tienen numero: el mismo que saca quien mira la planilla. */
export function promedioPct(dias: { pctConGps: number | null }[]): number | null {
    const xs = dias.map((d) => d.pctConGps).filter((x): x is number => x != null);
    return xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length * 10) / 10 : null;
}

/** La causa que se guarda con el dia. Un celular que "no responde" cuando el
 *  viaje ya termino no explica nada: el chofer se fue a su casa. */
export function causaDeUnidad(u: UnidadTorreR1 | null | undefined): string | null {
    const s = u && u.salud;
    if (!s || s.causa === 'ok') return null;
    if (s.causa === 'no_responde' && u.estado !== 'en_viaje') return null;
    return s.detalle || null;
}

// ─────────────────────────── Configuracion (AppSettings 'gps_avisos') ───────────────────────────

export const CLAVE_CONFIG = 'gps_avisos';

/** Revisa lo que se quiere cambiar. Lo que no se manda no se toca; lo mal escrito se rechaza. */
export function validarConfigAvisos(v: any): { cambios: Partial<ConfigAvisosGps>; errores: string[] } {
    const cambios: any = {}, errores: string[] = [];
    const d = v && typeof v === 'object' ? v : {};
    for (const k of ['alertas', 'autoReinicio', 'mail', 'excel']) {
        if (d[k] === undefined) continue;
        if (typeof d[k] === 'boolean') cambios[k] = d[k]; else errores.push(`${k} tiene que ser true o false`);
    }
    for (const [k, min, max] of [['minutosAlerta', 1, 240], ['minutosDetenido', 1, 600], ['umbralDiario', 0, 100]] as [string, number, number][]) {
        if (d[k] === undefined) continue;
        if (typeof d[k] === 'number' && d[k] >= min && d[k] <= max) cambios[k] = d[k];
        else errores.push(`${k} tiene que ser un número entre ${min} y ${max}`);
    }
    if (d.hora !== undefined) {
        if (/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(d.hora))) cambios.hora = String(d.hora).padStart(5, '0');
        else errores.push('hora tiene que ser HH:MM');
    }
    if (d.destinatarios !== undefined) {
        // Un mail mal escrito no se saltea: la lista vacia les manda a los de siempre
        const lista = Array.isArray(d.destinatarios) ? d.destinatarios.map((x: any) => String(x).trim()) : null;
        if (lista && lista.every((x: string) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(x))) cambios.destinatarios = lista;
        else errores.push('destinatarios tiene que ser una lista de mails bien escritos');
    }
    return { cambios, errores };
}

/** Si no se puede leer, los valores por defecto: con todo lo que sale para afuera apagado. */
export async function leerConfigAvisosGps(prisma: any): Promise<ConfigAvisosGps> {
    const base = { ...AVISOS_GPS_POR_DEFECTO, destinatarios: [] as string[] };
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: CLAVE_CONFIG } });
        return fila ? { ...base, ...validarConfigAvisos(JSON.parse(fila.value || '{}')).cambios } : base;
    } catch {
        return base;
    }
}

// ─────────────────────────── Leer y guardar un dia ───────────────────────────

export interface FilaCalidad extends Omit<MedidaDia, 'masLargos'> {
    dia: string; driverId: string; usuarioApp: string; chofer: string; reparto: string | null;
    deviceId: string | null; appVersion: string | null;
    causaPrincipal: string | null; detalle: string | null; cerrado: boolean;
}

/** Las unidades de la Torre por chofer. Si la Torre no esta o falla, vacio. */
export async function unidadesPorChofer(leerTorre: LeerTorre | null): Promise<Map<string, UnidadTorreR1>> {
    const res = new Map<string, UnidadTorreR1>();
    if (!leerTorre) return res;
    try {
        for (const u of (await leerTorre()).repartos) res.set(u.driverId, u);
    } catch (e: any) {
        console.warn('[calidad-gps] sin la Torre:', e?.message || e);
    }
    return res;
}

/** Mide un dia entero, chofer por chofer (de a uno, para no cargar la base). No guarda nada. */
export async function calcularDia(prisma: any, dia: string, ahora: Date, unidades: Map<string, UnidadTorreR1>): Promise<FilaCalidad[]> {
    const rutas: any[] = await prisma.route.findMany({
        where: {
            date: { gte: new Date(dia + 'T00:00:00.000Z'), lte: new Date(dia + 'T23:59:59.999Z') },
            driverId: { not: null }, actualStartTime: { not: null },
        },
        orderBy: { actualStartTime: 'asc' },
        select: {
            driverId: true, actualStartTime: true, actualEndTime: true,
            driver: { select: { username: true, fullName: true } },
            trip: { select: { reparto: true, driver: true, status: true } },
            stops: { select: {
                actualArrival: true, llegadaLat: true, llegadaLng: true, llegadaPrecision: true,
                actualDeparture: true, salidaLat: true, salidaLng: true, salidaPrecision: true,
            } },
        },
    });
    const porChofer = new Map<string, any[]>();
    for (const r of rutas) {
        if (esCuentaDePrueba(r.driver?.username)) continue;
        if (String(r.trip?.status || '').toUpperCase() === 'CANCELLED') continue;
        porChofer.set(r.driverId, [...(porChofer.get(r.driverId) || []), r]);
    }
    const versiones = new Map<string, string>();
    try {
        const filas: any[] = await prisma.estadoCelular.findMany({
            where: { driverId: { in: [...porChofer.keys()] } },
            orderBy: { actualizadoEn: 'asc' }, select: { driverId: true, appVersion: true },
        });
        for (const f of filas) if (f.appVersion) versiones.set(f.driverId, f.appVersion);
    } catch { /* la version es un dato opcional */ }

    const lim = limitesDelDia(dia);
    const cerrado = dia < diaBA(ahora);
    const res: FilaCalidad[] = [];
    for (const [driverId, suyas] of porChofer) {
        const pts: any[] = await prisma.deviceLocation.findMany({
            where: { driverId, timestamp: { gte: lim.ini, lt: lim.fin } },
            orderBy: { timestamp: 'asc' },
            select: { deviceId: true, latitude: true, longitude: true, timestamp: true },
        });
        const { masLargos, ...m } = calidadDelDia(
            pts.map((p) => ({ lat: p.latitude, lng: p.longitude, t: new Date(p.timestamp).getTime() })),
            ventanasDelDia(suyas.map((r) => ({ ini: r.actualStartTime, fin: r.actualEndTime })), dia, ahora),
            marcasDeParadas(suyas.flatMap((r) => r.stops || [])));
        const u = cerrado ? null : unidades.get(driverId);      // el diagnostico es de ahora: no explica un dia pasado
        const r = suyas[0];
        const usuarioApp = r.driver?.username || '—';
        res.push({
            dia, driverId, ...m, usuarioApp,
            chofer: r.trip?.driver || r.driver?.fullName || usuarioApp,
            reparto: r.trip?.reparto || null,
            deviceId: pts.length ? pts[pts.length - 1].deviceId : null,
            appVersion: versiones.get(driverId) || null,
            causaPrincipal: causaDeUnidad(u),
            detalle: masLargos.length ? JSON.stringify(masLargos) : null,
            cerrado,
        });
    }
    return res;
}

/** Guarda lo medido. Al cerrar el dia no se borra la causa que se vio a la hora del mail. */
export async function guardarFilas(prisma: any, filas: FilaCalidad[]): Promise<void> {
    for (const f of filas) {
        const { causaPrincipal, appVersion, ...resto } = f;
        await prisma.calidadGpsDia.upsert({
            where: { dia_driverId: { dia: f.dia, driverId: f.driverId } },
            create: f,
            update: { ...resto, ...(causaPrincipal ? { causaPrincipal } : {}), ...(appVersion ? { appVersion } : {}) },
        });
    }
}

// ─────────────────────────── La respuesta del contrato ───────────────────────────

function aCalidadDia(f: any): CalidadDia {
    return {
        dia: f.dia, pctConGps: f.pctConGps ?? null, minAndando: f.minAndando, minSinGps: f.minSinGps,
        cortes: f.cortes, puntos: f.puntos, causaPrincipal: f.causaPrincipal ?? null, cerrado: !!f.cerrado,
    };
}

/** Arma la lista por celular, peores primero (los que no tienen numero, al final). Pura. */
export function armarCalidad(filas: any[], unidades: Map<string, UnidadTorreR1>, e: { desde: string; hasta: string; umbral: number; ahora: Date }): RespuestaCalidad {
    const hoy = diaBA(e.ahora);
    const porChofer = new Map<string, any[]>();
    for (const f of filas) if (f.dia <= e.hasta) porChofer.set(f.driverId, [...(porChofer.get(f.driverId) || []), f]);
    const celulares: CalidadCelular[] = [];
    for (const [driverId, suyas] of porChofer) {
        suyas.sort((a, b) => (a.dia < b.dia ? 1 : -1));
        const dias = suyas.filter((f) => f.dia >= e.desde).map(aCalidadDia);
        if (!dias.length) continue;
        const ult = suyas.slice(0, 7);
        const pct = promedioPct(ult.map(aCalidadDia));
        const f = suyas[0];
        const u = unidades.get(driverId);
        celulares.push({
            driverId, usuarioApp: f.usuarioApp || '—', chofer: f.chofer || f.usuarioApp || '—', reparto: f.reparto ?? null,
            deviceId: f.deviceId ?? null, appVersion: u?.salud?.appVersion ?? f.appVersion ?? null,
            ahora: u?.salud ?? null,
            hoy: dias.find((d) => d.dia === hoy) || null,
            ult7: { pctConGps: pct, dias: ult.length, minSinGps: ult.reduce((s, x) => s + (x.minSinGps || 0), 0) },
            dias, nivel: nivelDe(pct, e.umbral),
        });
    }
    celulares.sort((a, b) => (a.ult7.pctConGps ?? 999) - (b.ult7.pctConGps ?? 999)
        || b.ult7.minSinGps - a.ult7.minSinGps || a.usuarioApp.localeCompare(b.usuarioApp, 'es', { numeric: true }));
    return { servidorAhora: e.ahora.toISOString(), desde: e.desde, hasta: e.hasta, umbralPct: e.umbral, celulares };
}

const HOY_GUARDADO_MS = 5 * 60 * 1000;

/** Lee lo guardado y le suma el dia en curso, medido como mucho cada 5 min. */
export function crearLectorCalidad(prisma: any, leerTorre: LeerTorre | null) {
    let hoyGuardado: { dia: string; hecho: number; filas: Promise<FilaCalidad[]> } | null = null;
    return async (desde: string, hasta: string, ahora: Date = new Date()): Promise<RespuestaCalidad> => {
        const hoy = diaBA(ahora);
        const cfg = await leerConfigAvisosGps(prisma);
        // Para los "ultimos 7 dias con reparto" hace falta mirar un poco mas atras
        const atras = sumarDias(hasta, -14);
        let filas: any[] = await prisma.calidadGpsDia.findMany({ where: { dia: { gte: desde < atras ? desde : atras, lte: hasta } } });
        const unidades = hasta >= hoy ? await unidadesPorChofer(leerTorre) : new Map<string, UnidadTorreR1>();
        if (hasta >= hoy && desde <= hoy) {
            if (!hoyGuardado || hoyGuardado.dia !== hoy || ahora.getTime() - hoyGuardado.hecho > HOY_GUARDADO_MS) {
                const nuevo = { dia: hoy, hecho: ahora.getTime(), filas: calcularDia(prisma, hoy, ahora, unidades) };
                nuevo.filas.catch(() => { if (hoyGuardado === nuevo) hoyGuardado = null; });
                hoyGuardado = nuevo;
            }
            filas = filas.filter((f) => f.dia !== hoy).concat(await hoyGuardado.filas);
        }
        return armarCalidad(filas, unidades, { desde, hasta, umbral: cfg.umbralDiario, ahora });
    };
}

// ─────────────────────────── Excel ───────────────────────────

// Los mismos colores que public/js/r14-otif-excel.js
const K = {
    azul: 'FF1B2559', indigo: 'FF4318FF', gris: 'FF707EAE', grisClaro: 'FFA3AED0', fondo: 'FFF4F7FE',
    cebra: 'FFF8FAFF', borde: 'FFE0E5F2', pelo: 'FFEDF0F8', blanco: 'FFFFFFFF', bandaSub: 'FFC5CCEA', bandaMeta: 'FF8F9BD0',
    verde: 'FF01B574', rojo: 'FFE5484D', ambar: 'FFFFB547',
};
const COLOR_NIVEL: Record<NivelCalidad, { texto: string; fondo: string; nombre: string }> = {
    bien: { texto: 'FF05845A', fondo: 'FFDDF7EC', nombre: 'Bien' },
    regular: { texto: 'FFA85F00', fondo: 'FFFFF7E8', nombre: 'Regular' },
    mal: { texto: 'FFC62A2F', fondo: 'FFFFE4E1', nombre: 'Mal' },
    sin_datos: { texto: 'FF707EAE', fondo: 'FFF4F7FE', nombre: 'Sin medir' },
};
const DIAS_CORTOS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];
const ddmmaaaa = (d: string) => d.split('-').reverse().join('/');

/** Una fila por celular con el % de cada dia y el promedio, peores primero.
 *  Usa el ExcelJS que ya baja la pagina (public/vendor); se carga recien al pedirlo. */
export async function armarExcelCalidad(r: RespuestaCalidad): Promise<Buffer> {
    const ExcelJS = require(path.join(__dirname, '..', 'public', 'vendor', 'exceljs-4.4.0.min.js'));
    const wb = new ExcelJS.Workbook();
    wb.creator = 'R14';
    wb.created = new Date(r.servidorAhora);

    const diasCol = [...new Set(r.celulares.flatMap((c) => c.dias.map((d) => d.dia)))].sort();
    const filas = r.celulares.map((c) => {
        const pct = promedioPct(c.dias);
        return {
            c, pct, nivel: nivelDe(pct, r.umbralPct),
            sinGps: c.dias.reduce((s, d) => s + d.minSinGps, 0), cortes: c.dias.reduce((s, d) => s + d.cortes, 0),
            causa: (c.dias.find((d) => d.causaPrincipal) || { causaPrincipal: null }).causaPrincipal,
        };
    }).sort((a, b) => (a.pct ?? 999) - (b.pct ?? 999) || b.sinGps - a.sinGps);

    // A margen · Usuario · Chofer · Reparto · dias... · Promedio · Min sin GPS · Cortes · Estado · Causa · margen
    const D1 = 5, P = D1 + diasCol.length, U = P + 5;
    const ws = wb.addWorksheet('Calidad GPS', {
        properties: { tabColor: { argb: K.indigo } },
        pageSetup: { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    [3, 11, 28, 18, ...diasCol.map(() => 10.5), 12, 13, 10, 12, 62, 3].forEach((a, i) => { ws.getColumn(i + 1).width = a; });

    const relleno = (argb: string) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
    const letra = (size: number, argb = K.azul, bold = false) => ({ name: 'Segoe UI', size, bold, color: { argb } });
    const al = (horizontal: string, extra: any = {}) => ({ vertical: 'middle', horizontal, ...extra });
    const linea = (argb: string, style = 'thin') => ({ style, color: { argb } });
    const pon = (f: number, c: number, valor: any, est: any = {}) => {
        const celda = ws.getCell(f, c);
        if (valor !== undefined) celda.value = valor;
        Object.assign(celda, est);
    };
    const pintar = (f: number, c1: number, c2: number, est: any) => { for (let c = c1; c <= c2; c++) pon(f, c, undefined, est); };

    // La banda azul de arriba
    [8, 34, 18, 16, 8].forEach((h, i) => { ws.getRow(i + 1).height = h; pintar(i + 1, 1, U, { fill: relleno(K.azul) }); });
    ws.getRow(6).height = 4; pintar(6, 1, U, { fill: relleno(K.indigo) });
    ws.getRow(7).height = 14;
    const gen = new Date(Date.parse(r.servidorAhora) - BA_MS).toISOString();
    pon(2, 2, 'Calidad del GPS por celular', { font: letra(22, K.blanco, true), alignment: al('left') });
    pon(3, 2, `Del ${ddmmaaaa(r.desde)} al ${ddmmaaaa(r.hasta)}  ·  Logística Real de Catorce`, { font: letra(10, K.bandaSub), alignment: al('left') });
    pon(4, 2, `Generado el ${ddmmaaaa(gen.slice(0, 10))} a las ${gen.slice(11, 16)}`, { font: letra(9, K.bandaMeta), alignment: al('left') });

    // Cuantos hay de cada uno, con su color
    ws.getRow(8).height = 24;
    const cuenta = (n: NivelCalidad) => filas.filter((f) => f.nivel === n).length;
    pon(8, 2, { richText: [
        { font: letra(12, K.azul, true), text: `${filas.length} ${filas.length === 1 ? 'celular' : 'celulares'}      ` },
        { font: letra(12, COLOR_NIVEL.bien.texto, true), text: `${cuenta('bien')} bien      ` },
        { font: letra(12, COLOR_NIVEL.regular.texto, true), text: `${cuenta('regular')} regular      ` },
        { font: letra(12, COLOR_NIVEL.mal.texto, true), text: `${cuenta('mal')} mal      ` },
        { font: letra(12, COLOR_NIVEL.sin_datos.texto, true), text: `${cuenta('sin_datos')} sin medir` },
    ] }, { alignment: al('left') });
    ws.getRow(9).height = 18;
    pon(9, 2, `El % es cuánto de lo que anduvo el camión tuvo GPS. Bien: ${r.umbralPct}% o más · Regular: de ${REGULAR_DESDE_PCT}% a ${r.umbralPct}% · Mal: menos de ${REGULAR_DESDE_PCT}%. Los peores van primero.`,
        { font: letra(9, K.gris), alignment: al('left') });
    ws.getRow(10).height = 8;

    // Encabezado
    const H = 11;
    ws.getRow(H).height = 32;
    const cabeza = ['Usuario', 'Chofer', 'Reparto', ...diasCol.map((d) => `${DIAS_CORTOS[diaDeSemana(d)]}\n${d.slice(8)}/${d.slice(5, 7)}`),
        'Promedio con GPS', 'Minutos sin GPS', 'Cortes', 'Estado', 'Última causa vista'];
    cabeza.forEach((t, i) => {
        const c = i + 2, izq = c <= 4 || c === P + 4;
        pon(H, c, t, { font: letra(9, K.blanco, true), fill: relleno(K.azul), alignment: al(izq ? 'left' : 'center', { wrapText: true, indent: izq ? 1 : 0 }) });
    });

    // Una fila por celular
    filas.forEach((x, i) => {
        const f = H + 1 + i;
        ws.getRow(f).height = 21;
        pintar(f, 2, P + 4, { fill: relleno(i % 2 ? K.cebra : K.blanco), border: { bottom: linea(K.pelo) }, font: letra(10), alignment: al('center') });
        pon(f, 2, x.c.usuarioApp, { font: letra(10, K.azul, true), alignment: al('left', { indent: 1 }) });
        pon(f, 3, x.c.chofer, { alignment: al('left', { indent: 1 }) });
        pon(f, 4, x.c.reparto || '—', { alignment: al('left', { indent: 1 }) });
        const pct = (c: number, v: number | null, tam: number, fuerte: boolean) => {
            const col = COLOR_NIVEL[nivelDe(v, r.umbralPct)];
            pon(f, c, v == null ? 'sin medir' : v / 100, { font: letra(v == null ? 8.5 : tam, col.texto, fuerte), fill: relleno(col.fondo), numFmt: '0.0%' });
        };
        diasCol.forEach((d, j) => {
            const suyo = x.c.dias.find((y) => y.dia === d);
            if (suyo) pct(D1 + j, suyo.pctConGps, 10, false);
            else pon(f, D1 + j, '—', { font: letra(9, K.grisClaro) });      // ese dia no salio
        });
        pct(P, x.pct, 11, true);
        pon(f, P + 1, x.sinGps, { numFmt: '#,##0' });
        pon(f, P + 2, x.cortes, { numFmt: '#,##0' });
        pon(f, P + 3, COLOR_NIVEL[x.nivel].nombre, { font: letra(10, COLOR_NIVEL[x.nivel].texto, true) });
        pon(f, P + 4, x.causa || '', { font: letra(9, K.gris), alignment: al('left', { indent: 1, wrapText: true }) });
        if (x.causa && x.causa.length > 70) ws.getRow(f).height = 28;
    });
    if (!filas.length) pon(H + 1, 2, 'No hay repartos en esas fechas.', { font: letra(10, K.gris) });
    else ws.autoFilter = { from: { row: H, column: 2 }, to: { row: H + filas.length, column: P + 4 } };
    ws.views = [{ state: 'frozen', xSplit: 4, ySplit: H, showGridLines: false }];
    ws.pageSetup.printTitlesRow = `${H}:${H}`;
    return Buffer.from(await wb.xlsx.writeBuffer());
}

// ─────────────────────────── Rutas ───────────────────────────

/** Corta a las cuentas de la app, igual que las rutas de la Torre (va despues de requireAuth). */
export function soloOficina(req: any, res: any, next: any): any {
    const rol = String((req && req.user && req.user.role) || '').trim().toUpperCase();
    if (ROLES_DE_LA_APP.indexOf(rol) >= 0) return res.status(403).json({ error: 'Tu usuario no puede ver la Torre de Control.' });
    return next();
}

/** desde/hasta del pedido; por defecto, los ultimos 7 dias contando hoy. */
export function rangoPedido(q: any, ahora: Date): { desde: string; hasta: string } | { error: string } {
    const hasta = q?.hasta ? String(q.hasta) : diaBA(ahora);
    if (!esDia(hasta)) return { error: 'La fecha «hasta» está mal escrita (AAAA-MM-DD).' };
    const desde = q?.desde ? String(q.desde) : sumarDias(hasta, -6);
    if (!esDia(desde)) return { error: 'La fecha «desde» está mal escrita (AAAA-MM-DD).' };
    if (desde > hasta) return { error: 'La fecha «desde» es posterior a «hasta».' };
    if (sumarDias(desde, DIAS_MAXIMOS) <= hasta) return { error: `Pedí como mucho ${DIAS_MAXIMOS} días.` };
    return { desde, hasta };
}

export function registrarCalidadGps(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    leerTorre: LeerTorre | null;
}): void {
    const leer = crearLectorCalidad(deps.prisma, deps.leerTorre);
    const atender = (responder: (r: RespuestaCalidad, res: any) => any) => async (req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        const rango = rangoPedido(req.query, new Date());
        if ('error' in rango) return res.status(400).json(rango);
        try {
            await responder(await leer(rango.desde, rango.hasta), res);
        } catch (e: any) {
            console.error('[calidad-gps] no se pudo armar (' + String((e && (e.code || e.name)) || 'error') + ')');
            res.status(500).json({ error: 'No se pudo armar la calidad del GPS.' });
        }
    };
    app.get('/api/v1/torre/calidad-gps', deps.requireAuth, soloOficina, atender((r, res) => res.json(r)));
    app.get('/api/v1/torre/calidad-gps.xlsx', deps.requireAuth, soloOficina, atender(async (r, res) => {
        const libro = await armarExcelCalidad(r);
        res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.set('Content-Disposition', `attachment; filename="Calidad GPS ${r.desde} a ${r.hasta}.xlsx"`);
        res.send(libro);
    }));
}
