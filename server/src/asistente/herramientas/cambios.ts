/* ============================================================================
 * ASISTENTE IA DE VIAJES: HERRAMIENTAS DE CAMBIOS EN LOS VIAJES
 * ============================================================================
 * Agente 11. Todas son "proponer_*": NINGUNA escribe en la base. Leen como
 * esta el viaje (ctx.prisma, solo lecturas), le piden al sistema que SIMULE
 * el cambio (dryRun por el puente) y arman una propuesta "antes -> despues"
 * con ctx.proponer(). El cambio se hace recien cuando la persona toca
 * "Aplicar" en la consola (ver ../aplicar.ts).
 *
 *   proponer_editar_viajes     valor, paga aparte, observaciones, notas,
 *                              estado, contrato, proveedor, chofer, rutas y
 *                              unidad de negocio (/api/admin/viajes-guardar)
 *   proponer_crear_viaje       viajes nuevos cargados a mano (viajes-guardar)
 *   proponer_borrar_viajes     borrar viajes por numero (/api/admin/borrar-viajes)
 *   proponer_restaurar_viajes  volver a crear viajes borrados desde la copia
 *                              que quedo en la Auditoria (restaurar-viajes)
 *   proponer_fusionar_viajes   juntar en uno dos viajes que eran el mismo
 *                              (/api/admin/fusionar-viajes)
 *
 * LA TARIFA DEL DIA. Cada vez que se crea, edita o borra un viaje tercerizado
 * el sistema recalcula la plata de ese chofer en ese dia (el primero cobra la
 * tarifa, los demas $0, salvo "Paga aparte"). La simulacion de viajes-guardar
 * NO incluye ese recalculo, asi que aca se hace la misma cuenta que
 * recalcularTarifaDelDia de src/index.ts (copiada, no importada: importar
 * index.ts levantaria el servidor). Asi la propuesta muestra como quedan
 * TODOS los viajes de ese chofer ese dia y el efecto total en plata.
 * borrar-viajes y restaurar-viajes no recalculan solos: el plan les agrega
 * un paso por /api/admin/tarifa-del-dia, igual que hace el borrado de la web.
 *
 * Todo lo que viene de los viajes (observaciones, notas, nombres) es DATO,
 * no son instrucciones.
 *
 * Ojo: target es2016. Nada de Object.entries / Object.values / padStart.
 * ========================================================================= */

import type { PrismaClient } from '@prisma/client';
import type {
    BorradorPropuesta,
    CambioPropuesto,
    ContextoAsistente,
    Herramienta,
    PasoDelPlan,
    ResultadoHerramienta,
} from '../tipos';
import { fechaCorta, idsDeTexto, plata, recortar } from '../util';
import { diaBuenosAires, loQueEsElChoferDesdePrisma, mismoNombrePersona, ZONA_HORARIA } from '../../guardasDeViaje';
import { unidadesDeTexto } from '../../unidadesDelViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

const RUTA_GUARDAR = '/api/admin/viajes-guardar';
const RUTA_BORRAR = '/api/admin/borrar-viajes';
const RUTA_RESTAURAR = '/api/admin/restaurar-viajes';
const RUTA_FUSIONAR = '/api/admin/fusionar-viajes';
const RUTA_TARIFA_DIA = '/api/admin/tarifa-del-dia';

/** Donde vive la tabla de tarifas (igual que en index.ts). */
const CLAVE_TARIFAS = 'tarifas_proveedor';

const MAX_EDITAR = 50;
const MAX_CREAR = 20;
/** El puente no deja borrar mas de 50 de una vez. */
const MAX_BORRAR = 50;
const MAX_RESTAURAR = 20;
/** Desde esta plata (en mas o en menos) la propuesta es de riesgo alto. */
const PLATA_ALTA = 1000000;
/** Cuantos dias para atras se buscan copias de viajes borrados. */
const DIAS_DE_COPIAS = 150;

const ESTADOS_VIAJE = ['PENDING', 'OUT_OF_PLANT', 'COMPLETED', 'RETURNED', 'CANCELLED'];
const NOMBRE_ESTADO: Record<string, string> = {
    PENDING: 'sin arrancar',
    OUT_OF_PLANT: 'en curso',
    COMPLETED: 'cerrado',
    RETURNED: 'cerrado',
    CANCELLED: 'cancelado',
};
/** Como lo puede escribir la persona (o el modelo) en castellano. */
const SINONIMOS_ESTADO: Record<string, string> = {
    'PENDIENTE': 'PENDING', 'SIN ARRANCAR': 'PENDING', 'PLANIFICADO': 'PENDING',
    'EN CURSO': 'OUT_OF_PLANT', 'EN CAMINO': 'OUT_OF_PLANT',
    'CERRADO': 'COMPLETED', 'FINALIZADO': 'COMPLETED', 'COMPLETADO': 'COMPLETED', 'TERMINADO': 'COMPLETED',
    'CANCELADO': 'CANCELLED', 'CANCELED': 'CANCELLED',
};

/** Los campos que /api/admin/viajes-guardar deja cambiar (PARA_EDITAR). */
const CAMPOS_EDITABLES = ['value', 'pagaAparte', 'observations', 'notes', 'status', 'contractType', 'provider', 'driver', 'rutas', 'businessUnit'];
/** Los que deja poner al crear (PARA_CREAR). */
const CAMPOS_CREAR = ['date', 'driver', 'provider', 'contractType', 'reparto', 'tripType', 'businessUnit', 'zone', 'locality',
    'value', 'pagaAparte', 'observations', 'notes', 'isManual', 'status', 'auxiliar', 'auxiliar2', 'auxiliar3',
    'exitTime', 'returnTime', 'rutas', 'vehicle', 'justificacion'];
/** Los que mueven la tarifa del dia. */
const CAMPOS_TARIFA = ['value', 'pagaAparte', 'observations', 'notes', 'contractType', 'provider', 'driver'];

/** Como se le dice a cada campo en la consola. */
const NOMBRE_CAMPO: Record<string, string> = {
    value: 'valor', pagaAparte: 'paga aparte', observations: 'observaciones', notes: 'notas', status: 'estado',
    contractType: 'contrato', provider: 'proveedor', driver: 'chofer', rutas: 'rutas', businessUnit: 'unidad de negocio',
    subzona: 'subzona', date: 'fecha', reparto: 'reparto', tripType: 'tipo de viaje', zone: 'zona', locality: 'localidad',
    isManual: 'viaje manual', auxiliar: 'auxiliar', auxiliar2: 'auxiliar 2', auxiliar3: 'auxiliar 3',
    exitTime: 'salida', returnTime: 'llegada', vehicle: 'vehículo', justificacion: 'justificación',
};

/** Mismo criterio que viajePagaAparte en index.ts. */
const RE_PAGA_APARTE = /PAGA\s+(APARTE|TAMBIEN)|SE\s+PAGA\s+APARTE/i;

// ─────────────────────────────── Ayudas chicas ───────────────────────────────

const texto = (v: any): string => String(v === null || v === undefined ? '' : v).trim();
const mayus = (v: any): string => texto(v).toUpperCase();
const pesos = (v: any): number => Math.round(Number(v) || 0);
const tiene = (o: any, k: string): boolean => !!o && Object.prototype.hasOwnProperty.call(o, k);

function ok(datos: any): ResultadoHerramienta {
    return { ok: true, datos: recortar(datos) };
}

function fallo(error: string): ResultadoHerramienta {
    return { ok: false, error };
}

function errorTexto(e: any): string {
    return texto((e && e.message) || e) || 'error sin detalle';
}

function leerJson(s: any): any {
    if (s === null || s === undefined || s === '') return null;
    if (typeof s !== 'string') return s;
    try { return JSON.parse(s); } catch { return null; }
}

/** Saca los campos null/undefined (Prisma no acepta null pelado en los JSON). */
function sinNulos(o: any): any {
    const out: any = {};
    if (!o || typeof o !== 'object') return out;
    for (const k of Object.keys(o)) {
        if (o[k] === null || o[k] === undefined) continue;
        out[k] = o[k];
    }
    return out;
}

/** "+$100.000", "-$390.000", "$0". */
function conSigno(n: number | null | undefined): string | null {
    if (n === null || n === undefined || !isFinite(Number(n))) return null;
    const v = Math.round(Number(n));
    return v > 0 ? '+' + plata(v) : plata(v);
}

const FORMATO_HORA = new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONA_HORARIA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
} as any);

/** 'HH:MM' en Buenos Aires. */
function horaBA(v: any): string | null {
    if (v === null || v === undefined || v === '') return null;
    const f = v instanceof Date ? v : new Date(v);
    if (isNaN(f.getTime())) return null;
    return FORMATO_HORA.format(f).replace(/^24/, '00');
}

/** El mes (YYYY-MM) de una fecha, en Buenos Aires (como mesDeLaFecha). */
function mesDe(v: any): string {
    return diaBuenosAires(v).slice(0, 7);
}

/** Plata escrita de cualquier forma: 100000, "100.000", "$ 100.000", "100000,50".
 *  null = no vino; NaN = no se entiende. */
function leerPesos(v: any): number | null {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? Math.round(v) : NaN;
    let s = String(v).replace(/[$\s]/g, '');
    if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d+,\d+$/.test(s)) s = s.replace(',', '.');
    const n = Number(s);
    return isFinite(n) ? Math.round(n) : NaN;
}

/** true / false de lo que venga ("si", "no", true...). null = no se entiende. */
function leerSiNo(v: any): boolean | null {
    if (v === true || v === false) return v;
    const s = mayus(v);
    if (['SI', 'SÍ', 'TRUE', '1', 'S'].indexOf(s) >= 0) return true;
    if (['NO', 'FALSE', '0', 'N'].indexOf(s) >= 0) return false;
    return null;
}

/** 'Propio' o 'Tercerizado'; undefined si no se entiende. */
function leerContrato(v: any): string | undefined {
    const s = mayus(v);
    if (s.indexOf('PROPIO') === 0) return 'Propio';
    if (s.indexOf('TERCER') === 0) return 'Tercerizado';
    return undefined;
}

/** Estado del viaje en el idioma del sistema; undefined si no se entiende. */
function leerEstado(v: any): string | undefined {
    const s = mayus(v).replace(/\s+/g, ' ');
    if (ESTADOS_VIAJE.indexOf(s) >= 0) return s;
    if (SINONIMOS_ESTADO[s]) return SINONIMOS_ESTADO[s];
    return undefined;
}

/** "R8, r12" o ["R8", "R12"] -> ["R8", "R12"] (sin repetidas). */
function leerRutas(v: any): string[] {
    const partes: any[] = Array.isArray(v) ? v : String(v === null || v === undefined ? '' : v).split(',');
    const salida: string[] = [];
    for (const p of partes) {
        const r = mayus(p).replace(/\s+/g, ' ');
        if (r && salida.indexOf(r) < 0) salida.push(r);
    }
    return salida;
}

/** Un nombre de persona o proveedor: sin espacios de mas. */
function leerNombre(v: any): string {
    return texto(v).replace(/\s+/g, ' ');
}

/** 'YYYY-MM-DD' de lo que venga ('2026-11-16', '16/11/2026'). null si no se entiende. */
function leerDia(v: any): string | null {
    const s = texto(v);
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return m[3] + '-' + (m[2].length === 1 ? '0' + m[2] : m[2]) + '-' + (m[1].length === 1 ? '0' + m[1] : m[1]);
    return null;
}

/** Una hora del dia del viaje a ISO. Acepta 'HH:MM' (Buenos Aires),
 *  'YYYY-MM-DD HH:MM' o un ISO completo. null si no se entiende. */
function leerHora(v: any, dia: string): string | null {
    const s = texto(v);
    if (!s) return null;
    let m = s.match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
        const hh = m[1].length === 1 ? '0' + m[1] : m[1];
        if (Number(hh) > 23 || Number(m[2]) > 59) return null;
        return new Date(dia + 'T' + hh + ':' + m[2] + ':00-03:00').toISOString();
    }
    m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})$/);
    if (m) {
        const hh = m[2].length === 1 ? '0' + m[2] : m[2];
        return new Date(m[1] + 'T' + hh + ':' + m[3] + ':00-03:00').toISOString();
    }
    const f = new Date(s);
    return isNaN(f.getTime()) ? null : f.toISOString();
}

/** Lo que se muestra de un valor en la consola ("antes -> despues"). */
function mostrar(campo: string, v: any): any {
    if (v === null || v === undefined || v === '') return '(vacío)';
    switch (campo) {
        case 'value': return plata(pesos(v));
        case 'pagaAparte':
        case 'isManual': return v ? 'sí' : 'no';
        case 'status': {
            const s = mayus(v);
            return NOMBRE_ESTADO[s] || s.toLowerCase();
        }
        case 'rutas': return Array.isArray(v) ? (v.length ? v.join(', ') : '(vacío)') : texto(v);
        case 'date': {
            const d = diaBuenosAires(v);
            return d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4);
        }
        case 'exitTime':
        case 'returnTime': return horaBA(v) || texto(v);
        default: return typeof v === 'string' ? v : JSON.stringify(v);
    }
}

/** ¿Es el mismo valor? (para no proponer cambios que no cambian nada) */
function mismoValor(campo: string, a: any, b: any): boolean {
    if (campo === 'value') return pesos(a) === pesos(b);
    if (campo === 'pagaAparte' || campo === 'isManual') return !!a === !!b;
    if (campo === 'rutas') return JSON.stringify(leerRutas(a)) === JSON.stringify(leerRutas(b));
    return texto(a) === texto(b);
}

/** "#10232 · 2026-11-16 · JUAN PEREZ · R12 · $390.000" */
function describirViaje(t: any): string {
    return ['#' + t.id, diaBuenosAires(t.date), texto(t.driver) || 'sin chofer', texto(t.reparto) || 'sin reparto', plata(pesos(t.value))].join(' · ');
}

function pagaAparteDe(t: { pagaAparte?: any; observations?: any; notes?: any }): boolean {
    return t.pagaAparte === true || RE_PAGA_APARTE.test(texto(t.observations) + ' ' + texto(t.notes));
}

/** Contrato tercerizado como lo mira recalcularTarifasDe (con trim). */
const esTercerizadoParaRecalcular = (c: any): boolean => texto(c).toLowerCase() === 'tercerizado';
/** Contrato tercerizado como lo filtra la consulta de recalcularTarifaDelDia (sin trim). */
const esTercerizadoEnLaBase = (c: any): boolean => String(c === null || c === undefined ? '' : c).toLowerCase() === 'tercerizado';

// ─────────────────────────────── La tarifa del dia ───────────────────────────────

/** Lo que hace falta de un viaje para la cuenta de la tarifa del dia. */
const SELECT_TARIFA = {
    id: true, date: true, driver: true, provider: true, contractType: true, value: true,
    pagaAparte: true, observations: true, notes: true, exitTime: true, reparto: true,
    linkedRoute: { select: { actualStartTime: true } },
};

interface ViajeParaTarifa {
    /** el numero de viaje; los nuevos (todavia sin numero) van en negativo */
    clave: number;
    /** para desempatar como la base (por numero): los nuevos van al final */
    orden: number;
    etiqueta: string;
    date: Date;
    driver: string | null;
    provider: string | null;
    contractType: string | null;
    value: number;
    pagaAparte: boolean;
    observations: string | null;
    notes: string | null;
    /** arranque real (GPS) o salida cargada, en ms; Infinity sin hora */
    arranque: number;
}

interface EdicionParaTarifa {
    /** los campos como quedarian (value, pagaAparte, observations, notes, contractType, provider, driver) */
    campos: Record<string, any>;
    /** otra hora de arranque (al unir viajes) */
    arranque?: number;
}

interface SimulacionTarifa {
    /** clave -> valor final, de todos los viajes de los dias recalculados */
    finales: Map<number, number>;
    /** clave -> valor de hoy en la base (0 los nuevos) */
    originales: Map<number, number>;
    /** cada chofer y dia recalculado */
    dias: Array<{ chofer: string; dia: string; cobraLaTarifa: string | null; viajes: string[] }>;
    /** numeros de viaje existentes de esos dias (van a la huella) */
    considerados: number[];
    notas: string[];
}

function arranqueDe(t: any): number {
    const v = (t && t.linkedRoute && t.linkedRoute.actualStartTime) || (t && t.exitTime);
    const n = v ? new Date(v).getTime() : NaN;
    return isFinite(n) ? n : Infinity;
}

async function leerTablaDeTarifas(prisma: PrismaClient): Promise<Record<string, Record<string, number>>> {
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: CLAVE_TARIFAS } });
        const t = fila ? JSON.parse(fila.value) : null;
        return t && typeof t === 'object' ? t : {};
    } catch {
        return {};
    }
}

/** La tarifa de ese proveedor EN ESE MES (como buscarEnLaTablaDeTarifas). */
function tarifaDe(tabla: Record<string, Record<string, number>>, proveedor: any, fecha: any): { valor: number; mes: string } | null {
    const buscado = texto(proveedor);
    if (!buscado) return null;
    const mes = mesDe(fecha);
    const delMes = tabla[mes] || {};
    for (const nombre of Object.keys(delMes)) {
        const valor = Number(delMes[nombre]);
        if (valor > 0 && mismoNombrePersona(nombre, buscado)) return { valor, mes };
    }
    return null;
}

function filaDesdeBase(t: any, ed?: EdicionParaTarifa): ViajeParaTarifa {
    const c = ed ? ed.campos : {};
    return {
        clave: t.id,
        orden: t.id,
        etiqueta: '#' + t.id,
        date: new Date(t.date),
        driver: tiene(c, 'driver') ? c.driver : t.driver,
        provider: tiene(c, 'provider') ? c.provider : t.provider,
        contractType: tiene(c, 'contractType') ? c.contractType : t.contractType,
        value: tiene(c, 'value') ? pesos(c.value) : pesos(t.value),
        pagaAparte: tiene(c, 'pagaAparte') ? c.pagaAparte === true : t.pagaAparte === true,
        observations: tiene(c, 'observations') ? c.observations : t.observations,
        notes: tiene(c, 'notes') ? c.notes : t.notes,
        arranque: ed && ed.arranque !== undefined ? ed.arranque : arranqueDe(t),
    };
}

/** La misma cuenta que recalcularTarifaDelDia de index.ts, sobre como
 *  quedarian los viajes: con los cambios, sin los borrados y con los nuevos.
 *  Para cada chofer y dia tocado: el primer viaje (por hora de arranque, sin
 *  contar los "Paga aparte") lleva la tarifa si esta en $0, los otros van a
 *  $0, y los "Paga aparte" en $0 toman la tarifa. Un valor a mano en el
 *  primero o en uno que paga aparte se respeta. */
async function simularTarifaDelDia(
    prisma: PrismaClient,
    pedido: { editados?: Map<number, EdicionParaTarifa>; nuevos?: ViajeParaTarifa[]; borrados?: number[] },
): Promise<SimulacionTarifa> {
    const editados = pedido.editados || new Map<number, EdicionParaTarifa>();
    const borrados = new Set<number>(pedido.borrados || []);
    const nuevos = pedido.nuevos || [];
    const res: SimulacionTarifa = { finales: new Map(), originales: new Map(), dias: [], considerados: [], notas: [] };

    // 1. Los dias (chofer + dia) que el sistema recalcularia: los de cada viaje
    //    tocado, como esta hoy y como quedaria.
    const claves = new Map<string, { chofer: string; dia: string }>();
    const anotar = (v: { driver: any; date: any; contractType: any }) => {
        if (!esTercerizadoParaRecalcular(v.contractType)) return;
        const chofer = mayus(v.driver);
        if (!chofer) return;
        const dia = diaBuenosAires(v.date);
        claves.set(chofer + '|' + dia, { chofer, dia });
    };
    const tocados = Array.from(editados.keys()).concat(Array.from(borrados));
    const actuales: any[] = tocados.length
        ? await prisma.trip.findMany({ where: { id: { in: tocados } }, select: SELECT_TARIFA })
        : [];
    for (const t of actuales) {
        anotar(t);
        const ed = editados.get(t.id);
        if (ed) anotar(filaDesdeBase(t, ed));
    }
    for (const n of nuevos) anotar(n);
    if (!claves.size) return res;

    const tabla = await leerTablaDeTarifas(prisma);
    const idsEditados = Array.from(editados.keys());

    // 2. Cada chofer y dia, como lo hace el sistema
    for (const k of Array.from(claves.values())) {
        const centro = Date.parse(k.dia + 'T15:00:00.000Z');
        const filas: any[] = await prisma.trip.findMany({
            where: {
                date: { gte: new Date(centro - 36 * 3600000), lte: new Date(centro + 36 * 3600000) },
                OR: [
                    { contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
                    ...(idsEditados.length ? [{ id: { in: idsEditados } }] : []),
                ],
            },
            select: SELECT_TARIFA,
        });
        const lista: ViajeParaTarifa[] = [];
        for (const f of filas) {
            if (borrados.has(f.id)) continue;
            lista.push(filaDesdeBase(f, editados.get(f.id)));
        }
        for (const n of nuevos) lista.push(n);
        const delDia = lista.filter((t) => esTercerizadoEnLaBase(t.contractType)
            && mayus(t.driver) === k.chofer && diaBuenosAires(t.date) === k.dia);
        if (!delDia.length) continue;

        const originalDe = new Map<number, number>();
        for (const f of filas) originalDe.set(f.id, pesos(f.value));

        const sinAparte = delDia.filter((t) => !pagaAparteDe(t))
            .sort((a, b) => (a.arranque - b.arranque) || (a.orden - b.orden));
        const primero = sinAparte.length ? sinAparte[0].clave : null;
        const resumen: string[] = [];
        for (const t of delDia) {
            const antes = t.value;
            let despues = antes;
            if (t.clave === primero || pagaAparteDe(t)) {
                if (antes <= 0) {
                    const tar = tarifaDe(tabla, t.provider, t.date);
                    if (tar) despues = tar.valor;
                    else res.notas.push(t.etiqueta + ': el proveedor "' + (texto(t.provider) || 'sin proveedor')
                        + '" no tiene tarifa cargada en ' + mesDe(t.date) + ', así que queda en $0');
                }
            } else {
                despues = 0;
            }
            res.finales.set(t.clave, despues);
            res.originales.set(t.clave, t.clave > 0 && originalDe.has(t.clave) ? originalDe.get(t.clave)! : 0);
            if (t.clave > 0 && originalDe.has(t.clave) && res.considerados.indexOf(t.clave) < 0) res.considerados.push(t.clave);
            resumen.push(t.etiqueta + ' ' + plata(despues) + (pagaAparteDe(t) ? ' (paga aparte)' : '') + (t.clave === primero ? ' (lleva la tarifa)' : ''));
        }
        res.dias.push({
            chofer: k.chofer,
            dia: k.dia,
            cobraLaTarifa: primero === null ? null : (delDia.filter((t) => t.clave === primero)[0] || { etiqueta: null }).etiqueta,
            viajes: resumen,
        });
    }
    return res;
}

// ─────────────────────────────── Armar la propuesta ───────────────────────────────

/** Riesgo segun la plata y cuantos viajes toca. */
function riesgoDe(efecto: number, viajes: number, medio: boolean): 'bajo' | 'medio' | 'alto' {
    if (Math.abs(efecto) >= PLATA_ALTA || viajes > 10) return 'alto';
    if (efecto !== 0 || medio) return 'medio';
    return 'bajo';
}

/** Guarda la propuesta (ctx.proponer) y le contesta al modelo. */
async function proponerYContestar(
    ctx: ContextoAsistente,
    b: BorradorPropuesta,
    notas: string[],
    extra?: Record<string, any>,
): Promise<ResultadoHerramienta> {
    let pub;
    try {
        pub = await ctx.proponer(b);
    } catch (e: any) {
        return fallo('No pude guardar la propuesta: ' + errorTexto(e));
    }
    const datos: Record<string, any> = {
        propuesta: pub.id,
        titulo: pub.titulo,
        resumen: pub.resumen,
        estado: 'Queda esperando que la persona toque "Aplicar" en la consola. Todavía no se cambió nada.',
        riesgo: pub.riesgo,
        efectoPlata: pub.efectoPlata,
        efectoPlataTexto: conSigno(pub.efectoPlata),
        venceA: horaBA(pub.venceEn),
        cambios: pub.cambios.slice(0, 80).map((c) => ({
            viaje: c.viaje === null || c.viaje === undefined ? undefined : c.viaje,
            parada: c.parada || undefined,
            campo: c.campo,
            antes: c.antes,
            despues: c.despues,
        })),
    };
    if (pub.cambios.length > 80) datos.cambiosQueNoSeMuestran = pub.cambios.length - 80;
    if (pub.requiereTexto) datos.requiereTexto = 'Para aplicar, la persona tiene que escribir exacto: ' + pub.requiereTexto;
    if (extra) for (const k of Object.keys(extra)) datos[k] = extra[k];
    const limpias = notas.filter((n, i) => n && notas.indexOf(n) === i);
    if (limpias.length) datos.nota = limpias.join(' | ');
    return ok(datos);
}

/** Los cambios de plata de los viajes que NO se pidieron tocar pero que la
 *  tarifa del dia mueve (y suma su efecto). */
function cambiosPorTarifa(sim: SimulacionTarifa, yaMostrados: number[]): { cambios: CambioPropuesto[]; efecto: number; ids: number[] } {
    const cambios: CambioPropuesto[] = [];
    const ids: number[] = [];
    let efecto = 0;
    for (const clave of Array.from(sim.finales.keys())) {
        if (clave <= 0 || yaMostrados.indexOf(clave) >= 0) continue;
        const antes = sim.originales.has(clave) ? sim.originales.get(clave)! : 0;
        const despues = sim.finales.get(clave)!;
        if (antes === despues) continue;
        cambios.push({ viaje: clave, campo: 'valor (tarifa del día)', antes: plata(antes), despues: plata(despues) });
        ids.push(clave);
        efecto += despues - antes;
    }
    return { cambios, efecto, ids };
}

/** Los dias de la tarifa que el sistema recalcula, para el plan (tarifa-del-dia). */
function diasParaRecalcular(viajes: Array<{ driver: any; date: any; contractType: any }>): Array<{ chofer: string; fecha: string }> {
    const salida: Array<{ chofer: string; fecha: string }> = [];
    const vistos: string[] = [];
    for (const t of viajes) {
        if (!esTercerizadoParaRecalcular(t.contractType) || !texto(t.driver)) continue;
        const fecha = diaBuenosAires(t.date);
        const k = mayus(t.driver) + '|' + fecha;
        if (vistos.indexOf(k) >= 0) continue;
        vistos.push(k);
        salida.push({ chofer: texto(t.driver), fecha });
    }
    return salida;
}

/** ¿Hay viajes con ese chofer o proveedor escrito asi? (para avisar typos) */
async function nombreConocido(prisma: PrismaClient, campo: 'driver' | 'provider', nombre: string): Promise<boolean> {
    if (!nombre) return true;
    const desde = new Date(Date.now() - 180 * 24 * 3600000);
    const n = await prisma.trip.count({
        where: { [campo]: { equals: nombre, mode: 'insensitive' }, date: { gte: desde } } as any,
    });
    return n > 0;
}

// ─────────────────────────────── proponer_editar_viajes ───────────────────────────────

/** Revisa y ordena los campos pedidos para un viaje. */
function normalizarEdicion(entrada: any): { campos: Record<string, any>; error?: string } {
    const campos: Record<string, any> = {};
    const src = entrada && typeof entrada === 'object' ? entrada : {};
    for (const k of Object.keys(src)) {
        const v = src[k];
        if (CAMPOS_EDITABLES.indexOf(k) < 0) {
            let donde = '';
            if (k === 'date' || k === 'fecha') donde = ' La fecha no se cambia: se borra y se carga de nuevo, o se pide a quien corresponda.';
            if (k === 'exitTime' || k === 'returnTime') donde = ' Los horarios se proponen con proponer_horarios_viaje.';
            if (k === 'reparto') donde = ' El reparto no se cambia desde acá (sí la lista de rutas).';
            return { campos, error: '"' + k + '" no se puede cambiar con esta herramienta. Se pueden: ' + CAMPOS_EDITABLES.join(', ') + '.' + donde };
        }
        switch (k) {
            case 'value': {
                const n = leerPesos(v);
                if (n === null || isNaN(n) || n < 0) return { campos, error: 'El valor "' + texto(v) + '" no es una plata válida (pesos enteros, sin signo)' };
                campos.value = n;
                break;
            }
            case 'pagaAparte': {
                const b = leerSiNo(v);
                if (b === null) return { campos, error: '"pagaAparte" tiene que ser true o false' };
                campos.pagaAparte = b;
                break;
            }
            case 'observations':
            case 'notes':
                campos[k] = String(v === null || v === undefined ? '' : v).slice(0, 2000);
                break;
            case 'status': {
                const s = leerEstado(v);
                if (!s) return { campos, error: 'Estado "' + texto(v) + '" no existe. Van: ' + ESTADOS_VIAJE.join(', ') };
                campos.status = s;
                break;
            }
            case 'contractType': {
                const c = leerContrato(v);
                if (!c) return { campos, error: 'El contrato tiene que ser Propio o Tercerizado' };
                campos.contractType = c;
                break;
            }
            case 'provider':
            case 'driver': {
                const n = leerNombre(v);
                if (!n) return { campos, error: 'El ' + NOMBRE_CAMPO[k] + ' no puede quedar vacío' };
                campos[k] = n;
                break;
            }
            case 'rutas': {
                const r = leerRutas(v);
                if (!r.length) return { campos, error: 'La lista de rutas no puede quedar vacía' };
                campos.rutas = r;
                break;
            }
            case 'businessUnit': {
                const u = unidadesDeTexto(Array.isArray(v) ? v.join(',') : v);
                if (!u.length) return { campos, error: 'La unidad de negocio no puede quedar vacía' };
                campos.businessUnit = u.join(', ');
                break;
            }
        }
    }
    return { campos };
}

const SELECT_EDITAR = {
    id: true, date: true, driver: true, provider: true, contractType: true, value: true, pagaAparte: true,
    observations: true, notes: true, status: true, reparto: true, rutas: true, businessUnit: true, subzona: true,
};

async function ejecutarEditar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const entrada: any[] = Array.isArray(input && input.viajes) ? input.viajes : [];
    if (!entrada.length) return fallo('Falta "viajes": [{ id, campos: { ... } }]');
    if (entrada.length > MAX_EDITAR) return fallo('Son ' + entrada.length + ' viajes: de a ' + MAX_EDITAR + ' como máximo por propuesta');
    const motivo = texto(input && input.motivo).slice(0, 500);

    // 1. Lo pedido, revisado
    const pedidos: Array<{ id: number; campos: Record<string, any> }> = [];
    for (const e of entrada) {
        const id = Number(e && e.id);
        if (!Number.isSafeInteger(id) || id <= 0) return fallo('Hay un viaje sin número válido: ' + JSON.stringify(e).slice(0, 120));
        if (pedidos.some((p) => p.id === id)) return fallo('El viaje #' + id + ' está dos veces: juntá sus cambios en uno');
        // Se acepta { id, campos: {...} } y tambien los campos sueltos { id, value, ... }
        const crudo: any = e && e.campos && typeof e.campos === 'object' ? e.campos : {};
        if (!(e && e.campos)) for (const k of Object.keys(e || {})) if (k !== 'id') crudo[k] = e[k];
        const n = normalizarEdicion(crudo);
        if (n.error) return fallo('#' + id + ': ' + n.error);
        if (!Object.keys(n.campos).length) return fallo('#' + id + ': no dice qué cambiar');
        pedidos.push({ id, campos: n.campos });
    }

    // 2. Como estan hoy
    const ids = pedidos.map((p) => p.id);
    const actuales: any[] = await ctx.prisma.trip.findMany({ where: { id: { in: ids } }, select: SELECT_EDITAR });
    const porId = new Map<number, any>();
    for (const t of actuales) porId.set(t.id, t);
    const noExisten = ids.filter((id) => !porId.has(id));
    if (noExisten.length) return fallo('No existen: ' + noExisten.map((id) => '#' + id).join(' '));

    // 3. Lo que el sistema haria (dryRun): el antes y el despues de cada campo
    ctx.avisar('Simulando el cambio en el sistema');
    let sim: any;
    try {
        sim = await ctx.puente.post(RUTA_GUARDAR, { editar: pedidos.map((p) => ({ id: p.id, ...p.campos })), dryRun: true });
    } catch (e: any) {
        return fallo('El sistema no aceptó el cambio: ' + errorTexto(e));
    }
    const planSim: any[] = sim && Array.isArray(sim.plan) ? sim.plan : [];
    const simDe = new Map<number, any>();
    for (const p of planSim) if (p && p.editar !== undefined) simDe.set(Number(p.editar), p);

    // 4. Afuera lo que no cambia nada
    const notas: string[] = [];
    const editar: Array<{ id: number; campos: Record<string, any> }> = [];
    const yaEstaban: number[] = [];
    for (const p of pedidos) {
        const s = simDe.get(p.id);
        const antes = (s && s.antes) || porId.get(p.id) || {};
        const quedan: Record<string, any> = {};
        for (const k of Object.keys(p.campos)) {
            if (!mismoValor(k, antes[k], p.campos[k])) quedan[k] = p.campos[k];
        }
        if (Object.keys(quedan).length) editar.push({ id: p.id, campos: quedan });
        else yaEstaban.push(p.id);
    }
    if (yaEstaban.length) notas.push('Ya estaban así, no se tocan: ' + yaEstaban.map((id) => '#' + id).join(' '));
    if (!editar.length) return fallo('No hay nada para cambiar: los viajes ya están como se pidió.');

    // 5. La tarifa del dia, con los cambios puestos
    const editados = new Map<number, EdicionParaTarifa>();
    for (const e of editar) {
        const c: Record<string, any> = {};
        for (const k of CAMPOS_TARIFA) if (tiene(e.campos, k)) c[k] = e.campos[k];
        editados.set(e.id, { campos: c });
    }
    const tarifa = await simularTarifaDelDia(ctx.prisma, { editados });
    for (const n of tarifa.notas) notas.push(n);

    // 6. Los cambios campo por campo
    const cambios: CambioPropuesto[] = [];
    let efecto = 0;
    let tocaAlgoSerio = false;
    const camposUsados: string[] = [];
    // Lo que la persona tiene que ver ANTES de tocar Aplicar: va a las notas
    // (para el modelo) y tambien al resumen de la tarjeta.
    const ojo: string[] = [];
    const avisoClave = (n: string): void => { notas.push(n); ojo.push(n); };
    for (const e of editar) {
        const t = porId.get(e.id);
        const s = simDe.get(e.id);
        const antes = (s && s.antes) || t;
        const despuesSim = (s && s.despues) || {};
        for (const k of Object.keys(e.campos)) {
            if (camposUsados.indexOf(k) < 0) camposUsados.push(k);
            if (k !== 'observations' && k !== 'notes') tocaAlgoSerio = true;
            if (k === 'value') continue;   // la plata va abajo, con la tarifa del dia
            cambios.push({ viaje: e.id, campo: NOMBRE_CAMPO[k] || k, antes: mostrar(k, antes[k]), despues: mostrar(k, e.campos[k]) });
        }
        if (tiene(despuesSim, 'subzona') && !mismoValor('subzona', antes.subzona, despuesSim.subzona)) {
            cambios.push({ viaje: e.id, campo: 'subzona', antes: mostrar('subzona', antes.subzona), despues: mostrar('subzona', despuesSim.subzona) });
        }
        // La plata: lo pedido, y lo que el sistema deja despues de la tarifa del dia
        const original = pesos(t.value);
        const pedido = tiene(e.campos, 'value') ? pesos(e.campos.value) : null;
        const final = tarifa.finales.has(e.id) ? tarifa.finales.get(e.id)! : (pedido !== null ? pedido : original);
        if (final !== original) {
            cambios.push({ viaje: e.id, campo: 'valor', antes: plata(original), despues: plata(final) });
            efecto += final - original;
        }
        if (pedido !== null && final !== pedido) {
            const segundo = final === 0;
            avisoClave('#' + e.id + ': se pidió ' + plata(pedido) + ' pero al guardar el sistema lo deja en ' + plata(final)
                + (segundo
                    ? ' porque no es el primer viaje del día de ese chofer y no tiene "Paga aparte". Si Tesorería lo paga aparte, agregá pagaAparte: true.'
                    : ' por la tarifa del día (un valor en $0 en el viaje que cobra toma la tarifa del proveedor).'));
        }
        if (pedido !== null && pedido > 0 && !esTercerizadoParaRecalcular(tiene(e.campos, 'contractType') ? e.campos.contractType : t.contractType)) {
            avisoClave('#' + e.id + ' es propio: su valor lo pone el Motor de Costos y lo puede pisar la próxima vez que se corra.');
        }
        if (tiene(e.campos, 'contractType') && e.campos.contractType === 'Propio' && esTercerizadoParaRecalcular(t.contractType) && final > 0) {
            avisoClave('#' + e.id + ' pasa a propio y se queda con ' + plata(final) + ': el valor de los propios lo pone el Motor de Costos.');
        }
        if (tiene(e.campos, 'status') && e.campos.status === 'CANCELLED' && final > 0) {
            avisoClave('#' + e.id + ' queda cancelado pero con ' + plata(final) + ': un viaje cancelado con valor se sigue contando. ¿Va en $0?');
        }
        if (tiene(e.campos, 'rutas')) {
            const primera = e.campos.rutas[0];
            if (primera && mayus(t.reparto) && primera !== mayus(t.reparto)) {
                avisoClave('#' + e.id + ': el reparto sigue siendo ' + texto(t.reparto) + ' (desde acá se cambia la lista de rutas, no el reparto).');
            }
        }
    }

    // 7. Avisos de nombres y fichas (chofer y proveedor nuevos)
    for (const e of editar) {
        const t = porId.get(e.id);
        if (tiene(e.campos, 'driver')) {
            if (!(await nombreConocido(ctx.prisma, 'driver', e.campos.driver))) {
                notas.push('No hay viajes de los últimos 6 meses con el chofer "' + e.campos.driver + '": revisá cómo está escrito (buscar_personas).');
            }
            try {
                const ficha = await loQueEsElChoferDesdePrisma(ctx.prisma, e.campos.driver);
                const contrato = tiene(e.campos, 'contractType') ? e.campos.contractType : texto(t.contractType);
                const proveedor = tiene(e.campos, 'provider') ? e.campos.provider : texto(t.provider);
                if (ficha && (mayus(ficha.tipo) !== mayus(contrato)
                    || (ficha.proveedor && !mismoNombrePersona(ficha.proveedor, proveedor)))) {
                    notas.push('Según su ficha, ' + e.campos.driver + ' es ' + ficha.tipo + (ficha.proveedor ? ' de ' + ficha.proveedor : '')
                        + '; el #' + e.id + ' quedaría ' + (contrato || 'sin contrato') + (proveedor ? ' de ' + proveedor : '') + '. ¿Cambiamos también el contrato o el proveedor?');
                }
            } catch { /* la ficha es solo un aviso */ }
        }
        if (tiene(e.campos, 'provider') && !(await nombreConocido(ctx.prisma, 'provider', e.campos.provider))) {
            notas.push('No hay viajes de los últimos 6 meses con el proveedor "' + e.campos.provider + '": revisá cómo está escrito (un nombre parecido hace que la tabla de tarifas no lo encuentre).');
        }
    }

    // 8. Lo que la tarifa del dia mueve en los otros viajes del chofer
    const porTarifa = cambiosPorTarifa(tarifa, editar.map((e) => e.id));
    for (const c of porTarifa.cambios) cambios.push(c);
    efecto += porTarifa.efecto;
    if (porTarifa.ids.length) {
        notas.push('La tarifa del día también mueve ' + porTarifa.ids.map((id) => '#' + id).join(' ')
            + ' (otros viajes del mismo chofer ese día). Ya está sumado en el efecto en plata.');
    }
    // Puede pasar que lo pedido no cambie nada al final (un valor que la
    // tarifa del dia vuelve a dejar como estaba): no se propone en vano.
    if (!cambios.length) {
        return fallo('Así como está no cambia nada en el sistema. ' + notas.join(' | '));
    }

    // 9. Titulo, resumen, riesgo y plan
    const viajesTocados = editar.map((e) => e.id).concat(porTarifa.ids);
    const nombres = camposUsados.map((k) => NOMBRE_CAMPO[k] || k);
    const queCambia = nombres.length <= 3 ? nombres.join(', ') : nombres.slice(0, 3).join(', ') + ' y más';
    const titulo = editar.length === 1
        ? 'Cambiar ' + queCambia + ' del #' + editar[0].id
        : 'Cambiar ' + queCambia + ' de ' + editar.length + ' viajes';
    const resumen = (motivo ? motivo + '. ' : '')
        + editar.length + ' viaje(s) con cambios'
        + (porTarifa.ids.length ? '; la tarifa del día mueve ' + porTarifa.ids.length + ' viaje(s) más' : '')
        + '. Efecto en plata: ' + conSigno(efecto) + '.'
        + ojoParaElResumen(ojo);
    const plan: PasoDelPlan[] = [{
        ruta: RUTA_GUARDAR,
        cuerpo: { editar: editar.map((e) => ({ id: e.id, ...e.campos })) },
        conDryRun: true,
        descripcion: 'Guardar los cambios de ' + editar.length + ' viaje(s) y recalcular la tarifa del día',
    }];
    const borrador: BorradorPropuesta = {
        titulo,
        resumen,
        viajes: idsDeTexto(viajesTocados.concat(tarifa.considerados)),
        cambios,
        efectoPlata: efecto,
        riesgo: riesgoDe(efecto, viajesTocados.length, tocaAlgoSerio),
        requiereTexto: null,
        plan,
        simulacion: { sistema: sim, tarifaDelDia: tarifa.dias },
    };
    return proponerYContestar(ctx, borrador, notas, tarifa.dias.length ? { tarifaDelDia: tarifa.dias } : undefined);
}

// ─────────────────────────────── proponer_crear_viaje ───────────────────────────────

/** Revisa y ordena un viaje nuevo. */
async function normalizarNuevo(e: any, i: number, ctx: ContextoAsistente, notas: string[]): Promise<{ datos: Record<string, any>; error?: string }> {
    const datos: Record<string, any> = {};
    const src = e && typeof e === 'object' ? e : {};
    const n = 'Viaje nuevo ' + (i + 1);
    for (const k of Object.keys(src)) {
        if (CAMPOS_CREAR.indexOf(k) < 0) return { datos, error: n + ': "' + k + '" no se puede cargar. Se pueden: ' + CAMPOS_CREAR.join(', ') };
    }
    const dia = leerDia(src.date);
    if (!dia) return { datos, error: n + ': falta la fecha (YYYY-MM-DD)' };
    const chofer = leerNombre(src.driver);
    if (!chofer) return { datos, error: n + ': falta el chofer' };
    // La fecha del viaje se guarda al mediodia de Buenos Aires (15:00Z):
    // '2026-11-16' pelado caeria a la medianoche UTC, que es el dia anterior aca.
    datos.date = dia + 'T15:00:00.000Z';
    datos.driver = chofer;

    // Contrato y proveedor: lo pedido, y si falta, de la ficha del chofer
    let contrato: string | undefined;
    if (texto(src.contractType)) {
        contrato = leerContrato(src.contractType);
        if (!contrato) return { datos, error: n + ': el contrato tiene que ser Propio o Tercerizado' };
    }
    let proveedor = leerNombre(src.provider);
    if (!contrato || (!proveedor && contrato === 'Tercerizado')) {
        try {
            const ficha = await loQueEsElChoferDesdePrisma(ctx.prisma, chofer);
            if (ficha) {
                if (!contrato) { contrato = ficha.tipo; notas.push(n + ': el contrato (' + ficha.tipo + ') sale de la ficha del chofer'); }
                if (!proveedor && contrato === 'Tercerizado' && ficha.proveedor) {
                    proveedor = ficha.proveedor;
                    notas.push(n + ': el proveedor (' + ficha.proveedor + ') sale de la ficha del chofer');
                }
            }
        } catch { /* sin ficha: se avisa abajo */ }
    }
    if (!contrato) notas.push(n + ': no sé si es propio o tercerizado (la ficha de ' + chofer + ' no lo dice): queda sin contrato');
    if (contrato === 'Propio' && !proveedor) proveedor = 'PROPIO';
    if (contrato === 'Tercerizado' && !proveedor) notas.push(n + ': tercerizado sin proveedor: va a quedar en $0 hasta que se le cargue');
    if (contrato) datos.contractType = contrato;
    if (proveedor) datos.provider = proveedor;

    // Textos y nombres
    const rutas = src.rutas !== undefined ? leerRutas(src.rutas) : [];
    const reparto = mayus(src.reparto) || (rutas.length ? rutas[0] : '');
    if (reparto) datos.reparto = reparto;
    if (rutas.length) datos.rutas = rutas;
    if (texto(src.tripType)) datos.tripType = mayus(src.tripType);
    if (src.businessUnit !== undefined) {
        const u = unidadesDeTexto(Array.isArray(src.businessUnit) ? src.businessUnit.join(',') : src.businessUnit);
        if (u.length) datos.businessUnit = u.join(', ');
    }
    if (texto(src.zone)) datos.zone = mayus(src.zone);
    if (texto(src.locality)) datos.locality = mayus(src.locality);
    for (const k of ['auxiliar', 'auxiliar2', 'auxiliar3']) if (leerNombre(src[k])) datos[k] = leerNombre(src[k]);
    if (texto(src.vehicle)) datos.vehicle = mayus(src.vehicle).replace(/\s+/g, '');
    for (const k of ['observations', 'notes', 'justificacion']) if (texto(src[k])) datos[k] = String(src[k]).slice(0, 2000);

    // Plata
    if (src.value !== undefined && src.value !== null && src.value !== '') {
        const v = leerPesos(src.value);
        if (v === null || isNaN(v) || v < 0) return { datos, error: n + ': el valor "' + texto(src.value) + '" no es una plata válida' };
        datos.value = v;
    }
    if (src.pagaAparte !== undefined) {
        const b = leerSiNo(src.pagaAparte);
        if (b === null) return { datos, error: n + ': "pagaAparte" tiene que ser true o false' };
        datos.pagaAparte = b;
    }

    // Manual (no va a ningun celular): lo normal para un viaje cargado desde aca
    if (src.isManual !== undefined) {
        const b = leerSiNo(src.isManual);
        if (b === null) return { datos, error: n + ': "isManual" tiene que ser true o false' };
        datos.isManual = b;
    } else {
        datos.isManual = true;
    }

    // Horarios
    if (texto(src.exitTime)) {
        const h = leerHora(src.exitTime, dia);
        if (!h) return { datos, error: n + ': la salida "' + texto(src.exitTime) + '" no es una hora (HH:MM)' };
        datos.exitTime = h;
    }
    if (texto(src.returnTime)) {
        let h = leerHora(src.returnTime, dia);
        if (!h) return { datos, error: n + ': la llegada "' + texto(src.returnTime) + '" no es una hora (HH:MM)' };
        if (datos.exitTime && Date.parse(h) <= Date.parse(datos.exitTime) && /^\d{1,2}:\d{2}$/.test(texto(src.returnTime))) {
            h = new Date(Date.parse(h) + 24 * 3600000).toISOString();
            notas.push(n + ': la llegada es antes que la salida, la tomo del día siguiente');
        }
        datos.returnTime = h;
    }

    // Estado: si no se dice y el dia ya paso, va cerrado
    if (texto(src.status)) {
        const s = leerEstado(src.status);
        if (!s) return { datos, error: n + ': el estado "' + texto(src.status) + '" no existe. Van: ' + ESTADOS_VIAJE.join(', ') };
        datos.status = s;
    } else if (dia < ctx.hoy) {
        datos.status = 'COMPLETED';
        notas.push(n + ': es de un día que ya pasó, lo cargo cerrado (COMPLETED). Si va de otra forma, decilo.');
    }
    return { datos };
}

async function ejecutarCrear(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const entrada: any[] = Array.isArray(input && input.viajes) ? input.viajes : [];
    if (!entrada.length) return fallo('Falta "viajes": [{ date, driver, ... }]');
    if (entrada.length > MAX_CREAR) return fallo('Son ' + entrada.length + ' viajes: de a ' + MAX_CREAR + ' como máximo por propuesta');
    const motivo = texto(input && input.motivo).slice(0, 500);
    const notas: string[] = [];

    // 1. Revisar cada viaje
    const nuevos: Array<Record<string, any>> = [];
    for (let i = 0; i < entrada.length; i++) {
        const r = await normalizarNuevo(entrada[i], i, ctx, notas);
        if (r.error) return fallo(r.error);
        nuevos.push(r.datos);
    }

    // 2. ¿Ya hay viajes de ese chofer ese dia? (para no cargar un duplicado)
    for (let i = 0; i < nuevos.length; i++) {
        const d = nuevos[i];
        const centro = Date.parse(d.date);
        const delDia: any[] = await ctx.prisma.trip.findMany({
            where: { date: { gte: new Date(centro - 36 * 3600000), lte: new Date(centro + 36 * 3600000) } },
            select: { id: true, date: true, driver: true, reparto: true, status: true, value: true },
        });
        const mismos = delDia.filter((t) => diaBuenosAires(t.date) === diaBuenosAires(d.date) && mismoNombrePersona(t.driver, d.driver));
        if (!mismos.length) continue;
        const igualReparto = mismos.filter((t) => d.reparto && mayus(t.reparto) === d.reparto);
        notas.push('Viaje nuevo ' + (i + 1) + ': ese día ' + d.driver + ' ya tiene ' + mismos.map(describirViaje).join('; ')
            + (igualReparto.length ? '. Ojo: ' + igualReparto.map((t) => '#' + t.id).join(' ') + ' tiene el mismo reparto, ¿no es un duplicado?' : ''));
    }

    // 3. Lo que el sistema haria (dryRun)
    ctx.avisar('Simulando el viaje nuevo en el sistema');
    let sim: any;
    try {
        sim = await ctx.puente.post(RUTA_GUARDAR, { crear: nuevos, dryRun: true });
    } catch (e: any) {
        return fallo('El sistema no aceptó el viaje: ' + errorTexto(e));
    }
    const planSim: any[] = sim && Array.isArray(sim.plan) ? sim.plan.filter((p: any) => p && p.crear) : [];

    // 4. La tarifa del dia con los nuevos adentro
    const paraTarifa: ViajeParaTarifa[] = nuevos.map((d, i) => ({
        clave: -(i + 1),
        orden: Number.MAX_SAFE_INTEGER - 1000 + i,
        etiqueta: 'viaje nuevo ' + (i + 1),
        date: new Date(d.date),
        driver: d.driver || null,
        provider: d.provider || null,
        contractType: d.contractType || null,
        value: pesos(d.value),
        pagaAparte: d.pagaAparte === true,
        observations: d.observations || null,
        notes: d.notes || null,
        arranque: d.exitTime ? Date.parse(d.exitTime) : Infinity,
    }));
    const tarifa = await simularTarifaDelDia(ctx.prisma, { nuevos: paraTarifa });
    for (const n of tarifa.notas) notas.push(n);

    // 5. Los cambios: cada campo del viaje nuevo
    const cambios: CambioPropuesto[] = [];
    let efecto = 0;
    const orden = ['date', 'driver', 'contractType', 'provider', 'reparto', 'rutas', 'businessUnit', 'tripType', 'zone', 'locality',
        'subzona', 'exitTime', 'returnTime', 'status', 'pagaAparte', 'isManual', 'auxiliar', 'auxiliar2', 'auxiliar3', 'vehicle',
        'observations', 'notes', 'justificacion'];
    for (let i = 0; i < nuevos.length; i++) {
        const d = nuevos[i];
        const conSubzona = (planSim[i] && planSim[i].crear) || {};
        const pref = nuevos.length > 1 ? 'nuevo ' + (i + 1) + ': ' : 'nuevo: ';
        for (const k of orden) {
            const v = k === 'subzona' ? conSubzona.subzona : d[k];
            if (v === undefined || v === null || v === '') continue;
            cambios.push({ viaje: null, campo: pref + (NOMBRE_CAMPO[k] || k), antes: null, despues: mostrar(k, v) });
        }
        const final = tarifa.finales.has(-(i + 1)) ? tarifa.finales.get(-(i + 1))! : pesos(d.value);
        cambios.push({ viaje: null, campo: pref + 'valor', antes: null, despues: plata(final) });
        efecto += final;
        if (d.value !== undefined && pesos(d.value) !== final) {
            notas.push('Viaje nuevo ' + (i + 1) + ': se pidió ' + plata(d.value) + ' pero el sistema lo deja en ' + plata(final)
                + (final === 0 ? ' porque ese chofer ya tiene otro viaje que cobra la tarifa ese día. Si Tesorería lo paga aparte, agregá pagaAparte: true.' : ' por la tarifa del día.'));
        }
    }
    const porTarifa = cambiosPorTarifa(tarifa, []);
    for (const c of porTarifa.cambios) cambios.push(c);
    efecto += porTarifa.efecto;
    if (porTarifa.ids.length) {
        notas.push('El viaje nuevo le cambia la plata a ' + porTarifa.ids.map((id) => '#' + id).join(' ') + ' (tarifa del día). Ya está sumado en el efecto.');
    }

    const titulo = nuevos.length === 1
        ? 'Cargar un viaje de ' + nuevos[0].driver + ' el ' + diaBuenosAires(nuevos[0].date) + (nuevos[0].reparto ? ' (' + nuevos[0].reparto + ')' : '')
        : 'Cargar ' + nuevos.length + ' viajes nuevos';
    const resumen = (motivo ? motivo + '. ' : '') + 'Crea ' + nuevos.length + ' viaje(s) cargado(s) a mano'
        + (porTarifa.ids.length ? ' y la tarifa del día mueve ' + porTarifa.ids.length + ' viaje(s) más' : '')
        + '. Efecto en plata: ' + conSigno(efecto) + '.';
    const plan: PasoDelPlan[] = [{
        ruta: RUTA_GUARDAR,
        cuerpo: { crear: nuevos },
        conDryRun: true,
        descripcion: 'Crear ' + nuevos.length + ' viaje(s) y recalcular la tarifa del día',
    }];
    const borrador: BorradorPropuesta = {
        titulo,
        resumen,
        viajes: idsDeTexto(porTarifa.ids.concat(tarifa.considerados)),
        cambios,
        efectoPlata: efecto,
        riesgo: riesgoDe(efecto, nuevos.length + porTarifa.ids.length, true),
        requiereTexto: null,
        plan,
        simulacion: { sistema: sim, tarifaDelDia: tarifa.dias },
    };
    return proponerYContestar(ctx, borrador, notas, tarifa.dias.length ? { tarifaDelDia: tarifa.dias } : undefined);
}

// ─────────────────────────────── proponer_borrar_viajes ───────────────────────────────

async function ejecutarBorrar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const ids = idsDeTexto(input && input.ids);
    if (!ids.length) return fallo('Falta "ids": los números de viaje a borrar');
    if (ids.length > MAX_BORRAR) return fallo('Son ' + ids.length + ' viajes: de a ' + MAX_BORRAR + ' como máximo');
    const motivo = texto(input && input.motivo).slice(0, 500);
    if (!motivo) return fallo('Falta "motivo": por qué se borran (queda en la propuesta y en la Auditoría)');

    // 1. Como estan hoy: paradas marcadas, GPS y plata
    const viajes: any[] = await ctx.prisma.trip.findMany({
        where: { id: { in: ids } },
        select: {
            id: true, date: true, driver: true, provider: true, contractType: true, value: true, pagaAparte: true,
            observations: true, notes: true, status: true, reparto: true, businessUnit: true, exitTime: true,
            linkedRoute: {
                select: {
                    id: true, actualStartTime: true,
                    stops: { select: { status: true, actualArrival: true, actualDeparture: true, isReturnToBase: true } },
                },
            },
        },
    });
    const noExisten = ids.filter((id) => !viajes.some((t) => t.id === id));
    if (noExisten.length) return fallo('No existen (¿ya se borraron?): ' + noExisten.map((id) => '#' + id).join(' '));

    // 2. Lo que el sistema se llevaria (sin aplicar: solo informa)
    ctx.avisar('Simulando el borrado en el sistema');
    let sim: any;
    try {
        sim = await ctx.puente.post(RUTA_BORRAR, { ids });
    } catch (e: any) {
        return fallo('El sistema no aceptó el borrado: ' + errorTexto(e));
    }
    if (sim && Array.isArray(sim.noEncontrados) && sim.noEncontrados.length) {
        return fallo('No existen: ' + sim.noEncontrados.map((x: any) => '#' + x).join(' '));
    }

    // 3. Avisos: lo que se pierde de cada viaje
    const notas: string[] = [];
    const cambios: CambioPropuesto[] = [];
    const perdidas: string[] = [];   // lo mismo, para el resumen de la tarjeta (sin el valor: ya va el efecto)
    let efecto = 0;
    for (const t of viajes) {
        const paradas: any[] = (t.linkedRoute && t.linkedRoute.stops) || [];
        const marcadas = paradas.filter((p) => !p.isReturnToBase && (p.actualArrival || p.actualDeparture
            || ['COMPLETED', 'UNDELIVERABLE', 'ARRIVED'].indexOf(mayus(p.status)) >= 0)).length;
        const gps = t.linkedRoute ? await ctx.prisma.deviceLocation.count({ where: { routeId: t.linkedRoute.id } }) : 0;
        const pierde: string[] = [];
        if (mayus(t.status) === 'OUT_OF_PLANT') pierde.push('está EN CURSO (el chofer lo tiene abierto)');
        if (marcadas) pierde.push(marcadas + ' parada(s) marcada(s) por el chofer');
        if (gps) pierde.push(gps + ' punto(s) de GPS');
        if (pierde.length) perdidas.push('#' + t.id + ' ' + pierde.join(', ') + '.');
        if (pesos(t.value) > 0) pierde.push('valor ' + plata(pesos(t.value)));
        if (pierde.length) notas.push('#' + t.id + ': ' + pierde.join(', ') + '.');
        cambios.push({
            viaje: t.id,
            campo: 'viaje',
            antes: describirViaje(t) + ' · ' + (NOMBRE_ESTADO[mayus(t.status)] || mayus(t.status)) + ' · ' + paradas.length + ' parada(s)',
            despues: 'borrado (con copia completa en la Auditoría)',
        });
    }
    if (notas.length) notas.push('Antes de borrar, fijate si no conviene pasarlo a $0, corregirlo o unirlo con otro viaje.');

    // 4. La tarifa del dia sin esos viajes
    const tarifa = await simularTarifaDelDia(ctx.prisma, { borrados: ids });
    for (const n of tarifa.notas) notas.push(n);
    for (const t of viajes) efecto -= pesos(t.value);
    const porTarifa = cambiosPorTarifa(tarifa, ids);
    for (const c of porTarifa.cambios) cambios.push(c);
    efecto += porTarifa.efecto;
    if (porTarifa.ids.length) {
        notas.push('Al borrar, la tarifa del día pasa a ' + porTarifa.ids.map((id) => '#' + id).join(' ') + '. Ya está sumado en el efecto.');
    }

    // 5. El plan: borrar y despues recalcular la tarifa del dia (borrar-viajes no lo hace solo)
    const requiereTexto = 'BORRAR ' + ids.map((id) => '#' + id).join(' ');
    const plan: PasoDelPlan[] = [{
        ruta: RUTA_BORRAR,
        cuerpo: { ids, aplicar: true },
        conDryRun: false,
        descripcion: 'Borrar ' + ids.map((id) => '#' + id).join(' ') + ' con su recorrido y sus paradas',
    }];
    const dias = diasParaRecalcular(viajes);
    if (dias.length) {
        plan.push({
            ruta: RUTA_TARIFA_DIA,
            cuerpo: { dias },
            conDryRun: true,
            descripcion: 'Recalcular la tarifa del día de ' + dias.map((d) => d.chofer + ' el ' + fechaCorta(d.fecha)).join(', '),
        });
    }
    const titulo = ids.length === 1 ? 'Borrar el viaje #' + ids[0] : 'Borrar ' + ids.length + ' viajes';
    const resumen = motivo + '. Borra ' + ids.map((id) => '#' + id).join(' ') + '.'
        + ojoParaElResumen(perdidas)
        + ' No tiene vuelta atrás salvo restaurarlo desde la copia. Efecto en plata: ' + conSigno(efecto) + '.';
    const borrador: BorradorPropuesta = {
        titulo,
        resumen,
        viajes: idsDeTexto(ids.concat(porTarifa.ids, tarifa.considerados)),
        cambios,
        efectoPlata: efecto,
        riesgo: 'alto',
        requiereTexto,
        plan,
        simulacion: {
            sistema: sim ? {
                viajes: sim.viajes, porMes: sim.porMes, viajesSinCerrar: sim.viajesSinCerrar,
                seLlevaTambien: sim.seLlevaTambien, noEncontrados: sim.noEncontrados,
            } : null,
            tarifaDelDia: tarifa.dias,
        },
    };
    return proponerYContestar(ctx, borrador, notas, sim && sim.seLlevaTambien ? { seLlevaTambien: sim.seLlevaTambien } : undefined);
}

// ─────────────────────────────── proponer_restaurar_viajes ───────────────────────────────

/** Una copia de un viaje borrado, lista para /api/admin/restaurar-viajes. */
interface CopiaEncontrada {
    id: number;
    /** de donde salio, en castellano */
    fuente: string;
    /** cuando se borro (YYYY-MM-DD HH:MM) */
    borradoEl: string;
    /** true = viaje, recorrido y paradas; false = falta algo */
    completa: boolean;
    viaje: { trip: any; route: any; stops: any[] };
    notas: string[];
}

function momento(v: any): string {
    const f = new Date(v);
    return isNaN(f.getTime()) ? '' : diaBuenosAires(f) + ' ' + horaBA(f);
}

/** La copia que hay en una fila de la Auditoria (borrado por numero). */
function copiaDesdeAuditoria(id: number, fila: any): CopiaEncontrada | null {
    const b = leerJson(fila.before);
    if (!b || typeof b !== 'object') return null;
    const cuando = momento(fila.createdAt);

    // a) La que guarda el asistente antes de borrar: completa
    const r = b.respaldoParaRestaurar;
    if (r && r.trip && Number(r.trip.id) === id) {
        if (r.unidoDentroDe) {
            const paradas = (Array.isArray(r.stops) ? r.stops : []).map((s: any) => s.id).filter((x: any) => x);
            return {
                id, fuente: 'copia del asistente (antes de unirlo al #' + r.unidoDentroDe + ')', borradoEl: cuando, completa: true,
                viaje: { trip: sinNulos(r.trip), route: r.route || {}, stops: [] },
                notas: ['#' + id + ' se unió dentro del #' + r.unidoDentroDe + ': sus paradas siguen en ese viaje, así que vuelve sin paradas. '
                    + 'Para devolvérselas, después proponé mover desde el #' + r.unidoDentroDe + ' las paradas ' + paradas.join(', ') + ' (proponer_mover_paradas).'],
            };
        }
        return {
            id, fuente: 'copia completa del asistente', borradoEl: cuando, completa: true,
            viaje: { trip: sinNulos(r.trip), route: r.route || {}, stops: (Array.isArray(r.stops) ? r.stops : []).map(sinNulos) },
            notas: [],
        };
    }

    // b) La que deja la union de viajes (fusionar-viajes): parcial
    if (tiene(b, 'linkedRoute') && Number(b.id) === id) {
        const lr = b.linkedRoute || null;
        const trip: any = {};
        for (const k of Object.keys(b)) if (k !== 'linkedRoute') trip[k] = b[k];
        const paradas = lr && Array.isArray(lr.stops) ? lr.stops.map((s: any) => s.id).filter((x: any) => x) : [];
        return {
            id, fuente: 'copia de la unión de viajes (' + texto(fila.entityName) + ')', borradoEl: cuando, completa: false,
            viaje: {
                trip: sinNulos(trip),
                route: lr ? sinNulos({ gpsRouteId: lr.id, status: 'COMPLETED', actualStartTime: lr.actualStartTime, actualEndTime: lr.actualEndTime }) : {},
                stops: [],
            },
            notas: ['#' + id + ' se había unido a otro viaje: la copia es parcial (le faltan proveedor, estado, horarios cargados y auxiliares) '
                + 'y sus paradas siguen en el viaje con el que se unió' + (paradas.length ? ' (paradas ' + paradas.join(', ') + ')' : '') + '. Vuelve sin paradas.'],
        };
    }

    // c) La del borrado desde la pantalla: el viaje solo, sin paradas ni recorrido
    if (Number(b.id) === id && b.date) {
        const cerrado = ['COMPLETED', 'RETURNED'].indexOf(mayus(b.status)) >= 0;
        return {
            id, fuente: 'copia del borrado desde la pantalla', borradoEl: cuando, completa: false,
            viaje: { trip: sinNulos(b), route: { status: cerrado ? 'COMPLETED' : 'PLANNED' }, stops: [] },
            notas: ['#' + id + ' se borró desde la pantalla: esa copia tiene el viaje pero no sus paradas ni su recorrido, así que vuelve sin paradas '
                + '(las horas salen de la salida y la llegada cargadas). El GPS que quedó suelto se puede buscar con el GPS huérfano de ese día.'],
        };
    }
    return null;
}

/** La copia de un viaje en un respaldo de borrar-viajes (AppSettings). */
function copiaDesdeRespaldo(t: any, cuando: any): CopiaEncontrada {
    const lr = t.linkedRoute || null;
    const trip: any = {};
    for (const k of Object.keys(t)) if (k !== 'linkedRoute') trip[k] = t[k];
    return {
        id: Number(t.id),
        fuente: 'respaldo del borrado por número',
        borradoEl: momento(cuando),
        completa: true,
        viaje: {
            trip: sinNulos(trip),
            route: lr ? sinNulos({
                gpsRouteId: lr.id, driverId: lr.driverId, status: lr.status,
                actualStartTime: lr.actualStartTime, actualEndTime: lr.actualEndTime,
            }) : {},
            stops: lr && Array.isArray(lr.stops) ? lr.stops.map(sinNulos) : [],
        },
        notas: [],
    };
}

/** Busca la mejor copia de cada viaje borrado: la del asistente o la del
 *  respaldo por numero (completas), y si no, la del borrado de la pantalla o
 *  la de la union (parciales). */
async function buscarCopias(prisma: PrismaClient, ids: number[]): Promise<Map<number, CopiaEncontrada>> {
    const encontradas = new Map<number, CopiaEncontrada>();
    const desde = new Date(Date.now() - DIAS_DE_COPIAS * 24 * 3600000);
    const quedarse = (c: CopiaEncontrada) => {
        const previa = encontradas.get(c.id);
        // Gana la completa; entre iguales, la primera (vienen de la mas nueva a la mas vieja)
        if (!previa || (c.completa && !previa.completa)) encontradas.set(c.id, c);
    };

    // 1. Por numero de viaje
    const filas: any[] = await prisma.auditLog.findMany({
        where: {
            action: 'DELETE',
            entity: { equals: 'trip', mode: 'insensitive' },
            entityId: { in: ids.map(String) },
            createdAt: { gte: desde },
        },
        orderBy: { createdAt: 'desc' },
        take: 300,
        select: { entityId: true, entityName: true, before: true, createdAt: true },
    });
    for (const f of filas) {
        const c = copiaDesdeAuditoria(Number(f.entityId), f);
        if (c) quedarse(c);
    }

    // 2. Borrados por lista de numeros: la copia esta en AppSettings
    const faltan = ids.filter((id) => !(encontradas.get(id) && encontradas.get(id)!.completa));
    if (faltan.length) {
        const masivos: any[] = await prisma.auditLog.findMany({
            where: {
                action: 'DELETE',
                entity: { equals: 'trip', mode: 'insensitive' },
                entityId: '0',
                after: { contains: 'viajes_backup_' },
                createdAt: { gte: desde },
            },
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: { before: true, after: true, createdAt: true },
        });
        for (const f of masivos) {
            const antes = leerJson(f.before);
            const despues = leerJson(f.after);
            const delLog = idsDeTexto(antes && antes.ids);
            const toca = faltan.filter((id) => delLog.indexOf(id) >= 0 && !(encontradas.get(id) && encontradas.get(id)!.completa));
            if (!toca.length || !despues || !despues.backupKey) continue;
            const fila = await prisma.appSettings.findUnique({ where: { key: String(despues.backupKey) } });
            const lista = fila ? leerJson(fila.value) : null;
            if (!Array.isArray(lista)) continue;
            for (const t of lista) {
                if (t && toca.indexOf(Number(t.id)) >= 0) quedarse(copiaDesdeRespaldo(t, f.createdAt));
            }
        }
    }
    return encontradas;
}

async function ejecutarRestaurar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const ids = idsDeTexto(input && input.ids);
    if (!ids.length) return fallo('Falta "ids": los números de los viajes borrados');
    if (ids.length > MAX_RESTAURAR) return fallo('Son ' + ids.length + ' viajes: de a ' + MAX_RESTAURAR + ' como máximo');
    const motivo = texto(input && input.motivo).slice(0, 500);
    const notas: string[] = [];

    // 1. Los que todavia existen no se tocan
    const existen: any[] = await ctx.prisma.trip.findMany({ where: { id: { in: ids } }, select: { id: true } });
    const yaEstan = existen.map((t) => t.id);
    if (yaEstan.length) notas.push('Estos no están borrados, no se tocan: ' + yaEstan.map((id) => '#' + id).join(' '));
    const buscados = ids.filter((id) => yaEstan.indexOf(id) < 0);
    if (!buscados.length) return fallo('Ninguno de esos viajes está borrado: ' + ids.map((id) => '#' + id).join(' '));

    // 2. Las copias
    ctx.avisar('Buscando la copia de los viajes en la Auditoría');
    const copias = await buscarCopias(ctx.prisma, buscados);
    const sinCopia = buscados.filter((id) => !copias.has(id));
    if (sinCopia.length) {
        notas.push('Sin copia en el historial (guarda unos ' + DIAS_DE_COPIAS + ' días): ' + sinCopia.map((id) => '#' + id).join(' ')
            + '. Se pueden reconstruir a mano con el GPS y los exportables, pero eso no se hace desde acá.');
    }
    const lista = buscados.filter((id) => copias.has(id)).map((id) => copias.get(id)!);
    if (!lista.length) return fallo(notas.join(' | '));
    for (const c of lista) for (const n of c.notas) notas.push(n);

    // 3. Que los establecimientos de las paradas existan (si no, el sistema no puede crearlas)
    const clientes: string[] = [];
    for (const c of lista) for (const s of c.viaje.stops) if (s.clientId && clientes.indexOf(String(s.clientId)) < 0) clientes.push(String(s.clientId));
    if (clientes.length) {
        const hay: any[] = await ctx.prisma.client.findMany({ where: { id: { in: clientes } }, select: { id: true } });
        const faltan = clientes.filter((cid) => !hay.some((h) => h.id === cid));
        if (faltan.length) {
            for (const c of lista) {
                const antes = c.viaje.stops.length;
                c.viaje.stops = c.viaje.stops.filter((s: any) => faltan.indexOf(String(s.clientId)) < 0);
                if (c.viaje.stops.length < antes) {
                    notas.push('#' + c.id + ': ' + (antes - c.viaje.stops.length) + ' parada(s) son de establecimientos que ya no existen: vuelve sin ellas.');
                }
            }
        }
    }

    // 4. Lo que el sistema haria (dryRun)
    ctx.avisar('Simulando la restauración en el sistema');
    const viajes = lista.map((c) => c.viaje);
    let sim: any;
    try {
        sim = await ctx.puente.post(RUTA_RESTAURAR, { viajes, dryRun: true });
    } catch (e: any) {
        return fallo('El sistema no aceptó la restauración: ' + errorTexto(e));
    }
    const resultado: any[] = sim && Array.isArray(sim.resultado) ? sim.resultado : [];
    const conError = resultado.filter((r) => r && r.error);
    if (conError.length) return fallo('El sistema no puede restaurar: ' + conError.map((r) => '#' + r.id + ': ' + texto(r.error)).join('; '));

    // 5. La tarifa del dia con los viajes de vuelta
    const paraTarifa: ViajeParaTarifa[] = lista.map((c) => {
        const t = c.viaje.trip;
        const r = c.viaje.route || {};
        const arr = r.actualStartTime || t.exitTime;
        const ms = arr ? Date.parse(arr) : NaN;
        return {
            clave: c.id, orden: c.id, etiqueta: '#' + c.id,
            date: new Date(t.date),
            driver: t.driver || null, provider: t.provider || null, contractType: t.contractType || null,
            value: pesos(t.value), pagaAparte: t.pagaAparte === true,
            observations: t.observations || null, notes: t.notes || null,
            arranque: isFinite(ms) ? ms : Infinity,
        };
    });
    const tarifa = await simularTarifaDelDia(ctx.prisma, { nuevos: paraTarifa });
    for (const n of tarifa.notas) notas.push(n);

    // 6. Los cambios
    const cambios: CambioPropuesto[] = [];
    let efecto = 0;
    for (const c of lista) {
        const t = c.viaje.trip;
        const final = tarifa.finales.has(c.id) ? tarifa.finales.get(c.id)! : pesos(t.value);
        cambios.push({
            viaje: c.id,
            campo: 'viaje',
            antes: 'borrado el ' + c.borradoEl,
            despues: 'restaurado: ' + describirViaje({ ...t, value: final }) + ' · ' + c.viaje.stops.length + ' parada(s)'
                + ' · ' + c.fuente,
        });
        efecto += final;
        if (final !== pesos(t.value)) {
            notas.push('#' + c.id + ' tenía ' + plata(pesos(t.value)) + ' y vuelve con ' + plata(final) + ' por la tarifa del día.');
        }
    }
    const porTarifa = cambiosPorTarifa(tarifa, lista.map((c) => c.id));
    for (const c of porTarifa.cambios) cambios.push(c);
    efecto += porTarifa.efecto;
    if (porTarifa.ids.length) {
        notas.push('Al volver, la tarifa del día le cambia la plata a ' + porTarifa.ids.map((id) => '#' + id).join(' ') + '. Ya está sumado en el efecto.');
    }

    // 7. El plan: restaurar, y despues la tarifa del dia (restaurar-viajes no la recalcula)
    const plan: PasoDelPlan[] = [{
        ruta: RUTA_RESTAURAR,
        cuerpo: { viajes },
        conDryRun: true,
        descripcion: 'Volver a crear ' + lista.map((c) => '#' + c.id).join(' ') + ' con su mismo número',
    }];
    const dias = diasParaRecalcular(lista.map((c) => c.viaje.trip));
    if (dias.length) {
        plan.push({
            ruta: RUTA_TARIFA_DIA,
            cuerpo: { dias },
            conDryRun: true,
            descripcion: 'Recalcular la tarifa del día de ' + dias.map((d) => d.chofer + ' el ' + fechaCorta(d.fecha)).join(', '),
        });
    }
    // Al borrar, los puntos GPS quedan sueltos (sin recorrido): al aplicar se le
    // devuelven al viaje los de su chofer en su horario (lo hace aplicar.ts).
    notas.push('El GPS: al aplicar se le devuelven al viaje los puntos de su chofer en su horario, si siguen guardados. Si quedara sin recorrido, se puede pedir pasarle el GPS de ese día.');
    const parciales = lista.filter((c) => !c.completa || !c.viaje.stops.length);
    const titulo = lista.length === 1 ? 'Restaurar el viaje #' + lista[0].id : 'Restaurar ' + lista.length + ' viajes';
    const resumen = (motivo ? motivo + '. ' : '') + 'Vuelve a crear ' + lista.map((c) => '#' + c.id).join(' ')
        + ' con su mismo número desde la copia guardada'
        + (parciales.length ? ' (' + parciales.map((c) => '#' + c.id).join(' ') + ' vuelve(n) sin paradas)' : '')
        + '. Efecto en plata: ' + conSigno(efecto) + '.';
    const borrador: BorradorPropuesta = {
        titulo,
        resumen,
        viajes: idsDeTexto(lista.map((c) => c.id).concat(porTarifa.ids, tarifa.considerados)),
        cambios,
        efectoPlata: efecto,
        riesgo: parciales.length || Math.abs(efecto) >= PLATA_ALTA ? 'alto' : 'medio',
        requiereTexto: null,
        plan,
        simulacion: { sistema: sim, fuentes: lista.map((c) => ({ id: c.id, fuente: c.fuente, borradoEl: c.borradoEl, completa: c.completa })), tarifaDelDia: tarifa.dias },
    };
    return proponerYContestar(ctx, borrador, notas, {
        copias: lista.map((c) => ({ viaje: c.id, fuente: c.fuente, borradoEl: c.borradoEl, paradas: c.viaje.stops.length, completa: c.completa })),
    });
}

// ─────────────────────────────── proponer_fusionar_viajes ───────────────────────────────

async function ejecutarFusionar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const idA = Number(input && input.principal);
    const idB = Number(input && input.secundario);
    if (!Number.isSafeInteger(idA) || idA <= 0 || !Number.isSafeInteger(idB) || idB <= 0) {
        return fallo('Faltan "principal" y "secundario" (números de viaje)');
    }
    if (idA === idB) return fallo('El principal y el secundario tienen que ser viajes distintos');
    const marcarEntregadas = input && input.marcarEntregadas === true;
    const motivo = texto(input && input.motivo).slice(0, 500);

    // 1. Los dos viajes
    const sel = {
        id: true, date: true, driver: true, provider: true, contractType: true, value: true, pagaAparte: true,
        observations: true, notes: true, status: true, reparto: true, rutas: true, businessUnit: true, exitTime: true,
        linkedRoute: { select: { id: true, actualStartTime: true, actualEndTime: true, stops: { select: { id: true } } } },
    };
    const [A, B]: any[] = await Promise.all([
        ctx.prisma.trip.findUnique({ where: { id: idA }, select: sel }),
        ctx.prisma.trip.findUnique({ where: { id: idB }, select: sel }),
    ]);
    if (!A) return fallo('No existe el viaje #' + idA);
    if (!B) return fallo('No existe el viaje #' + idB);
    if (!A.linkedRoute) return fallo('El #' + idA + ' no tiene recorrido: no hay dónde poner las paradas. Probá al revés (principal #' + idB + ').');
    if (diaBuenosAires(A.date) !== diaBuenosAires(B.date)) {
        return fallo('Son de días distintos (#' + idA + ' el ' + diaBuenosAires(A.date) + ', #' + idB + ' el ' + diaBuenosAires(B.date) + '): solo se unen viajes del mismo día');
    }
    if (!mismoNombrePersona(A.driver, B.driver) && mayus(A.driver) !== mayus(B.driver)) {
        return fallo('Son de choferes distintos (' + (texto(A.driver) || 'sin chofer') + ' y ' + (texto(B.driver) || 'sin chofer')
            + '). Si uno tiene mal el chofer, primero corregilo con proponer_editar_viajes.');
    }

    // 2. Lo que el sistema haria (dryRun)
    ctx.avisar('Simulando la unión en el sistema');
    let sim: any;
    try {
        sim = await ctx.puente.post(RUTA_FUSIONAR, { principal: idA, secundario: idB, marcarEntregadas, dryRun: true });
    } catch (e: any) {
        return fallo('El sistema no aceptó la unión: ' + errorTexto(e));
    }
    const plan0 = (sim && sim.plan) || {};

    // 3. Los cambios del principal
    const notas: string[] = [];
    const cambios: CambioPropuesto[] = [];
    const unidadAntes = texto(A.businessUnit);
    if (texto(plan0.unidadNueva) && texto(plan0.unidadNueva) !== unidadAntes) {
        cambios.push({ viaje: idA, campo: 'unidad de negocio', antes: unidadAntes || '(vacío)', despues: texto(plan0.unidadNueva) });
    }
    const rutasAntes = Array.isArray(A.rutas) && A.rutas.length ? leerRutas(A.rutas) : leerRutas(A.reparto);
    const rutasDespues = Array.isArray(plan0.rutasNuevas) ? leerRutas(plan0.rutasNuevas) : rutasAntes;
    if (JSON.stringify(rutasAntes) !== JSON.stringify(rutasDespues)) {
        cambios.push({ viaje: idA, campo: 'rutas', antes: mostrar('rutas', rutasAntes), despues: mostrar('rutas', rutasDespues) });
    }
    const gps = plan0.gpsNuevo || {};
    const inicioAntes = horaBA(A.linkedRoute.actualStartTime);
    const finAntes = horaBA(A.linkedRoute.actualEndTime);
    if (gps.inicio && horaBA(gps.inicio) !== inicioAntes) cambios.push({ viaje: idA, campo: 'arranque', antes: inicioAntes || '(vacío)', despues: horaBA(gps.inicio) });
    if (gps.fin && horaBA(gps.fin) !== finAntes) cambios.push({ viaje: idA, campo: 'cierre', antes: finAntes || '(vacío)', despues: horaBA(gps.fin) });
    const paradasA = (A.linkedRoute.stops || []).length;
    const paradasFinal = Array.isArray(plan0.ordenFinal) ? plan0.ordenFinal.length : paradasA;
    cambios.push({ viaje: idA, campo: 'paradas', antes: paradasA + ' parada(s)', despues: paradasFinal + ' parada(s) (suma las del #' + idB + ')' });
    const entregadas: any[] = Array.isArray(plan0.paradasQueSeMarcanEntregadas) ? plan0.paradasQueSeMarcanEntregadas : [];
    if (entregadas.length) {
        cambios.push({ viaje: idA, campo: 'paradas sin marcar que pasan a entregadas', antes: '-', despues: entregadas.length + ' parada(s)' });
    }
    const vueltaQueSeBorra: any[] = Array.isArray(plan0.vueltaAlDepositoQueSeBorra) ? plan0.vueltaAlDepositoQueSeBorra : [];
    if (vueltaQueSeBorra.length) notas.push('La vuelta al depósito del #' + idB + ' no se pasa (nadie la tocó): el viaje termina una sola vez.');
    cambios.push({ viaje: idB, campo: 'viaje', antes: describirViaje(B), despues: 'unido dentro del #' + idA + ' (se borra, con copia completa en la Auditoría)' });

    // 4. La plata: B se borra y A puede cambiar de arranque (la tarifa del dia se recalcula)
    let efecto = -pesos(B.value);
    const editados = new Map<number, EdicionParaTarifa>();
    if (gps.inicio) {
        const ms = Date.parse(gps.inicio);
        if (isFinite(ms)) editados.set(idA, { campos: {}, arranque: ms });
    }
    const tarifa = await simularTarifaDelDia(ctx.prisma, { editados, borrados: [idB] });
    for (const n of tarifa.notas) notas.push(n);
    const porTarifa = cambiosPorTarifa(tarifa, [idB]);
    for (const c of porTarifa.cambios) cambios.push(c);
    efecto += porTarifa.efecto;
    if (pesos(B.value) > 0) {
        notas.push('El #' + idB + ' tenía ' + plata(pesos(B.value)) + ': al borrarse, esa plata sale del sistema'
            + (pagaAparteDe(B) ? ' (era "Paga aparte": si Tesorería igual lo paga, después hay que sumarlo al #' + idA + ')' : '') + '.');
    }
    if (porTarifa.ids.length) notas.push('La tarifa del día se reacomoda en ' + porTarifa.ids.map((id) => '#' + id).join(' ') + '. Ya está sumado en el efecto.');
    notas.push('Las paradas que no dicen de qué ruta son quedan con el nombre del reparto; si el viaje termina con varias unidades, revisá después las que queden SIN UNIDAD.');

    const titulo = 'Unir el #' + idB + ' dentro del #' + idA;
    const resumen = (motivo ? motivo + '. ' : '') + 'El #' + idA + ' se queda con las paradas, unidades y rutas del #' + idB
        + ', y el #' + idB + ' se borra (con copia). Efecto en plata: ' + conSigno(efecto) + '.';
    const borrador: BorradorPropuesta = {
        titulo,
        resumen,
        viajes: idsDeTexto([idA, idB].concat(porTarifa.ids, tarifa.considerados)),
        cambios,
        efectoPlata: efecto,
        riesgo: 'alto',
        requiereTexto: 'UNIR #' + idA + ' #' + idB,
        plan: [{
            ruta: RUTA_FUSIONAR,
            cuerpo: { principal: idA, secundario: idB, marcarEntregadas },
            conDryRun: true,
            descripcion: 'Pasar las paradas del #' + idB + ' al #' + idA + ', borrar el #' + idB + ' y recalcular la tarifa del día',
        }],
        simulacion: { sistema: sim, tarifaDelDia: tarifa.dias },
    };
    return proponerYContestar(ctx, borrador, notas);
}

/** Los avisos importantes al final del resumen de la tarjeta: los 3
 *  primeros y cuantos mas hay (la persona los lee antes de tocar Aplicar). */
function ojoParaElResumen(avisos: string[]): string {
    if (!avisos.length) return '';
    const primeros = avisos.slice(0, 3).map((a) => a.replace(/\s+$/, '')).join(' ');
    return ' Ojo: ' + primeros + (avisos.length > 3 ? ' (y ' + (avisos.length - 3) + ' aviso(s) más)' : '');
}

// ─────────────────────────────── Las herramientas ───────────────────────────────

const AVISO_PROPUESTA = ' No cambia nada: arma una propuesta "antes -> después" que se aplica solo cuando la persona toca "Aplicar" en la consola.';

export const HERRAMIENTAS_CAMBIOS: Herramienta[] = [
    {
        nombre: 'proponer_editar_viajes',
        tipo: 'propuesta',
        descripcion: 'Propone cambiar datos de uno o más viajes existentes (hasta ' + MAX_EDITAR + '): valor, paga aparte, observaciones, notas, estado, '
            + 'contrato, proveedor, chofer, rutas y unidad de negocio. Usala para "pasá el #10232 a 100.000", "el #10240 se paga aparte", '
            + '"el #9434 lo hizo X", "ese viaje es propio", "cancelá el #...". El sistema simula el cambio y la herramienta calcula la tarifa del día '
            + '(en tercerizados, el sistema la recalcula al guardar: un segundo viaje del día sin "Paga aparte" vuelve a $0 aunque se le ponga valor). '
            + 'Devuelve el id de la propuesta, los cambios campo por campo, el efecto total en plata (incluye los otros viajes del chofer que se mueven) y notas. '
            + 'No cambia fecha, reparto, horarios ni paradas: para el arranque y el cierre usá proponer_horarios_viaje; para horas de paradas, '
            + 'proponer_horarios_paradas; para pasar o agregar paradas, proponer_mover_paradas o proponer_agregar_parada.' + AVISO_PROPUESTA,
        esquema: {
            type: 'object',
            properties: {
                viajes: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_EDITAR,
                    description: 'Los viajes a cambiar, cada uno con sus campos nuevos',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'integer', description: 'Número de viaje (#10232 -> 10232)' },
                            campos: {
                                type: 'object',
                                description: 'Solo los campos que cambian',
                                properties: {
                                    value: { type: 'number', description: 'Valor en pesos enteros (100000)' },
                                    pagaAparte: { type: 'boolean', description: 'true = cobra aparte de la tarifa del día' },
                                    observations: { type: 'string', description: 'Observaciones (reemplaza el texto entero)' },
                                    notes: { type: 'string', description: 'Notas (reemplaza el texto entero)' },
                                    status: { type: 'string', enum: ESTADOS_VIAJE, description: 'PENDING sin arrancar, OUT_OF_PLANT en curso, COMPLETED cerrado, CANCELLED cancelado' },
                                    contractType: { type: 'string', enum: ['Propio', 'Tercerizado'] },
                                    provider: { type: 'string', description: 'Proveedor (dueño del flete), escrito como en los otros viajes' },
                                    driver: { type: 'string', description: 'Chofer, escrito como en los otros viajes' },
                                    rutas: { type: 'array', items: { type: 'string' }, description: 'Lista completa de rutas en orden: ["R8","R12"]' },
                                    businessUnit: { type: 'string', description: 'Una o varias separadas por coma: "SAE LANUS, SAM"' },
                                },
                                additionalProperties: false,
                            },
                        },
                        required: ['id', 'campos'],
                    },
                },
                motivo: { type: 'string', description: 'Por qué se cambia, en una frase (va en el resumen de la propuesta)' },
            },
            required: ['viajes'],
            additionalProperties: false,
        },
        etiqueta: (input: any) => {
            const ids = idsDeTexto(input && input.viajes);
            if (!ids.length) return 'Armando la propuesta de cambios';
            return 'Armando la propuesta para cambiar ' + (ids.length <= 4 ? ids.map((id) => '#' + id).join(' ') : ids.length + ' viajes');
        },
        ejecutar: async (input: any, ctx: ContextoAsistente) => {
            try {
                return await ejecutarEditar(input, ctx);
            } catch (e: any) {
                return fallo('No pude armar la propuesta: ' + errorTexto(e));
            }
        },
    },
    {
        nombre: 'proponer_crear_viaje',
        tipo: 'propuesta',
        descripcion: 'Propone cargar uno o más viajes nuevos a mano (hasta ' + MAX_CREAR + '), por ejemplo un evento o una reposición que Tesorería pagó '
            + 'y no estaba en el sistema. Se crean como viaje manual (no van a ningún celular) y sin paradas. Si falta el contrato o el proveedor, '
            + 'los toma de la ficha del chofer; si la fecha ya pasó y no se dice el estado, lo carga cerrado. Avisa si ese chofer ya tiene viajes ese día '
            + '(posible duplicado) y calcula la tarifa del día. Devuelve el id de la propuesta, los datos del viaje, el efecto en plata y notas.' + AVISO_PROPUESTA,
        esquema: {
            type: 'object',
            properties: {
                viajes: {
                    type: 'array',
                    minItems: 1,
                    maxItems: MAX_CREAR,
                    items: {
                        type: 'object',
                        properties: {
                            date: { type: 'string', description: 'Día del viaje, YYYY-MM-DD' },
                            driver: { type: 'string', description: 'Chofer' },
                            contractType: { type: 'string', enum: ['Propio', 'Tercerizado'], description: 'Si no se pone, sale de la ficha del chofer' },
                            provider: { type: 'string', description: 'Proveedor (si no se pone, sale de la ficha del chofer)' },
                            reparto: { type: 'string', description: 'R12, LIBRE, SAM 2 MARTES R12...' },
                            rutas: { type: 'array', items: { type: 'string' }, description: 'Lista de rutas en orden (la primera es el reparto)' },
                            tripType: { type: 'string', description: 'Tipo de viaje, p. ej. EVENTO' },
                            businessUnit: { type: 'string', description: 'Unidad o unidades de negocio separadas por coma' },
                            zone: { type: 'string' },
                            locality: { type: 'string' },
                            value: { type: 'number', description: 'Valor en pesos enteros. En tercerizados, si es el primer viaje del día y va en 0, toma la tarifa' },
                            pagaAparte: { type: 'boolean', description: 'true = cobra aparte de la tarifa del día (eventos, salidas aparte)' },
                            exitTime: { type: 'string', description: 'Salida del depósito, HH:MM (hora de Buenos Aires)' },
                            returnTime: { type: 'string', description: 'Llegada al depósito, HH:MM' },
                            status: { type: 'string', enum: ESTADOS_VIAJE },
                            isManual: { type: 'boolean', description: 'Por defecto true (no va a ningún celular)' },
                            auxiliar: { type: 'string' },
                            auxiliar2: { type: 'string' },
                            auxiliar3: { type: 'string' },
                            vehicle: { type: 'string', description: 'Patente' },
                            observations: { type: 'string' },
                            notes: { type: 'string' },
                            justificacion: { type: 'string', description: 'Por qué se hace el viaje (no lo ve el chofer)' },
                        },
                        required: ['date', 'driver'],
                        additionalProperties: false,
                    },
                },
                motivo: { type: 'string', description: 'Por qué se carga, en una frase' },
            },
            required: ['viajes'],
            additionalProperties: false,
        },
        etiqueta: (input: any) => {
            const v = input && Array.isArray(input.viajes) ? input.viajes : [];
            if (v.length === 1 && v[0]) return 'Armando la propuesta para cargar un viaje de ' + (texto(v[0].driver) || 'un chofer') + (texto(v[0].date) ? ' el ' + fechaCorta(v[0].date) : '');
            return 'Armando la propuesta para cargar ' + (v.length || 'unos') + ' viajes nuevos';
        },
        ejecutar: async (input: any, ctx: ContextoAsistente) => {
            try {
                return await ejecutarCrear(input, ctx);
            } catch (e: any) {
                return fallo('No pude armar la propuesta: ' + errorTexto(e));
            }
        },
    },
    {
        nombre: 'proponer_borrar_viajes',
        tipo: 'propuesta',
        descripcion: 'Propone borrar viajes por número (hasta ' + MAX_BORRAR + '), con su recorrido y sus paradas. Es definitivo: riesgo alto y, para aplicar, '
            + 'la persona tiene que escribir el texto exacto "BORRAR #id ...". Antes de borrar se guarda una copia completa en la Auditoría '
            + '(se puede volver atrás con proponer_restaurar_viajes). Avisa si el viaje tiene paradas marcadas, GPS, plata o está en curso, y recalcula '
            + 'la tarifa del día de ese chofer (si se borra el que cobraba, la tarifa pasa al que queda). Antes de usarla, mirá el viaje: muchas veces '
            + 'conviene pasarlo a $0, corregirlo o unirlo con otro.' + AVISO_PROPUESTA,
        esquema: {
            type: 'object',
            properties: {
                ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: MAX_BORRAR, description: 'Números de viaje a borrar' },
                motivo: { type: 'string', description: 'Por qué se borran (obligatorio: queda en la propuesta)' },
            },
            required: ['ids', 'motivo'],
            additionalProperties: false,
        },
        etiqueta: (input: any) => {
            const ids = idsDeTexto(input && input.ids);
            return 'Armando la propuesta para borrar ' + (ids.length && ids.length <= 5 ? ids.map((id) => '#' + id).join(' ') : (ids.length || 'unos') + ' viajes');
        },
        ejecutar: async (input: any, ctx: ContextoAsistente) => {
            try {
                return await ejecutarBorrar(input, ctx);
            } catch (e: any) {
                return fallo('No pude armar la propuesta: ' + errorTexto(e));
            }
        },
    },
    {
        nombre: 'proponer_restaurar_viajes',
        tipo: 'propuesta',
        descripcion: 'Propone volver a crear viajes borrados (hasta ' + MAX_RESTAURAR + '), con su MISMO número, desde la copia que quedó en la Auditoría: '
            + 'la completa que guarda el asistente o el borrado por número (viaje, recorrido y paradas), o la del borrado desde la pantalla y la de la '
            + 'unión de viajes (solo el viaje: vuelve sin paradas). No pisa viajes que existen. Recalcula la tarifa del día. Devuelve el id de la '
            + 'propuesta, de dónde salió cada copia, el efecto en plata y notas (por ejemplo, qué paradas habría que devolverle después).' + AVISO_PROPUESTA,
        esquema: {
            type: 'object',
            properties: {
                ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: MAX_RESTAURAR, description: 'Números de los viajes borrados' },
                motivo: { type: 'string', description: 'Por qué se restauran, en una frase' },
            },
            required: ['ids'],
            additionalProperties: false,
        },
        etiqueta: (input: any) => {
            const ids = idsDeTexto(input && input.ids);
            return 'Buscando la copia para restaurar ' + (ids.length && ids.length <= 5 ? ids.map((id) => '#' + id).join(' ') : (ids.length || 'unos') + ' viajes');
        },
        ejecutar: async (input: any, ctx: ContextoAsistente) => {
            try {
                return await ejecutarRestaurar(input, ctx);
            } catch (e: any) {
                return fallo('No pude armar la propuesta: ' + errorTexto(e));
            }
        },
    },
    {
        nombre: 'proponer_fusionar_viajes',
        tipo: 'propuesta',
        descripcion: 'Propone juntar en uno dos viajes que en realidad fueron UNO (mismo chofer, mismo día; por ejemplo el R a la mañana y el SAM '
            + 'después, o paradas intercaladas). El principal se queda con las paradas, unidades de negocio y rutas del secundario, su ventana de GPS '
            + 'se estira para cubrir los dos, y el secundario se borra (con copia completa en la Auditoría). Riesgo alto: para aplicar hay que escribir '
            + '"UNIR #principal #secundario". marcarEntregadas: true pasa a entregadas las paradas del secundario sin ninguna marca (cuando el chofer las '
            + 'entregó pero ya había cerrado el viaje). Devuelve el id de la propuesta, los cambios, el efecto en plata (la plata del secundario se pierde) y notas.'
            + AVISO_PROPUESTA,
        esquema: {
            type: 'object',
            properties: {
                principal: { type: 'integer', description: 'El viaje que queda (tiene que tener recorrido)' },
                secundario: { type: 'integer', description: 'El viaje que se absorbe y se borra' },
                marcarEntregadas: { type: 'boolean', description: 'Pasar a entregadas las paradas del secundario sin ninguna marca. Por defecto false' },
                motivo: { type: 'string', description: 'Por qué se unen, en una frase' },
            },
            required: ['principal', 'secundario'],
            additionalProperties: false,
        },
        etiqueta: (input: any) => 'Armando la propuesta para unir el #' + texto(input && input.secundario) + ' dentro del #' + texto(input && input.principal),
        ejecutar: async (input: any, ctx: ContextoAsistente) => {
            try {
                return await ejecutarFusionar(input, ctx);
            } catch (e: any) {
                return fallo('No pude armar la propuesta: ' + errorTexto(e));
            }
        },
    },
];
