/* ============================================================================
 * ASISTENTE IA DE VIAJES: HERRAMIENTAS DE AUDITORIA
 * ============================================================================
 * Agente 07. Cinco herramientas, TODAS de solo lectura:
 *
 *   auditar_mes             los 19 controles de src/auditoriaDeViajes.ts sobre
 *                           un mes, con resumen por control y el detalle por
 *                           paginas (agrupado por control o por viaje).
 *   controles_de_auditoria  la lista de controles y que significa cada uno.
 *   revisar_coherencia      que los numeros del Panel Logistico cierren entre si
 *                           (GET /api/admin/panel-coherencia, que solo lee).
 *   viajes_sin_cerrar       viajes abiertos, de hoy o de cualquier rango.
 *   buscar_duplicados       viajes repetidos: mismo dia, reparto, chofer y vuelta.
 *
 * Que se reviso en el codigo antes de usar cada endpoint:
 *  - auditoria-mes: auditarMes() solo hace trip.findMany y appSettings.findUnique.
 *    Se llama directo con ctx.prisma (no hace falta pasar 370 KB por HTTP); si
 *    eso falla, se prueba por el endpoint, que hace lo mismo.
 *  - panel-coherencia: GET, solo lee (corre el Motor en simulacion).
 *  - viajes-sin-cerrar: el POST no cierra nada, pero con enviar:true MANDA UN
 *    MAIL. Ademas solo mira hoy. Por eso la lectura se arma con prisma para
 *    cualquier rango, y el endpoint se usa solo para la ultima senal del
 *    celular de los viajes de hoy, siempre con enviar:false.
 *  - viajes-duplicados: con borrar:true BORRA viajes, rutas y paradas. No se
 *    usa: la misma cuenta (mismo dia + reparto + chofer + vuelta) se arma aca
 *    con prisma, que no puede borrar nada.
 *
 * Ojo: el proyecto compila con target es2016. Aca no se usa padStart,
 * Object.entries, Object.values ni flatMap.
 * ========================================================================= */

import type { ContextoAsistente, Herramienta, ResultadoHerramienta } from '../tipos';
import { recortar, aHorasMinutos, fechaCorta, idsDeTexto, plata } from '../util';
import { auditarMes, filtrarInforme, CONTROLES } from '../../auditoriaDeViajes';
import type { InformeDeAuditoria, HallazgoDeAuditoria } from '../../auditoriaDeViajes';
import { sinViajesDePrueba } from '../../reporteTorre';
import { diaDelViaje } from '../../guardasDeViaje';
import { esVueltaAlDeposito } from '../../unidadesDelViaje';

// ─────────────────────────────── Constantes ───────────────────────────────

const ZONA = 'America/Argentina/Buenos_Aires';
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
    'septiembre', 'octubre', 'noviembre', 'diciembre'];
const LIMITE_DEFECTO = 50;
const LIMITE_MAXIMO = 300;
/** Rango maximo de dias para viajes_sin_cerrar y buscar_duplicados. */
const MAXIMO_DIAS = 93;
/** Los controles que salen de como marca el chofer en el celular. No son
 *  errores de carga: son cientos por mes y tapan a los que si importan. */
const ESTRUCTURALES = ['Parada muy corta', 'Dos paradas a la vez', 'Secuencia fuera de orden'];
/** Cuanto se guarda una auditoria ya corrida (para paginar sin releer todo). */
const GUARDADO_MS = 2 * 60 * 1000;
/** Estados de un viaje que ya esta cerrado. */
const CERRADOS = ['COMPLETED', 'RETURNED', 'CANCELLED'];
/** Paradas que tienen que compartir dos viajes para ser "las mismas" (igual que la auditoria). */
const PARADAS_EN_COMUN = 0.6;

// ─────────────────────────────── Ayudas ───────────────────────────────

const dos = (n: number) => (n < 10 ? '0' : '') + n;

function mensajeDe(e: any): string {
    return String((e && e.message) || e || 'error desconocido');
}

/** Mayusculas, sin acentos ni signos: "Suárez, M." -> "SUAREZ M". Igual que
 *  nombreLimpio de la auditoria, asi los filtros comparan de la misma forma. */
function limpio(v: any): string {
    return String(v === null || v === undefined ? '' : v)
        .toUpperCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .replace(/[^A-Z0-9]+/g, ' ')
        .trim();
}

/** Todas las palabras de `buscado` estan en `texto` (en cualquier orden). */
function contienePalabras(texto: any, buscado: string): boolean {
    if (!buscado) return true;
    const t = limpio(texto);
    if (!t) return false;
    return buscado.split(' ').every((p) => t.indexOf(p) >= 0);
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

/** Saca los campos vacios (null, undefined, ''), para que el resultado sea corto. */
function sinVacios(o: Record<string, any>): Record<string, any> {
    const salida: Record<string, any> = {};
    for (const k of Object.keys(o)) {
        const v = o[k];
        if (v !== null && v !== undefined && v !== '') salida[k] = v;
    }
    return salida;
}

/** HH:MM en Buenos Aires. */
function horaBA(v: Date | string | null | undefined): string | null {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return null;
    return d.toLocaleTimeString('en-GB', { timeZone: ZONA, hour: '2-digit', minute: '2-digit', hour12: false })
        .replace(/^24/, '00');
}

/** YYYY-MM-DD HH:MM en Buenos Aires. */
function fechaHoraBA(v: Date | string | null | undefined): string | null {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    if (isNaN(d.getTime())) return null;
    return d.toLocaleDateString('en-CA', { timeZone: ZONA }) + ' ' + horaBA(d);
}

/** Horas con decimales (8.58) a minutos y "h:mm". */
function duracion(horas: any): { minutos: number | null; horas: string | null } {
    const n = Number(horas);
    if (horas === null || horas === undefined || !isFinite(n)) return { minutos: null, horas: null };
    const minutos = Math.round(n * 60);
    return { minutos, horas: aHorasMinutos(minutos) };
}

/** Los textos de la auditoria dicen "dura 8.58 h", "05:46:44" y "$220000": se
 *  pasan a "8:35 h", "05:46" y "$220.000", que es como se muestra en todo el sistema. */
function textoParaMostrar(s: string | null | undefined): string | null {
    if (s === null || s === undefined) return null;
    return String(s)
        .replace(/(\d+(?:\.\d+)?) h\b/g, (_m: string, n: string) => (aHorasMinutos(Math.round(parseFloat(n) * 60)) || n) + ' h')
        .replace(/\b(\d{2}:\d{2}):\d{2}\b/g, '$1')
        .replace(/\$(\d{4,})(?![\d.])/g, (_m: string, n: string) => plata(Number(n)));
}

/** Una fecha AAAA-MM-DD que existe de verdad (2026-02-30 no). */
function esFecha(v: any): boolean {
    if (typeof v !== 'string') return false;
    const t = v.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
    const d = new Date(t + 'T12:00:00.000Z');
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t;
}

function diasDelMes(anio: number, mes: number): number {
    return new Date(Date.UTC(anio, mes, 0)).getUTCDate();
}

function nombreDelMes(anio: number, mes: number): string {
    return (MESES[mes - 1] || String(mes)) + ' ' + anio;
}

/** El dia del viaje tal como lo cuentan los endpoints (rango UTC del dia). */
function diaUtc(v: Date | string): string {
    return new Date(v).toISOString().slice(0, 10);
}

// ───────────────────────── Que mes y que dias ─────────────────────────

interface MesElegido { anio: number; mes: number; }

/** Lee el mes de lo que mando el modelo. Acepta mes 11, "11", "2026-11",
 *  "noviembre", "noviembre 2026"; o lo saca de `fecha`. Sin mes: el actual.
 *  Sin anio: el mas reciente (en enero, "diciembre" es el del anio pasado).
 *  Devuelve un texto si algo no se entiende. */
function leerMes(input: any, hoy: string): MesElegido | string {
    const partesHoy = hoy.split('-').map(Number);
    const anioHoy = partesHoy[0], mesHoy = partesHoy[1];
    let anio: number | null = null;
    let mes: number | null = null;

    const m = input ? input.mes : undefined;
    if (typeof m === 'number' && isFinite(m)) {
        mes = Math.floor(m);
    } else if (typeof m === 'string' && m.trim()) {
        const t = m.trim();
        const conAnio = /^(\d{4})-(\d{1,2})$/.exec(t);
        if (conAnio) {
            anio = Number(conAnio[1]);
            mes = Number(conAnio[2]);
        } else if (/^\d{1,2}$/.test(t)) {
            mes = Number(t);
        } else {
            const palabras = limpio(t).toLowerCase().split(' ');
            for (const p of palabras) {
                const i = p === 'setiembre' ? 8 : MESES.indexOf(p);
                if (i >= 0) mes = i + 1;
                if (/^\d{4}$/.test(p)) anio = Number(p);
            }
            if (mes === null) return `No entiendo el mes "${t}". Pasalo como numero (1 a 12) o como AAAA-MM.`;
        }
    }
    if (mes === null && input && esFecha(input.fecha)) {
        const f = String(input.fecha).trim();
        anio = Number(f.slice(0, 4));
        mes = Number(f.slice(5, 7));
    }
    const a = input ? input.anio : undefined;
    if (anio === null && a !== undefined && a !== null && a !== '' && isFinite(Number(a))) anio = Math.floor(Number(a));

    if (mes === null) mes = mesHoy;
    if (anio === null) anio = mes > mesHoy ? anioHoy - 1 : anioHoy;
    if (!Number.isInteger(mes) || mes < 1 || mes > 12) return `Mes invalido: ${mes}. Tiene que ser de 1 a 12.`;
    if (!Number.isInteger(anio) || anio < 2020 || anio > 2100) return `Anio invalido: ${anio}.`;
    return { anio, mes };
}

interface Rango { desde: string; hasta: string; }

/** Lee el rango de dias: `fecha` (un dia), `desde`/`hasta`, o `mes`/`anio`
 *  (el mes entero). Sin nada: hoy, o lo que va del mes. */
function leerRango(input: any, hoy: string, porDefecto: 'hoy' | 'mes'): Rango | string {
    let desde: string;
    let hasta: string;
    const tiene = (v: any) => v !== undefined && v !== null && v !== '';
    if (tiene(input && input.fecha)) {
        if (!esFecha(input.fecha)) return 'La fecha tiene que ser AAAA-MM-DD, por ejemplo 2026-11-06.';
        desde = hasta = String(input.fecha).trim();
    } else if (tiene(input && input.desde) || tiene(input && input.hasta)) {
        const d = tiene(input.desde) ? input.desde : input.hasta;
        const h = tiene(input.hasta) ? input.hasta : (String(input.desde).trim() <= hoy ? hoy : input.desde);
        if (!esFecha(d) || !esFecha(h)) return 'desde y hasta tienen que ser AAAA-MM-DD, por ejemplo 2026-11-01.';
        desde = String(d).trim();
        hasta = String(h).trim();
    } else if (tiene(input && input.mes)) {
        const m = leerMes(input, hoy);
        if (typeof m === 'string') return m;
        desde = `${m.anio}-${dos(m.mes)}-01`;
        hasta = `${m.anio}-${dos(m.mes)}-${dos(diasDelMes(m.anio, m.mes))}`;
    } else if (porDefecto === 'mes') {
        desde = hoy.slice(0, 8) + '01';
        hasta = hoy;
    } else {
        desde = hasta = hoy;
    }
    if (desde > hasta) return `El rango esta al reves: desde ${desde} es despues de hasta ${hasta}.`;
    const dias = Math.round((Date.parse(hasta + 'T00:00:00Z') - Date.parse(desde + 'T00:00:00Z')) / 86400000) + 1;
    if (dias > MAXIMO_DIAS) return `El rango es de ${dias} dias; el maximo es ${MAXIMO_DIAS}. Pedilo por partes (un mes por vez).`;
    return { desde, hasta };
}

function rangoUtc(r: Rango): { gte: Date; lte: Date } {
    return { gte: new Date(r.desde + 'T00:00:00.000Z'), lte: new Date(r.hasta + 'T23:59:59.999Z') };
}

/** Pagina de una lista: lo que se muestra y como pedir lo que sigue. */
function paginar<T>(lista: T[], saltear: number, limite: number, unidad: string): { items: T[]; pagina: any } {
    const items = lista.slice(saltear, saltear + limite);
    const siguiente = saltear + items.length < lista.length ? saltear + items.length : null;
    return {
        items,
        pagina: sinVacios({ unidad, total: lista.length, saltear: saltear || null, mostrados: items.length, siguiente }),
    };
}

/** Tope de caracteres del resultado: un poco menos que el de recortar(), asi
 *  la pagina se achica entera y pagina.siguiente sigue siendo cierto (si
 *  recortar() tuviera que cortar, sacaria pedazos del medio de la lista). */
const TOPE_CARACTERES = 36000;

/** Arma el resultado con `limite` y, si no entra, lo vuelve a armar con menos
 *  hasta que entre. `armar` recibe el limite y la nota extra a agregar. */
function queEntre(armar: (limite: number, notaExtra: string | null) => any, limite: number): any {
    let n = limite;
    let datos = armar(n, null);
    while (n > 1 && JSON.stringify(datos).length > TOPE_CARACTERES) {
        n = Math.max(1, Math.floor(n * 0.7));
        datos = armar(n, `Muestro ${n} por el tamanio del resultado (pediste ${limite}).`);
    }
    return recortar(datos);
}

// ───────────────────────── La auditoria del mes ─────────────────────────

const informesGuardados = new Map<string, { cuando: number; informe: InformeDeAuditoria }>();

/** La auditoria del mes. Se guarda unos minutos: el modelo suele pedir la
 *  misma con otros filtros o la pagina siguiente, y correrla lee todo el mes. */
async function informeDelMes(ctx: ContextoAsistente, anio: number, mes: number, refrescar: boolean):
    Promise<{ informe: InformeDeAuditoria; cuando: number; deMemoria: boolean }> {
    const clave = `${anio}-${dos(mes)}`;
    const guardado = informesGuardados.get(clave);
    if (!refrescar && guardado && Date.now() - guardado.cuando < GUARDADO_MS) {
        return { informe: guardado.informe, cuando: guardado.cuando, deMemoria: true };
    }
    ctx.avisar(`Revisando los viajes de ${nombreDelMes(anio, mes)}...`);
    let informe: InformeDeAuditoria | null = null;
    try {
        // Solo lee: trip.findMany + appSettings.findUnique.
        informe = await auditarMes(ctx.prisma, anio, mes);
    } catch (e) {
        // Si la lectura directa falla, el endpoint hace exactamente lo mismo.
        try {
            informe = await ctx.puente.get('/api/admin/auditoria-mes', { mes: clave });
        } catch (e2) {
            throw new Error(`No pude leer los viajes de ${nombreDelMes(anio, mes)}: ${mensajeDe(e)}`);
        }
    }
    if (!informe || !Array.isArray(informe.hallazgos) || !Array.isArray(informe.resumen)) {
        throw new Error('La auditoria volvio vacia o con otra forma.');
    }
    const cuando = Date.now();
    informesGuardados.delete(clave);
    informesGuardados.set(clave, { cuando, informe });
    while (informesGuardados.size > 6) {
        const vieja = informesGuardados.keys().next();
        if (vieja.done) break;
        informesGuardados.delete(vieja.value);
    }
    return { informe, cuando, deMemoria: false };
}

/** Un hallazgo, corto y con las horas en h:mm. */
function filaDeHallazgo(h: HallazgoDeAuditoria, conControl: boolean): Record<string, any> {
    return sinVacios({
        control: conControl ? h.control : null,
        viaje: h.viaje,
        fecha: h.fecha,
        reparto: h.reparto,
        chofer: h.chofer,
        contrato: h.contrato,
        valor: h.valor,
        duracion: duracion(h.horas).horas,
        detalle: textoParaMostrar(h.detalle),
        dato: textoParaMostrar(h.dato),
    });
}

async function ejecutarAuditarMes(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const notas: string[] = [];
    const entrada: any = Object.assign({}, input || {});

    // ── Los viajes pedidos: si no dijo el mes, se usa el de esos viajes ──
    const pedidos = idsDeTexto(entrada.viajes).slice(0, LIMITE_MAXIMO);
    const mesDeViaje = new Map<number, string>();
    if (pedidos.length) {
        try {
            const filas = await ctx.prisma.trip.findMany({ where: { id: { in: pedidos } }, select: { id: true, date: true } });
            for (const f of filas) mesDeViaje.set(f.id, diaUtc(f.date).slice(0, 7));
        } catch (_) { /* si no se puede mirar, se audita el mes pedido y listo */ }
        const noExisten = mesDeViaje.size ? pedidos.filter((id) => !mesDeViaje.has(id)) : [];
        if (noExisten.length) notas.push(`No existen (o se borraron): ${noExisten.map((id) => '#' + id).join(', ')}.`);
        const sinMes = entrada.mes === undefined || entrada.mes === null || entrada.mes === '';
        if (sinMes && !esFecha(entrada.fecha) && mesDeViaje.size) {
            // El mes con mas viajes de los pedidos.
            const cuenta = new Map<string, number>();
            mesDeViaje.forEach((m) => cuenta.set(m, (cuenta.get(m) || 0) + 1));
            let elegido = '';
            cuenta.forEach((n, m) => { if (!elegido || n > (cuenta.get(elegido) || 0)) elegido = m; });
            entrada.mes = elegido;
            delete entrada.anio;
        }
    }

    const m = leerMes(entrada, ctx.hoy);
    if (typeof m === 'string') return { ok: false, error: m };
    const clave = `${m.anio}-${dos(m.mes)}`;
    if (esFecha(entrada.fecha) && String(entrada.fecha).trim().slice(0, 7) !== clave) {
        return { ok: false, error: `La fecha ${entrada.fecha} no es de ${nombreDelMes(m.anio, m.mes)}.` };
    }
    const fueraDelMes = pedidos.filter((id) => mesDeViaje.has(id) && mesDeViaje.get(id) !== clave);
    if (fueraDelMes.length) {
        notas.push(`No son de ${nombreDelMes(m.anio, m.mes)} (auditalos con su mes): ` +
            fueraDelMes.map((id) => `#${id} (${mesDeViaje.get(id)})`).join(', ') + '.');
    }

    // ── Los controles pedidos ──
    const crudos: any[] = Array.isArray(entrada.controles) ? entrada.controles
        : (typeof entrada.controles === 'string' ? entrada.controles.split(',') : []);
    const pedidosCtrl = crudos.map((s) => String(s).trim()).filter(Boolean);
    const reconoce = (p: string) => {
        const b = limpio(p);
        return !!b && CONTROLES.some((c) => { const a = limpio(c.control); return a === b || a.indexOf(b) === 0; });
    };
    const reconocidos = pedidosCtrl.filter(reconoce);
    const desconocidos = pedidosCtrl.filter((p) => !reconoce(p));
    if (pedidosCtrl.length && !reconocidos.length) {
        return {
            ok: false,
            error: `No conozco esos controles (${pedidosCtrl.join(', ')}). Los que hay: ${CONTROLES.map((c) => c.control).join(', ')}.`,
        };
    }
    if (desconocidos.length) notas.push(`No conozco estos controles y los deje afuera: ${desconocidos.join(', ')}.`);

    // ── La auditoria ──
    let base: { informe: InformeDeAuditoria; cuando: number; deMemoria: boolean };
    try {
        base = await informeDelMes(ctx, m.anio, m.mes, entrada.refrescar === true);
    } catch (e) {
        return { ok: false, error: mensajeDe(e) };
    }
    const informe = reconocidos.length ? filtrarInforme(base.informe, reconocidos) : base.informe;
    const considerados = new Set(informe.resumen.map((r) => r.control));

    // ── Lo que entra segun los filtros ──
    const setViajes = new Set(pedidos);
    const chofer = limpio(entrada.chofer);
    const reparto = limpio(entrada.reparto);
    const fecha = esFecha(entrada.fecha) ? String(entrada.fecha).trim() : null;
    const alcance = informe.hallazgos.filter((h) =>
        (!setViajes.size || setViajes.has(h.viaje)) &&
        contienePalabras(h.chofer, chofer) &&
        (!reparto || limpio(h.reparto) === reparto || limpio(h.reparto).indexOf(reparto) === 0) &&
        (!fecha || h.fecha === fecha));

    // ── Resumen por control, de mayor a menor (sobre lo filtrado) ──
    const porControl = new Map<string, { hallazgos: number; viajes: Set<number> }>();
    for (const h of alcance) {
        let c = porControl.get(h.control);
        if (!c) { c = { hallazgos: 0, viajes: new Set<number>() }; porControl.set(h.control, c); }
        c.hallazgos++;
        c.viajes.add(h.viaje);
    }
    const orden = CONTROLES.map((c) => c.control);
    const resumen = CONTROLES
        .filter((c) => considerados.has(c.control) && porControl.has(c.control))
        .map((c) => {
            const x = porControl.get(c.control)!;
            return sinVacios({
                control: c.control,
                hallazgos: x.hallazgos,
                viajes: x.viajes.size,
                queSignifica: c.queSignifica,
                deComoMarcaElChofer: ESTRUCTURALES.indexOf(c.control) >= 0 ? true : null,
            });
        })
        .sort((a, b) => b.hallazgos - a.hallazgos || orden.indexOf(a.control) - orden.indexOf(b.control));
    const sinHallazgos = CONTROLES.filter((c) => considerados.has(c.control) && !porControl.has(c.control)).map((c) => c.control);

    // ── El detalle: sin los de "como marca el chofer", salvo que se pidan ──
    const mostrarEstructurales = entrada.incluirEstructurales === true || entrada.incluirEstructurales === false
        ? entrada.incluirEstructurales === true
        : (pedidos.length > 0 || reconocidos.length > 0);
    const detalle = mostrarEstructurales ? alcance : alcance.filter((h) => ESTRUCTURALES.indexOf(h.control) < 0);
    const ocultos = alcance.length - detalle.length;
    if (ocultos) {
        notas.push(`En el detalle no van ${ocultos} hallazgos de ${ESTRUCTURALES.join(', ')}: salen de como marca el chofer ` +
            'en el celular, no son errores de carga (aunque pisan las horas). Estan contados en el resumen; ' +
            'para verlos, pedi incluirEstructurales=true o esos controles.');
    }

    const porViaje = entrada.agrupar === 'viaje' || (entrada.agrupar !== 'control' &&
        (pedidos.length > 0 || !!chofer || !!reparto || !!fecha));
    const saltear = leerSaltear(entrada.saltear);

    // Por viaje: los hallazgos de cada viaje juntos, los viajes por fecha.
    const grupos = new Map<number, HallazgoDeAuditoria[]>();
    for (const h of detalle) {
        const g = grupos.get(h.viaje);
        if (g) g.push(h); else grupos.set(h.viaje, [h]);
    }
    const ids = Array.from(grupos.keys()).sort((a, b) => {
        const fa = grupos.get(a)![0].fecha, fb = grupos.get(b)![0].fecha;
        return fa < fb ? -1 : fa > fb ? 1 : a - b;
    });

    if (pedidos.length) {
        const conHallazgos = new Set(alcance.map((h) => h.viaje));
        const limpios = pedidos.filter((id) => !conHallazgos.has(id) && (!mesDeViaje.size || mesDeViaje.get(id) === clave));
        if (limpios.length) notas.push(`Sin hallazgos${reconocidos.length ? ' en esos controles' : ''}: ${limpios.map((id) => '#' + id).join(', ')}.`);
    }
    if (base.deMemoria) {
        notas.push(`Auditoria leida a las ${horaBA(new Date(base.cuando))} (se guarda 2 minutos). ` +
            'Si se acaba de aplicar un cambio, pedila con refrescar=true.');
    }
    const filtros = sinVacios({
        controles: reconocidos.length ? reconocidos.join(', ') : null,
        viajes: pedidos.length ? pedidos.map((id) => '#' + id).join(', ') : null,
        chofer: entrada.chofer ? String(entrada.chofer) : null,
        reparto: entrada.reparto ? String(entrada.reparto) : null,
        fecha,
    });

    const armar = (limite: number, notaExtra: string | null) => {
        let hallazgos: any[];
        let pagina: any;
        if (porViaje) {
            const p = paginar(ids, saltear, limite, 'viajes');
            pagina = p.pagina;
            hallazgos = p.items.map((id) => {
                const hs = grupos.get(id)!;
                const h = hs[0];
                return sinVacios({
                    viaje: id, fecha: h.fecha, reparto: h.reparto, chofer: h.chofer, contrato: h.contrato,
                    valor: h.valor, duracion: duracion(h.horas).horas,
                    hallazgos: hs.map((x) => sinVacios({ control: x.control, detalle: textoParaMostrar(x.detalle), dato: textoParaMostrar(x.dato) })),
                });
            });
        } else {
            const p = paginar(detalle, saltear, limite, 'hallazgos');
            pagina = p.pagina;
            // La pagina, agrupada por control (ya viene ordenada por control y viaje).
            const bloques: Array<{ control: string; hallazgos: any[] }> = [];
            for (const h of p.items) {
                let b = bloques.length ? bloques[bloques.length - 1] : null;
                if (!b || b.control !== h.control) { b = { control: h.control, hallazgos: [] }; bloques.push(b); }
                b.hallazgos.push(filaDeHallazgo(h, false));
            }
            hallazgos = bloques;
        }
        const todas = notas.slice();
        if (notaExtra) todas.push(notaExtra);
        if (pagina.siguiente !== undefined) todas.push(`Para ver mas, pedi saltear=${pagina.siguiente}.`);
        return sinVacios({
            mes: clave,
            nombreMes: nombreDelMes(m.anio, m.mes),
            viajesRevisados: base.informe.viajes,
            paradasRevisadas: base.informe.paradas,
            filtros: Object.keys(filtros).length ? filtros : null,
            totalHallazgos: alcance.length,
            viajesConHallazgos: new Set(alcance.map((h) => h.viaje)).size,
            resumen,
            controlesSinHallazgos: sinHallazgos.length ? sinHallazgos : null,
            agrupadoPor: porViaje ? 'viaje' : 'control',
            hallazgos,
            pagina,
            nota: todas.length ? todas.join(' ') : null,
        });
    };
    return { ok: true, datos: queEntre(armar, leerLimite(entrada.limite)) };
}

// ───────────────────────── Coherencia del panel ─────────────────────────

async function ejecutarRevisarCoherencia(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const m = leerMes(input || {}, ctx.hoy);
    if (typeof m === 'string') return { ok: false, error: m };
    let r: any;
    try {
        // GET que solo lee: corre el Motor de Costos en simulacion.
        r = await ctx.puente.get('/api/admin/panel-coherencia', { month: MESES[m.mes - 1], year: m.anio });
    } catch (e) {
        return { ok: false, error: 'No pude revisar el panel: ' + mensajeDe(e) };
    }
    const t = (r && r.tarjetas) || {};
    const c = (r && r.cuadroPorUnidad) || {};
    const k = (r && r.controles) || {};
    const av = (r && r.avisos) || {};
    const ht = duracion(t.horas), hc = duracion(c.horas), hd = duracion(k.diferenciaDeHoras);

    // Lo que dicen los numeros, en castellano.
    const lectura: string[] = [];
    const difPlata = Number(k.diferenciaDePlata) || 0;
    if (k.laPlataCierra) {
        lectura.push(`La plata cierra: tarjetas y cuadro por unidad dan ${plata(t.costoTotal)}.`);
    } else if (Math.abs(difPlata) <= 5) {
        lectura.push(`La plata difiere en ${plata(Math.abs(difPlata))}: es redondeo al partir la plata de un viaje entre unidades, no es un error.`);
    } else {
        lectura.push(`La plata NO cierra: el cuadro por unidad da ${plata(c.costoTotal)} y las tarjetas ${plata(t.costoTotal)} ` +
            `(diferencia ${plata(difPlata)}). Algun viaje esta contado de mas o de menos en las unidades.`);
    }
    if (k.lasHorasCierran) {
        lectura.push(`Las horas cierran (${ht.horas} en las tarjetas).`);
    } else {
        lectura.push(`Las horas NO cierran: cuadro ${hc.horas} contra tarjetas ${ht.horas} (diferencia ${hd.horas}).`);
    }
    if (Number(k.viajesDelCuadroMenosTarjeta)) {
        lectura.push(`El cuadro por unidad cuenta ${c.viajes} viajes y las tarjetas ${t.viajes}: la diferencia no es un error, ` +
            `un viaje que reparte para varias unidades aparece en cada fila (${k.viajesConVariasUnidades} viajes reparten para mas de una).`);
        if (k.loExplicaElReparto === false) {
            lectura.push(`Ojo: por el texto de la unidad de cada viaje tendrian que ser ${k.sumaDeUnidadesPorViaje} y el cuadro cuenta ${c.viajes}. ` +
                'Puede ser que algunos viajes se repartan por la ruta de sus paradas; si importa, mirar el cuadro por unidad del Panel.');
        }
    }
    if (Number(av.viajesSinHorario)) {
        lectura.push(`${av.viajesSinHorario} viaje(s) sin horario: no suman horas y su costo se estima.`);
    }
    if (av.sinUnidad && Number(av.sinUnidad.viajes)) {
        lectura.push(`${av.sinUnidad.viajes} viaje(s)-por-unidad quedaron en SIN UNIDAD: esas horas y esa plata no se le asignan a ninguna unidad.`);
    }
    if (av.origenPropios === 'guardado') {
        lectura.push(Number(t.costoPropio) === 0 && Number(t.propios) > 0
            ? `Los ${t.propios} viajes propios dan $0: el Motor de Costos todavia no corrio para este mes.`
            : 'El costo de los propios es el que dejo guardado el Motor de Costos (el mes no tiene parametros para recalcularlo).');
    } else if (av.origenPropios === 'vivo') {
        lectura.push('El costo de los propios es el de hoy, con los parametros cargados del Motor de Costos.');
    }

    const datos = sinVacios({
        mes: `${m.anio}-${dos(m.mes)}`,
        nombreMes: nombreDelMes(m.anio, m.mes),
        lectura,
        tarjetas: sinVacios({
            viajes: t.viajes, propios: t.propios, tercerizados: t.tercerizados,
            costoPropio: t.costoPropio, costoTercerizado: t.costoTercerizado, costoTotal: t.costoTotal,
            horas: ht.horas, minutos: ht.minutos,
        }),
        cuadroPorUnidad: sinVacios({
            filas: c.filas, viajes: c.viajes,
            costoPropio: c.costoPropio, costoTercerizado: c.costoTercerizado, costoTotal: c.costoTotal,
            horas: hc.horas, minutos: hc.minutos,
        }),
        controles: sinVacios({
            laPlataCierra: k.laPlataCierra,
            diferenciaDePlata: k.diferenciaDePlata,
            lasHorasCierran: k.lasHorasCierran,
            diferenciaDeHoras: hd.horas,
            diferenciaDeMinutos: hd.minutos,
            viajesDelCuadroMenosTarjeta: k.viajesDelCuadroMenosTarjeta,
            viajesConVariasUnidades: k.viajesConVariasUnidades,
            sumaDeUnidadesPorViaje: k.sumaDeUnidadesPorViaje,
            loExplicaElReparto: k.loExplicaElReparto,
        }),
        viajesSinHorario: Array.isArray(av.detalleSinHorario) && av.detalleSinHorario.length
            ? av.detalleSinHorario.map((x: any) => sinVacios({ viaje: x.id, fecha: x.fecha, reparto: x.reparto, chofer: x.chofer, contrato: x.contrato }))
            : null,
        sinUnidad: av.sinUnidad ? sinVacios({
            viajes: av.sinUnidad.viajes, costo: Math.round(Number(av.sinUnidad.costo) || 0),
            horas: duracion(av.sinUnidad.horas).horas,
        }) : null,
        nota: Number(av.viajesSinHorario) > 20 ? `Hay ${av.viajesSinHorario} viajes sin horario; aca van los primeros 20.` : null,
    });
    return { ok: true, datos: recortar(datos) };
}

// ───────────────────────── Viajes sin cerrar ─────────────────────────

const QUE_ES_CADA_SITUACION: Record<string, string> = {
    'en curso': 'Es de hoy, arranco y todavia no cerro: puede estar andando.',
    'quedo abierto': 'Es de un dia que ya paso, arranco y nunca se cerro: no se le pueden calcular las horas hasta ponerle el cierre.',
    'no arranco': 'No tiene ninguna marca (ni arranque ni paradas). Si es de hoy, puede no haber salido todavia; si es de un dia que paso, o no se hizo o el chofer no uso el celular.',
    'cerrado sin estado': 'Tiene hora de cierre pero el estado no es COMPLETED.',
    'sin hora de cierre': 'Figura COMPLETED pero no tiene hora de cierre: no se le pueden calcular las horas.',
};

async function ejecutarViajesSinCerrar(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const r = leerRango(input || {}, ctx.hoy, 'hoy');
    if (typeof r === 'string') return { ok: false, error: r };
    const chofer = limpio(input && input.chofer);
    const situacionPedida = input && typeof input.situacion === 'string' ? input.situacion.trim().toLowerCase() : '';
    if (situacionPedida && !QUE_ES_CADA_SITUACION[situacionPedida]) {
        return { ok: false, error: `Situacion desconocida "${input.situacion}". Las que hay: ${Object.keys(QUE_ES_CADA_SITUACION).join(', ')}.` };
    }

    let crudos: any[];
    try {
        crudos = await ctx.prisma.trip.findMany({
            where: { date: rangoUtc(r) },
            select: {
                id: true, date: true, reparto: true, driver: true, status: true, businessUnit: true,
                contractType: true, value: true, isManual: true, exitTime: true, returnTime: true, assignedMobileUser: true,
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        driver: { select: { username: true, fullName: true } },
                        stops: { select: { sequence: true, status: true, isReturnToBase: true, actualArrival: true, actualDeparture: true, client: { select: { name: true } } } },
                    },
                },
            },
            orderBy: { id: 'asc' },
        });
    } catch (e) {
        return { ok: false, error: 'No pude leer los viajes: ' + mensajeDe(e) };
    }
    const viajes = sinViajesDePrueba(crudos);

    const filas: Array<{ fecha: string; id: number; situacion: string; fila: Record<string, any> }> = [];
    for (const t of viajes) {
        const estado = String(t.status || '').toUpperCase();
        if (estado === 'CANCELLED') continue;
        const ruta = t.linkedRoute || null;
        const paradas: any[] = (ruta && ruta.stops) || [];
        const inicio = (ruta && ruta.actualStartTime) || t.exitTime || null;
        const fin = (ruta && ruta.actualEndTime) || t.returnTime || null;
        let ultimaMarca: number | null = null;
        for (const p of paradas) {
            for (const v of [p.actualArrival, p.actualDeparture]) {
                const ms = v ? new Date(v).getTime() : NaN;
                if (isFinite(ms) && (ultimaMarca === null || ms > ultimaMarca)) ultimaMarca = ms;
            }
        }
        const hizoAlgo = !!inicio || ultimaMarca !== null;
        const dia = diaDelViaje(t.date);

        let situacion: string | null = null;
        if (CERRADOS.indexOf(estado) < 0) {
            if (fin) situacion = 'cerrado sin estado';
            else if (hizoAlgo) situacion = dia >= ctx.hoy ? 'en curso' : 'quedo abierto';
            else situacion = 'no arranco';
        } else if (!fin && hizoAlgo) {
            situacion = 'sin hora de cierre';
        }
        if (!situacion) continue;
        if (situacionPedida && situacion !== situacionPedida) continue;
        const nombreChofer = t.driver || (ruta && ruta.driver && (ruta.driver.fullName || ruta.driver.username)) || null;
        if (chofer && !contienePalabras(nombreChofer, chofer)) continue;

        const hechas = paradas.filter((p) => ['COMPLETED', 'UNDELIVERABLE'].indexOf(String(p.status || '').toUpperCase()) >= 0);
        const pendientes = paradas.filter((p) => hechas.indexOf(p) < 0);
        const soloFaltaElDeposito = pendientes.length > 0 && pendientes.every((p) => esVueltaAlDeposito(p));
        filas.push({
            fecha: dia,
            id: t.id,
            situacion,
            fila: sinVacios({
                viaje: t.id,
                fecha: dia,
                reparto: t.reparto,
                chofer: nombreChofer,
                usuarioApp: (ruta && ruta.driver && ruta.driver.username) || t.assignedMobileUser || null,
                unidad: t.businessUnit,
                contrato: t.contractType,
                estado: t.status,
                situacion,
                arranco: horaBA(inicio),
                ultimaMarca: ultimaMarca !== null ? horaBA(new Date(ultimaMarca)) : null,
                cerro: horaBA(fin),
                paradas: paradas.length ? `${hechas.length}/${paradas.length}` : null,
                faltan: paradas.length ? pendientes.length : null,
                soloFaltaElDeposito: soloFaltaElDeposito ? true : null,
                manual: t.isManual ? true : null,
                valor: Number(t.value) || 0,
            }),
        });
    }
    filas.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.id - b.id));

    // Los de hoy: la ultima senal del celular sale del aviso de viajes sin
    // cerrar (enviar:false, asi NO manda el mail).
    const notas: string[] = [];
    if (r.desde <= ctx.hoy && r.hasta >= ctx.hoy && filas.some((f) => f.fecha === ctx.hoy)) {
        try {
            const aviso = await ctx.puente.post('/api/admin/viajes-sin-cerrar', { enviar: false });
            const senales = new Map<number, any>();
            for (const f of (aviso && Array.isArray(aviso.filas) ? aviso.filas : [])) {
                if (f && f.tripId !== null && f.tripId !== undefined) senales.set(Number(f.tripId), f);
            }
            for (const f of filas) {
                const s = senales.get(f.id);
                if (s) {
                    if (s.ultimaSenal) f.fila.ultimaSenal = s.ultimaSenal;
                    if (s.senalTexto) f.fila.senal = s.senalTexto;
                }
            }
        } catch (e) {
            notas.push('No pude leer la ultima senal de los celulares: ' + mensajeDe(e));
        }
    }

    const porSituacion: Record<string, number> = {};
    for (const f of filas) porSituacion[f.situacion] = (porSituacion[f.situacion] || 0) + 1;
    const queSignifica: Record<string, string> = {};
    for (const s of Object.keys(porSituacion)) queSignifica[s] = QUE_ES_CADA_SITUACION[s];

    if (filas.length) {
        notas.push('Esto solo informa. Para cerrar un viaje hay que proponer el cambio (horarios o estado) y la persona lo aplica.');
    }
    const lista = filas.map((f) => f.fila);
    const saltear = leerSaltear(input && input.saltear);
    const armar = (limite: number, notaExtra: string | null) => {
        const p = paginar(lista, saltear, limite, 'viajes');
        const todas = notas.slice();
        if (notaExtra) todas.push(notaExtra);
        if (p.pagina.siguiente !== undefined) todas.push(`Para ver mas, pedi saltear=${p.pagina.siguiente}.`);
        return sinVacios({
            desde: r.desde,
            hasta: r.hasta,
            viajesRevisados: viajes.length,
            sinCerrar: filas.length,
            porSituacion,
            queSignifica: Object.keys(queSignifica).length ? queSignifica : null,
            viajes: p.items,
            pagina: p.pagina,
            nota: todas.length ? todas.join(' ') : (filas.length ? null : 'No hay viajes abiertos en ese rango.'),
        });
    };
    return { ok: true, datos: queEntre(armar, leerLimite(input && input.limite)) };
}

// ───────────────────────── Viajes repetidos ─────────────────────────

/** Que parte de las paradas reales comparten dos viajes (sobre el mas chico).
 *  Dos viajes sin paradas son "iguales"; uno con y otro sin, no. */
function enComun(a: Set<string>, b: Set<string>): number {
    if (!a.size && !b.size) return 1;
    if (!a.size || !b.size) return 0;
    let comunes = 0;
    a.forEach((n) => { if (b.has(n)) comunes++; });
    return comunes / Math.min(a.size, b.size);
}

async function ejecutarBuscarDuplicados(input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> {
    const r = leerRango(input || {}, ctx.hoy, 'mes');
    if (typeof r === 'string') return { ok: false, error: r };
    const chofer = limpio(input && input.chofer);
    const reparto = limpio(input && input.reparto);

    let crudos: any[];
    try {
        // Misma lectura que POST /api/admin/viajes-duplicados, pero sin la
        // posibilidad de borrar: aca solo se cuenta.
        crudos = await ctx.prisma.trip.findMany({
            where: { date: rangoUtc(r) },
            select: {
                id: true, date: true, reparto: true, driver: true, vuelta: true, status: true,
                businessUnit: true, contractType: true, value: true, assignedMobileUser: true, createdAt: true,
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: { select: { sequence: true, isReturnToBase: true, client: { select: { name: true } } } },
                    },
                },
            },
            orderBy: { id: 'asc' },
        });
    } catch (e) {
        return { ok: false, error: 'No pude leer los viajes: ' + mensajeDe(e) };
    }
    const viajes = sinViajesDePrueba(crudos);

    // Mismo criterio que el boton de duplicados: dia + reparto + chofer + vuelta.
    const grupos = new Map<string, any[]>();
    for (const t of viajes) {
        const clave = [diaUtc(t.date), String(t.reparto || '').trim().toUpperCase(),
            String(t.driver || '').trim().toUpperCase(), t.vuelta === null || t.vuelta === undefined ? 1 : t.vuelta].join(' | ');
        const g = grupos.get(clave);
        if (g) g.push(t); else grupos.set(clave, [t]);
    }

    const paradasDe = (t: any) => {
        const s = new Set<string>();
        for (const p of (t.linkedRoute && t.linkedRoute.stops) || []) {
            if (!esVueltaAlDeposito(p)) s.add(limpio(p.client && p.client.name));
        }
        return s;
    };

    const repetidos: any[] = [];
    grupos.forEach((g, clave) => {
        if (g.length < 2) return;
        const t0 = g[0];
        if (reparto && limpio(t0.reparto) !== reparto && limpio(t0.reparto).indexOf(reparto) !== 0) return;
        if (chofer && !contienePalabras(t0.driver, chofer)) return;

        // Queda el primero que se cargo; si alguno ya se recorrio, manda ese.
        const empezados = g.filter((t) => t.linkedRoute && t.linkedRoute.actualStartTime);
        const queda = empezados.length ? empezados[0] : g[0];
        const sobran = g.filter((t) => t.id !== queda.id);
        const paradasQueda = paradasDe(queda);
        const comun = new Map<number, number>();
        for (const t of sobran) comun.set(t.id, enComun(paradasQueda, paradasDe(t)));

        const repartoK = String(t0.reparto || '').trim();
        const choferK = String(t0.driver || '').trim();
        let veredicto: string;
        if (!repartoK && !choferK) veredicto = 'revisar: no tienen reparto ni chofer, puede que no sean el mismo viaje';
        else if (/^(LIBRE|CDI)\b/.test(repartoK.toUpperCase())) veredicto = 'revisar: LIBRE y CDI se repiten de verdad en el dia; mirar las paradas';
        else if (empezados.length > 1) veredicto = 'revisar: mas de uno tiene recorrido hecho';
        else if (sobran.every((t) => (comun.get(t.id) || 0) >= PARADAS_EN_COMUN)) veredicto = 'sobra: mismas paradas, parece cargado dos veces';
        else veredicto = 'revisar: mismas claves pero paradas distintas';

        repetidos.push({
            fecha: diaUtc(t0.date),
            orden: t0.id,
            valorDeMas: sobran.reduce((s, t) => s + (Number(t.value) || 0), 0),
            fila: sinVacios({
                fecha: diaUtc(t0.date),
                reparto: t0.reparto,
                chofer: t0.driver,
                vuelta: t0.vuelta,
                copias: g.length,
                queda: queda.id,
                sobran: sobran.map((t) => t.id),
                veredicto,
                valorDeLosQueSobran: sobran.reduce((s, t) => s + (Number(t.value) || 0), 0),
                viajes: g.map((t) => {
                    const ruta = t.linkedRoute || null;
                    const c = comun.get(t.id);
                    return sinVacios({
                        viaje: t.id,
                        estado: t.status,
                        valor: Number(t.value) || 0,
                        paradas: paradasDe(t).size,
                        arranco: horaBA(ruta && ruta.actualStartTime),
                        cerro: horaBA(ruta && ruta.actualEndTime),
                        cargado: fechaHoraBA(t.createdAt),
                        unidad: t.businessUnit,
                        contrato: t.contractType,
                        usuarioApp: t.assignedMobileUser,
                        paradasEnComunConElQueQueda: c === undefined ? null : Math.round(c * 100) + '%',
                    });
                }),
            }),
        });
    });
    repetidos.sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.orden - b.orden));

    const viajesDeMas = repetidos.reduce((s, x) => s + x.fila.sobran.length, 0);
    const valorDeMas = repetidos.reduce((s, x) => s + x.valorDeMas, 0);
    const lista = repetidos.map((x) => x.fila);
    const saltear = leerSaltear(input && input.saltear);
    const nota = 'Esto solo informa: no borra nada. Criterio: mismo dia, reparto, chofer y vuelta (el mismo del boton de duplicados). ' +
        'El control "Duplicados" de auditar_mes es mas fino: pide ademas 60% de paradas en comun y deja afuera LIBRE y CDI. ' +
        'Para sacar uno que sobra, se propone con proponer_borrar_viajes y la persona lo aplica.';
    const armar = (limite: number, notaExtra: string | null) => {
        const p = paginar(lista, saltear, limite, 'grupos');
        const todas = [nota];
        if (notaExtra) todas.push(notaExtra);
        if (p.pagina.siguiente !== undefined) todas.push(`Para ver mas, pedi saltear=${p.pagina.siguiente}.`);
        return sinVacios({
            desde: r.desde,
            hasta: r.hasta,
            viajesEnElRango: viajes.length,
            gruposRepetidos: repetidos.length,
            viajesDeMas,
            valorDeLosQueSobran: valorDeMas,
            grupos: p.items,
            pagina: p.pagina,
            nota: todas.join(' '),
        });
    };
    return { ok: true, datos: queEntre(armar, leerLimite(input && input.limite)) };
}

// ─────────────────────────────── Las herramientas ───────────────────────────────

function envolver(fn: (input: any, ctx: ContextoAsistente) => Promise<ResultadoHerramienta>) {
    return async (input: any, ctx: ContextoAsistente): Promise<ResultadoHerramienta> => {
        try {
            return await fn(input || {}, ctx);
        } catch (e) {
            return { ok: false, error: mensajeDe(e) };
        }
    };
}

function etiquetaDeMes(input: any): string {
    const i = input || {};
    if (typeof i.mes === 'number' && i.mes >= 1 && i.mes <= 12) return MESES[i.mes - 1] + (i.anio ? ' ' + i.anio : '');
    if (typeof i.mes === 'string' && i.mes.trim()) return fechaCorta(i.mes.trim());
    return '';
}

function etiquetaDeRango(input: any, porDefecto: string): string {
    const i = input || {};
    if (esFecha(i.fecha)) return 'del ' + fechaCorta(String(i.fecha).trim());
    if (i.desde || i.hasta) return 'del ' + fechaCorta(i.desde || i.hasta) + (i.hasta && i.desde && i.hasta !== i.desde ? ' al ' + fechaCorta(i.hasta) : '');
    const m = etiquetaDeMes(i);
    return m ? 'de ' + m : porDefecto;
}

const PROPIEDADES_RANGO = {
    fecha: { type: 'string', description: 'Un dia, AAAA-MM-DD.' },
    desde: { type: 'string', description: 'Primer dia del rango, AAAA-MM-DD.' },
    hasta: { type: 'string', description: 'Ultimo dia del rango, AAAA-MM-DD (maximo 93 dias).' },
    mes: { type: 'integer', description: 'Mes entero, 1 a 12 (en vez de fecha o desde/hasta).' },
    anio: { type: 'integer', description: 'Anio del mes, ej. 2026. Si falta: el mas reciente.' },
};

const PAGINADO = {
    limite: { type: 'integer', description: 'Cuantos mostrar (default 50, maximo 300).' },
    saltear: { type: 'integer', description: 'Para la pagina siguiente: cuantos saltear (lo da pagina.siguiente).' },
};

export const HERRAMIENTAS_AUDITORIA: Herramienta[] = [
    {
        nombre: 'auditar_mes',
        tipo: 'lectura',
        descripcion:
            'Corre la auditoria de los viajes de un mes: los 19 controles del sistema (duplicados, viajes de mas de 8,5 h, ' +
            'duracion imposible, sin arranque ni cierre, paradas fuera de la ventana, invertidas o sin horario, chofer en dos ' +
            'viajes a la vez, jornada de mas de 12 h, tarifa, proveedor sin tarifa, nombres de proveedor parecidos, unidad de ' +
            'negocio, viaje sin paradas, faltan datos, etc.). Solo lee. Usala para "audita noviembre", "que errores tiene el ' +
            '#9434", "que problemas tiene el chofer X este mes". Devuelve el resumen por control (hallazgos, viajes y que ' +
            'significa) y el detalle de los hallazgos por paginas (limite/saltear). Sin filtros, el detalle deja afuera los 3 ' +
            'controles que salen de como marca el chofer (Parada muy corta, Dos paradas a la vez, Secuencia fuera de orden): ' +
            'se cuentan en el resumen; pedilos con incluirEstructurales=true o nombrandolos en controles. Si pasas viajes sin ' +
            'mes, usa el mes de esos viajes. Agrupa por viaje cuando filtras por viajes/chofer/reparto/fecha; si no, por ' +
            'control. La auditoria queda guardada 2 minutos para paginar; refrescar=true la vuelve a leer (por ejemplo ' +
            'despues de aplicar un cambio).',
        esquema: {
            type: 'object',
            properties: {
                mes: { type: 'integer', description: 'Mes, 1 a 12. Si falta: el de los viajes pedidos, o el mes actual.' },
                anio: { type: 'integer', description: 'Anio, ej. 2026. Si falta: el mas reciente para ese mes.' },
                controles: {
                    type: 'array', items: { type: 'string' },
                    description: 'Solo estos controles. Vale el principio del nombre, sin acentos: "parada" trae los 4 de paradas. Ver controles_de_auditoria.',
                },
                viajes: { type: 'array', items: { type: 'integer' }, description: 'Solo hallazgos de estos viajes (numeros, sin #).' },
                chofer: { type: 'string', description: 'Solo hallazgos de este chofer (alcanza con parte del nombre).' },
                reparto: { type: 'string', description: 'Solo este reparto, ej. "R16".' },
                fecha: { type: 'string', description: 'Solo hallazgos de este dia, AAAA-MM-DD.' },
                agrupar: { type: 'string', enum: ['control', 'viaje'], description: 'Como agrupar el detalle. Default: por viaje si hay filtros, si no por control.' },
                incluirEstructurales: { type: 'boolean', description: 'Mostrar en el detalle Parada muy corta, Dos paradas a la vez y Secuencia fuera de orden.' },
                limite: { type: 'integer', description: 'Cuantos hallazgos (o viajes, si agrupa por viaje) mostrar. Default 50, maximo 300.' },
                saltear: PAGINADO.saltear,
                refrescar: { type: 'boolean', description: 'Volver a leer los viajes aunque la auditoria este guardada.' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const i = input || {};
            const ids = idsDeTexto(i.viajes);
            if (ids.length === 1) return `Auditando el viaje #${ids[0]}`;
            if (ids.length > 1) return `Auditando ${ids.length} viajes`;
            const mes = etiquetaDeMes(i);
            if (i.chofer) return `Auditando los viajes de ${i.chofer}${mes ? ' en ' + mes : ''}`;
            return `Auditando los viajes${mes ? ' de ' + mes : ' del mes'}`;
        },
        ejecutar: envolver(ejecutarAuditarMes),
    },
    {
        nombre: 'controles_de_auditoria',
        tipo: 'lectura',
        descripcion:
            'Lista los 19 controles de la auditoria de viajes con lo que significa cada uno, en castellano llano. Usala ' +
            'cuando la persona pregunte que revisa la auditoria o que quiere decir un control, o para saber el nombre ' +
            'exacto antes de filtrar auditar_mes. No lee viajes.',
        esquema: { type: 'object', properties: {}, additionalProperties: false },
        etiqueta(): string {
            return 'Leyendo los controles de la auditoría';
        },
        ejecutar: envolver(async () => ({
            ok: true,
            datos: recortar({
                controles: CONTROLES.map((c) => sinVacios({
                    control: c.control,
                    queSignifica: c.queSignifica,
                    deComoMarcaElChofer: ESTRUCTURALES.indexOf(c.control) >= 0 ? true : null,
                })),
                nota: 'Para filtrar auditar_mes vale el principio del nombre, sin mayusculas ni acentos: "parada" trae los 4 ' +
                    'controles de paradas, "tarifa" trae Tarifa. Los marcados deComoMarcaElChofer no son errores de carga: ' +
                    'salen de como el chofer marca en el celular, pero pisan las horas. Los viajes se eligen por la fecha del ' +
                    'viaje (todo el mes) y no entran los de las cuentas de prueba.',
            }),
        })),
    },
    {
        nombre: 'revisar_coherencia',
        tipo: 'lectura',
        descripcion:
            'Revisa que los numeros del Panel Logistico de un mes cierren entre si: las tarjetas de arriba (viajes, costo ' +
            'propio y tercerizado, horas) contra el cuadro por unidad de negocio. Solo lee. Usala cuando algo del panel ' +
            '"no da" o para controlar un mes antes de cerrarlo. Devuelve "lectura" (lo que dicen los numeros, en castellano), ' +
            'tarjetas, cuadroPorUnidad, controles (laPlataCierra, lasHorasCierran y la explicacion de por que el cuadro ' +
            'cuenta mas viajes), los viajes sin horario (hasta 20) y lo que quedo en SIN UNIDAD. Puede tardar unos segundos.',
        esquema: {
            type: 'object',
            properties: {
                mes: { type: 'integer', description: 'Mes, 1 a 12. Si falta: el actual.' },
                anio: { type: 'integer', description: 'Anio, ej. 2026. Si falta: el mas reciente para ese mes.' },
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            const mes = etiquetaDeMes(input);
            return `Revisando que cierren los números del panel${mes ? ' de ' + mes : ''}`;
        },
        ejecutar: envolver(ejecutarRevisarCoherencia),
    },
    {
        nombre: 'viajes_sin_cerrar',
        tipo: 'lectura',
        descripcion:
            'Lista los viajes que quedaron abiertos. Sin fechas mira hoy; con fecha, desde/hasta o mes mira cualquier rango ' +
            '(hasta 93 dias). Solo lee: no cierra nada ni manda el aviso por mail. Situaciones: "en curso" (hoy, arranco y no ' +
            'cerro), "quedo abierto" (dia pasado, arranco y nunca cerro), "no arranco" (sin ninguna marca), "cerrado sin ' +
            'estado" (tiene cierre pero no esta COMPLETED) y "sin hora de cierre" (COMPLETED sin hora de cierre, no se le ' +
            'pueden calcular las horas). Devuelve por viaje: reparto, chofer, usuario de la app, estado, situacion, hora de ' +
            'arranque, ultima marca, paradas hechas/total y, para los de hoy, la ultima senal del celular.',
        esquema: {
            type: 'object',
            properties: {
                fecha: PROPIEDADES_RANGO.fecha,
                desde: PROPIEDADES_RANGO.desde,
                hasta: PROPIEDADES_RANGO.hasta,
                mes: PROPIEDADES_RANGO.mes,
                anio: PROPIEDADES_RANGO.anio,
                chofer: { type: 'string', description: 'Solo los de este chofer (alcanza con parte del nombre).' },
                situacion: {
                    type: 'string',
                    enum: ['en curso', 'quedo abierto', 'no arranco', 'cerrado sin estado', 'sin hora de cierre'],
                    description: 'Solo esta situacion.',
                },
                limite: PAGINADO.limite,
                saltear: PAGINADO.saltear,
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            return `Buscando viajes sin cerrar ${etiquetaDeRango(input, 'de hoy')}`;
        },
        ejecutar: envolver(ejecutarViajesSinCerrar),
    },
    {
        nombre: 'buscar_duplicados',
        tipo: 'lectura',
        descripcion:
            'Busca viajes repetidos: mismo dia, mismo reparto, mismo chofer y misma vuelta (lo que queda cuando una carga ' +
            'se hace dos veces). Solo lee: no borra nada. Sin fechas mira lo que va del mes; acepta fecha, desde/hasta o mes ' +
            '(hasta 93 dias). Por cada grupo dice cual queda (el que ya se recorrio, o el primero que se cargo), cuales ' +
            'sobran, cuanta plata tienen los que sobran, las paradas en comun y un veredicto ("sobra" o "revisar": LIBRE y ' +
            'CDI se repiten de verdad). Para el control mas fino (con paradas en comun) usar auditar_mes con ' +
            'controles ["Duplicados", "El reparto se repite"].',
        esquema: {
            type: 'object',
            properties: {
                fecha: PROPIEDADES_RANGO.fecha,
                desde: PROPIEDADES_RANGO.desde,
                hasta: PROPIEDADES_RANGO.hasta,
                mes: PROPIEDADES_RANGO.mes,
                anio: PROPIEDADES_RANGO.anio,
                chofer: { type: 'string', description: 'Solo los de este chofer (alcanza con parte del nombre).' },
                reparto: { type: 'string', description: 'Solo este reparto, ej. "R16".' },
                limite: { type: 'integer', description: 'Cuantos grupos mostrar (default 50, maximo 300).' },
                saltear: PAGINADO.saltear,
            },
            additionalProperties: false,
        },
        etiqueta(input: any): string {
            return `Buscando viajes repetidos ${etiquetaDeRango(input, 'del mes')}`;
        },
        ejecutar: envolver(ejecutarBuscarDuplicados),
    },
];
