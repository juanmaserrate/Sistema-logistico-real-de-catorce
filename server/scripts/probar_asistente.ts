/* ============================================================================
 * PRUEBAS DEL ASISTENTE IA DE VIAJES (sin IA y sin base de datos)
 * ============================================================================
 *   cd server && npx ts-node scripts/probar_asistente.ts
 *
 *   Con lecturas reales a r14trafico.com (solo GET, nunca un POST):
 *     Git Bash:    PROBAR_EN_VIVO=1 npx ts-node scripts/probar_asistente.ts
 *     PowerShell:  $env:PROBAR_EN_VIVO='1'; npx ts-node scripts/probar_asistente.ts
 *
 * Imprime cada prueba como OK o FALLA (y AVISO para lo que conviene mirar
 * pero no rompe nada). Al final dice "TODO OK", o sale con codigo 1.
 *
 * Partes:
 *  1) registro: la lista de herramientas esta bien armada y tiene el catalogo.
 *  2) util: recortar, horas h:mm, plata, numeros de viaje.
 *  3) almacen en memoria: sesiones, mensajes en orden, propuestas, vencimiento.
 *  4) agente con un "modelo" de mentira que sigue un guion: corre
 *     herramientas, el historial solo se agrega, cada tool_use tiene su
 *     tool_result, una entrada mal armada vuelve con is_error, cancelar deja
 *     el tool_result de cancelado, y sin clave avisa.
 *  5) aplicar: almacen en memoria, prisma de mentira y puente de mentira que
 *     anota cada llamada. Ademas, los bloqueos del puente (sin red).
 *  6) EN VIVO (opcional, PROBAR_EN_VIVO=1): GET de solo lectura.
 *  7) rutas punta a punta: un servidor de prueba en 127.0.0.1 con las rutas
 *     reales (rutas.ts), el agente con el SDK real (el pedido a la IA se
 *     atiende aca, va a una direccion .invalid y nunca sale a la red), el
 *     almacen de Prisma sobre una base de mentira en memoria y herramientas
 *     reales. Prueba los mismos endpoints y eventos que usa la consola, una
 *     propuesta (prueba_propuesta) y el boton Aplicar contra un viajes-guardar
 *     de mentira de ese mismo servidor de prueba.
 *
 * Seguridad: ANTES de cargar nada se borra la clave de la IA, se pone una
 * DATABASE_URL que no lleva a ningun lado y PORT=1 (un puente creado "por
 * defecto" apunta a 127.0.0.1:1, donde no hay nadie). Ninguna prueba escribe
 * en la base ni hace un POST de verdad.
 *
 * Para las partes 4 y 7 se agregan herramientas de mentira (prueba_lectura,
 * prueba_lenta y prueba_propuesta) al final de la lista de herramientas/cambios.ts ANTES de que
 * el registro arme la lista. Solo viven en este proceso: no se toca ningun
 * archivo. La parte 1 las deja afuera al contar.
 * ========================================================================= */

import type { PrismaClient } from '@prisma/client';
import type {
    AlmacenAsistente,
    BorradorPropuesta,
    ContextoAsistente,
    EventoConsola,
    Herramienta,
    Propuesta,
    PropuestaPublica,
    PuenteAdmin,
    ResultadoHerramienta,
    UsuarioAsistente,
} from '../src/asistente/tipos';

// ─────────────────────────── 0. Seguridad primero ───────────────────────────
// (Los modulos del asistente se cargan mas abajo con require, DESPUES de esto.)

process.env.ANTHROPIC_API_KEY = '';   // nunca se llama a la IA de verdad (y dotenv no la pisa)
process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
process.env.PORT = '1';               // un puente por defecto no llega a ningun servidor
delete process.env.ASISTENTE_ACTIVO;
delete process.env.ASISTENTE_MODELO;
delete process.env.ASISTENTE_ESFUERZO;
delete process.env.ASISTENTE_LIMITE_DIARIO;

type ModUtil = typeof import('../src/asistente/util');
type ModAlmacen = typeof import('../src/asistente/almacen');
type ModRegistro = typeof import('../src/asistente/registro');
type ModAgente = typeof import('../src/asistente/agente');
type ModPrompt = typeof import('../src/asistente/prompt');
type ModAplicar = typeof import('../src/asistente/aplicar');
type ModPuente = typeof import('../src/asistente/puenteAdmin');
type ModCambios = typeof import('../src/asistente/herramientas/cambios');

// ─────────────────────────── Como se anotan las pruebas ───────────────────────────

let oks = 0;
let fallas = 0;
const avisos: string[] = [];
const partesConFalla: string[] = [];
let parteActual = '';

function mostrar(v: any): string {
    try {
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        if (s === undefined) return String(v);
        return s.length > 600 ? s.slice(0, 600) + '…' : s;
    } catch (e) {
        return String(v);
    }
}

function mensajeDe(e: unknown): string {
    if (e && typeof e === 'object' && 'message' in e) return String((e as any).message);
    return String(e);
}

/** Anota una prueba. Devuelve si dio bien. */
function esperar(que: string, ok: boolean, detalle?: any): boolean {
    if (ok) {
        oks++;
        console.log('  OK     ' + que);
    } else {
        fallas++;
        if (partesConFalla.indexOf(parteActual) < 0) partesConFalla.push(parteActual);
        console.log('  FALLA  ' + que + (detalle !== undefined ? '\n           <- ' + mostrar(detalle) : ''));
    }
    return ok;
}

/** Algo para mirar que no rompe la prueba. */
function avisar(texto: string): void {
    avisos.push(texto);
    console.log('  AVISO  ' + texto);
}

function clonar<T>(v: T): T {
    return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function igual(a: any, b: any): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

/** Corta una espera que no termina nunca (una prueba colgada no cuelga todo). */
function conTiempo<T>(p: Promise<T>, ms: number, que: string): Promise<T> {
    return new Promise<T>((resolver, rechazar) => {
        const reloj = setTimeout(() => rechazar(new Error(que + ': no termino en ' + Math.round(ms / 1000) + ' s')), ms);
        p.then((v) => { clearTimeout(reloj); resolver(v); }, (e) => { clearTimeout(reloj); rechazar(e); });
    });
}

/** Corre una parte. Si tira un error, cuenta como FALLA y sigue con la proxima.
 *  Con `silenciar`, lo que el codigo escribe con console.warn/error se guarda
 *  y solo se muestra si la parte tuvo fallas (el agente avisa por consola
 *  cosas que en estas pruebas se provocan a proposito). */
async function parte(titulo: string, fn: () => Promise<void>, op: { ms?: number; silenciar?: boolean } = {}): Promise<void> {
    parteActual = titulo;
    console.log('\n' + titulo);
    const fallasAntes = fallas;
    const ruido: string[] = [];
    const warn = console.warn;
    const error = console.error;
    if (op.silenciar) {
        console.warn = (...a: any[]) => { ruido.push('warn: ' + a.map(mostrar).join(' ')); };
        console.error = (...a: any[]) => { ruido.push('error: ' + a.map(mostrar).join(' ')); };
    }
    try {
        await conTiempo(fn(), op.ms || 60000, titulo);
    } catch (e) {
        esperar('la parte termina sin tirar error', false, mensajeDe(e));
    } finally {
        console.warn = warn;
        console.error = error;
    }
    if (fallas > fallasAntes && ruido.length) {
        console.log('  (lo que escribio el codigo en consola durante esta parte:)');
        for (const r of ruido.slice(0, 30)) console.log('    ' + r.slice(0, 400));
    }
}

/** Corre algo que no deberia tirar error: si tira, FALLA y devuelve undefined. */
async function intentar<T>(que: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
        return await fn();
    } catch (e) {
        esperar(que + ' (sin tirar error)', false, mensajeDe(e));
        return undefined;
    }
}

/** Espera que algo TIRE error. */
async function esperarError(que: string, fn: () => Promise<any>): Promise<any> {
    try {
        await fn();
        esperar(que, false, 'no tiro error');
        return null;
    } catch (e) {
        esperar(que, true);
        return e;
    }
}

const cargados = new Map<string, any>();

/** Carga un modulo del asistente. Si no carga (error al compilar o al
 *  arrancar), FALLA una vez y devuelve null: las otras partes siguen. */
function cargar<T>(ruta: string): T | null {
    if (cargados.has(ruta)) return cargados.get(ruta);
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const m = require(ruta) as T;
        cargados.set(ruta, m);
        return m;
    } catch (e) {
        esperar('se carga ' + ruta.replace('../src/', 'src/') + '.ts', false, mensajeDe(e).slice(0, 1500));
        cargados.set(ruta, null);
        return null;
    }
}

// ─────────────────────────── Datos fijos ───────────────────────────

const USUARIO: UsuarioAsistente = { id: 'u-prueba', nombre: 'Prueba', rol: 'ADMIN' };
const OTRA_PERSONA: UsuarioAsistente = { id: 'u-otra', nombre: 'Otra', rol: null };
/** Numeros de viaje que no existen en produccion (por las dudas). */
const VIAJE_A = 999001;
const VIAJE_B = 999002;

/** Las herramientas del catalogo (nombres fijos del plan). */
const CATALOGO: string[] = [
    // viajes.ts
    'buscar_viajes', 'ver_viajes', 'historial_de_cambios', 'viajes_del_chofer_en_el_dia', 'buscar_personas',
    // auditoria.ts
    'auditar_mes', 'controles_de_auditoria', 'revisar_coherencia', 'viajes_sin_cerrar', 'buscar_duplicados',
    // exportable.ts
    'filas_del_exportable', 'horas_por_persona', 'leer_excel_subido', 'comparar_exportable_subido',
    // pagos.ts
    'control_tesoreria', 'tarifa_del_dia', 'tarifas_del_proveedor', 'resumen_de_pagos',
    // gpsHorarios.ts
    'gps_del_dia', 'rastro_de_parada', 'simular_reasignar_gps',
    'proponer_reasignar_gps', 'proponer_horarios_viaje', 'proponer_horarios_paradas', 'proponer_estimar_horas_paradas',
    'proponer_mover_paradas', 'proponer_agregar_parada',
    // cambios.ts
    'proponer_editar_viajes', 'proponer_crear_viaje', 'proponer_borrar_viajes', 'proponer_restaurar_viajes', 'proponer_fusionar_viajes',
];

// ─────────────────────────── Herramientas de mentira ───────────────────────────

const llamadasPruebaLectura: any[] = [];
/** Lo que hace prueba_lenta al arrancar (p. ej. cancelar el turno). */
let alArrancarLenta: (() => void) | null = null;

const HERRAMIENTAS_DE_PRUEBA: Herramienta[] = [
    {
        nombre: 'prueba_lectura',
        descripcion: 'Herramienta de mentira para las pruebas: devuelve el estado de un viaje inventado.',
        esquema: {
            type: 'object',
            properties: { viaje: { type: 'integer', description: 'Numero de viaje' } },
            required: ['viaje'],
            additionalProperties: false,
        },
        tipo: 'lectura',
        etiqueta: (input: any) => 'Probando con el viaje #' + (input && input.viaje),
        async ejecutar(input: any): Promise<ResultadoHerramienta> {
            llamadasPruebaLectura.push(clonar(input));
            return { ok: true, datos: { viaje: input.viaje, estado: 'cerrado', duracion: '4:35' } };
        },
    },
    {
        nombre: 'prueba_lenta',
        descripcion: 'Herramienta de mentira para las pruebas: no termina nunca (sirve para probar cancelar).',
        esquema: { type: 'object', properties: {}, additionalProperties: false },
        tipo: 'lectura',
        etiqueta: () => 'Probando algo que tarda',
        ejecutar(): Promise<ResultadoHerramienta> {
            if (alArrancarLenta) alArrancarLenta();
            return new Promise<ResultadoHerramienta>(() => { /* nunca termina */ });
        },
    },
    {
        // La usa la parte 7: propone cambiar el valor de un viaje inventado
        // (pasa por ctx.proponer de verdad, el de rutas.ts).
        nombre: 'prueba_propuesta',
        descripcion: 'Herramienta de mentira para las pruebas: propone pasar un viaje inventado a $100.000.',
        esquema: { type: 'object', properties: {}, additionalProperties: false },
        tipo: 'propuesta',
        etiqueta: () => 'Armando una propuesta de prueba',
        async ejecutar(_input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
            const p = await ctx.proponer({
                titulo: 'Pasar el #' + VIAJE_A + ' a $100.000',
                resumen: 'Prueba: cambia el valor de un viaje inventado.',
                viajes: [VIAJE_A],
                cambios: [{ viaje: VIAJE_A, campo: 'valor', antes: 90000, despues: 100000 }],
                efectoPlata: 10000,
                riesgo: 'bajo',
                plan: [{ ruta: '/api/admin/viajes-guardar', cuerpo: { editar: [{ id: VIAJE_A, value: 100000 }] }, conDryRun: true, descripcion: 'Cambiar el valor del #' + VIAJE_A }],
            });
            return { ok: true, datos: { propuesta: p.id, titulo: p.titulo, nota: 'Queda esperando que la persona toque Aplicar.' } };
        },
    },
];

/** Las agrega al final de HERRAMIENTAS_CAMBIOS antes de que el registro arme
 *  la lista (el registro la arma la primera vez que se le pide). */
function agregarHerramientasDePrueba(): boolean {
    const cambios = cargar<ModCambios>('../src/asistente/herramientas/cambios');
    if (!cambios || !Array.isArray(cambios.HERRAMIENTAS_CAMBIOS)) return false;
    try {
        for (const h of HERRAMIENTAS_DE_PRUEBA) {
            if (cambios.HERRAMIENTAS_CAMBIOS.indexOf(h) < 0) cambios.HERRAMIENTAS_CAMBIOS.push(h);
        }
        return true;
    } catch (e) {
        esperar('se pueden agregar herramientas de prueba', false, mensajeDe(e));
        return false;
    }
}

const esDePrueba = (h: Herramienta): boolean => !!h && typeof h.nombre === 'string' && h.nombre.indexOf('prueba_') === 0;

/** Una entrada de ejemplo armada con el esquema (solo los obligatorios). */
function ejemploDeEntrada(esq: any, prof = 0): any {
    const salida: any = {};
    if (!esq || typeof esq !== 'object' || prof > 4) return salida;
    const props = esq.properties && typeof esq.properties === 'object' ? esq.properties : {};
    const req: string[] = Array.isArray(esq.required) ? esq.required : [];
    for (const k of req) salida[k] = ejemploDeValor(k, props[k], prof);
    return salida;
}

function ejemploDeValor(nombre: string, esq: any, prof: number): any {
    if (!esq || typeof esq !== 'object') return 'R13';
    if (Array.isArray(esq.enum) && esq.enum.length) return esq.enum[0];
    const tipo = Array.isArray(esq.type) ? esq.type.filter((t: any) => t !== 'null')[0] : esq.type;
    const n = nombre.toLowerCase();
    switch (tipo) {
        case 'integer':
        case 'number':
            return 9434;
        case 'boolean':
            return false;
        case 'array':
            return [ejemploDeValor(nombre, esq.items, prof + 1)];
        case 'object':
            return ejemploDeEntrada(esq, prof + 1);
        default:
            if (n.indexOf('mes') >= 0) return '2026-11';
            if (n.indexOf('fecha') >= 0 || n.indexOf('desde') >= 0 || n.indexOf('hasta') >= 0 || n === 'dia') return '2026-11-24';
            if (n.indexOf('archivo') >= 0) return 'archivo-de-prueba';
            return 'R13';
    }
}

// ─────────────────────────── Prisma de mentira ───────────────────────────

/** Marca del error del prisma que "no tiene base" (para la prueba en vivo). */
const MARCA_SIN_BASE = 'PRUEBA_SIN_BASE';
const METODOS_LECTURA = ['findMany', 'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'count', 'groupBy', 'aggregate'];

interface PrismaFalso {
    cliente: PrismaClient;
    lecturas: string[];
    /** escrituras que NO estan permitidas (todo menos auditLog.create) */
    escrituras: string[];
    /** lo que se anoto en la Auditoria (auditLog.create) */
    auditoria: any[];
}

function fechaVersion(base: number, v: number): Date {
    return new Date(base + v * 60000);
}

function paradasFalsas(id: number, rutaId: number, v: number): any[] {
    const base = Date.UTC(2026, 10, 24, 12, 0, 0);
    return [1, 2].map((sec) => ({
        id: id * 10 + sec, routeId: rutaId, sequence: sec, plannedSequence: sec, status: 'COMPLETED',
        actualArrival: fechaVersion(base + sec * 3600000, v), actualDeparture: fechaVersion(base + sec * 3600000 + 600000, v),
        isReturnToBase: false, ruta: 'R99', client: { name: 'ESCUELA PRUEBA ' + sec },
    }));
}

function rutaFalsa(id: number, v: number): any {
    const rutaId = id + 1000000;
    return {
        id: rutaId, tripId: id, status: 'COMPLETED',
        actualStartTime: fechaVersion(Date.UTC(2026, 10, 24, 11, 0, 0), v),
        actualEndTime: new Date(Date.UTC(2026, 10, 24, 16, 0, 0)),
        updatedAt: fechaVersion(Date.UTC(2026, 10, 24, 18, 0, 0), v),
        stops: paradasFalsas(id, rutaId, v),
    };
}

/** Un viaje inventado. Con cada "version" cambian la hora de modificacion,
 *  el valor, las observaciones y las horas: es como si alguien lo tocara. */
function viajeFalso(id: number, v: number): any {
    return {
        id, date: new Date('2026-11-24T03:00:00.000Z'), driver: 'CHOFER PRUEBA', provider: 'PROVEEDOR PRUEBA',
        contractType: 'Tercerizado', reparto: 'R99', rutas: ['R99'], businessUnit: 'SAE PRUEBA',
        value: 290000 + (v - 1) * 1000, pagaAparte: false, status: 'COMPLETED', paymentStatus: null,
        observations: 'version ' + v, notes: null, vuelta: 1, isManual: false, assignedMobileUser: 'R99',
        exitTime: fechaVersion(Date.UTC(2026, 10, 24, 11, 0, 0), v), returnTime: new Date(Date.UTC(2026, 10, 24, 16, 0, 0)),
        createdAt: new Date('2026-11-20T12:00:00.000Z'), updatedAt: fechaVersion(Date.UTC(2026, 10, 24, 18, 0, 0), v),
        linkedRoute: rutaFalsa(id, v), stops: [], tramos: [], locations: [],
    };
}

function idsDelWhere(args: any): number[] | null {
    const w = args && args.where;
    if (!w || w.id === undefined) return null;
    if (typeof w.id === 'number') return [w.id];
    if (w.id && Array.isArray(w.id.in)) return w.id.in.map(Number);
    return null;
}

function filasFalsas(modelo: string, args: any, v: number): any[] {
    const ids = idsDelWhere(args);
    const todos = [VIAJE_A, VIAJE_B];
    const salida: any[] = [];
    switch (modelo) {
        case 'trip':
            for (const id of (ids || todos)) salida.push(viajeFalso(id, v));
            return salida;
        case 'route':
            for (const id of todos) salida.push(rutaFalsa(id, v));
            return salida;
        case 'stop':
        case 'tripStop':
            for (const id of todos) for (const p of paradasFalsas(id, id + 1000000, v)) salida.push(p);
            return salida;
        default:
            return salida;
    }
}

/** Un PrismaClient de mentira: lee viajes inventados (que cambian con
 *  estado.version), anota la Auditoria y NO deja escribir nada mas.
 *  Con tirarSiSeUsa, cualquier uso tira un error con MARCA_SIN_BASE. */
function crearPrismaFalso(op: { estado?: { version: number }; tirarSiSeUsa?: boolean } = {}): PrismaFalso {
    const lecturas: string[] = [];
    const escrituras: string[] = [];
    const auditoria: any[] = [];
    const estado = op.estado || { version: 1 };
    const sinBase = (que: string): void => {
        if (!op.tirarSiSeUsa) return;
        lecturas.push(que);
        throw new Error(MARCA_SIN_BASE + ': esta prueba no tiene base de datos (' + que + ')');
    };
    const modelo = (nombre: string): any => new Proxy({}, {
        get(_t, metodo) {
            if (typeof metodo !== 'string' || metodo === 'then') return undefined;
            const que = nombre + '.' + metodo;
            if (METODOS_LECTURA.indexOf(metodo) >= 0) {
                return async (args?: any) => {
                    sinBase(que);
                    lecturas.push(que);
                    const filas = filasFalsas(nombre, args, estado.version);
                    switch (metodo) {
                        case 'findMany': return filas;
                        case 'count': return filas.length;
                        case 'groupBy': return [];
                        case 'aggregate': return {
                            _count: { _all: filas.length, id: filas.length },
                            _max: { updatedAt: fechaVersion(Date.UTC(2026, 10, 24, 18, 0, 0), estado.version), id: filas.length ? filas[filas.length - 1].id : null },
                            _min: {}, _sum: {}, _avg: {},
                        };
                        case 'findUniqueOrThrow':
                        case 'findFirstOrThrow':
                            if (!filas.length) throw new Error('PRUEBA: no encontrado (' + que + ')');
                            return filas[0];
                        default: return filas.length ? filas[0] : null;
                    }
                };
            }
            if (nombre === 'auditLog' && metodo === 'create') {
                return async (args?: any) => {
                    sinBase(que);
                    auditoria.push(clonar(args && args.data));
                    return { id: auditoria.length, ...(args && args.data) };
                };
            }
            return async () => {
                escrituras.push(que);
                throw new Error('PRUEBA: escribir en la base esta prohibido (' + que + ')');
            };
        },
    });
    const cliente: any = new Proxy({}, {
        get(_t, prop) {
            if (typeof prop !== 'string' || prop === 'then') return undefined;
            if (prop === '$transaction') {
                return async (arg: any) => (typeof arg === 'function' ? arg(cliente) : Promise.all(arg));
            }
            if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
                return async () => {
                    sinBase(prop);
                    lecturas.push(prop);
                    return filasFalsas('trip', null, estado.version).map((t) => ({ id: t.id, updatedAt: t.updatedAt, value: t.value }));
                };
            }
            if (prop === '$executeRaw' || prop === '$executeRawUnsafe') {
                return async () => {
                    escrituras.push(prop);
                    throw new Error('PRUEBA: escribir en la base esta prohibido (' + prop + ')');
                };
            }
            if (prop.charAt(0) === '$') return async () => undefined;
            return modelo(prop);
        },
    });
    return { cliente: cliente as PrismaClient, lecturas, escrituras, auditoria };
}

// ─────────────────────────── Puente de mentira ───────────────────────────

interface LlamadaPuente {
    metodo: 'GET' | 'POST' | 'ARCHIVO';
    ruta: string;
    datos: any;
}

/** Anota cada llamada y contesta como si todo saliera bien. Si `fallarEn.ruta`
 *  coincide con la ruta de un POST, ese POST falla. */
function crearPuenteFalso(estado: { version: number } = { version: 1 }): {
    puente: PuenteAdmin; llamadas: LlamadaPuente[]; fallarEn: { ruta: string | null; error?: any };
    respuestas: Record<string, any>;
} {
    const llamadas: LlamadaPuente[] = [];
    const fallarEn: { ruta: string | null; error?: any } = { ruta: null };
    /** Lo que contesta una ruta al aplicar (sin dryRun), si se quiere otra cosa que "hecho". */
    const respuestas: Record<string, any> = {};
    const puente: PuenteAdmin = {
        async get(ruta, query) {
            llamadas.push({ metodo: 'GET', ruta, datos: clonar(query || {}) });
            if (ruta.indexOf('/api/admin/paradas-de-viajes') === 0) {
                const ids = String((query && query.ids) || '').split(',').map(Number).filter((n) => n > 0);
                return {
                    viajes: ids.map((id) => ({
                        id, fecha: '2026-11-24', valor: 290000 + (estado.version - 1) * 1000, estado: 'COMPLETED',
                        paradas: paradasFalsas(id, id + 1000000, estado.version).map((p) => ({
                            id: p.id, sec: p.sequence, nombre: p.client.name, estado: p.status,
                            llegada: p.actualArrival.toISOString(), salida: p.actualDeparture.toISOString(),
                        })),
                    })),
                };
            }
            return {};
        },
        async post(ruta, cuerpo) {
            llamadas.push({ metodo: 'POST', ruta, datos: clonar(cuerpo === undefined ? null : cuerpo) });
            if (fallarEn.ruta === ruta) throw (fallarEn.error || new Error('El sistema respondio 500 en ' + ruta + ': falla de prueba'));
            const simula = !!(cuerpo && cuerpo.dryRun === true);
            if (!simula && respuestas[ruta] !== undefined) return clonar(respuestas[ruta]);
            return { ok: true, dryRun: simula, aplicado: !simula, fusionado: !simula, mensaje: 'hecho (prueba)' };
        },
        async postArchivo(ruta, cuerpo) {
            llamadas.push({ metodo: 'ARCHIVO', ruta, datos: clonar(cuerpo === undefined ? null : cuerpo) });
            return Buffer.alloc(0);
        },
    };
    return { puente, llamadas, fallarEn, respuestas };
}

function crearCtx(op: {
    sesionId: string;
    prisma: PrismaClient;
    puente: PuenteAdmin;
    hoy: string;
    avisos?: string[];
    proponer?: (b: BorradorPropuesta) => Promise<PropuestaPublica>;
}): ContextoAsistente {
    const lista = op.avisos || [];
    return {
        prisma: op.prisma,
        usuario: USUARIO,
        sesionId: op.sesionId,
        puente: op.puente,
        hoy: op.hoy,
        obtenerArchivo: () => null,
        proponer: op.proponer || (async () => { throw new Error('PRUEBA: en esta prueba no se arman propuestas'); }),
        avisar: (t: string) => { lista.push(t); },
    };
}

// ─────────────────────────── El "modelo" de mentira ───────────────────────────

type PasoGuion = (params: any, alTexto: (delta: string) => void, signal?: AbortSignal) => any;

/** Un llamador de modelo que sigue un guion: la vuelta N corre pasos[N-1].
 *  Guarda una copia de cada pedido para revisar despues. */
function crearGuion(pasos: PasoGuion[]): {
    llamar: (params: any, alTexto: (delta: string) => void, signal?: AbortSignal) => Promise<any>;
    llamadas: any[];
} {
    const llamadas: any[] = [];
    const llamar = async (params: any, alTexto: (delta: string) => void, signal?: AbortSignal): Promise<any> => {
        llamadas.push(clonar(params));
        const paso = pasos[llamadas.length - 1];
        if (!paso) throw new Error('PRUEBA: el guion no tiene la vuelta ' + llamadas.length);
        return paso(params, alTexto, signal);
    };
    return { llamar, llamadas };
}

function mensajeDelModelo(content: any[], stop: string, n: number): any {
    return {
        id: 'msg_prueba_' + n, type: 'message', role: 'assistant', model: 'claude-opus-5-5',
        content, stop_reason: stop, stop_sequence: null, stop_details: null,
        usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 10, cache_read_input_tokens: 50 },
    };
}

/** Problemas de "cada tool_use con su tool_result, en el mensaje siguiente". */
function problemasDePares(mensajes: Array<{ role: string; content: any }>): string[] {
    const p: string[] = [];
    for (let i = 0; i < mensajes.length; i++) {
        const m = mensajes[i];
        if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
        const usos: string[] = m.content.filter((b: any) => b && b.type === 'tool_use').map((b: any) => b.id);
        if (!usos.length) continue;
        const sig = mensajes[i + 1];
        if (!sig) { p.push('mensaje ' + i + ': pidio ' + usos.join(',') + ' y no hay mensaje siguiente'); continue; }
        if (sig.role !== 'user' || !Array.isArray(sig.content)) { p.push('mensaje ' + i + ': lo que sigue no es un user con resultados'); continue; }
        const res: string[] = sig.content.filter((b: any) => b && b.type === 'tool_result').map((b: any) => b.tool_use_id);
        if (!igual(res.slice().sort(), usos.slice().sort())) p.push('mensaje ' + i + ': pidio ' + usos.join(',') + ' y volvieron ' + res.join(','));
    }
    return p;
}

function esPrefijo(a: any[], b: any[]): boolean {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length > b.length) return false;
    for (let i = 0; i < a.length; i++) if (!igual(a[i], b[i])) return false;
    return true;
}

function comoApi(historial: Array<{ rol: string; contenido: any }>): Array<{ role: string; content: any }> {
    return historial.map((m) => ({ role: m.rol, content: m.contenido }));
}

function colector(): { eventos: EventoConsola[]; emitir: (e: EventoConsola) => void } {
    const eventos: EventoConsola[] = [];
    return { eventos, emitir: (e: EventoConsola) => { eventos.push(clonar(e)); } };
}

function textoDeEventos(eventos: EventoConsola[]): string {
    let t = '';
    for (const e of eventos) if (e.tipo === 'texto') t += e.texto;
    return t;
}

function finDe(eventos: EventoConsola[]): { motivo: string; uso?: any } | null {
    const fines = eventos.filter((e) => e.tipo === 'fin') as Array<{ tipo: 'fin'; motivo: string; uso?: any }>;
    return fines.length ? fines[fines.length - 1] : null;
}

// ═══════════════════════════ 1. REGISTRO ═══════════════════════════

async function parteRegistro(): Promise<void> {
    esperar('se agregan las herramientas de prueba antes de armar la lista', agregarHerramientasDePrueba());
    const registro = cargar<ModRegistro>('../src/asistente/registro');
    if (!registro) return;

    let todas: Herramienta[];
    try {
        todas = registro.todasLasHerramientas();
        esperar('todasLasHerramientas() carga sin error', true);
    } catch (e) {
        esperar('todasLasHerramientas() carga sin error', false, mensajeDe(e));
        return;
    }
    esperar('las de prueba quedaron en el registro (las usa la parte 4)',
        !!registro.herramientaPorNombre('prueba_lectura') && !!registro.herramientaPorNombre('prueba_lenta'),
        'el registro ya estaba armado antes de agregarlas');

    const reales = todas.filter((h) => !esDePrueba(h));
    const nombres = reales.map((h) => h && h.nombre);
    esperar('hay al menos 20 herramientas (hay ' + reales.length + ')', reales.length >= 20, nombres);

    const repetidos = nombres.filter((n, i) => nombres.indexOf(n) !== i);
    esperar('nombres unicos', repetidos.length === 0, repetidos);
    const malos = nombres.filter((n) => typeof n !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(n));
    esperar('nombres en snake_case ascii', malos.length === 0, malos);

    const problemas: string[] = [];
    const etiquetaVacia: string[] = [];
    const tipoRaro: string[] = [];
    for (const h of reales) {
        const nombre = h && h.nombre;
        const p = (t: string): void => { problemas.push(nombre + ': ' + t); };
        const esq: any = h && h.esquema;
        if (!esq || esq.type !== 'object') {
            p('el esquema no es type "object"');
        } else {
            const props = esq.properties;
            if (!props || typeof props !== 'object' || Array.isArray(props)) p('el esquema no tiene properties');
            if (esq.required !== undefined && !Array.isArray(esq.required)) p('required no es una lista');
            if (Array.isArray(esq.required) && props && typeof props === 'object') {
                for (const r of esq.required) if (!Object.prototype.hasOwnProperty.call(props, r)) p('"' + r + '" esta en required pero no en properties');
            }
            try { JSON.stringify(esq); } catch (e) { p('el esquema no se puede pasar a JSON'); }
        }
        if (typeof h.descripcion !== 'string' || h.descripcion.trim().length < 10) p('descripcion vacia o muy corta');
        if (h.tipo !== 'lectura' && h.tipo !== 'propuesta') p('tipo invalido: ' + String(h.tipo));
        if (typeof h.ejecutar !== 'function') p('ejecutar no es una funcion');
        if (typeof h.etiqueta !== 'function') {
            p('etiqueta no es una funcion');
        } else {
            try {
                const t = h.etiqueta(ejemploDeEntrada(esq));
                if (typeof t !== 'string' || !t.trim()) p('etiqueta() no devuelve un texto (con una entrada de ejemplo)');
            } catch (e) {
                p('etiqueta() tiro error con una entrada de ejemplo: ' + mensajeDe(e));
            }
            try {
                const t = h.etiqueta({});
                if (typeof t !== 'string' || !t.trim()) etiquetaVacia.push(nombre + ' (no devuelve texto)');
            } catch (e) {
                etiquetaVacia.push(nombre + ' (tira: ' + mensajeDe(e).slice(0, 80) + ')');
            }
        }
        if ((String(nombre).indexOf('proponer_') === 0) !== (h.tipo === 'propuesta')) tipoRaro.push(nombre + ' es ' + h.tipo);
        if (registro.herramientaPorNombre(nombre) !== h) p('herramientaPorNombre no devuelve esta misma herramienta');
    }
    esperar('las ' + reales.length + ' herramientas estan bien armadas (esquema, descripcion, tipo, etiqueta)', problemas.length === 0, problemas);
    if (etiquetaVacia.length) {
        avisar('etiqueta({}) falla en: ' + etiquetaVacia.join('; ') + '. El agente la llama ANTES de validar la entrada (la protege con try, pero conviene que no tire).');
    }
    if (tipoRaro.length) avisar('tipo que no coincide con el nombre (proponer_* = propuesta): ' + tipoRaro.join(', '));

    const faltan = CATALOGO.filter((n) => nombres.indexOf(n) < 0);
    const extra = nombres.filter((n) => CATALOGO.indexOf(n) < 0);
    if (faltan.length) avisar('faltan ' + faltan.length + ' de las ' + CATALOGO.length + ' del catalogo: ' + faltan.join(', '));
    else esperar('estan las ' + CATALOGO.length + ' herramientas del catalogo', true);
    if (extra.length) avisar('herramientas que no estan en el catalogo: ' + extra.join(', '));

    esperar('herramientaPorNombre de una que no existe da undefined', registro.herramientaPorNombre('no_existe_esta') === undefined);
    esperar('todasLasHerramientas() da siempre el mismo orden',
        igual(registro.todasLasHerramientas().map((h) => h.nombre), todas.map((h) => h.nombre)));
}

// ═══════════════════════════ 2. UTIL ═══════════════════════════

async function parteUtil(): Promise<void> {
    const util = cargar<ModUtil>('../src/asistente/util');
    if (!util) return;

    esperar("aHorasMinutos(275) === '4:35'", util.aHorasMinutos(275) === '4:35', util.aHorasMinutos(275));
    esperar("aHorasMinutos(5) === '0:05'", util.aHorasMinutos(5) === '0:05', util.aHorasMinutos(5));
    esperar("aHorasMinutos(274.6) redondea a '4:35' (nunca 4,59)", util.aHorasMinutos(274.6) === '4:35', util.aHorasMinutos(274.6));
    esperar('aHorasMinutos(null) === null', util.aHorasMinutos(null) === null);
    esperar("plata(390000) === '$390.000'", util.plata(390000) === '$390.000', util.plata(390000));
    esperar("plata(-1500) === '-$1.500'", util.plata(-1500) === '-$1.500', util.plata(-1500));
    esperar("plata(null) === '-'", util.plata(null) === '-', util.plata(null));
    esperar("idsDeTexto('#9434, 10205') === [9434, 10205]", igual(util.idsDeTexto('#9434, 10205'), [9434, 10205]), util.idsDeTexto('#9434, 10205'));
    esperar("idsDeTexto([9434, '#10205', 9434]) sin repetidos", igual(util.idsDeTexto([9434, '#10205', 9434]), [9434, 10205]), util.idsDeTexto([9434, '#10205', 9434]));
    esperar("idsDeTexto('#9.434') === [9434] (punto de miles)", igual(util.idsDeTexto('#9.434'), [9434]), util.idsDeTexto('#9.434'));
    esperar('hoyBuenosAires() es YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(util.hoyBuenosAires()), util.hoyBuenosAires());
    esperar("fechaCorta: '2026-11-24' -> '24/11', '2026-11' -> 'noviembre', otro texto tal cual",
        util.fechaCorta('2026-11-24') === '24/11' && util.fechaCorta('2026-11') === 'noviembre' && util.fechaCorta('ayer') === 'ayer' && util.fechaCorta(null) === '',
        [util.fechaCorta('2026-11-24'), util.fechaCorta('2026-11'), util.fechaCorta('ayer'), util.fechaCorta(null)]);

    const chico = { viajes: [{ id: 1 }, { id: 2 }], nota: 'x' };
    esperar('recortar() deja igual lo que entra', igual(util.recortar(chico), chico));
    const filas: any[] = [];
    for (let i = 0; i < 5000; i++) filas.push({ id: 100000 + i, chofer: 'CHOFER NUMERO ' + i, reparto: 'R' + (i % 30), valor: 290000 });
    const grande = { total: 5000, filas, nota: 'Ya habia una nota' };
    const r = util.recortar(grande);
    const largo = JSON.stringify(r).length;
    esperar('recortar() de algo grande entra en 40.000 letras (quedo en ' + largo + ')', largo <= 40000);
    esperar('recortar() marca _recortado y dice "Hay mas resultados"', r && r._recortado === true && String(r.nota).indexOf('Hay mas resultados') >= 0, r && { _recortado: r._recortado, nota: r.nota });
    esperar('recortar() conserva lo que no es lista y la nota previa', r && r.total === 5000 && String(r.nota).indexOf('Ya habia una nota') >= 0, r && { total: r.total, nota: r.nota });
    esperar('recortar() deja filas, pero menos', r && Array.isArray(r.filas) && r.filas.length > 0 && r.filas.length < 5000, r && Array.isArray(r.filas) ? r.filas.length : r);
    const lista = util.recortar(filas, 5000);
    esperar('recortar() de una lista pelada la devuelve en "resultados"', lista && Array.isArray(lista.resultados) && lista._recortado === true && JSON.stringify(lista).length <= 5000);
}

// ═══════════════════════════ 3. ALMACEN EN MEMORIA ═══════════════════════════

async function parteAlmacen(): Promise<void> {
    const modAlmacen = cargar<ModAlmacen>('../src/asistente/almacen');
    if (!modAlmacen) return;
    const alm: AlmacenAsistente = modAlmacen.crearAlmacenMemoria();

    // Sesiones
    const s1 = await alm.crearSesion(USUARIO, '  Mi   primera  ');
    const s2 = await alm.crearSesion(USUARIO, null);
    const s3 = await alm.crearSesion(OTRA_PERSONA, 'De otra persona');
    esperar('crearSesion devuelve id y titulo limpio', !!s1.id && s1.titulo === 'Mi primera' && s1.usuario === 'Prueba', s1);
    esperar('crearSesion sin titulo -> null', s2.titulo === null, s2);
    const o1 = await alm.obtenerSesion(s1.id);
    esperar('obtenerSesion trae el duenio', !!o1 && o1.usuarioId === 'u-prueba' && o1.id === s1.id, o1);
    esperar('obtenerSesion de una que no existe -> null', (await alm.obtenerSesion('no-existe')) === null);

    // Mensajes (en orden, contenido tal cual)
    const bloques = [
        { type: 'thinking', thinking: 'Pienso que hay que mirar el viaje.', signature: 'firma-123' },
        { type: 'text', text: 'Miro el viaje.' },
        { type: 'tool_use', id: 'toolu_1', name: 'ver_viajes', input: { ids: [9434] } },
    ];
    await alm.agregarMensaje(s1.id, { rol: 'user', contenido: 'por que el #9434 dice 4:35?', visible: 'por que el #9434 dice 4:35?' });
    await alm.agregarMensaje(s1.id, { rol: 'system', contenido: 'Hoy es sabado 13/12/2026.', visible: null });
    await alm.agregarMensaje(s1.id, { rol: 'assistant', contenido: bloques, visible: 'Miro el viaje.', tokensEntrada: 100, tokensSalida: 20 });
    await alm.agregarMensaje(s1.id, { rol: 'user', contenido: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '{"ok":true}' }], visible: null });
    await alm.agregarMensaje(s1.id, { rol: 'assistant', contenido: [{ type: 'text', text: 'Dice 4:35 porque...' }], visible: 'Dice 4:35 porque...' });
    const api = await alm.mensajesParaApi(s1.id);
    esperar('mensajesParaApi en orden', igual(api.map((m) => m.rol), ['user', 'system', 'assistant', 'user', 'assistant']), api.map((m) => m.rol));
    esperar('el contenido vuelve tal cual (thinking con su firma)', api.length > 2 && igual(api[2].contenido, bloques), api[2] && api[2].contenido);
    esperar('un texto vuelve como texto', api.length > 0 && api[0].contenido === 'por que el #9434 dice 4:35?', api[0] && api[0].contenido);
    const vis = await alm.mensajesVisibles(s1.id);
    esperar('mensajesVisibles solo lo que se ve', igual(vis.map((v) => v.texto), ['por que el #9434 dice 4:35?', 'Miro el viaje.', 'Dice 4:35 porque...']), vis.map((v) => v.texto));
    esperar('mensajesVisibles con fecha ISO', vis.length > 0 && !isNaN(Date.parse(vis[0].creadoEn)), vis[0]);

    // Limite diario: los resultados de herramientas no cuentan
    esperar('mensajesDeHoy cuenta solo lo que escribio la persona (1)', (await alm.mensajesDeHoy(USUARIO)) === 1, await alm.mensajesDeHoy(USUARIO));
    await alm.agregarMensaje(s2.id, { rol: 'user', contenido: 'otra pregunta', visible: 'otra pregunta' });
    esperar('mensajesDeHoy suma todas sus conversaciones (2)', (await alm.mensajesDeHoy(USUARIO)) === 2, await alm.mensajesDeHoy(USUARIO));
    esperar('mensajesDeHoy de otra persona (0)', (await alm.mensajesDeHoy(OTRA_PERSONA)) === 0, await alm.mensajesDeHoy(OTRA_PERSONA));

    // Lista de sesiones: solo las propias, la ultima tocada primero
    const lista = await alm.listarSesiones(USUARIO);
    esperar('listarSesiones: solo las suyas, la ultima tocada primero', igual(lista.map((s) => s.id), [s2.id, s1.id]), lista.map((s) => s.titulo));
    esperar('listarSesiones con limite', (await alm.listarSesiones(USUARIO, 1)).length === 1);
    await alm.renombrarSesion(s1.id, 'Nuevo nombre');
    const o1b = await alm.obtenerSesion(s1.id);
    esperar('renombrarSesion', !!o1b && o1b.titulo === 'Nuevo nombre', o1b);

    // Claudio: la lista de TODOS, con las fijadas arriba
    const todas0 = await alm.listarTodas();
    esperar('listarTodas trae tambien las de otra persona', todas0.some((s) => s.id === s3.id) && todas0.some((s) => s.id === s1.id), todas0.map((s) => s.usuario));
    const antesDeFijar = (await alm.obtenerSesion(s1.id))!.actualizadaEn;
    await alm.fijarSesion(s1.id, true);
    const todas1 = await alm.listarTodas();
    esperar('fijarSesion: la fijada queda primera', todas1[0].id === s1.id && !!todas1[0].fijadaEn, todas1.map((s) => [s.titulo, s.fijadaEn]));
    esperar('fijarSesion no la mueve de fecha', (await alm.obtenerSesion(s1.id))!.actualizadaEn === antesDeFijar);
    await alm.fijarSesion(s1.id, false);
    esperar('desfijar', !(await alm.listarTodas()).find((s) => s.id === s1.id)!.fijadaEn);
    {
        // El total gastado es de todos, de siempre
        await alm.agregarMensaje(s3.id, { rol: 'assistant', contenido: 'r', visible: 'r', costoUsd: 0.25 });
        await alm.agregarMensaje(s1.id, { rol: 'assistant', contenido: 'r', visible: 'r', costoUsd: 0.5 });
        const g = await alm.gasto(USUARIO, s1.id);
        esperar('gasto: total de todos 0,75; la conversacion 0,5; lo de la persona hoy 0,5', Math.abs(g.total - 0.75) < 1e-9 && Math.abs((g.conversacion || 0) - 0.5) < 1e-9 && Math.abs(g.hoyVos - 0.5) < 1e-9, g);
    }
    await esperarError('agregarMensaje a una sesion que no existe tira error', () => alm.agregarMensaje('no-existe', { rol: 'user', contenido: 'x' }));
    esperar('mensajesParaApi de una que no existe -> []', (await alm.mensajesParaApi('no-existe')).length === 0);
    void s3;

    // Propuestas
    const ahora = Date.now();
    const base: Propuesta = {
        id: 'p-1', sesionId: s1.id, creadaPor: 'Prueba', titulo: 'Pasar el #9434 a $100.000', resumen: 'Prueba',
        viajes: [9434], cambios: [{ viaje: 9434, parada: null, campo: 'valor', antes: 290000, despues: 100000 }],
        efectoPlata: -190000, riesgo: 'medio', requiereTexto: null, estado: 'pendiente',
        creadaEn: new Date(ahora).toISOString(), venceEn: new Date(ahora + 3600000).toISOString(), resultado: null,
        plan: [{ ruta: '/api/admin/viajes-guardar', cuerpo: { editar: [{ id: 9434, value: 100000 }] }, conDryRun: true, descripcion: 'Cambiar el valor' }],
        huella: 'abc123', simulacion: { antes: 290000, despues: 100000 }, aplicadaPor: null, aplicadaEn: null,
    };
    await alm.guardarPropuesta(base);
    const p1 = await alm.obtenerPropuesta('p-1');
    esperar('guardar y leer una propuesta (todo igual)', !!p1 && igual(
        { t: p1.titulo, v: p1.viajes, c: p1.cambios, e: p1.efectoPlata, r: p1.riesgo, pl: p1.plan, h: p1.huella, s: p1.simulacion, st: p1.estado, ve: p1.venceEn, ses: p1.sesionId, cp: p1.creadaPor },
        { t: base.titulo, v: base.viajes, c: base.cambios, e: base.efectoPlata, r: base.riesgo, pl: base.plan, h: base.huella, s: base.simulacion, st: 'pendiente', ve: base.venceEn, ses: base.sesionId, cp: base.creadaPor },
    ), p1);
    await alm.guardarPropuesta({ ...base, id: 'p-2', creadaEn: new Date(ahora + 1000).toISOString(), venceEn: new Date(ahora - 60000).toISOString() });
    const p2 = await alm.obtenerPropuesta('p-2');
    esperar('una pendiente vencida se lee como "vencida"', !!p2 && p2.estado === 'vencida', p2 && p2.estado);
    await alm.guardarPropuesta({ ...base, id: 'p-3', estado: 'aplicada', creadaEn: new Date(ahora + 2000).toISOString(), venceEn: new Date(ahora - 60000).toISOString() });
    const p3 = await alm.obtenerPropuesta('p-3');
    esperar('una aplicada no pasa a vencida', !!p3 && p3.estado === 'aplicada', p3 && p3.estado);
    const deSesion = await alm.propuestasDeSesion(s1.id);
    esperar('propuestasDeSesion en orden y con su estado', igual(deSesion.map((p) => p.id + ':' + p.estado), ['p-1:pendiente', 'p-2:vencida', 'p-3:aplicada']), deSesion.map((p) => p.id + ':' + p.estado));
    esperar('propuestasDeSesion no muestra el plan ni la huella', deSesion.every((p) => (p as any).plan === undefined && (p as any).huella === undefined));
    await alm.actualizarPropuesta('p-1', { estado: 'aplicada', resultado: 'Listo', aplicadaPor: 'Prueba', aplicadaEn: new Date().toISOString() });
    const p1b = await alm.obtenerPropuesta('p-1');
    esperar('actualizarPropuesta', !!p1b && p1b.estado === 'aplicada' && p1b.resultado === 'Listo' && p1b.aplicadaPor === 'Prueba' && !!p1b.aplicadaEn, p1b);
    await esperarError('actualizarPropuesta de una que no existe tira error', () => alm.actualizarPropuesta('no-existe', { estado: 'aplicada' }));
    await esperarError('guardarPropuesta en una sesion que no existe tira error', () => alm.guardarPropuesta({ ...base, id: 'p-9', sesionId: 'no-existe' }));
    esperar('obtenerPropuesta de una que no existe -> null', (await alm.obtenerPropuesta('no-existe')) === null);
}

// ═══════════════════════════ 4. AGENTE ═══════════════════════════

async function parteAgente(): Promise<void> {
    const agente = cargar<ModAgente>('../src/asistente/agente');
    const prompt = cargar<ModPrompt>('../src/asistente/prompt');
    const modAlmacen = cargar<ModAlmacen>('../src/asistente/almacen');
    const util = cargar<ModUtil>('../src/asistente/util');
    const registro = cargar<ModRegistro>('../src/asistente/registro');
    if (!agente || !modAlmacen || !util) return;
    const hoy = util.hoyBuenosAires();

    if (registro && !registro.herramientaPorNombre('prueba_lectura')) {
        esperar('las herramientas de prueba estan en el registro (sin eso no se puede probar el agente)', false);
        return;
    }

    // 4.0 Lo que va con cache tiene que ser fijo
    if (prompt) {
        const s1 = prompt.sistema();
        esperar('sistema() no esta vacio y da siempre el mismo texto', typeof s1 === 'string' && s1.trim().length > 100 && s1 === prompt.sistema());
        esperar('sistema() no tiene la fecha de hoy (va con cache)', s1.indexOf(hoy) < 0);
        const c = prompt.contextoDelTurno(USUARIO, hoy);
        esperar('contextoDelTurno() tiene la fecha y quien escribe', c.indexOf(hoy) >= 0 && c.indexOf('Prueba') >= 0, c);
    }
    const t1 = JSON.stringify(agente.convertirHerramientas());
    esperar('las herramientas para la API salen iguales byte por byte', t1 === JSON.stringify(agente.convertirHerramientas()));
    const conf = agente.configuracionAsistente();
    esperar('configuracionAsistente(): activo y sin clave', conf.activo === true && conf.tieneClave === false, conf);

    // 4.1 Guion de 3 vueltas: herramientas -> resultados -> texto final
    const almacen = modAlmacen.crearAlmacenMemoria();
    const prismaSinBase = crearPrismaFalso({ tirarSiSeUsa: true });
    const pf = crearPuenteFalso();
    const sesion = await almacen.crearSesion(USUARIO, null);
    const ctx = crearCtx({ sesionId: sesion.id, prisma: prismaSinBase.cliente, puente: pf.puente, hoy });
    const contenido1 = [
        { type: 'thinking', thinking: 'Hay que mirar el viaje #9434.', signature: 'firma-vuelta-1' },
        { type: 'text', text: 'Miro el viaje.' },
        { type: 'tool_use', id: 'toolu_a1', name: 'prueba_lectura', input: { viaje: 9434 } },
        { type: 'tool_use', id: 'toolu_a2', name: 'prueba_lectura', input: { viaje: 'abc' } },
        { type: 'tool_use', id: 'toolu_a3', name: 'herramienta_que_no_existe', input: {} },
    ];
    const contenido2 = [
        { type: 'thinking', thinking: 'Ahora el otro.', signature: 'firma-vuelta-2' },
        { type: 'tool_use', id: 'toolu_b1', name: 'prueba_lectura', input: { viaje: '10205' } },
    ];
    const contenido3 = [{ type: 'text', text: 'El viaje #9434 esta cerrado: 4:35.' }];
    const g = crearGuion([
        (_p, alTexto) => { alTexto('Miro el viaje.'); return mensajeDelModelo(contenido1, 'tool_use', 1); },
        () => mensajeDelModelo(contenido2, 'tool_use', 2),
        (_p, alTexto) => { alTexto('El viaje #9434 '); alTexto('esta cerrado: 4:35.'); return mensajeDelModelo(contenido3, 'end_turn', 3); },
    ]);
    const col = colector();
    const texto1 = 'por que el #9434 dice 4:35?';
    await conTiempo(agente.ejecutarTurno({ ctx, almacen, texto: texto1, emitir: col.emitir, llamarModelo: g.llamar }), 15000, 'el turno de 3 vueltas');

    const fin1 = finDe(col.eventos);
    esperar('el turno termina con fin / motivo "fin"', !!fin1 && fin1.motivo === 'fin', col.eventos.filter((e) => e.tipo === 'fin' || e.tipo === 'error'));
    esperar('hay un solo evento fin y es el ultimo', col.eventos.filter((e) => e.tipo === 'fin').length === 1 && col.eventos[col.eventos.length - 1].tipo === 'fin');
    esperar('sin eventos de error', !col.eventos.some((e) => e.tipo === 'error'), col.eventos.filter((e) => e.tipo === 'error'));
    esperar('se llamo 3 veces al modelo', g.llamadas.length === 3, g.llamadas.length);
    esperar('la herramienta corrio con 9434 y con "10205" pasado a numero', igual(llamadasPruebaLectura, [{ viaje: 9434 }, { viaje: 10205 }]), llamadasPruebaLectura);

    // Eventos de herramientas
    const inicios = col.eventos.filter((e) => e.tipo === 'herramienta') as Array<{ tipo: 'herramienta'; id: string; nombre: string; etiqueta: string }>;
    const finales = col.eventos.filter((e) => e.tipo === 'herramienta_fin') as Array<{ tipo: 'herramienta_fin'; id: string; ok: boolean }>;
    esperar('un evento "herramienta" por pedido', igual(inicios.map((e) => e.id).sort(), ['toolu_a1', 'toolu_a2', 'toolu_a3', 'toolu_b1']), inicios.map((e) => e.id));
    esperar('la etiqueta de la herramienta llega a la consola', inicios.some((e) => e.id === 'toolu_a1' && e.etiqueta === 'Probando con el viaje #9434'), inicios);
    const okPorId: { [k: string]: boolean } = {};
    for (const e of finales) okPorId[e.id] = e.ok;
    esperar('herramienta_fin: ok la buena, no ok la mal armada y la que no existe',
        okPorId.toolu_a1 === true && okPorId.toolu_a2 === false && okPorId.toolu_a3 === false && okPorId.toolu_b1 === true, okPorId);
    let ordenBien = true;
    for (const ini of inicios) {
        const i = col.eventos.indexOf(ini as any);
        const j = col.eventos.findIndex((e) => e.tipo === 'herramienta_fin' && e.id === ini.id);
        if (j < 0 || j < i) ordenBien = false;
    }
    esperar('cada herramienta_fin viene despues de su herramienta', ordenBien);
    const textoTotal = textoDeEventos(col.eventos);
    esperar('el texto llega en vivo a la consola', textoTotal.indexOf('Miro el viaje.') >= 0 && textoTotal.indexOf('El viaje #9434 esta cerrado: 4:35.') >= 0, textoTotal);
    esperar('el uso suma las 3 vueltas', !!fin1 && igual({ entrada: fin1.uso.entrada, salida: fin1.uso.salida, cacheLeido: fin1.uso.cacheLeido }, { entrada: 330, salida: 60, cacheLeido: 150 }), fin1 && fin1.uso);
    {
        // El costo en dolares: un aviso por llamada a la IA, y el ultimo es el total del turno
        const costos = col.eventos.filter((e: any) => e.tipo === 'costo');
        const ultimo: any = costos[costos.length - 1];
        esperar('el costo en dolares se avisa en vivo (uno por vuelta) y suma lo del turno',
            costos.length === 3 && !!fin1 && fin1.uso.costoUsd > 0 && !!ultimo && Math.abs(ultimo.usd - fin1.uso.costoUsd) < 1e-12,
            { costos, uso: fin1 && fin1.uso });
    }

    // Lo que vio el "modelo" en cada vuelta
    const res2 = g.llamadas.length > 1 ? g.llamadas[1].messages[g.llamadas[1].messages.length - 1] : null;
    const bloques2: any[] = res2 && Array.isArray(res2.content) ? res2.content : [];
    esperar('vuelta 2: llega un user con 3 tool_result en el mismo orden', !!res2 && res2.role === 'user' && igual(bloques2.map((b) => b.type + ':' + b.tool_use_id), ['tool_result:toolu_a1', 'tool_result:toolu_a2', 'tool_result:toolu_a3']), res2);
    const r1 = bloques2[0];
    esperar('el resultado bueno trae los datos y no es error', !!r1 && !r1.is_error && String(r1.content).indexOf('cerrado') >= 0, r1);
    esperar('una entrada mal armada vuelve con is_error', !!bloques2[1] && bloques2[1].is_error === true, bloques2[1]);
    esperar('una herramienta que no existe vuelve con is_error', !!bloques2[2] && bloques2[2].is_error === true, bloques2[2]);
    const res3 = g.llamadas.length > 2 ? g.llamadas[2].messages[g.llamadas[2].messages.length - 1] : null;
    esperar('vuelta 3: llega el tool_result de toolu_b1 sin error', !!res3 && Array.isArray(res3.content) && res3.content.length === 1 && res3.content[0].tool_use_id === 'toolu_b1' && !res3.content[0].is_error, res3);
    let soloAgrega = true;
    for (let i = 1; i < g.llamadas.length; i++) if (!esPrefijo(g.llamadas[i - 1].messages, g.llamadas[i].messages)) soloAgrega = false;
    esperar('el historial solo se agrega de una vuelta a otra', soloAgrega);
    const paresEnviados: string[] = [];
    for (const l of g.llamadas) for (const p of problemasDePares(l.messages)) paresEnviados.push(p);
    esperar('en cada pedido, cada tool_use tiene su tool_result', paresEnviados.length === 0, paresEnviados);
    let fijo = true;
    for (const l of g.llamadas) {
        if (!igual(l.system, g.llamadas[0].system) || !igual(l.tools, g.llamadas[0].tools) || l.model !== g.llamadas[0].model) fijo = false;
    }
    esperar('system, tools y modelo iguales en todas las vueltas (cache)', fijo);
    const nombresTools: string[] = g.llamadas.length && Array.isArray(g.llamadas[0].tools) ? g.llamadas[0].tools.map((t: any) => t.name) : [];
    esperar('el pedido lleva las herramientas del registro', nombresTools.indexOf('prueba_lectura') >= 0 && nombresTools.length >= 2, nombresTools.length);
    esperar('el pedido lleva el system', !!(g.llamadas[0] && g.llamadas[0].system), g.llamadas[0] && typeof g.llamadas[0].system);

    // Lo que quedo guardado
    const guardado = await almacen.mensajesParaApi(sesion.id);
    esperar('lo guardado empieza con el pedido de la persona', guardado.length > 0 && guardado[0].rol === 'user' && guardado[0].contenido === texto1, guardado[0]);
    const asistentes = guardado.filter((m) => m.rol === 'assistant');
    esperar('el mensaje del modelo se guarda tal cual (thinking con firma)', asistentes.length === 3 && igual(asistentes[0].contenido, contenido1) && igual(asistentes[1].contenido, contenido2), asistentes.map((m) => m.contenido));
    esperar('lo guardado: cada tool_use con su tool_result', problemasDePares(comoApi(guardado)).length === 0, problemasDePares(comoApi(guardado)));
    esperar('lo guardado = lo que se mando en la ultima vuelta + la respuesta final',
        g.llamadas.length === 3 && guardado.length === g.llamadas[2].messages.length + 1 && esPrefijo(g.llamadas[2].messages, comoApi(guardado)),
        { guardados: guardado.length, enviados: g.llamadas.length === 3 ? g.llamadas[2].messages.length : null });
    const visibles = await almacen.mensajesVisibles(sesion.id);
    esperar('se ven el pedido y la respuesta final', visibles.length >= 2 && visibles[0].texto === texto1 && visibles[visibles.length - 1].texto.indexOf('4:35') >= 0, visibles.map((v) => v.texto));
    esperar('los resultados de herramientas no cuentan para el limite diario', (await almacen.mensajesDeHoy(USUARIO)) === 1, await almacen.mensajesDeHoy(USUARIO));
    esperar('el agente no toco la base', prismaSinBase.lecturas.length === 0 && prismaSinBase.escrituras.length === 0, prismaSinBase);
    esperar('la sesion quedo con titulo', ((await almacen.obtenerSesion(sesion.id)) || { titulo: null }).titulo === texto1);

    // 4.2 Un segundo pedido en la misma conversacion: lo anterior va intacto
    const antes = comoApi(await almacen.mensajesParaApi(sesion.id));
    const g2 = crearGuion([() => mensajeDelModelo([{ type: 'text', text: 'El #10205 tambien.' }], 'end_turn', 4)]);
    const col2 = colector();
    await conTiempo(agente.ejecutarTurno({ ctx, almacen, texto: 'y el #10205?', emitir: col2.emitir, llamarModelo: g2.llamar }), 15000, 'el segundo turno');
    const fin2 = finDe(col2.eventos);
    esperar('segundo pedido: termina bien', !!fin2 && fin2.motivo === 'fin', col2.eventos);
    esperar('segundo pedido: lo anterior se manda igual, sin tocar', g2.llamadas.length === 1 && esPrefijo(antes, g2.llamadas[0].messages), g2.llamadas.length);

    // 4.3 Cancelar mientras corre una herramienta
    const sesionC = await almacen.crearSesion(USUARIO, null);
    const ctxC = crearCtx({ sesionId: sesionC.id, prisma: prismaSinBase.cliente, puente: pf.puente, hoy });
    const control = new AbortController();
    alArrancarLenta = () => control.abort();
    const g3 = crearGuion([() => mensajeDelModelo([{ type: 'tool_use', id: 'toolu_c1', name: 'prueba_lenta', input: {} }], 'tool_use', 5)]);
    const col3 = colector();
    await conTiempo(agente.ejecutarTurno({ ctx: ctxC, almacen, texto: 'algo que tarda', emitir: col3.emitir, signal: control.signal, llamarModelo: g3.llamar }), 15000, 'el turno cancelado');
    alArrancarLenta = null;
    const fin3 = finDe(col3.eventos);
    esperar('cancelar: termina con motivo "cancelado"', !!fin3 && fin3.motivo === 'cancelado', col3.eventos);
    const hC = await almacen.mensajesParaApi(sesionC.id);
    const ultimo = hC[hC.length - 1];
    const bloqueC = ultimo && Array.isArray(ultimo.contenido) ? ultimo.contenido[0] : null;
    esperar('cancelar: queda el tool_result de cancelado (is_error)',
        !!ultimo && ultimo.rol === 'user' && !!bloqueC && bloqueC.type === 'tool_result' && bloqueC.tool_use_id === 'toolu_c1' && bloqueC.is_error === true && /cancel/i.test(String(bloqueC.content)),
        ultimo);
    esperar('cancelar: el historial queda bien armado', problemasDePares(comoApi(hC)).length === 0, problemasDePares(comoApi(hC)));
    esperar('cancelar: no se vuelve a llamar al modelo', g3.llamadas.length === 1, g3.llamadas.length);

    // 4.4 Cancelar mientras el modelo contesta, y despues seguir
    const sesionD = await almacen.crearSesion(USUARIO, null);
    const ctxD = crearCtx({ sesionId: sesionD.id, prisma: prismaSinBase.cliente, puente: pf.puente, hoy });
    const control2 = new AbortController();
    const g4 = crearGuion([() => {
        control2.abort();
        const e = new Error('Request was aborted.');
        e.name = 'AbortError';
        throw e;
    }]);
    const col4 = colector();
    await conTiempo(agente.ejecutarTurno({ ctx: ctxD, almacen, texto: 'primera', emitir: col4.emitir, signal: control2.signal, llamarModelo: g4.llamar }), 15000, 'el turno cortado');
    const fin4 = finDe(col4.eventos);
    esperar('cortar al modelo: motivo "cancelado"', !!fin4 && fin4.motivo === 'cancelado', col4.eventos);
    const g5 = crearGuion([() => mensajeDelModelo([{ type: 'text', text: 'Sigo.' }], 'end_turn', 6)]);
    const col5 = colector();
    await conTiempo(agente.ejecutarTurno({ ctx: ctxD, almacen, texto: 'segunda', emitir: col5.emitir, llamarModelo: g5.llamar }), 15000, 'el turno despues del corte');
    const fin5 = finDe(col5.eventos);
    esperar('despues del corte, el pedido siguiente anda', !!fin5 && fin5.motivo === 'fin', col5.eventos);
    const enviados5: Array<{ role: string }> = g5.llamadas.length ? g5.llamadas[0].messages : [];
    let bienArmado = enviados5.length > 0 && enviados5[0].role === 'user';
    for (let i = 0; i < enviados5.length - 1; i++) {
        if (enviados5[i].role === 'system' && enviados5[i + 1].role !== 'assistant') bienArmado = false;
        if (enviados5[i].role === 'user' && enviados5[i + 1].role === 'user') bienArmado = false;
    }
    esperar('despues del corte, la conversacion queda bien armada (cada contexto seguido del modelo)', bienArmado, enviados5.map((m) => m.role));

    // 4.5 Sin clave y sin llamarModelo: avisa y no llama a nadie
    process.env.ANTHROPIC_API_KEY = '';
    const sesionE = await almacen.crearSesion(USUARIO, null);
    const col6 = colector();
    await conTiempo(agente.ejecutarTurno({
        ctx: crearCtx({ sesionId: sesionE.id, prisma: prismaSinBase.cliente, puente: pf.puente, hoy }),
        almacen, texto: 'hola', emitir: col6.emitir,
    }), 15000, 'el turno sin clave');
    const fin6 = finDe(col6.eventos);
    esperar('sin clave: termina con motivo "sin_clave"', !!fin6 && fin6.motivo === 'sin_clave', col6.eventos);
    esperar('sin clave: avisa que falta la clave (sin nombres de variables)', col6.eventos.some((e) => e.tipo === 'error' && e.texto.indexOf('clave de la IA') >= 0 && e.texto.indexOf('ANTHROPIC_API_KEY') < 0), col6.eventos);
    esperar('sin clave: no guarda nada', (await almacen.mensajesParaApi(sesionE.id)).length === 0);

    esperar('nada de lo anterior llamo al puente', pf.llamadas.length === 0, pf.llamadas);
}

// ═══════════════════════════ 5. APLICAR ═══════════════════════════

function borradorDePrueba(): BorradorPropuesta {
    return {
        titulo: 'Pasar el #' + VIAJE_A + ' a $100.000',
        resumen: 'Prueba: cambia el valor del viaje, recalcula la tarifa del dia y pone el proveedor.',
        viajes: [VIAJE_A, VIAJE_B],
        cambios: [
            { viaje: VIAJE_A, campo: 'valor', antes: 290000, despues: 100000 },
            { viaje: VIAJE_B, campo: 'proveedor', antes: 'OTRO', despues: 'PROVEEDOR PRUEBA' },
        ],
        efectoPlata: -190000,
        riesgo: 'medio',
        requiereTexto: null,
        plan: [
            { ruta: '/api/admin/viajes-guardar', cuerpo: { editar: [{ id: VIAJE_A, value: 100000 }] }, conDryRun: true, descripcion: 'Cambiar el valor del #' + VIAJE_A },
            { ruta: '/api/admin/tarifa-del-dia', cuerpo: { dias: [{ chofer: 'CHOFER PRUEBA', fecha: '2026-11-24' }] }, conDryRun: true, descripcion: 'Recalcular la tarifa del dia' },
            { ruta: '/api/admin/set-viajes', cuerpo: { ids: [VIAJE_B], provider: 'PROVEEDOR PRUEBA', aplicar: true }, conDryRun: false, descripcion: 'Poner el proveedor del #' + VIAJE_B },
        ],
        simulacion: { prueba: true },
    };
}

function borradorDeBorrar(): BorradorPropuesta {
    return {
        titulo: 'Borrar el #' + VIAJE_A,
        resumen: 'Prueba: el viaje esta repetido.',
        viajes: [VIAJE_A],
        cambios: [{ viaje: VIAJE_A, campo: 'viaje', antes: 'existe', despues: 'borrado' }],
        efectoPlata: -290000,
        riesgo: 'alto',
        requiereTexto: 'BORRAR #' + VIAJE_A,
        plan: [{ ruta: '/api/admin/borrar-viajes', cuerpo: { ids: [VIAJE_A], aplicar: true }, conDryRun: false, descripcion: 'Borrar el #' + VIAJE_A }],
        simulacion: null,
    };
}

async function parteAplicar(): Promise<void> {
    const aplicar = cargar<ModAplicar>('../src/asistente/aplicar');
    const modAlmacen = cargar<ModAlmacen>('../src/asistente/almacen');
    if (!aplicar || !modAlmacen) return;

    const estado = { version: 1 };
    const pf = crearPrismaFalso({ estado });
    const pp = crearPuenteFalso(estado);
    const almacen = modAlmacen.crearAlmacenMemoria();
    const sesion = await almacen.crearSesion(USUARIO, 'aplicar');
    const deps = { prisma: pf.cliente, almacen, puente: pp.puente };
    /** Los POST que de verdad aplican (sin dryRun: true). */
    const aplicados = (): LlamadaPuente[] => pp.llamadas.filter((l) => l.metodo !== 'GET' && !(l.datos && l.datos.dryRun === true));
    const simulados = (): LlamadaPuente[] => pp.llamadas.filter((l) => l.metodo !== 'GET' && l.datos && l.datos.dryRun === true);

    // 5.1 La huella
    const h1 = await intentar('huellaDeViajes', () => aplicar.huellaDeViajes(pf.cliente, [VIAJE_A, VIAJE_B]));
    const h2 = await intentar('huellaDeViajes otra vez', () => aplicar.huellaDeViajes(pf.cliente, [VIAJE_A, VIAJE_B]));
    estado.version++;
    const h3 = await intentar('huellaDeViajes con el viaje tocado', () => aplicar.huellaDeViajes(pf.cliente, [VIAJE_A, VIAJE_B]));
    estado.version--;
    esperar('la huella es un texto', typeof h1 === 'string' && h1.length > 0, h1);
    esperar('misma foto -> misma huella', h1 !== undefined && h1 === h2);
    esperar('viaje tocado -> otra huella', h1 !== undefined && h3 !== undefined && h1 !== h3);

    // 5.2 Crear no aplica nada
    const crear = (b: BorradorPropuesta): Promise<PropuestaPublica> => aplicar.crearPropuesta(deps, sesion.id, USUARIO, b);
    const pub = await intentar('crearPropuesta', () => crear(borradorDePrueba()));
    if (!pub) return;
    esperar('crearPropuesta no llama al puente', pp.llamadas.length === 0, pp.llamadas);
    esperar('crearPropuesta deja la propuesta "pendiente"', pub.estado === 'pendiente' && typeof pub.id === 'string' && !!pub.id, pub);
    esperar('crearPropuesta devuelve los cambios, la plata y el riesgo', pub.cambios.length === 2 && pub.efectoPlata === -190000 && pub.riesgo === 'medio' && igual(pub.viajes.slice().sort(), [VIAJE_A, VIAJE_B]), pub);
    esperar('vence despues de creada', Date.parse(pub.venceEn) > Date.parse(pub.creadaEn), { creadaEn: pub.creadaEn, venceEn: pub.venceEn });
    if ((pub as any).plan !== undefined || (pub as any).huella !== undefined) avisar('crearPropuesta devuelve el plan o la huella en la propuesta publica');
    const guardada = await almacen.obtenerPropuesta(pub.id);
    esperar('queda guardada con el plan, la huella y la sesion',
        !!guardada && guardada.plan.length === 3 && guardada.plan[0].ruta === '/api/admin/viajes-guardar' && guardada.huella === h1 && guardada.sesionId === sesion.id && guardada.creadaPor === 'Prueba',
        guardada && { plan: guardada.plan, huella: guardada.huella, h1 });

    // 5.3 Aplicar: los pasos en orden, con dryRun: false donde corresponde
    const r1 = await intentar('aplicarPropuesta', () => aplicar.aplicarPropuesta(deps, pub.id, USUARIO, null));
    const posts1 = aplicados();
    esperar('aplicar: ok', !!r1 && r1.ok === true, r1 && { ok: r1.ok, mensaje: r1.mensaje });
    esperar('aplicar: corre los pasos en orden', igual(posts1.map((l) => l.ruta), ['/api/admin/viajes-guardar', '/api/admin/tarifa-del-dia', '/api/admin/set-viajes']), posts1.map((l) => l.ruta));
    esperar('aplicar: dryRun: false en los pasos con dryRun', posts1.length === 3 && posts1[0].datos.dryRun === false && posts1[1].datos.dryRun === false, posts1.map((l) => l.datos));
    esperar('aplicar: el paso sin dryRun va como se armo (aplicar: true, sin dryRun)',
        posts1.length === 3 && posts1[2].datos.aplicar === true && posts1[2].datos.dryRun === undefined && igual(posts1[2].datos.ids, [VIAJE_B]), posts1[2] && posts1[2].datos);
    esperar('aplicar: el cuerpo de cada paso llega entero', posts1.length >= 1 && igual(posts1[0].datos.editar, [{ id: VIAJE_A, value: 100000 }]), posts1[0] && posts1[0].datos);
    if (simulados().length) avisar('aplicar vuelve a simular (dryRun: true) antes de aplicar: ' + simulados().map((l) => l.ruta).join(', '));
    const tras1 = await almacen.obtenerPropuesta(pub.id);
    esperar('aplicar: queda "aplicada", con quien y cuando', !!tras1 && tras1.estado === 'aplicada' && !!tras1.aplicadaPor && !!tras1.aplicadaEn && !!tras1.resultado, tras1 && { estado: tras1.estado, por: tras1.aplicadaPor, en: tras1.aplicadaEn });
    esperar('aplicar: la respuesta trae la propuesta actualizada', !!r1 && !!r1.propuesta && r1.propuesta.estado === 'aplicada', r1 && r1.propuesta);
    const n1 = pp.llamadas.length;
    const r1b = await intentar('aplicar dos veces', () => aplicar.aplicarPropuesta(deps, pub.id, USUARIO, null));
    esperar('aplicar dos veces: la segunda no hace nada', !!r1b && r1b.ok === false && pp.llamadas.length === n1, r1b && r1b.mensaje);

    // 5.4 Dos clics al mismo tiempo: se aplica una sola vez
    const pDoble = await intentar('crear para el doble clic', () => crear(borradorDePrueba()));
    if (pDoble) {
        const n = aplicados().length;
        const ambos = await intentar('doble clic', () => Promise.all([
            aplicar.aplicarPropuesta(deps, pDoble.id, USUARIO, null),
            aplicar.aplicarPropuesta(deps, pDoble.id, USUARIO, null),
        ]));
        esperar('doble clic: una sola aplica y los pasos corren una vez',
            !!ambos && ambos.filter((r) => r.ok).length === 1 && aplicados().length - n === 3,
            ambos && { oks: ambos.map((r) => r.ok), pasos: aplicados().length - n });
    }

    // 5.4b Tomada por otro servidor (dos instancias): la marca en la base manda
    const pTomada = await intentar('crear la que toma otro servidor', () => crear(borradorDePrueba()));
    if (pTomada) {
        const tomo = await intentar('tomarParaAplicar', () => almacen.tomarParaAplicar(pTomada.id, 'aplicando en otro servidor'));
        const otraVez = await intentar('tomarParaAplicar otra vez', () => almacen.tomarParaAplicar(pTomada.id, 'x'));
        esperar('tomarParaAplicar: la primera vez si, la segunda no', tomo === true && otraVez === false, { tomo, otraVez });
        const n = aplicados().length;
        const r = await intentar('aplicar una que ya tomo otro servidor', () => aplicar.aplicarPropuesta(deps, pTomada.id, USUARIO, null));
        esperar('ya tomada por otro servidor: no aplica y no escribe', !!r && r.ok === false && aplicados().length === n, r && r.mensaje);
    }

    // 5.5 Texto de confirmacion
    const pBorrar = await intentar('crear la de borrar', () => crear(borradorDeBorrar()));
    if (pBorrar) {
        esperar('borrar: pide el texto de confirmacion', pBorrar.requiereTexto === 'BORRAR #' + VIAJE_A, pBorrar.requiereTexto);
        if (pBorrar.riesgo !== 'alto') avisar('una propuesta que borra viajes quedo con riesgo "' + pBorrar.riesgo + '"');
        const n = pp.llamadas.length;
        const mal = await intentar('aplicar con el texto mal', () => aplicar.aplicarPropuesta(deps, pBorrar.id, USUARIO, 'BORRAR #' + VIAJE_B));
        const vacio = await intentar('aplicar sin el texto', () => aplicar.aplicarPropuesta(deps, pBorrar.id, USUARIO, null));
        esperar('texto mal escrito o vacio: no aplica', !!mal && mal.ok === false && !!vacio && vacio.ok === false, { mal: mal && mal.mensaje, vacio: vacio && vacio.mensaje });
        esperar('texto mal escrito: no llama al puente', pp.llamadas.length === n, pp.llamadas.slice(n));
        const sigue = await almacen.obtenerPropuesta(pBorrar.id);
        esperar('texto mal escrito: sigue "pendiente" (puede volver a probar)', !!sigue && sigue.estado === 'pendiente', sigue && sigue.estado);
        const auditoriaAntes = pf.auditoria.length;
        const bien = await intentar('aplicar con el texto bien', () => aplicar.aplicarPropuesta(deps, pBorrar.id, USUARIO, 'BORRAR #' + VIAJE_A));
        const postsBorrar = pp.llamadas.slice(n).filter((l) => l.metodo !== 'GET');
        esperar('texto bien escrito: aplica', !!bien && bien.ok === true && postsBorrar.length === 1 && postsBorrar[0].ruta === '/api/admin/borrar-viajes', bien && { ok: bien.ok, mensaje: bien.mensaje, posts: postsBorrar });
        esperar('borrar: el cuerpo lleva los ids y aplicar: true', postsBorrar.length === 1 && igual(postsBorrar[0].datos.ids, [VIAJE_A]) && postsBorrar[0].datos.aplicar === true, postsBorrar[0] && postsBorrar[0].datos);
        const copia = pf.auditoria.slice(auditoriaAntes).filter((a) => a && a.action === 'DELETE' && String(a.before || '').indexOf('respaldoParaRestaurar') >= 0);
        esperar('antes de borrar se guarda la copia completa en la Auditoria', copia.length >= 1, pf.auditoria.slice(auditoriaAntes).map((a) => a && a.entityName));
    }

    // 5.6 Huella distinta -> vencida
    const pTocada = await intentar('crear la que se va a tocar', () => crear(borradorDePrueba()));
    if (pTocada) {
        estado.version++;
        const n = pp.llamadas.filter((l) => l.metodo !== 'GET').length;
        const r = await intentar('aplicar con el viaje tocado', () => aplicar.aplicarPropuesta(deps, pTocada.id, USUARIO, null));
        esperar('viaje tocado en el medio: no aplica', !!r && r.ok === false, r && r.mensaje);
        esperar('viaje tocado en el medio: no llama al puente para escribir', pp.llamadas.filter((l) => l.metodo !== 'GET').length === n);
        const q = await almacen.obtenerPropuesta(pTocada.id);
        esperar('viaje tocado en el medio: queda "vencida"', !!q && q.estado === 'vencida' && !!r && !!r.propuesta && r.propuesta.estado === 'vencida', { almacen: q && q.estado, respuesta: r && r.propuesta && r.propuesta.estado });
    }

    // 5.7 Vencida por tiempo
    const pVieja = await intentar('crear la que vence', () => crear(borradorDePrueba()));
    if (pVieja) {
        const completa = await almacen.obtenerPropuesta(pVieja.id);
        if (completa) await almacen.guardarPropuesta({ ...completa, venceEn: new Date(Date.now() - 60000).toISOString() });
        const n = pp.llamadas.length;
        const r = await intentar('aplicar una vencida', () => aplicar.aplicarPropuesta(deps, pVieja.id, USUARIO, null));
        const q = await almacen.obtenerPropuesta(pVieja.id);
        esperar('vencida por tiempo: no aplica, no llama al puente y queda "vencida"', !!r && r.ok === false && pp.llamadas.length === n && !!q && q.estado === 'vencida', { r: r && r.mensaje, estado: q && q.estado });
    }

    // 5.8 Un paso falla: corta ahi y queda "fallida"
    const pFalla = await intentar('crear la que falla', () => crear(borradorDePrueba()));
    if (pFalla) {
        const n = aplicados().length;
        pp.fallarEn.ruta = '/api/admin/tarifa-del-dia';
        const r = await intentar('aplicar con un paso que falla', () => aplicar.aplicarPropuesta(deps, pFalla.id, USUARIO, null));
        pp.fallarEn.ruta = null;
        const hechos = aplicados().slice(n).map((l) => l.ruta);
        esperar('paso que falla: no ok', !!r && r.ok === false, r && r.mensaje);
        esperar('paso que falla: no sigue con los pasos siguientes', igual(hechos, ['/api/admin/viajes-guardar', '/api/admin/tarifa-del-dia']), hechos);
        const q = await almacen.obtenerPropuesta(pFalla.id);
        esperar('paso que falla: queda "fallida" con el resultado escrito', !!q && q.estado === 'fallida' && !!q.resultado, q && { estado: q.estado, resultado: q.resultado });
    }

    // 5.8b El sistema rechaza un paso: la tarjeta lo dice en criollo, sin rutas ni codigos
    const modPuente = cargar<ModPuente>('../src/asistente/puenteAdmin');
    const pRechazo = modPuente ? await intentar('crear la que el sistema rechaza', () => crear(borradorDePrueba())) : undefined;
    if (modPuente && pRechazo) {
        pp.fallarEn.ruta = '/api/admin/viajes-guardar';
        pp.fallarEn.error = new modPuente.ErrorDelSistema('El sistema respondió 400 en /api/admin/viajes-guardar: falta el viaje', 'http',
            '/api/admin/viajes-guardar', 400, { error: 'El viaje #' + VIAJE_A + ' no existe' });
        const r = await intentar('aplicar con un paso rechazado', () => aplicar.aplicarPropuesta(deps, pRechazo.id, USUARIO, null));
        pp.fallarEn.ruta = null;
        pp.fallarEn.error = undefined;
        esperar('paso rechazado: el mensaje dice por que, sin /api/ ni codigos',
            !!r && r.ok === false && r.mensaje.indexOf('no existe') >= 0 && r.mensaje.indexOf('/api/') < 0 && !/\b400\b/.test(r.mensaje), r && r.mensaje);
    }

    // 5.8c Un paso que contesta 200 pero con errores adentro (estimar horas): no se da por bueno
    const pParcial = await intentar('crear la de estimar horas', () => crear({
        ...borradorDePrueba(),
        plan: [{ ruta: '/api/admin/estimar-horas-paradas', cuerpo: { viajes: [VIAJE_A, VIAJE_B] }, conDryRun: true, descripcion: 'Estimar horas de paradas' }],
    }));
    if (pParcial) {
        pp.respuestas['/api/admin/estimar-horas-paradas'] = { resultado: [{ id: VIAJE_A, error: 'no se pudo guardar' }, { id: VIAJE_B, error: 'no se pudo guardar' }] };
        const r = await intentar('aplicar con todos los viajes fallados', () => aplicar.aplicarPropuesta(deps, pParcial.id, USUARIO, null));
        esperar('respuesta 200 con errores en todos: no ok', !!r && r.ok === false, r && r.mensaje);
        const pParcial2 = await intentar('crear la de estimar horas 2', () => crear({
            ...borradorDePrueba(),
            plan: [{ ruta: '/api/admin/estimar-horas-paradas', cuerpo: { viajes: [VIAJE_A, VIAJE_B] }, conDryRun: true, descripcion: 'Estimar horas de paradas' }],
        }));
        pp.respuestas['/api/admin/estimar-horas-paradas'] = { resultado: [{ id: VIAJE_A, paradas: 3 }, { id: VIAJE_B, error: 'no se pudo guardar' }] };
        const r2 = pParcial2 ? await intentar('aplicar con un viaje fallado', () => aplicar.aplicarPropuesta(deps, pParcial2.id, USUARIO, null)) : undefined;
        delete pp.respuestas['/api/admin/estimar-horas-paradas'];
        const q2 = pParcial2 ? await almacen.obtenerPropuesta(pParcial2.id) : null;
        esperar('respuesta 200 con un error: aplica y avisa cual fallo',
            !!r2 && r2.ok === true && !!q2 && String(q2.resultado || '').indexOf('#' + VIAJE_B) >= 0, r2 && { ok: r2.ok, resultado: q2 && q2.resultado });
    }

    // 5.9 Descartar
    const pDescartar = await intentar('crear la que se descarta', () => crear(borradorDePrueba()));
    if (pDescartar) {
        const d = await intentar('descartarPropuesta', () => aplicar.descartarPropuesta({ almacen }, pDescartar.id, USUARIO));
        esperar('descartar: queda "descartada"', !!d && d.estado === 'descartada', d);
        const n = pp.llamadas.length;
        const r = await intentar('aplicar una descartada', () => aplicar.aplicarPropuesta(deps, pDescartar.id, USUARIO, null));
        esperar('aplicar una descartada: no hace nada', !!r && r.ok === false && pp.llamadas.length === n, r && r.mensaje);
    }
    const nada = await intentar('aplicar una que no existe', () => aplicar.aplicarPropuesta(deps, 'no-existe', USUARIO, null));
    esperar('aplicar una que no existe: ok false y sin propuesta', !!nada && nada.ok === false && nada.propuesta === null, nada);

    // 5.10 Un plan con una ruta prohibida no se guarda
    await esperarError('crearPropuesta rechaza un plan con una ruta que no esta permitida', () => crear({
        ...borradorDePrueba(),
        plan: [{ ruta: '/api/admin/usuarios/borrar', cuerpo: { id: 1 }, conDryRun: false, descripcion: 'no' }],
    }));

    esperar('aplicar no escribio en la base nada fuera de la Auditoria', pf.escrituras.length === 0, pf.escrituras);
}

async function partePuente(): Promise<void> {
    const modPuente = cargar<ModPuente>('../src/asistente/puenteAdmin');
    if (!modPuente) return;
    const actor: UsuarioAsistente = { id: null, nombre: 'Prueba', rol: null };
    const motivoDe = (e: any): string => (e && e.motivo) || '';

    // Ninguno de estos llega a la red: el puente los corta antes.
    const local = modPuente.crearPuente({ base: 'http://127.0.0.1:1', actor });
    const e1 = await esperarError('puente sin permiso: un POST que guarda se corta', () => local.post('/api/admin/viajes-guardar', { editar: [{ id: VIAJE_A, value: 1 }] }));
    esperar('  ... con motivo "solo-lectura"', motivoDe(e1) === 'solo-lectura', e1 && mensajeDe(e1));
    const e2 = await esperarError('puente: una ruta prohibida se corta', () => local.get('/api/admin/usuarios'));
    esperar('  ... con motivo "bloqueada"', motivoDe(e2) === 'bloqueada', e2 && mensajeDe(e2));
    const e3 = await esperarError('puente: borrar por rango de fechas se corta', () =>
        modPuente.crearPuente({ base: 'http://127.0.0.1:1', actor, permitirEscritura: true }).post('/api/admin/borrar-viajes', { desde: '2026-11-01', hasta: '2026-11-30', aplicar: true }));
    esperar('  ... con motivo "bloqueada"', motivoDe(e3) === 'bloqueada', e3 && mensajeDe(e3));
    // Base que no es este servidor (dominio .invalid: si el control fallara, no llega a ningun lado).
    const remoto = modPuente.crearPuente({ base: 'https://r14trafico.invalid', actor, permitirEscritura: true });
    const e4 = await esperarError('puente a otro servidor: no hace POST aunque tenga permiso', () => remoto.post('/api/admin/viajes-guardar', { editar: [], dryRun: true }));
    esperar('  ... con motivo "bloqueada" (antes de salir a la red)', motivoDe(e4) === 'bloqueada', e4 && mensajeDe(e4));
    const todos = [e1, e2, e3, e4].map((e) => (e ? mensajeDe(e) : ''));
    esperar('los errores del puente no muestran la clave', todos.every((t) => t.indexOf('r14-basestop-2026') < 0), todos);
}

// ═══════════════════════════ 6. EN VIVO (opcional) ═══════════════════════════

async function parteEnVivo(): Promise<void> {
    if (process.env.PROBAR_EN_VIVO !== '1') {
        console.log('  (salteada: para correrla, PROBAR_EN_VIVO=1)');
        return;
    }
    const modPuente = cargar<ModPuente>('../src/asistente/puenteAdmin');
    const registro = cargar<ModRegistro>('../src/asistente/registro');
    const util = cargar<ModUtil>('../src/asistente/util');
    if (!modPuente || !util) return;

    const real = modPuente.crearPuente({ base: 'https://r14trafico.com', actor: { id: null, nombre: 'Prueba', rol: null } });
    const postsIntentados: string[] = [];
    // Por las dudas, ademas del control del puente: aca no sale ningun POST.
    const soloGet: PuenteAdmin = {
        get: (ruta, query) => real.get(ruta, query),
        post: async (ruta) => { postsIntentados.push(ruta); throw new Error('PRUEBA EN VIVO: no se hace ningun POST (' + ruta + ')'); },
        postArchivo: async (ruta) => { postsIntentados.push(ruta); throw new Error('PRUEBA EN VIVO: no se hace ningun POST (' + ruta + ')'); },
    };

    const r = await intentar('GET /api/admin/paradas-de-viajes', () => soloGet.get('/api/admin/paradas-de-viajes', { ids: '9434,10205' }));
    const ids = r && Array.isArray(r.viajes) ? r.viajes.map((v: any) => Number(v.id)) : [];
    esperar('en vivo: llegan los viajes #9434 y #10205', ids.indexOf(9434) >= 0 && ids.indexOf(10205) >= 0, ids);
    esperar('en vivo: cada viaje trae sus paradas', !!r && Array.isArray(r.viajes) && r.viajes.every((v: any) => Array.isArray(v.paradas)));

    if (!registro) return;
    const sinBase = crearPrismaFalso({ tirarSiSeUsa: true });
    const avisosCtx: string[] = [];
    const ctx = crearCtx({ sesionId: 'en-vivo', prisma: sinBase.cliente, puente: soloGet, hoy: util.hoyBuenosAires(), avisos: avisosCtx });

    const probar = async (nombre: string, input: any, revisar: (datos: any) => boolean): Promise<void> => {
        const h = registro.herramientaPorNombre(nombre);
        if (!h) { avisar('en vivo: no existe ' + nombre + ' (se saltea)'); return; }
        const antesBase = sinBase.lecturas.length;
        const antesPost = postsIntentados.length;
        let res: ResultadoHerramienta | null = null;
        let error = '';
        try {
            res = await conTiempo(h.ejecutar(input, ctx), 120000, nombre);
        } catch (e) {
            error = mensajeDe(e);
        }
        if (!error && res && !res.ok) error = String(res.error || '');
        const usoBase = sinBase.lecturas.length > antesBase || error.indexOf(MARCA_SIN_BASE) >= 0;
        const usoPost = postsIntentados.length > antesPost;
        if (usoBase || usoPost) {
            avisar('en vivo: ' + nombre + ' necesita ' + (usoBase ? 'la base de datos' : 'un POST (' + postsIntentados.slice(antesPost).join(', ') + ')') + ': se saltea');
            return;
        }
        esperar('en vivo: ' + nombre + ' anda solo con lecturas', !error && !!res && res.ok, error || res);
        if (res && res.ok) esperar('en vivo: ' + nombre + ' trae lo pedido', revisar(res.datos), res.datos);
    };
    await probar('ver_viajes', { ids: [9434, 10205] }, (d) => JSON.stringify(d).indexOf('9434') >= 0 && JSON.stringify(d).indexOf('10205') >= 0);
    await probar('filas_del_exportable', { ids: [9434, 10205] }, (d) => !!d && Array.isArray(d.filas) && d.filas.length >= 2);
    if (avisosCtx.length) console.log('  (avisos de las herramientas: ' + avisosCtx.join(' | ') + ')');
}

// ═══════════════════════════ 7. RUTAS PUNTA A PUNTA ═══════════════════════════
// Un servidor de prueba en 127.0.0.1 (puerto al azar) con las rutas reales
// del asistente (rutas.ts), el agente real con el SDK real (el pedido a la IA
// se intercepta: nunca sale a la red), el almacen de Prisma real sobre una
// base de mentira en memoria y herramientas reales. Es lo que hace la consola:
// mismos endpoints y mismos eventos.

/** Base de mentira: las tres tablas del asistente en memoria. Las demas
 *  tablas leen vacio; cualquier escritura fuera de AuditLog se anota. */
function crearBaseDelAsistente(): { prisma: any; escrituras: string[] } {
    const escrituras: string[] = [];
    let reloj = Date.now();
    const ahora = (): Date => { reloj = Math.max(reloj + 1, Date.now()); return new Date(reloj); };
    const coincide = (f: any, w: any): boolean => {
        if (!w) return true;
        for (const k of Object.keys(w)) {
            const v = w[k];
            if (k === 'NOT') { if (coincide(f, v)) return false; continue; }
            if (k === 'OR') { if (!v.some((x: any) => coincide(f, x))) return false; continue; }
            if (k === 'AND') { if (!v.every((x: any) => coincide(f, x))) return false; continue; }
            const x = f[k];
            if (v === null) { if (x !== null && x !== undefined) return false; continue; }
            if (v instanceof Date) { if (!(x instanceof Date) || x.getTime() !== v.getTime()) return false; continue; }
            if (typeof v === 'object') {
                if ('not' in v && (v.not === null ? (x === null || x === undefined) : x === v.not)) return false;
                if ('gte' in v && !(x >= v.gte)) return false;
                if ('lte' in v && !(x <= v.lte)) return false;
                if ('contains' in v && !(typeof x === 'string' && x.indexOf(v.contains) >= 0)) return false;
                if ('in' in v && v.in.indexOf(x) < 0) return false;
                continue;
            }
            if (x !== v) return false;
        }
        return true;
    };
    const ordenar = (filas: any[], orderBy: any): any[] => {
        if (!orderBy) return filas;
        const lista = Array.isArray(orderBy) ? orderBy : [orderBy];
        const valor = (v: any): any => (v instanceof Date ? v.getTime() : v);
        return filas.slice().sort((a, b) => {
            for (const o of lista) {
                const k = Object.keys(o)[0];
                const dir = o[k] === 'desc' ? -1 : 1;
                if (valor(a[k]) < valor(b[k])) return -dir;
                if (valor(a[k]) > valor(b[k])) return dir;
            }
            return 0;
        });
    };
    const elegir = (f: any, select: any): any => {
        if (!select) return { ...f };
        const r: any = {};
        for (const k of Object.keys(select)) if (select[k]) r[k] = f[k];
        return r;
    };
    const tabla = (defaults: () => any, conUpdatedAt: boolean): any => {
        const filas: any[] = [];
        return {
            async create(q: any) { const f = { ...defaults(), ...q.data }; filas.push(f); return { ...f }; },
            async findMany(q: any = {}) { let r = ordenar(filas.filter((f) => coincide(f, q.where)), q.orderBy); if (q.take) r = r.slice(0, q.take); return r.map((f) => elegir(f, q.select)); },
            async findUnique(q: any) { const f = filas.find((x) => coincide(x, q.where)); return f ? elegir(f, q.select) : null; },
            async findFirst(q: any = {}) { const f = ordenar(filas.filter((x) => coincide(x, q.where)), q.orderBy)[0]; return f ? elegir(f, q.select) : null; },
            async update(q: any) {
                const f = filas.find((x) => coincide(x, q.where));
                if (!f) { const e: any = new Error('No existe'); e.code = 'P2025'; throw e; }
                Object.assign(f, q.data);
                if (conUpdatedAt && !q.data.actualizadaEn) f.actualizadaEn = ahora();
                return elegir(f, q.select);
            },
            async updateMany(q: any) {
                let n = 0;
                for (const f of filas) if (coincide(f, q.where)) { Object.assign(f, q.data); if (conUpdatedAt) f.actualizadaEn = ahora(); n++; }
                return { count: n };
            },
            async upsert(q: any) {
                const f = filas.find((x) => coincide(x, q.where));
                if (f) { Object.assign(f, q.update); return { ...f }; }
                const g = { ...defaults(), ...q.create };
                filas.push(g);
                return { ...g };
            },
            async count(q: any = {}) { return filas.filter((f) => coincide(f, q.where)).length; },
            async aggregate(q: any) {
                const r: any = { _max: {} };
                for (const k of Object.keys(q._max || {})) {
                    const vs = filas.filter((f) => coincide(f, q.where)).map((f) => f[k]);
                    r._max[k] = vs.length ? Math.max(...vs) : null;
                }
                return r;
            },
        };
    };
    const { randomUUID } = require('crypto');
    const propias: any = {
        asistenteSesion: tabla(() => ({ id: randomUUID(), creadaEn: ahora(), actualizadaEn: ahora(), titulo: null, usuarioId: null }), true),
        asistenteMensaje: tabla(() => ({ id: randomUUID(), creadoEn: ahora(), visible: null, tokensEntrada: null, tokensSalida: null }), false),
        asistentePropuesta: tabla(() => ({ id: randomUUID(), creadaEn: ahora(), estado: 'pendiente' }), false),
    };
    propias.$transaction = async (fn: any) => fn(prisma);
    const otra = (nombre: string): any => new Proxy({}, {
        get: (_t, op: any) => async () => {
            const o = String(op);
            if (/create|update|delete|upsert/i.test(o) && nombre !== 'auditLog') escrituras.push(nombre + '.' + o);
            return /^findMany$|^groupBy$/.test(o) ? [] : (/^count$/.test(o) ? 0 : null);
        },
    });
    const prisma: any = new Proxy(propias, { get: (t, k: any) => (k in t ? t[k] : otra(String(k))) });
    return { prisma, escrituras };
}

/** Un evento de la IA en formato SSE (lo que manda la API de verdad). */
function sseDeLaIa(eventos: any[]): string {
    return eventos.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
}

function mensajeIa(n: number): any {
    return {
        id: 'msg_e2e_' + n, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [],
        stop_reason: null, stop_sequence: null, stop_details: null,
        usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: n > 1 ? 5000 : 0, cache_creation_input_tokens: n === 1 ? 5000 : 0 },
    };
}

/** La IA pide una herramienta (con un thinking firmado antes, como Opus 5.5). */
function iaPideHerramienta(n: number, nombre: string, input: any): any[] {
    return [
        { type: 'message_start', message: mensajeIa(n) },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'FIRMA' + n } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_e2e_' + n, name: nombre, input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } },
        { type: 'message_stop' },
    ];
}

/** La IA contesta con texto (en dos pedazos) y termina. */
function iaContesta(n: number, texto: string): any[] {
    return [
        { type: 'message_start', message: mensajeIa(n) },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: texto.slice(0, 5) } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: texto.slice(5) } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
        { type: 'message_stop' },
    ];
}

async function parteRutas(): Promise<void> {
    const rutasMod = cargar<{ registrarRutasAsistente: (app: any, deps: any) => void }>('../src/asistente/rutas');
    const registro = cargar<ModRegistro>('../src/asistente/registro');
    if (!rutasMod || !registro) return;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require('express');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const XLSX = require('xlsx');

    // La IA de mentira: una direccion que no existe (.invalid) y un fetch que
    // la atiende aca. Aunque el control fallara, el pedido no llega a ningun lado.
    const BASE_IA = 'http://ia-de-prueba.invalid';
    const fetchReal = globalThis.fetch;
    const antes = { clave: process.env.ANTHROPIC_API_KEY, baseIa: process.env.ANTHROPIC_BASE_URL, port: process.env.PORT };
    const pedidosIa: Array<{ headers: Record<string, string>; body: any }> = [];
    let guion: Array<(n: number) => any[]> = [];
    const fetchFalso = async (url: any, init?: any): Promise<Response> => {
        const u = String(url && url.url ? url.url : url);
        if (u.indexOf(BASE_IA) !== 0) {
            if (u.indexOf('anthropic.com') >= 0) throw new Error('PRUEBA: un pedido iba a la IA de verdad (' + u + ')');
            return fetchReal(url, init);
        }
        const headers: Record<string, string> = {};
        const h = init && init.headers;
        if (h && typeof h.forEach === 'function') h.forEach((v: string, k: string) => { headers[k.toLowerCase()] = v; });
        else if (h) for (const k of Object.keys(h)) headers[k.toLowerCase()] = String(h[k]);
        pedidosIa.push({ headers, body: JSON.parse(init.body) });
        const paso = guion.shift();
        if (!paso) throw new Error('PRUEBA: el guion de la IA se termino');
        return new Response(sseDeLaIa(paso(pedidosIa.length)), { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': 'req_prueba' } });
    };

    // Personas con sesion (el requireAuth de verdad lee el token; aca es un nombre).
    const PERSONAS: Record<string, any> = {
        juan: { userId: 'u-juan', username: 'juan', fullName: 'Juan Pérez Ñandú', role: 'TRAFICO' },
        ana: { userId: 'u-ana', username: 'ana', fullName: 'Ana', role: 'STOCK' },
        pepe: { userId: 'u-pepe', username: 'r16', fullName: 'Pepe Chofer', role: 'DRIVER' },
    };
    const requireAuth = (req: any, res: any, next: any): any => {
        const t = String(req.headers['authorization'] || '').replace(/^Bearer /, '');
        if (!PERSONAS[t]) return res.status(401).json({ error: 'Autenticación requerida. Iniciá sesión.' });
        req.user = PERSONAS[t];
        next();
    };
    const base = crearBaseDelAsistente();
    const guardados: Array<{ body: any; actor: string }> = [];
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    rutasMod.registrarRutasAsistente(app, { prisma: base.prisma, requireAuth });
    // El endpoint que corre "Aplicar" (de mentira: solo anota lo que le llega).
    app.post('/api/admin/viajes-guardar', (req: any, res: any) => {
        guardados.push({ body: clonar(req.body), actor: String(req.headers['x-actor-name'] || '') });
        if (req.body && req.body.dryRun) return res.json({ dryRun: true, plan: [] });
        res.json({ hechos: [{ editado: VIAJE_A }], valoresFinales: [{ id: VIAJE_A, value: 100000, pagaAparte: false }] });
    });
    const servidor: any = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const puerto = servidor.address().port;

    process.env.ANTHROPIC_API_KEY = 'sk-ant-prueba-falsa-' + puerto;   // nueva: el cliente del SDK se arma de nuevo
    process.env.ANTHROPIC_BASE_URL = BASE_IA;
    process.env.PORT = String(puerto);                                    // el puente de "Aplicar" llega al servidor de prueba
    (globalThis as any).fetch = fetchFalso;
    try {
        const API = 'http://127.0.0.1:' + puerto + '/api/v1/asistente';
        const cab = (quien: string | null): Record<string, string> => {
            const h: Record<string, string> = { 'Content-Type': 'application/json' };
            if (quien) h.Authorization = 'Bearer ' + quien;
            return h;
        };
        const pedir = async (metodo: string, ruta: string, quien: string | null, cuerpo?: any): Promise<{ status: number; d: any }> => {
            const r = await fetchReal(API + ruta, { method: metodo, headers: cab(quien), body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo) });
            let d: any = null;
            try { d = await r.json(); } catch (e) { d = null; }
            return { status: r.status, d };
        };
        // Lee la respuesta en vivo igual que la consola: bloques separados por
        // una linea en blanco; los renglones que empiezan con ":" se ignoran.
        const turno = async (quien: string, cuerpo: any): Promise<{ tipo: string; eventos: any[]; crudo: string }> => {
            const r = await fetchReal(API + '/mensaje', { method: 'POST', headers: { ...cab(quien), Accept: 'text/event-stream' }, body: JSON.stringify(cuerpo) });
            const crudo = await r.text();
            const eventos: any[] = [];
            for (const b of crudo.replace(/\r\n/g, '\n').split('\n\n')) {
                const datos = b.split('\n').filter((l) => l.indexOf('data:') === 0).map((l) => l.slice(5).replace(/^ /, ''));
                if (datos.length) eventos.push(JSON.parse(datos.join('\n')));
            }
            return { tipo: r.headers.get('content-type') || '', eventos, crudo };
        };
        const ultimo = (ev: any[]): any => ev[ev.length - 1] || {};
        const cantidadHerramientas = registro.todasLasHerramientas().length;

        // Estado
        esperar('sin sesion: 401', (await pedir('GET', '/estado', null)).status === 401);
        const est = await pedir('GET', '/estado', 'juan');
        esperar('estado: modelo por defecto claude-opus-5-5, activo, con clave, usadosHoy 0',
            est.status === 200 && est.d.modelo === 'claude-opus-5-5' && est.d.activo === true && est.d.tieneClave === true && est.d.usadosHoy === 0, est);
        esperar('estado: no muestra la clave', JSON.stringify(est.d).indexOf('sk-ant') < 0);
        const nChofer = pedidosIa.length;
        esperar('cuenta de la app de choferes: /estado da 403', (await pedir('GET', '/estado', 'pepe')).status === 403);
        const msjChofer = await pedir('POST', '/mensaje', 'pepe', { texto: 'hola' });
        esperar('cuenta de la app de choferes: /mensaje da 403 sin llamar a la IA', msjChofer.status === 403 && pedidosIa.length === nChofer, msjChofer);

        // Turno 1: una herramienta real (controles_de_auditoria) y la respuesta
        guion = [(n) => iaPideHerramienta(n, 'controles_de_auditoria', {}), (n) => iaContesta(n, 'Hay 19 controles en la auditoría.')];
        const t1 = await turno('juan', { texto: '¿Qué controles tiene la auditoría?' });
        const tipos1 = t1.eventos.map((e) => e.tipo);
        esperar('mensaje: responde en vivo (text/event-stream)', t1.tipo.indexOf('text/event-stream') >= 0, t1.tipo);
        esperar('mensaje: primero "sesion", ultimo "fin" (motivo fin, con uso)', tipos1[0] === 'sesion' && ultimo(t1.eventos).tipo === 'fin' && ultimo(t1.eventos).motivo === 'fin' && !!ultimo(t1.eventos).uso, tipos1);
        const h1 = t1.eventos.find((e) => e.tipo === 'herramienta');
        const hf1 = t1.eventos.find((e) => e.tipo === 'herramienta_fin');
        esperar('mensaje: "herramienta" con id, nombre y etiqueta', !!h1 && h1.nombre === 'controles_de_auditoria' && !!h1.id && typeof h1.etiqueta === 'string' && h1.etiqueta.length > 0, h1);
        esperar('mensaje: "herramienta_fin" ok con el mismo id', !!hf1 && !!h1 && hf1.id === h1.id && hf1.ok === true, hf1);
        esperar('mensaje: el texto llega completo', t1.eventos.filter((e) => e.tipo === 'texto').map((e) => e.texto).join('').indexOf('Hay 19 controles en la auditoría.') >= 0);
        esperar('mensaje: ningun evento trae una clave', t1.crudo.indexOf('sk-ant') < 0 && t1.crudo.indexOf('r14-basestop-2026') < 0);
        const q1 = pedidosIa[0] && pedidosIa[0].body;
        const q2 = pedidosIa[1] && pedidosIa[1].body;
        esperar('IA: 2 pedidos, modelo claude-opus-5-5, en vivo, con todas las herramientas',
            pedidosIa.length === 2 && q1.model === 'claude-opus-5-5' && q1.stream === true && Array.isArray(q1.tools) && q1.tools.length === cantidadHerramientas,
            { pedidos: pedidosIa.length, modelo: q1 && q1.model, herramientas: q1 && q1.tools && q1.tools.length });
        esperar('IA: lleva el beta server-side-fallback en el encabezado', /server-side-fallback-2026-07-01/.test(pedidosIa[0].headers['anthropic-beta'] || ''), pedidosIa[0].headers['anthropic-beta']);
        esperar('IA: 1er pedido = user + system (contexto con la persona)',
            igual(q1.messages.map((m: any) => m.role), ['user', 'system']) && JSON.stringify(q1.messages[1].content).indexOf('Juan Pérez Ñandú') >= 0, q1.messages);
        esperar('IA: 2do pedido = el 1ro + assistant + tool_result',
            igual(q2.messages.map((m: any) => m.role), ['user', 'system', 'assistant', 'user']) && esPrefijo(q1.messages, q2.messages)
            && q2.messages[3].content[0].type === 'tool_result' && q2.messages[3].content[0].tool_use_id === h1.id && !q2.messages[3].content[0].is_error,
            q2 && q2.messages.map((m: any) => m.role));
        esperar('IA: system y tools iguales en los dos pedidos (cache)', igual(q1.system, q2.system) && igual(q1.tools, q2.tools));
        const sid = t1.eventos[0].sesionId;

        // Lo guardado
        const ses = await pedir('GET', '/sesiones/' + sid, 'juan');
        const vis = ses.d && Array.isArray(ses.d.mensajes) ? ses.d.mensajes.map((m: any) => m.rol + ': ' + m.texto) : [];
        esperar('conversacion: se ve lo que escribio y la respuesta (sin contexto ni herramientas)',
            ses.status === 200 && vis.length === 2 && vis[0] === 'user: ¿Qué controles tiene la auditoría?' && vis[1].indexOf('assistant: Hay 19') === 0, vis);
        esperar('conversacion: titulo = principio del pedido, trabajando false',
            ses.d && ses.d.sesion && ses.d.sesion.titulo === '¿Qué controles tiene la auditoría?' && ses.d.trabajando === false, ses.d && ses.d.sesion);
        {
            // Claudio: otra persona la puede LEER (esMia false); la duenia, esMia true
            const ajena = await pedir('GET', '/sesiones/' + sid, 'ana');
            esperar('conversacion: otra persona la lee, marcada como ajena', ajena.status === 200 && ajena.d && ajena.d.esMia === false && Array.isArray(ajena.d.mensajes) && ajena.d.mensajes.length === 2, ajena.d);
            esperar('conversacion: para quien la abrio es suya', ses.d && ses.d.esMia === true, ses.d && ses.d.esMia);
            const todasAna = await pedir('GET', '/sesiones?todas=1', 'ana');
            const item = todasAna.d && Array.isArray(todasAna.d.sesiones) ? todasAna.d.sesiones.find((x: any) => x.id === sid) : null;
            esperar('sesiones?todas=1: otra persona la ve en la lista, como ajena', !!item && item.esMia === false, todasAna.d);
            const fijar = await pedir('PATCH', '/sesiones/' + sid, 'ana', { fijada: true, titulo: 'Controles de la auditoría' });
            esperar('PATCH: se fija y se renombra', fijar.status === 200 && fijar.d && fijar.d.sesion && !!fijar.d.sesion.fijadaEn && fijar.d.sesion.titulo === 'Controles de la auditoría', fijar.d);
            await pedir('PATCH', '/sesiones/' + sid, 'ana', { fijada: false, titulo: '¿Qué controles tiene la auditoría?' });
            const vacio = await pedir('PATCH', '/sesiones/' + sid, 'ana', { titulo: '   ' });
            esperar('PATCH: un nombre vacio no se acepta (400)', vacio.status === 400, vacio);
        }
        const lista = await pedir('GET', '/sesiones?limite=5', 'juan');
        esperar('sesiones: { sesiones: [...] } con la nueva primero', lista.d && Array.isArray(lista.d.sesiones) && lista.d.sesiones[0].id === sid, lista.d);
        esperar('estado: usadosHoy = 1 (los resultados de herramientas no cuentan)', (await pedir('GET', '/estado', 'juan')).d.usadosHoy === 1);

        // Turno 2: Excel subido + herramienta real que lo lee
        const libro = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet([['ID viaje', 'Chofer', 'Duración'], [VIAJE_A, 'Peña', '4:35']]), 'Viajes');
        const bytes: Buffer = XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' });
        const fd = new FormData();
        fd.append('archivo', new Blob([new Uint8Array(bytes)]), 'Exportable Peña.xlsx');
        const sub = await fetchReal(API + '/archivo', { method: 'POST', headers: { Authorization: 'Bearer juan' }, body: fd });
        const subD: any = await sub.json();
        esperar('archivo: sube el Excel (archivoId, hojas, nombre con Ñ)',
            sub.status === 200 && !!subD.archivoId && igual(subD.hojas, ['Viajes']) && subD.nombre === 'Exportable Peña.xlsx', subD);
        const n2 = pedidosIa.length;
        guion = [(n) => iaPideHerramienta(n, 'leer_excel_subido', { archivoId: subD.archivoId }), (n) => iaContesta(n, 'El Excel tiene un viaje.')];
        const t2 = await turno('juan', { sesionId: sid, texto: 'Mirá este Excel', archivoId: subD.archivoId });
        esperar('turno 2: misma conversacion y termina bien',
            t2.eventos[0].tipo === 'sesion' && t2.eventos[0].sesionId === sid && ultimo(t2.eventos).motivo === 'fin', t2.eventos.map((e) => e.tipo + (e.motivo ? ':' + e.motivo : '')));
        const hf2 = t2.eventos.find((e) => e.tipo === 'herramienta_fin');
        esperar('turno 2: leer_excel_subido lee el Excel de la persona', !!hf2 && hf2.ok === true, hf2);
        const q3 = pedidosIa[n2] && pedidosIa[n2].body;
        esperar('turno 2: el historial anterior va igual y el pedido avisa el Excel adjunto',
            !!q3 && esPrefijo(q2.messages, q3.messages) && JSON.stringify(q3.messages).indexOf('archivoId ' + subD.archivoId) >= 0, q3 && q3.messages.map((m: any) => m.role));
        esperar('turno 2: system y tools iguales que en el turno 1', !!q3 && igual(q3.system, q1.system) && igual(q3.tools, q1.tools));
        const ses2 = await pedir('GET', '/sesiones/' + sid, 'juan');
        const vis2 = ses2.d && Array.isArray(ses2.d.mensajes) ? ses2.d.mensajes.filter((m: any) => m.rol === 'user').map((m: any) => String(m.texto)) : [];
        esperar('turno 2: lo que se ve dice el nombre del Excel y no el codigo del archivo',
            vis2.length === 2 && vis2[1].indexOf('Exportable Peña.xlsx') >= 0 && vis2[1].indexOf(subD.archivoId) < 0 && vis2[1].indexOf('archivoId') < 0, vis2);

        // Turno 3: una propuesta (evento "propuesta"), descartar y aplicar
        guion = [(n) => iaPideHerramienta(n, 'prueba_propuesta', {}), (n) => iaContesta(n, 'Te dejé la propuesta para que la apliques.')];
        const t3 = await turno('juan', { sesionId: sid, texto: 'Pasá el viaje a 100.000' });
        const ev3 = t3.eventos.find((e) => e.tipo === 'propuesta');
        const prop = ev3 && ev3.propuesta;
        esperar('propuesta: llega el evento "propuesta" pendiente, sin plan ni huella',
            !!prop && prop.estado === 'pendiente' && igual(prop.viajes, [VIAJE_A]) && prop.efectoPlata === 10000 && !('plan' in prop) && !('huella' in prop), prop);
        esperar('propuesta: el turno termina bien y NO se aplico nada', ultimo(t3.eventos).motivo === 'fin' && guardados.length === 0, guardados);
        const ses3 = await pedir('GET', '/sesiones/' + sid, 'juan');
        esperar('propuesta: aparece al abrir la conversacion', ses3.d && Array.isArray(ses3.d.propuestas) && ses3.d.propuestas.length === 1 && ses3.d.propuestas[0].id === prop.id, ses3.d && ses3.d.propuestas);
        esperar('propuesta: otra persona no la puede aplicar (404)', (await pedir('POST', '/propuestas/' + prop.id + '/aplicar', 'ana', {})).status === 404 && guardados.length === 0);
        const apl = await pedir('POST', '/propuestas/' + prop.id + '/aplicar', 'juan', { confirmacion: null });
        esperar('aplicar: ok y queda "aplicada"', apl.status === 200 && apl.d.ok === true && apl.d.propuesta && apl.d.propuesta.estado === 'aplicada', apl);
        const g = guardados[0];
        esperar('aplicar: llega UN pedido a viajes-guardar con la clave, dryRun false y lo propuesto',
            guardados.length === 1 && g.body.key === 'r14-basestop-2026' && g.body.dryRun === false && igual(g.body.editar, [{ id: VIAJE_A, value: 100000 }]), guardados);
        esperar('aplicar: el cambio queda a nombre de quien aprobo (asistente IA)', !!g && g.actor.indexOf('Juan') >= 0 && /asistente IA/.test(g.actor), g && g.actor);
        const otraVez = await pedir('POST', '/propuestas/' + prop.id + '/aplicar', 'juan', {});
        esperar('aplicar dos veces: no repite', otraVez.d && otraVez.d.ok === false && guardados.length === 1, otraVez.d);
        const desc = await pedir('POST', '/propuestas/' + prop.id + '/descartar', 'juan', {});
        esperar('descartar una aplicada: no se puede', desc.d && desc.d.ok === false && desc.d.propuesta && desc.d.propuesta.estado === 'aplicada', desc.d);

        // Controles de la ruta
        const n4 = pedidosIa.length;
        const ajeno = await turno('ana', { sesionId: sid, texto: 'hola' });
        esperar('otra persona no escribe en la conversacion ajena (sin_sesion)', ultimo(ajeno.eventos).motivo === 'sin_sesion' && pedidosIa.length === n4, ultimo(ajeno.eventos));
        const exAjeno = await turno('ana', { texto: 'mirá', archivoId: subD.archivoId });
        esperar('otra persona no usa el Excel ajeno (sin_archivo)', ultimo(exAjeno.eventos).motivo === 'sin_archivo', ultimo(exAjeno.eventos));
        const vacio = await turno('juan', { sesionId: sid, texto: '   ' });
        esperar('texto vacio: "vacio" sin llamar a la IA', ultimo(vacio.eventos).motivo === 'vacio' && pedidosIa.length === n4, ultimo(vacio.eventos));
        const det = await pedir('POST', '/detener', 'juan', { sesionId: sid });
        esperar('detener sin nada corriendo: detenido false', det.status === 200 && det.d.detenido === false, det.d);
        esperar('el guion de la IA se uso entero', guion.length === 0, guion.length);
        esperar('ninguna tabla fuera del asistente (y la Auditoria) se escribio', base.escrituras.length === 0, base.escrituras);
    } finally {
        (globalThis as any).fetch = fetchReal;
        const volver = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
        volver('ANTHROPIC_API_KEY', antes.clave);
        volver('ANTHROPIC_BASE_URL', antes.baseIa);
        volver('PORT', antes.port);
        if (typeof servidor.closeAllConnections === 'function') servidor.closeAllConnections();
        servidor.close();
    }
}

// ═══════════════════════════ Correr todo ═══════════════════════════

async function main(): Promise<void> {
    console.log('Pruebas del Asistente IA de viajes (sin IA y sin base de datos)');
    await parte('1. Registro de herramientas', parteRegistro);
    await parte('2. Util', parteUtil);
    await parte('3. Almacen en memoria', parteAlmacen);
    await parte('4. Agente con un modelo de mentira', parteAgente, { silenciar: true, ms: 90000 });
    await parte('5. Aplicar propuestas (almacen en memoria, prisma y puente de mentira)', parteAplicar, { silenciar: true, ms: 90000 });
    await parte('5b. Bloqueos del puente (sin salir a la red)', partePuente, { silenciar: true });
    await parte('6. En vivo, solo lectura (opcional)', parteEnVivo, { ms: 300000 });
    await parte('7. Rutas de la consola punta a punta (servidor de prueba local, IA de mentira)', parteRutas, { silenciar: true, ms: 120000 });

    console.log('\n' + oks + ' OK, ' + fallas + ' FALLA, ' + avisos.length + ' AVISO');
    if (fallas) {
        console.log('Partes con fallas: ' + partesConFalla.join(' | '));
        console.log('HAY FALLAS');
        process.exit(1);
    }
    console.log('TODO OK');
    process.exit(0);
}

main().catch((e) => {
    console.error('Las pruebas se cortaron:', e);
    process.exit(1);
});
