/* ============================================================================
 * ASISTENTE IA DE VIAJES: HERRAMIENTAS DE PAGOS Y TARIFAS
 * ============================================================================
 * Agente 09. Cuatro herramientas, TODAS de solo lectura:
 *
 *   control_tesoreria      lo que paga Tesoreria (su planilla de SharePoint)
 *                          contra lo que tiene el sistema, viaje por viaje.
 *   tarifa_del_dia         la tarifa de un chofer tercerizado en un dia: que
 *                          viaje la tiene que llevar, cual la lleva y si los
 *                          valores cargados cumplen la regla.
 *   tarifas_del_proveedor  la tabla de tarifas de un mes (o de un proveedor),
 *                          y quien se quedo sin tarifa.
 *   resumen_de_pagos       lo mismo que muestra la Planilla de Pagos: por
 *                          proveedor, unidad y chofer, pagado y pendiente.
 *
 * Que se reviso en el codigo antes de usar cada cosa:
 *  - GET /api/v1/pagos/control-tesoreria: solo lee (baja la planilla de
 *    SharePoint, la guarda 5 minutos en memoria y la cruza con los viajes en
 *    conciliacionPagos.ts). Acepta la clave de servicio. Se usa tal cual.
 *  - POST /api/admin/tarifa-del-dia: con dryRun:true no escribe nada (no
 *    tilda "Paga aparte" y recalcularTarifaDelDia corre con aplicar:false, sin
 *    update, sin aviso a las pantallas y sin auditoria). Se usa SOLO asi, para
 *    que el propio sistema diga que cambiaria si se recalcula ese dia.
 *  - La tabla de tarifas vive en AppSettings (clave 'tarifas_proveedor'). Se
 *    lee con ctx.prisma.appSettings.findUnique: GET /api/v1/tarifas pide la
 *    sesion de la persona y devuelve lo mismo.
 *  - La Planilla de Pagos no tiene endpoint propio: la pantalla agarra los
 *    viajes del mes y los agrupa en el navegador. Aca se hace la misma cuenta
 *    con ctx.prisma.trip.findMany (tercerizados con valor > 0, por proveedor,
 *    unidad y chofer + reparto; pagado = paymentStatus 'PAID').
 *
 * La regla de la tarifa del dia es la de recalcularTarifaDelDia (index.ts):
 * por chofer (nombre en mayusculas, tal cual esta escrito) y por dia de Buenos
 * Aires, el primer viaje tercerizado que no es "Paga aparte" (por hora de
 * arranque, y si empatan por numero) lleva la tarifa; los demas van en $0. Un
 * valor escrito a mano en el primero o en uno "Paga aparte" se respeta.
 *
 * Ojo: el proyecto compila con target es2016. Aca no se usa padStart,
 * Object.entries, Object.values ni flatMap.
 * ========================================================================= */

import type { ContextoAsistente, Herramienta, ResultadoHerramienta } from '../tipos';
import { recortar, aHorasMinutos, fechaCorta, idsDeTexto, plata } from '../util';
import { diaBuenosAires, mismoNombrePersona } from '../../guardasDeViaje';
import { tarifaDelMes, distanciaDeEdicion } from '../../auditoriaDeViajes';
import { costoTercerizadoPorHoras, pagaAparte as diceQuePagaAparte } from '../../costoTercerizado';
import { ORDEN_TIPOS, TITULO_TIPO } from '../../conciliacionPagos';
import type { TipoDiferencia } from '../../conciliacionPagos';
import { unidadesDeTexto } from '../../unidadesDelViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

const ZONA = 'America/Argentina/Buenos_Aires';
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
    'septiembre', 'octubre', 'noviembre', 'diciembre'];
const LIMITE_DEFECTO = 50;
const LIMITE_MAXIMO = 300;
/** Rango maximo para la Planilla de Pagos y el control con Tesoreria. */
const MAXIMO_DIAS = 370;
/** Donde guarda el sistema la tabla de tarifas. */
const CLAVE_TARIFAS = 'tarifas_proveedor';

type TablaDeTarifas = Record<string, Record<string, number>>;

// ─────────────────────────────── Ayudas ───────────────────────────────

const dos = (n: number) => (n < 10 ? '0' : '') + n;

function mensajeDe(e: any): string {
    return String((e && e.message) || e || 'error desconocido');
}

/** Pesos enteros. */
const pesos = (v: any) => Math.round(Number(v) || 0);

/** Mayusculas, sin acentos ni signos: "Suárez, M." -> "SUAREZ M". */
function limpio(v: any): string {
    return String(v === null || v === undefined ? '' : v)
        .toUpperCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim();
}

/** Todas las palabras de lo buscado estan en el texto (en cualquier orden). */
function contienePalabras(texto: any, buscado: any): boolean {
    const b = limpio(buscado);
    if (!b) return true;
    const t = limpio(texto);
    if (!t) return false;
    return b.split(' ').every((p) => t.indexOf(p) >= 0);
}

/** El nombre coincide: misma persona (aunque este escrito distinto) o
 *  contiene todas las palabras buscadas ("salina" encuentra "CLAUDIO SALINA"). */
function coincideNombre(nombre: any, buscado: any): boolean {
    if (!limpio(buscado)) return true;
    return mismoNombrePersona(nombre, buscado) || contienePalabras(nombre, buscado);
}

function leerLimite(v: any): number {
    const n = Math.floor(Number(v));
    if (!isFinite(n) || n <= 0) return LIMITE_DEFECTO;
    return Math.min(n, LIMITE_MAXIMO);
}

function leerSaltear(v: any): number {
    const n = Math.floor(Number(v));
    return isFinite(n) && n > 0 ? n : 0;
}

/** Saca los campos vacios (null, undefined, '', false), para que el resultado sea corto. */
function sinVacios(o: Record<string, any>): Record<string, any> {
    const salida: Record<string, any> = {};
    for (const k of Object.keys(o)) {
        const v = o[k];
        if (v !== null && v !== undefined && v !== '' && v !== false) salida[k] = v;
    }
    return salida;
}

function aMs(v: Date | string | null | undefined): number | null {
    if (!v) return null;
    const n = (v instanceof Date ? v : new Date(v)).getTime();
    return isFinite(n) ? n : null;
}

/** HH:MM en Buenos Aires. */
function horaBA(v: Date | string | null | undefined): string | null {
    const ms = aMs(v);
    if (ms === null) return null;
    return new Date(ms).toLocaleTimeString('en-GB', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', hour12: false })
        .replace(/^24/, '00');
}

/** YYYY-MM-DD HH:MM en Buenos Aires. */
function fechaHoraBA(v: Date | string | null | undefined): string | null {
    const ms = aMs(v);
    if (ms === null) return null;
    return diaBuenosAires(new Date(ms)) + ' ' + horaBA(new Date(ms));
}

/** Una fecha AAAA-MM-DD que existe de verdad (2026-02-30 no). */
function esFecha(v: any): boolean {
    if (typeof v !== 'string') return false;
    const t = v.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
    const d = new Date(t + 'T12:00:00.000Z');
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

/** Lee una fecha: "2026-11-24", "24/11/2026", "24/11" (anio de hoy). null si no se entiende. */
function leerFecha(v: any, hoy: string): string | null {
    if (v === null || v === undefined) return null;
    const t = String(v).trim();
    if (esFecha(t)) return t;
    const m = /^(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?$/.exec(t);
    if (!m) return null;
    let anio = m[3] ? Number(m[3]) : Number(hoy.slice(0, 4));
    if (anio < 100) anio += 2000;
    const f = anio + '-' + dos(Number(m[2])) + '-' + dos(Number(m[1]));
    return esFecha(f) ? f : null;
}

/** El dia siguiente, AAAA-MM-DD. */
function diaSiguiente(fecha: string): string {
    return new Date(new Date(fecha + 'T12:00:00.000Z').getTime() + 24 * 3600000).toISOString().slice(0, 10);
}

/** Cuantos dias hay entre dos fechas (desde y hasta incluidos). */
function diasEntre(desde: string, hasta: string): number {
    return Math.round((new Date(hasta + 'T12:00:00.000Z').getTime() - new Date(desde + 'T12:00:00.000Z').getTime()) / 86400000) + 1;
}

function ultimoDiaDelMes(anio: number, mes: number): number {
    return new Date(Date.UTC(anio, mes, 0)).getUTCDate();
}

function nombreDelMes(clave: string): string {
    const anio = Number(clave.slice(0, 4));
    const mes = Number(clave.slice(5, 7));
    return (MESES[mes - 1] || clave) + ' ' + anio;
}

/** El mes que pidio el modelo, como "AAAA-MM". Acepta mes 11, "11", "2026-11",
 *  "noviembre", "noviembre 2026" y anio aparte. Sin mes: null. Sin anio: el
 *  mas reciente (en enero, "diciembre" es el del anio pasado).
 *  Devuelve { error } si no se entiende. */
function leerMes(mesCrudo: any, anioCrudo: any, hoy: string): string | null | { error: string } {
    const anioHoy = Number(hoy.slice(0, 4));
    const mesHoy = Number(hoy.slice(5, 7));
    let anio: number | null = null;
    let mes: number | null = null;
    if (typeof mesCrudo === 'number' && isFinite(mesCrudo)) {
        mes = Math.floor(mesCrudo);
    } else if (typeof mesCrudo === 'string' && mesCrudo.trim()) {
        const t = mesCrudo.trim();
        const conAnio = /^(\d{4})-(\d{1,2})$/.exec(t);
        if (conAnio) {
            anio = Number(conAnio[1]);
            mes = Number(conAnio[2]);
        } else if (/^\d{1,2}$/.test(t)) {
            mes = Number(t);
        } else {
            for (const p of limpio(t).toLowerCase().split(' ')) {
                const i = p === 'setiembre' ? 8 : MESES.indexOf(p);
                if (i >= 0) mes = i + 1;
                if (/^\d{4}$/.test(p)) anio = Number(p);
            }
            if (mes === null) return { error: `No entiendo el mes "${t}". Pasalo como numero (1 a 12) o como AAAA-MM.` };
        }
    }
    if (mes === null) return null;
    if (!(mes >= 1 && mes <= 12)) return { error: 'El mes tiene que ser de 1 a 12.' };
    const a = Math.floor(Number(anioCrudo));
    if (anio === null && isFinite(a) && a >= 2000 && a <= 2100) anio = a;
    if (anio === null) anio = mes > mesHoy ? anioHoy - 1 : anioHoy;
    return anio + '-' + dos(mes);
}

/** Desde y hasta de lo que mando el modelo: fechas sueltas, o un mes entero.
 *  Sin nada: `porDefecto` (el mes actual entero, o null para dejar que decida
 *  el endpoint). */
function leerRango(input: any, hoy: string, porDefecto: 'mes' | null):
    { desde: string | null; hasta: string | null } | { error: string } {
    const i = input || {};
    let desde: string | null = null;
    let hasta: string | null = null;
    if (i.desde !== undefined && i.desde !== null && i.desde !== '') {
        desde = leerFecha(i.desde, hoy);
        if (!desde) return { error: `No entiendo la fecha desde "${i.desde}". Pasala como AAAA-MM-DD.` };
    }
    if (i.hasta !== undefined && i.hasta !== null && i.hasta !== '') {
        hasta = leerFecha(i.hasta, hoy);
        if (!hasta) return { error: `No entiendo la fecha hasta "${i.hasta}". Pasala como AAAA-MM-DD.` };
    }
    if (!desde && !hasta) {
        const mes = leerMes(i.mes, i.anio, hoy);
        if (mes && typeof mes === 'object') return mes;
        const clave = (mes as string | null) || (porDefecto === 'mes' ? hoy.slice(0, 7) : null);
        if (clave) {
            const anio = Number(clave.slice(0, 4));
            const m = Number(clave.slice(5, 7));
            desde = clave + '-01';
            hasta = clave + '-' + dos(ultimoDiaDelMes(anio, m));
        }
    }
    if (desde && !hasta) hasta = porDefecto === 'mes' ? (desde.slice(0, 7) === hoy.slice(0, 7) ? hoy : desde) : null;
    if (!desde && hasta) desde = hasta.slice(0, 8) + '01';
    if (desde && hasta) {
        if (desde > hasta) return { error: `La fecha desde (${desde}) es posterior a hasta (${hasta}).` };
        if (diasEntre(desde, hasta) > MAXIMO_DIAS) return { error: `El rango es muy largo (mas de ${MAXIMO_DIAS} dias). Pedilo por partes.` };
    }
    return { desde, hasta };
}

/** Corre la herramienta y convierte cualquier error en { ok:false } con un
 *  texto claro, para que el modelo lo pueda explicar. */
function envolver(fn: (input: any, ctx: ContextoAsistente) => Promise<ResultadoHerramienta>) {
    return async (input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> => {
        try {
            return await fn(input || {}, ctx);
        } catch (e: any) {
            return { ok: false, error: mensajeDe(e) };
        }
    };
}

/** La tabla de tarifas: { "2026-11": { "JAVIER GAREIS": 290000 }, ... }. */
async function leerTablaDeTarifas(ctx: ContextoAsistente): Promise<TablaDeTarifas> {
    const fila = await ctx.prisma.appSettings.findUnique({ where: { key: CLAVE_TARIFAS } });
    if (!fila) return {};
    try {
        const t = JSON.parse(fila.value);
        return t && typeof t === 'object' ? t : {};
    } catch (_) {
        return {};
    }
}

/** Mes de Buenos Aires de un viaje ("2026-11"), igual que mesDeLaFecha de index.ts. */
function mesDelViaje(fecha: Date | string): string {
    return diaBuenosAires(fecha).slice(0, 7);
}

const esTercerizado = (t: any) => String(t && t.contractType || '').trim().toLowerCase() === 'tercerizado';

/** El viaje cobra aparte: la casilla, o "paga aparte" escrito (igual que viajePagaAparte de index.ts). */
function pagaAparteDe(t: any): boolean {
    return t.pagaAparte === true || diceQuePagaAparte(String(t.observations || '') + ' ' + String(t.notes || ''));
}

/** La clave con que el sistema junta los viajes de un chofer para la tarifa
 *  del dia: el nombre en mayusculas, tal cual (recalcularTarifaDelDia). */
const claveChofer = (v: any) => String(v || '').trim().toUpperCase();

// ═══════════════════════════ control_tesoreria ═══════════════════════════

const TIPOS_DIFERENCIA = ORDEN_TIPOS.slice();

async function ejecutarControlTesoreria(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const rango = leerRango(input, ctx.hoy, null);
    if ('error' in rango) return { ok: false, error: rango.error };
    const limite = leerLimite(input.limite);
    const saltear = leerSaltear(input.saltear);

    // Que tipos de diferencia mostrar
    const tipoPedido = String(input.tipo || 'todas').trim();
    let tipos: string[];
    if (tipoPedido === 'todas') tipos = TIPOS_DIFERENCIA;
    else if (tipoPedido === 'con_plata') tipos = TIPOS_DIFERENCIA.filter((t) => t !== 'otro_chofer');
    else if (TIPOS_DIFERENCIA.indexOf(tipoPedido as TipoDiferencia) >= 0) tipos = [tipoPedido];
    else return { ok: false, error: `Tipo "${tipoPedido}" desconocido. Vale: todas, con_plata, ${TIPOS_DIFERENCIA.join(', ')}.` };

    const viajesPedidos = idsDeTexto(input.viajes);
    const fechaPedida = input.fecha ? leerFecha(input.fecha, ctx.hoy) : null;
    if (input.fecha && !fechaPedida) return { ok: false, error: `No entiendo la fecha "${input.fecha}". Pasala como AAAA-MM-DD.` };
    const query: Record<string, string> = {};
    if (rango.desde) query.desde = rango.desde;
    if (rango.hasta) query.hasta = rango.hasta;
    if (input.refrescar === true) query.refrescar = '1';

    ctx.avisar('Leyendo la planilla de Tesorería en SharePoint');
    const d = await ctx.puente.get('/api/v1/pagos/control-tesoreria', query);
    if (!d || typeof d !== 'object') return { ok: false, error: 'El control con Tesorería no devolvió nada.' };

    const pl = d.planilla || {};
    const fuente = sinVacios({
        planilla: pl.nombre || null,
        guardadaEl: fechaHoraBA(pl.modificado),
        tieneCargadoDesde: pl.desde || null,
        tieneCargadoHasta: pl.hasta || null,
        leidaEl: fechaHoraBA(pl.leida),
        enlace: pl.url || null,
    });
    const titulos: Record<string, string> = d.titulos || TITULO_TIPO;
    const pedido = d.pedido || { desde: rango.desde, hasta: rango.hasta };

    if (d.sinDatos) {
        return {
            ok: true,
            datos: {
                fuente,
                pedido,
                sinDatos: true,
                nota: `La planilla de Tesorería todavía no tiene esas fechas: tiene cargado hasta el ${pl.hasta || '?'}. ` +
                    'Después del último día cargado no hay con qué comparar.',
            },
        };
    }

    const notas: string[] = [];
    if (d.hasta && pedido.hasta && d.hasta < pedido.hasta) {
        notas.push(`Se compara del ${d.desde} al ${d.hasta}: la planilla de Tesorería todavía no tiene los días siguientes.`);
    }
    notas.push('Diferencia = sistema menos planilla. Negativa: Tesorería paga más de lo que dice el sistema; positiva: el sistema tiene plata que Tesorería no paga.');
    if (input.refrescar !== true) notas.push('La planilla se relee de SharePoint cada 5 minutos como mucho; refrescar=true la vuelve a bajar ya.');

    const t = d.totales || {};
    const dif = pesos(t.diferencia);
    const totales = {
        tesoreriaPaga: pesos(t.planilla),
        sistemaTiene: pesos(t.sistema),
        diferencia: dif,
        filasPlanilla: Number(t.filasPlanilla) || 0,
        viajesConValor: Number(t.viajesSistema) || 0,
        enCriollo: dif === 0 ? 'Coinciden' : (dif < 0 ? 'Al sistema le faltan ' + plata(-dif) : 'El sistema tiene ' + plata(dif) + ' de más'),
    };

    const conteoCrudo = d.conteo || {};
    const conteo = ORDEN_TIPOS
        .filter((k) => Number(conteoCrudo[k]) > 0)
        .map((k) => ({ tipo: k, queEs: titulos[k] || k, cantidad: Number(conteoCrudo[k]) }));

    // Las diferencias, con los filtros
    const todas: any[] = Array.isArray(d.diferencias) ? d.diferencias : [];
    const filtradas = todas.filter((x: any) => {
        if (tipos.indexOf(x.tipo) < 0) return false;
        const vs: any[] = (x.sistema && Array.isArray(x.sistema.viajes)) ? x.sistema.viajes : [];
        if (viajesPedidos.length && !vs.some((v) => viajesPedidos.indexOf(Number(v.id)) >= 0)) return false;
        if (input.chofer) {
            const enPlanilla = x.planilla && coincideNombre(x.planilla.chofer, input.chofer);
            const enSistema = vs.some((v) => coincideNombre(v.chofer, input.chofer));
            if (!enPlanilla && !enSistema) return false;
        }
        if (input.proveedor) {
            const enPlanilla = x.planilla && coincideNombre(x.planilla.proveedor, input.proveedor);
            const enSistema = vs.some((v) => coincideNombre(v.proveedor, input.proveedor));
            if (!enPlanilla && !enSistema) return false;
        }
        if (fechaPedida && x.fecha !== fechaPedida) return false;
        return true;
    });
    const pagina = filtradas.slice(saltear, saltear + limite);
    const diferencias = pagina.map((x: any) => {
        const vs: any[] = (x.sistema && Array.isArray(x.sistema.viajes)) ? x.sistema.viajes : [];
        return sinVacios({
            tipo: x.tipo,
            queEs: titulos[x.tipo] || x.tipo,
            fecha: x.fecha,
            reparto: x.reparto || null,
            tesoreria: x.planilla ? sinVacios({
                chofer: x.planilla.chofer,
                proveedor: x.planilla.proveedor,
                detalle: x.planilla.detalle,
                valor: pesos(x.planilla.valor),
                filasDelExcel: Array.isArray(x.planilla.filas) ? x.planilla.filas.slice(0, 6) : null,
            }) : null,
            sistema: vs.length ? vs.map((v) => sinVacios({
                viaje: Number(v.id),
                chofer: v.chofer,
                proveedor: v.proveedor,
                reparto: v.reparto,
                contrato: v.contrato,
                valor: pesos(v.valor),
            })) : null,
            valorPlanilla: x.planilla ? pesos(x.planilla.valor) : 0,
            valorSistema: x.sistema ? pesos(x.sistema.valor) : 0,
            diferencia: pesos(x.diferencia),
            quePasa: x.queHacer || null,
        });
    });

    // Por proveedor y por dia: solo donde no coincide (lo demas se cuenta)
    const porProveedorCrudo: any[] = Array.isArray(d.porProveedor) ? d.porProveedor : [];
    const conDiferencia = porProveedorCrudo.filter((g) => pesos(g.diferencia) !== 0);
    const porProveedor = conDiferencia.slice(0, 40).map((g) => ({
        proveedor: g.proveedor,
        tesoreria: pesos(g.planilla),
        sistema: pesos(g.sistema),
        diferencia: pesos(g.diferencia),
        filasPlanilla: Number(g.filasPlanilla) || 0,
        viajesConValor: Number(g.viajesSistema) || 0,
    }));
    const porDiaCrudo: any[] = Array.isArray(d.porDia) ? d.porDia : [];
    const diasConDiferencia = porDiaCrudo
        .filter((x) => pesos(x.diferencia) !== 0)
        .map((x) => ({ fecha: x.fecha, tesoreria: pesos(x.planilla), sistema: pesos(x.sistema), diferencia: pesos(x.diferencia) }));

    const siguiente = saltear + pagina.length < filtradas.length ? saltear + pagina.length : null;
    if (siguiente !== null) notas.push(`Hay mas diferencias: pedi con saltear=${siguiente}, o filtra por tipo, chofer, proveedor, fecha o viajes.`);

    return {
        ok: true,
        datos: recortar({
            fuente,
            pedido,
            rangoComparado: { desde: d.desde, hasta: d.hasta },
            totales,
            conteo,
            porProveedor: {
                conDiferencia: porProveedor,
                coinciden: porProveedorCrudo.length - conDiferencia.length,
            },
            diasConDiferencia,
            diferencias,
            pagina: sinVacios({ mostradas: pagina.length, total: filtradas.length, deTodasLasDiferencias: todas.length, siguiente }),
            nota: notas.join(' '),
        }),
    };
}

// ═══════════════════════════ tarifa_del_dia ═══════════════════════════

/** Lo que se lee de cada viaje para la tarifa del dia. */
const SELECT_VIAJE_TARIFA = {
    id: true, date: true, driver: true, provider: true, contractType: true, value: true,
    pagaAparte: true, observations: true, notes: true, exitTime: true, returnTime: true,
    startedAt: true, completedAt: true, reparto: true, tripType: true, businessUnit: true,
    status: true, paymentStatus: true,
    linkedRoute: { select: { actualStartTime: true, actualEndTime: true } },
} as const;

/** La hora de arranque con que el sistema ordena los viajes del dia. */
function arranqueDe(t: any): number {
    const ms = aMs((t.linkedRoute && t.linkedRoute.actualStartTime) || t.exitTime);
    return ms === null ? Infinity : ms;
}

/** Las horas del viaje como las cuenta el exportable (reporteTorre). */
function horasDe(t: any): number {
    const ini = aMs((t.linkedRoute && t.linkedRoute.actualStartTime) || t.startedAt);
    const fin = aMs((t.linkedRoute && t.linkedRoute.actualEndTime) || t.completedAt);
    if (ini === null || fin === null || fin <= ini) return 0;
    return (fin - ini) / 3600000;
}

/** Analiza los viajes de UN chofer (mismo nombre en mayusculas) en UN dia. */
function analizarChofer(nombre: string, delChofer: any[], tabla: TablaDeTarifas, fecha: string) {
    const terc = delChofer.filter(esTercerizado);
    const otros = delChofer.filter((t) => !esTercerizado(t));
    const ordenados = terc.slice().sort((a, b) => arranqueDe(a) - arranqueDe(b) || a.id - b.id);
    const candidatos = ordenados.filter((t) => !pagaAparteDe(t));
    const primero = candidatos.length ? candidatos[0].id : null;

    // Lo que muestra la columna Costo del Excel cuando hay dos o mas viajes
    const costoExcel = costoTercerizadoPorHoras(ordenados.map((t) => ({
        id: t.id,
        fecha: t.date,
        chofer: t.driver,
        tercerizado: true,
        valor: Number(t.value) || 0,
        horas: horasDe(t),
        texto: String(t.observations || '') + ' ' + String(t.notes || ''),
        pagaAparte: t.pagaAparte,
    })));

    const avisos: string[] = [];
    let cargado = 0;
    let corresponde = 0;
    const viajes = ordenados.map((t) => {
        const valor = pesos(t.value);
        const mes = mesDelViaje(t.date);
        const tar = tarifaDelMes(tabla, t.provider, mes);
        const tarifa = tar ? pesos(tar.valor) : null;
        const pa = pagaAparteDe(t);
        let debe: number;
        let porQue: string;
        let aviso: string | null = null;
        if (!String(t.provider || '').trim()) aviso = 'Tercerizado sin proveedor: no se le puede buscar la tarifa.';
        if (t.id === primero || pa) {
            const quien = t.id === primero ? 'Primer viaje del día' : 'Paga aparte';
            if (valor > 0) {
                debe = valor;
                porQue = t.id === primero ? 'Primer viaje del día: lleva la tarifa del día.' : 'Paga aparte: cobra su propio valor, aparte de la tarifa del día.';
                if (t.id === primero && tarifa !== null && valor !== tarifa) {
                    aviso = `Tiene ${plata(valor)} escrito a mano y la tabla de ${nombreDelMes(mes)} dice ${plata(tarifa)}: el sistema respeta lo escrito. Revisar si es a propósito.`;
                }
            } else if (tarifa !== null) {
                debe = tarifa;
                porQue = `${quien} y está en $0: le corresponde la tarifa (${plata(tarifa)}). El sistema se la pone la próxima vez que recalcule ese día.`;
            } else {
                debe = 0;
                porQue = `${quien}, pero ${String(t.provider || '').trim() ? 'el proveedor ' + t.provider + ' no tiene' : 'no hay'} tarifa en la tabla de ${nombreDelMes(mes)}: queda en $0 hasta que se cargue.`;
                if (!aviso) aviso = 'Sin tarifa en la tabla del mes.';
            }
        } else {
            debe = 0;
            porQue = 'No es el primer viaje del día de este chofer y no es "Paga aparte": va en $0 (la tarifa es por día).';
            if (valor > 0) aviso = `Cobra ${plata(valor)} de nuevo: es otro viaje del mismo día sin "Paga aparte".`;
        }
        if (pa && t.pagaAparte !== true && !aviso) {
            aviso = 'La casilla "Paga aparte" no está tildada, pero las observaciones o notas dicen "paga aparte" (o "paga también"): el sistema lo toma como Paga aparte igual.';
        }
        cargado += valor;
        corresponde += debe;
        const repartido = costoExcel.get(t.id);
        return sinVacios({
            viaje: t.id,
            reparto: t.reparto || t.tripType || null,
            unidad: t.businessUnit || null,
            proveedor: t.provider || null,
            arranque: horaBA((t.linkedRoute && t.linkedRoute.actualStartTime) || t.exitTime),
            horas: horasDe(t) > 0 ? aHorasMinutos(Math.round(horasDe(t) * 60)) : null,
            pagaAparte: t.pagaAparte === true,
            pagaAparteEscritoEnNotas: t.pagaAparte !== true && pa,
            valorCargado: valor,
            valorQueCorresponde: debe,
            tarifaDeLaTabla: tarifa,
            estaBien: valor === debe ? 'si' : 'no',
            porQue,
            aviso,
            costoEnElExcel: repartido !== undefined ? pesos(repartido) : null,
            pagado: String(t.paymentStatus || '').toUpperCase() === 'PAID',
        });
    });

    const laLleva = ordenados.filter((t) => !pagaAparteDe(t) && pesos(t.value) > 0).map((t) => t.id);
    if (!laLleva.length && primero !== null) {
        const t0 = ordenados.filter((t) => t.id === primero)[0];
        if (tarifaDelMes(tabla, t0.provider, mesDelViaje(t0.date))) avisos.push(`Ningún viaje lleva la tarifa del día: le corresponde al #${primero}.`);
    }
    if (laLleva.length > 1) avisos.push(`La tarifa del día está cobrada ${laLleva.length} veces (#${laLleva.join(', #')}): tendría que estar en uno solo.`);
    else if (primero !== null && laLleva.length === 1 && laLleva[0] !== primero) {
        avisos.push(`La tarifa la lleva el #${laLleva[0]}, pero por hora de arranque le toca al #${primero}. La plata del día es la misma; cambia en qué viaje queda.`);
    }
    if (ordenados.some((t) => arranqueDe(t) === Infinity) && ordenados.length > 1) {
        avisos.push('Hay viajes sin hora de arranque: para elegir el primero del día van al final.');
    }
    if (costoExcel.size) {
        avisos.push('costoEnElExcel: la columna Costo del exportable reparte la plata del día entre los viajes según sus horas (para el costo por unidad). Lo que se paga es valorCargado.');
    }
    for (const t of otros) {
        if (pesos(t.value) > 0) {
            avisos.push(`El #${t.id} figura como ${t.contractType || 'sin contrato'} y tiene ${plata(t.value)}: la tarifa del día es solo para tercerizados; revisar el contrato.`);
        }
    }

    const primerViaje = primero !== null ? ordenados.filter((t) => t.id === primero)[0] : null;
    const tarPrimero = primerViaje ? tarifaDelMes(tabla, primerViaje.provider, mesDelViaje(primerViaje.date)) : null;
    return sinVacios({
        chofer: nombre,
        fecha,
        tercerizados: ordenados.length,
        tarifaDelDia: tarPrimero ? { valor: pesos(tarPrimero.valor), proveedor: primerViaje.provider, comoFiguraEnLaTabla: tarPrimero.nombre } : null,
        laDeberiaLlevar: primero,
        laLlevaHoy: laLleva.length ? laLleva : null,
        cumpleLaRegla: viajes.every((v: any) => v.estaBien === 'si') ? 'si' : 'no',
        totalCargado: cargado,
        totalQueCorresponde: corresponde,
        diferencia: cargado - corresponde,
        viajes,
        otrosViajesDelDia: otros.length ? otros.map((t) => sinVacios({
            viaje: t.id,
            contrato: t.contractType || '(sin contrato)',
            reparto: t.reparto || t.tripType || null,
            valor: pesos(t.value),
        })) : null,
        avisos: avisos.length ? avisos : null,
    });
}

async function ejecutarTarifaDelDia(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const ids = idsDeTexto(input.viaje);
    const notas: string[] = [];
    if (ids.length > 1) notas.push(`Se miró solo el #${ids[0]}; para los otros, pedilos de a uno.`);
    let fecha: string | null = null;
    let viajePedido: any = null;
    let buscado = String(input.chofer || '').trim();

    if (ids.length) {
        viajePedido = await ctx.prisma.trip.findUnique({ where: { id: ids[0] }, select: SELECT_VIAJE_TARIFA });
        if (!viajePedido) return { ok: false, error: `No existe el viaje #${ids[0]} (puede estar borrado).` };
        fecha = diaBuenosAires(viajePedido.date);
        const pedida = leerFecha(input.fecha, ctx.hoy);
        if (pedida && pedida !== fecha) notas.push(`El #${viajePedido.id} es del ${fecha}, no del ${pedida}: se usó la fecha del viaje.`);
        if (!String(viajePedido.driver || '').trim()) {
            return {
                ok: true,
                datos: {
                    viaje: viajePedido.id,
                    fecha,
                    nota: 'El viaje no tiene chofer: el sistema no le puede calcular la tarifa del día (la tarifa se arma por chofer y por día). Primero hay que cargarle el chofer.',
                },
            };
        }
        if (!esTercerizado(viajePedido)) {
            notas.push(`El #${viajePedido.id} es ${viajePedido.contractType || 'sin contrato'}: la tarifa del día es solo para tercerizados.`);
        }
    } else {
        if (!buscado) return { ok: false, error: 'Pasame el número de viaje, o el chofer y la fecha.' };
        fecha = leerFecha(input.fecha, ctx.hoy);
        if (input.fecha && !fecha) return { ok: false, error: `No entiendo la fecha "${input.fecha}". Pasala como AAAA-MM-DD.` };
        if (!fecha) {
            fecha = ctx.hoy;
            notas.push('No vino la fecha: se usó hoy.');
        }
    }

    // Los viajes de ese dia (en Buenos Aires), con margen, como recalcularTarifaDelDia
    const centro = new Date(fecha + 'T15:00:00.000Z').getTime();
    const cercanos = await ctx.prisma.trip.findMany({
        where: { date: { gte: new Date(centro - 36 * 3600000), lte: new Date(centro + 36 * 3600000) } },
        select: SELECT_VIAJE_TARIFA,
    });
    const delDia = cercanos.filter((t: any) => diaBuenosAires(t.date) === fecha && String(t.driver || '').trim());

    // Que nombres de chofer entran
    let claves: string[];
    if (viajePedido) {
        claves = [claveChofer(viajePedido.driver)];
        const parecidos: string[] = [];
        for (const t of delDia) {
            const k = claveChofer(t.driver);
            if (k !== claves[0] && parecidos.indexOf(k) < 0 && mismoNombrePersona(t.driver, viajePedido.driver)) parecidos.push(k);
        }
        if (parecidos.length) {
            notas.push(`Ese día también hay viajes de ${parecidos.map((p) => '"' + p + '"').join(', ')}, que parece la misma persona escrita distinto. ` +
                'El sistema junta los viajes por el nombre tal cual: con otra forma de escribirlo cobra otra tarifa del día. Si es la misma persona, hay que unificar el chofer.');
        }
    } else {
        claves = [];
        for (const t of delDia) {
            const k = claveChofer(t.driver);
            if (claves.indexOf(k) < 0 && coincideNombre(t.driver, buscado)) claves.push(k);
        }
        if (!claves.length) {
            const nombres: string[] = [];
            for (const t of delDia) {
                const n = claveChofer(t.driver);
                if (esTercerizado(t) && nombres.indexOf(n) < 0) nombres.push(n);
            }
            return {
                ok: true,
                datos: recortar({
                    chofer: buscado,
                    fecha,
                    encontrado: false,
                    tercerizadosDeEseDia: nombres.sort().slice(0, 60),
                    nota: `No hay viajes de "${buscado}" el ${fecha}. Arriba van los choferes tercerizados que sí tienen viajes ese día.`,
                }),
            };
        }
        if (claves.length > 1) {
            const mismaPersona = claves.every((k) => mismoNombrePersona(k, claves[0]));
            notas.push(mismaPersona
                ? `"${buscado}" aparece escrito de ${claves.length} formas (${claves.join(' / ')}). El sistema las toma como choferes distintos: cada forma cobra su propia tarifa del día. Si es la misma persona, hay que unificar el chofer.`
                : `Hay ${claves.length} choferes que coinciden con "${buscado}" (${claves.join(' / ')}); va cada uno por separado. Si buscabas uno solo, pedilo con el nombre completo.`);
            if (claves.length > 5) claves = claves.slice(0, 5);
        }
    }

    const tabla = await leerTablaDeTarifas(ctx);
    const choferes = claves.map((k) => analizarChofer(
        String((delDia.filter((t: any) => claveChofer(t.driver) === k)[0] || {}).driver || k).trim(),
        delDia.filter((t: any) => claveChofer(t.driver) === k),
        tabla,
        fecha as string,
    ));

    // Lo que diria el propio sistema si recalcula ese dia (simulado, no guarda nada)
    let simulacion: any = null;
    if (input.simular !== false) {
        const conTercerizados = claves.filter((k) => delDia.some((t: any) => claveChofer(t.driver) === k && esTercerizado(t)));
        if (conTercerizados.length) {
            try {
                const r = await ctx.puente.post('/api/admin/tarifa-del-dia', {
                    dias: conTercerizados.map((k) => ({ chofer: k, fecha })),
                    dryRun: true,
                });
                const dias: any[] = r && Array.isArray(r.dias) ? r.dias : [];
                const cambios: any[] = [];
                for (const dd of dias) {
                    for (const c of (Array.isArray(dd.cambios) ? dd.cambios : [])) {
                        cambios.push({ viaje: Number(c.id), hoy: pesos(c.antes), quedaria: pesos(c.despues) });
                    }
                }
                simulacion = cambios.length
                    ? { siSeRecalcula: cambios, nota: 'Esto es lo que el sistema cambiaría solo la próxima vez que se cree, edite o borre un viaje de este chofer ese día. No se guardó nada.' }
                    : { siSeRecalcula: [], nota: 'El sistema no cambiaría nada si recalcula ese día.' };
            } catch (e: any) {
                simulacion = { nota: 'No se pudo pedir la simulación al sistema (' + mensajeDe(e) + '). Lo de arriba sale de la misma regla, calculado acá.' };
            }
        }
    }

    const algunoMal = choferes.some((c: any) => c.cumpleLaRegla === 'no');
    if (algunoMal) {
        notas.push('Para corregir, proponé el cambio con las herramientas de edición (valor o "Paga aparte"): la tarifa del día se recalcula sola al aplicar.');
    }

    return {
        ok: true,
        datos: recortar(sinVacios({
            fecha,
            viajePedido: viajePedido ? viajePedido.id : null,
            regla: 'Por chofer y por día, el primer viaje tercerizado que no es "Paga aparte" (por hora de arranque) lleva la tarifa de su proveedor; los demás van en $0. Un "Paga aparte" cobra su propio valor. Un valor escrito a mano en el primero se respeta.',
            choferes,
            simulacionDelSistema: simulacion,
            nota: notas.length ? notas.join(' ') : null,
        })),
    };
}

// ═══════════════════════════ tarifas_del_proveedor ═══════════════════════════

async function ejecutarTarifasDelProveedor(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const mesLeido = leerMes(input.mes, input.anio, ctx.hoy);
    if (mesLeido && typeof mesLeido === 'object') return { ok: false, error: mesLeido.error };
    const mes = (mesLeido as string | null) || ctx.hoy.slice(0, 7);
    const anio = Number(mes.slice(0, 4));
    const m = Number(mes.slice(5, 7));
    const buscado = String(input.proveedor || '').trim();

    const tabla = await leerTablaDeTarifas(ctx);
    const mesesConTabla = Object.keys(tabla)
        .filter((k) => /^\d{4}-\d{2}$/.test(k) && Object.keys(tabla[k] || {}).some((n) => Number(tabla[k][n]) > 0))
        .sort();
    const delMes = tabla[mes] || {};
    const filasDelMes = Object.keys(delMes)
        .filter((n) => Number(delMes[n]) > 0)
        .map((n) => ({ proveedor: n, tarifa: pesos(delMes[n]) }))
        .sort((a, b) => a.proveedor.localeCompare(b.proveedor, 'es'));

    // Los viajes tercerizados del mes (dias de Buenos Aires)
    const desde = new Date(mes + '-01T03:00:00.000Z');
    const hasta = new Date(diaSiguiente(mes + '-' + dos(ultimoDiaDelMes(anio, m))) + 'T03:00:00.000Z');
    const viajes = await ctx.prisma.trip.findMany({
        where: { date: { gte: desde, lt: hasta }, contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
        select: { id: true, date: true, provider: true, value: true, pagaAparte: true, observations: true, notes: true },
    });

    const notas: string[] = [];
    if (!filasDelMes.length) {
        const anteriores = mesesConTabla.filter((k) => k < mes);
        notas.push(`No hay tabla de tarifas para ${nombreDelMes(mes)}: los viajes tercerizados de ese mes quedan en $0 hasta que se cargue. ` +
            'La tarifa no se arrastra sola del mes anterior' +
            (anteriores.length ? ` (la última cargada es ${nombreDelMes(anteriores[anteriores.length - 1])}; en la pantalla de Tarifas hay un botón para traerla, pero hay que apretarlo y guardar).` : '.'));
    }

    if (buscado) {
        const tar = tarifaDelMes(tabla, buscado, mes);
        // Historial: la tarifa de ese proveedor en cada mes con tabla (los ultimos 12)
        const historial = mesesConTabla.slice(-12).map((k) => {
            const t = tarifaDelMes(tabla, buscado, k);
            return { mes: k, tarifa: t ? pesos(t.valor) : null };
        });
        // Nombres casi iguales en la tabla (un error de tipeo hace que no la encuentre)
        const parecidos: string[] = [];
        if (!tar) {
            const b = limpio(buscado).replace(/ /g, '');
            for (const fila of filasDelMes) {
                const n = limpio(fila.proveedor).replace(/ /g, '');
                if (n && b && distanciaDeEdicion(n, b) <= 2) parecidos.push(fila.proveedor + ' (' + plata(fila.tarifa) + ')');
            }
        }
        // Sus viajes del mes
        const suyos = viajes.filter((t: any) => coincideNombre(t.provider, buscado));
        const nombresEnViajes: string[] = [];
        const valores = new Map<number, number>();
        let enCero = 0;
        let distintos = 0;
        for (const t of suyos) {
            const n = String(t.provider || '').trim();
            if (n && nombresEnViajes.indexOf(n) < 0) nombresEnViajes.push(n);
            const v = pesos(t.value);
            if (v <= 0) { enCero++; continue; }
            valores.set(v, (valores.get(v) || 0) + 1);
            if (tar && v !== pesos(tar.valor) && !pagaAparteDe(t)) distintos++;
        }
        const valoresCargados: Array<{ valor: number; viajes: number }> = [];
        valores.forEach((n, v) => valoresCargados.push({ valor: v, viajes: n }));
        valoresCargados.sort((a, b) => b.viajes - a.viajes || a.valor - b.valor);

        const fichas = await ctx.prisma.provider.findMany({ select: { name: true, active: true } });
        const ficha = fichas.filter((p: any) => coincideNombre(p.name, buscado)).map((p: any) => p.name + (p.active === false ? ' (dado de baja)' : ''));

        if (!tar) {
            notas.push(`${buscado} no tiene tarifa en la tabla de ${nombreDelMes(mes)}: sus viajes tercerizados de ese mes quedan en $0 hasta que alguien la cargue en la pantalla de Tarifas.`);
            if (parecidos.length) notas.push('En la tabla hay nombres casi iguales: puede ser el mismo proveedor escrito distinto, y entonces la tabla no lo encuentra.');
        }
        if (distintos) notas.push(`${distintos} viaje(s) con valor distinto de la tarifa y sin "Paga aparte": revisalos con tarifa_del_dia.`);
        if (enCero) notas.push(`${enCero} viaje(s) en $0: es lo normal para los otros viajes del día de un mismo chofer.`);

        return {
            ok: true,
            datos: recortar(sinVacios({
                proveedor: buscado,
                mes,
                tarifa: tar ? pesos(tar.valor) : null,
                comoFiguraEnLaTabla: tar ? tar.nombre : null,
                hayTarifa: tar ? 'si' : 'no',
                parecidosEnLaTabla: parecidos.length ? parecidos : null,
                historial,
                fichaDeProveedor: ficha.length ? ficha : 'no hay ficha de proveedor con ese nombre',
                viajesDelMes: {
                    tercerizados: suyos.length,
                    comoFiguraEnLosViajes: nombresEnViajes.slice(0, 10),
                    valoresCargados: valoresCargados.slice(0, 15),
                    enCero,
                },
                nota: notas.length ? notas.join(' ') : null,
            })),
        };
    }

    // Sin proveedor: la tabla del mes y quien se quedo afuera
    const usoPorProveedor = new Map<string, { nombre: string; viajes: number }>();
    for (const t of viajes) {
        const n = String(t.provider || '').trim();
        const k = limpio(n) || '(SIN PROVEEDOR)';
        const u = usoPorProveedor.get(k) || { nombre: n || '(sin proveedor)', viajes: 0 };
        u.viajes++;
        usoPorProveedor.set(k, u);
    }
    const sinTarifa: Array<{ proveedor: string; viajes: number }> = [];
    usoPorProveedor.forEach((u) => {
        if (u.nombre === '(sin proveedor)' || !tarifaDelMes(tabla, u.nombre, mes)) sinTarifa.push({ proveedor: u.nombre, viajes: u.viajes });
    });
    sinTarifa.sort((a, b) => b.viajes - a.viajes);
    const sinUso = filasDelMes.filter((f) => {
        let usado = false;
        usoPorProveedor.forEach((u) => { if (!usado && mismoNombrePersona(u.nombre, f.proveedor)) usado = true; });
        return !usado;
    }).map((f) => f.proveedor);

    if (sinTarifa.length) {
        notas.push(`${sinTarifa.length} proveedor(es) con viajes tercerizados en ${nombreDelMes(mes)} no tienen tarifa en la tabla: esos viajes quedan en $0 hasta que se cargue.`);
    }
    notas.push('La tabla se edita en la pantalla de Tarifas, no desde acá.');

    return {
        ok: true,
        datos: recortar(sinVacios({
            mes,
            hayTabla: filasDelMes.length ? 'si' : 'no',
            tarifas: filasDelMes,
            proveedoresConViajesSinTarifa: sinTarifa.length ? sinTarifa : null,
            conTarifaPeroSinViajesEnElMes: sinUso.length ? sinUso : null,
            viajesTercerizadosDelMes: viajes.length,
            mesesConTabla: mesesConTabla.slice(-18),
            nota: notas.join(' '),
        })),
    };
}

// ═══════════════════════════ resumen_de_pagos ═══════════════════════════

interface Acumulado { viajes: number; total: number; pendiente: number; pagado: number; viajesPendientes: number; viajesPagados: number; }

const acumuladoVacio = (): Acumulado => ({ viajes: 0, total: 0, pendiente: 0, pagado: 0, viajesPendientes: 0, viajesPagados: 0 });

function sumar(a: Acumulado, valor: number, pagado: boolean): void {
    a.viajes++;
    a.total += valor;
    if (pagado) { a.pagado += valor; a.viajesPagados++; } else { a.pendiente += valor; a.viajesPendientes++; }
}

async function ejecutarResumenDePagos(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const rango = leerRango(input, ctx.hoy, 'mes');
    if ('error' in rango) return { ok: false, error: rango.error };
    const desde = rango.desde as string;
    const hasta = rango.hasta as string;
    const estado = String(input.estado || 'todos').trim().toLowerCase();
    if (['todos', 'pendiente', 'pagado'].indexOf(estado) < 0) return { ok: false, error: 'estado tiene que ser todos, pendiente o pagado.' };
    const limite = leerLimite(input.limite);
    const buscadoProv = String(input.proveedor || '').trim();
    const buscadoUnidad = limpio(input.unidad);
    const buscadoChofer = String(input.chofer || '').trim();
    const detalle = String(input.detalle || (buscadoProv || buscadoChofer ? 'viaje' : 'proveedor')).trim().toLowerCase();
    if (['proveedor', 'chofer', 'viaje'].indexOf(detalle) < 0) return { ok: false, error: 'detalle tiene que ser proveedor, chofer o viaje.' };

    // Los dias de Buenos Aires, como el control con Tesoreria
    const crudos = await ctx.prisma.trip.findMany({
        where: {
            date: { gte: new Date(desde + 'T03:00:00.000Z'), lt: new Date(diaSiguiente(hasta) + 'T03:00:00.000Z') },
            contractType: { equals: 'Tercerizado', mode: 'insensitive' },
        },
        select: {
            id: true, date: true, driver: true, provider: true, businessUnit: true, reparto: true, tripType: true,
            zone: true, value: true, paymentStatus: true, paymentDate: true, pagaAparte: true,
        },
    });

    const pagadoDe = (t: any) => String(t.paymentStatus || '').toUpperCase() === 'PAID';
    let enCero = 0;
    const provsQueCoinciden: string[] = [];
    const filtrados = crudos.filter((t: any) => {
        if (buscadoProv && !coincideNombre(t.provider, buscadoProv)) return false;
        if (buscadoChofer && !coincideNombre(t.driver, buscadoChofer)) return false;
        if (buscadoUnidad && unidadesDeTexto(t.businessUnit).map(limpio).indexOf(buscadoUnidad) < 0) return false;
        if (!(Number(t.value) > 0)) { enCero++; return false; }
        if (estado === 'pagado' && !pagadoDe(t)) return false;
        if (estado === 'pendiente' && pagadoDe(t)) return false;
        return true;
    });

    // Igual que la pantalla: proveedor -> unidad -> chofer + reparto
    const totales = acumuladoVacio();
    const porProv = new Map<string, { acc: Acumulado; unidades: Map<string, Acumulado>; choferes: Map<string, Acumulado & { chofer: string; reparto: string }> }>();
    for (const t of filtrados) {
        const prov = String(t.provider || 'EXTERNO').trim().toUpperCase();
        const bu = String(t.businessUnit || 'S/D').trim().toUpperCase();
        const chofer = String(t.driver || '--').trim().toUpperCase();
        const reparto = String(t.reparto || t.tripType || '--').trim().toUpperCase();
        const valor = pesos(t.value);
        const pg = pagadoDe(t);
        if (buscadoProv && provsQueCoinciden.indexOf(prov) < 0) provsQueCoinciden.push(prov);
        sumar(totales, valor, pg);
        let p = porProv.get(prov);
        if (!p) { p = { acc: acumuladoVacio(), unidades: new Map(), choferes: new Map() }; porProv.set(prov, p); }
        sumar(p.acc, valor, pg);
        const u = p.unidades.get(bu) || acumuladoVacio();
        sumar(u, valor, pg);
        p.unidades.set(bu, u);
        const kc = chofer + '||' + reparto;
        const c = p.choferes.get(kc) || { chofer, reparto, viajes: 0, total: 0, pendiente: 0, pagado: 0, viajesPendientes: 0, viajesPagados: 0 };
        sumar(c, valor, pg);
        p.choferes.set(kc, c);
    }

    const corto = (a: Acumulado) => sinVacios({
        viajes: a.viajes, total: a.total,
        pendiente: a.pendiente, viajesPendientes: a.viajesPendientes,
        pagado: a.pagado, viajesPagados: a.viajesPagados,
    });
    const proveedores = Array.from(porProv.keys()).sort();
    const porProveedor = proveedores.map((prov) => {
        const p = porProv.get(prov)!;
        const unidades = Array.from(p.unidades.keys()).sort().map((bu) => ({ unidad: bu, ...corto(p.unidades.get(bu)!) }));
        const fila: any = { proveedor: prov || '(sin proveedor)', ...corto(p.acc), unidades };
        if (detalle === 'chofer' || detalle === 'viaje') {
            const choferes: any[] = [];
            p.choferes.forEach((c) => choferes.push({ chofer: c.chofer, reparto: c.reparto, ...corto(c) }));
            choferes.sort((a, b) => String(a.chofer).localeCompare(String(b.chofer), 'es') || String(a.reparto).localeCompare(String(b.reparto), 'es'));
            fila.choferes = choferes.slice(0, limite);
            if (choferes.length > limite) fila.choferesSinMostrar = choferes.length - limite;
        }
        return fila;
    });

    let viajes: any[] | null = null;
    let viajesSinMostrar = 0;
    if (detalle === 'viaje') {
        const ordenados = filtrados.slice().sort((a: any, b: any) =>
            String(a.provider || '').localeCompare(String(b.provider || ''), 'es') || new Date(a.date).getTime() - new Date(b.date).getTime() || a.id - b.id);
        viajesSinMostrar = Math.max(0, ordenados.length - limite);
        viajes = ordenados.slice(0, limite).map((t: any) => sinVacios({
            viaje: t.id,
            fecha: diaBuenosAires(t.date),
            proveedor: String(t.provider || 'EXTERNO').trim().toUpperCase(),
            chofer: t.driver || null,
            reparto: t.reparto || t.tripType || null,
            unidad: t.businessUnit || null,
            localidad: t.zone || null,
            valor: pesos(t.value),
            pagaAparte: t.pagaAparte === true,
            estado: pagadoDe(t) ? 'pagado' : 'pendiente',
            pagadoEl: pagadoDe(t) && t.paymentDate ? diaBuenosAires(t.paymentDate) : null,
        }));
    }

    const notas: string[] = [];
    notas.push('Es la misma cuenta que la Planilla de Pagos: viajes tercerizados con valor mayor a $0, agrupados por proveedor, unidad y chofer + reparto. Pagado = marcado como pagado en la planilla.');
    if (enCero) notas.push(`${enCero} viaje(s) tercerizados del rango${buscadoProv || buscadoChofer || buscadoUnidad ? ' (con esos filtros)' : ''} están en $0 (otros viajes del día del mismo chofer, o proveedor sin tarifa): la planilla no los muestra.`);
    if (buscadoProv && !filtrados.length) notas.push(`No hay viajes con valor de "${buscadoProv}" en el rango. Probá con otro nombre o con tarifas_del_proveedor.`);
    if (buscadoProv && provsQueCoinciden.length > 1) notas.push(`"${buscadoProv}" coincide con ${provsQueCoinciden.length} proveedores: ${provsQueCoinciden.join(', ')}.`);
    if (viajesSinMostrar) notas.push(`Hay ${viajesSinMostrar} viaje(s) más: pedí con limite más alto o con filtros (chofer, unidad, estado).`);
    notas.push('Para comparar con lo que paga Tesorería, usá control_tesoreria.');

    return {
        ok: true,
        datos: recortar(sinVacios({
            rango: { desde, hasta },
            filtros: sinVacios({
                proveedor: buscadoProv || null,
                chofer: buscadoChofer || null,
                unidad: input.unidad || null,
                estado: estado !== 'todos' ? estado : null,
            }),
            totales: corto(totales),
            proveedores: porProveedor.length,
            porProveedor,
            viajes,
            nota: notas.join(' '),
        })),
    };
}

// ═══════════════════════════ La lista ═══════════════════════════

const RANGO = {
    desde: { type: 'string', description: 'Desde, AAAA-MM-DD.' },
    hasta: { type: 'string', description: 'Hasta, AAAA-MM-DD (incluido).' },
    mes: { type: 'string', description: 'En vez de desde/hasta: un mes entero ("11", "2026-11" o "noviembre").' },
    anio: { type: 'integer', description: 'Anio del mes, ej. 2026. Si falta: el mas reciente.' },
};

function etiquetaDeRango(i: any): string {
    if (i.desde && i.hasta) return ` del ${fechaCorta(i.desde)} al ${fechaCorta(i.hasta)}`;
    if (i.desde) return ` desde el ${fechaCorta(i.desde)}`;
    if (i.mes) return ` de ${typeof i.mes === 'number' ? (MESES[i.mes - 1] || i.mes) : fechaCorta(i.mes)}`;
    return '';
}

export const HERRAMIENTAS_PAGOS: Herramienta[] = [
    {
        nombre: 'control_tesoreria',
        tipo: 'lectura',
        descripcion:
            'Compara lo que paga Tesorería (su planilla "PLANIFICACION DIARIA", hoja Base, en SharePoint) con lo que tiene ' +
            'el sistema, viaje por viaje y día por día. Solo lee. Es el mismo control que el botón Comparar de la Planilla ' +
            'de Pagos. Usala para "qué no coincide con Tesorería", "por qué Tesorería paga más", "Tesorería le paga a X y ' +
            'el sistema no". Devuelve: la planilla que leyó y hasta qué día tiene cargado; el rango comparado (se recorta ' +
            'al último día de la planilla); totales (Tesorería paga, el sistema tiene, diferencia = sistema - planilla); ' +
            'cuántas diferencias hay de cada tipo; proveedores y días que no cierran; y la lista de diferencias (fecha, ' +
            'reparto, lado Tesorería con chofer/proveedor/valor y filas del Excel, lado sistema con los viajes, diferencia ' +
            'y qué pasa). Sin fechas: del 1 del mes a hoy. Tipos: distinto_valor, falta_en_sistema, propio_en_sistema, ' +
            'falta_en_planilla, otro_proveedor, otro_chofer (misma plata, otro chofer); con_plata = todos menos otro_chofer. ' +
            'Para el arreglo de cada caso, mirá los viajes y proponé el cambio con las herramientas de edición.',
        esquema: {
            type: 'object',
            properties: {
                ...RANGO,
                tipo: {
                    type: 'string',
                    enum: ['todas', 'con_plata', 'distinto_valor', 'falta_en_sistema', 'propio_en_sistema', 'falta_en_planilla', 'otro_proveedor', 'otro_chofer'],
                    description: 'Que diferencias listar. Default: todas.',
                },
                viajes: { type: 'array', items: { type: 'integer' }, description: 'Solo diferencias donde esten estos viajes (numeros, sin #).' },
                chofer: { type: 'string', description: 'Solo diferencias de este chofer (de la planilla o del sistema; alcanza con parte del nombre).' },
                proveedor: { type: 'string', description: 'Solo diferencias de este proveedor.' },
                fecha: { type: 'string', description: 'Solo diferencias de este dia, AAAA-MM-DD.' },
                refrescar: { type: 'boolean', description: 'Volver a bajar la planilla de SharePoint ya (si no, puede tener hasta 5 minutos).' },
                limite: { type: 'integer', description: 'Cuantas diferencias mostrar (default 50, maximo 300).' },
                saltear: { type: 'integer', description: 'Para la pagina siguiente: cuantas saltear (lo da pagina.siguiente).' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const i = input || {};
            return 'Comparando con la planilla de Tesorería' + etiquetaDeRango(i);
        },
        ejecutar: envolver(ejecutarControlTesoreria),
    },
    {
        nombre: 'tarifa_del_dia',
        tipo: 'lectura',
        descripcion:
            'La tarifa del día de un chofer tercerizado: qué viaje la tiene que llevar, cuál la lleva hoy y si los valores ' +
            'cargados cumplen la regla (una tarifa por chofer y por día en el primer viaje por hora de arranque; los demás ' +
            'en $0; "Paga aparte" cobra su propio valor). Solo lee. Pasale un viaje (toma su chofer y su día) o un chofer y ' +
            'una fecha. Usala para "por qué el #10232 está en $0", "por qué cobra dos veces", "cuánto le toca a X el 24". ' +
            'Devuelve por chofer: la tarifa de la tabla del mes, laDeberiaLlevar, laLlevaHoy, cumpleLaRegla, totales y cada ' +
            'viaje con arranque, horas, valor cargado, valor que corresponde, por qué y avisos (incluye costoEnElExcel, lo ' +
            'que muestra la columna Costo del exportable cuando hay 2 o más viajes). También avisa si el mismo chofer está ' +
            'escrito de dos formas (el sistema los toma como dos choferes). Además pide al sistema, simulando, qué cambiaría ' +
            'si recalcula ese día (simulacionDelSistema; no guarda nada).',
        esquema: {
            type: 'object',
            properties: {
                viaje: { type: 'integer', description: 'Numero de viaje (sin #). Si viene, se usan su chofer y su dia.' },
                chofer: { type: 'string', description: 'Chofer (alcanza con parte del nombre). Se usa si no viene viaje.' },
                fecha: { type: 'string', description: 'Dia, AAAA-MM-DD. Se usa con chofer; sin fecha: hoy.' },
                simular: { type: 'boolean', description: 'Pedirle al sistema la simulacion de recalcular ese dia. Default true.' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const i = input || {};
            const ids = idsDeTexto(i.viaje);
            if (ids.length) return `Viendo la tarifa del día del viaje #${ids[0]}`;
            return `Viendo la tarifa del día de ${i.chofer || 'un chofer'}${i.fecha ? ' el ' + fechaCorta(i.fecha) : ''}`;
        },
        ejecutar: envolver(ejecutarTarifaDelDia),
    },
    {
        nombre: 'tarifas_del_proveedor',
        tipo: 'lectura',
        descripcion:
            'La tabla de tarifas por proveedor de un mes. Solo lee. Con proveedor: su tarifa de ese mes, cómo figura en la ' +
            'tabla, su historial de los últimos meses, nombres casi iguales en la tabla (si no la encuentra), su ficha de ' +
            'proveedor y los valores que tienen cargados sus viajes del mes. Sin proveedor: todas las tarifas del mes, los ' +
            'proveedores con viajes tercerizados que no tienen tarifa (esos viajes quedan en $0) y los meses que tienen ' +
            'tabla. Avisa si el mes no tiene tabla: la tarifa no se arrastra sola del mes anterior. Sin mes: el actual. ' +
            'La tabla se edita en su pantalla, no desde la consola.',
        esquema: {
            type: 'object',
            properties: {
                proveedor: { type: 'string', description: 'Proveedor (alcanza con parte del nombre). Sin proveedor: toda la tabla del mes.' },
                mes: { type: 'string', description: 'Mes: "11", "2026-11" o "noviembre". Default: el actual.' },
                anio: { type: 'integer', description: 'Anio, ej. 2026. Si falta: el mas reciente para ese mes.' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const i = input || {};
            const mes = i.mes ? ' de ' + (typeof i.mes === 'number' ? (MESES[i.mes - 1] || i.mes) : i.mes) : '';
            return i.proveedor ? `Leyendo las tarifas de ${i.proveedor}${mes}` : `Leyendo la tabla de tarifas${mes || ' del mes'}`;
        },
        ejecutar: envolver(ejecutarTarifasDelProveedor),
    },
    {
        nombre: 'resumen_de_pagos',
        tipo: 'lectura',
        descripcion:
            'Lo que muestra la Planilla de Pagos del sistema: viajes tercerizados con valor mayor a $0, agrupados por ' +
            'proveedor, unidad de negocio y chofer + reparto, con total, pagado y pendiente (pagado = marcado como pagado ' +
            'en la planilla). Solo lee. Usala para "cuánto hay que pagarle a X en noviembre", "qué falta pagar", "cuánto ' +
            'se pagó esta semana". Sin fechas: el mes actual entero. Con proveedor o chofer lista también los viajes ' +
            '(numero, fecha, chofer, reparto, unidad, valor, estado). detalle=chofer agrega los choferes de cada proveedor. ' +
            'Cuenta aparte los tercerizados en $0, que la planilla no muestra. Para cruzar con Tesorería usá control_tesoreria.',
        esquema: {
            type: 'object',
            properties: {
                ...RANGO,
                proveedor: { type: 'string', description: 'Solo este proveedor (alcanza con parte del nombre).' },
                chofer: { type: 'string', description: 'Solo este chofer.' },
                unidad: { type: 'string', description: 'Solo esta unidad de negocio, ej. "SAE LOMAS".' },
                estado: { type: 'string', enum: ['todos', 'pendiente', 'pagado'], description: 'Default: todos.' },
                detalle: { type: 'string', enum: ['proveedor', 'chofer', 'viaje'], description: 'Hasta donde abrir. Default: viaje si hay proveedor o chofer; si no, proveedor.' },
                limite: { type: 'integer', description: 'Cuantos viajes (o choferes por proveedor) mostrar. Default 50, maximo 300.' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const i = input || {};
            return 'Leyendo la Planilla de Pagos' + (i.proveedor ? ' de ' + i.proveedor : '') + etiquetaDeRango(i);
        },
        ejecutar: envolver(ejecutarResumenDePagos),
    },
];
