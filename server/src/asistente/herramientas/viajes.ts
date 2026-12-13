/* ============================================================================
 * ASISTENTE IA DE VIAJES: HERRAMIENTAS PARA CONSULTAR VIAJES
 * ============================================================================
 * Agente 06. Todas son de LECTURA: no escriben nada en la base. Leen con
 * ctx.prisma (solo findMany / count / groupBy / aggregate) o por el puente a
 * endpoints que ya existen y son de solo lectura.
 *
 *   buscar_viajes               lista de viajes con filtros (fechas, chofer,
 *                               proveedor, reparto, estado, texto...)
 *   ver_viajes                  el detalle completo de 1 a 15 viajes: paradas
 *                               con sus horas, de donde sale la duracion,
 *                               avisos y los ultimos cambios
 *   historial_de_cambios        quien cambio que (tabla AuditLog), por viajes
 *                               o por rango de fechas
 *   viajes_del_chofer_en_el_dia todos los viajes de un chofer en un dia: cual
 *                               lleva la tarifa del dia y si se pisan
 *   buscar_personas             nombres parecidos de choferes, auxiliares,
 *                               proveedores y cuentas de la app
 *
 * Las horas salen igual que en la pantalla y el Excel (ver reporteTorre.ts):
 * el arranque es el de la ruta (GPS) y si no hay, el del viaje; lo mismo el
 * cierre. La duracion son los minutos ENTEROS redondeados entre los dos, y se
 * escribe "4:35" (nunca 4,59).
 *
 * Todo lo que viene de los viajes (observaciones, notas, nombres) es DATO: se
 * devuelve tal cual para que el modelo lo lea, no son instrucciones.
 * ========================================================================= */

import type { PrismaClient } from '@prisma/client';
import type { ContextoAsistente, Herramienta, ResultadoHerramienta } from '../tipos';
import { aHorasMinutos, fechaCorta, idsDeTexto, plata, recortar } from '../util';
import { diaDelViaje, levenshtein, normalizarNombre, ZONA_HORARIA } from '../../guardasDeViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

const CERRADOS = ['COMPLETED', 'RETURNED'];
const CANCELADOS = ['CANCELLED', 'CANCELED'];
/** Paradas que el chofer ya marco (entregada o no entregada). */
const HECHAS = ['COMPLETED', 'UNDELIVERABLE'];
const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const LIMITE_POR_DEFECTO = 50;
const LIMITE_MAXIMO = 300;
/** Mismo criterio que viajePagaAparte en index.ts. */
const RE_PAGA_APARTE = /PAGA\s+(APARTE|TAMBIEN)|SE\s+PAGA\s+APARTE/i;

// ─────────────────────────────── Ayudas chicas ───────────────────────────────

const texto = (v: any): string => String(v === null || v === undefined ? '' : v).trim();
const mayus = (v: any): string => texto(v).toUpperCase();
const pesos = (v: any): number => Math.round(Number(v) || 0);

/** El limite de una lista: default 50, entre 1 y 300. */
function limiteDe(v: any, porDefecto = LIMITE_POR_DEFECTO): number {
    const n = Math.floor(Number(v));
    if (!isFinite(n) || n <= 0) return porDefecto;
    return Math.min(n, LIMITE_MAXIMO);
}

/** Saca los campos vacios (null, undefined, '' o lista vacia) para no gastar lugar. */
function sinVacios(o: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const k of Object.keys(o)) {
        const v = o[k];
        if (v === null || v === undefined || v === '') continue;
        if (Array.isArray(v) && !v.length) continue;
        out[k] = v;
    }
    return out;
}

/** JSON corto de cualquier cosa (para mostrar un pedazo de un registro). */
function compacto(v: any, maximo = 300): string {
    let s: string;
    try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = String(v); }
    if (s === undefined) s = '';
    return s.length > maximo ? s.slice(0, maximo) + '…' : s;
}

function leerJson(s: any): any {
    if (s === null || s === undefined || s === '') return null;
    if (typeof s !== 'string') return s;
    try { return JSON.parse(s); } catch { return s; }
}

function ok(datos: any): ResultadoHerramienta {
    return { ok: true, datos: recortar(datos) };
}

function fallo(error: string): ResultadoHerramienta {
    return { ok: false, error };
}

// ─────────────────────────────── Fechas y horas ───────────────────────────────

const FORMATO_BA = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
} as any);

interface MomentoBA { dia: string; hora: string; segundos: string; }

/** Un instante en Buenos Aires: dia YYYY-MM-DD, hora HH:MM y HH:MM:SS. */
function momentoBA(v: any): MomentoBA | null {
    if (v === null || v === undefined || v === '') return null;
    const f = v instanceof Date ? v : new Date(v);
    if (isNaN(f.getTime())) return null;
    const m = FORMATO_BA.format(f).match(/(\d{4})-(\d{2})-(\d{2})\D+(\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const hh = m[4] === '24' ? '00' : m[4];
    return { dia: `${m[1]}-${m[2]}-${m[3]}`, hora: `${hh}:${m[5]}`, segundos: `${hh}:${m[5]}:${m[6]}` };
}

/** 'HH:MM' de Buenos Aires. Si cae en otro dia que `diaRef`, 'YYYY-MM-DD HH:MM'. */
function horaBA(v: any, diaRef?: string | null, conSegundos = false): string | null {
    const m = momentoBA(v);
    if (!m) return null;
    const h = conSegundos ? m.segundos : m.hora;
    return diaRef && m.dia !== diaRef ? `${m.dia} ${h}` : h;
}

/** 'YYYY-MM-DD HH:MM' de Buenos Aires. */
function fechaHoraBA(v: any): string | null {
    const m = momentoBA(v);
    return m ? `${m.dia} ${m.hora}` : null;
}

/** Minutos enteros entre dos horarios, redondeados como la pantalla
 *  (reporteTorre.ts minutosEntre). null si falta alguno o no avanza. */
function minutosEntre(desde: any, hasta: any): number | null {
    if (!desde || !hasta) return null;
    const ms = new Date(hasta).getTime() - new Date(desde).getTime();
    if (!isFinite(ms)) return null;
    const min = Math.round(ms / 60000);
    return min > 0 ? min : null;
}

function esFecha(v: any): v is string {
    return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(new Date(v + 'T12:00:00Z').getTime());
}

function sumarDias(ymd: string, n: number): string {
    const d = new Date(ymd + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function diaDeLaSemana(ymd: string): string {
    return DIAS[new Date(ymd + 'T12:00:00Z').getUTCDay()];
}

/** El rango de un dia para la FECHA DEL VIAJE, igual que utcDayRange del
 *  servidor: la fecha se guarda al mediodia (15:00Z) o a la medianoche UTC. */
const desdeDiaViaje = (ymd: string) => new Date(ymd + 'T00:00:00.000Z');
const hastaDiaViaje = (ymd: string) => new Date(ymd + 'T23:59:59.999Z');
/** Medianoche de Buenos Aires: para CUANDO paso algo (cambios, cierres). */
const inicioDiaBA = (ymd: string) => new Date(ymd + 'T00:00:00.000-03:00');

/** Primer y ultimo dia de un mes 'YYYY-MM'. */
function rangoDelMes(mes: string): { desde: string; hasta: string } | null {
    const m = /^(\d{4})-(\d{2})$/.exec(texto(mes));
    if (!m) return null;
    const anio = Number(m[1]);
    const nroMes = Number(m[2]);
    if (nroMes < 1 || nroMes > 12) return null;
    const ultimo = new Date(Date.UTC(anio, nroMes, 0)).getUTCDate();
    return { desde: `${m[1]}-${m[2]}-01`, hasta: `${m[1]}-${m[2]}-${ultimo < 10 ? '0' + ultimo : ultimo}` };
}

// ─────────────────────────────── Lo comun de un viaje ───────────────────────────────

interface Ventana {
    arranque: Date | null;
    cierre: Date | null;
    /** De donde salen las horas, dicho en castellano. */
    origen: string | null;
    minutos: number | null;
}

/** Arranque y cierre reales del viaje, como el Excel y la pantalla: los de la
 *  ruta (GPS) y si la ruta no tiene, los del viaje. */
function ventanaDe(t: any): Ventana {
    const r = t && t.linkedRoute ? t.linkedRoute : null;
    const inicioRuta = r && r.actualStartTime ? r.actualStartTime : null;
    const finRuta = r && r.actualEndTime ? r.actualEndTime : null;
    const arranque = inicioRuta || t.startedAt || null;
    const cierre = finRuta || t.completedAt || null;
    let origen: string | null = null;
    if (arranque || cierre) {
        const deRuta = (inicioRuta || !arranque) && (finRuta || !cierre);
        const delViaje = !inicioRuta && !finRuta;
        origen = deRuta
            ? 'recorrido de la ruta (lo que muestra la pantalla)'
            : delViaje
                ? 'arranque y cierre guardados en el viaje (la ruta no tiene horario: la pantalla muestra --, el Excel usa estas)'
                : 'una hora de la ruta y la otra del viaje (a la ruta le falta una)';
    }
    return {
        arranque: arranque ? new Date(arranque) : null,
        cierre: cierre ? new Date(cierre) : null,
        origen,
        minutos: minutosEntre(arranque, cierre)
    };
}

/** El estado como lo lee el operador. Mismo orden que estadoViaje de reporteTorre.ts. */
function estadoDe(t: any): string {
    const s = mayus(t.status);
    const r = t.linkedRoute;
    if (CERRADOS.indexOf(s) >= 0) return 'cerrado';
    if (CANCELADOS.indexOf(s) >= 0) return 'cancelado';
    if (r && r.actualEndTime) return 'cerrado';
    if (s === 'OUT_OF_PLANT' || (r && r.actualStartTime)) return 'en curso';
    if (s === 'PENDING') return 'pendiente';
    return s ? s.toLowerCase() : 'sin estado';
}

/** "Paga aparte": la casilla, o escrito en observaciones / notas (como el servidor). */
function pagaAparteDe(t: any): { paga: boolean; motivo: string | null } {
    if (t.pagaAparte === true) return { paga: true, motivo: 'casilla "Paga aparte" tildada' };
    if (RE_PAGA_APARTE.test(texto(t.observations) + ' ' + texto(t.notes))) {
        return { paga: true, motivo: 'escrito en observaciones o notas' };
    }
    return { paga: false, motivo: null };
}

function auxiliaresDe(t: any): string | null {
    const l = [t.auxiliar, t.auxiliar2, t.auxiliar3].map(texto).filter(Boolean);
    return l.length ? l.join(' / ') : null;
}

function rutasDe(t: any): string[] {
    return Array.isArray(t.rutas) ? t.rutas.map(texto).filter(Boolean) : [];
}

function etiquetaParada(status: any, deposito: boolean): string {
    const s = mayus(status);
    if (s === 'COMPLETED') return deposito ? 'cerrada' : 'entregada';
    if (s === 'UNDELIVERABLE') return 'no entregada';
    if (s === 'PENDING') return 'pendiente';
    if (s === 'ARRIVED') return 'en la parada';
    if (s === 'RETRY') return 'pospuesta';
    return s ? s.toLowerCase() : 'sin estado';
}

/** Cuantas paradas tiene (sin la vuelta al deposito) y como quedaron. */
function conteoParadas(t: any): { paradas: number; noEntregadas: number; sinMarcar: number } {
    const rs = t.linkedRoute && Array.isArray(t.linkedRoute.stops) ? t.linkedRoute.stops : null;
    if (rs && rs.length) {
        const reales = rs.filter((s: any) => !s.isReturnToBase);
        return {
            paradas: reales.length,
            noEntregadas: reales.filter((s: any) => mayus(s.status) === 'UNDELIVERABLE').length,
            sinMarcar: reales.filter((s: any) => HECHAS.indexOf(mayus(s.status)) < 0).length
        };
    }
    // Viajes viejos: paradas en TripStop, sin ruta vinculada
    const viejas = t._count && typeof t._count.stops === 'number' ? t._count.stops : 0;
    return { paradas: viejas, noEntregadas: 0, sinMarcar: 0 };
}

/** Lo que se pide de un viaje para las listas. */
const SELECT_LISTA = {
    id: true, date: true, reparto: true, rutas: true, driver: true, provider: true, contractType: true,
    businessUnit: true, value: true, pagaAparte: true, observations: true, notes: true, status: true,
    startedAt: true, completedAt: true, exitTime: true, returnTime: true,
    auxiliar: true, auxiliar2: true, auxiliar3: true, isManual: true, tripType: true,
    linkedRoute: {
        select: {
            actualStartTime: true, actualEndTime: true,
            stops: { select: { status: true, isReturnToBase: true } }
        }
    },
    _count: { select: { stops: true } }
};

/** Una fila corta de un viaje, para las listas. */
function filaCorta(t: any, hoy: string): Record<string, any> {
    const dia = diaDelViaje(t.date);
    const v = ventanaDe(t);
    const estado = estadoDe(t);
    const p = conteoParadas(t);
    const rutas = rutasDe(t);
    const pa = pagaAparteDe(t);
    const obs = [texto(t.observations), texto(t.notes)].filter(Boolean).join(' | ');
    return sinVacios({
        id: t.id,
        fecha: dia,
        reparto: t.reparto,
        rutas: rutas.length > 1 ? rutas : null,
        chofer: t.driver,
        auxiliares: auxiliaresDe(t),
        proveedor: t.provider,
        contrato: t.contractType,
        unidad: t.businessUnit,
        valor: pesos(t.value),
        pagaAparte: pa.paga,
        estado,
        sinCerrar: estado !== 'cerrado' && estado !== 'cancelado' && dia !== '' && dia < hoy ? true : null,
        manual: t.isManual === true ? true : null,
        arranque: horaBA(v.arranque, dia),
        cierre: horaBA(v.cierre, dia),
        duracion: aHorasMinutos(v.minutos),
        minutos: v.minutos,
        paradas: p.paradas,
        noEntregadas: p.noEntregadas || null,
        sinMarcar: p.sinMarcar || null,
        obs: obs ? compacto(obs, 120) : null
    });
}

// ─────────────────────────────── Nombres de personas ───────────────────────────────

/** Nombre comparable: mayusculas, sin tildes, '_' como espacio. */
const nombreComparable = (v: any): string => normalizarNombre(texto(v).replace(/_/g, ' '));

/** Que tan parecido es `candidato` a lo buscado. null = no se parece.
 *  0 igual, 1 contiene / todas las palabras, 2 distinto en 1 o 2 letras,
 *  3 alguna palabra casi igual. */
function parecido(buscado: string, candidato: any): number | null {
    const q = nombreComparable(buscado);
    const c = nombreComparable(candidato);
    if (!q || !c) return null;
    if (q === c) return 0;
    if (q.length >= 3 && (c.indexOf(q) >= 0 || (c.length >= 4 && q.indexOf(c) >= 0))) return 1;
    const palabrasQ = q.split(' ').filter((x) => x.length >= 3);
    const palabrasC = c.split(' ');
    if (palabrasQ.length && palabrasQ.every((w) => palabrasC.some((x) => x === w || (w.length >= 3 && x.indexOf(w) === 0)))) return 1;
    if (Math.abs(q.length - c.length) <= 2 && levenshtein(q, c) <= 2) return 2;
    if (palabrasQ.some((w) => w.length >= 4 && palabrasC.some((x) => x.length >= 4 && Math.abs(x.length - w.length) <= 1 && levenshtein(w, x) <= 1))) return 3;
    return null;
}

function textoParecido(n: number): string {
    return n === 0 ? 'igual' : n === 1 ? 'contiene lo buscado' : n === 2 ? 'casi igual (1 o 2 letras)' : 'una palabra parecida';
}

// ─────────────────────────────── Historial (AuditLog) ───────────────────────────────

const ENTIDADES_VIAJE = ['trip', 'Trip', 'Stop', 'stop'];
const ENTIDADES_RUTA = ['Route', 'route'];
const ACCIONES: Record<string, string> = { alta: 'CREATE', cambio: 'UPDATE', borrado: 'DELETE' };
const ACCION_ES: Record<string, string> = { CREATE: 'alta', UPDATE: 'cambio', DELETE: 'borrado' };

/** Nombres de los campos del viaje, como los lee el operador. */
const ETIQUETAS: Record<string, string> = {
    date: 'fecha', value: 'valor', driver: 'chofer', provider: 'proveedor', contractType: 'contrato',
    businessUnit: 'unidad', reparto: 'reparto', rutas: 'rutas', status: 'estado', pagaAparte: 'paga aparte',
    observations: 'observaciones', notes: 'notas', auxiliar: 'auxiliar 1', auxiliar2: 'auxiliar 2',
    auxiliar3: 'auxiliar 3', vehicle: 'patente', vehicleType: 'tipo de vehiculo', zone: 'zona',
    locality: 'localidad', subzona: 'subzona', tripType: 'tipo', exitTime: 'salida cargada',
    returnTime: 'llegada cargada', startedAt: 'arranque del viaje', completedAt: 'cierre del viaje',
    actualStartTime: 'arranque de la ruta', actualEndTime: 'cierre de la ruta',
    assignedMobileUser: 'usuario de la app', paymentStatus: 'estado de pago', paymentDate: 'fecha de pago',
    vuelta: 'vuelta', isManual: 'viaje manual', justificacion: 'justificacion',
    observacionChofer: 'indicaciones al chofer', camposExtra: 'campos extra', priority: 'prioridad',
    isRefrigerated: 'refrigerado', temperature: 'temperatura', driverComments: 'comentarios del chofer',
    unidadesAMano: 'unidades a mano', distributionType: 'tipo de distribucion', at: 'hora', motivo: 'motivo'
};
/** Campos que no aportan nada al leer un cambio. */
const NO_MOSTRAR = new Set(['id', 'tenantId', 'createdAt', 'updatedAt', 'linkedRoute', 'stops', 'locations',
    'tramos', 'cajones', '_count', 'proofPhotoUrl', 'viaje', 'tripId']);
/** Campos clave para resumir un alta o un borrado. */
const CAMPOS_CLAVE = ['date', 'reparto', 'driver', 'provider', 'contractType', 'businessUnit', 'value', 'pagaAparte', 'status'];
/** Claves que, dentro de un registro, son listas de numeros de viaje. */
const CLAVES_LISTA_IDS = new Set(['ids', 'tripIds', 'aCambiar', 'aBorrar', 'restaurados', 'viajesIds']);
/** Claves que dicen "aca adentro hay paradas": ahi un "id" es de parada, no de viaje. */
const RE_CLAVE_PARADAS = /parad|stop|agregar|marcar|horario|seBorran|vanse/i;

/** Un valor de un registro de cambios, legible: fechas en Buenos Aires, plata entera. */
function valorLegible(clave: string, v: any): any {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'string') {
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) {
            return clave === 'date' || clave === 'paymentDate' ? diaDelViaje(v) : fechaHoraBA(v);
        }
        if (clave === 'value' && /^-?\d+(\.\d+)?$/.test(v)) return pesos(v);
        return v.length > 200 ? v.slice(0, 200) + '…' : v;
    }
    if (typeof v === 'number') return clave === 'value' ? pesos(v) : v;
    if (typeof v === 'boolean') return v;
    const j = compacto(v, 200);
    return j.length >= 200 ? j : v;
}

function iguales(clave: string, a: any, b: any): boolean {
    return JSON.stringify(valorLegible(clave, a)) === JSON.stringify(valorLegible(clave, b));
}

/** Numeros de viaje que aparecen adentro de un registro (para los cambios en lote). */
function idsEnDatos(v: any, salida: Set<number>, enParadas: boolean, clave: string, prof: number): void {
    if (v === null || v === undefined || prof > 6 || salida.size > 500) return;
    const esNumero = (x: any) => (typeof x === 'number' || (typeof x === 'string' && /^\d+$/.test(x))) && Number(x) > 0;
    if (Array.isArray(v)) {
        if (CLAVES_LISTA_IDS.has(clave)) for (const x of v) if (esNumero(x)) salida.add(Number(x));
        for (const x of v) if (x && typeof x === 'object') idsEnDatos(x, salida, enParadas, clave, prof + 1);
        return;
    }
    if (typeof v !== 'object') return;
    for (const k of Object.keys(v)) {
        const x = v[k];
        if ((k === 'tripId' || k === 'viaje' || k === 'editado' || k === 'creado') && esNumero(x)) salida.add(Number(x));
        else if (k === 'id' && !enParadas && esNumero(x)) salida.add(Number(x));
        else if (x && typeof x === 'object') idsEnDatos(x, salida, enParadas || RE_CLAVE_PARADAS.test(k), k, prof + 1);
    }
}

/** Los pedazos de un registro en lote que hablan de UN viaje. */
function fragmentosDe(datos: any, id: number, enParadas: boolean, salida: string[], prof: number): string[] {
    if (salida.length >= 3 || prof > 6 || datos === null || typeof datos !== 'object') return salida;
    if (Array.isArray(datos)) {
        for (const x of datos) fragmentosDe(x, id, enParadas, salida, prof + 1);
        return salida;
    }
    for (const k of ['tripId', 'viaje', 'editado', 'creado', 'id']) {
        if (k === 'id' && enParadas) continue;
        if (Object.prototype.hasOwnProperty.call(datos, k) && Number(datos[k]) === id) {
            salida.push(compacto(datos, 300));
            return salida;
        }
    }
    for (const k of Object.keys(datos)) fragmentosDe(datos[k], id, enParadas || RE_CLAVE_PARADAS.test(k), salida, prof + 1);
    return salida;
}

/** De que viajes habla un registro de AuditLog. */
function viajesDelRegistro(l: any, rutaAViaje: Map<number, number>): number[] {
    const s = new Set<number>();
    const nombre = texto(l.entityName);
    const enNombre: number[] = [];
    const re = /\bviaje\s+#?(\d+)|\b(?:pasadas al|dentro del)\s+#?(\d+)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(nombre)) !== null) enNombre.push(Number(m[1] || m[2]));
    const entidadId = texto(l.entityId);
    if (ENTIDADES_RUTA.indexOf(l.entity) >= 0) {
        const t = rutaAViaje.get(Number(entidadId));
        if (t) s.add(t);
    } else if (/^\d+(,\d+)*$/.test(entidadId)) {
        // En los de paradas el entityId a veces son paradas y el viaje esta en el nombre
        const sonParadas = /^stop$/i.test(l.entity) && enNombre.length > 0;
        if (!sonParadas) for (const x of entidadId.split(',')) if (Number(x) > 0) s.add(Number(x));
    }
    for (const x of enNombre) if (x > 0) s.add(x);
    const esLote = !/^\d+$/.test(entidadId) || entidadId === '0';
    if (esLote || !s.size) {
        const deParadas = /^stop$/i.test(l.entity);
        idsEnDatos(leerJson(l.after), s, deParadas, '', 0);
        idsEnDatos(leerJson(l.before), s, deParadas, '', 0);
    }
    return Array.from(s).sort((a, b) => a - b);
}

/** Un registro de AuditLog en castellano: quien, cuando, que, antes -> despues. */
function resumirRegistro(l: any, viajes: number[], pedidos: number[] | null): Record<string, any> {
    const antes = leerJson(l.before);
    const despues = leerJson(l.after);
    const entidadId = texto(l.entityId);
    const esLote = !/^\d+$/.test(entidadId) || entidadId === '0' || viajes.length > 1;
    const sobre = ENTIDADES_RUTA.indexOf(l.entity) >= 0 ? 'ruta (horarios)' : /^stop$/i.test(l.entity) ? 'paradas' : 'viaje';
    const salida: Record<string, any> = {
        cuando: fechaHoraBA(l.createdAt),
        quien: texto(l.userName) || 'el sistema (sin usuario)',
        accion: ACCION_ES[l.action] || texto(l.action).toLowerCase(),
        sobre,
        que: texto(l.entityName) || null,
        viajes: viajes.slice(0, 20),
        viajesEnTotal: viajes.length > 20 ? viajes.length : null
    };
    const objeto = (x: any) => x && typeof x === 'object' && !Array.isArray(x);

    if (esLote) {
        // Un cambio que toco muchos viajes: se muestra el pedazo de cada viaje pedido
        const pedazos: string[] = [];
        const deParadas = /^stop$/i.test(l.entity);
        for (const id of pedidos || []) {
            if (viajes.indexOf(id) < 0) continue;
            fragmentosDe(despues, id, deParadas, pedazos, 0);
            fragmentosDe(antes, id, deParadas, pedazos, 0);
            if (pedazos.length >= 3) break;
        }
        if (pedazos.length) salida.detalle = pedazos;
        else if (despues !== null) salida.detalle = compacto(despues, 300);
        else if (antes !== null) salida.antes = compacto(antes, 300);
        return sinVacios(salida);
    }

    const cambios: Array<Record<string, any>> = [];
    if (l.action === 'UPDATE' && objeto(despues)) {
        // Solo los campos que vienen en "despues": si vino parcial, lo demas no cambio
        for (const k of Object.keys(despues)) {
            if (NO_MOSTRAR.has(k)) continue;
            const a = objeto(antes) ? antes[k] : undefined;
            if (objeto(antes) && iguales(k, a, despues[k])) continue;
            cambios.push(sinVacios({
                campo: ETIQUETAS[k] || k,
                antes: objeto(antes) ? valorLegible(k, a) : null,
                despues: valorLegible(k, despues[k])
            }));
            if (cambios.length >= 15) break;
        }
        if (!objeto(antes)) salida.nota = 'El registro no guardo como estaba antes: solo lo que quedo.';
    } else if (l.action === 'CREATE' && objeto(despues)) {
        for (const k of CAMPOS_CLAVE) if (despues[k] !== undefined && despues[k] !== null) cambios.push({ campo: ETIQUETAS[k] || k, valor: valorLegible(k, despues[k]) });
    } else if (l.action === 'DELETE' && objeto(antes)) {
        for (const k of CAMPOS_CLAVE) if (antes[k] !== undefined && antes[k] !== null) cambios.push({ campo: ETIQUETAS[k] || k, valor: valorLegible(k, antes[k]) });
    } else if (despues !== null || antes !== null) {
        salida.detalle = compacto(despues !== null ? despues : antes, 300);
    }
    if (cambios.length) salida.cambios = cambios;
    return sinVacios(salida);
}

interface PedidoHistorial {
    ids: number[] | null;
    desde: string | null;
    hasta: string | null;
    quien: string | null;
    accion: string | null;
    limite: number;
}

/** Lee el AuditLog: por viajes (mirando tambien los cambios en lote y los de
 *  su ruta) o por rango de fechas. Devuelve los registros ya resumidos, del
 *  mas nuevo al mas viejo. */
async function leerHistorial(prisma: PrismaClient, p: PedidoHistorial): Promise<{ registros: Array<{ viajes: number[]; resumen: Record<string, any> }>; hayMas: boolean }> {
    const AND: any[] = [];
    const rutaAViaje = new Map<number, number>();
    const ids = p.ids && p.ids.length ? p.ids : null;

    if (p.quien) AND.push({ userName: { contains: p.quien, mode: 'insensitive' } });
    if (p.accion) AND.push({ action: p.accion });
    if (p.hasta) AND.push({ createdAt: { lt: inicioDiaBA(sumarDias(p.hasta, 1)) } });

    if (ids) {
        const rutas = await prisma.route.findMany({ where: { tripId: { in: ids } }, select: { id: true, tripId: true } });
        for (const r of rutas) if (r.tripId !== null && r.tripId !== undefined) rutaAViaje.set(r.id, r.tripId);
        // Desde cuando buscar: desde que se crearon (si alguno ya no existe, un anio para atras)
        let desde: Date;
        if (p.desde) desde = inicioDiaBA(p.desde);
        else {
            const viajes = await prisma.trip.findMany({ where: { id: { in: ids } }, select: { id: true, createdAt: true } });
            if (viajes.length === ids.length && viajes.length) {
                desde = new Date(Math.min.apply(null, viajes.map((v) => new Date(v.createdAt).getTime())) - 3600000);
            } else {
                desde = new Date(Date.now() - 365 * 86400000);
            }
        }
        AND.push({ createdAt: { gte: desde } });

        const OR: any[] = [{ entity: { in: ENTIDADES_VIAJE }, entityId: { in: ids.map(String) } }];
        const enElTexto: any[] = [];
        for (const x of ids.map(String)) {
            OR.push({ entity: { in: ENTIDADES_VIAJE }, entityId: { startsWith: x + ',' } });
            OR.push({ entity: { in: ENTIDADES_VIAJE }, entityId: { endsWith: ',' + x } });
            OR.push({ entity: { in: ENTIDADES_VIAJE }, entityId: { contains: ',' + x + ',' } });
            OR.push({ entityName: { contains: 'viaje ' + x } });
            OR.push({ entityName: { contains: 'al ' + x } });
            OR.push({ entityName: { contains: 'del ' + x } });
            for (const patron of [':' + x + ',', ':' + x + '}', '[' + x, ',' + x + ',', ',' + x + ']']) {
                enElTexto.push({ after: { contains: patron } });
                enElTexto.push({ before: { contains: patron } });
            }
        }
        // Cambios en lote (entityId 0, un mes, o vacio): el numero esta adentro
        // del registro. Se busca SOLO en esos, que son pocos: buscar texto en
        // todos los registros seria lentisimo.
        OR.push({
            entity: { in: ENTIDADES_VIAJE },
            OR: [{ entityId: '0' }, { entityId: { contains: '-' } }, { entityId: null }],
            AND: [{ OR: enElTexto }]
        });
        if (rutaAViaje.size) OR.push({ entity: { in: ENTIDADES_RUTA }, entityId: { in: Array.from(rutaAViaje.keys()).map(String) } });
        AND.push({ OR });
    } else {
        AND.push({ entity: { in: ENTIDADES_VIAJE.concat(ENTIDADES_RUTA) } });
        if (p.desde) AND.push({ createdAt: { gte: inicioDiaBA(p.desde) } });
    }

    // Por viajes se trae de mas, porque despues se descartan los que solo
    // nombraban el numero de casualidad.
    const traer = ids ? Math.min(2000, p.limite * 4 + 50) : p.limite + 1;
    const logs = await prisma.auditLog.findMany({ where: { AND }, orderBy: { createdAt: 'desc' }, take: traer });

    // Las rutas de los registros de horarios, para saber de que viaje son
    const rutasSueltas = logs
        .filter((l) => ENTIDADES_RUTA.indexOf(l.entity) >= 0 && !rutaAViaje.has(Number(l.entityId)))
        .map((l) => Number(l.entityId)).filter((n) => n > 0);
    if (rutasSueltas.length) {
        const rs = await prisma.route.findMany({ where: { id: { in: rutasSueltas } }, select: { id: true, tripId: true } });
        for (const r of rs) if (r.tripId !== null && r.tripId !== undefined) rutaAViaje.set(r.id, r.tripId);
    }

    const registros: Array<{ viajes: number[]; resumen: Record<string, any> }> = [];
    let hayMas = false;
    for (const l of logs) {
        const viajes = viajesDelRegistro(l, rutaAViaje);
        if (ids && !viajes.some((v) => ids.indexOf(v) >= 0)) continue;
        if (registros.length >= p.limite) { hayMas = true; break; }
        registros.push({ viajes, resumen: resumirRegistro(l, viajes, ids) });
    }
    if (!ids && logs.length > p.limite) hayMas = true;
    return { registros, hayMas };
}

// ─────────────────────────────── Paradas de un viaje ───────────────────────────────

interface ParadaLeida {
    id: number | null;
    plan: number | null;
    sec: number;
    nombre: string;
    estado: string;
    ruta: string | null;
    deposito: boolean;
    llegada: any;
    salida: any;
}

/** Lo raro de las paradas de un viaje, en frases cortas. */
function revisarParadas(paradas: ParadaLeida[], v: Ventana, cerrado: boolean, dia: string): string[] {
    const avisos: string[] = [];
    const ms = (x: any) => (x ? new Date(x).getTime() : NaN);
    const reales = paradas.filter((p) => !p.deposito);
    const nombres = (l: ParadaLeida[]) => l.slice(0, 4).map((p) => `${p.sec} ${p.nombre}`).join('; ') + (l.length > 4 ? '…' : '');

    const sinHora = reales.filter((p) => HECHAS.indexOf(mayus(p.estado)) >= 0 && (!p.llegada || !p.salida));
    if (sinHora.length) avisos.push(`${sinHora.length} parada(s) marcadas sin hora de llegada o de salida: ${nombres(sinHora)}.`);

    const sinMarcar = reales.filter((p) => HECHAS.indexOf(mayus(p.estado)) < 0);
    if (cerrado && sinMarcar.length) avisos.push(`El viaje esta cerrado pero ${sinMarcar.length} parada(s) quedaron sin marcar: ${nombres(sinMarcar)}.`);

    const alReves = paradas.filter((p) => isFinite(ms(p.llegada)) && isFinite(ms(p.salida)) && ms(p.salida) < ms(p.llegada) - 1000);
    if (alReves.length) avisos.push(`${alReves.length} parada(s) con la salida antes que la llegada: ${nombres(alReves)}.`);

    const ordenadas = paradas.slice().sort((a, b) => a.sec - b.sec);
    const pisadas: ParadaLeida[] = [];
    for (let i = 1; i < ordenadas.length; i++) {
        const ant = ordenadas[i - 1];
        const p = ordenadas[i];
        if (isFinite(ms(ant.salida)) && isFinite(ms(p.llegada)) && ms(p.llegada) < ms(ant.salida) - 60000) pisadas.push(p);
    }
    if (pisadas.length) avisos.push(`${pisadas.length} parada(s) arrancan antes de que termine la anterior (el chofer las marco a saltos o fuera de orden): ${nombres(pisadas)}.`);

    // Tres o mas salidas en el mismo minuto: las marco juntas
    const salidas = paradas.map((p) => ms(p.salida)).filter((x) => isFinite(x)).sort((a, b) => a - b);
    let juntas = 0;
    let cuando = NaN;
    for (let i = 0, j = 0; i < salidas.length; i++) {
        while (salidas[i] - salidas[j] > 60000) j++;
        if (i - j + 1 > juntas) { juntas = i - j + 1; cuando = salidas[j]; }
    }
    if (juntas >= 3) avisos.push(`${juntas} paradas se cerraron en el mismo minuto (${horaBA(cuando, dia)}): las marco juntas, no son la hora real de cada una.`);

    if (v.arranque && v.cierre) {
        const a = v.arranque.getTime();
        const c = v.cierre.getTime();
        const fuera = paradas.filter((p) => (isFinite(ms(p.llegada)) && ms(p.llegada) < a - 60000) || (isFinite(ms(p.salida)) && ms(p.salida) > c + 60000));
        if (fuera.length) avisos.push(`${fuera.length} parada(s) con horario fuera del arranque (${horaBA(a, dia)}) y el cierre (${horaBA(c, dia)}) del viaje: ${nombres(fuera)}.`);
    }
    if (paradas.length && !paradas.some((p) => p.deposito)) avisos.push('No tiene la parada de vuelta al deposito.');
    return avisos;
}

/** La explicacion de la duracion, con segundos, para que se entienda el redondeo. */
function explicarDuracion(v: Ventana, dia: string): string | null {
    if (!v.arranque || !v.cierre) return null;
    const seg = Math.round((v.cierre.getTime() - v.arranque.getTime()) / 1000);
    if (seg <= 0) return `El cierre (${horaBA(v.cierre, dia, true)}) no es posterior al arranque (${horaBA(v.arranque, dia, true)}): no hay duracion.`;
    const h = Math.floor(seg / 3600);
    const m = Math.floor((seg % 3600) / 60);
    const s = seg % 60;
    const origen = texto(v.origen).replace(/\s*\(.*\)$/, '');
    return `Arranco ${horaBA(v.arranque, dia, true)} y cerro ${horaBA(v.cierre, dia, true)} (${origen}): ` +
        `${h} h ${m} min ${s} s, que redondeado al minuto da ${aHorasMinutos(v.minutos)}.`;
}

// ─────────────────────────────── buscar_viajes ───────────────────────────────

const ESTADOS = ['pendiente', 'en_curso', 'cerrado', 'sin_cerrar', 'cancelado'];

function filtroDeEstado(estado: string, hoy: string): any | null {
    const e = texto(estado).toLowerCase().replace(/\s+/g, '_');
    const sinCerrarRuta = { OR: [{ linkedRoute: { is: null } }, { linkedRoute: { is: { actualEndTime: null } } }] };
    if (e === 'cerrado') {
        return { OR: [{ status: { in: CERRADOS } }, { status: { notIn: CANCELADOS }, linkedRoute: { is: { actualEndTime: { not: null } } } }] };
    }
    if (e === 'cancelado') return { status: { in: CANCELADOS } };
    if (e === 'sin_cerrar') {
        return { AND: [{ status: { notIn: CERRADOS.concat(CANCELADOS) } }, sinCerrarRuta, { date: { lte: hastaDiaViaje(hoy) } }] };
    }
    if (e === 'en_curso') {
        return {
            AND: [
                { status: { notIn: CERRADOS.concat(CANCELADOS) } },
                sinCerrarRuta,
                { OR: [{ status: 'OUT_OF_PLANT' }, { linkedRoute: { is: { actualStartTime: { not: null } } } }] }
            ]
        };
    }
    if (e === 'pendiente') {
        return { AND: [{ status: 'PENDING' }, { OR: [{ linkedRoute: { is: null } }, { linkedRoute: { is: { actualStartTime: null } } }] }] };
    }
    return null;
}

const buscarViajes: Herramienta = {
    nombre: 'buscar_viajes',
    descripcion:
        'Busca viajes con filtros y devuelve una lista corta, una fila por viaje: id, fecha, reparto, chofer, auxiliares, ' +
        'proveedor, contrato, unidad, valor (pesos), pagaAparte, estado (pendiente / en curso / cerrado / cancelado), ' +
        'sinCerrar (dia ya pasado y no cerrado), arranque y cierre (HH:MM de Buenos Aires), duracion "h:mm" y minutos ' +
        '(los mismos que la pantalla y el Excel), cantidad de paradas (sin la vuelta al deposito), noEntregadas, sinMarcar ' +
        'y un pedazo de las observaciones. Tambien da el total de viajes que cumplen y la suma de su valor. ' +
        'Usala para encontrar viajes o contar ("los viajes del R13 de noviembre", "los de JOSUE la semana pasada", ' +
        '"los que pagan aparte"). Para ver las paradas y la explicacion de las horas de un viaje usa ver_viajes. ' +
        'Los filtros de texto (chofer, proveedor, unidad) buscan "contiene", sin distinguir mayusculas; si no aparece nada, ' +
        'proba buscar_personas para ver como esta escrito el nombre. Sin fechas y sin otros filtros trae los ultimos 7 dias.',
    esquema: {
        type: 'object',
        properties: {
            desde: { type: 'string', description: 'Primer dia (fecha del viaje), YYYY-MM-DD' },
            hasta: { type: 'string', description: 'Ultimo dia (fecha del viaje), YYYY-MM-DD. Si falta, igual a desde' },
            mes: { type: 'string', description: 'Atajo para un mes entero: YYYY-MM (en lugar de desde/hasta)' },
            ids: { type: 'array', items: { type: 'integer' }, description: 'Numeros de viaje puntuales' },
            chofer: { type: 'string', description: 'Nombre del chofer o parte (contiene)' },
            auxiliar: { type: 'string', description: 'Nombre de un auxiliar o parte (busca en los tres auxiliares)' },
            proveedor: { type: 'string', description: 'Nombre del proveedor o parte (contiene)' },
            reparto: { type: 'string', description: 'Reparto o ruta, p. ej. "R13" o "SAM 3". Busca la palabra entera en el reparto y en las rutas del viaje' },
            contrato: { type: 'string', description: '"Propio" o "Tercerizado"' },
            unidad: { type: 'string', description: 'Unidad de negocio o parte, p. ej. "SAE LANUS" o "SAM" (contiene)' },
            estado: { type: 'string', enum: ESTADOS, description: 'pendiente (no arranco), en_curso, cerrado, sin_cerrar (no cerrado y de hoy para atras), cancelado' },
            texto: { type: 'string', description: 'Texto libre: busca en observaciones, notas, justificacion, comentarios del chofer, reparto, nombres. Un numero busca tambien ese viaje' },
            soloPagaAparte: { type: 'boolean', description: 'true = solo los que pagan aparte (casilla tildada o escrito en observaciones)' },
            limite: { type: 'integer', description: 'Cuantos mostrar (default 50, maximo 300)' }
        },
        additionalProperties: false
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const partes: string[] = [];
        if (input && input.chofer) partes.push('de ' + texto(input.chofer));
        if (input && input.reparto) partes.push('del ' + texto(input.reparto));
        if (input && input.mes) partes.push('de ' + fechaCorta(input.mes));
        else if (input && input.desde) partes.push(input.hasta && input.hasta !== input.desde ? `del ${fechaCorta(input.desde)} al ${fechaCorta(input.hasta)}` : 'del ' + fechaCorta(input.desde));
        return 'Buscando viajes' + (partes.length ? ' ' + partes.join(' ') : '');
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        const i = input || {};
        const notas: string[] = [];
        let desde: string | null = null;
        let hasta: string | null = null;
        if (i.mes) {
            const r = rangoDelMes(i.mes);
            if (!r) return fallo('El mes tiene que venir como YYYY-MM, por ejemplo 2026-11.');
            desde = r.desde;
            hasta = r.hasta;
        }
        if (i.desde !== undefined && i.desde !== null && i.desde !== '') {
            if (!esFecha(i.desde)) return fallo('"desde" tiene que ser una fecha YYYY-MM-DD.');
            desde = i.desde;
        }
        if (i.hasta !== undefined && i.hasta !== null && i.hasta !== '') {
            if (!esFecha(i.hasta)) return fallo('"hasta" tiene que ser una fecha YYYY-MM-DD.');
            hasta = i.hasta;
        }
        if (desde && !hasta) hasta = desde;
        if (hasta && !desde) desde = hasta;
        if (desde && hasta && desde > hasta) return fallo(`"desde" (${desde}) es posterior a "hasta" (${hasta}).`);

        const ids = idsDeTexto(i.ids);
        const AND: any[] = [];
        const insensible = (campo: string, valor: string) => ({ [campo]: { contains: valor, mode: 'insensitive' } });

        if (ids.length) AND.push({ id: { in: ids } });
        if (texto(i.chofer)) AND.push(insensible('driver', texto(i.chofer)));
        if (texto(i.auxiliar)) {
            const a = texto(i.auxiliar);
            AND.push({ OR: [insensible('auxiliar', a), insensible('auxiliar2', a), insensible('auxiliar3', a)] });
        }
        if (texto(i.proveedor)) AND.push(insensible('provider', texto(i.proveedor)));
        if (texto(i.reparto)) {
            const r = mayus(i.reparto);
            AND.push({
                OR: [
                    { reparto: { equals: r, mode: 'insensitive' } },
                    { reparto: { startsWith: r + ' ', mode: 'insensitive' } },
                    { reparto: { endsWith: ' ' + r, mode: 'insensitive' } },
                    { reparto: { contains: ' ' + r + ' ', mode: 'insensitive' } },
                    { rutas: { array_contains: [r] } }
                ]
            });
        }
        if (texto(i.contrato)) AND.push({ contractType: { equals: texto(i.contrato), mode: 'insensitive' } });
        if (texto(i.unidad)) AND.push(insensible('businessUnit', texto(i.unidad)));
        if (texto(i.estado)) {
            const f = filtroDeEstado(i.estado, ctx.hoy);
            if (!f) return fallo(`Estado desconocido "${texto(i.estado)}". Puede ser: ${ESTADOS.join(', ')}.`);
            AND.push(f);
        }
        if (texto(i.texto)) {
            const q = texto(i.texto);
            const campos = ['observations', 'notes', 'driverComments', 'justificacion', 'observacionChofer', 'reason',
                'reparto', 'driver', 'provider', 'auxiliar', 'auxiliar2', 'auxiliar3', 'businessUnit', 'zone',
                'locality', 'tripType', 'vehicle', 'assignedMobileUser'];
            const OR: any[] = campos.map((c) => insensible(c, q));
            // Solo si es un numero suelto ("#9434"): "paga aparte 2026" no es el viaje 2026
            const numeros = /^[#\d.,\s]+$/.test(q) ? idsDeTexto(q) : [];
            if (numeros.length) OR.push({ id: { in: numeros } });
            AND.push({ OR });
        }
        if (i.soloPagaAparte === true) {
            AND.push({
                OR: [
                    { pagaAparte: true },
                    insensible('observations', 'paga aparte'), insensible('notes', 'paga aparte'),
                    insensible('observations', 'paga tambien'), insensible('notes', 'paga tambien')
                ]
            });
        }

        const hayOtrosFiltros = AND.length > 0;
        if (!desde && !ids.length) {
            if (!hayOtrosFiltros) {
                desde = sumarDias(ctx.hoy, -6);
                hasta = ctx.hoy;
                notas.push(`Sin fechas ni filtros: se muestran los ultimos 7 dias (${desde} al ${hasta}).`);
            } else {
                notas.push('Sin fechas: se busco en todo el historial y se muestran los mas recientes primero.');
            }
        }
        if (desde && hasta) AND.push({ date: { gte: desdeDiaViaje(desde), lte: hastaDiaViaje(hasta) } });

        const where = AND.length ? { AND } : {};
        const limite = limiteDe(i.limite);
        const masRecientesPrimero = !desde && !ids.length;
        const [total, suma, viajes] = await Promise.all([
            ctx.prisma.trip.count({ where }),
            ctx.prisma.trip.aggregate({ where, _sum: { value: true } }),
            ctx.prisma.trip.findMany({
                where,
                select: SELECT_LISTA,
                orderBy: masRecientesPrimero ? [{ date: 'desc' }, { id: 'desc' }] : [{ date: 'asc' }, { id: 'asc' }],
                take: limite
            })
        ]);
        const filas = (viajes as any[]).map((t) => filaCorta(t, ctx.hoy));
        if (ids.length) {
            const vistos = new Set((viajes as any[]).map((t) => t.id));
            const faltan = ids.filter((x) => !vistos.has(x));
            if (faltan.length && total < limite) notas.push(`No aparecen: ${faltan.map((x) => '#' + x).join(', ')} (no cumplen los filtros o ya no existen; historial_de_cambios dice si se borraron).`);
        }
        if (total > filas.length) notas.push(`Hay ${total} viajes que cumplen; se muestran ${filas.length}. Pedi con mas filtros o con "limite".`);
        if (i.soloPagaAparte === true) notas.push('"Paga aparte" escrito con otras palabras o con tilde puede no aparecer.');
        return ok(sinVacios({
            total,
            mostrados: filas.length,
            sumaValor: pesos(suma && suma._sum ? suma._sum.value : 0),
            rango: desde && hasta ? { desde, hasta } : null,
            viajes: filas,
            nota: notas.length ? notas.join(' ') : null
        }));
    }
};

// ─────────────────────────────── ver_viajes ───────────────────────────────

const SELECT_DETALLE: any = {
    id: true, date: true, reparto: true, rutas: true, driver: true, provider: true, contractType: true,
    businessUnit: true, auxiliar: true, auxiliar2: true, auxiliar3: true, vehicle: true, vehicleType: true,
    isRefrigerated: true, temperature: true, zone: true, locality: true, subzona: true, tripType: true,
    priority: true, vuelta: true, distributionType: true, value: true, pagaAparte: true,
    paymentStatus: true, paymentDate: true, observations: true, notes: true, driverComments: true,
    justificacion: true, observacionChofer: true, reason: true, status: true, startedAt: true,
    completedAt: true, exitTime: true, returnTime: true, assignedMobileUser: true, isManual: true,
    unidadesAMano: true, camposExtra: true, kmDeparture: true, kmArrival: true, createdAt: true, updatedAt: true,
    tramos: { orderBy: { orden: 'asc' }, select: { orden: true, ruta: true, inicio: true, fin: true, motivo: true, cerradoPor: true } },
    stops: { orderBy: { sequence: 'asc' }, select: { id: true, sequence: true, name: true, status: true, actualArrival: true, actualDeparture: true, observations: true, failedReason: true } }
};

const SELECT_RUTA: any = {
    id: true, status: true, actualStartTime: true, actualEndTime: true, totalKm: true,
    reorderReason: true, reorderedAt: true, reorderedByDriver: true,
    vehicle: { select: { plate: true } }, driver: { select: { username: true } }
};

/** Las paradas como las devuelve /api/admin/paradas-de-viajes, leidas de la base
 *  (cuando el puente no anda). */
function paradasDeLaBase(t: any): ParadaLeida[] {
    const r = t.linkedRoute;
    if (!r || !Array.isArray(r.stops)) return [];
    return r.stops.map((p: any) => ({
        id: p.id, plan: p.plannedSequence === undefined ? null : p.plannedSequence, sec: p.sequence,
        nombre: p.client && p.client.name ? p.client.name : '', estado: p.status, ruta: p.ruta || null,
        deposito: !!p.isReturnToBase, llegada: p.actualArrival, salida: p.actualDeparture
    }));
}

const verViajes: Herramienta = {
    nombre: 'ver_viajes',
    descripcion:
        'El detalle completo de 1 a 15 viajes. Por viaje: datos (fecha, reparto, rutas, chofer, auxiliares, proveedor, contrato, ' +
        'unidad, patente, valor, paga aparte y por que, estado, estado de pago, observaciones, notas, indicaciones al chofer); ' +
        'horario: arranque y cierre reales con segundos, de donde salen (ruta o viaje), minutos, duracion "h:mm" y una ' +
        'explicacion del redondeo (sirve para "por que dice 4:35"), mas la salida y llegada cargadas a mano; tramos por ruta; ' +
        'paradas en orden (id, sec, nombre, ruta, estado, llegada y salida HH:MM, minutos en la parada, observacion y motivo); ' +
        'avisos (paradas sin hora, marcadas a saltos, cerradas en el mismo minuto, fuera del horario del viaje, sin deposito) ' +
        'y los ultimos cambios (quien y que). Si un numero no aparece puede estar borrado: mira historial_de_cambios. ' +
        'Para "por que el #9434 dice 4:35" empeza aca; si el numero que ve la persona sale del Excel (viaje partido por ' +
        'unidad, columna Costo), suma filas_del_exportable.',
    esquema: {
        type: 'object',
        properties: {
            ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 15, description: 'Numeros de viaje (1 a 15)' },
            cambios: { type: 'integer', description: 'Cuantos cambios recientes mostrar por viaje (default 5, 0 = ninguno)' }
        },
        required: ['ids'],
        additionalProperties: false
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const ids = idsDeTexto(input && input.ids);
        if (ids.length === 1) return 'Leyendo el viaje #' + ids[0];
        if (ids.length > 1 && ids.length <= 4) return 'Leyendo los viajes ' + ids.map((x) => '#' + x).join(', ');
        return `Leyendo ${ids.length} viajes`;
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        const ids = idsDeTexto(input && input.ids);
        if (!ids.length) return fallo('Falta el numero de viaje (ids).');
        if (ids.length > 15) return fallo(`Son ${ids.length} viajes: pedi de a 15 como maximo, o usa buscar_viajes para la lista corta.`);
        const porViaje = input && input.cambios !== undefined && input.cambios !== null ? Math.max(0, Math.min(20, Math.floor(Number(input.cambios) || 0))) : 5;
        const notas: string[] = [];

        // 1) Las paradas, por el endpoint de siempre
        const paradasPorViaje = new Map<number, ParadaLeida[]>();
        let sinPuente = false;
        try {
            const r = await ctx.puente.get('/api/admin/paradas-de-viajes', { ids: ids.join(',') });
            for (const v of (r && Array.isArray(r.viajes) ? r.viajes : [])) {
                paradasPorViaje.set(Number(v.id), (Array.isArray(v.paradas) ? v.paradas : []).map((p: any) => ({
                    id: p.id === undefined ? null : p.id, plan: p.plan === undefined ? null : p.plan, sec: Number(p.sec),
                    nombre: texto(p.nombre), estado: p.estado, ruta: p.ruta || null, deposito: !!p.deposito,
                    llegada: p.llegada, salida: p.salida
                })));
            }
        } catch (e: any) {
            sinPuente = true;
            notas.push('Las paradas se leyeron directo de la base (el endpoint de paradas no respondio: ' + texto(e && e.message || e) + ').');
        }

        // 2) El resto de los datos, de la base
        const select: any = {};
        for (const k of Object.keys(SELECT_DETALLE)) select[k] = SELECT_DETALLE[k];
        const selectRuta: any = {};
        for (const k of Object.keys(SELECT_RUTA)) selectRuta[k] = SELECT_RUTA[k];
        if (sinPuente) {
            selectRuta.stops = {
                orderBy: { sequence: 'asc' },
                select: { id: true, sequence: true, plannedSequence: true, status: true, ruta: true, isReturnToBase: true, actualArrival: true, actualDeparture: true, client: { select: { name: true } } }
            };
        }
        select.linkedRoute = { select: selectRuta };
        const viajes = (await ctx.prisma.trip.findMany({ where: { id: { in: ids } }, select })) as any[];
        if (sinPuente) for (const t of viajes) paradasPorViaje.set(t.id, paradasDeLaBase(t));

        // 3) Lo que el endpoint no trae de cada parada: observacion, motivo, cajones
        const rutaIds = viajes.map((t) => (t.linkedRoute ? t.linkedRoute.id : null)).filter((x) => x !== null);
        const extraParada = new Map<number, any>();
        if (rutaIds.length) {
            const ps = await ctx.prisma.stop.findMany({
                where: { routeId: { in: rutaIds } },
                select: { id: true, observations: true, reasonCode: true, retryCount: true, cratesDelivered: true, cratesRecovered: true, deliveryWithoutIssues: true }
            });
            for (const p of ps) extraParada.set(p.id, p);
        }

        // 4) Los ultimos cambios
        const cambiosPorViaje = new Map<number, any[]>();
        if (porViaje > 0) {
            try {
                const h = await leerHistorial(ctx.prisma, { ids, desde: null, hasta: null, quien: null, accion: null, limite: Math.min(LIMITE_MAXIMO, porViaje * ids.length + 5) });
                for (const r of h.registros) {
                    for (const id of r.viajes) {
                        if (ids.indexOf(id) < 0) continue;
                        const l = cambiosPorViaje.get(id) || [];
                        if (l.length < porViaje) l.push(r.resumen);
                        cambiosPorViaje.set(id, l);
                    }
                }
            } catch (e: any) {
                notas.push('No se pudo leer el historial de cambios: ' + texto(e && e.message || e));
            }
        }

        const salida: any[] = [];
        const porId = new Map<number, any>();
        for (const t of viajes) porId.set(t.id, t);
        for (const id of ids) {
            const t = porId.get(id);
            if (!t) continue;
            const dia = diaDelViaje(t.date);
            const v = ventanaDe(t);
            const estado = estadoDe(t);
            const pa = pagaAparteDe(t);
            const r = t.linkedRoute || null;
            const paradas = paradasPorViaje.get(id) || [];

            const avisos = revisarParadas(paradas, v, estado === 'cerrado', dia);
            if (!v.arranque) avisos.push('No tiene hora de arranque real.');
            if (estado === 'cerrado' && !v.cierre) avisos.push('Esta cerrado pero no tiene hora de cierre real.');
            if (estado !== 'cerrado' && estado !== 'cancelado' && dia && dia < ctx.hoy) avisos.push(`Es del ${dia} y sigue sin cerrar (${estado}).`);
            if (v.arranque && t.exitTime) {
                const dif = Math.abs(Math.round((new Date(t.exitTime).getTime() - v.arranque.getTime()) / 60000));
                if (dif >= 20) avisos.push(`La salida cargada a mano (${horaBA(t.exitTime, dia)}) y el arranque real (${horaBA(v.arranque, dia)}) difieren ${aHorasMinutos(dif)}.`);
            }
            if (!r && !(t.stops && t.stops.length)) avisos.push('No tiene ruta vinculada: no hay paradas ni horario del recorrido.');

            const listaParadas = paradas.slice().sort((a, b) => a.sec - b.sec).map((p) => {
                const x = p.id !== null ? extraParada.get(p.id) : null;
                const cajones = x && (x.cratesDelivered !== null || x.cratesRecovered !== null)
                    ? `dejo ${x.cratesDelivered === null ? '-' : x.cratesDelivered}, recupero ${x.cratesRecovered === null ? '-' : x.cratesRecovered}` : null;
                return sinVacios({
                    id: p.id,
                    sec: p.sec,
                    plan: p.plan !== null && p.plan !== p.sec ? p.plan : null,
                    nombre: p.nombre,
                    ruta: p.ruta,
                    deposito: p.deposito ? true : null,
                    estado: etiquetaParada(p.estado, p.deposito),
                    llegada: horaBA(p.llegada, dia),
                    salida: horaBA(p.salida, dia),
                    min: p.llegada && p.salida ? Math.round((new Date(p.salida).getTime() - new Date(p.llegada).getTime()) / 60000) : null,
                    obs: x ? x.observations : null,
                    motivo: x ? x.reasonCode : null,
                    reintentos: x && x.retryCount ? x.retryCount : null,
                    cajones
                });
            });
            // Viajes viejos: paradas en TripStop, sin ruta
            const paradasViejas = !paradas.length && Array.isArray(t.stops) && t.stops.length
                ? t.stops.map((p: any) => sinVacios({
                    sec: p.sequence, nombre: p.name, estado: etiquetaParada(p.status, false),
                    llegada: horaBA(p.actualArrival, dia), salida: horaBA(p.actualDeparture, dia),
                    obs: p.observations, motivo: p.failedReason
                })) : [];

            const reales = paradas.filter((p) => !p.deposito);
            const extras = t.camposExtra && typeof t.camposExtra === 'object' && Object.keys(t.camposExtra).length ? t.camposExtra : null;
            salida.push(sinVacios({
                id: t.id,
                fecha: dia,
                dia: dia ? diaDeLaSemana(dia) : null,
                reparto: t.reparto,
                rutas: rutasDe(t),
                chofer: t.driver,
                auxiliares: auxiliaresDe(t),
                proveedor: t.provider,
                contrato: t.contractType,
                unidad: t.businessUnit,
                unidadesAMano: t.unidadesAMano ? true : null,
                tipo: t.tripType,
                zona: t.zone,
                localidad: t.locality,
                subzona: t.subzona,
                vuelta: t.vuelta,
                patente: (r && r.vehicle && r.vehicle.plate) || t.vehicle,
                tipoDeVehiculo: t.vehicleType,
                refrigerado: t.isRefrigerated ? true : null,
                temperatura: t.temperature,
                usuarioApp: t.assignedMobileUser,
                cuentaDeLaRuta: r && r.driver ? r.driver.username : null,
                manual: t.isManual ? true : null,
                valor: pesos(t.value),
                pagaAparte: pa.paga,
                pagaAparteMotivo: pa.motivo,
                estado,
                estadoCodigo: t.status,
                estadoDePago: t.paymentStatus,
                fechaDePago: t.paymentDate ? diaDelViaje(t.paymentDate) : null,
                horario: sinVacios({
                    arranque: horaBA(v.arranque, dia, true),
                    cierre: horaBA(v.cierre, dia, true),
                    origen: v.origen,
                    minutos: v.minutos,
                    duracion: aHorasMinutos(v.minutos),
                    explicacion: explicarDuracion(v, dia),
                    salidaCargada: horaBA(t.exitTime, dia),
                    llegadaCargada: horaBA(t.returnTime, dia),
                    duracionCargada: aHorasMinutos(minutosEntre(t.exitTime, t.returnTime)),
                    km: r && r.totalKm ? Math.round(r.totalKm * 10) / 10 : null,
                    kmSalida: t.kmDeparture,
                    kmLlegada: t.kmArrival
                }),
                tramos: (t.tramos || []).map((x: any) => sinVacios({
                    orden: x.orden, ruta: x.ruta, inicio: horaBA(x.inicio, dia), fin: horaBA(x.fin, dia),
                    duracion: aHorasMinutos(minutosEntre(x.inicio, x.fin)), cerradoPor: x.cerradoPor, motivo: x.motivo
                })),
                resumenParadas: paradas.length ? sinVacios({
                    total: reales.length,
                    entregadas: reales.filter((p) => mayus(p.estado) === 'COMPLETED').length,
                    noEntregadas: reales.filter((p) => mayus(p.estado) === 'UNDELIVERABLE').length || null,
                    sinMarcar: reales.filter((p) => HECHAS.indexOf(mayus(p.estado)) < 0).length || null,
                    conDeposito: paradas.some((p) => p.deposito)
                }) : null,
                paradas: listaParadas.length ? listaParadas : paradasViejas,
                paradasViejas: paradasViejas.length ? 'Viaje sin ruta vinculada: las paradas son las del formato viejo.' : null,
                reordenoElChofer: r && r.reorderReason ? `${texto(r.reorderedByDriver) || 'el chofer'} (${fechaHoraBA(r.reorderedAt) || '?'}): ${r.reorderReason}` : null,
                avisos,
                observaciones: t.observations,
                notas: t.notes,
                indicacionesAlChofer: t.observacionChofer,
                comentariosDelChofer: t.driverComments,
                justificacion: t.justificacion,
                motivo: t.reason,
                camposExtra: extras,
                creado: fechaHoraBA(t.createdAt),
                ultimaModificacion: fechaHoraBA(t.updatedAt),
                ultimosCambios: porViaje > 0 ? (cambiosPorViaje.get(id) || []) : null
            }));
        }
        const noEncontrados = ids.filter((x) => !porId.has(x));
        if (noEncontrados.length) notas.push(`No existen: ${noEncontrados.map((x) => '#' + x).join(', ')}. Pueden estar borrados: historial_de_cambios lo dice.`);
        notas.push('La duracion se calcula con segundos: puede diferir 1 minuto de restar las horas HH:MM que se ven.');
        return ok(sinVacios({
            viajes: salida,
            noEncontrados,
            nota: notas.join(' ')
        }));
    }
};

// ─────────────────────────────── historial_de_cambios ───────────────────────────────

const historialDeCambios: Herramienta = {
    nombre: 'historial_de_cambios',
    descripcion:
        'Quien cambio que en los viajes, sacado del registro de auditoria. Dos formas: por viajes (ids: trae los cambios de ' +
        'esos viajes, de sus paradas, de los horarios de su ruta y los cambios en lote que los tocaron, como la tarifa del dia ' +
        'o un pago marcado) o por rango de fechas (desde/hasta: todo lo que se cambio esos dias). Se puede filtrar por quien ' +
        '(nombre del usuario, contiene) y accion (alta, cambio, borrado). Cada registro: cuando (YYYY-MM-DD HH:MM de Buenos ' +
        'Aires), quien, accion, sobre que (viaje, paradas, ruta), viajes tocados y los campos que cambiaron con antes y despues ' +
        '(o el pedazo del cambio en lote que habla de ese viaje). Sirve para "quien borro el #10623", "quien le cambio el valor", ' +
        '"que se toco ayer". Del mas nuevo al mas viejo. Sin viajes ni fechas trae los ultimos 7 dias.',
    esquema: {
        type: 'object',
        properties: {
            ids: { type: 'array', items: { type: 'integer' }, maxItems: 30, description: 'Numeros de viaje (hasta 30)' },
            desde: { type: 'string', description: 'Desde este dia (cuando se hizo el cambio), YYYY-MM-DD' },
            hasta: { type: 'string', description: 'Hasta este dia inclusive, YYYY-MM-DD' },
            quien: { type: 'string', description: 'Nombre del usuario que hizo el cambio, o parte' },
            accion: { type: 'string', enum: ['alta', 'cambio', 'borrado'], description: 'alta = se creo, cambio = se edito, borrado = se borro' },
            limite: { type: 'integer', description: 'Cuantos registros (default 50, maximo 300)' }
        },
        additionalProperties: false
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        const ids = idsDeTexto(input && input.ids);
        if (ids.length === 1) return 'Mirando quién tocó el viaje #' + ids[0];
        if (ids.length > 1) return `Mirando los cambios de ${ids.length} viajes`;
        if (input && input.desde) return 'Mirando los cambios desde el ' + fechaCorta(input.desde);
        return 'Mirando los cambios recientes';
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        const i = input || {};
        const ids = idsDeTexto(i.ids);
        if (ids.length > 30) return fallo('Son demasiados viajes: pedi de a 30.');
        for (const campo of ['desde', 'hasta']) {
            if (i[campo] !== undefined && i[campo] !== null && i[campo] !== '' && !esFecha(i[campo])) return fallo(`"${campo}" tiene que ser una fecha YYYY-MM-DD.`);
        }
        let desde: string | null = esFecha(i.desde) ? i.desde : null;
        const hasta: string | null = esFecha(i.hasta) ? i.hasta : null;
        if (desde && hasta && desde > hasta) return fallo(`"desde" (${desde}) es posterior a "hasta" (${hasta}).`);
        let accion: string | null = null;
        if (texto(i.accion)) {
            accion = ACCIONES[texto(i.accion).toLowerCase()] || null;
            if (!accion) return fallo('"accion" puede ser alta, cambio o borrado.');
        }
        const notas: string[] = [];
        if (!ids.length && !desde) {
            desde = sumarDias(hasta || ctx.hoy, -6);
            notas.push(`Sin viajes ni fechas: se miran los cambios desde el ${desde}.`);
        }
        const limite = limiteDe(i.limite);
        const h = await leerHistorial(ctx.prisma, { ids: ids.length ? ids : null, desde, hasta, quien: texto(i.quien) || null, accion, limite });
        if (h.hayMas) notas.push('Hay mas cambios: pedi con fechas, quien o un limite mas alto.');
        if (ids.length) {
            const conAlgo = new Set<number>();
            for (const r of h.registros) for (const v of r.viajes) conAlgo.add(v);
            const sinNada = ids.filter((x) => !conAlgo.has(x));
            if (sinNada.length) notas.push(`Sin cambios registrados para ${sinNada.map((x) => '#' + x).join(', ')}.`);
        }
        notas.push('Los cambios que hace la app del chofer (llegadas, salidas) no siempre quedan en este registro.');
        return ok(sinVacios({
            mostrados: h.registros.length,
            cambios: h.registros.map((r) => r.resumen),
            nota: notas.join(' ')
        }));
    }
};

// ─────────────────────────────── viajes_del_chofer_en_el_dia ───────────────────────────────

const SELECT_DEL_DIA: any = {
    id: true, date: true, reparto: true, rutas: true, driver: true, provider: true, contractType: true,
    businessUnit: true, value: true, pagaAparte: true, observations: true, notes: true, status: true,
    startedAt: true, completedAt: true, exitTime: true, returnTime: true,
    auxiliar: true, auxiliar2: true, auxiliar3: true, isManual: true, assignedMobileUser: true,
    linkedRoute: { select: { actualStartTime: true, actualEndTime: true, stops: { select: { status: true, isReturnToBase: true } } } },
    _count: { select: { stops: true } }
};

const viajesDelChoferEnElDia: Herramienta = {
    nombre: 'viajes_del_chofer_en_el_dia',
    descripcion:
        'Todos los viajes de UN chofer en UN dia, en orden de arranque: reparto, unidad, contrato, proveedor, estado, arranque, ' +
        'cierre, duracion "h:mm", valor, paga aparte y que papel tiene en la tarifa del dia (para tercerizados: la tarifa es por ' +
        'dia y la lleva el primer viaje del dia por hora de arranque que no paga aparte; los demas van en $0 salvo los que pagan ' +
        'aparte). Marca cual lleva la tarifa, avisa si la plata no sigue esa regla, y lista las superposiciones de horario entre ' +
        'sus viajes (dos viajes abiertos a la vez). Tambien da los totales del dia y los viajes donde esa persona fue auxiliar. ' +
        'Si el nombre no coincide exacto, prueba con nombres parecidos de ese dia. Usala para ver el dia entero de un chofer ' +
        '(orden, horarios, superposiciones); para la cuenta de la tarifa con la tabla del mes y la simulacion del sistema, tarifa_del_dia.',
    esquema: {
        type: 'object',
        properties: {
            chofer: { type: 'string', description: 'Nombre del chofer como figura en los viajes (o parecido)' },
            fecha: { type: 'string', description: 'El dia, YYYY-MM-DD' }
        },
        required: ['chofer', 'fecha'],
        additionalProperties: false
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        return `Viendo el día ${fechaCorta(texto(input && input.fecha))} de ${texto(input && input.chofer) || 'un chofer'}`;
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        const i = input || {};
        const buscado = texto(i.chofer);
        if (!buscado) return fallo('Falta el chofer.');
        if (!esFecha(i.fecha)) return fallo('"fecha" tiene que ser un dia YYYY-MM-DD.');
        const fecha: string = i.fecha;
        const notas: string[] = [];

        // Un dia para cada lado: la fecha del viaje puede estar guardada a la
        // medianoche UTC (el dia anterior en Buenos Aires).
        const cercanos = (await ctx.prisma.trip.findMany({
            where: { date: { gte: desdeDiaViaje(sumarDias(fecha, -1)), lte: hastaDiaViaje(sumarDias(fecha, 1)) } },
            select: SELECT_DEL_DIA
        }) as any[]).filter((t) => diaDelViaje(t.date) === fecha);

        const clave = nombreComparable(buscado);
        let nombre = buscado;
        let delChofer = cercanos.filter((t) => nombreComparable(t.driver) === clave);
        if (!delChofer.length) {
            // Nombres parecidos de ese dia
            const puntajes = new Map<string, number>();
            for (const t of cercanos) {
                const n = texto(t.driver);
                if (!n || puntajes.has(n)) continue;
                const p = parecido(buscado, n);
                if (p !== null) puntajes.set(n, p);
            }
            const candidatos = Array.from(puntajes.keys()).sort((a, b) => (puntajes.get(a) as number) - (puntajes.get(b) as number));
            const mejores = candidatos.filter((n) => (puntajes.get(n) as number) <= 2);
            if (mejores.length === 1 || (candidatos.length === 1)) {
                nombre = mejores.length === 1 ? mejores[0] : candidatos[0];
                notas.push(`No hay viajes con "${buscado}" exacto ese dia: se tomo "${nombre}".`);
                delChofer = cercanos.filter((t) => nombreComparable(t.driver) === nombreComparable(nombre));
            } else {
                const comoAux = cercanos.filter((t) => [t.auxiliar, t.auxiliar2, t.auxiliar3].some((a: any) => nombreComparable(a) === clave));
                return ok(sinVacios({
                    chofer: buscado,
                    fecha,
                    viajes: [],
                    parecidosEseDia: candidatos.slice(0, 10).map((n) => ({ nombre: n, parecido: textoParecido(puntajes.get(n) as number) })),
                    comoAuxiliar: comoAux.map((t) => filaCorta(t, ctx.hoy)),
                    viajesEseDia: cercanos.length,
                    nota: candidatos.length
                        ? 'No hay viajes con ese chofer exacto ese dia. Hay nombres parecidos: elegi uno y volve a preguntar.'
                        : 'No hay viajes con ese chofer ese dia (ni nombres parecidos). Proba buscar_personas o buscar_viajes con otra fecha.'
                }));
            }
        } else {
            nombre = texto(delChofer[0].driver);
        }

        // ── La tarifa del dia, con la misma regla que recalcularTarifaDelDia ──
        const nombreTarifa = mayus(nombre);
        const terc = delChofer.filter((t) => mayus(t.contractType) === 'TERCERIZADO' && mayus(t.driver) === nombreTarifa);
        const arranqueTarifa = (t: any) => {
            const v = t.linkedRoute && t.linkedRoute.actualStartTime ? t.linkedRoute.actualStartTime : t.exitTime;
            const n = v ? new Date(v).getTime() : NaN;
            return isFinite(n) ? n : Infinity;
        };
        const candidatosTarifa = terc.filter((t) => !pagaAparteDe(t).paga)
            .sort((a, b) => arranqueTarifa(a) - arranqueTarifa(b) || a.id - b.id);
        const primero: number | null = candidatosTarifa.length ? candidatosTarifa[0].id : null;
        const avisos: string[] = [];

        const ordenados = delChofer.slice().sort((a, b) => {
            const x = ventanaDe(a).arranque;
            const y = ventanaDe(b).arranque;
            return (x ? x.getTime() : Infinity) - (y ? y.getTime() : Infinity) || a.id - b.id;
        });
        const filas = ordenados.map((t) => {
            const fila = filaCorta(t, ctx.hoy);
            delete fila.fecha;
            if (nombreComparable(fila.chofer) === nombreComparable(nombre)) delete fila.chofer;
            const pa = pagaAparteDe(t);
            const esTerc = mayus(t.contractType) === 'TERCERIZADO';
            const valor = pesos(t.value);
            let tarifa: string;
            if (!esTerc) tarifa = 'no aplica (no es tercerizado: no se paga por dia)';
            else if (mayus(t.driver) !== nombreTarifa) tarifa = 'no entra en la cuenta: el chofer esta escrito distinto';
            else if (pa.paga) tarifa = 'paga aparte: cobra su propio valor';
            else if (t.id === primero) tarifa = 'lleva la tarifa del dia';
            else tarifa = `va en $0: la tarifa del dia la lleva el #${primero}`;
            fila.tarifaDelDia = tarifa;
            if (pa.paga) fila.pagaAparteMotivo = pa.motivo;

            if (esTerc && mayus(t.driver) === nombreTarifa) {
                if (t.id === primero && valor <= 0) avisos.push(`#${t.id} deberia llevar la tarifa del dia y esta en $0.`);
                if (!pa.paga && t.id !== primero && valor > 0) avisos.push(`#${t.id} tiene ${plata(valor)} pero no es el primero del dia: deberia ir en $0 (la tarifa la lleva el #${primero}), salvo que pague aparte.`);
                if (pa.paga && valor <= 0) avisos.push(`#${t.id} paga aparte pero esta en $0.`);
            }
            return fila;
        });
        if (terc.length && terc.some((t) => arranqueTarifa(t) === Infinity)) {
            avisos.push('Hay viajes tercerizados sin hora de arranque: para la tarifa del dia quedan ultimos.');
        }
        const provs = Array.from(new Set(delChofer.map((t) => texto(t.provider)).filter(Boolean)));
        if (provs.length > 1) avisos.push(`El mismo dia figura con proveedores distintos: ${provs.join(', ')}.`);
        const contratos = Array.from(new Set(delChofer.map((t) => texto(t.contractType)).filter(Boolean)));
        if (contratos.length > 1) avisos.push(`El mismo dia figura con contratos distintos: ${contratos.join(', ')}.`);

        // ── Superposiciones de horario ──
        const tramos = ordenados.map((t) => {
            const v = ventanaDe(t);
            const abierto = !!v.arranque && !v.cierre && estadoDe(t) !== 'cancelado';
            return { id: t.id, a: v.arranque ? v.arranque.getTime() : NaN, c: v.cierre ? v.cierre.getTime() : (abierto ? Infinity : NaN), abierto };
        }).filter((x) => isFinite(x.a) && !isNaN(x.c));
        const superposiciones: any[] = [];
        for (let x = 0; x < tramos.length; x++) {
            for (let y = x + 1; y < tramos.length; y++) {
                const desde = Math.max(tramos[x].a, tramos[y].a);
                const hasta = Math.min(tramos[x].c, tramos[y].c);
                if (hasta - desde < 60000) continue;
                superposiciones.push(sinVacios({
                    viajes: [tramos[x].id, tramos[y].id],
                    desde: horaBA(desde, fecha),
                    hasta: isFinite(hasta) ? horaBA(hasta, fecha) : 'sigue abierto',
                    minutos: isFinite(hasta) ? Math.round((hasta - desde) / 60000) : null,
                    duracion: isFinite(hasta) ? aHorasMinutos(Math.round((hasta - desde) / 60000)) : null,
                    nota: tramos[x].abierto || tramos[y].abierto ? 'uno de los dos no tiene cierre' : null
                }));
            }
        }
        if (superposiciones.length) avisos.push('Tiene viajes que se pisan en el horario: esas horas cuentan dos veces.');

        // ── Totales ──
        const ventanas = ordenados.map((t) => ventanaDe(t));
        const minutosSumados = ventanas.reduce((s, v) => s + (v.minutos || 0), 0);
        const arranques = ventanas.map((v) => (v.arranque ? v.arranque.getTime() : NaN)).filter((n) => isFinite(n));
        const cierres = ventanas.map((v) => (v.cierre ? v.cierre.getTime() : NaN)).filter((n) => isFinite(n));
        const jornada = arranques.length && cierres.length ? {
            desde: horaBA(Math.min.apply(null, arranques), fecha),
            hasta: horaBA(Math.max.apply(null, cierres), fecha),
            duracion: aHorasMinutos(minutosEntre(Math.min.apply(null, arranques), Math.max.apply(null, cierres)))
        } : null;

        const comoAuxiliar = cercanos
            .filter((t) => [t.auxiliar, t.auxiliar2, t.auxiliar3].some((a: any) => nombreComparable(a) === nombreComparable(nombre)))
            .map((t) => {
                const v = ventanaDe(t);
                return sinVacios({ id: t.id, reparto: t.reparto, chofer: t.driver, arranque: horaBA(v.arranque, fecha), cierre: horaBA(v.cierre, fecha), duracion: aHorasMinutos(v.minutos) });
            });

        return ok(sinVacios({
            chofer: nombre,
            fecha,
            dia: diaDeLaSemana(fecha),
            viajes: filas,
            tarifaDelDia: terc.length ? {
                viaje: primero,
                regla: 'Tercerizado: la tarifa es por dia. La lleva el primer viaje del dia (por hora de arranque de la ruta, o la salida cargada si no hay) que no paga aparte; los demas van en $0 salvo los que pagan aparte.'
            } : null,
            superposiciones,
            avisos,
            totales: sinVacios({
                viajes: filas.length,
                valor: delChofer.reduce((s, t) => s + pesos(t.value), 0),
                minutosSumados,
                duracionSumada: aHorasMinutos(minutosSumados),
                jornada
            }),
            comoAuxiliar,
            nota: notas.length ? notas.join(' ') : null
        }));
    }
};

// ─────────────────────────────── buscar_personas ───────────────────────────────

interface NombreEnViajes { nombre: string; viajes: number; primero: string; ultimo: string; }

/** Los nombres escritos en un campo de los viajes, con cuantos viajes y desde/hasta. */
async function nombresEnViajes(prisma: PrismaClient, campo: string, whereFecha: any): Promise<NombreEnViajes[]> {
    const where: any = { [campo]: { not: null } };
    if (whereFecha) where.date = whereFecha;
    const filas: any[] = await (prisma.trip as any).groupBy({
        by: [campo], where, _count: { _all: true }, _min: { date: true }, _max: { date: true }
    });
    return filas.map((f) => ({
        nombre: texto(f[campo]),
        viajes: f._count && f._count._all ? f._count._all : 0,
        primero: diaDelViaje(f._min ? f._min.date : null),
        ultimo: diaDelViaje(f._max ? f._max.date : null)
    })).filter((x) => x.nombre);
}

/** Junta varias listas por nombre exacto (los tres auxiliares). */
function juntarNombres(listas: NombreEnViajes[][]): NombreEnViajes[] {
    const m = new Map<string, NombreEnViajes>();
    for (const l of listas) {
        for (const x of l) {
            const p = m.get(x.nombre);
            if (!p) { m.set(x.nombre, { nombre: x.nombre, viajes: x.viajes, primero: x.primero, ultimo: x.ultimo }); continue; }
            p.viajes += x.viajes;
            if (x.primero && (!p.primero || x.primero < p.primero)) p.primero = x.primero;
            if (x.ultimo && (!p.ultimo || x.ultimo > p.ultimo)) p.ultimo = x.ultimo;
        }
    }
    return Array.from(m.values());
}

const TIPOS_PERSONA = ['chofer', 'auxiliar', 'proveedor', 'usuario_app', 'todos'];

const buscarPersonas: Herramienta = {
    nombre: 'buscar_personas',
    descripcion:
        'Busca nombres parecidos de personas y proveedores en todo el sistema, sin distinguir mayusculas ni tildes y ' +
        'tolerando 1 o 2 letras de diferencia. Devuelve: fichas de personal (cuentas: usuario, nombre, rol, activo, contrato ' +
        'propio/tercerizado, proveedor de la ficha), proveedores dados de alta, y como esta escrito el nombre en los viajes ' +
        '(como chofer, como auxiliar, como proveedor y como usuario de la app) con cuantos viajes y primer/ultimo dia. Para ' +
        'los choferes que coinciden: con que proveedor y contrato figuran en sus viajes, y a que cuenta de la app resuelve el ' +
        'nombre. Usala antes de filtrar por nombre, cuando un nombre no aparece, o para detectar a la misma persona escrita ' +
        'de dos formas ("ALAM AMO" / "ALAN AMO").',
    esquema: {
        type: 'object',
        properties: {
            texto: { type: 'string', description: 'Nombre o parte del nombre a buscar' },
            tipo: { type: 'string', enum: TIPOS_PERSONA, description: 'Donde buscar (default todos)' },
            desde: { type: 'string', description: 'Solo viajes desde este dia, YYYY-MM-DD (opcional)' },
            hasta: { type: 'string', description: 'Solo viajes hasta este dia, YYYY-MM-DD (opcional)' },
            limite: { type: 'integer', description: 'Cuantos por grupo (default 50, maximo 300)' }
        },
        required: ['texto'],
        additionalProperties: false
    },
    tipo: 'lectura',
    etiqueta(input: any): string {
        return 'Buscando a "' + texto(input && input.texto) + '"';
    },
    async ejecutar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
        const i = input || {};
        const q = texto(i.texto);
        if (nombreComparable(q).length < 2) return fallo('Escribi al menos 2 letras del nombre.');
        const tipo = texto(i.tipo).toLowerCase() || 'todos';
        if (TIPOS_PERSONA.indexOf(tipo) < 0) return fallo(`"tipo" puede ser: ${TIPOS_PERSONA.join(', ')}.`);
        for (const campo of ['desde', 'hasta']) {
            if (i[campo] !== undefined && i[campo] !== null && i[campo] !== '' && !esFecha(i[campo])) return fallo(`"${campo}" tiene que ser una fecha YYYY-MM-DD.`);
        }
        const desde = esFecha(i.desde) ? i.desde : null;
        const hasta = esFecha(i.hasta) ? i.hasta : null;
        const whereFecha = desde || hasta ? sinVacios({ gte: desde ? desdeDiaViaje(desde) : null, lte: hasta ? hastaDiaViaje(hasta) : null }) : null;
        const limite = limiteDe(i.limite);
        const quiere = (t: string) => tipo === 'todos' || tipo === t;
        const notas: string[] = [];

        /** Se queda con los que se parecen, del mas parecido al menos. */
        const filtrar = <T>(lista: T[], nombreDe: (x: T) => string[], viajesDe: (x: T) => number) => {
            const salida: Array<{ x: T; p: number }> = [];
            for (const x of lista) {
                let mejor: number | null = null;
                for (const n of nombreDe(x)) {
                    const p = parecido(q, n);
                    if (p !== null && (mejor === null || p < mejor)) mejor = p;
                }
                if (mejor !== null) salida.push({ x, p: mejor });
            }
            salida.sort((a, b) => a.p - b.p || viajesDe(b.x) - viajesDe(a.x));
            return salida.slice(0, limite);
        };
        const comoFila = (r: { x: NombreEnViajes; p: number }) => sinVacios({
            nombre: r.x.nombre, viajes: r.x.viajes, primero: r.x.primero, ultimo: r.x.ultimo, parecido: textoParecido(r.p)
        });

        const resultado: Record<string, any> = { buscado: q };

        // Fichas de personal (cuentas)
        if (quiere('chofer') || quiere('auxiliar') || quiere('usuario_app')) {
            const usuarios = await ctx.prisma.user.findMany({
                select: { username: true, fullName: true, role: true, active: true, contractType: true, payType: true, provider: { select: { name: true } } }
            });
            resultado.fichasDePersonal = filtrar(usuarios as any[], (u: any) => [u.fullName, u.username], () => 0).map((r: any) => sinVacios({
                usuario: r.x.username,
                nombre: r.x.fullName,
                rol: r.x.role,
                activo: r.x.active !== false,
                contrato: r.x.contractType,
                proveedor: r.x.provider ? r.x.provider.name : null,
                pago: r.x.payType,
                parecido: textoParecido(r.p)
            }));
        }
        // Proveedores dados de alta
        if (quiere('proveedor') || quiere('chofer')) {
            const provs = await ctx.prisma.provider.findMany({ select: { name: true, active: true } });
            resultado.proveedores = filtrar(provs as any[], (p: any) => [p.name], () => 0)
                .map((r: any) => ({ nombre: r.x.name, activo: r.x.active !== false, parecido: textoParecido(r.p) }));
        }
        // Como esta escrito en los viajes
        let choferes: Array<{ x: NombreEnViajes; p: number }> = [];
        if (quiere('chofer')) {
            choferes = filtrar(await nombresEnViajes(ctx.prisma, 'driver', whereFecha), (x) => [x.nombre], (x) => x.viajes);
            resultado.comoChofer = choferes.map(comoFila);
        }
        if (quiere('auxiliar')) {
            const aux = juntarNombres([
                await nombresEnViajes(ctx.prisma, 'auxiliar', whereFecha),
                await nombresEnViajes(ctx.prisma, 'auxiliar2', whereFecha),
                await nombresEnViajes(ctx.prisma, 'auxiliar3', whereFecha)
            ]);
            resultado.comoAuxiliar = filtrar(aux, (x) => [x.nombre], (x) => x.viajes).map(comoFila);
        }
        if (quiere('proveedor') || quiere('chofer')) {
            resultado.comoProveedorEnViajes = filtrar(await nombresEnViajes(ctx.prisma, 'provider', whereFecha), (x) => [x.nombre], (x) => x.viajes).map(comoFila);
        }
        if (quiere('usuario_app') || quiere('chofer')) {
            resultado.comoUsuarioApp = filtrar(await nombresEnViajes(ctx.prisma, 'assignedMobileUser', whereFecha), (x) => [x.nombre], (x) => x.viajes).map(comoFila);
        }

        // Para los choferes que coinciden: proveedor y contrato con que figuran
        const top = choferes.filter((c) => c.p <= 2).slice(0, 5).map((c) => c.x.nombre);
        if (top.length) {
            const where: any = { driver: { in: top } };
            if (whereFecha) where.date = whereFecha;
            const filas: any[] = await (ctx.prisma.trip as any).groupBy({ by: ['driver', 'provider', 'contractType'], where, _count: { _all: true }, _max: { date: true } });
            resultado.proveedorYContratoEnSusViajes = filas
                .map((f) => sinVacios({
                    chofer: f.driver, proveedor: texto(f.provider) || '(sin proveedor)', contrato: texto(f.contractType) || '(sin contrato)',
                    viajes: f._count ? f._count._all : 0, ultimo: diaDelViaje(f._max ? f._max.date : null)
                }))
                .sort((a, b) => String(a.chofer).localeCompare(String(b.chofer), 'es') || b.viajes - a.viajes);

            // A que cuenta de la app resuelve el nombre (endpoint de siempre)
            try {
                const r = await ctx.puente.get('/api/admin/buscar-chofer', { nombre: top[0] });
                if (r) {
                    resultado.cuentaDelChofer = sinVacios({
                        nombre: top[0],
                        cuenta: r.encontrada ? sinVacios({ usuario: r.encontrada.username, nombre: r.encontrada.fullName, rol: r.encontrada.role }) : null,
                        sinCuenta: r.encontrada ? null : 'El nombre no resuelve a ninguna cuenta de chofer: al asignarlo el sistema crearia una nueva.',
                        viajes: r.viajes,
                        viajesConRuta: r.viajesConRuta,
                        rutasEnOtraCuenta: Array.isArray(r.rutasEnOtraCuenta) && r.rutasEnOtraCuenta.length ? r.rutasEnOtraCuenta.length : null,
                        ejemplosEnOtraCuenta: Array.isArray(r.rutasEnOtraCuenta) ? r.rutasEnOtraCuenta.slice(0, 5) : null,
                        notaCuenta: Array.isArray(r.rutasEnOtraCuenta) && r.rutasEnOtraCuenta.length
                            ? 'Viajes cuya ruta va a otra cuenta de la app. Es normal si se manejan con el celular del reparto (usuario de la app, p. ej. "R13"); es un problema solo si el chofer usa su propio celular.'
                            : null
                    });
                }
            } catch (e: any) {
                notas.push('No se pudo ver a que cuenta resuelve el chofer: ' + texto(e && e.message || e));
            }
        }

        // Misma persona (o el mismo proveedor) escrita distinto
        const grupos: Array<[string, any[] | undefined]> = [
            ['como chofer en los viajes', resultado.comoChofer],
            ['como proveedor en los viajes', resultado.comoProveedorEnViajes],
            ['en los proveedores dados de alta', resultado.proveedores],
            ['como auxiliar en los viajes', resultado.comoAuxiliar]
        ];
        for (const [donde, lista] of grupos) {
            if (!Array.isArray(lista)) continue;
            const casiIguales: string[] = lista.filter((x) => x.parecido !== 'una palabra parecida').map((x) => texto(x.nombre));
            if (casiIguales.length < 2) continue;
            const normales = new Set(casiIguales.map(nombreComparable));
            if (normales.size > 1) notas.push(`Hay varias formas parecidas ${donde} (${casiIguales.slice(0, 5).join(' / ')}): puede ser la misma persona o proveedor escrito distinto, o personas distintas con nombre parecido.`);
            else notas.push(`${donde}: el mismo nombre escrito con distintas mayusculas, tildes o espacios (${casiIguales.slice(0, 5).join(' / ')}).`);
        }
        let encontrados = 0;
        for (const k of Object.keys(resultado)) if (Array.isArray(resultado[k])) encontrados += resultado[k].length;
        if (!encontrados) notas.push('No aparece nadie parecido. Proba con una sola palabra del nombre o del apellido.');
        if (notas.length) resultado.nota = notas.join(' ');
        return ok(sinVacios(resultado));
    }
};

// ─────────────────────────────── La lista ───────────────────────────────

export const HERRAMIENTAS_VIAJES: Herramienta[] = [
    buscarViajes,
    verViajes,
    historialDeCambios,
    viajesDelChoferEnElDia,
    buscarPersonas
];
