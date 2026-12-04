/**
 * Control de la Planilla de Pagos contra la planilla de Tesoreria.
 *
 * Tesoreria paga a los tercerizados con su propio Excel ("PLANIFICACION
 * DIARIA ...", hoja Base): una fila por cosa que paga. El sistema tiene los
 * viajes, cada uno con su valor. Esto cruza las dos cosas y dice, viaje por
 * viaje, donde no coinciden.
 *
 * Como se emparejan (en este orden, cada fila y cada viaje se usan una vez):
 *  1. mismo dia y mismo chofer (el nombre puede estar escrito un poco distinto:
 *     "DA ROSA" / "DAROSA", "SALINAS" / "SALINA");
 *  2. mismo dia y mismo reparto (R1, R2...): ahi el chofer anotado es otro;
 *  3. mismo dia, mismo proveedor y mismo monto (eventos, convenio marco).
 * Lo que sobra de la planilla es plata que Tesoreria paga y el sistema no
 * tiene (o lo tiene como propio); lo que sobra del sistema con valor es plata
 * que el sistema asigna y Tesoreria no paga.
 *
 * Los montos se comparan por grupo (todas las filas y viajes de ese chofer
 * ese dia), porque el sistema pone la tarifa del dia en un solo viaje y los
 * demas en $0, y la planilla a veces la parte en dos filas.
 */
import * as XLSX from 'xlsx';

export interface FilaPlanilla {
    fila: number;
    fecha: string;           // AAAA-MM-DD
    chofer: string;
    proveedor: string;
    auxiliar: string;
    unidad: string;
    reparto: string;
    contratacion: string;
    observaciones: string;
    valor: number;
    pago: string;
}

export interface ViajeParaConciliar {
    id: number;
    fecha: string;           // AAAA-MM-DD (dia de Buenos Aires)
    chofer: string;
    proveedor: string;
    contrato: string;        // Propio | Tercerizado
    reparto: string;
    unidad: string;
    valor: number;
    pagaAparte: boolean;
}

export type TipoDiferencia =
    | 'distinto_valor' | 'falta_en_sistema' | 'propio_en_sistema'
    | 'falta_en_planilla' | 'otro_proveedor' | 'otro_chofer';

export interface Diferencia {
    tipo: TipoDiferencia;
    fecha: string;
    reparto: string;
    planilla: { filas: number[]; chofer: string; proveedor: string; detalle: string; valor: number } | null;
    sistema: { viajes: { id: number; chofer: string; proveedor: string; reparto: string; contrato: string; valor: number }[]; valor: number } | null;
    /** sistema - planilla. Negativo: Tesoreria paga mas de lo que tiene el sistema. */
    diferencia: number;
    queHacer: string;
}

export const ORDEN_TIPOS: TipoDiferencia[] = [
    'distinto_valor', 'falta_en_sistema', 'propio_en_sistema', 'falta_en_planilla', 'otro_proveedor', 'otro_chofer'
];

export const TITULO_TIPO: Record<TipoDiferencia, string> = {
    distinto_valor: 'Distinto monto',
    falta_en_sistema: 'Tesorería lo paga y no está en el sistema',
    propio_en_sistema: 'Tesorería lo paga y en el sistema es propio',
    falta_en_planilla: 'El sistema lo cobra y no está en la planilla',
    otro_proveedor: 'Otro proveedor',
    otro_chofer: 'Otro chofer (misma plata)'
};

// ── Nombres ──────────────────────────────────────────────────────────────

/** Mayusculas, sin acentos ni signos, un espacio entre palabras. */
export function clave(s: any): string {
    return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

function distancia(a: string, b: string): number {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    let prev = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        const cur = [i];
        for (let j = 1; j <= n; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[n];
}

/** El mismo nombre escrito un poco distinto: "DA ROSA"/"DAROSA",
 *  "SALINAS"/"SALINA", "ALAM.AMO"/"ALAN AMO", o con un segundo nombre de mas
 *  ("JONATHAN TERPILOUSCI"/"JONATHAN EZEQUIEL TERPILOUSCI"). */
export function mismoNombre(a: any, b: any): boolean {
    const ka = clave(a), kb = clave(b);
    if (!ka || !kb) return false;
    if (ka === kb) return true;
    const sa = ka.replace(/ /g, ''), sb = kb.replace(/ /g, '');
    if (sa === sb) return true;
    const ta = ka.split(' '), tb = kb.split(' ');
    if (ta.length >= 2 && tb.length >= 2) {
        const [chica, grande] = ta.length <= tb.length ? [ta, new Set(tb)] : [tb, new Set(ta)];
        if (chica.every((t) => grande.has(t))) return true;
    }
    const corto = Math.min(sa.length, sb.length);
    if (corto < 6) return false;
    return distancia(sa, sb) <= (corto >= 12 ? 2 : 1);
}

/** "R05", "R12 LANUS", "SAM 2 LUNES R12" -> "R5" / "R12". Otro texto: tal cual. */
export function claveReparto(s: any): string {
    const k = clave(s);
    const m = /(?:^| )R ?0*(\d{1,2})(?: |$)/.exec(k);
    return m ? `R${Number(m[1])}` : k;
}

const esRuta = (r: string) => /^R\d+$/.test(r);

// ── Planilla ─────────────────────────────────────────────────────────────

/** AAAA-MM-DD de una celda de fecha de Excel (numero de serie o texto). */
function fechaDeCelda(v: any): string | null {
    if (typeof v === 'number' && v > 30000 && v < 80000) {
        const d = XLSX.SSF.parse_date_code(v);
        if (!d) return null;
        return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
    }
    if (v instanceof Date && !isNaN(v.getTime())) return v.toISOString().slice(0, 10);
    const m = /^(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})$/.exec(String(v ?? '').trim());
    if (m) {
        const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
        return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    return null;
}

const num = (v: any) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const s = String(v ?? '').replace(/[$\s.]/g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
};

export interface LecturaPlanilla {
    filas: FilaPlanilla[];        // solo tercerizados
    primera: string | null;       // primera fecha con datos
    ultima: string | null;        // ultima fecha con datos
    hoja: string;
}

/** Lee la hoja Base. Devuelve las filas de tercerizados. */
export function leerPlanillaPagos(buf: Buffer): LecturaPlanilla {
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false });
    const nombreHoja = wb.SheetNames.find((n) => clave(n) === 'BASE');
    if (!nombreHoja) throw new Error(`La planilla no tiene la hoja "Base" (tiene: ${wb.SheetNames.join(', ')})`);
    const filasCrudas: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[nombreHoja], { header: 1, defval: null, raw: true }) as any[][];
    // El encabezado es la primera fila que tiene FECHA y CHOFER
    const iEnc = filasCrudas.findIndex((r) => (r || []).some((c) => clave(c) === 'FECHA') && (r || []).some((c) => clave(c) === 'CHOFER'));
    if (iEnc < 0) throw new Error('No encontré el encabezado de la hoja Base (FECHA, CHOFER...)');
    const enc = filasCrudas[iEnc].map(clave);
    const col = (...nombres: string[]) => enc.findIndex((h) => nombres.includes(h));
    const c = {
        fecha: col('FECHA'), chofer: col('CHOFER'), proveedor: col('PROVEEEDOR', 'PROVEEDOR'),
        auxiliar: col('AUXILIAR'), unidad: col('UNID NEGOCIO', 'UNIDAD NEGOCIO', 'UNIDAD DE NEGOCIO'),
        reparto: col('REPARTO'), contratacion: col('CONTRATACION'), obs: col('OBSERVACIONES'),
        valor: col('VALOR'), pago: col('PAGO')
    };
    for (const [k, i] of Object.entries(c)) {
        if (i < 0 && ['fecha', 'chofer', 'proveedor', 'reparto', 'contratacion', 'valor'].includes(k)) {
            throw new Error(`Falta la columna ${k.toUpperCase()} en la hoja Base`);
        }
    }
    const filas: FilaPlanilla[] = [];
    let primera: string | null = null, ultima: string | null = null;
    for (let i = iEnc + 1; i < filasCrudas.length; i++) {
        const r = filasCrudas[i] || [];
        const fecha = fechaDeCelda(r[c.fecha]);
        if (!fecha) continue;
        if (!primera || fecha < primera) primera = fecha;
        if (!ultima || fecha > ultima) ultima = fecha;
        const contratacion = clave(r[c.contratacion]);
        if (!['TERCERIZADO', 'TERCIARIZADO', 'TR'].includes(contratacion)) continue;
        const v = (k: keyof typeof c) => (c[k] >= 0 ? r[c[k]] : null);
        filas.push({
            fila: i + 1, fecha,
            chofer: clave(v('chofer')), proveedor: clave(v('proveedor')), auxiliar: clave(v('auxiliar')),
            unidad: clave(v('unidad')), reparto: clave(v('reparto')), contratacion,
            observaciones: String(v('obs') ?? '').trim().slice(0, 120),
            valor: num(v('valor')), pago: clave(v('pago'))
        });
    }
    return { filas, primera, ultima, hoja: nombreHoja };
}

// ── Cruce ────────────────────────────────────────────────────────────────

const suma = (xs: { valor: number }[]) => xs.reduce((a, x) => a + (Number(x.valor) || 0), 0);
const distintos = (xs: string[]) => [...new Set(xs.filter(Boolean))];

function datoPlanilla(fs: FilaPlanilla[]) {
    if (!fs.length) return null;
    return {
        filas: fs.map((f) => f.fila),
        chofer: distintos(fs.map((f) => f.chofer)).join(' / '),
        proveedor: distintos(fs.map((f) => f.proveedor)).join(' / '),
        detalle: fs.map((f) => [f.unidad, f.reparto !== f.unidad ? f.reparto : '', f.observaciones].filter(Boolean).join(' ')).join(' + '),
        valor: suma(fs)
    };
}

function datoSistema(vs: ViajeParaConciliar[]) {
    if (!vs.length) return null;
    return {
        viajes: vs.map((v) => ({ id: v.id, chofer: v.chofer, proveedor: v.proveedor, reparto: v.reparto, contrato: v.contrato, valor: v.valor })),
        valor: suma(vs)
    };
}

/** Proveedores de los dos lados que no tienen par del otro lado. */
function proveedoresDistintos(fs: FilaPlanilla[], vs: ViajeParaConciliar[]): boolean {
    const a = distintos(fs.map((f) => f.proveedor)), b = distintos(vs.map((v) => clave(v.proveedor)));
    if (!a.length || !b.length) return false;
    return !a.every((p) => b.some((q) => mismoNombre(p, q))) || !b.every((q) => a.some((p) => mismoNombre(p, q)));
}

export interface ResultadoConciliacion {
    desde: string;
    hasta: string;
    totales: { planilla: number; sistema: number; diferencia: number; filasPlanilla: number; viajesSistema: number };
    porDia: { fecha: string; planilla: number; sistema: number; diferencia: number }[];
    porProveedor: { proveedor: string; planilla: number; sistema: number; diferencia: number; filasPlanilla: number; viajesSistema: number }[];
    diferencias: Diferencia[];
    conteo: Record<TipoDiferencia, number>;
}

/**
 * filas: las de la planilla ya filtradas al periodo.
 * viajes: TODOS los viajes del periodo (propios incluidos: sirven para avisar
 * cuando Tesoreria paga algo que en el sistema figura como propio).
 */
export function conciliarPagos(filas: FilaPlanilla[], viajes: ViajeParaConciliar[], desde: string, hasta: string): ResultadoConciliacion {
    const terc = viajes.filter((v) => clave(v.contrato) === 'TERCERIZADO');
    const propios = viajes.filter((v) => clave(v.contrato) !== 'TERCERIZADO');
    const usadasF = new Set<number>(), usadosV = new Set<number>();
    const difs: Diferencia[] = [];
    const dias = distintos([...filas.map((f) => f.fecha), ...terc.map((v) => v.fecha)]).sort();

    for (const dia of dias) {
        const fsDia = filas.filter((f) => f.fecha === dia);
        const vsDia = terc.filter((v) => v.fecha === dia);

        // 1. mismo chofer
        const choferes = distintos(fsDia.map((f) => f.chofer));
        for (const ch of choferes) {
            const fs = fsDia.filter((f) => !usadasF.has(f.fila) && f.chofer === ch);
            if (!fs.length) continue;
            const vs = vsDia.filter((v) => !usadosV.has(v.id) && mismoNombre(v.chofer, ch));
            if (!vs.length) continue;
            fs.forEach((f) => usadasF.add(f.fila));
            vs.forEach((v) => usadosV.add(v.id));
            const p = suma(fs), s = suma(vs);
            const reparto = distintos(fs.map((f) => claveReparto(f.reparto))).join(', ');
            if (proveedoresDistintos(fs, vs)) {
                difs.push({
                    tipo: 'otro_proveedor', fecha: dia, reparto, planilla: datoPlanilla(fs), sistema: datoSistema(vs), diferencia: s - p,
                    queHacer: `Tesorería le paga a ${datoPlanilla(fs)!.proveedor} y el sistema lo tiene con ${distintos(vs.map((v) => v.proveedor)).join(' / ')}. Corregir el proveedor del viaje.`
                });
            } else if (Math.round(p) !== Math.round(s)) {
                difs.push({
                    tipo: 'distinto_valor', fecha: dia, reparto, planilla: datoPlanilla(fs), sistema: datoSistema(vs), diferencia: s - p,
                    queHacer: fs.length > 1 && vs.length < fs.length
                        ? 'Tesorería paga más cosas ese día que las que tiene el sistema: falta cargar un viaje (evento, retiro, SAM aparte) o tildar "Paga aparte".'
                        : 'El mismo viaje tiene otro monto. Corregir el que esté mal.'
                });
            }
        }

        // 2. mismo reparto (R1, R2...): el chofer anotado es otro
        const repartos = distintos(fsDia.filter((f) => !usadasF.has(f.fila)).map((f) => claveReparto(f.reparto))).filter(esRuta);
        for (const r of repartos) {
            const fs = fsDia.filter((f) => !usadasF.has(f.fila) && claveReparto(f.reparto) === r);
            const vs = vsDia.filter((v) => !usadosV.has(v.id) && claveReparto(v.reparto) === r);
            if (!fs.length || !vs.length) continue;
            fs.forEach((f) => usadasF.add(f.fila));
            vs.forEach((v) => usadosV.add(v.id));
            const p = suma(fs), s = suma(vs);
            const otroProv = proveedoresDistintos(fs, vs);
            difs.push({
                tipo: otroProv ? 'otro_proveedor' : (Math.round(p) !== Math.round(s) ? 'distinto_valor' : 'otro_chofer'),
                fecha: dia, reparto: r, planilla: datoPlanilla(fs), sistema: datoSistema(vs), diferencia: s - p,
                queHacer: otroProv
                    ? `Tesorería se lo paga a ${datoPlanilla(fs)!.proveedor} (chofer ${datoPlanilla(fs)!.chofer}); el sistema lo tiene con ${distintos(vs.map((v) => v.proveedor)).join(' / ')} (chofer ${distintos(vs.map((v) => v.chofer)).join(' / ')}). Confirmar quién manejó.`
                    : `En la planilla manejó ${datoPlanilla(fs)!.chofer}; en el sistema figura ${distintos(vs.map((v) => v.chofer)).join(' / ')}. Corregir el chofer para que las horas salgan bien.`
            });
        }

        // 3. mismo proveedor y mismo monto (eventos, convenio marco, libres)
        for (const f of fsDia) {
            if (usadasF.has(f.fila)) continue;
            const v = vsDia.find((x) => !usadosV.has(x.id) && Math.round(x.valor) === Math.round(f.valor) && f.valor > 0 && mismoNombre(x.proveedor, f.proveedor));
            if (!v) continue;
            usadasF.add(f.fila);
            usadosV.add(v.id);
            if (!mismoNombre(v.chofer, f.chofer)) {
                difs.push({
                    tipo: 'otro_chofer', fecha: dia, reparto: claveReparto(f.reparto), planilla: datoPlanilla([f]), sistema: datoSistema([v]), diferencia: 0,
                    queHacer: `Misma plata y proveedor. En la planilla figura ${f.chofer} y en el sistema ${v.chofer} (${v.reparto}).`
                });
            }
        }

        // Lo que quedo de la planilla
        for (const f of fsDia) {
            if (usadasF.has(f.fila)) continue;
            usadasF.add(f.fila);
            const r = claveReparto(f.reparto);
            const propio = propios.filter((v) => v.fecha === dia && (mismoNombre(v.chofer, f.chofer) || (esRuta(r) && claveReparto(v.reparto) === r)));
            if (propio.length) {
                difs.push({
                    tipo: 'propio_en_sistema', fecha: dia, reparto: r, planilla: datoPlanilla([f]), sistema: datoSistema(propio), diferencia: -f.valor,
                    queHacer: `Tesorería le paga a ${f.proveedor} (chofer ${f.chofer}); en el sistema es propio (${distintos(propio.map((v) => v.chofer)).join(' / ')}). Si lo hizo el tercerizado, pasar el viaje a tercerizado con ese proveedor.`
                });
            } else {
                difs.push({
                    tipo: 'falta_en_sistema', fecha: dia, reparto: r, planilla: datoPlanilla([f]), sistema: null, diferencia: -f.valor,
                    queHacer: 'Tesorería lo paga y en el sistema no hay ningún viaje. Cargarlo, o avisar a Tesorería si no se hizo.'
                });
            }
        }
        // Lo que quedo del sistema, solo si tiene plata
        for (const v of vsDia) {
            if (usadosV.has(v.id)) continue;
            usadosV.add(v.id);
            if (!(v.valor > 0)) continue;
            difs.push({
                tipo: 'falta_en_planilla', fecha: dia, reparto: claveReparto(v.reparto), planilla: null, sistema: datoSistema([v]), diferencia: v.valor,
                queHacer: 'El sistema le pone plata y Tesorería no lo tiene. Confirmar si se hizo: avisar a Tesorería, o dejar el viaje en $0.'
            });
        }
    }

    // Totales
    const tp = suma(filas), ts = suma(terc);
    const porDia = dias.map((d) => {
        const p = suma(filas.filter((f) => f.fecha === d)), s = suma(terc.filter((v) => v.fecha === d));
        return { fecha: d, planilla: p, sistema: s, diferencia: s - p };
    });
    // Por proveedor: los nombres parecidos van juntos, con el nombre del sistema
    const grupos: { proveedor: string; nombres: string[]; planilla: number; sistema: number; filasPlanilla: number; viajesSistema: number }[] = [];
    const grupoDe = (nombre: string, preferido: boolean) => {
        const k = clave(nombre) || '(SIN PROVEEDOR)';
        let g = grupos.find((x) => x.nombres.some((n) => mismoNombre(n, k)) || x.nombres.includes(k));
        if (!g) { g = { proveedor: k, nombres: [k], planilla: 0, sistema: 0, filasPlanilla: 0, viajesSistema: 0 }; grupos.push(g); }
        if (!g.nombres.includes(k)) g.nombres.push(k);
        if (preferido) g.proveedor = k;
        return g;
    };
    for (const v of terc) { const g = grupoDe(v.proveedor, true); g.sistema += v.valor; if (v.valor > 0) g.viajesSistema++; }
    for (const f of filas) { const g = grupoDe(f.proveedor, false); g.planilla += f.valor; g.filasPlanilla++; }
    const porProveedor = grupos
        .map((g) => ({ proveedor: g.proveedor, planilla: g.planilla, sistema: g.sistema, diferencia: g.sistema - g.planilla, filasPlanilla: g.filasPlanilla, viajesSistema: g.viajesSistema }))
        .filter((g) => g.planilla || g.sistema)
        .sort((a, b) => Math.abs(b.diferencia) - Math.abs(a.diferencia) || a.proveedor.localeCompare(b.proveedor));

    difs.sort((a, b) => ORDEN_TIPOS.indexOf(a.tipo) - ORDEN_TIPOS.indexOf(b.tipo) || a.fecha.localeCompare(b.fecha) || a.reparto.localeCompare(b.reparto));
    const conteo = Object.fromEntries(ORDEN_TIPOS.map((t) => [t, difs.filter((d) => d.tipo === t).length])) as Record<TipoDiferencia, number>;
    return {
        desde, hasta,
        totales: { planilla: tp, sistema: ts, diferencia: ts - tp, filasPlanilla: filas.length, viajesSistema: terc.filter((v) => v.valor > 0).length },
        porDia, porProveedor, diferencias: difs, conteo
    };
}
