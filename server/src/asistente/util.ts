/* ============================================================================
 * ASISTENTE IA DE VIAJES: AYUDAS CHICAS QUE USAN TODOS
 * ============================================================================
 * Fase Base (agente 1). Completo.
 *
 * - recortar(): que el resultado de una herramienta no le llene la cabeza al
 *   modelo. Si el JSON pasa el maximo, achica las listas largas y lo avisa.
 * - hoyBuenosAires(), aHorasMinutos(), plata(): formatos fijos para todo lo
 *   que se muestra (fechas YYYY-MM-DD, duraciones 4:35, plata $390.000).
 * - idsDeTexto(): saca numeros de viaje de lo que escribio la persona.
 *
 * Ojo: el proyecto compila con target es2016. Aca no se usa padStart,
 * Object.entries ni Object.values (son de es2017 y tsc no los conoce).
 * ========================================================================= */

import { diaBuenosAires } from '../guardasDeViaje';

const NOTA_RECORTE = 'Hay mas resultados: pedi con filtros o limite';

// ─────────────────────────────── recortar ───────────────────────────────

/** Una lista encontrada adentro del resultado, con donde esta colgada. */
interface ListaEncontrada {
    padre: any;
    clave: string | number;
    lista: any[];
    ruta: string;
}

/** Junta todas las listas (arrays) que hay adentro de `v`, a cualquier profundidad. */
function juntarListas(v: any, ruta: string, salida: ListaEncontrada[], padre: any, clave: string | number | null): void {
    if (Array.isArray(v)) {
        if (padre !== null && clave !== null) salida.push({ padre, clave, lista: v, ruta });
        for (let i = 0; i < v.length; i++) juntarListas(v[i], ruta + '[' + i + ']', salida, v, i);
        return;
    }
    if (v && typeof v === 'object') {
        for (const k of Object.keys(v)) juntarListas(v[k], ruta ? ruta + '.' + k : k, salida, v, k);
    }
}

/** Corta los textos muy largos (ultimo recurso, si achicar listas no alcanzo). */
function cortarTextosLargos(v: any, maximo: number): any {
    if (typeof v === 'string') return v.length > maximo ? v.slice(0, maximo) + '…' : v;
    if (Array.isArray(v)) return v.map((x) => cortarTextosLargos(x, maximo));
    if (v && typeof v === 'object') {
        const out: any = {};
        for (const k of Object.keys(v)) out[k] = cortarTextosLargos(v[k], maximo);
        return out;
    }
    return v;
}

/** Si JSON.stringify(datos) pasa `maxCaracteres`, achica las listas largas
 *  (a la mitad, la mas pesada primero, hasta que entre) y agrega
 *  { _recortado: true, nota: 'Hay mas resultados: pedi con filtros o limite' }
 *  mas `_recortes` con cuantos se muestran de cada lista.
 *  Si entra, devuelve `datos` tal cual. */
export function recortar(datos: any, maxCaracteres = 40000): any {
    let texto: string | undefined;
    try {
        texto = JSON.stringify(datos);
    } catch (e: any) {
        return { _recortado: true, nota: 'No se pudo armar el resultado: ' + String(e && e.message || e) };
    }
    if (texto === undefined || texto.length <= maxCaracteres) return datos;

    // Se trabaja sobre una copia limpia (sin fechas como objeto, sin funciones).
    const esLista = Array.isArray(datos);
    const esObjeto = !esLista && datos !== null && typeof datos === 'object';
    if (!esLista && !esObjeto) {
        // Un texto o numero gigante: se corta y listo.
        return { texto: texto.slice(0, Math.max(0, maxCaracteres - 200)), _recortado: true, nota: NOTA_RECORTE };
    }
    const raiz: any = { _: JSON.parse(texto) };

    // Lugar para la nota y los recortes que se agregan al final.
    const objetivo = Math.max(200, maxCaracteres - 1500);
    const largoOriginal = new Map<string, number>();

    let tamanio = texto.length;
    for (let vuelta = 0; vuelta < 300 && tamanio > objetivo; vuelta++) {
        const listas: ListaEncontrada[] = [];
        juntarListas(raiz._, '', listas, raiz, '_');
        let peor: ListaEncontrada | null = null;
        let pesoPeor = 0;
        for (const l of listas) {
            if (l.lista.length <= 1) continue;
            const peso = JSON.stringify(l.lista).length;
            if (peso > pesoPeor) { peor = l; pesoPeor = peso; }
        }
        if (!peor) break;
        if (!largoOriginal.has(peor.ruta)) largoOriginal.set(peor.ruta, peor.lista.length);
        peor.padre[peor.clave] = peor.lista.slice(0, Math.max(1, Math.floor(peor.lista.length / 2)));
        tamanio = JSON.stringify(raiz._).length;
    }

    let valor = raiz._;
    if (tamanio > objetivo) {
        // Achicar listas no alcanzo: hay textos enormes adentro.
        valor = cortarTextosLargos(valor, 2000);
        if (JSON.stringify(valor).length > objetivo) {
            return { texto: JSON.stringify(valor).slice(0, objetivo), _recortado: true, nota: NOTA_RECORTE };
        }
    }

    // Que listas quedaron cortadas (solo las que siguen estando en el resultado).
    const recortes: Record<string, string> = {};
    const finales: ListaEncontrada[] = [];
    juntarListas(valor, '', finales, { _: valor }, '_');
    let cantidad = 0;
    for (const l of finales) {
        const total = largoOriginal.get(l.ruta);
        if (total !== undefined && total > l.lista.length && cantidad < 20) {
            recortes[l.ruta || 'resultados'] = l.lista.length + ' de ' + total;
            cantidad++;
        }
    }
    if (esLista) return { resultados: valor, _recortado: true, nota: NOTA_RECORTE, _recortes: recortes };
    const notaPrevia = typeof valor.nota === 'string' && valor.nota ? valor.nota + ' | ' : '';
    return { ...valor, _recortado: true, nota: notaPrevia + NOTA_RECORTE, _recortes: recortes };
}

// ─────────────────────────────── Formatos ───────────────────────────────

/** Hoy, YYYY-MM-DD, en Buenos Aires. */
export function hoyBuenosAires(): string {
    return diaBuenosAires(new Date());
}

/** Minutos a "h:mm": 275 -> '4:35', 5 -> '0:05', -15 -> '-0:15'. Nunca 4,59. */
export function aHorasMinutos(minutos: number | null | undefined): string | null {
    if (minutos === null || minutos === undefined) return null;
    const n = Number(minutos);
    if (!isFinite(n)) return null;
    const total = Math.round(Math.abs(n));
    const h = Math.floor(total / 60);
    const m = total % 60;
    return (n < 0 && total > 0 ? '-' : '') + h + ':' + (m < 10 ? '0' + m : String(m));
}

/** Pesos enteros con punto de miles: 390000 -> '$390.000', -1500 -> '-$1.500'.
 *  Sin valor (null, undefined, no numero) -> '-'. */
export function plata(n: number | null | undefined): string {
    if (n === null || n === undefined) return '-';
    const v = Number(n);
    if (!isFinite(v)) return '-';
    const entero = Math.round(Math.abs(v));
    const conPuntos = String(entero).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return (v < 0 && entero > 0 ? '-' : '') + '$' + conPuntos;
}

/** Numeros de viaje a partir de lo que venga:
 *  '#9434, 10205' -> [9434, 10205];  [9434, '#10205'] -> [9434, 10205];
 *  '#9.434' -> [9434] (punto de miles);  [{ id: 9434 }] -> [9434].
 *  Sin repetidos, en el orden en que aparecen. */
export function idsDeTexto(v: any): number[] {
    const salida: number[] = [];
    const vistos = new Set<number>();
    const agregar = (n: number) => {
        if (Number.isSafeInteger(n) && n > 0 && !vistos.has(n)) { vistos.add(n); salida.push(n); }
    };
    const recorrer = (x: any) => {
        if (x === null || x === undefined) return;
        if (typeof x === 'number') { agregar(x); return; }
        if (typeof x === 'string') {
            const encontrados = x.match(/\d{1,3}(?:\.\d{3})+(?!\d)|\d+/g) || [];
            for (const t of encontrados) agregar(parseInt(t.replace(/\./g, ''), 10));
            return;
        }
        if (Array.isArray(x)) { for (const y of x) recorrer(y); return; }
        if (typeof x === 'object') {
            if (x.id !== undefined) recorrer(x.id);
            else if (x.viaje !== undefined) recorrer(x.viaje);
        }
    };
    recorrer(v);
    return salida;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** Una fecha como la lee la persona, para etiquetas y avisos de la consola:
 *  '2026-11-24' -> '24/11';  '2026-11' -> 'noviembre';  '2026-11-24 08:15' ->
 *  '24/11 08:15' (una hora con T, que suele ser UTC, no se muestra).
 *  Si no tiene esa forma, la devuelve tal cual. */
export function fechaCorta(v: any): string {
    const s = String(v === null || v === undefined ? '' : v).trim();
    let m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/.exec(s);
    if (m) return m[3] + '/' + m[2] + (m[4] ? ' ' + m[4] : '');
    m = /^(\d{4})-(\d{2})$/.exec(s);
    if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return MESES[Number(m[2]) - 1];
    return s;
}
