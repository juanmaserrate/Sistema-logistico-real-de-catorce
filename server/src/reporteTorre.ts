/**
 * Reporte semanal para la Torre de Control (REAL14 Control Tower).
 *
 * La Torre no le pide datos al TMS: lee planillas de SharePoint cada vez que
 * alguien la abre. Asi que el TMS deja ahi cinco Excel, una vez por semana,
 * y se desentiende. Si un sabado falla, la Torre abre igual con los de la
 * semana anterior.
 *
 * Cada archivo tiene UNA hoja, encabezados en la primera fila y una fila por
 * hecho: sin celdas combinadas, sin subtotales, sin la unidad dentro del
 * numero. Es lo que necesita un lector automatico.
 *
 * Cada archivo trae TODO EL ANIO EN CURSO y reemplaza al anterior, porque la
 * Torre compara periodos y necesita el historial completo.
 */
import * as XLSX from 'xlsx';
import { repartirHoras, unidadesDeTexto, mapaUnidadPorRuta, unidadDeParada } from './unidadesDelViaje';
import { costoTercerizadoPorHoras } from './costoTercerizado';

type Prisma = any;

const TZ = 'America/Argentina/Buenos_Aires';

/** Fecha sin hora, al mediodia UTC, para que Excel no la corra un dia. */
function soloFecha(f: Date | null | undefined): Date | null {
    if (!f) return null;
    const ymd = new Intl.DateTimeFormat('en-CA', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(f));
    const [a, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(a, m - 1, d, 12, 0, 0));
}

/** "HH:MM" en hora de Buenos Aires. Vacio si no hay dato. */
function hora(f: Date | null | undefined): string {
    if (!f) return '';
    return new Intl.DateTimeFormat('es-AR', {
        timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(f));
}

/** Horas con dos decimales entre dos momentos. null si falta alguno.
 *  Se deja para poder sumar y promediar en Excel; lo que se lee es la
 *  columna en horas y minutos. */
function duracionHoras(desde: Date | null | undefined, hasta: Date | null | undefined): number | null {
    if (!desde || !hasta) return null;
    const h = (new Date(hasta).getTime() - new Date(desde).getTime()) / 3600000;
    return h > 0 ? Math.round(h * 100) / 100 : null;
}

/** La misma duracion escrita como se lee: "8 h 32 min". Menos de una hora
 *  queda en minutos ("18 min"), que antes salia como 0,31. No se corta a las
 *  48 h: un viaje que cruza la medianoche se muestra entero ("26 h 15 min")
 *  en vez de quedar vacio. */
function duracionHm(desde: Date | null | undefined, hasta: Date | null | undefined): string {
    if (!desde || !hasta) return '';
    const ms = new Date(hasta).getTime() - new Date(desde).getTime();
    if (!(ms > 0)) return '';
    const min = Math.round(ms / 60000);
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (!h) return `${m} min`;
    if (!m) return `${h} h`;
    return `${h} h ${m} min`;
}

function numero(v: any): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

const siNo = (v: any): string => (v === true ? 'Si' : v === false ? 'No' : '');

/** Nombre legible del estado del viaje. */
function estadoViaje(status: string | null | undefined, cerrado: boolean): string {
    const s = String(status || '').toUpperCase();
    if (s === 'COMPLETED' || s === 'RETURNED') return 'Cerrado';
    if (s === 'CANCELLED') return 'Cancelado';
    if (cerrado) return 'Cerrado';
    if (s === 'OUT_OF_PLANT') return 'En curso';
    return 'Sin cerrar';
}

// ─────────────────────────── Las cinco hojas ───────────────────────────

/** Cuentas que existen solo para probar la app. Lo que hagan no se le imputa
 *  a nadie: queda afuera de los reportes, las estadisticas y los costos.
 *  Se compara sin distinguir mayusculas, asi que "juan" tapa tambien a "JUAN". */
export const CUENTAS_DE_PRUEBA = ['juan'];

/** true si esa cuenta de la app es de prueba. */
export function esCuentaDePrueba(usuario: any): boolean {
    const u = String(usuario || '').trim().toLowerCase();
    return !!u && CUENTAS_DE_PRUEBA.includes(u);
}

/** Saca de una lista de viajes los que son de una cuenta de prueba. */
export function sinViajesDePrueba(viajes: any[]): any[] {
    return viajes.filter((t) => !esCuentaDePrueba(t?.assignedMobileUser) && !esCuentaDePrueba(t?.driver));
}

export async function filasViajes(prisma: Prisma, desde: Date, hasta: Date) {
    return filasViajesDe(prisma, { date: { gte: desde, lte: hasta } });
}

/** Los mismos viajes, pero eligiendo cuales por id. Lo usa el export de la web,
 *  que manda exactamente los que el operador tiene en pantalla. */
/** Las filas para el exportable: ademas de las partes por unidad, la fila del
 *  viaje entero, que es la que se ve en planificacion. */
/** Las mismas filas que el Excel de viajes, para los viajes entre dos fechas. */
export async function filasViajesEntre(prisma: Prisma, desde: Date, hasta: Date) {
    return filasViajesDe(prisma, { date: { gte: desde, lte: hasta } }, true);
}

export async function filasViajesPorIds(prisma: Prisma, ids: number[]) {
    if (!ids.length) return [];
    return filasViajesDe(prisma, { id: { in: ids } }, true);
}

/** Unidades de negocio que NO se reparten en una localidad.
 *
 *  DESARROLLO no es un reparto a establecimientos: no tiene sentido pedirle
 *  una localidad, y dejarla en blanco en el Excel parecia un dato faltante.
 *  Por eso en vez de vacio se escribe la explicacion.
 *
 *  OJO: esto vale para la LOCALIDAD, no para el partido. Un desarrollo si se
 *  ubica en un partido -- es la unidad geografica con la que se maneja -- asi
 *  que esa columna va con su valor como cualquier otro viaje. */
export const UNIDADES_SIN_LOCALIDAD = ['DESARROLLO'];

/** El viaje pertenece a una unidad que no lleva localidad.
 *
 *  Solo cuenta si es la UNICA unidad. Combinada con otra (SAE + DESARROLLO,
 *  por ejemplo) el viaje si reparte en algun lado y la localidad hace falta.
 *  El campo guarda las unidades separadas por coma: "SAE, RETIRO". */
export function sinLocalidadPorUnidad(businessUnit: string | null | undefined): boolean {
    const lista = String(businessUnit ?? '')
        .split(',')
        .map((x) => x.trim().toUpperCase())
        .filter(Boolean);
    if (lista.length !== 1) return false;
    // Vale tambien para las abiertas por partido: DESARROLLO LOMAS sigue sin
    // repartir en una localidad. Se compara por el principio del nombre para
    // no tener que listarlas una por una cada vez que se abre otra.
    return UNIDADES_SIN_LOCALIDAD.some((u) => lista[0] === u || lista[0].startsWith(u + ' '));
}

/** Lo que va en la columna Localidad cuando la unidad no lleva. El Partido
 *  NO usa esto: un desarrollo igual pertenece a un partido. */
export const TEXTO_SIN_LOCALIDAD = 'No aplica \u2014 DESARROLLO no lleva localidad';

const MESES_LIBRO = ['01 Enero', '02 Febrero', '03 Marzo', '04 Abril', '05 Mayo', '06 Junio',
    '07 Julio', '08 Agosto', '09 Septiembre', '10 Octubre', '11 Noviembre', '12 Diciembre'];

/** Nombre del mes de una fecha, para que la dinamica agrupe por texto. */
export function mesDeFecha(f: Date | null): string {
    return f ? MESES_LIBRO[new Date(f).getUTCMonth()] : '';
}

/** "R8 2:10 - R12 1:45 - vuelta 0:35".
 *
 *  Vacio cuando el viaje hizo una sola ruta: ahi la columna "Duracion horas",
 *  que es el total, ya lo dice todo. */
function detalleDeTramos(tramos: any[]): string {
    const lista = (tramos || []).filter((t) => t.inicio && t.fin);
    const rutas = lista.filter((t) => t.ruta !== 'VUELTA AL DEPOSITO');
    if (rutas.length < 2) return '';
    const hm = (t: any) => {
        const min = Math.round((new Date(t.fin).getTime() - new Date(t.inicio).getTime()) / 60000);
        if (min <= 0) return '0:00';
        return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
    };
    return lista
        .map((t) => `${t.ruta === 'VUELTA AL DEPOSITO' ? 'vuelta' : t.ruta} ${hm(t)}`)
        .join(' · ');
}

/** El costo de los tercerizados que hicieron dos o mas viajes en el dia,
 *  repartido por horas. Mira TODOS los viajes de esos dias, no solo los que se
 *  estan exportando: si el filtro deja afuera el otro viaje del chofer, el
 *  reparto tiene que seguir siendo el mismo. */
async function costoDeTercerizadosConVariosViajes(prisma: Prisma, viajes: any[]): Promise<Map<number, number>> {
    const esTerc = (t: any) => String(t?.contractType || '').trim().toLowerCase() === 'tercerizado';
    const terc = viajes.filter(esTerc);
    if (!terc.length) return new Map();
    const fechas = terc.map((t) => new Date(t.date).getTime()).filter(Number.isFinite);
    const margen = 36 * 3600 * 1000;
    const yaEstan = new Set(viajes.map((t) => t.id));
    let otros: any[] = [];
    try {
        otros = await prisma.trip.findMany({
            where: {
                date: { gte: new Date(Math.min(...fechas) - margen), lte: new Date(Math.max(...fechas) + margen) },
                contractType: { equals: 'Tercerizado', mode: 'insensitive' }
            },
            select: {
                id: true, date: true, driver: true, contractType: true, value: true,
                observations: true, notes: true, pagaAparte: true, startedAt: true, completedAt: true,
                linkedRoute: { select: { actualStartTime: true, actualEndTime: true } }
            }
        });
    } catch { /* sin el contexto se reparte con lo que hay */ }
    const todos = [...viajes, ...otros.filter((t) => !yaEstan.has(t.id))];
    return costoTercerizadoPorHoras(todos.map((t: any) => ({
        id: t.id,
        fecha: t.date,
        chofer: t.driver,
        tercerizado: esTerc(t),
        valor: Number(t.value) || 0,
        horas: duracionHoras(t.linkedRoute?.actualStartTime || t.startedAt, t.linkedRoute?.actualEndTime || t.completedAt) || 0,
        texto: `${t.observations || ''} ${t.notes || ''}`,
        pagaAparte: t.pagaAparte === true
    })));
}

/** `conPadres` agrega, antes de las partes de un viaje repartido, la fila del
 *  viaje entero. El reporte semanal de la Torre NO la quiere: suma sus filas y
 *  el padre haria contar todo dos veces. */
async function filasViajesDe(prisma: Prisma, where: any, conPadres = false) {
    const viajes = await prisma.trip.findMany({
        where,
        include: {
            linkedRoute: {
                select: {
                    actualStartTime: true, actualEndTime: true, totalKm: true,
                    vehicle: { select: { plate: true } },
                    // ruta y horarios: con eso se sabe de que unidad es cada
                    // parada y cuantas horas le tocan
                    stops: {
                        select: {
                            status: true, isReturnToBase: true, sequence: true,
                            ruta: true, actualArrival: true, actualDeparture: true
                        }
                    }
                }
            },
            // Las horas de cada ruta del viaje, para la columna del detalle
            tramos: { orderBy: { orden: 'asc' } }
        },
        orderBy: { date: 'asc' }
    });
    const unidadPorRuta = await mapaUnidadPorRuta(prisma as any);
    const costoDelDia = await costoDeTercerizadosConVariosViajes(prisma, viajes as any[]);
    return sinViajesDePrueba(viajes as any[]).flatMap((t: any) => {
        const r = t.linkedRoute;
        const paradas = (r?.stops || []).filter((s: any) => !s.isReturnToBase);
        const entregadas = paradas.filter((s: any) => String(s.status).toUpperCase() === 'COMPLETED').length;
        const noEntregadas = paradas.filter((s: any) => String(s.status).toUpperCase() === 'UNDELIVERABLE').length;
        const fila: any = {
            'ID viaje': t.id,
            'Fecha': soloFecha(t.date),
            'Reparto': t.reparto || '',
            // Lo que el sistema guarda como "zone" es la LOCALIDAD del viaje.
            // Si la unidad no lleva localidad, se dice con todas las letras: en
            // blanco parecia un dato que alguien se olvido de cargar.
            'Localidad': sinLocalidadPorUnidad(t.businessUnit) ? TEXTO_SIN_LOCALIDAD : (t.zone || ''),
            // La subzona la pone el sistema segun el reparto; no se edita a mano
            'Subzona': t.subzona || '',
            'Unidad de negocio': t.businessUnit || '',
            'Contrato': t.contractType || '',
            'Proveedor': t.provider || '',
            'Chofer': t.driver || '',
            'Auxiliar 1': t.auxiliar || '',
            'Auxiliar 2': t.auxiliar2 || '',
            'Auxiliar 3': t.auxiliar3 || '',
            'Patente': r?.vehicle?.plate || t.vehicle || '',
            'Tipo de vehiculo': t.vehicleType || '',
            'Vuelta': numero(t.vuelta),
            'Refrigerado': siNo(t.isRefrigerated),
            'Temperatura': numero(t.temperature),
            'Estado': estadoViaje(t.status, !!r?.actualEndTime),
            'Salida deposito': hora(r?.actualStartTime || t.startedAt),
            'Llegada deposito': hora(r?.actualEndTime || t.completedAt),
            'Duracion real': duracionHm(r?.actualStartTime || t.startedAt, r?.actualEndTime || t.completedAt),
            'Duracion horas': duracionHoras(r?.actualStartTime || t.startedAt, r?.actualEndTime || t.completedAt),
            'Paradas planificadas': paradas.length,
            'Paradas entregadas': entregadas,
            'Paradas no entregadas': noEntregadas,
            'Km recorridos': numero(r?.totalKm),
            // Tercerizado con dos o mas viajes en el dia: el costo del dia
            // repartido por horas (ver costoTercerizado.ts). Si no, el cargado.
            'Costo': costoDelDia.has(t.id) ? costoDelDia.get(t.id)! : numero(t.value),
            'Estado de pago': t.paymentStatus || '',
            'Fecha de pago': soloFecha(t.paymentDate),
            // Al FINAL y nunca en el medio: la plantilla tiene una tabla dinamica
            // que referencia los campos por numero de posicion, asi que insertar
            // una columna en el medio desalinea el informe entero.
            'Horas por ruta': detalleDeTramos(t.tramos),
            'Unidades del viaje': '',
            'Reparto de horas': ''
        };
        // Minutos enteros, redondeados igual que la pantalla ("REAL 4 h 35 min").
        // El Excel de viajes muestra la duracion en horas:minutos con esto; las
        // 'Duracion horas' (decimales) quedan para la Torre y la dinamica.
        fila._minutos = minutosEntre(r?.actualStartTime || t.startedAt, r?.actualEndTime || t.completedAt);

        // ── Un viaje que reparte para varias unidades sale en varias filas ──
        const unidades = unidadesDeTexto(t.businessUnit);
        // Un viaje de una sola unidad ya es su propia fila entera.
        if (unidades.length < 2) return [{ ...fila, _tipo: 'unico' }];

        const inicio = r?.actualStartTime || t.startedAt;
        const fin = r?.actualEndTime || t.completedAt;
        const horasTotales = Number(fila['Duracion horas']) || 0;
        const reparto = repartirHoras(
            { businessUnit: t.businessUnit, stops: (r?.stops || []) as any, tramos: t.tramos as any, inicio, fin, unidadesAMano: t.unidadesAMano },
            unidadPorRuta,
            horasTotales
        );

        // Todo lo que se SUMA se reparte; si no, un viaje de dos unidades
        // contaria el doble de costo, de km y de paradas en cualquier total.
        const conUnidad = (s: any) => unidadDeParada(s, unidadPorRuta, unidades);
        const deLaUnidad = (u: string) => paradas.filter((s: any) => conUnidad(s) === u);
        // Las filas tienen que cubrir TODAS las paradas del viaje. Si una
        // parada no se puede atribuir (su ruta no tiene unidad cargada) cae en
        // SIN UNIDAD, y esa fila tiene que existir igual: si no, esas paradas
        // desaparecen del reporte sin que nadie se entere. Que se vea raro es
        // justamente lo que avisa que falta cargar una unidad.
        const claves = [...new Set([
            ...Object.keys(reparto.horas),
            ...Object.keys(reparto.paradas),
            ...unidades
        ])];

        // Los minutos de las partes suman EXACTO los del viaje (si no, en el
        // Excel 2:53 + 1:43 da 4:36 y el viaje dice 4:35).
        const minutosDeParte = repartirMinutos(fila._minutos, claves.map((u) => reparto.horas[u] || 0));
        const partes = claves.map((u, i) => {
            const horas = reparto.horas[u] || 0;
            const parte = horasTotales > 0 ? horas / horasTotales : 1 / claves.length;
            const mias = deLaUnidad(u);
            return {
                ...fila,
                _minutos: minutosDeParte[i],
                'Unidad de negocio': u,
                'Duracion real': hmDeHoras(horas),
                'Duracion horas': redondear2(horas),
                'Paradas planificadas': mias.length,
                'Paradas entregadas': mias.filter((x: any) => String(x.status).toUpperCase() === 'COMPLETED').length,
                'Paradas no entregadas': mias.filter((x: any) => String(x.status).toUpperCase() === 'UNDELIVERABLE').length,
                'Km recorridos': fila['Km recorridos'] === '' ? '' : redondear2(Number(fila['Km recorridos'] || 0) * parte),
                'Costo': fila['Costo'] === '' ? '' : redondear2(Number(fila['Costo'] || 0) * parte),
                // Para poder ver de un vistazo que esta fila es una parte
                'Unidades del viaje': t.businessUnit || '',
                'Reparto de horas': reparto.metodo,
                _tipo: 'hijo'
            };
        });
        if (!conPadres) return partes;
        // La fila del viaje entero va primero y sus partes cuelgan de ella.
        return [{ ...fila, _tipo: 'padre', 'Reparto de horas': reparto.metodo }, ...partes];
    });
}

/** Minutos enteros entre dos horarios (null si falta alguno o no avanza). */
function minutosEntre(desde: Date | null | undefined, hasta: Date | null | undefined): number | null {
    if (!desde || !hasta) return null;
    const min = Math.round((new Date(hasta).getTime() - new Date(desde).getTime()) / 60000);
    return min > 0 ? min : null;
}

/** Reparte `total` minutos en proporcion a `pesos`, en enteros que suman
 *  exactamente `total` (a los restos mas grandes les toca el minuto que sobra). */
export function repartirMinutos(total: number | null, pesos: number[]): (number | null)[] {
    if (!total || !pesos.length) return pesos.map(() => null);
    const suma = pesos.reduce((a, p) => a + Math.max(p, 0), 0);
    const exactos = pesos.map((p) => suma > 0 ? total * Math.max(p, 0) / suma : total / pesos.length);
    const enteros = exactos.map(Math.floor);
    let faltan = total - enteros.reduce((a, n) => a + n, 0);
    const orden = exactos.map((x, i) => ({ i, resto: x - Math.floor(x) })).sort((a, b) => b.resto - a.resto);
    for (const o of orden) { if (faltan <= 0) break; enteros[o.i]++; faltan--; }
    return enteros.map((n) => n > 0 ? n : null);
}

/** Horas decimales a "5:30", para la columna Duracion real de las filas
 *  repartidas (la original sale de dos horarios, estas de un numero). */
function hmDeHoras(h: number): string {
    if (!Number.isFinite(h) || h <= 0) return '';
    const min = Math.round(h * 60);
    return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
}

function redondear2(n: number): number {
    return Math.round((Number(n) || 0) * 100) / 100;
}

/** Los tipos de envase, en un solo lugar para que la app, los reportes y el
 *  TMS hablen del mismo dato. Tres llevan el nombre del proveedor del envase
 *  (Peco, Plasticos, Burzaco) y dos son envases propios (la jaula y los
 *  cajones del deposito). El orden es el que ve el chofer.
 *  `dej` y `rec` son los nombres de las columnas de Stop. */
export const TIPOS_DE_ENVASE = [
    { clave: 'peco', nombre: 'PECO', dej: 'cratesDeliveredPeco', rec: 'cratesRecoveredPeco' },
    { clave: 'plasticos', nombre: 'PLASTICOS', dej: 'cratesDeliveredPlasticos', rec: 'cratesRecoveredPlasticos' },
    { clave: 'burzaco', nombre: 'BURZACO', dej: 'cratesDeliveredBurzaco', rec: 'cratesRecoveredBurzaco' },
    { clave: 'jaula', nombre: 'JAULA', dej: 'cratesDeliveredJaula', rec: 'cratesRecoveredJaula' },
    { clave: 'deposito', nombre: 'CAJONES DEL DEPOSITO', dej: 'cratesDeliveredDeposito', rec: 'cratesRecoveredDeposito' }
] as const;

/** Suma de todos los tipos. null si ninguno tiene dato cargado, para no
 *  confundir "no lo cargo" con "cargo cero". */
export function sumaDeLosTipos(fila: any, cual: 'dej' | 'rec'): number | null {
    let total: number | null = null;
    for (const p of TIPOS_DE_ENVASE) {
        const v = fila?.[p[cual]];
        if (v == null) continue;
        total = (total || 0) + Number(v);
    }
    return total;
}

/**
 * Una fila por movimiento de envases: "Salida" = lo que el chofer dejo,
 * "Entrada" = lo que retiro. Cada fila dice en QUE ESCUELA fue y de QUE TIPO
 * era el envase, que es el dato que falta en la planilla que se carga a mano.
 */
export async function filasCajones(prisma: Prisma, desde: Date, hasta: Date) {
    const paradas = await prisma.stop.findMany({
        where: {
            route: { date: { gte: desde, lte: hasta } },
            OR: [{ cratesDelivered: { not: null } }, { cratesRecovered: { not: null } }]
        },
        select: {
            cratesDelivered: true, cratesRecovered: true, cratesUpdatedAt: true,
            cratesDeliveredPeco: true, cratesRecoveredPeco: true,
            cratesDeliveredPlasticos: true, cratesRecoveredPlasticos: true,
            cratesDeliveredBurzaco: true, cratesRecoveredBurzaco: true,
            cratesDeliveredJaula: true, cratesRecoveredJaula: true,
            cratesDeliveredDeposito: true, cratesRecoveredDeposito: true,
            actualArrival: true, sequence: true,
            client: { select: { name: true, address: true, localidad: true, partido: true } },
            route: {
                select: {
                    date: true, tripId: true,
                    driver: { select: { fullName: true, username: true } },
                    trip: { select: { reparto: true, driver: true, businessUnit: true } }
                }
            }
        },
        orderBy: { id: 'asc' }
    });
    const filas: any[] = [];
    for (const p of paradas) {
        // Las paradas de la cuenta de prueba no cuentan.
        if (esCuentaDePrueba(p.route?.driver?.username) || esCuentaDePrueba(p.route?.trip?.driver)) continue;
        const base = {
            'Fecha': soloFecha(p.route?.date),
            'ID viaje': p.route?.tripId ?? null,
            'Reparto': p.route?.trip?.reparto || '',
            'Unidad de negocio': p.route?.trip?.businessUnit || '',
            'Chofer': p.route?.trip?.driver || p.route?.driver?.fullName || p.route?.driver?.username || '',
            'Establecimiento': p.client?.name || '',
            'Direccion': p.client?.address || '',
            'Localidad': p.client?.localidad || '',
            'Partido': p.client?.partido || '',
            'Orden de parada': p.sequence,
            'Hora de la parada': hora(p.actualArrival),
            // El chofer puede volver mas tarde a buscar los envases con la
            // entrega ya cerrada: esta columna delata ese retiro tardio.
            'Ultima carga de envases': hora(p.cratesUpdatedAt)
        };
        // Una fila por tipo de envase y por sentido. Las cantidades en cero no
        // se exportan: ensucian la planilla y no son un movimiento.
        let abierto = false;
        for (const tipo of TIPOS_DE_ENVASE) {
            const dej = (p as any)[tipo.dej];
            const rec = (p as any)[tipo.rec];
            if (dej == null && rec == null) continue;
            abierto = true;
            const fila = { ...base, 'Tipo de envase': tipo.nombre };
            if (Number(dej) > 0) filas.push({ ...fila, 'Tipo de movimiento': 'Salida', 'Cantidad': Number(dej) });
            if (Number(rec) > 0) filas.push({ ...fila, 'Tipo de movimiento': 'Entrada', 'Cantidad': Number(rec) });
        }
        // Paradas viejas, cargadas antes de que se separara por tipo de envase:
        // se exportan igual, con el tipo sin identificar.
        if (!abierto) {
            const sinTipo = { ...base, 'Tipo de envase': 'SIN IDENTIFICAR' };
            if (p.cratesDelivered != null) filas.push({ ...sinTipo, 'Tipo de movimiento': 'Salida', 'Cantidad': p.cratesDelivered });
            if (p.cratesRecovered != null) filas.push({ ...sinTipo, 'Tipo de movimiento': 'Entrada', 'Cantidad': p.cratesRecovered });
        }
    }
    return filas;
}

/** Minutos desde medianoche de un "HH:MM" cargado a mano. null si no se entiende. */
function minutosDeTexto(v: any): number | null {
    const m = String(v ?? '').trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    return h < 24 && min < 60 ? h * 60 + min : null;
}

/** Minutos desde medianoche de una fecha, en hora de Buenos Aires. */
function minutosDeFecha(f: Date | null | undefined): number | null {
    const t = hora(f);
    return t ? minutosDeTexto(t) : null;
}

/**
 * Una fila por parada. A diferencia del archivo de cajones -que solo trae las
 * paradas donde se movieron envases-, este trae TODAS, con la hora real de
 * llegada y la ventana horaria que tiene cargada el establecimiento. Con eso la
 * Torre puede medir el cumplimiento de horario de entrega contra el compromiso
 * de cada escuela y no contra una hora inventada.
 */
export async function filasParadas(prisma: Prisma, desde: Date, hasta: Date) {
    const paradas = await prisma.stop.findMany({
        where: { route: { date: { gte: desde, lte: hasta } } },
        select: {
            sequence: true, plannedSequence: true, plannedEta: true,
            actualArrival: true, actualDeparture: true, status: true,
            reasonCode: true, retryCount: true, isReturnToBase: true, ruta: true,
            client: {
                select: {
                    name: true, localidad: true, partido: true, tipo: true,
                    timeWindowStart: true, timeWindowEnd: true
                }
            },
            route: {
                select: {
                    date: true, tripId: true,
                    driver: { select: { fullName: true, username: true } },
                    trip: { select: { reparto: true, driver: true, businessUnit: true, vuelta: true } }
                }
            }
        },
        orderBy: [{ routeId: 'asc' }, { sequence: 'asc' }]
    });
    return paradas
        .filter((p: any) => !esCuentaDePrueba(p.route?.driver?.username) && !esCuentaDePrueba(p.route?.trip?.driver))
        .map((p: any) => {
            const llegada = minutosDeFecha(p.actualArrival);
            const inicio = minutosDeTexto(p.client?.timeWindowStart);
            const fin = minutosDeTexto(p.client?.timeWindowEnd);
            // "Dentro de ventana" se decide acá, donde vive la ventana. Si al
            // establecimiento no le cargaron horario, queda en blanco: no es un
            // incumplimiento, es un dato que falta.
            const dentro =
                llegada === null || (inicio === null && fin === null)
                    ? ''
                    : (inicio === null || llegada >= inicio) && (fin === null || llegada <= fin)
                      ? 'Si'
                      : 'No';
            return {
                'Fecha': soloFecha(p.route?.date),
                'ID viaje': p.route?.tripId ?? null,
                'Reparto': p.route?.trip?.reparto || '',
                'Unidad de negocio': p.route?.trip?.businessUnit || '',
                'Ruta': p.ruta || '',
                'Vuelta': numero(p.route?.trip?.vuelta),
                'Chofer': p.route?.trip?.driver || p.route?.driver?.fullName || p.route?.driver?.username || '',
                'Establecimiento': p.client?.name || '',
                'Tipo de establecimiento': p.client?.tipo || '',
                'Localidad': p.client?.localidad || '',
                'Partido': p.client?.partido || '',
                'Orden de parada': p.sequence,
                'Orden planificado': p.plannedSequence ?? null,
                'Estado': p.status || '',
                'Ventana inicio': p.client?.timeWindowStart || '',
                'Ventana fin': p.client?.timeWindowEnd || '',
                'Hora planificada': hora(p.plannedEta),
                'Hora de llegada': hora(p.actualArrival),
                'Hora de salida': hora(p.actualDeparture),
                'Dentro de ventana': dentro,
                'Motivo': p.reasonCode || '',
                'Reintentos': p.retryCount ?? 0,
                'Vuelta al deposito': siNo(p.isReturnToBase)
            };
        });
}

export async function filasMantenimiento(prisma: Prisma, anio: number) {
    const regs = await prisma.maintenanceRecord.findMany({ orderBy: { date: 'asc' } });
    return regs
        .filter((m: any) => !m.date || String(m.date).startsWith(String(anio)))
        .map((m: any) => ({
            'Fecha': m.date ? soloFecha(new Date(m.date)) : null,
            'Patente': m.plate || '',
            'Categoria': m.category || '',
            'Mes': m.month || '',
            'Trabajo realizado': m.workDone || '',
            'Taller o proveedor': m.workshop || '',
            'Kilometros': numero(m.mileage),
            'Costo': numero(m.cost),
            'Notas': m.notes || ''
        }));
}

export async function filasFlota(prisma: Prisma) {
    const autos = await prisma.vehicle.findMany({ orderBy: { plate: 'asc' } });
    return autos.map((v: any) => ({
        'Patente': v.plate,
        'Modelo': v.model || '',
        'Tipo de unidad': v.vehicleType || '',
        'Contrato': v.contractType || '',
        'Estado': v.status || '',
        'Chofer habitual': v.driverName || '',
        'Refrigerado': siNo(v.isRefrigerated),
        'Combustible': v.fuelType || '',
        'Km actual': numero(v.currentKm),
        'Marca': v.brand || '',
        'Anio': numero(v.year),
        'Vence VTV': soloFecha(v.vtvExpiry),
        'Vence seguro': soloFecha(v.insuranceExpiry),
        'Vence SENASA': soloFecha(v.senasaExpiry),
        'Bromatologia': v.bromatologia || '',
        'Vence licencia del chofer': v.driverLicense || '',
        'Motor': v.motor || '',
        'Chasis': v.chasis || ''
    }));
}

export async function filasIncidencias(prisma: Prisma, desde: Date, hasta: Date) {
    const todas = await prisma.incident.findMany({
        where: { createdAt: { gte: desde, lte: hasta } },
        include: { driver: { select: { fullName: true, username: true } } },
        orderBy: { createdAt: 'asc' }
    });
    const incs = todas.filter((i: any) => !esCuentaDePrueba(i.driver?.username));
    const ids = [...new Set(incs.map((i: any) => i.tripId).filter((x: any) => x != null))] as number[];
    const viajes = ids.length
        ? await prisma.trip.findMany({ where: { id: { in: ids } }, select: { id: true, reparto: true, businessUnit: true } })
        : [];
    const porId = new Map(viajes.map((t: any) => [t.id, t]));
    return incs.map((i: any) => {
        const t: any = i.tripId != null ? porId.get(i.tripId) : null;
        return {
            'Fecha': soloFecha(i.createdAt),
            'Hora': hora(i.createdAt),
            'ID viaje': i.tripId ?? null,
            'Reparto': t?.reparto || '',
            'Unidad de negocio': t?.businessUnit || '',
            'Tipo': i.type || '',
            'Descripcion': i.description || '',
            'Chofer': i.driver?.fullName || i.driver?.username || '',
            'Estado': String(i.status).toUpperCase() === 'CLOSED' ? 'Cerrada' : 'Abierta',
            'Resolucion': i.resolution || '',
            'Fecha de cierre': soloFecha(i.closedAt)
        };
    });
}

// ─────────────────────────── Armado de los Excel ───────────────────────────

export type ArchivoReporte = { nombre: string; hoja: string; filas: any[]; buffer: Buffer };

/** Un Excel de una sola hoja. Sin filas vacias arriba ni nada raro. */
function aExcel(hoja: string, filas: any[], columnas: string[]): Buffer {
    // json_to_sheet agrega al final toda clave que no este en `columnas`:
    // `_minutos` es solo para el Excel de viajes de la web, no para la Torre.
    const limpias = filas.map(({ _minutos, ...f }: any) => f);
    const ws = limpias.length
        ? XLSX.utils.json_to_sheet(limpias, { header: columnas, cellDates: true })
        : XLSX.utils.aoa_to_sheet([columnas]);
    ws['!cols'] = columnas.map((c) => ({ wch: Math.min(Math.max(c.length + 2, 10), 34) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, hoja);
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
}

/** Encabezados en un orden fijo: si un mes no hay datos, las columnas siguen estando. */
const COLUMNAS: Record<string, string[]> = {
    viajes: ['ID viaje', 'Fecha', 'Reparto', 'Localidad', 'Subzona', 'Unidad de negocio', 'Contrato', 'Proveedor',
        'Chofer', 'Auxiliar 1', 'Auxiliar 2', 'Auxiliar 3', 'Patente', 'Tipo de vehiculo', 'Vuelta', 'Refrigerado',
        'Temperatura', 'Estado', 'Salida deposito', 'Llegada deposito', 'Duracion real', 'Duracion horas', 'Paradas planificadas',
        'Paradas entregadas', 'Paradas no entregadas', 'Km recorridos', 'Costo', 'Estado de pago', 'Fecha de pago',
        'Horas por ruta', 'Unidades del viaje', 'Reparto de horas'],
    cajones: ['Fecha', 'ID viaje', 'Reparto', 'Unidad de negocio', 'Chofer', 'Establecimiento', 'Direccion',
        'Localidad', 'Partido', 'Orden de parada', 'Tipo de movimiento', 'Tipo de envase', 'Cantidad', 'Hora de la parada',
        'Ultima carga de envases'],
    mantenimiento: ['Fecha', 'Patente', 'Categoria', 'Mes', 'Trabajo realizado', 'Taller o proveedor',
        'Kilometros', 'Costo', 'Notas'],
    flota: ['Patente', 'Modelo', 'Marca', 'Anio', 'Tipo de unidad', 'Contrato', 'Estado', 'Chofer habitual',
        'Refrigerado', 'Combustible', 'Km actual', 'Vence VTV', 'Vence seguro', 'Vence SENASA', 'Bromatologia',
        'Vence licencia del chofer', 'Motor', 'Chasis'],
    incidencias: ['Fecha', 'Hora', 'ID viaje', 'Reparto', 'Unidad de negocio', 'Tipo', 'Descripcion', 'Chofer',
        'Estado', 'Resolucion', 'Fecha de cierre'],
    paradas: ['Fecha', 'ID viaje', 'Reparto', 'Unidad de negocio', 'Ruta', 'Vuelta', 'Chofer', 'Establecimiento',
        'Tipo de establecimiento', 'Localidad', 'Partido', 'Orden de parada', 'Orden planificado', 'Estado',
        'Ventana inicio', 'Ventana fin', 'Hora planificada', 'Hora de llegada', 'Hora de salida',
        'Dentro de ventana', 'Motivo', 'Reintentos', 'Vuelta al deposito']
};

/** Los seis archivos del anio en curso, listos para subir. */
export async function armarReporte(prisma: Prisma, anio?: number): Promise<ArchivoReporte[]> {
    const a = anio || new Date().getFullYear();
    // Todo el anio: la Torre compara periodos y necesita el historial entero.
    const desde = new Date(Date.UTC(a, 0, 1, 0, 0, 0));
    const hasta = new Date(Date.UTC(a, 11, 31, 23, 59, 59));

    const [viajes, cajones, paradas, mantenimiento, flota, incidencias] = await Promise.all([
        filasViajes(prisma, desde, hasta),
        filasCajones(prisma, desde, hasta),
        // Las paradas van de a una fila cada una: un anio entero son decenas de
        // miles y el proceso se infla al armar el Excel. Medio anio alcanza de
        // sobra para el indicador de horario de entrega, que se mira por mes.
        filasParadas(prisma, new Date(Math.max(desde.getTime(), Date.now() - 180 * 24 * 3600 * 1000)), hasta),
        filasMantenimiento(prisma, a),
        filasFlota(prisma),
        filasIncidencias(prisma, desde, hasta)
    ]);

    const armar = (clave: string, nombre: string, hoja: string, filas: any[]): ArchivoReporte => ({
        nombre, hoja, filas, buffer: aExcel(hoja, filas, COLUMNAS[clave])
    });

    return [
        armar('viajes', `TMS VIAJES ${a}.xlsx`, 'Viajes', viajes),
        armar('cajones', `TMS CAJONES ${a}.xlsx`, 'Cajones con seña', cajones),
        armar('paradas', `TMS PARADAS ${a}.xlsx`, 'Paradas', paradas),
        armar('mantenimiento', `TMS MANTENIMIENTO ${a}.xlsx`, 'Mantenimiento', mantenimiento),
        armar('flota', `TMS FLOTA.xlsx`, 'Flota', flota),
        armar('incidencias', `TMS INCIDENCIAS ${a}.xlsx`, 'Incidencias', incidencias)
    ];
}
