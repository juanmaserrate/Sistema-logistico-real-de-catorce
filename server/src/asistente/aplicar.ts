/* ============================================================================
 * ASISTENTE IA DE VIAJES: CREAR, APLICAR Y DESCARTAR PROPUESTAS
 * ============================================================================
 * Agente 11. Este es el UNICO lugar del asistente que escribe en el sistema,
 * y solo cuando la persona toca "Aplicar" en la consola. El modelo nunca
 * llega aca: las herramientas "proponer_*" arman un borrador y lo guardan con
 * crearPropuesta; nada mas.
 *
 *  - huellaDeViajes: una "foto" corta (sha1) de como estan unos viajes ahora:
 *    el viaje (id + ultima modificacion), su recorrido (estado y horas), sus
 *    paradas (orden, estado, horas reales) y sus tramos. Si al aplicar la
 *    foto no es la misma, alguien toco los viajes en el medio y la propuesta
 *    NO se aplica: queda 'vencida' y hay que armarla de nuevo.
 *
 *  - crearPropuesta: revisa el borrador (titulo, cambios, riesgo, y que cada
 *    paso del plan sea una ruta permitida que de verdad guarda algo), le saca
 *    la huella, le pone vencimiento (2 horas) y la guarda 'pendiente'.
 *
 *  - aplicarPropuesta: revisa estado, vencimiento, el texto de confirmacion
 *    (requiereTexto) y la huella. Despues corre el plan EN ORDEN por el
 *    puente (que tiene que venir con el aprobador como actor y permiso para
 *    escribir). Si un paso falla, corta ahi: la propuesta queda 'fallida' y el
 *    resultado dice que pasos se aplicaron y cuales no. Lo ya aplicado NO se
 *    deshace solo.
 *    Antes de un paso que borra viajes (borrar-viajes, o fusionar-viajes que
 *    borra el secundario) guarda una copia completa de cada viaje (viaje +
 *    recorrido + paradas + tramos) en la Auditoria, con la forma que espera
 *    /api/admin/restaurar-viajes ({ trip, route, stops }). Si la copia no se
 *    puede guardar, no se borra nada.
 *    Al final deja todo anotado en la Auditoria (AuditLog), igual que
 *    logAction de src/index.ts, con el nombre de la persona + " (asistente IA)".
 *
 *  - descartarPropuesta: la marca 'descartada' si seguia pendiente.
 * ========================================================================= */

import { createHash, randomUUID } from 'crypto';
import type { PrismaClient } from '@prisma/client';
import type {
    AlmacenAsistente,
    BorradorPropuesta,
    CambioPropuesto,
    EstadoPropuesta,
    PasoDelPlan,
    Propuesta,
    PropuestaPublica,
    PuenteAdmin,
    UsuarioAsistente,
} from './tipos';
import { comprobarPedido, ErrorDelSistema } from './puenteAdmin';
import { idsDeTexto, plata, recortar } from './util';
import { diaBuenosAires, ZONA_HORARIA } from '../guardasDeViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

/** Cuanto dura una propuesta sin aplicar. */
const VIGENCIA_MS = 2 * 60 * 60 * 1000;
/** Pasos maximos de un plan (ninguna propuesta razonable necesita mas). */
const MAX_PASOS = 10;
/** Cambios maximos que se guardan de una propuesta. */
const MAX_CAMBIOS = 500;
/** Lo que se le agrega al nombre en la Auditoria (igual que el puente). */
const SUFIJO_ACTOR = ' (asistente IA)';

const RUTA_BORRAR = '/api/admin/borrar-viajes';
const RUTA_FUSIONAR = '/api/admin/fusionar-viajes';
const RUTA_RESTAURAR = '/api/admin/restaurar-viajes';
const RUTA_GUARDAR = '/api/admin/viajes-guardar';
const RUTA_INSERTAR = '/api/admin/insertar-parada-en-viajes';
const RUTA_REASIGNAR_GPS = '/api/admin/reasignar-gps';

/** Las propuestas viejas guardaban, despues de esta marca, la copia en JSON de
 *  los viajes borrados. Ya no se agrega (la copia completa queda en la
 *  Auditoria); se usa para cortarla al mostrar las que la tienen. */
export const MARCA_COPIA = '---- copia para restaurar (no tocar) ----';

/** Lo que dice la propuesta mientras se aplica. Si el servidor se reinicia a
 *  mitad de camino, queda asi ('fallida') y nunca vuelve a 'pendiente'. */
const TOMADA_PARA_APLICAR = 'Se estaba aplicando y no llegó a terminar (si quedó así, revisá los viajes antes de volver a probar).';

/** Propuestas que se estan aplicando en este momento (para que dos clics
 *  seguidos, o dos personas a la vez, no la apliquen dos veces). */
const enCurso = new Set<string>();

// ─────────────────────────────── Ayudas chicas ───────────────────────────────

const texto = (v: any): string => String(v === null || v === undefined ? '' : v).trim();

function errorTexto(e: any): string {
    return texto((e && e.message) || e) || 'error sin detalle';
}

/** El error de un paso como lo lee la persona: sin rutas internas ni codigos.
 *  El detalle tecnico va al log del servidor. */
function errorParaLaPersona(e: any): string {
    if (e instanceof ErrorDelSistema) {
        if (e.motivo === 'timeout') return 'el sistema tardó demasiado en contestar. Antes de volver a probar, abrí el viaje y fijate si el cambio quedó hecho';
        if (e.motivo === 'sin-red') return 'no me pude conectar con el sistema. Probá de nuevo en un rato';
        if (e.motivo === 'cancelado') return 'se cortó el pedido antes de terminar. Abrí el viaje y fijate si el cambio quedó hecho';
        if (e.motivo === 'sin-sesion' || e.status === 401) return 'tu sesión venció. Recargá la página (F5), entrá de nuevo y volvé a tocar Aplicar';
        if (e.motivo === 'bloqueada' || e.motivo === 'solo-lectura') return 'la propuesta quedó mal armada. Pedímela de nuevo y la armo';
        if (e.status === 429) return 'hubo demasiados pedidos en este minuto. Esperá un minuto y volvé a tocar Aplicar';
        if (e.status && e.status >= 500) return 'el sistema tuvo un problema al guardar. Probá de nuevo en un rato';
        const d = e.respuesta && typeof e.respuesta.error === 'string' ? e.respuesta.error : '';
        return 'el sistema no aceptó el cambio' + (d ? ': ' + d.slice(0, 200) : '');
    }
    return errorTexto(e);
}

/** Un dato de una lista de rechazos en pocas palabras ("#10232 no existe"). */
function rechazoLegible(x: any): string {
    if (x === null || x === undefined) return '?';
    if (typeof x !== 'object') return texto(x);
    const id = x.id !== undefined && x.id !== null ? '#' + x.id + ' ' : '';
    const motivo = texto(x.motivo || x.error || x.salteado || '');
    return (id + motivo).trim() || '?';
}

function iso(v: any): string | null {
    if (v === null || v === undefined || v === '') return null;
    const f = v instanceof Date ? v : new Date(v);
    return isNaN(f.getTime()) ? null : f.toISOString();
}

const FORMATO_HORA = new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONA_HORARIA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
} as any);

/** "2026-12-13 14:05" en Buenos Aires. */
function momentoLegible(d: Date): string {
    return diaBuenosAires(d) + ' ' + FORMATO_HORA.format(d).replace(/^24/, '00');
}

/** Saca los campos vacios (null/undefined). Hace falta para restaurar:
 *  Prisma no acepta null pelado en los campos JSON (rutas, camposExtra). */
function sinNulos(o: any): any {
    const out: any = {};
    if (!o || typeof o !== 'object') return out;
    for (const k of Object.keys(o)) {
        const v = o[k];
        if (v === null || v === undefined) continue;
        out[k] = v;
    }
    return out;
}

/** JSON plano (fechas a ISO, Decimal a texto). */
function plano(v: any): any {
    return v === undefined ? null : JSON.parse(JSON.stringify(v));
}

/** Comparacion del texto de confirmacion: sin espacios de mas y sin
 *  importar mayusculas ("borrar  #10623" = "BORRAR #10623"). */
function normalizarConfirmacion(v: any): string {
    return texto(v).replace(/\s+/g, ' ').toUpperCase();
}

// ─────────────────────────────── La huella ───────────────────────────────

/** Una "foto" corta de como estan esos viajes ahora. Cambia si se toco el
 *  viaje (updatedAt), su recorrido (estado, arranque, cierre), alguna parada
 *  (orden, estado, llegada, salida) o algun tramo. Un viaje que no existe
 *  queda como "no existe" (asi una restauracion se puede controlar igual). */
export async function huellaDeViajes(prisma: PrismaClient, ids: number[]): Promise<string> {
    const lista = idsDeTexto(ids).sort((a, b) => a - b);
    const hash = createHash('sha1');
    if (!lista.length) {
        hash.update('sin-viajes');
        return hash.digest('hex');
    }
    const viajes: any[] = await prisma.trip.findMany({
        where: { id: { in: lista } },
        select: {
            id: true,
            updatedAt: true,
            status: true,
            value: true,
            linkedRoute: {
                select: {
                    id: true,
                    status: true,
                    actualStartTime: true,
                    actualEndTime: true,
                    stops: {
                        orderBy: { id: 'asc' },
                        select: { id: true, sequence: true, status: true, actualArrival: true, actualDeparture: true },
                    },
                },
            },
            stops: {
                orderBy: { id: 'asc' },
                select: { id: true, status: true, actualArrival: true, actualDeparture: true },
            },
            tramos: {
                orderBy: { orden: 'asc' },
                select: { id: true, orden: true, inicio: true, fin: true },
            },
        },
    });
    const porId = new Map<number, any>();
    for (const t of viajes) porId.set(t.id, t);
    for (const id of lista) {
        const t = porId.get(id);
        if (!t) {
            hash.update(id + ':no-existe|');
            continue;
        }
        const r = t.linkedRoute;
        const foto = {
            id: t.id,
            mod: iso(t.updatedAt),
            estado: t.status,
            valor: String(t.value === null || t.value === undefined ? '' : t.value),
            ruta: r ? {
                id: r.id,
                estado: r.status,
                inicio: iso(r.actualStartTime),
                fin: iso(r.actualEndTime),
                paradas: (r.stops || []).map((p: any) => [p.id, p.sequence, p.status, iso(p.actualArrival), iso(p.actualDeparture)]),
            } : null,
            paradasViejas: (t.stops || []).map((p: any) => [p.id, p.status, iso(p.actualArrival), iso(p.actualDeparture)]),
            tramos: (t.tramos || []).map((l: any) => [l.id, l.orden, iso(l.inicio), iso(l.fin)]),
        };
        hash.update(JSON.stringify(foto) + '|');
    }
    return hash.digest('hex');
}

// ─────────────────────────────── El plan ───────────────────────────────

/** El cuerpo que se manda al aplicar un paso: sin clave (la pone el puente)
 *  y con dryRun: false si el paso se simula con dryRun. */
function cuerpoParaAplicar(paso: PasoDelPlan): Record<string, any> {
    const c: Record<string, any> = {};
    const origen = paso && paso.cuerpo && typeof paso.cuerpo === 'object' ? paso.cuerpo : {};
    for (const k of Object.keys(origen)) {
        if (k === 'key' || k === 'dryRun') continue;
        c[k] = origen[k];
    }
    if (paso.conDryRun) c.dryRun = false;
    return c;
}

/** Revisa un paso como lo va a mandar el puente: ruta permitida, que no sea
 *  de solo lectura y que de verdad guarde algo. Tira Error con el motivo. */
function revisarPaso(paso: PasoDelPlan, numero: number): void {
    const cuerpo = cuerpoParaAplicar(paso);
    let r: { guarda: boolean };
    try {
        r = comprobarPedido('POST', paso.ruta, cuerpo, { permitirEscritura: true });
    } catch (e: any) {
        throw new Error('El paso ' + numero + ' del plan no se puede hacer: ' + errorTexto(e));
    }
    if (!r.guarda) {
        throw new Error('El paso ' + numero + ' del plan (' + paso.ruta + ') no cambiaría nada al aplicarse: '
            + 'para guardar tiene que ir con conDryRun: true (rutas con dryRun) o con aplicar: true en el cuerpo (rutas que se simulan sin aplicar)');
    }
}

/** Los viajes que BORRA un paso (para guardar la copia antes). */
function viajesQueBorra(paso: PasoDelPlan): number[] {
    const ruta = texto(paso && paso.ruta);
    const c = (paso && paso.cuerpo) || {};
    if (ruta === RUTA_BORRAR) return idsDeTexto(c.ids);
    if (ruta === RUTA_FUSIONAR) return idsDeTexto([c.secundario]);
    return [];
}

/** Los viajes que se vuelven a crear con su numero (restaurar). */
function viajesQueRestaura(paso: PasoDelPlan): number[] {
    if (texto(paso && paso.ruta) !== RUTA_RESTAURAR) return [];
    const lista = paso.cuerpo && Array.isArray(paso.cuerpo.viajes) ? paso.cuerpo.viajes : [];
    return idsDeTexto(lista.map((v: any) => v && v.trip && v.trip.id));
}

/** Revisa y ordena el borrador. Tira Error con un motivo claro. */
function validarBorrador(b: BorradorPropuesta): {
    titulo: string; resumen: string; viajes: number[]; cambios: CambioPropuesto[];
    efectoPlata: number | null; riesgo: 'bajo' | 'medio' | 'alto'; requiereTexto: string | null;
    plan: PasoDelPlan[]; simulacion: any;
} {
    if (!b || typeof b !== 'object') throw new Error('La propuesta vino vacía');
    const titulo = texto(b.titulo).slice(0, 200);
    if (!titulo) throw new Error('La propuesta necesita un título');
    const resumen = texto(b.resumen).slice(0, 4000);

    if (!Array.isArray(b.cambios)) throw new Error('La propuesta necesita la lista de cambios (antes -> después)');
    if (b.cambios.length > MAX_CAMBIOS) throw new Error('Demasiados cambios en una sola propuesta (' + b.cambios.length + '): partila en varias');
    const cambios: CambioPropuesto[] = [];
    for (const c of b.cambios) {
        if (!c || typeof c !== 'object') continue;
        const campo = texto(c.campo).slice(0, 120);
        if (!campo) throw new Error('Hay un cambio sin "campo"');
        const viaje = c.viaje === null || c.viaje === undefined ? null : Number(c.viaje);
        cambios.push({
            viaje: viaje !== null && Number.isSafeInteger(viaje) && viaje > 0 ? viaje : null,
            parada: c.parada === null || c.parada === undefined || c.parada === '' ? null : texto(c.parada).slice(0, 200),
            campo,
            antes: c.antes === undefined ? null : plano(c.antes),
            despues: c.despues === undefined ? null : plano(c.despues),
        });
    }

    if (!Array.isArray(b.plan) || !b.plan.length) throw new Error('La propuesta no tiene plan: no hay nada para aplicar');
    if (b.plan.length > MAX_PASOS) throw new Error('El plan tiene demasiados pasos (' + b.plan.length + ')');
    const plan: PasoDelPlan[] = [];
    for (let i = 0; i < b.plan.length; i++) {
        const p: any = b.plan[i];
        if (!p || typeof p !== 'object') throw new Error('El paso ' + (i + 1) + ' del plan vino vacío');
        const ruta = texto(p.ruta);
        if (!ruta) throw new Error('El paso ' + (i + 1) + ' del plan no dice la ruta');
        if (p.cuerpo !== undefined && p.cuerpo !== null && (typeof p.cuerpo !== 'object' || Array.isArray(p.cuerpo))) {
            throw new Error('El cuerpo del paso ' + (i + 1) + ' tiene que ser un objeto { ... }');
        }
        const cuerpo: Record<string, any> = {};
        const origen = p.cuerpo || {};
        for (const k of Object.keys(origen)) if (k !== 'key' && k !== 'dryRun') cuerpo[k] = origen[k];
        const paso: PasoDelPlan = {
            ruta,
            cuerpo: plano(cuerpo),
            conDryRun: p.conDryRun === true,
            descripcion: texto(p.descripcion).slice(0, 300) || ruta,
        };
        revisarPaso(paso, i + 1);
        plan.push(paso);
    }

    const viajes = idsDeTexto([
        idsDeTexto(b.viajes),
        cambios.map((c) => c.viaje).filter((v) => v !== null),
    ]);

    let riesgo: 'bajo' | 'medio' | 'alto' = b.riesgo;
    if (riesgo !== 'bajo' && riesgo !== 'medio' && riesgo !== 'alto') throw new Error('El riesgo tiene que ser bajo, medio o alto');

    let efectoPlata: number | null = null;
    if (b.efectoPlata !== null && b.efectoPlata !== undefined) {
        const n = Number(b.efectoPlata);
        if (!isFinite(n)) throw new Error('El efecto en plata no es un número');
        efectoPlata = Math.round(n);
    }

    // Borrar viajes es definitivo: siempre riesgo alto y con texto para confirmar.
    let requiereTexto: string | null = texto(b.requiereTexto).slice(0, 200) || null;
    const borrados: number[] = [];
    for (const p of plan) for (const id of viajesQueBorra(p)) if (borrados.indexOf(id) < 0) borrados.push(id);
    if (borrados.length) {
        riesgo = 'alto';
        if (!requiereTexto) requiereTexto = 'BORRAR ' + borrados.map((id) => '#' + id).join(' ');
    }
    for (const id of borrados) if (viajes.indexOf(id) < 0) viajes.push(id);
    for (const p of plan) for (const id of viajesQueRestaura(p)) if (viajes.indexOf(id) < 0) viajes.push(id);

    // La simulacion se guarda para mirarla despues, pero no un mamotreto.
    const simulacion = b.simulacion === undefined || b.simulacion === null ? null : recortar(plano(b.simulacion), 150000);

    return { titulo, resumen, viajes, cambios, efectoPlata, riesgo, requiereTexto, plan, simulacion };
}

function aPublica(p: Propuesta): PropuestaPublica {
    return {
        id: p.id,
        titulo: p.titulo,
        resumen: p.resumen,
        viajes: p.viajes,
        cambios: p.cambios,
        efectoPlata: p.efectoPlata,
        riesgo: p.riesgo,
        requiereTexto: p.requiereTexto,
        estado: p.estado,
        creadaEn: p.creadaEn,
        venceEn: p.venceEn,
        // Las propuestas viejas traian la copia en JSON de los viajes borrados al final: no se muestra.
        resultado: p.resultado ? String(p.resultado).split('\n\n' + MARCA_COPIA)[0] : null,
    };
}

// ─────────────────────────────── Crear ───────────────────────────────

export async function crearPropuesta(
    d: { prisma: PrismaClient; almacen: AlmacenAsistente },
    sesionId: string,
    usuario: UsuarioAsistente,
    b: BorradorPropuesta,
): Promise<PropuestaPublica> {
    if (!texto(sesionId)) throw new Error('Falta la sesión de la consola');
    const v = validarBorrador(b);
    const huella = await huellaDeViajes(d.prisma, v.viajes);
    const ahora = new Date();
    const p: Propuesta = {
        id: randomUUID(),
        titulo: v.titulo,
        resumen: v.resumen,
        viajes: v.viajes,
        cambios: v.cambios,
        efectoPlata: v.efectoPlata,
        riesgo: v.riesgo,
        requiereTexto: v.requiereTexto,
        estado: 'pendiente',
        creadaEn: ahora.toISOString(),
        venceEn: new Date(ahora.getTime() + VIGENCIA_MS).toISOString(),
        resultado: null,
        sesionId: String(sesionId),
        creadaPor: texto(usuario && usuario.nombre) || 'Sin nombre',
        plan: v.plan,
        huella,
        simulacion: v.simulacion,
        aplicadaPor: null,
        aplicadaEn: null,
    };
    await d.almacen.guardarPropuesta(p);
    return aPublica(p);
}

// ─────────────────────────────── Auditoria ───────────────────────────────

/** Una fila en AuditLog, con los mismos campos que logAction de index.ts.
 *  Devuelve false si no se pudo (salvo la copia antes de borrar, la
 *  auditoria nunca corta lo que se esta haciendo). */
async function registrarAuditoria(
    prisma: PrismaClient,
    aprobador: UsuarioAsistente,
    fila: { action: 'CREATE' | 'UPDATE' | 'DELETE'; entity: string; entityId: string | number | null; entityName?: string | null; before?: any; after?: any },
): Promise<boolean> {
    try {
        await prisma.auditLog.create({
            data: {
                userId: aprobador && aprobador.id ? String(aprobador.id) : null,
                userName: (texto(aprobador && aprobador.nombre) || 'Sin nombre') + SUFIJO_ACTOR,
                action: fila.action,
                entity: fila.entity,
                entityId: fila.entityId === null || fila.entityId === undefined ? null : String(fila.entityId),
                entityName: fila.entityName ? texto(fila.entityName).slice(0, 190) : null,
                before: fila.before === null || fila.before === undefined ? null : JSON.stringify(fila.before),
                after: fila.after === null || fila.after === undefined ? null : JSON.stringify(fila.after),
                ip: null,
            },
        });
        return true;
    } catch (e: any) {
        console.warn('[asistente] no se pudo anotar en la Auditoria:', errorTexto(e));
        return false;
    }
}

/** La copia completa de un viaje antes de borrarlo, con la forma que espera
 *  /api/admin/restaurar-viajes: { trip, route, stops } (mas tramos y paradas
 *  del modelo viejo, que el endpoint ignora pero sirven para reconstruir).
 *  null si el viaje ya no existe. */
async function copiaDelViaje(prisma: PrismaClient, id: number, extra: Record<string, any>): Promise<any | null> {
    const t: any = await prisma.trip.findUnique({
        where: { id },
        include: {
            linkedRoute: { include: { stops: { orderBy: { sequence: 'asc' } } } },
            stops: { orderBy: { sequence: 'asc' } },
            tramos: { orderBy: { orden: 'asc' } },
        },
    });
    if (!t) return null;
    const escalares: any = {};
    for (const k of Object.keys(t)) {
        if (k === 'linkedRoute' || k === 'stops' || k === 'tramos') continue;
        escalares[k] = t[k];
    }
    const r = t.linkedRoute;
    return plano({
        trip: sinNulos(escalares),
        route: r ? sinNulos({
            gpsRouteId: r.id,
            driverId: r.driverId,
            vehicleId: r.vehicleId,
            status: r.status,
            actualStartTime: r.actualStartTime,
            actualEndTime: r.actualEndTime,
            totalKm: r.totalKm,
            estimatedTime: r.estimatedTime,
        }) : null,
        stops: r ? (r.stops || []).map((s: any) => sinNulos(s)) : [],
        legs: (t.tramos || []).map((l: any) => sinNulos(l)),
        paradasViejas: (t.stops || []).map((s: any) => sinNulos(s)),
        ...extra,
    });
}

// ─────────────────────────────── Aplicar ───────────────────────────────

interface PasoHecho {
    paso: number;
    descripcion: string;
    estado: 'listo' | 'fallo' | 'sin-correr';
    aviso?: string | null;
    error?: string | null;
    respuesta?: any;
}

/** Mira la respuesta de un paso: hay endpoints que contestan 200 pero dicen
 *  adentro que algo no se pudo. Devuelve el error (corta) o un aviso.
 *  `esperados`: los viajes de la propuesta (para saber cuales tenian que
 *  cambiar y no cambiaron). */
function revisarRespuesta(paso: PasoDelPlan, r: any, esperados: number[] = []): { error?: string; aviso?: string } {
    if (r === null || r === undefined || typeof r !== 'object') return {};
    if (typeof r.error === 'string' && r.error.trim()) return { error: r.error.trim() };
    if (r.dryRun === true) return { error: 'El sistema solo simuló este paso y no guardó nada' };
    const ruta = texto(paso.ruta);
    if (ruta === RUTA_BORRAR) {
        if (r.aplicado !== true) return { error: 'El sistema no confirmó el borrado' };
        const faltan = Array.isArray(r.noEncontrados) ? r.noEncontrados : [];
        return faltan.length ? { aviso: 'No existían: ' + faltan.map((x: any) => '#' + x).join(' ') } : {};
    }
    if (ruta === RUTA_FUSIONAR) {
        return r.fusionado === true ? {} : { error: 'El sistema no confirmó que los viajes se unieron' };
    }
    if (ruta === RUTA_INSERTAR) {
        // Los "saltados" que estaban en la propuesta son viajes donde el sistema
        // no la pudo guardar (los que ya se sabian saltados no estan en esperados).
        const hechos: any[] = Array.isArray(r.hechos) ? r.hechos : [];
        const saltados: any[] = (Array.isArray(r.saltados) ? r.saltados : [])
            .filter((x: any) => x && esperados.indexOf(Number(x.id)) >= 0);
        if (!saltados.length) return {};
        const lista = saltados.slice(0, 10).map(rechazoLegible).join('; ') + (saltados.length > 10 ? '…' : '');
        if (!hechos.length) return { error: 'No se agregó en ningún viaje (' + lista + ')' };
        return { aviso: 'En estos viajes no se agregó: ' + lista + '.' };
    }
    // Los que contestan { resultado: [{ id, error? }] } viaje por viaje
    // (restaurar-viajes, estimar-horas-paradas...): un error en uno no corta
    // el pedido, asi que hay que mirarlos.
    if (Array.isArray(r.resultado)) {
        const lista: any[] = r.resultado;
        const malos = lista.filter((x) => x && x.error);
        const salteados = lista.filter((x) => x && !x.error && x.salteado);
        const buenos = lista.length - malos.length - salteados.length;
        const avisos: string[] = [];
        if (malos.length) {
            const txt = malos.slice(0, 10).map((x) => '#' + x.id + ': ' + texto(x.error)).join('; ') + (malos.length > 10 ? '…' : '');
            if (buenos <= 0) return { error: txt };
            avisos.push('No se pudo con ' + txt + '.');
        }
        if (salteados.length) {
            avisos.push((ruta === RUTA_RESTAURAR ? 'Salteados (ya existían): ' : 'Salteados: ')
                + salteados.slice(0, 10).map((x) => '#' + x.id + (ruta === RUTA_RESTAURAR ? '' : ' (' + texto(x.salteado) + ')')).join(' ') + '.');
        }
        return avisos.length ? { aviso: avisos.join(' ') } : {};
    }
    if (ruta === RUTA_GUARDAR) {
        const finales: any[] = Array.isArray(r.valoresFinales) ? r.valoresFinales : [];
        if (!finales.length) return {};
        return {
            aviso: 'Valores finales: ' + finales.map((f) => '#' + f.id + ' ' + plata(Number(f.value)) + (f.pagaAparte ? ' (paga aparte)' : '')).join(', '),
        };
    }
    if (Array.isArray(r.rechazados) && r.rechazados.length) {
        const lista = r.rechazados.slice(0, 5).map(rechazoLegible).join('; ') + (r.rechazados.length > 5 ? '…' : '');
        // Si no se hizo ninguno, el paso no cambio nada: es un error.
        if (Array.isArray(r.hechos) && !r.hechos.length) return { error: 'El sistema no aceptó ninguno: ' + lista };
        return { aviso: 'El sistema no aceptó ' + r.rechazados.length + ': ' + lista };
    }
    if (Array.isArray(r.dias)) {
        const movidas: string[] = [];
        for (const dia of r.dias) {
            for (const c of (dia && Array.isArray(dia.cambios) ? dia.cambios : [])) {
                movidas.push('#' + c.id + ' ' + plata(c.antes) + ' → ' + plata(c.despues));
            }
        }
        return movidas.length ? { aviso: 'Tarifa del día: ' + movidas.join(', ') } : {};
    }
    return {};
}

/** Antes de agregar una parada: el sistema busca de nuevo los viajes de esa
 *  ruta en el rango. Si aparecio uno que no estaba en la propuesta, se corta
 *  (si no, tambien se lo agregaria sin que nadie lo haya visto). */
async function revisarViajesNuevosDeLaRuta(puente: PuenteAdmin, paso: PasoDelPlan, esperados: number[]): Promise<string | null> {
    const sim = await puente.post(paso.ruta, { ...cuerpoParaAplicar(paso), dryRun: true });
    const hechos: any[] = sim && Array.isArray(sim.hechos) ? sim.hechos : [];
    const nuevos = hechos.map((h) => Number(h && h.id)).filter((id) => Number.isSafeInteger(id) && esperados.indexOf(id) < 0);
    if (!nuevos.length) return null;
    return 'Hay viajes nuevos de esa ruta (' + nuevos.map((id) => '#' + id).join(' ') + ') que no estaban en la propuesta. '
        + 'Pedímela de nuevo y la armo con los viajes de ahora';
}

/** Despues de restaurar: los puntos GPS del viaje borrado quedaron sueltos
 *  (al borrar se les saca el recorrido), asi que restaurar-viajes no los
 *  encuentra. Se los devuelve el reasignador de GPS, solo a ese recorrido y
 *  en el horario del viaje. Nunca corta: si no se puede, queda un aviso. */
async function devolverGpsRestaurados(puente: PuenteAdmin, paso: PasoDelPlan, r: any): Promise<string | null> {
    const lista: any[] = r && Array.isArray(r.resultado) ? r.resultado : [];
    const copias: any[] = paso.cuerpo && Array.isArray(paso.cuerpo.viajes) ? paso.cuerpo.viajes : [];
    const devueltos: string[] = [];
    const sinGps: string[] = [];
    for (const x of lista) {
        if (!x || !x.restaurado || !Number.isSafeInteger(Number(x.routeId))) continue;
        if (Number(x.gps) > 0) continue;   // ya volvio con su GPS
        const copia = copias.filter((c: any) => c && c.trip && Number(c.trip.id) === Number(x.id))[0];
        const ruta = copia && copia.route ? copia.route : null;
        const inicio = ruta && ruta.actualStartTime ? new Date(ruta.actualStartTime) : null;
        if (!inicio || isNaN(inicio.getTime()) || !ruta.driverId) continue;   // sin horario o sin celular: no hay GPS que buscar
        const fin = ruta.actualEndTime ? new Date(ruta.actualEndTime) : inicio;
        try {
            // El reasignador toma los dias en UTC (00:00Z a 23:59Z): van los
            // dias UTC del arranque y del cierre para que el horario entre entero.
            const g = await puente.post(RUTA_REASIGNAR_GPS, {
                desde: inicio.toISOString().slice(0, 10),
                hasta: (isNaN(fin.getTime()) || fin < inicio ? inicio : fin).toISOString().slice(0, 10),
                rutas: [Number(x.routeId)],
                dryRun: false,
            });
            const n = Number(g && g.puntosMovidos) || 0;
            if (n > 0) devueltos.push('#' + x.id + ' (' + n + ' puntos)');
            else sinGps.push('#' + x.id);
        } catch (e: any) {
            console.warn('[asistente] no se pudo devolver el GPS del #' + x.id + ':', errorTexto(e));
            sinGps.push('#' + x.id);
        }
    }
    const partes: string[] = [];
    if (devueltos.length) partes.push('Se le devolvió el GPS a ' + devueltos.join(', ') + '.');
    if (sinGps.length) partes.push('No encontré GPS para devolverle a ' + sinGps.join(' ') + '.');
    return partes.length ? partes.join(' ') : null;
}

/** Los viajes nuevos que creo viajes-guardar (para anotarlos). */
function viajesCreados(respuestas: any[]): number[] {
    const ids: number[] = [];
    for (const r of respuestas) {
        if (!r || !Array.isArray(r.hechos)) continue;
        for (const h of r.hechos) if (h && Number.isSafeInteger(Number(h.creado))) ids.push(Number(h.creado));
    }
    return ids;
}

function mensajeDeEstado(p: Propuesta): string {
    switch (p.estado) {
        case 'aplicada':
            return 'Esta propuesta ya se aplicó' + (p.aplicadaPor ? ' (la aplicó ' + p.aplicadaPor + ')' : '') + '.';
        case 'descartada':
            return 'Esta propuesta se descartó. Si hace falta, pedímela de nuevo y la armo.';
        case 'vencida':
            return 'Esta propuesta venció (o los viajes cambiaron desde que la armé). Pedímela de nuevo y la armo con los datos de ahora.';
        case 'fallida':
            return 'Esta propuesta ya se intentó aplicar (o se está aplicando ahora). Pedime que revise cómo quedaron los viajes y armo una nueva.';
        default:
            return 'Esta propuesta no está pendiente.';
    }
}

export async function aplicarPropuesta(
    d: { prisma: PrismaClient; almacen: AlmacenAsistente; puente: PuenteAdmin },
    id: string,
    aprobador: UsuarioAsistente,
    confirmacion?: string | null,
): Promise<{ ok: boolean; mensaje: string; propuesta: PropuestaPublica | null; detalle?: any }> {
    const pid = texto(id);
    if (!pid) return { ok: false, mensaje: 'Falta cuál propuesta aplicar.', propuesta: null };
    if (enCurso.has(pid)) {
        return { ok: false, mensaje: 'Esta propuesta ya se está aplicando: esperá a que termine.', propuesta: null };
    }
    enCurso.add(pid);
    try {
        return await aplicarSinRepetir(d, pid, aprobador, confirmacion);
    } finally {
        enCurso.delete(pid);
    }
}

async function aplicarSinRepetir(
    d: { prisma: PrismaClient; almacen: AlmacenAsistente; puente: PuenteAdmin },
    id: string,
    aprobador: UsuarioAsistente,
    confirmacion?: string | null,
): Promise<{ ok: boolean; mensaje: string; propuesta: PropuestaPublica | null; detalle?: any }> {
    const releer = async (): Promise<PropuestaPublica | null> => {
        try {
            const q = await d.almacen.obtenerPropuesta(id);
            return q ? aPublica(q) : null;
        } catch {
            return null;
        }
    };
    const quien = texto(aprobador && aprobador.nombre) || 'Sin nombre';

    // 1. Que exista y siga pendiente
    const p = await d.almacen.obtenerPropuesta(id);
    if (!p) return { ok: false, mensaje: 'No encontré esa propuesta.', propuesta: null };
    if (p.estado !== 'pendiente') return { ok: false, mensaje: mensajeDeEstado(p), propuesta: aPublica(p) };

    // 2. Que no haya vencido
    const vence = Date.parse(p.venceEn);
    if (!isFinite(vence) || vence <= Date.now()) {
        await d.almacen.actualizarPropuesta(id, { estado: 'vencida', resultado: 'Venció sin aplicarse (las propuestas duran 2 horas).' });
        return { ok: false, mensaje: 'Esta propuesta venció (duran 2 horas). Pedímela de nuevo y la armo con los datos de ahora.', propuesta: await releer() };
    }

    // 3. El texto de confirmacion, si hace falta (no cambia el estado: puede volver a probar)
    if (p.requiereTexto && normalizarConfirmacion(confirmacion) !== normalizarConfirmacion(p.requiereTexto)) {
        return {
            ok: false,
            mensaje: 'Para aplicar esta propuesta escribí exactamente: ' + p.requiereTexto,
            propuesta: aPublica(p),
        };
    }

    // 3b. Se toma la propuesta EN LA BASE: pasa de 'pendiente' a "se esta
    //     aplicando" en una sola operacion que gana una sola vez. Asi no se
    //     aplica dos veces aunque haya dos clics, dos pestanias o dos
    //     servidores, ni despues de un reinicio a mitad de camino (queda
    //     'fallida', nunca vuelve a 'pendiente').
    if (!(await d.almacen.tomarParaAplicar(id, TOMADA_PARA_APLICAR))) {
        return { ok: false, mensaje: 'Esta propuesta ya se está aplicando o ya se aplicó.', propuesta: await releer() };
    }

    // 4. Que los viajes sigan como estaban cuando se armo
    const huella = await huellaDeViajes(d.prisma, p.viajes);
    if (huella !== p.huella) {
        const txt = 'Alguno de los viajes cambió desde que armé la propuesta (alguien lo editó o el chofer marcó algo). '
            + 'Pedímela de nuevo y la armo con los datos de ahora.';
        await d.almacen.actualizarPropuesta(id, { estado: 'vencida', resultado: txt });
        return { ok: false, mensaje: txt, propuesta: await releer() };
    }

    // 5. Que el plan siga siendo valido (por si algo se guardo mal)
    try {
        if (!p.plan.length) throw new Error('La propuesta no tiene pasos para aplicar');
        for (let i = 0; i < p.plan.length; i++) revisarPaso(p.plan[i], i + 1);
    } catch (e: any) {
        console.error('[asistente] plan inválido ' + id + ':', errorTexto(e));
        const txt = 'No se aplicó nada: la propuesta quedó mal armada. Pedímela de nuevo y la armo.';
        await d.almacen.actualizarPropuesta(id, { estado: 'fallida', resultado: txt });
        return { ok: false, mensaje: txt, propuesta: await releer() };
    }

    // 6. Los pasos, en orden. Si uno falla, se corta.
    const hechos: PasoHecho[] = [];
    const respuestas: any[] = [];
    const copias: any[] = [];
    const borrados: number[] = [];
    let fallo: { paso: number; error: string } | null = null;

    for (let i = 0; i < p.plan.length; i++) {
        const paso = p.plan[i];
        const numero = i + 1;
        if (fallo) {
            hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'sin-correr' });
            continue;
        }

        // Antes de borrar: la copia completa de cada viaje, en la Auditoria
        const aBorrar = viajesQueBorra(paso);
        if (aBorrar.length) {
            let sinCopia: string | null = null;
            for (const vid of aBorrar) {
                try {
                    const unidoDentroDe = texto(paso.ruta) === RUTA_FUSIONAR ? Number(paso.cuerpo && paso.cuerpo.principal) || null : null;
                    const copia = await copiaDelViaje(d.prisma, vid, {
                        propuesta: p.id,
                        motivo: unidoDentroDe ? 'unido' : 'borrado',
                        unidoDentroDe,
                        copiadoEn: new Date().toISOString(),
                    });
                    if (!copia) continue;   // ya no existe: el endpoint lo informa
                    const guardada = await registrarAuditoria(d.prisma, aprobador, {
                        action: 'DELETE',
                        entity: 'Trip',
                        entityId: vid,
                        entityName: 'Copia completa antes de ' + (unidoDentroDe ? 'unirlo al #' + unidoDentroDe : 'borrarlo') + ' (' + p.titulo + ')',
                        before: { respaldoParaRestaurar: copia, propuesta: p.id },
                        after: null,
                    });
                    if (!guardada) { sinCopia = 'No pude guardar la copia del viaje #' + vid + ' en la Auditoría'; break; }
                    copias.push(copia);
                } catch (e: any) {
                    sinCopia = 'No pude armar la copia del viaje #' + vid + ': ' + errorTexto(e);
                    break;
                }
            }
            if (sinCopia) {
                fallo = { paso: numero, error: sinCopia + '. Por eso no se borró nada.' };
                hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'fallo', error: fallo.error });
                continue;
            }
        }

        try {
            // Agregar una parada busca los viajes de la ruta de nuevo: si hay
            // uno que no estaba en la propuesta, no se sigue.
            if (texto(paso.ruta) === RUTA_INSERTAR) {
                const nuevos = await revisarViajesNuevosDeLaRuta(d.puente, paso, p.viajes);
                if (nuevos) {
                    fallo = { paso: numero, error: nuevos };
                    hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'fallo', error: nuevos });
                    continue;
                }
            }
            const r = await d.puente.post(paso.ruta, cuerpoParaAplicar(paso));
            const rev = revisarRespuesta(paso, r, p.viajes);
            if (rev.error) {
                fallo = { paso: numero, error: rev.error };
                hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'fallo', error: rev.error, respuesta: r });
                continue;
            }
            let aviso = rev.aviso || null;
            // Restaurar no le devuelve el GPS al viaje (al borrarlo quedo suelto): se lo pasa aca.
            if (texto(paso.ruta) === RUTA_RESTAURAR) {
                const gps = await devolverGpsRestaurados(d.puente, paso, r);
                if (gps) aviso = (aviso ? aviso + ' ' : '') + gps;
            }
            respuestas.push(r);
            for (const vid of aBorrar) if (borrados.indexOf(vid) < 0) borrados.push(vid);
            hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'listo', aviso, respuesta: r });
        } catch (e: any) {
            console.error('[asistente] paso ' + numero + ' de la propuesta ' + id + ':', errorTexto(e));
            fallo = { paso: numero, error: errorParaLaPersona(e) };
            hechos.push({ paso: numero, descripcion: paso.descripcion, estado: 'fallo', error: fallo.error });
        }
    }

    // 7. El resultado, en castellano
    const ahora = new Date();
    const listos = hechos.filter((h) => h.estado === 'listo').length;
    const lineas: string[] = [];
    if (!fallo) {
        lineas.push('Aplicada por ' + quien + ' el ' + momentoLegible(ahora) + '.');
    } else {
        lineas.push('No se terminó de aplicar (lo intentó ' + quien + ' el ' + momentoLegible(ahora) + '). '
            + 'Se aplicaron ' + listos + ' de ' + hechos.length + ' paso(s).');
    }
    for (const h of hechos) {
        let l = h.paso + '. ' + h.descripcion + ': ';
        if (h.estado === 'listo') l += 'listo.' + (h.aviso ? ' ' + h.aviso : '');
        else if (h.estado === 'fallo') l += 'FALLÓ: ' + h.error;
        else l += 'no se corrió.';
        lineas.push(l);
    }
    if (fallo && listos > 0) {
        lineas.push('Lo que ya se aplicó NO se deshizo: revisá esos viajes antes de volver a probar.');
    }
    if (copias.length) {
        const ids = copias.map((c) => '#' + (c && c.trip ? c.trip.id : '?')).join(' ');
        lineas.push('Antes de borrar se guardó la copia completa de ' + ids + ' en la Auditoría. '
            + 'Para volver atrás, pedime "restaurá el ' + ids + '".');
    }
    // La copia en si queda solo en la Auditoria (de ahi la lee la restauracion).
    const resultado = lineas.join('\n');

    const estado: EstadoPropuesta = fallo ? 'fallida' : 'aplicada';
    let guardado = true;
    try {
        await d.almacen.actualizarPropuesta(id, {
            estado,
            resultado,
            aplicadaPor: quien,
            aplicadaEn: ahora.toISOString(),
        });
    } catch (e: any) {
        // Queda como se tomo al empezar ('fallida', "se estaba aplicando"):
        // nunca vuelve a 'pendiente', asi que no se puede aplicar de nuevo.
        guardado = false;
        console.error('[asistente] no se pudo guardar como quedo la propuesta ' + id + ':', errorTexto(e));
    }

    // 8. La Auditoria: un renglon por viaje tocado y uno de la propuesta entera
    const accionGeneral: 'CREATE' | 'UPDATE' | 'DELETE' = borrados.length ? 'DELETE'
        : (p.plan.some((x) => viajesQueRestaura(x).length > 0) || viajesCreados(respuestas).length) ? 'CREATE'
            : 'UPDATE';
    if (!fallo) {
        const porViaje = new Map<number, { antes: Record<string, any>; despues: Record<string, any> }>();
        for (const c of p.cambios) {
            if (c.viaje === null || c.viaje === undefined) continue;
            if (!porViaje.has(c.viaje)) porViaje.set(c.viaje, { antes: {}, despues: {} });
            const g = porViaje.get(c.viaje)!;
            const campo = c.parada ? c.campo + ' (' + c.parada + ')' : c.campo;
            g.antes[campo] = c.antes;
            g.despues[campo] = c.despues;
        }
        const restaurados: number[] = [];
        for (const x of p.plan) for (const vid of viajesQueRestaura(x)) restaurados.push(vid);
        for (const vid of Array.from(porViaje.keys())) {
            if (borrados.indexOf(vid) >= 0) continue;   // ya quedo la copia completa
            const g = porViaje.get(vid)!;
            await registrarAuditoria(d.prisma, aprobador, {
                action: restaurados.indexOf(vid) >= 0 ? 'CREATE' : 'UPDATE',
                entity: 'Trip',
                entityId: vid,
                entityName: p.titulo,
                before: { propuesta: p.id, cambios: g.antes },
                after: { propuesta: p.id, cambios: g.despues },
            });
        }
        const sinViaje = p.cambios.filter((c) => c.viaje === null || c.viaje === undefined);
        for (const vid of viajesCreados(respuestas)) {
            await registrarAuditoria(d.prisma, aprobador, {
                action: 'CREATE',
                entity: 'Trip',
                entityId: vid,
                entityName: p.titulo,
                before: null,
                after: { propuesta: p.id, cambios: sinViaje.map((c) => ({ campo: c.campo, valor: c.despues })) },
            });
        }
    }
    await registrarAuditoria(d.prisma, aprobador, {
        action: accionGeneral,
        entity: 'Asistente',
        entityId: p.id,
        entityName: (fallo ? 'FALLIDA: ' : '') + p.titulo,
        before: { titulo: p.titulo, resumen: p.resumen, viajes: p.viajes, efectoPlata: p.efectoPlata, cambios: p.cambios },
        after: {
            estado,
            pasos: hechos.map((h) => ({ paso: h.paso, descripcion: h.descripcion, estado: h.estado, aviso: h.aviso || null, error: h.error || null })),
            copias: copias.map((c) => c && c.trip ? c.trip.id : null),
        },
    });

    const propuesta = await releer();
    const detalle = recortar({
        pasos: hechos.map((h) => ({
            paso: h.paso, descripcion: h.descripcion, estado: h.estado,
            aviso: h.aviso || null, error: h.error || null, respuesta: h.respuesta === undefined ? null : h.respuesta,
        })),
        copiasGuardadas: copias.map((c) => c && c.trip ? c.trip.id : null),
        guardado,
    }, 30000);

    if (!fallo) {
        const avisos = hechos.filter((h) => h.aviso).map((h) => h.aviso).join(' ');
        return { ok: true, mensaje: 'Listo: se aplicó "' + p.titulo + '".' + (avisos ? ' ' + avisos : ''), propuesta, detalle };
    }
    const anterior = listos > 0 ? ' Los pasos anteriores SÍ se aplicaron.' : ' No se cambió nada.';
    return {
        ok: false,
        mensaje: 'No se pudo aplicar: ' + (hechos.length > 1
            ? 'falló el paso ' + fallo.paso + ' (' + fallo.error.replace(/\.+$/, '') + ').'
            : fallo.error.replace(/\.+$/, '') + '.') + anterior,
        propuesta,
        detalle,
    };
}

// ─────────────────────────────── Descartar ───────────────────────────────

export async function descartarPropuesta(
    d: { almacen: AlmacenAsistente },
    id: string,
    usuario: UsuarioAsistente,
): Promise<PropuestaPublica | null> {
    const pid = texto(id);
    if (!pid) return null;
    if (enCurso.has(pid)) {
        // Se esta aplicando ahora mismo: no se toca.
        const q = await d.almacen.obtenerPropuesta(pid);
        return q ? aPublica(q) : null;
    }
    const p = await d.almacen.obtenerPropuesta(pid);
    if (!p) return null;
    if (p.estado !== 'pendiente') return aPublica(p);
    const quien = texto(usuario && usuario.nombre) || 'Sin nombre';
    await d.almacen.actualizarPropuesta(pid, {
        estado: 'descartada',
        resultado: 'Descartada por ' + quien + ' el ' + momentoLegible(new Date()) + '. No se cambió nada.',
    });
    const q = await d.almacen.obtenerPropuesta(pid);
    return q ? aPublica(q) : null;
}
