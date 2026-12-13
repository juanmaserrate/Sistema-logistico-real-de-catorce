/* ============================================================================
 * ASISTENTE IA DE VIAJES: LOS ENDPOINTS DE LA CONSOLA
 * ============================================================================
 * Agente 12 (rutas + archivos).
 *
 * Registra en la app de Express lo que usa public/js/r14-asistente.js. Todo
 * pide sesion (requireAuth) de la web: cualquier persona de la oficina puede
 * usar la consola y aplicar SUS propuestas. Las cuentas de la app de choferes
 * (DRIVER) y las fichas de personal (CHOFER, AUXILIAR) o bloqueadas reciben
 * 403: el asistente trabaja con la clave de servicio y gasta IA. Cada persona
 * ve y toca solo sus conversaciones, sus propuestas y sus archivos.
 *
 *  GET  /api/v1/asistente/estado
 *       -> { activo, tieneClave, modelo, esfuerzo, limiteDiario, usadosHoy, usuario }
 *          (nunca la clave)
 *  GET  /api/v1/asistente/sesiones?limite=50      -> { sesiones: [...] }
 *  POST /api/v1/asistente/sesiones { titulo? }     -> { sesion }
 *  GET  /api/v1/asistente/sesiones/:id
 *       -> { sesion, mensajes, propuestas, trabajando }
 *  POST /api/v1/asistente/mensaje { sesionId?, texto, archivoId? }
 *       -> respuesta en vivo (text/event-stream): un renglon "data: {json}"
 *          por cada EventoConsola, separados por una linea en blanco. El
 *          primero es { tipo: 'sesion' } y el ultimo SIEMPRE { tipo: 'fin' }.
 *          Cada 20 s, mientras trabaja, va un renglon que empieza con ":"
 *          (comentario de SSE) para que la conexion no se corte: se ignora.
 *  POST /api/v1/asistente/detener { sesionId }     -> { ok, detenido, mensaje }
 *  POST /api/v1/asistente/propuestas/:id/aplicar { confirmacion? }
 *       -> { ok, mensaje, propuesta, detalle? }
 *  POST /api/v1/asistente/propuestas/:id/descartar -> { ok, mensaje, propuesta }
 *  POST /api/v1/asistente/archivo (multipart, campo "archivo", hasta 15 MB,
 *       solo .xlsx .xls .csv) -> { archivoId, nombre, hojas, detalleHojas, bytes, venceEn }
 *
 * Los errores comunes vuelven como { error: 'texto para la persona' } con su
 * status (400, 404, 409, 413, 500). Nunca se manda un stack ni una clave.
 *
 * "Aplicar" es lo UNICO que cambia datos, y solo porque la persona toco el
 * boton: ahi se arma un puente con permiso de escritura y el token de quien
 * aprueba. El modelo nunca llega a esa ruta.
 *
 * src/index.ts solo llama registrarRutasAsistente(app, { prisma, requireAuth }).
 * ========================================================================= */

import multer from 'multer';
import type { PrismaClient } from '@prisma/client';
import type {
    ContextoAsistente,
    EventoConsola,
    SesionResumen,
    UsuarioAsistente,
} from './tipos';
import { crearAlmacenPrisma } from './almacen';
import { crearPuente } from './puenteAdmin';
import { aplicarPropuesta, crearPropuesta, descartarPropuesta } from './aplicar';
import { configuracionAsistente, ejecutarTurno } from './agente';
import { archivoDe, guardarArchivo, hojasDelArchivo, venceEn } from './archivos';
import { hoyBuenosAires } from './util';

const BASE = '/api/v1/asistente';
/** Tamanio maximo de un archivo subido. */
const MAX_ARCHIVO = 15 * 1024 * 1024;
/** Las planillas que se aceptan. */
const EXTENSIONES = /\.(xlsx|xls|csv)$/i;
/** Cada cuanto se manda un "sigo aca" mientras el turno trabaja. */
const LATIDO_MS = 20000;
/** Pedidos que una misma persona puede tener corriendo a la vez (entre todas sus conversaciones). */
const MAX_TURNOS_POR_PERSONA = 2;
/** Roles que NO usan el asistente: la app de choferes y las fichas de personal. */
const ROLES_SIN_ASISTENTE = ['DRIVER', 'CHOFER', 'AUXILIAR', 'BLOCKED'];
/** La clave de servicio: nunca tiene que salir hacia la consola. */
const CLAVE_SERVICIO = 'r14-basestop-2026';

// ─────────────────────────── Turnos en curso ───────────────────────────

/** Un pedido que esta corriendo: con que se corta y de quien es. */
interface TurnoEnCurso {
    control: AbortController;
    duenio: string;
    desde: number;
}

/** Un turno por conversacion (en este servidor). */
const turnos = new Map<string, TurnoEnCurso>();
/** Cuantos turnos tiene corriendo cada persona (marcaDePersona -> cantidad). */
const turnosPorPersona = new Map<string, number>();

function turnosDe(duenio: string): number {
    return turnosPorPersona.get(duenio) || 0;
}

function sumarTurno(duenio: string, n: number): void {
    const v = turnosDe(duenio) + n;
    if (v > 0) turnosPorPersona.set(duenio, v);
    else turnosPorPersona.delete(duenio);
}
/** Propuestas que se estan aplicando ahora (para que un doble clic no la aplique dos veces). */
const aplicando = new Set<string>();

// ─────────────────────────── Quien pide ───────────────────────────

/** La persona de la sesion: req.user = { userId, username, role, fullName } del token. */
function usuarioDe(req: any): UsuarioAsistente {
    const u = (req && req.user) || {};
    const id = u.userId !== undefined && u.userId !== null && String(u.userId).trim() ? String(u.userId).trim() : null;
    const nombre = String(u.fullName || u.username || '').replace(/\s+/g, ' ').trim() || 'Sin nombre';
    const rol = u.role ? String(u.role) : null;
    return { id, nombre, rol };
}

/** El token de la persona (sin el "Bearer "), para que el puente hable en su nombre. */
function tokenDe(req: any): string | null {
    const h = String((req && req.headers && req.headers['authorization']) || '');
    if (h.indexOf('Bearer ') !== 0) return null;
    const t = h.slice(7).trim();
    return t || null;
}

/** Corta a las cuentas que no son de la oficina (va despues de requireAuth). */
function soloOficina(req: any, res: any, next: any): any {
    const rol = String((req && req.user && req.user.role) || '').trim().toUpperCase();
    if (ROLES_SIN_ASISTENTE.indexOf(rol) >= 0) {
        return fallar(res, 403, 'El asistente es para la web de la oficina, no para la app de choferes.');
    }
    return next();
}

/** Una marca unica de la persona (para los turnos y los archivos). */
function marcaDePersona(u: UsuarioAsistente): string {
    return u.id ? 'id:' + u.id : 'nombre:' + u.nombre;
}

/** ¿La conversacion es de esta persona? Igual que filtra el almacen:
 *  por id de usuario, o por nombre si no hay id. */
function esDeLaPersona(s: { usuarioId: string | null; usuario: string }, u: UsuarioAsistente): boolean {
    if (u.id) return s.usuarioId === u.id;
    return !s.usuarioId && String(s.usuario || '').trim() === u.nombre;
}

// ─────────────────────────── Respuestas ───────────────────────────

/** Saca la clave de servicio y las claves del entorno de cualquier texto. */
function sinSecretos(texto: string): string {
    let t = String(texto);
    t = t.split(CLAVE_SERVICIO).join('***');
    const secretos = [process.env.ANTHROPIC_API_KEY, process.env.JWT_SECRET];
    for (const s of secretos) {
        const v = (s || '').trim();
        if (v.length >= 8) t = t.split(v).join('***');
    }
    return t;
}

/** Un error en una frase para la persona: sin stack, sin claves, sin consultas
 *  ni codigos. El detalle va al log con paraElLog. */
function mensajeDeError(e: any): string {
    const codigo = e && typeof e.code === 'string' ? e.code : '';
    if (codigo === 'P2021' || codigo === 'P2022') {
        console.warn('[asistente] faltan las tablas del asistente (se crean con prisma db push al publicar)');
        return 'El asistente todavía no terminó de instalarse en este servidor. Avisale a sistemas.';
    }
    if (/^P\d{4}$/.test(codigo)) {
        return 'No pude leer o guardar los datos del asistente. Probá de nuevo en un rato.';
    }
    return 'Pasó algo inesperado. Probá de nuevo; si sigue, avisale a sistemas.';
}

/** Lo que se deja en el log del servidor (con mas detalle, pero sin claves). */
function paraElLog(e: any): string {
    const t = e && e.stack ? String(e.stack) : (e && e.message ? String(e.message) : String(e));
    return sinSecretos(t).slice(0, 2000);
}

/** Manda JSON pasado por sinSecretos (por si algun detalle trajo una clave). */
function enviar(res: any, status: number, datos: any): void {
    if (res.headersSent) return;
    res.status(status);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(sinSecretos(JSON.stringify(datos)));
}

function fallar(res: any, status: number, mensaje: string): void {
    enviar(res, status, { error: mensaje });
}

/** Titulo de una conversacion nueva: el principio del pedido. */
function tituloDe(texto: string): string | null {
    let t = String(texto || '').replace(/\s+/g, ' ').trim();
    if (t.length > 60) t = t.slice(0, 57).trim() + '…';
    return t || null;
}

/** Texto del cuerpo del pedido (o '' si no vino o no es texto). */
function textoDe(v: any): string {
    return typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : '');
}

/** El nombre del archivo como lo escribio la persona. El navegador lo manda
 *  en UTF-8 pero multer lo lee como latin1 ("PeÃ±a.xlsx"): se corrige. Si ya
 *  venia bien (tiene letras fuera de latin1), se deja como esta. */
function nombreDelArchivo(original: string): string {
    const crudo = String(original || '');
    for (let i = 0; i < crudo.length; i++) {
        if (crudo.charCodeAt(i) > 255) return crudo;
    }
    const utf8 = Buffer.from(crudo, 'latin1').toString('utf8');
    return utf8.indexOf('�') >= 0 ? crudo : utf8;
}

// ─────────────────────────── Las rutas ───────────────────────────

export function registrarRutasAsistente(
    app: any,
    deps: { prisma: PrismaClient; requireAuth: (req: any, res: any, next: any) => any },
): void {
    const { prisma, requireAuth } = deps;
    const almacen = crearAlmacenPrisma(prisma);

    // Subida en memoria (no toca el disco). Un solo archivo por vez.
    const subida = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: MAX_ARCHIVO, files: 1, fields: 10, parts: 20 },
        fileFilter: (req: any, file: any, cb: any) => {
            if (EXTENSIONES.test(String((file && file.originalname) || ''))) return cb(null, true);
            req.archivoRechazado = true;
            return cb(null, false);
        },
    });

    // ── Estado: si esta prendido, que modelo usa y cuanto le queda hoy ──
    app.get(BASE + '/estado', requireAuth, soloOficina, async (req: any, res: any) => {
        const usuario = usuarioDe(req);
        const conf = configuracionAsistente();
        let usadosHoy: number | null = null;
        let aviso: string | null = null;
        try {
            usadosHoy = await almacen.mensajesDeHoy(usuario);
        } catch (e) {
            console.error('[asistente] estado:', paraElLog(e));
            aviso = mensajeDeError(e);
        }
        const datos: any = {
            activo: conf.activo,
            tieneClave: conf.tieneClave,
            modelo: conf.modelo,
            esfuerzo: conf.esfuerzo,
            limiteDiario: conf.limiteDiario,
            usadosHoy,
            usuario: usuario.nombre,
        };
        if (aviso) datos.aviso = aviso;
        enviar(res, 200, datos);
    });

    // ── Lo gastado en la IA, en dolares: hoy y el mes (la persona y todos) y,
    //    si se pide, el de una conversacion de la persona ──
    app.get(BASE + '/gasto', requireAuth, soloOficina, async (req: any, res: any) => {
        try {
            const usuario = usuarioDe(req);
            let sesionId: string | null = String((req.query && req.query.sesionId) || '').trim() || null;
            if (sesionId) {
                const s = await almacen.obtenerSesion(sesionId);
                if (!s || !esDeLaPersona(s, usuario)) sesionId = null;
            }
            enviar(res, 200, await almacen.gasto(usuario, sesionId));
        } catch (e) {
            console.error('[asistente] gasto:', paraElLog(e));
            fallar(res, 500, 'No pude calcular lo gastado. ' + mensajeDeError(e));
        }
    });

    // ── Conversaciones de la persona, la mas reciente primero ──
    app.get(BASE + '/sesiones', requireAuth, soloOficina, async (req: any, res: any) => {
        try {
            const usuario = usuarioDe(req);
            const limite = parseInt(String((req.query && req.query.limite) || ''), 10);
            const todas = String((req.query && req.query.todas) || '') === '1';
            // Claudio: todos ven las conversaciones de todos (para leerlas)
            const lista = todas
                ? await almacen.listarTodas(isFinite(limite) && limite > 0 ? limite : 200)
                : await almacen.listarSesiones(usuario, isFinite(limite) && limite > 0 ? limite : 50);
            const sesiones = lista.map((s) => ({ ...s, esMia: esDeLaPersona({ usuarioId: s.usuarioId ?? null, usuario: s.usuario }, usuario) }));
            enviar(res, 200, { sesiones });
        } catch (e) {
            console.error('[asistente] listar sesiones:', paraElLog(e));
            fallar(res, 500, 'No pude traer tus conversaciones. ' + mensajeDeError(e));
        }
    });

    // ── Conversacion nueva (vacia) ──
    app.post(BASE + '/sesiones', requireAuth, soloOficina, async (req: any, res: any) => {
        try {
            const usuario = usuarioDe(req);
            const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
            const sesion = await almacen.crearSesion(usuario, tituloDe(textoDe(cuerpo.titulo)));
            enviar(res, 200, { sesion });
        } catch (e) {
            console.error('[asistente] crear sesion:', paraElLog(e));
            fallar(res, 500, 'No pude crear la conversación. ' + mensajeDeError(e));
        }
    });

    // ── Renombrar o fijar una conversacion (cualquiera de la oficina: son de todos) ──
    app.patch(BASE + '/sesiones/:id', requireAuth, soloOficina, async (req: any, res: any) => {
        try {
            const id = String((req.params && req.params.id) || '').trim();
            const s = id ? await almacen.obtenerSesion(id) : null;
            if (!s) return fallar(res, 404, 'No encontré esa conversación.');
            const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
            if (cuerpo.titulo !== undefined) {
                const t = tituloDe(textoDe(cuerpo.titulo));
                if (!t) return fallar(res, 400, 'Escribí un nombre para la conversación.');
                await almacen.renombrarSesion(s.id, t);
            }
            if (cuerpo.fijada !== undefined) await almacen.fijarSesion(s.id, !!cuerpo.fijada);
            const nueva = await almacen.obtenerSesion(s.id);
            enviar(res, 200, { sesion: nueva ? { ...nueva, esMia: esDeLaPersona(nueva, usuarioDe(req)) } : null });
        } catch (e) {
            console.error('[asistente] cambiar sesion:', paraElLog(e));
            fallar(res, 500, 'No pude guardar el cambio. ' + mensajeDeError(e));
        }
    });

    // ── Abrir una conversacion: lo que se ve y sus propuestas ──
    app.get(BASE + '/sesiones/:id', requireAuth, soloOficina, async (req: any, res: any) => {
        try {
            const usuario = usuarioDe(req);
            const id = String((req.params && req.params.id) || '').trim();
            const s = id ? await almacen.obtenerSesion(id) : null;
            if (!s) return fallar(res, 404, 'No encontré esa conversación.');
            const [mensajes, propuestas] = await Promise.all([
                almacen.mensajesVisibles(s.id),
                almacen.propuestasDeSesion(s.id),
            ]);
            const sesion: SesionResumen = {
                id: s.id, titulo: s.titulo, usuario: s.usuario, creadaEn: s.creadaEn, actualizadaEn: s.actualizadaEn,
                fijadaEn: s.fijadaEn ?? null,
            };
            // esMia: si la puede seguir (las ajenas se leen, no se escriben)
            enviar(res, 200, { sesion, mensajes, propuestas, trabajando: turnos.has(s.id), esMia: esDeLaPersona(s, usuario) });
        } catch (e) {
            console.error('[asistente] abrir sesion:', paraElLog(e));
            fallar(res, 500, 'No pude abrir la conversación. ' + mensajeDeError(e));
        }
    });

    // ── Un pedido: respuesta en vivo (Server-Sent Events) ──
    app.post(BASE + '/mensaje', requireAuth, soloOficina, async (req: any, res: any) => {
        const usuario = usuarioDe(req);
        const duenio = marcaDePersona(usuario);
        const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
        const textoPedido = textoDe(cuerpo.texto);
        const sesionPedida = textoDe(cuerpo.sesionId);
        const archivoId = textoDe(cuerpo.archivoId);

        // Encabezados del stream. "no-transform" hace que compression() no lo
        // comprima (si lo comprime, junta todo y llega de golpe al final).
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        try {
            if (req.socket && typeof req.socket.setNoDelay === 'function') req.socket.setNoDelay(true);
        } catch (e) {
            // no es grave
        }

        const control = new AbortController();
        let terminado = false;   // ya se cerro la respuesta a proposito
        let huboFin = false;
        let sesionId: string | null = null;
        let registrado = false;
        let contado = false;   // ya se sumo a turnosPorPersona

        const escribir = (bloque: string): void => {
            if (res.writableEnded || res.destroyed) return;
            try {
                res.write(bloque);
                if (typeof res.flush === 'function') res.flush();   // lo agrega compression()
            } catch (e) {
                // la conexion se cayo: el 'close' corta el turno
            }
        };
        const emitir = (e: EventoConsola): void => {
            if (e.tipo === 'fin') {
                if (huboFin) return;
                huboFin = true;
            }
            escribir('data: ' + sinSecretos(JSON.stringify(e)) + '\n\n');
        };
        const terminar = (motivo: string, texto?: string): void => {
            if (texto) emitir({ tipo: 'error', texto });
            emitir({ tipo: 'fin', motivo });
        };

        // Mientras trabaja, un comentario cada tanto para que el proxy no corte.
        const latido = setInterval(() => escribir(': sigo trabajando\n\n'), LATIDO_MS);
        // 'close' de la respuesta: o terminamos nosotros, o la persona cerro la
        // consola / se corto la conexion. En ese caso se corta el turno.
        // (Se mira la respuesta y no el pedido: en Node el 'close' del pedido
        // salta apenas se termina de leer el cuerpo.)
        res.on('close', () => {
            clearInterval(latido);
            if (!terminado) control.abort();
        });

        try {
            // 1. La conversacion pedida tiene que existir y ser de la persona.
            let sesion: SesionResumen | null = null;
            if (sesionPedida) {
                const s = await almacen.obtenerSesion(sesionPedida);
                if (!s || !esDeLaPersona(s, usuario)) {
                    return terminar('sin_sesion', 'No encontré esa conversación. Empezá una nueva con /nueva.');
                }
                sesion = s;
                emitir({ tipo: 'sesion', sesionId: s.id });
            }

            // 2. Controles antes de gastar nada.
            const conf = configuracionAsistente();
            if (!conf.activo) {
                return terminar('apagado', 'El asistente está apagado por ahora. Avisale a sistemas si lo necesitás.');
            }
            if (!conf.tieneClave) {
                console.warn('[asistente] falta ANTHROPIC_API_KEY (Railway > Variables)');
                return terminar('sin_clave', 'Falta configurar la clave de la IA. Avisale a sistemas.');
            }
            const archivo = archivoId ? archivoDe(archivoId, duenio) : null;
            if (archivoId && !archivo) {
                return terminar('sin_archivo', 'El Excel adjunto ya no está (se borran a las 3 horas o si se reinicia el sistema). Subilo de nuevo.');
            }
            if (!textoPedido && !archivo) {
                return terminar('vacio', 'No escribiste nada. Contame qué necesitás.');
            }
            // La persona no puede tener mas de MAX_TURNOS_POR_PERSONA pedidos a la
            // vez (si no, con varios pedidos en paralelo se salteaba el limite
            // diario: el mensaje se guarda recien adentro del turno).
            if (turnosDe(duenio) >= MAX_TURNOS_POR_PERSONA) {
                return terminar('ocupado', 'Ya tenés ' + MAX_TURNOS_POR_PERSONA + ' pedidos corriendo: esperá a que terminen.');
            }
            if (sesion && turnos.has(sesion.id)) {
                return terminar('ocupado', 'Ya estoy trabajando en un pedido de esta conversación. Esperá a que termine o tocá Detener (Esc).');
            }
            // Se cuenta YA (antes de cualquier await) para que dos pedidos
            // simultaneos no pasen los dos el control de arriba.
            sumarTurno(duenio, 1);
            contado = true;
            const usadosHoy = await almacen.mensajesDeHoy(usuario);
            // Los otros pedidos que estan corriendo todavia no guardaron su mensaje: se suman.
            if (usadosHoy + (turnosDe(duenio) - 1) >= conf.limiteDiario) {
                return terminar('limite_diario', 'Llegaste al límite de ' + conf.limiteDiario + ' mensajes por día. Mañana se renueva.');
            }
            if (control.signal.aborted) return terminar('cancelado');

            // 3. Conversacion nueva si no vino una.
            if (!sesion) {
                sesion = await almacen.crearSesion(usuario, tituloDe(textoPedido || (archivo ? archivo.nombre : '')));
                emitir({ tipo: 'sesion', sesionId: sesion.id });
            }
            const sid = sesion.id;
            sesionId = sid;

            // 4. Se anota el turno (un solo turno por conversacion).
            if (turnos.has(sid)) {
                return terminar('ocupado', 'Ya estoy trabajando en un pedido de esta conversación. Esperá a que termine o tocá Detener (Esc).');
            }
            turnos.set(sid, { control, duenio, desde: Date.now() });
            registrado = true;

            // 5. El texto que va al modelo (con el Excel adjunto, si hay). La
            //    persona, al reabrir la conversacion, ve el nombre del archivo
            //    pero no su codigo.
            let texto = textoPedido || 'Te adjunto un Excel para que lo revises.';
            if (archivo) texto += '\n\n[Excel adjunto: ' + archivo.nombre + ' (archivoId ' + archivo.id + ')]';
            const visible = (textoPedido || 'Te adjunto un Excel') + (archivo ? ' (adjunto: ' + archivo.nombre + ')' : '');

            // 6. Lo que reciben las herramientas. El puente es de SOLO LECTURA
            //    (las escrituras solo se simulan) y se corta si se corta el turno.
            const ctx: ContextoAsistente = {
                prisma,
                usuario,
                sesionId: sid,
                hoy: hoyBuenosAires(),
                puente: crearPuente({ actor: usuario, tokenUsuario: tokenDe(req), signal: control.signal }),
                obtenerArchivo: (id: string) => archivoDe(id, duenio),
                proponer: async (b) => {
                    // Si el pedido ya se corto, una herramienta que termina tarde
                    // no deja una propuesta "pendiente" que nadie pidio terminar.
                    if (control.signal.aborted) throw new Error('El pedido se cortó: no se guardó la propuesta');
                    const p = await crearPropuesta({ prisma, almacen }, sid, usuario, b);
                    emitir({ tipo: 'propuesta', propuesta: p });
                    return p;
                },
                avisar: (t: string) => {
                    const linea = String(t === undefined || t === null ? '' : t).trim();
                    // "› " = avance de una herramienta: la consola lo pinta tenue, no como alerta.
                    if (linea) emitir({ tipo: 'aviso', texto: '› ' + linea });
                },
            };

            // 7. El turno (siempre termina con { tipo: 'fin' }).
            await ejecutarTurno({ ctx, almacen, texto, emitir, signal: control.signal, visible });
        } catch (e) {
            console.error('[asistente] error en /mensaje:', paraElLog(e));
            if (!huboFin) {
                if (control.signal.aborted) terminar('cancelado');
                else terminar('error', mensajeDeError(e));
            }
        } finally {
            if (contado) sumarTurno(duenio, -1);
            if (registrado && sesionId) {
                const t = turnos.get(sesionId);
                if (t && t.control === control) turnos.delete(sesionId);
            }
            if (!huboFin) terminar(control.signal.aborted ? 'cancelado' : 'error');
            terminado = true;
            clearInterval(latido);
            if (!res.writableEnded) {
                try { res.end(); } catch (e) { /* ya estaba cerrada */ }
            }
        }
    });

    // ── Cortar el pedido que esta corriendo ──
    app.post(BASE + '/detener', requireAuth, soloOficina, async (req: any, res: any) => {
        const usuario = usuarioDe(req);
        const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
        const sesionId = textoDe(cuerpo.sesionId);
        if (!sesionId) return fallar(res, 400, 'Falta decir qué conversación cortar (sesionId).');
        const t = turnos.get(sesionId);
        if (!t || t.duenio !== marcaDePersona(usuario)) {
            return enviar(res, 200, { ok: true, detenido: false, mensaje: 'No había nada corriendo en esa conversación.' });
        }
        t.control.abort();
        enviar(res, 200, { ok: true, detenido: true, mensaje: 'Listo, lo corté.' });
    });

    // ── Aplicar una propuesta: SOLO porque la persona toco "Aplicar" ──
    app.post(BASE + '/propuestas/:id/aplicar', requireAuth, soloOficina, async (req: any, res: any) => {
        const usuario = usuarioDe(req);
        const id = String((req.params && req.params.id) || '').trim();
        const cuerpo = req.body && typeof req.body === 'object' ? req.body : {};
        const confirmacion = cuerpo.confirmacion === undefined || cuerpo.confirmacion === null
            ? null : String(cuerpo.confirmacion);
        if (!id) return fallar(res, 400, 'Falta decir qué propuesta aplicar.');
        if (aplicando.has(id)) {
            return enviar(res, 409, { ok: false, mensaje: 'Esa propuesta ya se está aplicando. Esperá un momento.', propuesta: null });
        }
        aplicando.add(id);
        try {
            const p = await almacen.obtenerPropuesta(id);
            const s = p ? await almacen.obtenerSesion(p.sesionId) : null;
            if (!p || !s || !esDeLaPersona(s, usuario)) return fallar(res, 404, 'No encontré esa propuesta.');
            // Este puente SI puede guardar, con el token de quien aprueba.
            const puente = crearPuente({ actor: usuario, tokenUsuario: tokenDe(req), permitirEscritura: true });
            const r = await aplicarPropuesta({ prisma, almacen, puente }, id, usuario, confirmacion);
            enviar(res, 200, r);
        } catch (e) {
            console.error('[asistente] aplicar propuesta ' + id + ':', paraElLog(e));
            enviar(res, 500, { ok: false, mensaje: 'No se pudo aplicar. ' + mensajeDeError(e), propuesta: null });
        } finally {
            aplicando.delete(id);
        }
    });

    // ── Descartar una propuesta ──
    app.post(BASE + '/propuestas/:id/descartar', requireAuth, soloOficina, async (req: any, res: any) => {
        const usuario = usuarioDe(req);
        const id = String((req.params && req.params.id) || '').trim();
        if (!id) return fallar(res, 400, 'Falta decir qué propuesta descartar.');
        if (aplicando.has(id)) {
            return enviar(res, 409, { ok: false, mensaje: 'Esa propuesta se está aplicando ahora: no se puede descartar.', propuesta: null });
        }
        try {
            const p = await almacen.obtenerPropuesta(id);
            const s = p ? await almacen.obtenerSesion(p.sesionId) : null;
            if (!p || !s || !esDeLaPersona(s, usuario)) return fallar(res, 404, 'No encontré esa propuesta.');
            const q = await descartarPropuesta({ almacen }, id, usuario);
            if (!q) return enviar(res, 200, { ok: false, mensaje: 'No se pudo descartar la propuesta.', propuesta: null });
            if (q.estado !== 'descartada') {
                return enviar(res, 200, { ok: false, mensaje: 'No se puede descartar: la propuesta está ' + q.estado + '.', propuesta: q });
            }
            enviar(res, 200, { ok: true, mensaje: 'Propuesta descartada.', propuesta: q });
        } catch (e) {
            console.error('[asistente] descartar propuesta ' + id + ':', paraElLog(e));
            enviar(res, 500, { ok: false, mensaje: 'No se pudo descartar. ' + mensajeDeError(e), propuesta: null });
        }
    });

    // ── Subir un Excel (queda en memoria 3 horas) ──
    app.post(BASE + '/archivo', requireAuth, soloOficina, (req: any, res: any) => {
        subida.single('archivo')(req, res, (err: any) => {
            if (err) {
                if (err instanceof multer.MulterError) {
                    if (err.code === 'LIMIT_FILE_SIZE') return fallar(res, 413, 'El archivo pasa los 15 MB. Achicalo (por ejemplo, dejá solo las hojas que hacen falta).');
                    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
                        return fallar(res, 400, 'Mandá un solo archivo, en el campo "archivo".');
                    }
                    console.warn('[asistente] subida rechazada por multer:', err.code);
                    return fallar(res, 400, 'No pude recibir el archivo. Probá de nuevo.');
                }
                console.error('[asistente] subir archivo:', paraElLog(err));
                return fallar(res, 400, 'No pude recibir el archivo. Probá de nuevo.');
            }
            if (req.archivoRechazado) {
                return fallar(res, 400, 'Solo se pueden subir planillas: .xlsx, .xls o .csv.');
            }
            const f = req.file;
            if (!f || !f.buffer || !f.buffer.length) {
                return fallar(res, 400, 'No llegó ningún archivo (tiene que ir en el campo "archivo").');
            }
            try {
                const usuario = usuarioDe(req);
                const nombre = nombreDelArchivo(f.originalname);
                let hojas;
                try {
                    hojas = hojasDelArchivo(nombre, f.buffer);
                } catch (e: any) {
                    // Los errores de archivos.ts ya estan escritos para la persona.
                    console.warn('[asistente] archivo rechazado:', paraElLog(e));
                    return fallar(res, 400, sinSecretos(String((e && e.message) || 'No pude abrir el archivo.')).slice(0, 300));
                }
                const a = guardarArchivo(nombre, f.buffer, usuario.nombre, marcaDePersona(usuario));
                enviar(res, 200, {
                    archivoId: a.id,
                    nombre: a.nombre,
                    hojas: hojas.map((h) => h.nombre),
                    detalleHojas: hojas,
                    bytes: a.bytes.length,
                    venceEn: venceEn(a).toISOString(),
                });
            } catch (e) {
                console.error('[asistente] guardar archivo:', paraElLog(e));
                fallar(res, 500, 'No pude guardar el archivo. ' + mensajeDeError(e));
            }
        });
    });
}
