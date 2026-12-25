/* ============================================================================
 * TORRE DE CONTROL 3D: LA FLOTA EN VIVO
 * ============================================================================
 * Una sola lectura para la pantalla nueva: GET /api/v1/torre/en-vivo.
 * Junta en una respuesta lo que hoy la Torre arma con 4 pedidos distintos:
 * cada celular (usuario de la app) con su posicion, su señal, sus viajes de
 * hoy y sus paradas en orden. Mas los sockets `torre:posicion` y `torre:app`,
 * que van solo a la sala `torre3d` (se entra con un token de oficina).
 *
 * Contrato: docs/torre-3d/PLAN.md seccion 5. Reglas: Doc 01 §2.5 y §3a.
 *
 * - Funciones puras (se prueban sin base: scripts/probar_torre_en_vivo.ts).
 * - No guarda nada en la base: solo lee. La base llega por `deps.prisma`.
 * - TypeScript es2016 sin lib: nada de Object.entries/values, padStart, flat.
 * - Las columnas DateTime son UTC sin zona: en SQL crudo las fechas van como
 *   (${fecha}::timestamptz AT TIME ZONE 'UTC').
 * ========================================================================= */

import { distanciaMetros } from './gpsLotes';
import { DEPOSITO, RADIO_DEPOSITO_M } from './salidaReal';
import { esCuentaDePrueba } from './reporteTorre';
import { diaBuenosAires } from './guardasDeViaje';
import { AL_DIA_SEG, ATRASADO_SEG, LeerTorre, RespuestaTorreR1, SaludCelularTorre } from './contratosTorre';
import {
    FilaEstadoCelular, Latido, UltimoPunto, actividadDeFila, latidoConfirmaQuieto, latidoDeFila,
    ajustarSinLatido, leerEstados, saludDe, seMovioSinPuntos,
} from './saludCelular';

// ─────────────────────────── Constantes ───────────────────────────

export const PRECISION_MOSTRABLE_M = 50;   // con peor precision el punto no mueve el alfiler
export const PRECISION_EXCELENTE_M = 15;
export const PRECISION_BUENA_M = 35;
export const VIVO_SEG = 20;                // con un dato mas nuevo que esto esta "en vivo"
export const DEMORADO_SEG = 90;            // venia andando y lleva hasta 90 s callado
export const QUIETO_MS = 2;                // m/s (~7 km/h): por debajo, venia frenando o parado
export const ANDANDO_MS = 1.5;             // m/s: en vivo y por encima de esto, en movimiento
export const DETENIDO_NORMAL_MIN = 15;
export const DETENIDO_MAXIMO_MIN = 40;
export const DEMORA_BUENA_SEG = 10;        // llegada al servidor - hora del GPS
export const DEMORA_DEBIL_SEG = 30;
export const CORTE_SEG = 30;               // hueco entre dos puntos seguidos...
export const CORTE_M = 150;                // ...en el que se movio mas que esto
export const LLEGO_TARDE_SEG = 60;
export const SIN_GPS_TRAS_MARCA_MIN = 10;
export const RADIO_PARADA_M = 150;
export const MARCA_LEJOS_M = 300;
export const RASTRO_MIN = 6;
export const RASTRO_ESPACIO_M = 30;
export const RASTRO_MAX = 50;
export const FACTOR_CALLES = 1.35;         // la calle es mas larga que la linea recta
export const VELOCIDAD_CIUDAD_KMH = 22;
export const QUIETO_M = 15;                // parado, un punto mas cerca que esto no mueve el alfiler
export const SALTO_M = 300;                // mas lejos que esto, el alfiler salta
export const TANDA_QUIETA_M = 30;          // "desde cuando esta quieto": puntos a menos de esto del ultimo
export const SIN_MARCAR_SEG = 60;          // detenido hace esto o mas cerca de una parada = parece estar ahi
export const VENTANA_MEDIDAS_SEG = 120;    // precision, ritmo y demora: los ultimos 2 min
export const JORNADA_HORAS = 18;           // "hoy" para el GPS
/** Los cortes del dia (cortesDeGps). Si se apaga, `senal.delDia` va en null. */
export const CON_CORTES_DEL_DIA = true;
export const GUARDADO_MS = 2000;
export const GUARDADO_FRESCO_MS = 500;
/** Roles de la app de choferes: no ven la Torre. */
export const ROLES_DE_LA_APP = ['DRIVER', 'CHOFER', 'AUXILIAR', 'BLOCKED'];

// ─────────────────────────── Tipos del contrato (PLAN 5.2) ───────────────────────────

export type NivelSenal = 'excelente' | 'buena' | 'debil' | 'sin_senal' | 'no_aplica';
export type CausaSenal =
    | 'ok' | 'ritmo_bajo' | 'impreciso' | 'atrasado' | 'cortes'      // en vivo
    | 'detenido' | 'detenido_largo'                                  // quieto y callado
    | 'demorado' | 'cortado' | 'sin_gps' | 'nunca'                   // dejo de llegar
    | 'terminado' | 'sin_arrancar';                                  // no aplica
export type EstadoUnidad = 'en_viaje' | 'sin_iniciar' | 'terminado';
export type EstadoViaje = 'en_curso' | 'sin_iniciar' | 'terminado';
export type EstadoParada = 'pendiente' | 'en_parada' | 'entregada' | 'no_entregada' | 'pospuesta';
export type CodigoSituacion = 'sin_posicion' | 'en_parada' | 'en_parada_sin_marcar'
    | 'en_deposito' | 'en_camino' | 'detenido' | 'terminado';

export interface PosicionTorre {
    lat: number; lng: number;
    precisionM: number | null;      // metros, redondeado
    velocidadKmh: number | null;    // redondeado
    rumbo: number | null;           // 0-359; null si va a menos de 2 m/s
    hora: string;                   // ISO, hora del GPS
    recibido: string;               // ISO, llegada al servidor
    edadSeg: number;                // ya calculada por el servidor, nunca negativa
    routeId: number | null;
}
export interface MovimientoTorre {
    estado: 'en_movimiento' | 'detenido' | 'sin_datos';
    venia: 'andando' | 'quieto' | null;
    desde: string | null;           // ISO: desde cuando esta quieto
}
export interface SituacionTorre {
    codigo: CodigoSituacion;
    texto: string;                  // frase lista (5.5)
    paradaId: number | null;
    desde: string | null;           // ISO (ver C6)
}
export interface SenalTorre {
    nivel: NivelSenal; causa: CausaSenal;
    texto: string;                  // "Excelente" | "Buena" | "Débil" | "Sin señal" | "—"
    detalle: string;                // frase lista (5.4)
    sinDatosSeg: number | null;     // desde la ultima señal de cualquier precision
    ritmoSeg: number | null;
    puntosUltMin: number; esperadosUltMin: number;
    precisionM: number | null;      // mediana de los ultimos 2 min
    demoraSeg: number | null;
    cortes: number;                 // en los ultimos 6 min
    delDia: { puntos: number; cortes: number; minSinDatos: number } | null;
}
export interface CelularTorre {
    deviceId: string | null; etiqueta: string | null;
    appConectada: boolean; celularesHoy: number; seguimientoCerrado: boolean;
}
export interface ProximaTorre {
    paradaId: number; routeId: number; orden: number; nombre: string;
    lat: number | null; lng: number | null;
    distanciaM: number | null; etaMin: number | null;
}
export interface ParadaTorre {
    id: number; orden: number; ordenPlan: number;
    nombre: string; direccion: string | null;
    lat: number | null; lng: number | null;
    estado: EstadoParada;
    llegada: string | null; salida: string | null;      // ISO
    esDeposito: boolean; ruta: string | null;
    marcadaAM: number | null; marcadaLejos: boolean;
    intentos: number; motivo: string | null;            // texto en castellano
}
export interface ConteoTorre {
    total: number; entregadas: number; noEntregadas: number; pospuestas: number;
    enParada: number; hechas: number; faltan: number; sinUbicar: number;
}
export interface ViajeTorre {
    routeId: number; tripId: number | null;
    reparto: string; unidad: string | null; vuelta: number | null; rutas: string[];
    estado: EstadoViaje; sinFichar: boolean; reordenado: boolean;
    inicio: string | null; fin: string | null;          // ISO
    conteo: ConteoTorre;
    actualId: number | null; siguienteId: number | null;
    paradas: ParadaTorre[];                             // en orden, con el deposito al final
}
export interface UnidadTorre {
    clave: string;                  // 'u-' + driverId
    driverId: string;
    reparto: string; chofer: string; usuarioApp: string;
    vehiculo: string | null; unidad: string | null; auxiliares: string[];
    dePrueba: boolean;
    estado: EstadoUnidad;
    celular: CelularTorre;
    posicion: PosicionTorre | null;
    movimiento: MovimientoTorre;
    situacion: SituacionTorre;
    senal: SenalTorre;
    viajeActual: number | null;     // routeId
    proxima: ProximaTorre | null;
    viajes: ViajeTorre[];
    rastro: { lat: number; lng: number; t: number }[];  // t en milisegundos, del mas viejo al mas nuevo
    salud: SaludCelularTorre;       // como esta el celular y por que no reporta
}
export interface CelularSinViaje {
    clave: string;                  // 'd-' + deviceId
    deviceId: string; driverId: string | null;
    etiqueta: string | null; usuarioApp: string | null; dePrueba: boolean;
    posicion: PosicionTorre;
    situacion: SituacionTorre;      // 'en_deposito' | 'detenido' | 'en_camino' (sin parada)
}
export interface ViajeSinCelular {
    tripId: number; reparto: string; chofer: string | null; vehiculo: string | null;
    unidad: string | null; estadoViaje: string;
    motivo: 'manual' | 'sin_paradas' | 'sin_usuario';
}
export interface RespuestaTorre {
    version: 1;
    servidorAhora: string;          // ISO
    dia: string;                    // 'AAAA-MM-DD' de Buenos Aires
    gps: { intervaloSeg: number; distanciaM: number };
    deposito: { lat: number; lng: number; radioM: number };
    reglas: {
        radioParadaM: number;       // 150: disco de llegada
        vivoSeg: number;            // 20
        demoradoSeg: number;        // 90
        quietoM: number;            // 15
        saltoM: number;             // 300
        rastroMin: number;          // 6
        rastroEspacioM: number;     // 30
        rastroMax: number;          // 50
        alDiaSeg: number;           // 120: dato fresco (punto o latido)
        atrasadoSeg: number;        // 300: mas que esto, sin datos
    };
    resumen: {
        repartos: number; enViaje: number; sinIniciar: number; terminados: number;
        senal: { excelente: number; buena: number; debil: number; sin_senal: number; no_aplica: number };
        paradas: { total: number; hechas: number; faltan: number };
    };
    /** Que tan nuevo es el dato de cada celular. Solo repartos en viaje. */
    frescura: { al_dia: number; atrasado: number; sin_datos: number; pctAlDia: number | null };
    repartos: UnidadTorre[];
    celularesSinViaje: CelularSinViaje[];
    viajesSinCelular: ViajeSinCelular[];
}

/** Lo que viaja por socket en cada punto nuevo. */
export interface AvisoPosicion {
    driverId: string | null; deviceId: string; routeId: number | null;
    lat: number; lng: number;
    precisionM: number | null; velocidadKmh: number | null; rumbo: number | null;
    hora: string; recibido: string; edadSeg: number;
    mostrable: boolean;             // false = precision 51-100 m: no mueve el alfiler
}
export interface AvisoApp { driverId: string; conectada: boolean; en: string }

// ─────────────────────────── Tipos internos ───────────────────────────

export interface PuntoVivo {
    deviceId: string; deviceLabel: string | null; driverId: string | null; routeId: number | null;
    lat: number; lng: number; acc: number | null; spd: number | null; hdg: number | null;
    t: Date;            // hora del GPS (DeviceLocation.timestamp)
    recibido: Date;     // llegada al servidor (DeviceLocation.createdAt)
    activo: boolean;    // DeviceLocation.isActive
}

export type EstadoMovimiento = 'en_movimiento' | 'detenido' | 'sin_datos';
export interface Movimiento { estado: EstadoMovimiento; venia: 'andando' | 'quieto' | null; desde: Date | null }
export type Conteo = ConteoTorre;

export interface EntradaCalidad {
    estadoUnidad: EstadoUnidad; ahora: Date;
    hayPuntosHoy: boolean; sinDatosSeg: number | null;
    movimiento: MovimientoTorre; appConectada: boolean;
    ultimaMarca: Date | null;            // ultima parada marcada hoy
    ultimaSenal: Date | null;            // ultima señal de cualquier precision
    precisionM: number | null; ritmoSeg: number | null; demoraSeg: number | null;
    puntosUltMin: number; cortes: number; intervaloSeg: number;
    finDelDia: Date | null;              // para "Terminó a las …"
    latidoHaceSeg?: number | null;       // ultimo latido del celular; sin esto (app vieja) nada cambia
    delDia: { puntos: number; cortes: number; minSinDatos: number } | null;
}

type CortesDelDia = Record<number, { puntos: number; cortes: number; seg: number }>;

// ─────────────────────────── Ayudas chicas ───────────────────────────

function num(v: any): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return isFinite(n) ? n : null;
}

function fecha(v: any): Date | null {
    if (v === null || v === undefined || v === '') return null;
    const d = v instanceof Date ? v : new Date(v);
    return isNaN(d.getTime()) ? null : d;
}

function iso(v: any): string | null {
    const d = fecha(v);
    return d ? d.toISOString() : null;
}

function texto(v: any): string | null {
    if (v === null || v === undefined) return null;
    const s = String(v).replace(/\s+/g, ' ').trim();
    return s ? s : null;
}

function dosCifras(n: number): string {
    return n < 10 ? '0' + n : String(n);
}

function mediana(xs: number[]): number | null {
    if (!xs.length) return null;
    const o = xs.slice().sort((a, b) => a - b);
    const m = Math.floor(o.length / 2);
    return o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2;
}

function redondo(n: number | null): number | null {
    return n === null ? null : Math.round(n);
}

/** "7 min", "1 h 05 min" (minutos enteros hacia abajo). */
export function textoMinutos(min: number): string {
    const m = Math.max(0, Math.floor(min));
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + dosCifras(m % 60) + ' min';
}

/** "45 s", "4 min", "1 h 05 min". */
export function textoDuracion(seg: number): string {
    const s = Math.max(0, Math.floor(seg));
    if (s < 60) return s + ' s';
    return textoMinutos(s / 60);
}

/** "595 m" · "1,2 km". */
export function textoDistancia(m: number): string {
    const r = Math.round(m);
    if (r < 1000) return r + ' m';
    return (Math.round(r / 100) / 10).toFixed(1).replace('.', ',') + ' km';
}

/** "1 min" · "unos 3 min". */
export function textoEta(min: number): string {
    return min <= 1 ? '1 min' : 'unos ' + Math.round(min) + ' min';
}

/** "HH:MM" de Buenos Aires (UTC-3, sin horario de verano desde 2009). */
export function horaBuenosAires(d: Date): string {
    const ba = new Date(d.getTime() - 3 * 3600 * 1000);
    return dosCifras(ba.getUTCHours()) + ':' + dosCifras(ba.getUTCMinutes());
}

function segEntre(a: Date, b: Date): number {
    return (b.getTime() - a.getTime()) / 1000;
}

// ─────────────────────────── Motivos (PLAN 5.5) ───────────────────────────

const MOTIVOS: { [codigo: string]: string } = {
    no_habia_nadie: 'No había nadie',
    local_cerrado: 'Local cerrado',
    direccion_incorrecta: 'Dirección incorrecta',
    rechaza_recepcion: 'Rechazó la recepción',
    sin_lugar_descarga: 'No pudo estacionar o descargar',
    calle_cortada: 'Calle cortada',
    pidio_mas_tarde: 'Pidieron volver más tarde',
    otro: 'Otro motivo',
    sin_motivo: 'Sin motivo cargado',
};

export function textoDeMotivo(codigo: any): string {
    const c = codigo === null || codigo === undefined ? '' : String(codigo).trim();
    if (!c) return 'Sin motivo cargado';
    if (Object.prototype.hasOwnProperty.call(MOTIVOS, c)) return MOTIVOS[c];
    const t = c.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return 'Sin motivo cargado';
    return t.charAt(0).toUpperCase() + t.slice(1);
}

// ─────────────────────────── Puntos ───────────────────────────

/** Segundos desde el punto. Si llego al toque vale el reloj del servidor; si llego tarde, la hora del GPS. */
export function edadDelPunto(ahora: Date, t: Date, recibido: Date): number {
    const demora = (recibido.getTime() - t.getTime()) / 1000;
    const desde = demora > LLEGO_TARDE_SEG ? t : recibido;
    return Math.max(0, Math.round((ahora.getTime() - desde.getTime()) / 1000));
}

function coordenadaValida(lat: number, lng: number): boolean {
    return isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
}

/** true = sirve para mover el marcador (coordenadas validas y precision <= 50 m o sin dato). */
export function puntoMostrable(p: { lat: number; lng: number; acc: number | null }): boolean {
    if (!coordenadaValida(Number(p.lat), Number(p.lng))) return false;
    return p.acc === null || p.acc === undefined || Number(p.acc) <= PRECISION_MOSTRABLE_M;
}

/** Una fila de DeviceLocation (de $queryRaw o de Prisma) a punto. null si no sirve. */
export function puntoDeFila(f: any): PuntoVivo | null {
    if (!f) return null;
    const lat = num(f.latitude !== undefined ? f.latitude : f.lat);
    const lng = num(f.longitude !== undefined ? f.longitude : f.lng);
    const t = fecha(f.timestamp !== undefined ? f.timestamp : f.t);
    if (lat === null || lng === null || !t) return null;
    const recibido = fecha(f.createdAt !== undefined ? f.createdAt : f.recibido) || t;
    const rid = num(f.routeId);
    return {
        deviceId: String(f.deviceId || ''),
        deviceLabel: texto(f.deviceLabel),
        driverId: texto(f.driverId),
        routeId: rid === null ? null : rid,
        lat, lng,
        acc: num(f.accuracy !== undefined ? f.accuracy : f.acc),
        spd: num(f.speed !== undefined ? f.speed : f.spd),
        hdg: num(f.heading !== undefined ? f.heading : f.hdg),
        t, recibido,
        activo: f.isActive === undefined ? (f.activo === undefined ? true : !!f.activo) : !!f.isActive,
    };
}

/** m/s del punto: la del GPS; si falta, distancia/tiempo contra el anterior. */
function velocidadDe(p: PuntoVivo, anterior: PuntoVivo | null): number | null {
    if (p.spd !== null && p.spd >= 0) return p.spd;
    if (!anterior) return null;
    const dt = segEntre(anterior.t, p.t);
    if (dt <= 0) return null;
    return distanciaMetros(anterior, p) / dt;
}

function posicionDe(p: PuntoVivo, anterior: PuntoVivo | null, ahora: Date): PosicionTorre {
    const v = velocidadDe(p, anterior);
    let rumbo: number | null = null;
    if (v !== null && v >= QUIETO_MS && p.hdg !== null && p.hdg >= 0) rumbo = Math.round(p.hdg) % 360;
    return {
        lat: p.lat, lng: p.lng,
        precisionM: redondo(p.acc),
        velocidadKmh: v === null ? null : Math.round(v * 3.6),
        rumbo,
        hora: p.t.toISOString(),
        recibido: p.recibido.toISOString(),
        edadSeg: edadDelPunto(ahora, p.t, p.recibido),
        routeId: p.routeId,
    };
}

// ─────────────────────────── Movimiento ───────────────────────────

/** `recientes`: puntos de ese celular, del mas viejo al mas nuevo. `ultimo`: el de C2 si no hay recientes.
 *  `latido`: el ultimo del celular. Callado el GPS, dice si el camion quedo parado o si siguio sin mandar puntos. */
export function estadoDeMovimiento(recientes: PuntoVivo[], ultimo: PuntoVivo | null, ahora: Date, latido: Latido | null = null): Movimiento {
    const pts = recientes.length ? recientes : (ultimo ? [ultimo] : []);
    if (!pts.length) return { estado: 'sin_datos', venia: null, desde: null };
    const u = pts[pts.length - 1];
    const ant = pts.length > 1 ? pts[pts.length - 2] : null;
    const vRaw = velocidadDe(u, ant);
    const v = vRaw === null ? 0 : vRaw;          // sin dato de velocidad: se toma como quieto
    let venia: 'andando' | 'quieto' = v < QUIETO_MS ? 'quieto' : 'andando';
    const edad = edadDelPunto(ahora, u.t, u.recibido);
    if (edad > VIVO_SEG && latido) {
        if (seMovioSinPuntos(latido, u)) venia = 'andando';
        else if (latidoConfirmaQuieto(latido, u)) venia = 'quieto';
    }
    let estado: EstadoMovimiento;
    if (edad <= VIVO_SEG) estado = v >= ANDANDO_MS ? 'en_movimiento' : 'detenido';
    else estado = venia === 'quieto' ? 'detenido' : 'sin_datos';
    let desde: Date | null = null;
    if (estado === 'detenido') {
        desde = u.t;
        for (let i = pts.length - 2; i >= 0; i--) {
            if (distanciaMetros(pts[i], u) >= TANDA_QUIETA_M) break;
            desde = pts[i].t;
        }
    }
    return { estado, venia, desde };
}

function movimientoTorre(m: Movimiento): MovimientoTorre {
    return { estado: m.estado, venia: m.venia, desde: m.desde ? m.desde.toISOString() : null };
}

/** Huecos de mas de CORTE_SEG en los que el camion se movio mas de CORTE_M. */
export function contarCortes(puntos: PuntoVivo[]): number {
    const ps = puntos.filter((p) => puntoMostrable(p)).sort((a, b) => a.t.getTime() - b.t.getTime());
    let n = 0;
    for (let i = 1; i < ps.length; i++) {
        if (segEntre(ps[i - 1].t, ps[i].t) > CORTE_SEG && distanciaMetros(ps[i - 1], ps[i]) > CORTE_M) n++;
    }
    return n;
}

/** Puntitos del rastro: uno cada 30 m o mas, los 50 mas nuevos, del mas viejo al mas nuevo. */
export function ralearRastro(puntos: PuntoVivo[]): { lat: number; lng: number; t: number }[] {
    const ps = puntos.filter((p) => puntoMostrable(p)).sort((a, b) => b.t.getTime() - a.t.getTime());
    const out: { lat: number; lng: number; t: number }[] = [];
    let ult: PuntoVivo | null = null;
    for (const p of ps) {
        if (out.length >= RASTRO_MAX) break;
        if (!ult || distanciaMetros(ult, p) >= RASTRO_ESPACIO_M) {
            out.push({ lat: p.lat, lng: p.lng, t: p.t.getTime() });
            ult = p;
        }
    }
    return out.reverse();
}

// ─────────────────────────── Paradas y viajes ───────────────────────────

export function estadoDeParada(status: any): EstadoParada {
    const s = String(status || '').trim().toUpperCase();
    if (s === 'ARRIVED') return 'en_parada';
    if (s === 'COMPLETED') return 'entregada';
    if (s === 'UNDELIVERABLE') return 'no_entregada';
    if (s === 'RETRY') return 'pospuesta';
    return 'pendiente';
}

export function resumenDeParadas(paradas: ParadaTorre[]): { conteo: Conteo; actualId: number | null; siguienteId: number | null } {
    const c: Conteo = { total: 0, entregadas: 0, noEntregadas: 0, pospuestas: 0, enParada: 0, hechas: 0, faltan: 0, sinUbicar: 0 };
    let actual: ParadaTorre | null = null;
    let siguiente: ParadaTorre | null = null;
    let deposito: ParadaTorre | null = null;
    const enOrden = paradas.slice().sort((a, b) => a.orden - b.orden);
    for (const p of enOrden) {
        if (p.estado === 'en_parada') {
            if (!actual || (p.llegada || '') > (actual.llegada || '')) actual = p;
        }
        const falta = p.estado === 'pendiente' || p.estado === 'pospuesta';
        if (p.esDeposito) {
            if (falta && !deposito) deposito = p;
            continue;
        }
        c.total++;
        if (p.estado === 'entregada') c.entregadas++;
        else if (p.estado === 'no_entregada') c.noEntregadas++;
        else if (p.estado === 'pospuesta') c.pospuestas++;
        else if (p.estado === 'en_parada') c.enParada++;
        if (p.estado !== 'entregada' && p.estado !== 'no_entregada' && (p.lat === null || p.lng === null)) c.sinUbicar++;
        if (falta && !siguiente) siguiente = p;
    }
    c.hechas = c.entregadas + c.noEntregadas;
    c.faltan = c.total - c.hechas;
    if (!siguiente) siguiente = deposito;
    return { conteo: c, actualId: actual ? actual.id : null, siguienteId: siguiente ? siguiente.id : null };
}

/** La hora mas nueva de algo que paso en el viaje (inicio o paradas). */
function actividadDe(v: ViajeTorre): number {
    let m = v.inicio ? new Date(v.inicio).getTime() : 0;
    for (const p of v.paradas) {
        if (p.llegada) m = Math.max(m, new Date(p.llegada).getTime());
        if (p.salida) m = Math.max(m, new Date(p.salida).getTime());
    }
    return m;
}

function porVuelta(a: ViajeTorre, b: ViajeTorre): number {
    const va = a.vuelta === null ? 99 : a.vuelta;
    const vb = b.vuelta === null ? 99 : b.vuelta;
    return va !== vb ? va - vb : a.routeId - b.routeId;
}

/** El routeId del viaje que hay que mostrar. */
export function elegirViajeActual(viajes: ViajeTorre[]): number | null {
    if (!viajes.length) return null;
    const enCurso = viajes.filter((v) => v.estado === 'en_curso');
    if (enCurso.length) {
        let mejor = enCurso[0];
        for (const v of enCurso) {
            const a = actividadDe(v), b = actividadDe(mejor);
            if (a > b || (a === b && v.routeId > mejor.routeId)) mejor = v;
        }
        return mejor.routeId;
    }
    const sinIniciar = viajes.filter((v) => v.estado === 'sin_iniciar').sort(porVuelta);
    if (sinIniciar.length) return sinIniciar[0].routeId;
    let ultimo = viajes[0];
    for (const v of viajes) {
        const a = v.fin ? new Date(v.fin).getTime() : 0, b = ultimo.fin ? new Date(ultimo.fin).getTime() : 0;
        if (a > b || (a === b && v.routeId > ultimo.routeId)) ultimo = v;
    }
    return ultimo.routeId;
}

/** Orden de viajes[]: terminados por fin, despues los en curso, despues los sin iniciar por vuelta. */
export function ordenarViajes(viajes: ViajeTorre[]): ViajeTorre[] {
    const peso = (v: ViajeTorre) => (v.estado === 'terminado' ? 0 : v.estado === 'en_curso' ? 1 : 2);
    return viajes.slice().sort((a, b) => {
        const pa = peso(a), pb = peso(b);
        if (pa !== pb) return pa - pb;
        if (pa === 0) {
            const fa = a.fin ? new Date(a.fin).getTime() : 0, fb = b.fin ? new Date(b.fin).getTime() : 0;
            return fa !== fb ? fa - fb : a.routeId - b.routeId;
        }
        if (pa === 1) {
            const ia = actividadDe(a), ib = actividadDe(b);
            return ia !== ib ? ia - ib : a.routeId - b.routeId;
        }
        return porVuelta(a, b);
    });
}

/** Linea recta al destino y minutos aproximados. null si falta un extremo. */
export function distanciaYEta(pos: { lat: number; lng: number } | null,
                              destino: { lat: number | null; lng: number | null } | null): { distanciaM: number | null; etaMin: number | null } {
    if (!pos || !destino || destino.lat === null || destino.lng === null
        || destino.lat === undefined || destino.lng === undefined) return { distanciaM: null, etaMin: null };
    const d = distanciaMetros(pos, { lat: destino.lat, lng: destino.lng });
    const mps = VELOCIDAD_CIUDAD_KMH / 3.6;
    return { distanciaM: Math.round(d), etaMin: Math.max(1, Math.round((d * FACTOR_CALLES) / mps / 60)) };
}

/** Una Stop de C1 a ParadaTorre. */
export function paradaDeFila(s: any): ParadaTorre {
    const cli = (s && s.client) || {};
    const lat = num(cli.latitude), lng = num(cli.longitude);
    const latOk = lat !== null && lng !== null && coordenadaValida(lat, lng);
    const estado = estadoDeParada(s.status);
    const orden = num(s.sequence) || 0;
    const plan = num(s.plannedSequence);
    let marcadaAM: number | null = null;
    const llat = num(s.llegadaLat), llng = num(s.llegadaLng);
    if (latOk && llat !== null && llng !== null && coordenadaValida(llat, llng)) {
        marcadaAM = Math.round(distanciaMetros({ lat: llat, lng: llng }, { lat: lat as number, lng: lng as number }));
    }
    let motivo: string | null = null;
    if (estado === 'no_entregada') motivo = textoDeMotivo(s.reasonCode);
    else if (estado === 'pospuesta') {
        const log = Array.isArray(s.retryLog) ? s.retryLog : [];
        const ult = log.length ? log[log.length - 1] : null;
        motivo = textoDeMotivo(ult && typeof ult === 'object' ? ult.reason : null);
    }
    return {
        id: Number(s.id),
        orden,
        ordenPlan: plan === null ? orden : plan,
        nombre: texto(cli.name) || 'Parada ' + orden,
        direccion: texto(cli.address),
        lat: latOk ? lat : null,
        lng: latOk ? lng : null,
        estado,
        llegada: iso(s.actualArrival),
        salida: iso(s.actualDeparture),
        esDeposito: !!s.isReturnToBase,
        ruta: texto(s.ruta),
        marcadaAM,
        marcadaLejos: marcadaAM !== null && marcadaAM > MARCA_LEJOS_M,
        intentos: num(s.retryCount) || 0,
        motivo,
    };
}

function repartoDeRuta(r: any): string {
    const t = r.trip || {};
    return texto(t.reparto) || texto(t.businessUnit) || 'Ruta #' + r.id;
}

/** Una Route de C1 a ViajeTorre. */
export function viajeDeRuta(r: any): ViajeTorre {
    const t = r.trip || {};
    const paradas = (Array.isArray(r.stops) ? r.stops : []).map(paradaDeFila)
        .sort((a: ParadaTorre, b: ParadaTorre) => (a.esDeposito === b.esDeposito ? a.orden - b.orden : a.esDeposito ? 1 : -1));
    const rs = resumenDeParadas(paradas);
    const statusRuta = String(r.status || '').toUpperCase();
    const statusViaje = String(t.status || '').toUpperCase();
    let estado: EstadoViaje;
    if (r.actualEndTime || statusRuta === 'COMPLETED' || statusViaje === 'COMPLETED' || statusViaje === 'RETURNED') estado = 'terminado';
    else if (r.actualStartTime || paradas.some((p: ParadaTorre) => p.estado !== 'pendiente')) estado = 'en_curso';
    else estado = 'sin_iniciar';
    const reparto = repartoDeRuta(r);
    let rutas: string[] = [];
    if (Array.isArray(t.rutas)) rutas = t.rutas.map((x: any) => texto(x)).filter((x: string | null) => !!x) as string[];
    if (!rutas.length) rutas = [reparto];
    const vuelta = num(t.vuelta);
    return {
        routeId: Number(r.id),
        tripId: num(r.tripId),
        reparto,
        unidad: texto(t.businessUnit),
        vuelta: vuelta === null ? null : vuelta,
        rutas,
        estado,
        sinFichar: estado === 'en_curso' && !r.actualStartTime,
        reordenado: !!r.reorderedAt,
        inicio: iso(r.actualStartTime),
        fin: iso(r.actualEndTime),
        conteo: rs.conteo,
        actualId: rs.actualId,
        siguienteId: rs.siguienteId,
        paradas,
    };
}

// ─────────────────────────── Situacion (PLAN 5.5) ───────────────────────────

export function situacionDe(u: {
    estado?: EstadoUnidad; fin?: Date | null;
    posicion: { lat: number; lng: number } | null;
    movimiento: Movimiento; viaje: ViajeTorre | null;
}, ahora: Date): SituacionTorre {
    const sit = (codigo: CodigoSituacion, t: string, paradaId: number | null, desde: Date | string | null): SituacionTorre =>
        ({ codigo, texto: t, paradaId, desde: desde === null ? null : (typeof desde === 'string' ? desde : desde.toISOString()) });

    if (u.estado === 'terminado') return sit('terminado', u.fin ? 'Terminó a las ' + horaBuenosAires(u.fin) : 'Terminó', null, null);
    if (!u.posicion) return sit('sin_posicion', 'Sin ubicación hoy', null, null);
    const v = u.viaje;
    const pos = u.posicion;
    const m = u.movimiento;

    if (v && v.actualId !== null) {
        const p = v.paradas.filter((x) => x.id === v.actualId)[0];
        if (p) {
            const min = p.llegada ? segEntre(new Date(p.llegada), ahora) / 60 : 0;
            const t = min < 1 ? 'En ' + p.nombre + ' recién' : 'En ' + p.nombre + ' hace ' + textoMinutos(min);
            return sit('en_parada', t, p.id, p.llegada);
        }
    }
    const quietoSeg = m.estado === 'detenido' && m.desde ? segEntre(m.desde, ahora) : 0;
    if (v && m.estado === 'detenido' && quietoSeg >= SIN_MARCAR_SEG) {
        let cerca: ParadaTorre | null = null, dCerca = Infinity;
        for (const p of v.paradas) {
            if (p.estado !== 'pendiente' && p.estado !== 'pospuesta') continue;
            if (p.lat === null || p.lng === null) continue;
            const d = distanciaMetros(pos, { lat: p.lat, lng: p.lng });
            if (d <= RADIO_PARADA_M && d < dCerca) { cerca = p; dCerca = d; }
        }
        if (cerca) return sit('en_parada_sin_marcar', 'Parece estar en ' + cerca.nombre + ' (sin marcar)', cerca.id, m.desde);
    }
    if (distanciaMetros(pos, DEPOSITO) <= RADIO_DEPOSITO_M) return sit('en_deposito', 'En el depósito', null, null);
    if (m.estado === 'detenido' && quietoSeg >= SIN_MARCAR_SEG) {
        return sit('detenido', 'Detenido hace ' + textoMinutos(quietoSeg / 60), null, m.desde);
    }
    const sig = v && v.siguienteId !== null ? v.paradas.filter((x) => x.id === v.siguienteId)[0] : null;
    if (sig) {
        const de = distanciaYEta(pos, sig);
        const t = de.distanciaM === null || de.etaMin === null
            ? 'En camino a ' + sig.nombre
            : 'En camino a ' + sig.nombre + ' · ' + textoDistancia(de.distanciaM) + ' · ' + textoEta(de.etaMin);
        return sit('en_camino', t, sig.id, null);
    }
    if (m.estado === 'detenido') {
        const t = quietoSeg < 60 ? 'Detenido recién' : 'Detenido hace ' + textoMinutos(quietoSeg / 60);
        return sit('detenido', t, null, m.desde);
    }
    return sit('en_camino', 'En camino', null, null);
}

// ─────────────────────────── Calidad de señal (PLAN 5.4) ───────────────────────────

const TEXTO_NIVEL: { [n: string]: string } = {
    excelente: 'Excelente', buena: 'Buena', debil: 'Débil', sin_senal: 'Sin señal', no_aplica: '—',
};
const ORDEN_NIVEL: NivelSenal[] = ['sin_senal', 'debil', 'buena', 'excelente'];

function comoMuchoBuena(n: NivelSenal): NivelSenal {
    return n === 'excelente' ? 'buena' : n;
}

/** Filas 10 a 12: el nivel con las medidas que haya. */
function nivelEnVivo(e: EntradaCalidad): { nivel: NivelSenal; causa: CausaSenal; detalle: string } {
    const p = e.precisionM, dem = e.demoraSeg, r = e.ritmoSeg;
    const ritmoLento = r !== null && r > 3 * e.intervaloSeg;
    const partes: string[] = [];
    if (r !== null) partes.push('Llega un punto cada ' + Math.round(r) + ' s');
    if (p !== null) partes.push('precisión ' + Math.round(p) + ' m');
    let general = partes.join(' · ');
    general = general ? general.charAt(0).toUpperCase() + general.slice(1) : 'Llegan puntos';
    if (p !== null && p <= PRECISION_EXCELENTE_M && (dem === null || dem <= DEMORA_BUENA_SEG) && e.cortes === 0 && !ritmoLento) {
        return { nivel: 'excelente', causa: 'ok', detalle: general };
    }
    if ((p === null || p <= PRECISION_BUENA_M) && (dem === null || dem <= DEMORA_DEBIL_SEG) && e.cortes <= 1) {
        if (p !== null && p > PRECISION_EXCELENTE_M) return { nivel: 'buena', causa: 'impreciso', detalle: 'Precisión ' + Math.round(p) + ' m' };
        if (ritmoLento) return { nivel: 'buena', causa: 'ritmo_bajo', detalle: 'Llega un punto cada ' + Math.round(r as number) + ' s' };
        if (e.cortes === 1) return { nivel: 'buena', causa: 'ok', detalle: general + ' · 1 corte en los últimos ' + RASTRO_MIN + ' min' };
        return { nivel: 'buena', causa: 'ok', detalle: general };
    }
    if (p !== null && p > PRECISION_BUENA_M) return { nivel: 'debil', causa: 'impreciso', detalle: 'Precisión ' + Math.round(p) + ' m' };
    if (dem !== null && dem > DEMORA_DEBIL_SEG) return { nivel: 'debil', causa: 'atrasado', detalle: 'Los puntos llegan con ' + Math.round(dem) + ' s de atraso' };
    return { nivel: 'debil', causa: 'cortes', detalle: e.cortes + ' cortes en los últimos ' + RASTRO_MIN + ' min' };
}

export function calidadDeSenal(e: EntradaCalidad): SenalTorre {
    const base = {
        sinDatosSeg: e.sinDatosSeg,
        ritmoSeg: redondo(e.ritmoSeg),
        puntosUltMin: e.puntosUltMin,
        esperadosUltMin: e.movimiento.estado === 'en_movimiento' && e.intervaloSeg > 0 ? Math.round(60 / e.intervaloSeg) : 0,
        precisionM: redondo(e.precisionM),
        demoraSeg: redondo(e.demoraSeg),
        cortes: e.cortes,
        delDia: e.delDia,
    };
    const fin = (nivel: NivelSenal, causa: CausaSenal, detalle: string): SenalTorre => ({
        nivel, causa, texto: TEXTO_NIVEL[nivel], detalle,
        sinDatosSeg: base.sinDatosSeg, ritmoSeg: base.ritmoSeg,
        puntosUltMin: base.puntosUltMin, esperadosUltMin: base.esperadosUltMin,
        precisionM: base.precisionM, demoraSeg: base.demoraSeg, cortes: base.cortes, delDia: base.delDia,
    });
    const sinDatos = e.sinDatosSeg === null ? Infinity : e.sinDatosSeg;
    const enVivo = e.hayPuntosHoy && sinDatos <= VIVO_SEG;
    const desde = e.movimiento.desde ? new Date(e.movimiento.desde) : null;
    const quietoMin = desde ? segEntre(desde, e.ahora) / 60 : sinDatos / 60;
    const app = e.appConectada;
    const late = e.latidoHaceSeg !== null && e.latidoHaceSeg !== undefined && e.latidoHaceSeg <= ATRASADO_SEG;

    // 1
    if (e.estadoUnidad === 'terminado') {
        return fin('no_aplica', 'terminado', e.finDelDia ? 'Terminó a las ' + horaBuenosAires(e.finDelDia) : 'Terminó');
    }
    // 2a, 2b, 2c
    if (e.estadoUnidad === 'sin_iniciar') {
        if (enVivo) { const n = nivelEnVivo(e); return fin(n.nivel, n.causa, n.detalle); }
        if (e.hayPuntosHoy && e.movimiento.venia === 'quieto' && app) {
            return fin('buena', 'detenido', 'Detenido hace ' + textoMinutos(quietoMin) + ' · la app está conectada');
        }
        if (e.hayPuntosHoy && e.movimiento.venia === 'quieto' && late) {
            return fin('buena', 'detenido', 'Detenido hace ' + textoMinutos(quietoMin) + ' · el celular responde');
        }
        return fin('no_aplica', 'sin_arrancar', 'Todavía no arrancó');
    }
    // 3
    if (!e.hayPuntosHoy) {
        if (e.ultimaMarca) {
            return fin('sin_senal', 'sin_gps', 'Marcó una parada hace ' + textoDuracion(segEntre(e.ultimaMarca, e.ahora))
                + ' pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería');
        }
        return fin('sin_senal', 'nunca', 'Hoy no mandó ubicación');
    }
    // Quieto y el celular late: no esta sin señal por mas que el GPS no mande puntos
    if (!enVivo && late && e.movimiento.venia === 'quieto') {
        const n = nivelEnVivo(e);
        const largo = quietoMin > DETENIDO_NORMAL_MIN;
        const nivel: NivelSenal = largo || rangoDeNivel(n.nivel) < rangoDeNivel('buena') ? 'buena' : n.nivel;
        return fin(nivel, largo ? 'detenido_largo' : 'detenido', 'Detenido hace ' + textoMinutos(quietoMin) + ' · el celular responde');
    }
    // 4
    if (e.ultimaMarca && e.ultimaSenal && segEntre(e.ultimaSenal, e.ultimaMarca) > SIN_GPS_TRAS_MARCA_MIN * 60) {
        return fin('sin_senal', 'sin_gps', 'Marcó una parada hace ' + textoDuracion(segEntre(e.ultimaMarca, e.ahora))
            + ' pero no manda ubicación desde hace ' + textoDuracion(sinDatos === Infinity ? segEntre(e.ultimaSenal, e.ahora) : sinDatos)
            + ': GPS apagado, permiso quitado o ahorro de batería');
    }
    const venia = e.movimiento.venia === null ? 'andando' : e.movimiento.venia;
    if (!enVivo && venia === 'andando') {
        // 5
        if (sinDatos > DEMORADO_SEG) {
            return fin('sin_senal', app ? 'sin_gps' : 'cortado',
                'Venía andando y hace ' + textoDuracion(sinDatos) + ' que no llega nada' + (app ? ' · la app sigue conectada' : ''));
        }
        // 6
        return fin('debil', 'demorado', 'Hace ' + textoDuracion(sinDatos) + ' que no llega un punto');
    }
    if (!enVivo && venia === 'quieto') {
        // 7
        if (quietoMin > DETENIDO_MAXIMO_MIN) {
            return fin(app ? 'debil' : 'sin_senal', 'detenido_largo', 'Detenido hace ' + textoMinutos(quietoMin) + ', sin novedades');
        }
        // 8
        if (quietoMin > DETENIDO_NORMAL_MIN) {
            return fin(app ? 'buena' : 'debil', 'detenido_largo', 'Detenido hace ' + textoMinutos(quietoMin));
        }
        // 9 (C2: parado hasta 15 min nunca baja de Buena, aunque la ultima precision sea mala)
        const n = nivelEnVivo(e);
        const piso: NivelSenal = rangoDeNivel(n.nivel) < rangoDeNivel('buena') ? 'buena' : n.nivel;
        const nivel = app ? piso : comoMuchoBuena(piso);
        let d = 'Detenido hace ' + textoMinutos(quietoMin);
        if (app) d += ' · la app está conectada';
        if (e.precisionM !== null) d += ' · precisión ' + Math.round(e.precisionM) + ' m';
        return fin(nivel, 'detenido', d);
    }
    // 10 a 12
    const n = nivelEnVivo(e);
    return fin(n.nivel, n.causa, n.detalle);
}

/** Para que la web y las pruebas comparen niveles: mas alto = mejor. */
export function rangoDeNivel(n: NivelSenal): number {
    return ORDEN_NIVEL.indexOf(n);
}

// ─────────────────────────── Socket: un punto nuevo ───────────────────────────

/** Lo que se emite por socket por cada punto nuevo. */
export function avisoDePosicion(record: any, ahora: Date): AvisoPosicion {
    const r = record || {};
    const lat = num(r.latitude), lng = num(r.longitude);
    const t = fecha(r.timestamp) || fecha(r.capturedAt) || ahora;
    const recibido = fecha(r.createdAt) || ahora;
    const acc = num(r.accuracy), spd = num(r.speed), hdg = num(r.heading);
    const v = spd !== null && spd >= 0 ? spd : null;
    const rid = num(r.routeId);
    return {
        driverId: texto(r.driverId),
        deviceId: String(r.deviceId || ''),
        routeId: rid,
        lat: lat === null ? 0 : lat,
        lng: lng === null ? 0 : lng,
        precisionM: redondo(acc),
        velocidadKmh: v === null ? null : Math.round(v * 3.6),
        rumbo: v !== null && v >= QUIETO_MS && hdg !== null && hdg >= 0 ? Math.round(hdg) % 360 : null,
        hora: t.toISOString(),
        recibido: recibido.toISOString(),
        edadSeg: edadDelPunto(ahora, t, recibido),
        mostrable: lat !== null && lng !== null && puntoMostrable({ lat, lng, acc }),
    };
}

// ─────────────────────────── Presencia de la app ───────────────────────────

export function crearPresenciaApp(): {
    entrar(driverId: string, socketId: string): boolean;
    salir(driverId: string, socketId: string): boolean;
    salirDeTodo(socketId: string): string[];
    conectados(): string[];
} {
    const porChofer = new Map<string, Set<string>>();
    const porSocket = new Map<string, Set<string>>();
    const salir = (driverId: string, socketId: string): boolean => {
        const s = porChofer.get(driverId);
        const d = porSocket.get(socketId);
        if (d) { d.delete(driverId); if (!d.size) porSocket.delete(socketId); }
        if (!s || !s.has(socketId)) return false;
        s.delete(socketId);
        if (s.size) return false;
        porChofer.delete(driverId);
        return true;
    };
    return {
        entrar(driverId: string, socketId: string): boolean {
            let s = porChofer.get(driverId);
            const nuevo = !s || !s.size;
            if (!s) { s = new Set<string>(); porChofer.set(driverId, s); }
            s.add(socketId);
            let d = porSocket.get(socketId);
            if (!d) { d = new Set<string>(); porSocket.set(socketId, d); }
            d.add(driverId);
            return nuevo;
        },
        salir,
        salirDeTodo(socketId: string): string[] {
            const d = porSocket.get(socketId);
            if (!d) return [];
            const ids: string[] = [];
            d.forEach((id) => ids.push(id));
            const quedaron: string[] = [];
            for (const id of ids) if (salir(id, socketId)) quedaron.push(id);
            porSocket.delete(socketId);
            return quedaron;
        },
        conectados(): string[] {
            const out: string[] = [];
            porChofer.forEach((s, id) => { if (s.size) out.push(id); });
            return out;
        },
    };
}

// ─────────────────────────── El armado ───────────────────────────

function numeroDeReparto(nombre: string): number {
    const m = /\d+/.exec(nombre || '');
    return m ? Number(m[0]) : Infinity;
}

function ordenRepartos(a: { reparto: string; chofer: string }, b: { reparto: string; chofer: string }): number {
    const na = numeroDeReparto(a.reparto), nb = numeroDeReparto(b.reparto);
    if (na !== nb) return na < nb ? -1 : 1;
    const c = a.reparto.localeCompare(b.reparto, 'es');
    return c !== 0 ? c : a.chofer.localeCompare(b.chofer, 'es');
}

function claveEtiqueta(s: any): string {
    return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Medidas de señal sobre los puntos recientes de un celular (todas las precisiones). */
function medidas(pts: PuntoVivo[], ahora: Date): {
    precisionM: number | null; ritmoSeg: number | null; demoraSeg: number | null; puntosUltMin: number;
} {
    const ventana = ahora.getTime() - VENTANA_MEDIDAS_SEG * 1000;
    const ult2 = pts.filter((p) => p.t.getTime() >= ventana);
    const precs: number[] = [], demoras: number[] = [], huecos: number[] = [];
    for (let i = 0; i < ult2.length; i++) {
        const p = ult2[i];
        if (p.acc !== null) precs.push(p.acc);
        demoras.push(Math.max(0, segEntre(p.t, p.recibido)));
        if (i > 0) {
            const a = ult2[i - 1];
            const dt = segEntre(a.t, p.t);
            if (dt > 0) {
                const v = p.spd !== null && p.spd >= 0 ? p.spd : distanciaMetros(a, p) / dt;
                if (v >= QUIETO_MS) huecos.push(dt);
            }
        }
    }
    const minuto = ahora.getTime() - 60000;
    return {
        precisionM: mediana(precs),
        ritmoSeg: mediana(huecos),
        demoraSeg: mediana(demoras),
        puntosUltMin: pts.filter((p) => p.t.getTime() >= minuto && p.t.getTime() <= ahora.getTime() + 60000).length,
    };
}

/** TODO el armado. Recibe lo que devolvieron las consultas y devuelve la respuesta. Sin base, sin reloj propio. */
export function armarEnVivo(entrada: {
    rutas: any[]; ultimos: any[]; recientes: any[]; sueltos: any[]; usuariosExtra: any[];
    conectados: string[];
    cortesDelDia: Record<number, { puntos: number; cortes: number; seg: number }> | null;
    gps: { intervaloMs: number; distanciaM: number };
    estados?: FilaEstadoCelular[];      // EstadoCelular de los celulares del dia
}, ahora: Date): RespuestaTorreR1 {
    const intervaloSeg = Math.max(1, Number(entrada.gps && entrada.gps.intervaloMs) || 5000) / 1000;
    const distanciaM = Number(entrada.gps && entrada.gps.distanciaM);
    const conectados = new Set<string>((entrada.conectados || []).map((x) => String(x)));

    // 1. Rutas por chofer (los viajes manuales van aparte)
    const viajesSinCelular: ViajeSinCelular[] = [];
    const tripsSueltos = new Set<number>();
    for (const t of entrada.sueltos || []) {
        if (!t || t.id === null || t.id === undefined) continue;
        const id = Number(t.id);
        if (tripsSueltos.has(id)) continue;
        tripsSueltos.add(id);
        const lr = t.linkedRoute;
        const motivo: 'manual' | 'sin_paradas' | 'sin_usuario' = t.isManual ? 'manual' : !lr ? 'sin_paradas' : 'sin_usuario';
        viajesSinCelular.push({
            tripId: id, reparto: texto(t.reparto) || texto(t.businessUnit) || 'Viaje #' + id,
            chofer: texto(t.driver), vehiculo: texto(t.vehicle), unidad: texto(t.businessUnit),
            estadoViaje: String(t.status || ''), motivo,
        });
    }
    const rutasPorChofer = new Map<string, any[]>();
    const choferes: string[] = [];
    for (const r of entrada.rutas || []) {
        if (!r || !r.driverId) continue;
        if (r.trip && r.trip.isManual) {
            const id = num(r.tripId);
            if (id !== null && !tripsSueltos.has(id)) {
                tripsSueltos.add(id);
                viajesSinCelular.push({
                    tripId: id, reparto: repartoDeRuta(r), chofer: texto(r.trip.driver), vehiculo: texto(r.trip.vehicle),
                    unidad: texto(r.trip.businessUnit), estadoViaje: String(r.trip.status || ''), motivo: 'manual',
                });
            }
            continue;
        }
        const id = String(r.driverId);
        let l = rutasPorChofer.get(id);
        if (!l) { l = []; rutasPorChofer.set(id, l); choferes.push(id); }
        l.push(r);
    }

    // 2. Etiquetas -> chofer, para los puntos que llegan sin driverId
    const porEtiqueta = new Map<string, string>();
    for (const id of choferes) {
        for (const r of rutasPorChofer.get(id) || []) {
            const d = r.driver || {};
            if (d.username) porEtiqueta.set(claveEtiqueta(d.username), id);
            if (d.fullName && !porEtiqueta.has(claveEtiqueta(d.fullName))) porEtiqueta.set(claveEtiqueta(d.fullName), id);
        }
    }

    // 3. Puntos recientes por celular y por chofer (del mas viejo al mas nuevo)
    const porCelular = new Map<string, PuntoVivo[]>();
    const celularesPorChofer = new Map<string, Set<string>>();
    for (const f of entrada.recientes || []) {
        const p = puntoDeFila(f);
        if (!p || !p.deviceId) continue;
        if (!p.driverId && p.deviceLabel) {
            const id = porEtiqueta.get(claveEtiqueta(p.deviceLabel));
            if (id) p.driverId = id;
        }
        let l = porCelular.get(p.deviceId);
        if (!l) { l = []; porCelular.set(p.deviceId, l); }
        l.push(p);
        if (p.driverId) {
            let s = celularesPorChofer.get(p.driverId);
            if (!s) { s = new Set<string>(); celularesPorChofer.set(p.driverId, s); }
            s.add(p.deviceId);
        }
    }
    porCelular.forEach((l) => l.sort((a, b) => a.t.getTime() - b.t.getTime()));
    // Un celular que cambio de dueño en la ventana: sus puntos son del chofer del punto mas nuevo
    const duenioDeCelular = new Map<string, string | null>();
    porCelular.forEach((l, dev) => {
        let d: string | null = null;
        for (let i = l.length - 1; i >= 0; i--) if (l[i].driverId) { d = l[i].driverId; break; }
        duenioDeCelular.set(dev, d);
    });

    const ultimoPorChofer = new Map<string, any>();
    for (const f of entrada.ultimos || []) if (f && f.driverId) ultimoPorChofer.set(String(f.driverId), f);

    // Estado de cada celular, por celular y por chofer
    const estadoPorCelular = new Map<string, FilaEstadoCelular>();
    const estadosPorChofer = new Map<string, FilaEstadoCelular[]>();
    for (const f of entrada.estados || []) {
        if (!f || !f.deviceId) continue;
        estadoPorCelular.set(f.deviceId, f);
        if (!f.driverId) continue;
        const l = estadosPorChofer.get(f.driverId);
        if (l) l.push(f); else estadosPorChofer.set(f.driverId, [f]);
    }

    // 4. Las unidades
    const repartos: UnidadTorre[] = [];
    for (const driverId of choferes) {
        const rutas = rutasPorChofer.get(driverId) || [];
        const viajes = ordenarViajes(rutas.map(viajeDeRuta));
        const viajeActual = elegirViajeActual(viajes);
        const actual = viajes.filter((v) => v.routeId === viajeActual)[0] || null;
        const rutaActual = rutas.filter((r) => Number(r.id) === viajeActual)[0] || rutas[0];
        const trip = (rutaActual && rutaActual.trip) || {};
        const usuario = (rutaActual && rutaActual.driver) || {};
        let estado: EstadoUnidad;
        if (actual && actual.estado === 'en_curso') estado = 'en_viaje';
        else if (viajes.length && viajes.every((v) => v.estado === 'terminado')) estado = 'terminado';
        else estado = 'sin_iniciar';

        // Celulares de este chofer
        const devs: string[] = [];
        (celularesPorChofer.get(driverId) || new Set<string>()).forEach((d) => { if (duenioDeCelular.get(d) === driverId) devs.push(d); });
        const c2 = ultimoPorChofer.get(driverId) || null;
        const p2 = c2 && c2.deviceId ? puntoDeFila(c2) : null;
        if (p2 && p2.deviceId && devs.indexOf(p2.deviceId) < 0) devs.push(p2.deviceId);
        // El celular con el punto mas nuevo (preciso primero; si no, cualquiera)
        let device: string | null = null, tDev = -Infinity;
        for (const d of devs) {
            const l = (porCelular.get(d) || []).filter((p) => puntoMostrable(p));
            const tt = l.length ? l[l.length - 1].t.getTime() : (p2 && p2.deviceId === d ? p2.t.getTime() : -Infinity);
            if (tt > tDev) { tDev = tt; device = d; }
        }
        if (!device && devs.length) {
            for (const d of devs) {
                const l = porCelular.get(d) || [];
                const tt = l.length ? l[l.length - 1].t.getTime() : -Infinity;
                if (tt > tDev) { tDev = tt; device = d; }
            }
        }
        const todos = device ? (porCelular.get(device) || []) : [];
        const mostrables = todos.filter((p) => puntoMostrable(p));
        // Ultimo punto preciso: el mas nuevo entre lo reciente y C2
        let ultP: PuntoVivo | null = mostrables.length ? mostrables[mostrables.length - 1] : null;
        let antP: PuntoVivo | null = mostrables.length > 1 ? mostrables[mostrables.length - 2] : null;
        if (p2 && puntoMostrable(p2) && (!ultP || p2.t.getTime() > ultP.t.getTime())) { antP = ultP; ultP = p2; }
        // Ultima señal de cualquier precision
        let ultimaSenal: Date | null = null, ultimaLlegada: Date | null = null, ultimaPrecision: number | null = null;
        if (c2) {
            const us = fecha(c2.ultimaSenal);
            if (us) { ultimaSenal = us; ultimaLlegada = fecha(c2.ultimaLlegada) || us; ultimaPrecision = num(c2.ultimaPrecision); }
        }
        for (const d of devs) {
            const l = porCelular.get(d) || [];
            const u = l.length ? l[l.length - 1] : null;
            if (u && (!ultimaSenal || u.t.getTime() > ultimaSenal.getTime())) { ultimaSenal = u.t; ultimaLlegada = u.recibido; ultimaPrecision = u.acc; }
        }
        if (ultP && (!ultimaSenal || ultP.t.getTime() > ultimaSenal.getTime())) { ultimaSenal = ultP.t; ultimaLlegada = ultP.recibido; ultimaPrecision = ultP.acc; }
        const hayPuntosHoy = !!ultimaSenal;
        const sinDatosSeg = ultimaSenal ? edadDelPunto(ahora, ultimaSenal, ultimaLlegada || ultimaSenal) : null;
        // El punto mas nuevo de cualquier precision (etiqueta y seguimiento cerrado)
        let masNuevo: PuntoVivo | null = todos.length ? todos[todos.length - 1] : null;
        if (p2 && (!masNuevo || p2.t.getTime() > masNuevo.t.getTime())) masNuevo = p2;

        const posicion = ultP ? posicionDe(ultP, antP, ahora) : null;
        // Si C2 es mas nuevo que lo reciente (no deberia pasar), se suma al final
        const ptsMov = mostrables.length && ultP && ultP !== mostrables[mostrables.length - 1] ? mostrables.concat([ultP]) : mostrables;
        // El estado del celular que manda los puntos. Si esta callado y el chofer
        // tiene otro con novedades mas nuevas (cambio de telefono), vale ese.
        let filaEstado: FilaEstadoCelular | null = (device && estadoPorCelular.get(device)) || null;
        let ultActividad = Math.max(ultimaSenal ? ultimaSenal.getTime() : 0, filaEstado ? actividadDeFila(filaEstado) : 0);
        if (ahora.getTime() - ultActividad > ATRASADO_SEG * 1000) {
            for (const f of estadosPorChofer.get(driverId) || []) {
                const a = actividadDeFila(f);
                if (a > ultActividad) { ultActividad = a; filaEstado = f; }
            }
        }
        const latido = latidoDeFila(filaEstado, ahora);
        const movimiento = estadoDeMovimiento(ptsMov, ultP, ahora, latido);
        const refPunto = ultP || masNuevo;
        const ultimoPunto: UltimoPunto | null = ultimaSenal
            ? { lat: refPunto ? refPunto.lat : null, lng: refPunto ? refPunto.lng : null,
                t: refPunto ? refPunto.t : ultimaSenal, haceSeg: sinDatosSeg }
            : null;
        const salud = saludDe(filaEstado, ultimoPunto, movimiento, ahora);

        // Ultima parada marcada hoy y fin del dia
        let ultimaMarca: Date | null = null, finDelDia: Date | null = null;
        for (const v of viajes) {
            for (const p of v.paradas) {
                const a = fecha(p.llegada), b = fecha(p.salida);
                if (a && (!ultimaMarca || a > ultimaMarca)) ultimaMarca = a;
                if (b && (!ultimaMarca || b > ultimaMarca)) ultimaMarca = b;
            }
            const f = fecha(v.fin);
            if (f && (!finDelDia || f > finDelDia)) finDelDia = f;
        }

        let delDia: { puntos: number; cortes: number; minSinDatos: number } | null = null;
        if (entrada.cortesDelDia) {
            const dd = { puntos: 0, cortes: 0, seg: 0 };
            for (const v of viajes) {
                if (!v.inicio) continue;
                const x = entrada.cortesDelDia[v.routeId];
                if (!x) continue;
                dd.puntos += Number(x.puntos) || 0; dd.cortes += Number(x.cortes) || 0; dd.seg += Number(x.seg) || 0;
            }
            delDia = { puntos: dd.puntos, cortes: dd.cortes, minSinDatos: Math.round(dd.seg / 60) };
        }

        const med = medidas(todos, ahora);
        const precisionM = med.precisionM !== null ? med.precisionM : ultimaPrecision;
        let demoraSeg = med.demoraSeg;
        if (demoraSeg === null && ultP) demoraSeg = Math.max(0, segEntre(ultP.t, ultP.recibido));
        const appConectada = conectados.has(driverId);
        const senal = calidadDeSenal({
            estadoUnidad: estado, ahora, hayPuntosHoy, sinDatosSeg,
            movimiento: movimientoTorre(movimiento), appConectada,
            ultimaMarca, ultimaSenal,
            precisionM, ritmoSeg: med.ritmoSeg, demoraSeg,
            puntosUltMin: med.puntosUltMin, cortes: contarCortes(todos), intervaloSeg,
            finDelDia, delDia, latidoHaceSeg: salud.latidoHaceSeg,
        });
        const situacion = situacionDe({ estado, fin: finDelDia, posicion, movimiento, viaje: actual }, ahora);

        let proxima: ProximaTorre | null = null;
        if (actual && actual.siguienteId !== null) {
            const s = actual.paradas.filter((p) => p.id === actual.siguienteId)[0];
            if (s) {
                const de = distanciaYEta(posicion, s);
                proxima = { paradaId: s.id, routeId: actual.routeId, orden: s.orden, nombre: s.nombre,
                    lat: s.lat, lng: s.lng, distanciaM: de.distanciaM, etaMin: de.etaMin };
            }
        }
        const auxiliares: string[] = [];
        for (const a of [trip.auxiliar, trip.auxiliar2, trip.auxiliar3]) { const t = texto(a); if (t) auxiliares.push(t); }
        let dePrueba = esCuentaDePrueba(usuario.username);
        for (const r of rutas) if (esCuentaDePrueba(r.driver && r.driver.username) || esCuentaDePrueba(r.trip && r.trip.driver)) dePrueba = true;
        const celularesHoy = devs.length;

        repartos.push({
            clave: 'u-' + driverId,
            driverId,
            reparto: actual ? actual.reparto : repartoDeRuta(rutaActual || { id: 0 }),
            chofer: texto(trip.driver) || texto(usuario.fullName) || texto(usuario.username) || 'Sin chofer',
            usuarioApp: texto(usuario.username) || '',
            vehiculo: texto(rutaActual && rutaActual.vehicle && rutaActual.vehicle.plate) || texto(trip.vehicle),
            unidad: texto(trip.businessUnit),
            auxiliares,
            dePrueba,
            estado,
            celular: {
                deviceId: device,
                etiqueta: masNuevo ? masNuevo.deviceLabel : null,
                appConectada,
                celularesHoy,
                seguimientoCerrado: masNuevo ? !masNuevo.activo : false,
            },
            posicion,
            movimiento: movimientoTorre(movimiento),
            situacion,
            senal,
            viajeActual,
            proxima,
            viajes,
            rastro: ralearRastro(todos),
            salud: estado === 'en_viaje' ? ajustarSinLatido(salud, senal.nivel, movimiento, ahora) : salud,
        });
    }
    repartos.sort(ordenRepartos);

    // 5. Celulares sin viaje: mandaron un punto mostrable en la ventana y su chofer no tiene ruta hoy
    const usuarios = new Map<string, any>();
    for (const u of entrada.usuariosExtra || []) if (u && u.id) usuarios.set(String(u.id), u);
    const celularesSinViaje: CelularSinViaje[] = [];
    porCelular.forEach((l, dev) => {
        const duenio = duenioDeCelular.get(dev) || null;
        if (duenio && rutasPorChofer.has(duenio)) return;
        const ms = l.filter((p) => puntoMostrable(p));
        if (!ms.length) return;
        const u = ms[ms.length - 1];
        const ant = ms.length > 1 ? ms[ms.length - 2] : null;
        const posicion = posicionDe(u, ant, ahora);
        const mov = estadoDeMovimiento(ms, u, ahora);
        let situacion: SituacionTorre;
        if (distanciaMetros(u, DEPOSITO) <= RADIO_DEPOSITO_M) situacion = { codigo: 'en_deposito', texto: 'En el depósito', paradaId: null, desde: null };
        else if (mov.estado === 'detenido') {
            const s = mov.desde ? segEntre(mov.desde, ahora) : 0;
            situacion = { codigo: 'detenido', texto: s < 60 ? 'Detenido recién' : 'Detenido hace ' + textoMinutos(s / 60), paradaId: null, desde: mov.desde ? mov.desde.toISOString() : null };
        } else situacion = { codigo: 'en_camino', texto: 'En camino', paradaId: null, desde: null };
        const usr = duenio ? usuarios.get(duenio) : null;
        const usuarioApp = usr ? texto(usr.username) : null;
        celularesSinViaje.push({
            clave: 'd-' + dev, deviceId: dev, driverId: duenio,
            etiqueta: u.deviceLabel, usuarioApp,
            dePrueba: esCuentaDePrueba(usuarioApp) || esCuentaDePrueba(u.deviceLabel),
            posicion, situacion,
        });
    });
    celularesSinViaje.sort((a, b) => String(a.etiqueta || a.deviceId).localeCompare(String(b.etiqueta || b.deviceId), 'es'));
    viajesSinCelular.sort((a, b) => ordenRepartos({ reparto: a.reparto, chofer: a.chofer || '' }, { reparto: b.reparto, chofer: b.chofer || '' }));

    // 6. Resumen (cuenta todo lo que hay en repartos[])
    const resumen = {
        repartos: repartos.length, enViaje: 0, sinIniciar: 0, terminados: 0,
        senal: { excelente: 0, buena: 0, debil: 0, sin_senal: 0, no_aplica: 0 },
        paradas: { total: 0, hechas: 0, faltan: 0 },
    };
    const frescura = { al_dia: 0, atrasado: 0, sin_datos: 0, pctAlDia: null as number | null };    // solo en viaje
    for (const u of repartos) {
        if (u.estado === 'en_viaje') frescura[u.salud.frescura]++;
        if (u.estado === 'en_viaje') resumen.enViaje++;
        else if (u.estado === 'terminado') resumen.terminados++;
        else resumen.sinIniciar++;
        resumen.senal[u.senal.nivel]++;
        for (const v of u.viajes) {
            resumen.paradas.total += v.conteo.total;
            resumen.paradas.hechas += v.conteo.hechas;
            resumen.paradas.faltan += v.conteo.faltan;
        }
    }

    if (resumen.enViaje) frescura.pctAlDia = Math.round((frescura.al_dia * 100) / resumen.enViaje);

    return {
        version: 1,
        servidorAhora: ahora.toISOString(),
        dia: diaBuenosAires(ahora),
        gps: { intervaloSeg, distanciaM: isFinite(distanciaM) ? distanciaM : 0 },
        deposito: { lat: DEPOSITO.lat, lng: DEPOSITO.lng, radioM: RADIO_DEPOSITO_M },
        reglas: {
            radioParadaM: RADIO_PARADA_M, vivoSeg: VIVO_SEG, demoradoSeg: DEMORADO_SEG,
            quietoM: QUIETO_M, saltoM: SALTO_M,
            rastroMin: RASTRO_MIN, rastroEspacioM: RASTRO_ESPACIO_M, rastroMax: RASTRO_MAX,
            alDiaSeg: AL_DIA_SEG, atrasadoSeg: ATRASADO_SEG,
        },
        resumen,
        frescura,
        repartos,
        celularesSinViaje,
        viajesSinCelular,
    };
}

// ─────────────────────────── Las consultas (Doc 01 §2.4) ───────────────────────────

/** Lee la base (solo lectura) y arma la respuesta. */
export async function consultarEnVivo(deps: {
    prisma: any;
    leerConfigGps: () => Promise<{ intervaloMs: number; distanciaM: number }>;
    cortesDeGps: (routeIds: number[]) => Promise<CortesDelDia>;
    conectados: () => string[];
}, ahora: Date): Promise<RespuestaTorreR1> {
    const prisma = deps.prisma;
    const ymd = diaBuenosAires(ahora);
    const dia = { start: new Date(ymd + 'T00:00:00.000Z'), end: new Date(ymd + 'T23:59:59.999Z') };
    const desdeJornada = new Date(ahora.getTime() - JORNADA_HORAS * 3600 * 1000);
    const desdeReciente = new Date(ahora.getTime() - RASTRO_MIN * 60 * 1000);

    const [gps, rutas, ultimos, recientes, sueltos] = await Promise.all([
        deps.leerConfigGps(),
        // C1: rutas de hoy con todo lo que cuelga
        prisma.route.findMany({
            where: { date: { gte: dia.start, lte: dia.end }, driverId: { not: null } },
            orderBy: { id: 'asc' },
            select: {
                id: true, tripId: true, status: true, driverId: true,
                actualStartTime: true, actualEndTime: true, reorderedAt: true,
                driver: { select: { id: true, username: true, fullName: true, role: true } },
                vehicle: { select: { plate: true } },
                trip: { select: {
                    id: true, reparto: true, businessUnit: true, driver: true, vehicle: true,
                    auxiliar: true, auxiliar2: true, auxiliar3: true,
                    status: true, vuelta: true, rutas: true, isManual: true } },
                stops: {
                    orderBy: { sequence: 'asc' },
                    select: {
                        id: true, sequence: true, plannedSequence: true, status: true,
                        actualArrival: true, actualDeparture: true, isReturnToBase: true, ruta: true,
                        reasonCode: true, retryCount: true, retryLog: true,
                        llegadaLat: true, llegadaLng: true,
                        client: { select: { name: true, address: true, latitude: true, longitude: true } },
                    },
                },
            },
        }),
        // C2: ultimo punto de hoy de cada chofer con ruta hoy (preciso y de cualquier precision).
        // Los choferes salen de la misma tabla Route para poder correr junto con C1.
        prisma.$queryRaw`
            SELECT c.id AS "driverId",
                   p."deviceId", p."deviceLabel", p."routeId", p.latitude, p.longitude,
                   p.accuracy, p.speed, p.heading, p.timestamp, p."createdAt", p."isActive",
                   u.timestamp AS "ultimaSenal", u."createdAt" AS "ultimaLlegada", u.accuracy AS "ultimaPrecision"
            FROM (
                SELECT DISTINCT r."driverId" AS id
                FROM "Route" r
                WHERE r."driverId" IS NOT NULL
                  AND r.date >= (${dia.start}::timestamptz AT TIME ZONE 'UTC')
                  AND r.date <= (${dia.end}::timestamptz AT TIME ZONE 'UTC')
            ) c
            LEFT JOIN LATERAL (
                SELECT x."deviceId", x."deviceLabel", x."routeId", x.latitude, x.longitude,
                       x.accuracy, x.speed, x.heading, x.timestamp, x."createdAt", x."isActive"
                FROM "DeviceLocation" x
                WHERE x."driverId" = c.id
                  AND x.timestamp >= (${desdeJornada}::timestamptz AT TIME ZONE 'UTC')
                  AND (x.accuracy IS NULL OR x.accuracy <= 50)
                ORDER BY x.timestamp DESC
                LIMIT 1
            ) p ON true
            LEFT JOIN LATERAL (
                SELECT y.timestamp, y."createdAt", y.accuracy
                FROM "DeviceLocation" y
                WHERE y."driverId" = c.id
                  AND y.timestamp >= (${desdeJornada}::timestamptz AT TIME ZONE 'UTC')
                ORDER BY y.timestamp DESC
                LIMIT 1
            ) u ON true
        `,
        // C3: lo reciente de todos los celulares
        prisma.$queryRaw`
            SELECT "deviceId", "deviceLabel", "driverId", "routeId", latitude, longitude,
                   accuracy, speed, heading, timestamp, "createdAt", "isActive"
            FROM "DeviceLocation"
            WHERE timestamp >= (${desdeReciente}::timestamptz AT TIME ZONE 'UTC')
            ORDER BY timestamp DESC
            LIMIT 20000
        `,
        // C4: viajes de hoy que no van a ningun celular
        prisma.trip.findMany({
            where: { date: { gte: dia.start, lte: dia.end },
                     OR: [{ isManual: true }, { linkedRoute: null }, { linkedRoute: { driverId: null } }] },
            select: { id: true, reparto: true, driver: true, vehicle: true, businessUnit: true,
                      status: true, isManual: true, linkedRoute: { select: { id: true, driverId: true } } },
        }),
    ]);

    const rutasL: any[] = Array.isArray(rutas) ? rutas : [];
    const recientesL: any[] = Array.isArray(recientes) ? recientes : [];
    const conRuta = new Set<string>();
    for (const r of rutasL) if (r && r.driverId) conRuta.add(String(r.driverId));
    const extra: string[] = [];
    for (const f of recientesL) {
        const id = f && f.driverId ? String(f.driverId) : '';
        if (id && !conRuta.has(id) && extra.indexOf(id) < 0) extra.push(id);
    }
    const idsCortes: number[] = [];
    for (const r of rutasL) if (r && r.actualStartTime && r.driverId) idsCortes.push(Number(r.id));

    // Los celulares del dia de los choferes con ruta (y los que esos choferes tengan a su nombre)
    const celulares = new Set<string>();
    for (const f of (Array.isArray(ultimos) ? ultimos : []) as any[]) if (f && f.deviceId) celulares.add(String(f.deviceId));
    for (const f of recientesL) if (f && f.deviceId) celulares.add(String(f.deviceId));

    const [usuariosExtra, cortesDelDia, estados] = await Promise.all([
        extra.length
            ? prisma.user.findMany({ where: { id: { in: extra } }, select: { id: true, username: true, fullName: true } })
            : Promise.resolve([]),
        CON_CORTES_DEL_DIA
            ? (idsCortes.length ? deps.cortesDeGps(idsCortes) : Promise.resolve({} as CortesDelDia))
                .then((x) => x || {}, () => null)
            : Promise.resolve(null),
        // Si falla (o la tabla todavia no esta) la Torre sale igual, sin el estado
        leerEstados(prisma, Array.from(celulares), Array.from(conRuta)),
    ]);

    return armarEnVivo({
        rutas: rutasL,
        ultimos: Array.isArray(ultimos) ? ultimos : [],
        recientes: recientesL,
        sueltos: Array.isArray(sueltos) ? sueltos : [],
        usuariosExtra: Array.isArray(usuariosExtra) ? usuariosExtra : [],
        conectados: deps.conectados(),
        cortesDelDia,
        gps: { intervaloMs: Number(gps && gps.intervaloMs) || 5000, distanciaM: Number(gps && gps.distanciaM) || 0 },
        estados,
    }, ahora);
}

// ─────────────────────────── Registro: ruta + sockets ───────────────────────────

function esRolDeLaApp(rol: any): boolean {
    return ROLES_DE_LA_APP.indexOf(String(rol || '').trim().toUpperCase()) >= 0;
}

/** Corta a las cuentas de la app (va despues de requireAuth). */
function soloOficina(req: any, res: any, next: any): any {
    const rol = req && req.user ? req.user.role : '';
    if (esRolDeLaApp(rol)) return res.status(403).json({ error: 'Tu usuario no puede ver la Torre de Control.' });
    return next();
}

export function registrarRutasTorre(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    io: any;
    leerConfigGps: () => Promise<{ intervaloMs: number; distanciaM: number }>;
    cortesDeGps: (routeIds: number[]) => Promise<Record<number, { puntos: number; cortes: number; seg: number }>>;
    verificarToken: (token: string) => Promise<{ userId: string; role: string } | null>;
}): { leerTorre: LeerTorre } {
    const presencia = crearPresenciaApp();

    // Guardado de 2 s y un solo armado a la vez
    let guardado: { hecho: number; datos: RespuestaTorreR1 } | null = null;
    let enCurso: Promise<RespuestaTorreR1> | null = null;
    const obtener = (maxEdadMs: number): Promise<RespuestaTorreR1> => {
        if (guardado && Date.now() - guardado.hecho <= maxEdadMs) return Promise.resolve(guardado.datos);
        if (enCurso) return enCurso;
        const inicio = Date.now();
        const p = consultarEnVivo({
            prisma: deps.prisma,
            leerConfigGps: deps.leerConfigGps,
            cortesDeGps: deps.cortesDeGps,
            conectados: () => presencia.conectados(),
        }, new Date(inicio)).then((datos) => {
            guardado = { hecho: inicio, datos };
            return datos;
        });
        enCurso = p;
        const soltar = () => { if (enCurso === p) enCurso = null; };
        p.then(soltar, soltar);
        return p;
    };

    app.get('/api/v1/torre/en-vivo', deps.requireAuth, soloOficina, async (req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        const fresco = req && req.query && String(req.query.fresco || '') === '1';
        try {
            const datos = await obtener(fresco ? GUARDADO_FRESCO_MS : GUARDADO_MS);
            res.json(datos);
        } catch (e: any) {
            // Sin datos personales: solo el tipo de error
            console.error('[torre] en-vivo: no se pudo armar la flota (' + String((e && (e.code || e.name)) || 'error') + ')');
            res.status(500).json({ error: 'No se pudo armar la flota.' });
        }
    });

    /** Para otros modulos (alertas, reparto): la misma Torre ya armada, con su guardado de 2 s. */
    const leerTorre: LeerTorre = () => obtener(GUARDADO_MS);

    if (!deps.io || typeof deps.io.on !== 'function') return { leerTorre };
    const avisarApp = (driverId: string, conectada: boolean) => {
        const aviso: AvisoApp = { driverId, conectada, en: new Date().toISOString() };
        deps.io.to('torre3d').emit('torre:app', aviso);
    };
    deps.io.on('connection', (socket: any) => {
        socket.on('torre:mirar', async (d: any) => {
            if (!d || typeof d !== 'object' || Array.isArray(d)) return;
            if (d.ver === true) {
                const token = typeof d.token === 'string' ? d.token.trim() : '';
                let quien: { userId: string; role: string } | null = null;
                if (token) {
                    try { quien = await deps.verificarToken(token); } catch (e) { quien = null; }
                }
                if (!quien) { socket.emit('torre:rechazo', { motivo: 'sin_sesion' }); return; }
                if (esRolDeLaApp(quien.role)) { socket.emit('torre:rechazo', { motivo: 'sin_permiso' }); return; }
                socket.join('torre3d');
                socket.leave('torre');
                socket.emit('torre:ok', { en: new Date().toISOString() });
            } else if (d.ver === false) {
                socket.leave('torre3d');
                socket.join('torre');
            }
        });
        socket.on('join:driver', (driverId: unknown) => {
            if (typeof driverId !== 'string' || !driverId.trim()) return;
            const id = driverId.trim();
            if (presencia.entrar(id, socket.id)) avisarApp(id, true);
        });
        socket.on('leave:driver', (driverId: unknown) => {
            if (typeof driverId !== 'string' || !driverId.trim()) return;
            const id = driverId.trim();
            if (presencia.salir(id, socket.id)) avisarApp(id, false);
        });
        socket.on('disconnect', () => {
            for (const id of presencia.salirDeTodo(socket.id)) avisarApp(id, false);
        });
    });
    return { leerTorre };
}
