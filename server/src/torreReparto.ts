/* ============================================================================
 * TORRE DE CONTROL: LA VISTA DEDICADA DE UN REPARTO
 * ============================================================================
 * GET /api/v1/torre/reparto/:driverId?fecha=AAAA-MM-DD
 * El dia entero de un chofer: por donde anduvo, donde falto GPS, a que hora
 * llego y salio de cada parada, y una linea de tiempo con frases listas.
 *
 * Contrato: src/contratosTorre.ts, seccion 4 (RespuestaReparto).
 *
 * - Funciones puras (se prueban sin base: scripts/probar_torre_reparto.ts).
 * - Solo lee. La base llega por `deps.prisma`.
 * - Un hueco es falta de GPS ANDANDO: mas de 30 s entre dos puntos y mas de
 *   150 m entre ellos. Si no se movio, estaba detenido y el tramo sigue.
 * - El recorrido va desde que arranca el primer viaje hasta que cierra el
 *   ultimo: lo que hace el chofer despues de terminar no se muestra.
 * ========================================================================= */

import { distanciaMetros, limpiarLote } from './gpsLotes';
import { calidadDelDia, marcasDeParadas, ventanasDelDia } from './calidadGps';
import { DEPOSITO, RADIO_DEPOSITO_M, ultimaVezEnElDeposito } from './salidaReal';
import { diaBuenosAires } from './guardasDeViaje';
import { mapaUnidadPorRuta, unidadDeParada, unidadesDeTexto, SIN_UNIDAD } from './unidadesDelViaje';
import {
    PuntoVivo, ViajeTorre, EstadoUnidad,
    puntoDeFila, puntoMostrable, viajeDeRuta, ordenarViajes, elegirViajeActual,
    textoDistancia, textoMinutos, textoDeMotivo, horaBuenosAires,
    ANDANDO_MS, DETENIDO_NORMAL_MIN, FACTOR_CALLES, JORNADA_HORAS, QUIETO_M, RADIO_PARADA_M,
    ROLES_DE_LA_APP, VELOCIDAD_CIUDAD_KMH,
} from './torreEnVivo';
import {
    CORTE_LARGO_SEG, HUECO_ANDANDO_M, HUECO_SEG,
    EventoReparto, LeerTorre, ParadaReparto, PuntoRecorrido, RespuestaReparto, TramoRecorrido, UnidadTorreR1,
} from './contratosTorre';

// ─────────────────────────── Constantes ───────────────────────────

export const MAX_PUNTOS_RECORRIDO = 1500;
/** Al ralear, ningun punto sacado queda mas lejos que esto de donde se lo dibuja. */
export const TOLERANCIA_RALEO_M = 6;
/** Sin velocidad del GPS, para decir que andaba hace falta mas que un temblor. */
const ANDANDO_SIN_VELOCIDAD_MS = 3;
/** Quieto = no salirse de este radio. */
export const RADIO_QUIETO_M = 75;
/** Minutos por parada cuando todavia no hizo ninguna que sirva de medida. */
export const PARADA_POR_DEFECTO_MIN = 10;
/** Una parada de mas que esto no sirve para el promedio (se olvido de cerrarla). */
const PARADA_MAXIMA_MIN = 90;
/** Un viaje que cruza la medianoche: cuanto se lee de mas para cada lado. */
const MARGEN_MEDIANOCHE_MS = 6 * 3600 * 1000;
const DIA_MS = 24 * 3600 * 1000;
const GUARDADO_REPARTO_MS = 4000;

// ─────────────────────────── Ayudas chicas ───────────────────────────

function ms(v: any): number | null {
    if (v === null || v === undefined || v === '') return null;
    const t = (v instanceof Date ? v : new Date(v)).getTime();
    return isNaN(t) ? null : t;
}

function limpio(v: any): string | null {
    const s = String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim();
    return s ? s : null;
}

function segundos(a: PuntoVivo, b: PuntoVivo): number {
    return (b.t.getTime() - a.t.getTime()) / 1000;
}

/** true si es una fecha AAAA-MM-DD que existe (2026-02-30 no). */
export function fechaValida(ymd: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false;
    const d = new Date(ymd + 'T00:00:00.000Z');
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

/** De las 0 a las 24 de Buenos Aires (UTC-3). */
export function limitesDelDia(ymd: string): { desde: number; hasta: number } {
    const desde = new Date(ymd + 'T03:00:00.000Z').getTime();
    return { desde, hasta: desde + DIA_MS };
}

// ─────────────────────────── Puntos: limpiar y ralear ───────────────────────────

/** Falta de GPS andando entre dos puntos seguidos. */
function esHueco(a: PuntoVivo, b: PuntoVivo): boolean {
    return segundos(a, b) > HUECO_SEG && distanciaMetros(a, b) > HUECO_ANDANDO_M;
}

/** Los puntos de un celular en orden, sin imprecisos, repetidos ni rebotes. */
function limpiarCelular(puntos: PuntoVivo[]): PuntoVivo[] {
    const ps = puntos.filter((p) => puntoMostrable(p)).sort((a, b) => a.t.getTime() - b.t.getTime());
    if (!ps.length) return [];
    const base = ps[0];
    // limpiarLote mira 48 h para atras: la "hora del servidor" es la del ultimo punto
    return limpiarLote(ps, null, ps[ps.length - 1].t).buenos.map((b) => ({
        deviceId: base.deviceId, deviceLabel: base.deviceLabel, driverId: base.driverId, routeId: null,
        lat: b.lat, lng: b.lng, acc: b.acc, spd: b.spd, hdg: b.hdg, t: b.t, recibido: b.t, activo: true,
    }));
}

/**
 * Los puntos del dia listos para dibujar. Con dos celulares del mismo chofer
 * manda el que tiene mas puntos; el otro solo tapa los huecos (mezclarlos
 * daria un zigzag entre los dos).
 */
export function limpiarPuntos(puntos: PuntoVivo[]): PuntoVivo[] {
    const porCelular = new Map<string, PuntoVivo[]>();
    for (const p of puntos) {
        const l = porCelular.get(p.deviceId);
        if (l) l.push(p); else porCelular.set(p.deviceId, [p]);
    }
    const listas: PuntoVivo[][] = [];
    porCelular.forEach((l) => { const x = limpiarCelular(l); if (x.length) listas.push(x); });
    listas.sort((a, b) => b.length - a.length);
    let out: PuntoVivo[] = listas.length ? listas[0] : [];
    for (let k = 1; k < listas.length; k++) {
        const otra = listas[k];
        const primero = out[0].t.getTime(), ultimo = out[out.length - 1].t.getTime();
        const junto: PuntoVivo[] = otra.filter((p) => p.t.getTime() < primero);
        let j = 0;
        for (let i = 0; i < out.length; i++) {
            junto.push(out[i]);
            if (i + 1 >= out.length || !esHueco(out[i], out[i + 1])) continue;
            const a = out[i].t.getTime(), b = out[i + 1].t.getTime();
            while (j < otra.length && otra[j].t.getTime() <= a) j++;
            while (j < otra.length && otra[j].t.getTime() < b) { junto.push(otra[j]); j++; }
        }
        for (const p of otra) if (p.t.getTime() > ultimo) junto.push(p);
        out = junto;
    }
    return out;
}

/**
 * Saca los puntos que no hacen falta (Douglas-Peucker con la hora): uno se va
 * solo si, a esa hora, el camion dibujado queda a menos de `tolerancia` metros
 * de donde estaba. Asi no se pierden las esquinas ni los ratos quieto.
 */
export function ralearConHora(ps: PuntoVivo[], tolerancia: number): PuntoVivo[] {
    if (ps.length <= 2) return ps.slice();
    const queda: boolean[] = ps.map(() => false);
    queda[0] = queda[ps.length - 1] = true;
    const pila: [number, number][] = [[0, ps.length - 1]];
    const mLat = 111320, mLng = 111320 * Math.cos(ps[0].lat * Math.PI / 180);
    while (pila.length) {
        const [i, f] = pila.pop() as [number, number];
        const a = ps[i], b = ps[f], ta = a.t.getTime(), dt = b.t.getTime() - ta;
        let peor = -1, dPeor = tolerancia;
        for (let k = i + 1; k < f; k++) {
            const r = dt > 0 ? (ps[k].t.getTime() - ta) / dt : 0;
            const y = (ps[k].lat - (a.lat + (b.lat - a.lat) * r)) * mLat;
            const x = (ps[k].lng - (a.lng + (b.lng - a.lng) * r)) * mLng;
            const d = Math.sqrt(x * x + y * y);
            if (d > dPeor) { peor = k; dPeor = d; }
        }
        if (peor >= 0) { queda[peor] = true; pila.push([i, peor], [peor, f]); }
    }
    return ps.filter((_, k) => queda[k]);
}

function kmhDe(p: PuntoVivo): number | null {
    return p.spd !== null && p.spd >= 0 ? Math.round(p.spd * 3.6) : null;
}

function aPunto(p: PuntoVivo): PuntoRecorrido {
    return [p.lat, p.lng, p.t.getTime(), kmhDe(p)];
}

// ─────────────────────────── Recorrido ───────────────────────────

/** "Sin GPS 12 min (3,4 km)". */
export function textoHueco(seg: number, metros: number): string {
    return 'Sin GPS ' + (seg < 60 ? Math.round(seg) + ' s' : textoMinutos(seg / 60)) + ' (' + textoDistancia(metros) + ')';
}

/** Tramos con GPS y huecos, en orden. `puntos` ya limpios y en orden de hora. */
export function armarRecorrido(puntos: PuntoVivo[], maximo: number = MAX_PUNTOS_RECORRIDO): TramoRecorrido[] {
    if (!puntos.length) return [];
    const grupos: PuntoVivo[][] = [[puntos[0]]];
    for (let i = 1; i < puntos.length; i++) {
        if (esHueco(puntos[i - 1], puntos[i])) grupos.push([puntos[i]]);
        else grupos[grupos.length - 1].push(puntos[i]);
    }
    // Se sube la tolerancia hasta entrar en el maximo (los huecos llevan 2 puntos cada uno)
    const lugar = Math.max(0, maximo - 2 * (grupos.length - 1));
    let raleados = grupos;
    for (let tol = TOLERANCIA_RALEO_M, vuelta = 0; vuelta < 20; tol *= 1.5, vuelta++) {
        raleados = raleados.map((g) => ralearConHora(g, tol));
        if (raleados.reduce((n, g) => n + g.length, 0) <= lugar) break;
    }
    const out: TramoRecorrido[] = [];
    grupos.forEach((g, i) => {
        if (i > 0) {
            const a = grupos[i - 1][grupos[i - 1].length - 1], b = g[0];
            const seg = segundos(a, b), m = distanciaMetros(a, b);
            out.push({
                tipo: 'hueco', desde: a.t.toISOString(), hasta: b.t.toISOString(),
                puntos: [aPunto(a), aPunto(b)],
                minutos: Math.round(seg / 6) / 10, metros: Math.round(m), texto: textoHueco(seg, m),
            });
        }
        // Un punto suelto entre dos huecos ya esta en la punta de los huecos
        if (g.length < 2 && grupos.length > 1) return;
        out.push({
            tipo: 'gps', desde: g[0].t.toISOString(), hasta: g[g.length - 1].t.toISOString(),
            puntos: raleados[i].map(aPunto),
        });
    });
    return out;
}

export interface MedidasRecorrido {
    metros: number; segAndando: number; segDetenido: number; segSinGps: number;
    cortes: number; pctConGps: number | null; velocidadMaxKmh: number | null;
}

/** Km, tiempos y velocidad. Sobre los puntos limpios, SIN ralear. */
export function medirRecorrido(puntos: PuntoVivo[]): MedidasRecorrido {
    const m: MedidasRecorrido = { metros: 0, segAndando: 0, segDetenido: 0, segSinGps: 0, cortes: 0, pctConGps: null, velocidadMaxKmh: null };
    if (!puntos.length) return m;
    let ancla = puntos[0];      // parado, el GPS tiembla: solo suma km cuando se alejo de verdad
    let suelta: number | null = kmhDe(puntos[0]);
    for (let i = 1; i < puntos.length; i++) {
        const a = puntos[i - 1], b = puntos[i];
        const seg = segundos(a, b), d = distanciaMetros(a, b);
        const va = kmhDe(a), vb = kmhDe(b);
        if (vb !== null && (suelta === null || vb > suelta)) suelta = vb;
        if (esHueco(a, b)) {
            m.metros += distanciaMetros(ancla, a) + d;
            ancla = b;
            m.segSinGps += seg;
            if (seg > CORTE_LARGO_SEG) m.cortes++;
            continue;
        }
        const desdeAncla = distanciaMetros(ancla, b);
        if (desdeAncla >= QUIETO_M) { m.metros += desdeAncla; ancla = b; }
        const andaba = Math.max(a.spd || 0, b.spd || 0) >= ANDANDO_MS || (seg > 0 && d / seg >= ANDANDO_SIN_VELOCIDAD_MS);
        if (seg <= HUECO_SEG && andaba) m.segAndando += seg; else m.segDetenido += seg;
        // La maxima vale si la sostienen dos puntos seguidos (un pico solo es un error del GPS)
        if (seg <= HUECO_SEG && va !== null && vb !== null) {
            const v = Math.min(va, vb);
            if (m.velocidadMaxKmh === null || v > m.velocidadMaxKmh) m.velocidadMaxKmh = v;
        }
    }
    if (m.velocidadMaxKmh === null) m.velocidadMaxKmh = suelta;
    // Se movio y el celular siempre dijo 0: no mide la velocidad
    if (m.velocidadMaxKmh === 0 && m.metros > 1000) m.velocidadMaxKmh = null;
    const andado = m.segAndando + m.segSinGps;
    if (andado > 0) m.pctConGps = Math.round((m.segAndando / andado) * 1000) / 10;   // un decimal, como calidadGps.ts
    return m;
}

/** Ratos quieto de mas de `minimoMin`, esten donde esten. */
export function ratosQuieto(puntos: PuntoVivo[], minimoMin: number = DETENIDO_NORMAL_MIN): { desde: number; hasta: number; lat: number; lng: number }[] {
    // Un punto cada 10 s alcanza y evita comparar miles contra miles
    const ps: PuntoVivo[] = [];
    for (const p of puntos) if (!ps.length || segundos(ps[ps.length - 1], p) >= 10) ps.push(p);
    const ult = puntos[puntos.length - 1];
    if (ps.length && ps[ps.length - 1] !== ult) ps.push(ult);
    const out: { desde: number; hasta: number; lat: number; lng: number }[] = [];
    let i = 0;
    while (i < ps.length) {
        let j = i;
        while (j + 1 < ps.length && distanciaMetros(ps[i], ps[j + 1]) <= RADIO_QUIETO_M) j++;
        if (segundos(ps[i], ps[j]) > minimoMin * 60) {
            out.push({ desde: ps[i].t.getTime(), hasta: ps[j].t.getTime(), lat: ps[i].lat, lng: ps[i].lng });
            i = j + 1;
        } else i++;
    }
    return out;
}

// ─────────────────────────── Paradas ───────────────────────────

/** Todas las paradas del dia, viaje por viaje y en el orden real. Sin horas estimadas. */
export function armarParadas(viajes: ViajeTorre[], unidadPorRuta: Map<string, string>, ahora: Date, esHoy: boolean): ParadaReparto[] {
    const out: ParadaReparto[] = [];
    for (const v of viajes) {
        const unidades = unidadesDeTexto(v.unidad);
        for (const p of v.paradas) {
            const a = ms(p.llegada), b = ms(p.salida);
            const hasta = b !== null ? b : (esHoy && p.estado === 'en_parada' ? ahora.getTime() : null);
            const u = p.esDeposito ? SIN_UNIDAD : unidadDeParada({ sequence: p.orden, ruta: p.ruta }, unidadPorRuta, unidades);
            out.push({
                id: p.id, routeId: v.routeId, orden: p.orden, ordenPlan: p.ordenPlan,
                nombre: p.nombre, direccion: p.direccion, lat: p.lat, lng: p.lng,
                estado: p.estado, llegada: p.llegada, salida: p.salida,
                minutosEnParada: a !== null && hasta !== null && hasta >= a ? Math.round((hasta - a) / 60000) : null,
                esDeposito: p.esDeposito, ruta: p.ruta, unidad: u === SIN_UNIDAD ? null : u,
                marcadaLejos: p.marcadaLejos, etaMin: null, etaHora: null,
            });
        }
    }
    return out;
}

/** Cuanto tarda este chofer en cada parada, con las que ya cerro. */
export function minutosPorParada(paradas: ParadaReparto[]): number {
    const xs: number[] = [];
    for (const p of paradas) {
        if (p.esDeposito || p.salida === null || p.minutosEnParada === null) continue;
        if (p.minutosEnParada >= 1 && p.minutosEnParada <= PARADA_MAXIMA_MIN) xs.push(p.minutosEnParada);
    }
    return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : PARADA_POR_DEFECTO_MIN;
}

/**
 * Les pone la hora estimada a las pendientes del viaje en curso: de donde esta
 * el camion a la primera, de esa a la que sigue, y asi, sumando lo que tarda en
 * cada una. Mismo criterio que la Torre (linea recta por FACTOR_CALLES a
 * VELOCIDAD_CIUDAD_KMH).
 */
export function ponerEstimadas(paradas: ParadaReparto[], routeId: number, desde: { lat: number; lng: number } | null, ahora: Date): void {
    const delViaje = paradas.filter((p) => p.routeId === routeId);
    const porParada = minutosPorParada(paradas);
    let pos = desde;
    let min = 0;                // minutos desde ahora
    for (const p of delViaje) {
        if (p.estado !== 'en_parada' || p.esDeposito) continue;
        if (p.lat !== null && p.lng !== null) pos = { lat: p.lat, lng: p.lng };
        min = Math.max(min, porParada - (p.minutosEnParada || 0));
    }
    if (!pos) return;
    for (const p of delViaje) {
        if (p.estado !== 'pendiente' && p.estado !== 'pospuesta') continue;
        const lugar = p.lat !== null && p.lng !== null ? { lat: p.lat, lng: p.lng } : (p.esDeposito ? DEPOSITO : null);
        if (lugar) {
            min += (distanciaMetros(pos, lugar) * FACTOR_CALLES) / (VELOCIDAD_CIUDAD_KMH / 3.6) / 60;
            pos = lugar;
            p.etaMin = Math.max(1, Math.round(min));
            p.etaHora = horaBuenosAires(new Date(ahora.getTime() + p.etaMin * 60000));
        }
        min += porParada;       // sin ubicar no se puede estimar, pero igual lleva su tiempo
    }
}

// ─────────────────────────── Desde cuando y hasta cuando ───────────────────────────

/** De que hora a que hora trabajo, segun lo marcado. null = no se sabe. */
export function jornadaMarcada(viajes: ViajeTorre[], puntos: PuntoVivo[], esHoy: boolean): { desde: number | null; hasta: number | null } {
    let inicio: number | null = null, primeraLlegada: number | null = null, ultimo: number | null = null, hayFin = false;
    for (const v of viajes) {
        const i = ms(v.inicio), f = ms(v.fin);
        if (i !== null && (inicio === null || i < inicio)) inicio = i;
        if (f !== null) { hayFin = true; if (ultimo === null || f > ultimo) ultimo = f; }
        for (const p of v.paradas) {
            const a = ms(p.llegada), b = ms(p.salida);
            if (a !== null && (primeraLlegada === null || a < primeraLlegada)) primeraLlegada = a;
            for (const x of [a, b]) if (x !== null && (ultimo === null || x > ultimo)) ultimo = x;
        }
    }
    let desde = inicio;
    if (primeraLlegada !== null && (inicio === null || primeraLlegada < inicio)) {
        // No ficho (o ficho tarde): la salida es la ultima vez que estuvo en el deposito
        desde = ultimaVezEnElDeposito(puntos.map((p) => ({ lat: p.lat, lng: p.lng, t: p.t.getTime() })), primeraLlegada);
        if (desde === null && inicio !== null) desde = primeraLlegada;
    }
    // Hoy, mientras quede un viaje por hacer, el dia sigue
    const cerrado = hayFin && viajes.every((v) => v.estado === 'terminado' || (!esHoy && v.estado === 'sin_iniciar'));
    let hasta = cerrado ? ultimo : null;
    // Un viaje cerrado dias despues no dura dias
    if (desde !== null && hasta !== null) hasta = Math.min(hasta, desde + JORNADA_HORAS * 3600 * 1000);
    return { desde, hasta };
}

// ─────────────────────────── Eventos ───────────────────────────

const ORDEN_EVENTO: { [tipo: string]: number } = {
    inicio: 0, vuelve_gps: 1, llegada: 2, detenido: 3, pospuesta: 4, no_entrega: 5, entrega: 6, cambio_oficina: 7, corte_gps: 8, fin: 9,
};

/** La linea de tiempo del dia. `rutas`: las filas crudas (de ahi sale la bitacora de las pospuestas). */
export function armarEventos(e: {
    rutas: any[]; viajes: ViajeTorre[]; paradas: ParadaReparto[]; recorrido: TramoRecorrido[]; puntos: PuntoVivo[];
}): EventoReparto[] {
    const out: EventoReparto[] = [];
    const poner = (t: string | null, tipo: EventoReparto['tipo'], texto: string, paradaId: number | null = null) => {
        if (t) out.push({ t, tipo, texto, paradaId });
    };
    const bitacoras = new Map<number, any[]>();
    for (const r of e.rutas) for (const s of (r && Array.isArray(r.stops) ? r.stops : [])) {
        if (Array.isArray(s.retryLog)) bitacoras.set(Number(s.id), s.retryLog);
    }
    for (const v of e.viajes) {
        poner(v.inicio, 'inicio', 'Arrancó ' + v.reparto);
        for (const p of v.paradas) {
            if (p.esDeposito) { poner(p.llegada || p.salida, 'llegada', 'Volvió al depósito', p.id); continue; }
            poner(p.llegada, 'llegada', 'Llegó a ' + p.nombre, p.id);
            for (const x of bitacoras.get(p.id) || []) {
                const t = x && typeof x === 'object' ? ms(x.at) : null;
                if (t !== null) poner(new Date(t).toISOString(), 'pospuesta', 'Dejó para más tarde ' + p.nombre + ': ' + textoDeMotivo(x.reason).toLowerCase(), p.id);
            }
            const t = p.salida || p.llegada;
            if (p.estado === 'entregada') poner(t, 'entrega', 'Entregó en ' + p.nombre, p.id);
            else if (p.estado === 'no_entregada') poner(t, 'no_entrega', 'No entregó en ' + p.nombre + ': ' + (p.motivo || textoDeMotivo(null)).toLowerCase(), p.id);
        }
        poner(v.fin, 'fin', 'Terminó ' + v.reparto);
    }
    for (const h of e.recorrido) {
        if (h.tipo !== 'hueco') continue;
        const seg = ((ms(h.hasta) as number) - (ms(h.desde) as number)) / 1000;
        if (seg <= CORTE_LARGO_SEG) continue;
        poner(h.desde, 'corte_gps', 'Se cortó el GPS: ' + textoMinutos(seg / 60) + ' sin datos (' + textoDistancia(h.metros || 0) + ')');
        poner(h.hasta, 'vuelve_gps', 'Volvió el GPS');
    }
    for (const q of ratosQuieto(e.puntos)) {
        if (distanciaMetros(q, DEPOSITO) <= RADIO_DEPOSITO_M) continue;
        const enParada = e.paradas.some((p) => {
            if (p.lat !== null && p.lng !== null && distanciaMetros(q, { lat: p.lat, lng: p.lng }) <= RADIO_PARADA_M) return true;
            // Mal ubicada en el mapa: si la marco mientras estaba quieto ahi, es la parada
            const a = ms(p.llegada);
            const b = ms(p.salida);
            return (a !== null && a >= q.desde && a <= q.hasta) || (b !== null && b >= q.desde && b <= q.hasta)
                || (a !== null && b !== null && a <= q.desde && b >= q.hasta);
        });
        if (enParada) continue;
        poner(new Date(q.desde).toISOString(), 'detenido', 'Estuvo detenido ' + textoMinutos((q.hasta - q.desde) / 60000) + ' fuera de una parada');
    }
    return out.sort((a, b) => (a.t !== b.t ? (a.t < b.t ? -1 : 1) : ORDEN_EVENTO[a.tipo] - ORDEN_EVENTO[b.tipo]));
}

// ─────────────────────────── TODO el armado ───────────────────────────

/** De las filas a la respuesta. Sin base y sin reloj propio. null = ese dia no tiene viaje. */
export function armarReparto(entrada: {
    driverId: string; dia: string; rutas: any[]; puntos: any[];
    unidadPorRuta: Map<string, string>; enVivo: UnidadTorreR1 | null;
}, ahora: Date): RespuestaReparto | null {
    // Los viajes manuales no van a ningun celular (igual que en la Torre)
    const rutas = entrada.rutas.filter((r) => r && !(r.trip && r.trip.isManual));
    if (!rutas.length) return null;
    const esHoy = entrada.dia === diaBuenosAires(ahora);
    const viajes = ordenarViajes(rutas.map(viajeDeRuta));
    const actualId = elegirViajeActual(viajes);
    const actual = viajes.filter((v) => v.routeId === actualId)[0] || viajes[0];
    const rutaActual = rutas.filter((r) => Number(r.id) === actual.routeId)[0] || rutas[0];
    const trip = rutaActual.trip || {}, usuario = rutaActual.driver || {};
    const estado: EstadoUnidad = actual.estado === 'en_curso' ? 'en_viaje'
        : viajes.every((v) => v.estado === 'terminado') ? 'terminado' : 'sin_iniciar';

    // 1. Puntos limpios, solo los de la jornada
    const vivos: PuntoVivo[] = [];
    for (const f of entrada.puntos) { const p = puntoDeFila(f); if (p) vivos.push(p); }
    const todos = limpiarPuntos(vivos);
    const j = jornadaMarcada(viajes, todos, esHoy);
    const puntos = todos.filter((p) => (j.desde === null || p.t.getTime() >= j.desde) && (j.hasta === null || p.t.getTime() <= j.hasta));

    // 2. Recorrido, paradas y medidas
    const recorrido = armarRecorrido(puntos);
    const m = medirRecorrido(puntos);
    const paradas = armarParadas(viajes, entrada.unidadPorRuta, ahora, esHoy);
    const enVivo = esHoy ? entrada.enVivo : null;
    if (esHoy && actual.estado === 'en_curso') {
        // Donde esta: el ultimo punto, o la ultima parada que cerro si es mas nueva
        const ult = puntos.length ? puntos[puntos.length - 1] : null;
        let donde: { lat: number; lng: number } | null = ult, cuando = ult ? ult.t.getTime() : -Infinity;
        if (enVivo && enVivo.posicion) {
            const t = ms(enVivo.posicion.hora);
            if (t !== null && t > cuando) { donde = enVivo.posicion; cuando = t; }
        }
        for (const p of paradas) {
            const t = ms(p.salida);
            if (t !== null && t > cuando && p.lat !== null && p.lng !== null) { donde = { lat: p.lat, lng: p.lng }; cuando = t; }
        }
        ponerEstimadas(paradas, actual.routeId, donde, ahora);
    }

    // 3. Cuanto duro
    let desde = j.desde, hasta = j.hasta;
    if (desde === null && puntos.length) desde = puntos[0].t.getTime();
    if (hasta === null) {
        if (esHoy && estado !== 'terminado') hasta = ahora.getTime();
        else {
            hasta = puntos.length ? puntos[puntos.length - 1].t.getTime() : null;
            for (const p of paradas) for (const x of [ms(p.llegada), ms(p.salida)]) if (x !== null && (hasta === null || x > hasta)) hasta = x;
        }
    }
    // El % con GPS, los minutos sin GPS y los cortes salen de la misma cuenta que la
    // pestaña Celulares, el mail y el Excel: el mismo dia no puede dar dos numeros.
    const ventanas = ventanasDelDia(rutas.map((r) => {
        const i = ms(r.actualStartTime), f = ms(r.actualEndTime);
        return { ini: i === null ? null : new Date(i), fin: f === null ? null : new Date(f) };
    }), entrada.dia, ahora);
    const lim = limitesDelDia(entrada.dia);
    const calidad = ventanas.length ? calidadDelDia(
        vivos.map((p) => ({ lat: p.lat, lng: p.lng, t: p.t.getTime() })).filter((p) => p.t >= lim.desde && p.t < lim.hasta),
        ventanas, marcasDeParadas(rutas.flatMap((r) => (Array.isArray(r.stops) ? r.stops : [])))) : null;     // sin fichar: lo medido aca
    const paradasTotal = viajes.reduce((n, v) => n + v.conteo.total, 0);
    return {
        version: 1,
        servidorAhora: ahora.toISOString(), dia: entrada.dia, esHoy,
        driverId: entrada.driverId,
        reparto: actual.reparto,
        chofer: limpio(trip.driver) || limpio(usuario.fullName) || limpio(usuario.username) || 'Sin chofer',
        usuarioApp: limpio(usuario.username) || '',
        vehiculo: limpio(rutaActual.vehicle && rutaActual.vehicle.plate) || limpio(trip.vehicle),
        unidad: limpio(trip.businessUnit),
        estado, enVivo,
        viajes: viajes.map((v) => ({
            routeId: v.routeId, tripId: v.tripId, reparto: v.reparto, estado: v.estado,
            inicio: v.inicio, fin: v.fin, hechas: v.conteo.hechas, total: v.conteo.total,
        })),
        recorrido, paradas,
        eventos: armarEventos({ rutas, viajes, paradas, recorrido, puntos }),
        resumen: {
            km: puntos.length > 1 ? Math.round(m.metros / 100) / 10 : null,
            minEnViaje: desde !== null && hasta !== null && hasta > desde ? Math.round((hasta - desde) / 60000) : 0,
            minAndando: Math.round(m.segAndando / 60),
            minDetenido: Math.round(m.segDetenido / 60),
            minSinGps: calidad ? calidad.minSinGps : Math.round(m.segSinGps / 60),
            pctConGps: calidad ? calidad.pctConGps : m.pctConGps,
            puntos: puntos.length, cortes: calidad ? calidad.cortes : m.cortes,
            paradasHechas: viajes.reduce((n, v) => n + v.conteo.hechas, 0), paradasTotal,
            velocidadMaxKmh: m.velocidadMaxKmh,
        },
        deposito: { lat: DEPOSITO.lat, lng: DEPOSITO.lng, radioM: RADIO_DEPOSITO_M },
    };
}

// ─────────────────────────── La consulta ───────────────────────────

/** Que horas del GPS hay que leer: el dia, estirado si un viaje cruza la medianoche. */
function ventanaDeLectura(ymd: string, rutas: any[], ahora: Date): { desde: Date; hasta: Date } {
    const dia = limitesDelDia(ymd);
    let desde = dia.desde, hasta = dia.hasta;
    for (const r of rutas) {
        const i = ms(r.actualStartTime), f = ms(r.actualEndTime);
        if (i !== null && i < desde) desde = i;
        if (f !== null && f > hasta) hasta = f;
    }
    return {
        desde: new Date(Math.max(desde, dia.desde - MARGEN_MEDIANOCHE_MS)),
        hasta: new Date(Math.min(hasta, dia.hasta + MARGEN_MEDIANOCHE_MS, ahora.getTime() + 60000)),
    };
}

/** Lee la base (solo lectura) y arma la respuesta. null = sin viaje ese dia. */
export async function consultarReparto(deps: { prisma: any; leerTorre: LeerTorre | null }, driverId: string, dia: string, ahora: Date): Promise<RespuestaReparto | null> {
    const prisma = deps.prisma;
    const rutas: any[] = await prisma.route.findMany({
        where: { driverId, date: { gte: new Date(dia + 'T00:00:00.000Z'), lte: new Date(dia + 'T23:59:59.999Z') } },
        orderBy: { id: 'asc' },
        select: {
            id: true, tripId: true, status: true, driverId: true,
            actualStartTime: true, actualEndTime: true, reorderedAt: true,
            driver: { select: { username: true, fullName: true } },
            vehicle: { select: { plate: true } },
            trip: { select: { reparto: true, businessUnit: true, driver: true, vehicle: true, status: true, vuelta: true, rutas: true, isManual: true } },
            stops: {
                orderBy: { sequence: 'asc' },
                select: {
                    id: true, sequence: true, plannedSequence: true, status: true,
                    actualArrival: true, actualDeparture: true, isReturnToBase: true, ruta: true,
                    reasonCode: true, retryCount: true, retryLog: true,
                    llegadaLat: true, llegadaLng: true, llegadaPrecision: true, salidaLat: true, salidaLng: true, salidaPrecision: true,
                    client: { select: { name: true, address: true, latitude: true, longitude: true } },
                },
            },
        },
    });
    if (!rutas.some((r) => !(r.trip && r.trip.isManual))) return null;
    const v = ventanaDeLectura(dia, rutas, ahora);
    const esHoy = dia === diaBuenosAires(ahora);
    const [puntos, unidadPorRuta, enVivo] = await Promise.all([
        prisma.deviceLocation.findMany({
            where: { driverId, timestamp: { gte: v.desde, lt: v.hasta } },
            orderBy: { timestamp: 'asc' },
            select: { deviceId: true, latitude: true, longitude: true, accuracy: true, speed: true, timestamp: true },
        }),
        mapaUnidadPorRuta(prisma),
        // Si la Torre falla, el recorrido se muestra igual
        esHoy && deps.leerTorre
            ? deps.leerTorre().then((t) => t.repartos.filter((u) => u.driverId === driverId)[0] || null, () => null)
            : Promise.resolve(null),
    ]);
    return armarReparto({ driverId, dia, rutas, puntos, unidadPorRuta, enVivo }, ahora);
}

// ─────────────────────────── Registro ───────────────────────────

/** Corta a las cuentas de la app (va despues de requireAuth). Igual que en torreEnVivo.ts. */
function soloOficina(req: any, res: any, next: any): any {
    const rol = String((req && req.user && req.user.role) || '').trim().toUpperCase();
    if (ROLES_DE_LA_APP.indexOf(rol) >= 0) return res.status(403).json({ error: 'Tu usuario no puede ver la Torre de Control.' });
    return next();
}

export function registrarRutasReparto(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    leerTorre: LeerTorre | null;
}): void {
    // Varias pantallas mirando el mismo reparto: se lee la base una sola vez
    const guardado = new Map<string, { hecho: number; datos: Promise<RespuestaReparto | null> }>();

    app.get('/api/v1/torre/reparto/:driverId', deps.requireAuth, soloOficina, async (req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        const ahora = new Date();
        const driverId = String((req.params && req.params.driverId) || '').trim();
        const pedida = req.query ? req.query.fecha : undefined;
        const dia = pedida === undefined || pedida === '' ? diaBuenosAires(ahora) : String(pedida);
        if (!fechaValida(dia)) return res.status(400).json({ error: 'La fecha está mal escrita. Va así: AAAA-MM-DD.' });
        try {
            const clave = driverId + '|' + dia;
            guardado.forEach((g, k) => { if (ahora.getTime() - g.hecho > GUARDADO_REPARTO_MS) guardado.delete(k); });
            let g = guardado.get(clave);
            if (!g) {
                g = { hecho: ahora.getTime(), datos: consultarReparto(deps, driverId, dia, ahora) };
                guardado.set(clave, g);
            }
            let datos: RespuestaReparto | null;
            try { datos = await g.datos; } catch (e) { guardado.delete(clave); throw e; }
            if (!datos) return res.status(404).json({ error: 'Ese chofer no tiene viajes el ' + dia.split('-').reverse().join('/') + '.' });
            return res.json(datos);
        } catch (e: any) {
            // Sin datos personales: solo el tipo de error
            console.error('[torre] reparto: no se pudo armar el día (' + String((e && (e.code || e.name)) || 'error') + ')');
            return res.status(500).json({ error: 'No se pudo armar el recorrido de este reparto.' });
        }
    });
}
