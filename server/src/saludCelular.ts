/* ============================================================================
 * SALUD DE CADA CELULAR (Torre profesional, ronda 1)
 * ============================================================================
 * El celular cuenta como esta (permiso, ubicacion prendida, GPS andando) y
 * manda un latido por minuto aunque el camion no se mueva. Aca se valida lo
 * que llega, se guarda en EstadoCelular (una fila por celular) y se traduce a
 * lo que muestra la Torre.
 *
 * - Los textos de las causas salen de contratosTorre.ts (diagnosticoCelular).
 * - El latido NO es un punto de recorrido: nunca va a DeviceLocation.
 * - Nada de esto puede frenar el guardado de puntos: lo que toca la base
 *   atrapa sus propios errores.
 * - Funciones puras probadas en scripts/probar_salud_celular.ts.
 * ========================================================================= */

import {
    ATRASADO_SEG, DETENIDO_DESDE_MIN, HUECO_ANDANDO_M, diagnosticoCelular, frescuraDe,
    PermisoUbicacion, SaludCelularTorre,
} from './contratosTorre';
import { distanciaMetros, PRECISION_MAXIMA_M } from './gpsLotes';
import type { NivelSenal } from './torreEnVivo';

/** Un latido mas viejo que esto es de otra jornada: no cuenta. */
export const LATIDO_VALE_HORAS = 18;
/** La orden de reiniciar el GPS vale 10 minutos. */
export const REINICIO_VALE_MIN = 10;
/** Un latido prueba que el camion esta quieto recien si paso este rato desde el ultimo punto... */
const QUIETO_TRAS_SEG = 20;
/** ...y avanzo a menos de esta velocidad (m/s). */
const QUIETO_MAX_MS = 2;

// ─────────────────────────── Tipos ───────────────────────────

/** Lo que se usa de una fila de EstadoCelular. */
export interface FilaEstadoCelular {
    deviceId: string; driverId: string | null;
    permiso: string | null; ubicacionPrendida: boolean | null; gpsCorriendo: boolean | null;
    enPantalla: boolean | null; appVersion: string | null;
    bateria: number | null; cargando: boolean | null;
    informadoEn: Date | null;
    latidoEn: Date | null; latidoLat: number | null; latidoLng: number | null; latidoPrecisionM: number | null;
    ultimoPuntoEn: Date | null;
}
export interface Latido { lat: number; lng: number; acc: number | null; t: Date }
/** El ultimo punto GPS. haceSeg: si ya se sabe su edad (la Torre corrige los que llegan tarde). */
export interface UltimoPunto { lat: number | null; lng: number | null; t: Date; haceSeg?: number | null }

// ─────────────────────────── Ayudas ───────────────────────────

function fecha(v: any): Date | null {
    if (v === null || v === undefined || v === '') return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? null : d;
}

function numero(v: any): number | null {
    return typeof v === 'number' && isFinite(v) ? v : null;
}

function haceSeg(ahora: Date, d: Date): number {
    return Math.max(0, Math.round((ahora.getTime() - d.getTime()) / 1000));
}

function minutos(seg: number): string {
    const m = Math.floor(seg / 60);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + (m % 60 < 10 ? '0' : '') + (m % 60) + ' min';
}

// ─────────────────────────── Lo que llega del celular ───────────────────────────

/** El `estado` del lote, validado. Lo que no viene o viene mal no se toca. null si no hay nada util. */
export function limpiarEstado(e: any): Record<string, any> | null {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    const out: Record<string, any> = {};
    if (e.permiso === 'siempre' || e.permiso === 'en_uso' || e.permiso === 'no') out.permiso = e.permiso;
    for (const k of ['ubicacionPrendida', 'gpsCorriendo', 'enPantalla', 'preparado', 'cargando', 'ahorroBateria', 'optimizada']) {
        if (typeof e[k] === 'boolean') out[k] = e[k];
    }
    if (typeof e.appVersion === 'string' && e.appVersion.trim()) out.appVersion = e.appVersion.trim().slice(0, 80);
    const b = numero(e.bateria);
    if (b !== null && b >= 0 && b <= 100) out.bateria = Math.round(b);
    return Object.keys(out).length ? out : null;
}

/** El `latido` del lote, con la hora corregida por el reloj del celular. null si no sirve. */
export function limpiarLatido(l: any, enviadoEn: any, ahora: Date): Latido | null {
    if (!l || typeof l !== 'object' || Array.isArray(l)) return null;
    const lat = numero(l.lat), lng = numero(l.lng);
    if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    const acc = numero(l.acc);
    // Misma correccion que los puntos: la diferencia entre su reloj y el del servidor al mandar
    const envio = fecha(enviadoEn);
    const desfase = envio ? ahora.getTime() - envio.getTime() : 0;
    const corregir = Math.abs(desfase) > 30000 && Math.abs(desfase) < 7 * 24 * 3600000;
    const t0 = fecha(l.t);
    let t = t0 ? t0.getTime() + (corregir ? desfase : 0) : ahora.getTime();
    if (t > ahora.getTime() || t < ahora.getTime() - 48 * 3600000) t = ahora.getTime();
    return { lat, lng, acc: acc !== null && acc >= 0 ? acc : null, t: new Date(t) };
}

// ─────────────────────────── Latido contra ultimo punto ───────────────────────────

/** El latido guardado, si es de esta jornada. */
export function latidoDeFila(f: FilaEstadoCelular | null, ahora: Date): Latido | null {
    if (!f) return null;
    const t = fecha(f.latidoEn);
    if (!t || f.latidoLat === null || f.latidoLat === undefined || f.latidoLng === null || f.latidoLng === undefined) return null;
    if (ahora.getTime() - t.getTime() > LATIDO_VALE_HORAS * 3600000) return null;
    return { lat: f.latidoLat, lng: f.latidoLng, acc: f.latidoPrecisionM === undefined ? null : f.latidoPrecisionM, t };
}

/** El latido es mas nuevo que el punto y esta a mas de 150 m: el camion se movio y no hubo puntos. */
export function seMovioSinPuntos(l: Latido | null, p: UltimoPunto | null): boolean {
    if (!l || !p || p.lat === null || p.lng === null || l.t.getTime() <= p.t.getTime()) return false;
    if (l.acc !== null && l.acc > PRECISION_MAXIMA_M) return false;    // ubicacion por antena: no prueba nada
    return distanciaMetros(l, { lat: p.lat, lng: p.lng }) > HUECO_ANDANDO_M;
}

/** El latido prueba que el camion quedo parado donde mando el ultimo punto (aunque ese punto fuera andando). */
export function latidoConfirmaQuieto(l: Latido | null, p: UltimoPunto | null): boolean {
    if (!l || !p || p.lat === null || p.lng === null) return false;
    if (l.acc !== null && l.acc > PRECISION_MAXIMA_M) return false;
    const seg = (l.t.getTime() - p.t.getTime()) / 1000;
    if (seg < QUIETO_TRAS_SEG) return false;
    const d = distanciaMetros(l, { lat: p.lat, lng: p.lng });
    return d <= HUECO_ANDANDO_M && d / seg < QUIETO_MAX_MS;
}

// ─────────────────────────── La salud ───────────────────────────

export function saludDe(fila: FilaEstadoCelular | null, ultimoPunto: UltimoPunto | null,
                        movimiento: { estado: string; desde: Date | string | null } | null, ahora: Date): SaludCelularTorre {
    const latido = latidoDeFila(fila, ahora);
    const latidoHaceSeg = latido ? haceSeg(ahora, latido.t) : null;
    let puntoHaceSeg: number | null = null;
    if (ultimoPunto) {
        puntoHaceSeg = ultimoPunto.haceSeg !== null && ultimoPunto.haceSeg !== undefined
            ? ultimoPunto.haceSeg : haceSeg(ahora, ultimoPunto.t);
    }
    const datoHaceSeg = puntoHaceSeg === null ? latidoHaceSeg
        : latidoHaceSeg === null ? puntoHaceSeg : Math.min(puntoHaceSeg, latidoHaceSeg);
    const informado = !!(fila && fila.informadoEn);
    const p = fila ? fila.permiso : null;
    const permiso: PermisoUbicacion | null = p === 'siempre' || p === 'en_uso' || p === 'no' ? p : null;
    const dato = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);
    const ubicacionPrendida = fila ? dato(fila.ubicacionPrendida) : null;
    const gpsCorriendo = fila ? dato(fila.gpsCorriendo) : null;

    const diag = diagnosticoCelular({
        informado, permiso, ubicacionPrendida, gpsCorriendo,
        datoHaceSeg, puntoHaceSeg, latidoHaceSeg,
        seMovioSinPuntos: seMovioSinPuntos(latido, ultimoPunto),
    });
    const frescura = frescuraDe(datoHaceSeg);
    let texto: string;
    if (frescura === 'al_dia') {
        const desde = movimiento && movimiento.estado === 'detenido' ? fecha(movimiento.desde) : null;
        const quieto = !!desde && ahora.getTime() - desde.getTime() >= DETENIDO_DESDE_MIN * 60000;
        texto = quieto ? 'Detenido · al día' : 'Al día';
    } else if (datoHaceSeg === null) texto = 'Sin datos hoy';
    else texto = (frescura === 'atrasado' ? 'Atrasado ' : 'Sin datos hace ') + minutos(datoHaceSeg);

    return {
        causa: diag.causa, detalle: diag.detalle, accion: diag.accion,
        frescura, texto, datoHaceSeg, puntoHaceSeg, latidoHaceSeg,
        late: latido !== null, informado, permiso, ubicacionPrendida, gpsCorriendo,
        enPantalla: fila ? dato(fila.enPantalla) : null,
        appVersion: fila ? dato(fila.appVersion) : null,
        bateria: fila ? dato(fila.bateria) : null,
        cargando: fila ? dato(fila.cargando) : null,
    };
}

/** Un celular que NO late y esta parado no manda nada: el GPS informa recien a los
 *  5 metros. Es lo normal en cada escuela, no una falla. Mientras la señal de
 *  siempre no diga «sin señal», no se lo da por callado: con señal buena esta al
 *  dia y con señal debil, atrasado. Solo para repartos en viaje. */
export function ajustarSinLatido(s: SaludCelularTorre, nivel: NivelSenal,
                                 movimiento: { estado: string; desde: Date | string | null } | null, ahora: Date): SaludCelularTorre {
    if (s.late || s.frescura === 'al_dia' || s.datoHaceSeg === null || nivel === 'sin_senal' || nivel === 'no_aplica') return s;
    const frescura = nivel === 'debil' ? 'atrasado' as const : 'al_dia' as const;
    const diag = diagnosticoCelular({
        informado: s.informado, permiso: s.permiso, ubicacionPrendida: s.ubicacionPrendida, gpsCorriendo: s.gpsCorriendo,
        datoHaceSeg: Math.min(s.datoHaceSeg, ATRASADO_SEG), puntoHaceSeg: s.puntoHaceSeg, latidoHaceSeg: null,
    });
    const desde = movimiento && movimiento.estado === 'detenido' ? fecha(movimiento.desde) : null;
    const quieto = !!desde && ahora.getTime() - desde.getTime() >= DETENIDO_DESDE_MIN * 60000;
    return {
        ...s, causa: diag.causa, detalle: diag.detalle, accion: diag.accion, frescura,
        texto: frescura === 'atrasado' ? 'Atrasado ' + minutos(s.datoHaceSeg) : quieto ? 'Detenido · al día' : 'Al día',
    };
}

/** La ultima vez que se supo algo de ese celular (latido, estado o punto). 0 si nunca. */
export function actividadDeFila(f: FilaEstadoCelular): number {
    let m = 0;
    for (const v of [f.latidoEn, f.informadoEn, f.ultimoPuntoEn]) {
        const d = fecha(v);
        if (d) m = Math.max(m, d.getTime());
    }
    return m;
}

// ─────────────────────────── La tabla ───────────────────────────

let _ultimoAviso = 0;
/** Como mucho un aviso por minuto: con la base caida, 25 celulares llenaban el registro. */
function avisar(que: string, e: any): void {
    if (Date.now() - _ultimoAviso < 60000) return;
    _ultimoAviso = Date.now();
    console.warn('[salud] ' + que + ':', (e && (e.code || e.message)) || e);
}

/** Guarda lo que conto el celular. NUNCA tira error. Devuelve si pudo. */
export async function guardarEstadoCelular(prisma: any, d: {
    deviceId: string; driverId: string | null; deviceLabel: string | null;
    estado: Record<string, any> | null; latido: Latido | null; ultimoPuntoEn: Date | null;
}, ahora: Date): Promise<boolean> {
    if (!d.estado && !d.latido && !d.ultimoPuntoEn) return false;
    try {
        const datos: Record<string, any> = {};
        if (d.driverId) datos.driverId = d.driverId;
        if (d.deviceLabel) datos.deviceLabel = d.deviceLabel;
        if (d.estado) { Object.assign(datos, d.estado); datos.informadoEn = ahora; }
        if (d.latido) {
            datos.latidoEn = d.latido.t; datos.latidoLat = d.latido.lat;
            datos.latidoLng = d.latido.lng; datos.latidoPrecisionM = d.latido.acc;
        }
        if (d.ultimoPuntoEn) datos.ultimoPuntoEn = d.ultimoPuntoEn;
        await prisma.estadoCelular.upsert({
            where: { deviceId: d.deviceId },
            create: Object.assign({ deviceId: d.deviceId }, datos),
            update: datos,
        });
        return true;
    } catch (e: any) {
        avisar('no se pudo guardar el estado del celular', e);
        return false;
    }
}

/** Las filas de los celulares del dia, en una sola consulta. Si falla, lista vacia: la Torre sigue como antes. */
export async function leerEstados(prisma: any, deviceIds: string[], driverIds: string[]): Promise<FilaEstadoCelular[]> {
    if (!deviceIds.length && !driverIds.length) return [];
    try {
        const filas = await prisma.estadoCelular.findMany({
            where: { OR: [{ deviceId: { in: deviceIds } }, { driverId: { in: driverIds } }] },
        });
        return Array.isArray(filas) ? filas : [];
    } catch (e: any) {
        avisar('no se pudo leer el estado de los celulares', e);
        return [];
    }
}

/** ISO de la orden de reinicio si es de los ultimos 10 minutos; si no, null. */
export function reinicioVigente(pedidoEn: Date | string | null | undefined, ahora: Date): string | null {
    const d = fecha(pedidoEn);
    return d && ahora.getTime() - d.getTime() <= REINICIO_VALE_MIN * 60000 ? d.toISOString() : null;
}

export async function leerReinicio(prisma: any, deviceId: string, ahora: Date): Promise<string | null> {
    if (!deviceId) return null;
    try {
        const f = await prisma.estadoCelular.findUnique({ where: { deviceId }, select: { reinicioPedidoEn: true } });
        return reinicioVigente(f && f.reinicioPedidoEn, ahora);
    } catch (e: any) {
        avisar('no se pudo leer la orden de reinicio', e);
        return null;
    }
}
