/* ============================================================================
 * ASISTENTE IA DE VIAJES: DONDE SE GUARDAN SESIONES, MENSAJES Y PROPUESTAS
 * ============================================================================
 * Dos versiones con el mismo comportamiento:
 *  - crearAlmacenPrisma: guarda en las tablas AsistenteSesion,
 *    AsistenteMensaje y AsistentePropuesta (prisma/schema.prisma).
 *  - crearAlmacenMemoria: lo mismo en memoria, para las pruebas
 *    (scripts/probar_asistente.ts) sin tocar la base.
 *
 * Las dos guardan "filas" con la misma forma (JSON como texto, fechas como
 * Date) y las pasan por las mismas funciones para devolverlas, asi lo que
 * sale de una sale igual de la otra.
 *
 * Reglas:
 *  - El contenido de cada mensaje se guarda con JSON.stringify y vuelve con
 *    JSON.parse, tal cual (incluidos los bloques thinking: la API los quiere
 *    sin tocar).
 *  - Cada mensaje lleva un numero de orden dentro de su sesion (1, 2, 3...).
 *    Para que dos mensajes de la misma sesion no saquen el mismo numero, en
 *    Prisma se "toca" primero la sesion dentro de una transaccion: esa fila
 *    queda trabada hasta que termina, y el segundo espera al primero.
 *  - Agregar un mensaje mueve la fecha de actualizacion de la sesion y copia
 *    al mensaje quien es el duenio de la sesion (para el limite diario).
 *  - mensajesDeHoy cuenta lo que la persona escribio hoy (Buenos Aires).
 *    Ojo: en la API de Anthropic los resultados de las herramientas tambien
 *    viajan con rol 'user'; esos NO se cuentan, si no una sola pregunta con
 *    diez herramientas gastaria once mensajes del limite.
 *  - Una propuesta 'pendiente' cuya fecha de vencimiento ya paso se devuelve
 *    (y se guarda) como 'vencida'.
 *  - Leer algo que no existe devuelve null o []. Escribir sobre una sesion o
 *    propuesta que no existe tira un Error claro.
 *  - Todas las fechas que salen de aca van en ISO (toISOString).
 * ========================================================================= */

import { randomUUID } from 'crypto';
import type { PrismaClient, Prisma } from '@prisma/client';
import { diaBuenosAires } from '../guardasDeViaje';
import type {
    AlmacenAsistente,
    EstadoPropuesta,
    Propuesta,
    PropuestaPublica,
    RolMensaje,
    SesionResumen,
    UsuarioAsistente,
} from './tipos';

// ─────────────────────────── Filas (forma comun) ───────────────────────────

/** Una sesion tal como queda en la tabla AsistenteSesion. */
interface FilaSesion {
    id: string;
    usuarioId: string | null;
    usuario: string;
    titulo: string | null;
    fijadaEn?: Date | null;
    creadaEn: Date;
    actualizadaEn: Date;
}

/** Un mensaje tal como queda en la tabla AsistenteMensaje. */
interface FilaMensaje {
    id: string;
    sesionId: string;
    orden: number;
    rol: string;
    contenido: string;
    visible: string | null;
    tokensEntrada: number | null;
    tokensSalida: number | null;
    costoUsd?: number | null;
    modelo?: string | null;
    creadoEn: Date;
    usuarioId: string | null;
    usuario: string | null;
}

/** Una propuesta tal como queda en la tabla AsistentePropuesta. */
interface FilaPropuesta {
    id: string;
    sesionId: string;
    creadaPor: string;
    titulo: string;
    resumen: string;
    /** JSON: viajes, cambios, efectoPlata, riesgo, requiereTexto */
    datos: string;
    /** JSON: los pasos que se corren al aplicar */
    plan: string;
    huella: string;
    /** JSON de la simulacion, o null */
    simulacion: string | null;
    estado: string;
    resultado: string | null;
    aplicadaPor: string | null;
    creadaEn: Date;
    venceEn: Date;
    aplicadaEn: Date | null;
}

/** Lo minimo de una propuesta para mostrarla en la consola (sin el plan ni
 *  la simulacion, que pueden ser pesados). */
type FilaPropuestaPublica = Pick<FilaPropuesta,
    'id' | 'titulo' | 'resumen' | 'datos' | 'estado' | 'creadaEn' | 'venceEn' | 'resultado'>;

// ─────────────────────────────── Ayudas ───────────────────────────────

const ROLES: RolMensaje[] = ['user', 'assistant', 'system'];
const ESTADOS: EstadoPropuesta[] = ['pendiente', 'aplicada', 'descartada', 'vencida', 'fallida'];
const RIESGOS: Array<'bajo' | 'medio' | 'alto'> = ['bajo', 'medio', 'alto'];

/** Como aparece un resultado de herramienta adentro del JSON guardado.
 *  Si la persona escribe ese texto, JSON.stringify le escapa las comillas
 *  (\"type\":...), asi que no se confunde con un resultado de verdad. */
const MARCA_RESULTADO_HERRAMIENTA = '"type":"tool_result"';

const LIMITE_SESIONES_DEFECTO = 50;
const LIMITE_SESIONES_MAXIMO = 300;
const LARGO_MAXIMO_TITULO = 200;

/** A JSON para guardar. undefined (o algo que no se puede pasar) queda 'null'. */
function aJson(v: any): string {
    const texto = JSON.stringify(v === undefined ? null : v);
    return texto === undefined ? 'null' : texto;
}

/** De JSON guardado a valor. Si el texto no es JSON valido, vuelve el texto. */
function deJson(texto: string | null | undefined): any {
    if (texto === null || texto === undefined) return null;
    try {
        return JSON.parse(texto);
    } catch {
        return texto;
    }
}

/** Fecha a ISO. */
function iso(d: Date): string {
    return new Date(d).toISOString();
}

/** Texto a fecha; si no es una fecha valida, null. */
function fechaDeTexto(v: string | Date | null | undefined): Date | null {
    if (v === null || v === undefined || v === '') return null;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
}

/** Numero entero o null (para los tokens). */
function enteroONull(v: number | null | undefined): number | null {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return isFinite(n) ? Math.round(n) : null;
}

/** Texto o null. */
function textoONull(v: any): string | null {
    return v === null || v === undefined ? null : String(v);
}

/** Titulo de sesion limpio: sin espacios de mas, con un largo razonable.
 *  Vacio -> null. */
function limpiarTitulo(t: string | null | undefined): string | null {
    if (t === null || t === undefined) return null;
    const limpio = String(t).replace(/\s+/g, ' ').trim();
    return limpio ? limpio.slice(0, LARGO_MAXIMO_TITULO) : null;
}

/** Nombre de la persona (la sesion lo pide si o si). */
function nombreDe(usuario: UsuarioAsistente): string {
    const n = usuario && usuario.nombre ? String(usuario.nombre).trim() : '';
    return n || 'Sin nombre';
}

/** Id de la persona, o null si no se sabe. */
function idDe(usuario: UsuarioAsistente): string | null {
    return usuario && usuario.id ? String(usuario.id) : null;
}

/** Limite de la lista de sesiones: default 50, entre 1 y 300. */
function limiteDeSesiones(limite: number | undefined): number {
    const n = Math.floor(Number(limite));
    if (!isFinite(n) || n <= 0) return LIMITE_SESIONES_DEFECTO;
    return Math.min(n, LIMITE_SESIONES_MAXIMO);
}

/** El rol tiene que ser uno de los conocidos para guardarlo. */
function rolParaGuardar(rol: any): RolMensaje {
    if (ROLES.indexOf(rol) < 0) throw new Error('Rol de mensaje desconocido: ' + String(rol));
    return rol;
}

/** El estado tiene que ser uno de los conocidos para guardarlo. */
function estadoParaGuardar(estado: any): EstadoPropuesta {
    if (ESTADOS.indexOf(estado) < 0) throw new Error('Estado de propuesta desconocido: ' + String(estado));
    return estado;
}

/** Al leer: si el rol guardado es raro, se toma como 'user'. */
function rolLeido(rol: string): RolMensaje {
    return ROLES.indexOf(rol as RolMensaje) >= 0 ? rol as RolMensaje : 'user';
}

/** Al leer: si el estado guardado es raro, se toma como 'fallida'. */
function estadoLeido(estado: string): EstadoPropuesta {
    return ESTADOS.indexOf(estado as EstadoPropuesta) >= 0 ? estado as EstadoPropuesta : 'fallida';
}

/** Al leer: si el riesgo guardado es raro, se toma como 'alto' (lo mas prudente). */
function riesgoLeido(riesgo: any): 'bajo' | 'medio' | 'alto' {
    return RIESGOS.indexOf(riesgo) >= 0 ? riesgo : 'alto';
}

/** El dia 1 del mes en curso, medianoche de Buenos Aires. */
function inicioDelMesBuenosAires(ahora: Date = new Date()): Date {
    return new Date(diaBuenosAires(ahora).slice(0, 7) + '-01T00:00:00-03:00');
}

/** Un costo para guardar: numero finito y no negativo, o null. */
function costoONull(v: any): number | null {
    const x = Number(v);
    return v !== null && v !== undefined && Number.isFinite(x) && x >= 0 ? x : null;
}

/** Medianoche de hoy en Buenos Aires (UTC-3, sin horario de verano). */
function inicioDelDiaBuenosAires(ahora: Date = new Date()): Date {
    return new Date(diaBuenosAires(ahora) + 'T00:00:00-03:00');
}

/** Si el mensaje lo escribio la persona (rol user y no es un resultado de
 *  herramienta). Es lo que cuenta para el limite diario. */
function esMensajeDeLaPersona(rol: string, contenido: string): boolean {
    return rol === 'user' && contenido.indexOf(MARCA_RESULTADO_HERRAMIENTA) < 0;
}

/** Si una propuesta pendiente ya se paso de su vencimiento. */
function yaVencio(estado: string, venceEn: Date, ahora: Date = new Date()): boolean {
    return estado === 'pendiente' && venceEn.getTime() <= ahora.getTime();
}

// ───────────────────────── De fila a lo que se devuelve ─────────────────────────

function sesionAResumen(f: FilaSesion): SesionResumen {
    return {
        id: f.id,
        titulo: f.titulo,
        usuario: f.usuario,
        creadaEn: iso(f.creadaEn),
        actualizadaEn: iso(f.actualizadaEn),
        fijadaEn: f.fijadaEn ? iso(f.fijadaEn) : null,
        usuarioId: f.usuarioId,
    };
}

/** Las fijadas primero (la ultima fijada arriba); despues, la ultima tocada. */
function ordenDeLista(a: FilaSesion, b: FilaSesion): number {
    const fa = a.fijadaEn ? a.fijadaEn.getTime() : 0;
    const fb = b.fijadaEn ? b.fijadaEn.getTime() : 0;
    if (fa || fb) return fb - fa;
    return b.actualizadaEn.getTime() - a.actualizadaEn.getTime() || b.creadaEn.getTime() - a.creadaEn.getTime();
}

/** Los datos guardados de una propuesta (viajes, cambios, etc.), siempre como objeto. */
function datosDePropuesta(texto: string): any {
    const d = deJson(texto);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
}

function filaAPublica(f: FilaPropuestaPublica): PropuestaPublica {
    const d = datosDePropuesta(f.datos);
    const efecto = Number(d.efectoPlata);
    return {
        id: f.id,
        titulo: f.titulo,
        resumen: f.resumen,
        viajes: Array.isArray(d.viajes) ? d.viajes : [],
        cambios: Array.isArray(d.cambios) ? d.cambios : [],
        efectoPlata: d.efectoPlata === null || d.efectoPlata === undefined || !isFinite(efecto) ? null : efecto,
        riesgo: riesgoLeido(d.riesgo),
        requiereTexto: typeof d.requiereTexto === 'string' && d.requiereTexto ? d.requiereTexto : null,
        estado: estadoLeido(f.estado),
        creadaEn: iso(f.creadaEn),
        venceEn: iso(f.venceEn),
        resultado: resultadoParaMostrar(f.resultado),
    };
}

/** Las propuestas de antes guardaban, al final del resultado, la copia en
 *  JSON de los viajes borrados. Esa copia ya esta en la Auditoria y a la
 *  persona no le sirve: se corta ahi. */
function resultadoParaMostrar(r: string | null): string | null {
    if (r === null || r === undefined) return null;
    const corte = String(r).indexOf('---- copia para restaurar');
    return corte >= 0 ? String(r).slice(0, corte).trim() : r;
}

function filaAPropuesta(f: FilaPropuesta): Propuesta {
    const plan = deJson(f.plan);
    return {
        ...filaAPublica(f),
        sesionId: f.sesionId,
        creadaPor: f.creadaPor,
        plan: Array.isArray(plan) ? plan : [],
        huella: f.huella,
        simulacion: f.simulacion === null ? null : deJson(f.simulacion),
        aplicadaPor: f.aplicadaPor,
        aplicadaEn: f.aplicadaEn ? iso(f.aplicadaEn) : null,
    };
}

/** Arma la fila a guardar de una propuesta (valida lo indispensable). */
function propuestaAFila(p: Propuesta): FilaPropuesta {
    if (!p || !p.id) throw new Error('La propuesta no tiene id');
    if (!p.sesionId) throw new Error('La propuesta no tiene sesion');
    const venceEn = fechaDeTexto(p.venceEn);
    if (!venceEn) throw new Error('La fecha de vencimiento de la propuesta no es valida: ' + String(p.venceEn));
    const datos = {
        viajes: Array.isArray(p.viajes) ? p.viajes : [],
        cambios: Array.isArray(p.cambios) ? p.cambios : [],
        efectoPlata: p.efectoPlata === undefined ? null : p.efectoPlata,
        riesgo: p.riesgo,
        requiereTexto: p.requiereTexto === undefined ? null : p.requiereTexto,
    };
    return {
        id: String(p.id),
        sesionId: String(p.sesionId),
        creadaPor: String(p.creadaPor || 'Sin nombre'),
        titulo: String(p.titulo || ''),
        resumen: String(p.resumen || ''),
        datos: aJson(datos),
        plan: aJson(Array.isArray(p.plan) ? p.plan : []),
        huella: String(p.huella || ''),
        simulacion: p.simulacion === undefined || p.simulacion === null ? null : aJson(p.simulacion),
        estado: estadoParaGuardar(p.estado || 'pendiente'),
        resultado: textoONull(p.resultado),
        aplicadaPor: textoONull(p.aplicadaPor),
        creadaEn: fechaDeTexto(p.creadaEn) || new Date(),
        venceEn,
        aplicadaEn: fechaDeTexto(p.aplicadaEn),
    };
}

/** Los cambios pedidos sobre una propuesta, listos para guardar
 *  (solo los que vienen; undefined = no tocar). */
function cambiosDePropuesta(cambios: {
    estado?: EstadoPropuesta;
    resultado?: string | null;
    aplicadaPor?: string | null;
    aplicadaEn?: string | null;
}): Partial<Pick<FilaPropuesta, 'estado' | 'resultado' | 'aplicadaPor' | 'aplicadaEn'>> {
    const salida: Partial<Pick<FilaPropuesta, 'estado' | 'resultado' | 'aplicadaPor' | 'aplicadaEn'>> = {};
    if (!cambios) return salida;
    if (cambios.estado !== undefined) salida.estado = estadoParaGuardar(cambios.estado);
    if (cambios.resultado !== undefined) salida.resultado = textoONull(cambios.resultado);
    if (cambios.aplicadaPor !== undefined) salida.aplicadaPor = textoONull(cambios.aplicadaPor);
    if (cambios.aplicadaEn !== undefined) {
        if (cambios.aplicadaEn === null || cambios.aplicadaEn === '') {
            salida.aplicadaEn = null;
        } else {
            const d = fechaDeTexto(cambios.aplicadaEn);
            if (!d) throw new Error('La fecha de aplicacion no es valida: ' + String(cambios.aplicadaEn));
            salida.aplicadaEn = d;
        }
    }
    return salida;
}

// ─────────────────────────────── Prisma ───────────────────────────────

function esperar(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

/** Corre `fn` y, si la base dice que la transaccion choco con otra (P2034)
 *  o no pudo arrancar a tiempo (P2028), lo intenta de nuevo (hasta 3 veces). */
async function conReintentos<T>(fn: () => Promise<T>, veces = 3): Promise<T> {
    let intento = 0;
    while (true) {
        intento++;
        try {
            return await fn();
        } catch (e: any) {
            const codigo = e && e.code;
            if (intento >= veces || (codigo !== 'P2034' && codigo !== 'P2028')) throw e;
            await esperar(50 * intento + Math.floor(Math.random() * 50));
        }
    }
}

/** Filtro "las cosas de esta persona": por id si lo tiene; si no, por nombre
 *  (solo entre las que tampoco tienen id, para no mezclar con alguien
 *  identificado que se llame igual). */
function filtroDePersona(usuario: UsuarioAsistente): { usuarioId: string | null; usuario?: string } {
    const id = idDe(usuario);
    return id ? { usuarioId: id } : { usuarioId: null, usuario: nombreDe(usuario) };
}

const SELECCION_PUBLICA = {
    id: true, titulo: true, resumen: true, datos: true, estado: true,
    creadaEn: true, venceEn: true, resultado: true,
} as const;

export function crearAlmacenPrisma(prisma: PrismaClient): AlmacenAsistente {
    return {
        async crearSesion(usuario, titulo) {
            const f = await prisma.asistenteSesion.create({
                data: { usuarioId: idDe(usuario), usuario: nombreDe(usuario), titulo: limpiarTitulo(titulo) },
            });
            return sesionAResumen(f);
        },

        async listarSesiones(usuario, limite) {
            const filas = await prisma.asistenteSesion.findMany({
                where: filtroDePersona(usuario),
                orderBy: [{ actualizadaEn: 'desc' }, { creadaEn: 'desc' }],
                take: limiteDeSesiones(limite),
            });
            return filas.map(sesionAResumen);
        },

        async obtenerSesion(id) {
            if (!id) return null;
            const f = await prisma.asistenteSesion.findUnique({ where: { id: String(id) } });
            return f ? { ...sesionAResumen(f), usuarioId: f.usuarioId } : null;
        },

        async listarTodas(limite) {
            const tope = Math.min(Math.max(Number(limite) || 200, 1), 500);
            // Las fijadas van siempre, aunque sean viejas
            const [fijadas, ultimas] = await Promise.all([
                prisma.asistenteSesion.findMany({ where: { fijadaEn: { not: null } }, orderBy: { fijadaEn: 'desc' } }),
                prisma.asistenteSesion.findMany({ where: { fijadaEn: null }, orderBy: [{ actualizadaEn: 'desc' }, { creadaEn: 'desc' }], take: tope }),
            ]);
            return [...fijadas, ...ultimas].map(sesionAResumen);
        },

        async renombrarSesion(id, titulo) {
            const r = await prisma.asistenteSesion.updateMany({
                where: { id: String(id) },
                data: { titulo: limpiarTitulo(titulo) },
            });
            if (r.count === 0) throw new Error('No existe la sesion ' + id);
        },

        async fijarSesion(id, fijada) {
            const f = await prisma.asistenteSesion.findUnique({ where: { id: String(id) }, select: { actualizadaEn: true } });
            if (!f) throw new Error('No existe la sesion ' + id);
            // actualizadaEn explicita: si no, @updatedAt la moveria y la conversacion saltaria en la lista
            await prisma.asistenteSesion.update({
                where: { id: String(id) },
                data: { fijadaEn: fijada ? new Date() : null, actualizadaEn: f.actualizadaEn },
            });
        },

        async mensajesParaApi(sesionId) {
            const filas = await prisma.asistenteMensaje.findMany({
                where: { sesionId: String(sesionId) },
                orderBy: [{ orden: 'asc' }, { creadoEn: 'asc' }],
                select: { rol: true, contenido: true },
            });
            return filas.map((f) => ({ rol: rolLeido(f.rol), contenido: deJson(f.contenido) }));
        },

        async mensajesVisibles(sesionId) {
            const filas = await prisma.asistenteMensaje.findMany({
                where: { sesionId: String(sesionId), visible: { not: null } },
                orderBy: [{ orden: 'asc' }, { creadoEn: 'asc' }],
                select: { rol: true, visible: true, creadoEn: true },
            });
            return filas
                .filter((f) => f.visible !== null && f.visible.trim() !== '')
                .map((f) => ({ rol: rolLeido(f.rol), texto: f.visible as string, creadoEn: iso(f.creadoEn) }));
        },

        async agregarMensaje(sesionId, m) {
            const rol = rolParaGuardar(m.rol);
            const contenido = aJson(m.contenido);
            const visible = textoONull(m.visible);
            const tokensEntrada = enteroONull(m.tokensEntrada);
            const tokensSalida = enteroONull(m.tokensSalida);
            const costoUsd = costoONull(m.costoUsd);
            const modelo = textoONull(m.modelo);
            try {
                await conReintentos(() => prisma.$transaction(async (tx) => {
                    // 1) Se toca la sesion: mueve la fecha de actualizacion y deja la
                    //    fila trabada hasta el final de la transaccion. Si llega otro
                    //    mensaje de la misma sesion al mismo tiempo, espera aca.
                    const sesion = await tx.asistenteSesion.update({
                        where: { id: String(sesionId) },
                        data: { actualizadaEn: new Date() },
                        select: { usuarioId: true, usuario: true },
                    });
                    // 2) El que sigue al ultimo numero de orden de la sesion.
                    const ultimo = await tx.asistenteMensaje.aggregate({
                        where: { sesionId: String(sesionId) },
                        _max: { orden: true },
                    });
                    const orden = (ultimo._max.orden || 0) + 1;
                    // 3) El mensaje, con el duenio de la sesion.
                    await tx.asistenteMensaje.create({
                        data: {
                            sesionId: String(sesionId), orden, rol, contenido, visible,
                            tokensEntrada, tokensSalida, costoUsd, modelo,
                            usuarioId: sesion.usuarioId, usuario: sesion.usuario,
                        },
                    });
                }, { maxWait: 5000, timeout: 15000 }));
            } catch (e: any) {
                if (e && e.code === 'P2025') throw new Error('No existe la sesion ' + sesionId);
                throw e;
            }
        },

        async gasto(usuario, sesionId) {
            const hoy = inicioDelDiaBuenosAires();
            const mes = inicioDelMesBuenosAires();
            const suma = async (where: any): Promise<number> => {
                const r = await prisma.asistenteMensaje.aggregate({ where: { ...where, costoUsd: { not: null } }, _sum: { costoUsd: true } });
                return Number(r._sum.costoUsd) || 0;
            };
            const persona = filtroDePersona(usuario);
            const [hoyVos, mesVos, hoyTodos, mesTodos, total, conversacion] = await Promise.all([
                suma({ ...persona, creadoEn: { gte: hoy } }),
                suma({ ...persona, creadoEn: { gte: mes } }),
                suma({ creadoEn: { gte: hoy } }),
                suma({ creadoEn: { gte: mes } }),
                suma({}),
                sesionId ? suma({ sesionId: String(sesionId) }) : Promise.resolve(null),
            ]);
            return { hoyVos, mesVos, hoyTodos, mesTodos, total, conversacion };
        },

        async mensajesDeHoy(usuario) {
            return prisma.asistenteMensaje.count({
                where: {
                    ...filtroDePersona(usuario),
                    rol: 'user',
                    creadoEn: { gte: inicioDelDiaBuenosAires() },
                    NOT: { contenido: { contains: MARCA_RESULTADO_HERRAMIENTA } },
                },
            });
        },

        async guardarPropuesta(p) {
            const fila = propuestaAFila(p);
            const { id, ...resto } = fila;
            try {
                await prisma.asistentePropuesta.upsert({
                    where: { id },
                    create: fila,
                    update: resto,
                });
            } catch (e: any) {
                if (e && e.code === 'P2003') throw new Error('No existe la sesion ' + fila.sesionId);
                throw e;
            }
        },

        async obtenerPropuesta(id) {
            if (!id) return null;
            const f = await prisma.asistentePropuesta.findUnique({ where: { id: String(id) } });
            if (!f) return null;
            if (yaVencio(f.estado, f.venceEn)) {
                // Se guarda solo si sigue pendiente (por si alguien la aplico recien).
                const r = await prisma.asistentePropuesta.updateMany({
                    where: { id: f.id, estado: 'pendiente' },
                    data: { estado: 'vencida' },
                });
                if (r.count > 0) {
                    f.estado = 'vencida';
                } else {
                    const otra = await prisma.asistentePropuesta.findUnique({ where: { id: f.id } });
                    return otra ? filaAPropuesta(otra) : null;
                }
            }
            return filaAPropuesta(f);
        },

        async actualizarPropuesta(id, cambios) {
            const data: Prisma.AsistentePropuestaUpdateManyMutationInput = cambiosDePropuesta(cambios);
            if (Object.keys(data).length === 0) {
                const hay = await prisma.asistentePropuesta.count({ where: { id: String(id) } });
                if (hay === 0) throw new Error('No existe la propuesta ' + id);
                return;
            }
            const r = await prisma.asistentePropuesta.updateMany({ where: { id: String(id) }, data });
            if (r.count === 0) throw new Error('No existe la propuesta ' + id);
        },

        async tomarParaAplicar(id, resultado) {
            if (!id) return false;
            // Un solo UPDATE con la condicion "sigue pendiente": la base deja
            // que lo gane uno solo, aunque lleguen dos pedidos a la vez.
            const r = await prisma.asistentePropuesta.updateMany({
                where: { id: String(id), estado: 'pendiente' },
                data: { estado: 'fallida', resultado: textoONull(resultado) },
            });
            return r.count === 1;
        },

        async propuestasDeSesion(sesionId) {
            // Primero las pendientes que ya se pasaron quedan como vencidas.
            await prisma.asistentePropuesta.updateMany({
                where: { sesionId: String(sesionId), estado: 'pendiente', venceEn: { lte: new Date() } },
                data: { estado: 'vencida' },
            });
            const filas = await prisma.asistentePropuesta.findMany({
                where: { sesionId: String(sesionId) },
                orderBy: { creadaEn: 'asc' },
                select: SELECCION_PUBLICA,
            });
            return filas.map(filaAPublica);
        },
    };
}

// ─────────────────────────────── Memoria ───────────────────────────────

export function crearAlmacenMemoria(): AlmacenAsistente {
    const sesiones = new Map<string, FilaSesion>();
    const mensajes = new Map<string, FilaMensaje[]>();
    const propuestas = new Map<string, FilaPropuesta>();

    // En memoria varias cosas pasan en el mismo milisegundo: la hora avanza
    // siempre al menos 1 ms, asi el orden por fecha es el orden real.
    let ultimoMs = 0;
    const ahora = (): Date => {
        const ms = Math.max(Date.now(), ultimoMs + 1);
        ultimoMs = ms;
        return new Date(ms);
    };

    const esDeLaPersona = (f: { usuarioId: string | null; usuario: string | null }, usuario: UsuarioAsistente): boolean => {
        const filtro = filtroDePersona(usuario);
        if (filtro.usuarioId) return f.usuarioId === filtro.usuarioId;
        return f.usuarioId === null && f.usuario === filtro.usuario;
    };

    const ordenarMensajes = (lista: FilaMensaje[]): FilaMensaje[] =>
        lista.slice().sort((a, b) => a.orden - b.orden || a.creadoEn.getTime() - b.creadoEn.getTime());

    /** Marca como vencida la propuesta si corresponde (como hace Prisma). */
    const revisarVencimiento = (f: FilaPropuesta): void => {
        if (yaVencio(f.estado, f.venceEn)) f.estado = 'vencida';
    };

    return {
        async crearSesion(usuario, titulo) {
            const momento = ahora();
            const f: FilaSesion = {
                id: randomUUID(),
                usuarioId: idDe(usuario),
                usuario: nombreDe(usuario),
                titulo: limpiarTitulo(titulo),
                creadaEn: momento,
                actualizadaEn: momento,
            };
            sesiones.set(f.id, f);
            mensajes.set(f.id, []);
            return sesionAResumen(f);
        },

        async listarSesiones(usuario, limite) {
            const lista: FilaSesion[] = [];
            sesiones.forEach((f) => { if (esDeLaPersona(f, usuario)) lista.push(f); });
            lista.sort((a, b) => b.actualizadaEn.getTime() - a.actualizadaEn.getTime()
                || b.creadaEn.getTime() - a.creadaEn.getTime());
            return lista.slice(0, limiteDeSesiones(limite)).map(sesionAResumen);
        },

        async obtenerSesion(id) {
            const f = id ? sesiones.get(String(id)) : undefined;
            return f ? { ...sesionAResumen(f), usuarioId: f.usuarioId } : null;
        },

        async listarTodas(limite) {
            const tope = Math.min(Math.max(Number(limite) || 200, 1), 500);
            const lista: FilaSesion[] = [];
            sesiones.forEach((f) => lista.push(f));
            const fijadas = lista.filter((f) => f.fijadaEn).sort(ordenDeLista);
            const resto = lista.filter((f) => !f.fijadaEn).sort(ordenDeLista).slice(0, tope);
            return [...fijadas, ...resto].map(sesionAResumen);
        },

        async renombrarSesion(id, titulo) {
            const f = sesiones.get(String(id));
            if (!f) throw new Error('No existe la sesion ' + id);
            f.titulo = limpiarTitulo(titulo);
            f.actualizadaEn = ahora();   // en Prisma, @updatedAt tambien se mueve
        },

        async fijarSesion(id, fijada) {
            const f = sesiones.get(String(id));
            if (!f) throw new Error('No existe la sesion ' + id);
            f.fijadaEn = fijada ? ahora() : null;
        },

        async mensajesParaApi(sesionId) {
            return ordenarMensajes(mensajes.get(String(sesionId)) || [])
                .map((f) => ({ rol: rolLeido(f.rol), contenido: deJson(f.contenido) }));
        },

        async mensajesVisibles(sesionId) {
            return ordenarMensajes(mensajes.get(String(sesionId)) || [])
                .filter((f) => f.visible !== null && f.visible.trim() !== '')
                .map((f) => ({ rol: rolLeido(f.rol), texto: f.visible as string, creadoEn: iso(f.creadoEn) }));
        },

        async agregarMensaje(sesionId, m) {
            const rol = rolParaGuardar(m.rol);
            const sesion = sesiones.get(String(sesionId));
            if (!sesion) throw new Error('No existe la sesion ' + sesionId);
            const lista = mensajes.get(sesion.id) || [];
            let maximo = 0;
            for (const f of lista) if (f.orden > maximo) maximo = f.orden;
            const momento = ahora();
            lista.push({
                id: randomUUID(),
                sesionId: sesion.id,
                orden: maximo + 1,
                rol,
                contenido: aJson(m.contenido),
                visible: textoONull(m.visible),
                tokensEntrada: enteroONull(m.tokensEntrada),
                tokensSalida: enteroONull(m.tokensSalida),
                costoUsd: costoONull(m.costoUsd),
                modelo: textoONull(m.modelo),
                creadoEn: momento,
                usuarioId: sesion.usuarioId,
                usuario: sesion.usuario,
            });
            mensajes.set(sesion.id, lista);
            sesion.actualizadaEn = momento;
        },

        async gasto(usuario, sesionId) {
            const hoy = inicioDelDiaBuenosAires().getTime();
            const mes = inicioDelMesBuenosAires().getTime();
            const g = { hoyVos: 0, mesVos: 0, hoyTodos: 0, mesTodos: 0, total: 0, conversacion: sesionId ? 0 : null as number | null };
            mensajes.forEach((lista, idSesion) => {
                for (const f of lista) {
                    const c = Number(f.costoUsd) || 0;
                    if (!c) continue;
                    const t = f.creadoEn.getTime();
                    const mia = esDeLaPersona(f, usuario);
                    g.total += c;
                    if (t >= hoy) { g.hoyTodos += c; if (mia) g.hoyVos += c; }
                    if (t >= mes) { g.mesTodos += c; if (mia) g.mesVos += c; }
                    if (sesionId && idSesion === String(sesionId)) g.conversacion = (g.conversacion || 0) + c;
                }
            });
            return g;
        },

        async mensajesDeHoy(usuario) {
            const desde = inicioDelDiaBuenosAires().getTime();
            let cantidad = 0;
            mensajes.forEach((lista) => {
                for (const f of lista) {
                    if (f.creadoEn.getTime() >= desde && esDeLaPersona(f, usuario)
                        && esMensajeDeLaPersona(f.rol, f.contenido)) cantidad++;
                }
            });
            return cantidad;
        },

        async guardarPropuesta(p) {
            const fila = propuestaAFila(p);
            if (!sesiones.has(fila.sesionId)) throw new Error('No existe la sesion ' + fila.sesionId);
            propuestas.set(fila.id, fila);
        },

        async obtenerPropuesta(id) {
            const f = id ? propuestas.get(String(id)) : undefined;
            if (!f) return null;
            revisarVencimiento(f);
            return filaAPropuesta(f);
        },

        async actualizarPropuesta(id, cambios) {
            const f = propuestas.get(String(id));
            if (!f) throw new Error('No existe la propuesta ' + id);
            const c = cambiosDePropuesta(cambios);
            if (c.estado !== undefined) f.estado = c.estado;
            if (c.resultado !== undefined) f.resultado = c.resultado;
            if (c.aplicadaPor !== undefined) f.aplicadaPor = c.aplicadaPor;
            if (c.aplicadaEn !== undefined) f.aplicadaEn = c.aplicadaEn;
        },

        async tomarParaAplicar(id, resultado) {
            const f = id ? propuestas.get(String(id)) : undefined;
            if (!f || f.estado !== 'pendiente') return false;
            f.estado = 'fallida';
            f.resultado = textoONull(resultado);
            return true;
        },

        async propuestasDeSesion(sesionId) {
            const lista: FilaPropuesta[] = [];
            propuestas.forEach((f) => { if (f.sesionId === String(sesionId)) lista.push(f); });
            lista.sort((a, b) => a.creadaEn.getTime() - b.creadaEn.getTime());
            return lista.map((f) => { revisarVencimiento(f); return filaAPublica(f); });
        },
    };
}
