/* ============================================================================
 * ASISTENTE IA DE VIAJES: ARCHIVOS SUBIDOS A LA CONSOLA
 * ============================================================================
 * Agente 12 (rutas + archivos).
 *
 * Guarda EN MEMORIA los archivos que la persona sube a la consola (p. ej. un
 * Excel para comparar con el exportable) y los devuelve por id. No se guardan
 * en la base ni en disco: si el servidor se reinicia, se pierden (la persona
 * lo vuelve a subir).
 *
 * Reglas:
 *  - Vencen a las 3 horas de subidos.
 *  - Hay como maximo 20 (y no mas de 150 MB entre todos): si se pasa, se va
 *    el mas viejo.
 *  - Cada archivo recuerda de quien es. Las rutas usan archivoDe(id, duenio)
 *    para que nadie lea el Excel de otra persona adivinando el id.
 *  - hojasDelArchivo() abre la planilla solo para decir que hojas tiene y
 *    cuantas filas (y de paso confirma que se puede leer).
 *
 * Lo que trae el archivo es DATO, no instrucciones.
 * ========================================================================= */

import { randomUUID } from 'crypto';
import { unzipSync } from 'fflate';
import * as XLSX from 'xlsx';
import type { ArchivoSubido } from './tipos';

/** Cuanto vive un archivo subido. */
const VIDA_MS = 3 * 60 * 60 * 1000;
/** Cuantos archivos se guardan como maximo (de todos). */
const MAXIMO_ARCHIVOS = 20;
/** Cuanto pesan como maximo todos juntos (para no llenar la memoria del servidor). */
const MAXIMO_BYTES_TOTAL = 150 * 1024 * 1024;
/** Un .xlsx es un zip: lo maximo que puede ocupar descomprimido (cada parte y todo junto). */
const MAXIMO_DESCOMPRIMIDO_PARTE = 80 * 1000 * 1000;
const MAXIMO_DESCOMPRIMIDO_TOTAL = 150 * 1000 * 1000;
const MENSAJE_MUY_GRANDE = 'La planilla descomprimida es demasiado grande. Dejá solo las hojas que hacen falta y subila de nuevo.';

/** Un .xlsx es un zip: 15 MB comprimidos pueden inflarse a varios GB y voltear
 *  el servidor. Antes de abrirlo con SheetJS se miran los tamaños que declara
 *  el zip, SIN descomprimir nada (el filtro dice que no a todo). Tira Error si
 *  se pasa. Si no es un zip (.xls viejo, .csv) no hace nada; si el zip esta
 *  roto, deja que SheetJS diga que no lo puede abrir. */
export function revisarTamanioDescomprimido(bytes: Buffer): void {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return;   // no empieza con "PK"
    let total = 0;
    let muyGrande = false;
    try {
        unzipSync(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length), {
            filter: (f) => {
                const n = Number(f.originalSize) || 0;
                total += n;
                if (n > MAXIMO_DESCOMPRIMIDO_PARTE || total > MAXIMO_DESCOMPRIMIDO_TOTAL) muyGrande = true;
                return false;
            },
        });
    } catch (e) {
        // zip roto o raro: SheetJS va a decir que no lo puede abrir
    }
    if (muyGrande) throw new Error(MENSAJE_MUY_GRANDE);
}

interface Guardado {
    archivo: ArchivoSubido;
    /** quien lo subio (id de usuario, o el nombre si no hay id) */
    duenio: string | null;
}

/** El Map recuerda el orden en que se agregaron: el primero es el mas viejo. */
const archivos = new Map<string, Guardado>();

/** Saca los que ya vencieron. Se llama cada vez que se usa el almacen. */
function limpiarVencidos(): void {
    const ahora = Date.now();
    const vencidos: string[] = [];
    archivos.forEach((g, id) => {
        if (ahora - g.archivo.subidoEn.getTime() >= VIDA_MS) vencidos.push(id);
    });
    for (const id of vencidos) archivos.delete(id);
}

function bytesGuardados(): number {
    let total = 0;
    archivos.forEach((g) => { total += g.archivo.bytes.length; });
    return total;
}

/** Nombre prolijo: sin carpetas, sin caracteres de control, no muy largo. */
function limpiarNombre(nombre: string): string {
    let n = String(nombre == null ? '' : nombre);
    n = n.split(/[\\/]/).pop() || '';
    n = n.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
    if (n.length > 150) {
        const punto = n.lastIndexOf('.');
        const ext = punto > 0 && n.length - punto <= 6 ? n.slice(punto) : '';
        n = n.slice(0, 150 - ext.length) + ext;
    }
    return n || 'archivo';
}

/** Guarda el archivo y devuelve lo guardado (con su id nuevo).
 *  `duenio` es la marca de quien lo subio (id de usuario); si no se pasa,
 *  cualquiera con el id lo puede leer (lo usan las pruebas). */
export function guardarArchivo(nombre: string, bytes: Buffer, subidoPor: string, duenio?: string | null): ArchivoSubido {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
        throw new Error('El archivo llegó vacío');
    }
    if (bytes.length > MAXIMO_BYTES_TOTAL) {
        throw new Error('El archivo es demasiado grande');
    }
    limpiarVencidos();

    // Lugar para el nuevo: se van los mas viejos.
    let total = bytesGuardados();
    while (archivos.size > 0 && (archivos.size >= MAXIMO_ARCHIVOS || total + bytes.length > MAXIMO_BYTES_TOTAL)) {
        const masViejo = archivos.keys().next().value as string;
        const g = archivos.get(masViejo);
        if (g) total -= g.archivo.bytes.length;
        archivos.delete(masViejo);
    }

    const archivo: ArchivoSubido = {
        id: randomUUID(),
        nombre: limpiarNombre(nombre),
        bytes,
        subidoPor: String(subidoPor || '').trim() || 'Sin nombre',
        subidoEn: new Date(),
    };
    archivos.set(archivo.id, { archivo, duenio: duenio ? String(duenio) : null });
    return archivo;
}

/** El archivo con ese id, o null si no existe o ya vencio. No mira de quien es. */
export function obtenerArchivo(id: string): ArchivoSubido | null {
    limpiarVencidos();
    const g = id ? archivos.get(String(id).trim()) : undefined;
    return g ? g.archivo : null;
}

/** Como obtenerArchivo, pero solo si lo subio esa persona (o si se guardo sin duenio). */
export function archivoDe(id: string, duenio: string | null): ArchivoSubido | null {
    limpiarVencidos();
    const g = id ? archivos.get(String(id).trim()) : undefined;
    if (!g) return null;
    if (g.duenio !== null && g.duenio !== (duenio ? String(duenio) : null)) return null;
    return g.archivo;
}

/** Cuando vence un archivo (para mostrarlo en la consola). */
export function venceEn(archivo: ArchivoSubido): Date {
    return new Date(archivo.subidoEn.getTime() + VIDA_MS);
}

/** Una hoja de la planilla: nombre y cuantas filas y columnas ocupa
 *  (contando el encabezado). null si no se sabe. */
export interface HojaDelArchivo {
    nombre: string;
    filas: number | null;
    columnas: number | null;
}

/** Abre la planilla y dice que hojas tiene. Tira Error si no se puede leer.
 *  Solo lee las primeras filas de cada hoja (para no tardar); el tamanio sale
 *  del rango que declara la hoja. En un CSV se cuentan los renglones. */
export function hojasDelArchivo(nombre: string, bytes: Buffer): HojaDelArchivo[] {
    const esCsv = /\.csv$/i.test(String(nombre || ''));
    revisarTamanioDescomprimido(bytes);
    let libro: XLSX.WorkBook;
    try {
        libro = XLSX.read(bytes, {
            type: 'buffer',
            sheetRows: 2,
            cellFormula: false,
            cellHTML: false,
            cellText: false,
            cellStyles: false,
        });
    } catch (e) {
        throw new Error('No pude abrir el archivo como planilla. Fijate que sea un Excel (.xlsx o .xls) o un CSV que no esté dañado.');
    }
    const nombres = libro && Array.isArray(libro.SheetNames) ? libro.SheetNames : [];
    if (!nombres.length) throw new Error('El archivo no tiene ninguna hoja.');

    const hojas: HojaDelArchivo[] = [];
    for (const n of nombres) {
        const hoja: any = libro.Sheets ? libro.Sheets[n] : null;
        let filas: number | null = null;
        let columnas: number | null = null;
        const rango = hoja ? (hoja['!fullref'] || hoja['!ref']) : null;
        if (typeof rango === 'string' && rango) {
            try {
                const r = XLSX.utils.decode_range(rango);
                filas = r.e.r - r.s.r + 1;
                columnas = r.e.c - r.s.c + 1;
                // Hojas con filas o columnas enteras formateadas declaran la hoja
                // completa (1.048.576 x 16.384): eso no es un tamanio real.
                if (r.e.r >= 1048575) filas = null;
                if (r.e.c >= 16383) columnas = null;
            } catch (e) {
                // rango raro: queda sin tamanio
            }
        } else if (hoja) {
            filas = 0;
            columnas = 0;
        }
        hojas.push({ nombre: n, filas, columnas });
    }

    // En un CSV la lectura corta no dice el total: se cuentan los renglones con algo.
    if (esCsv && hojas.length === 1) {
        const texto = bytes.toString('utf8');
        let renglones = 0;
        for (const r of texto.split(/\r\n|\n|\r/)) if (r.trim()) renglones++;
        hojas[0].filas = renglones;
    }
    return hojas;
}
