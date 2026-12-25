
import express from 'express';
import crypto from 'crypto';
import { mapaUnidadPorRuta, unidadDeParada, unidadesDeTexto, repartirHoras, esVueltaAlDeposito, SIN_UNIDAD, reasignarUnidades } from './unidadesDelViaje';
import { calcularOtif, EntregaOtif, IncidenciaOtif, REGLAS_OTIF } from './otif';
import { repartirAuxiliares, auxiliaresDeTexto, ViajeConAuxiliares, SueldoDelAuxiliar, ModoDePago } from './costoAuxiliares';
import { normalizarViajeAlCerrar } from './cierreDeViaje';
import { costoTercerizadoPorHoras } from './costoTercerizado';
import { auditarMes, filtrarInforme } from './auditoriaDeViajes';
import { cerrarViajeAnteriorDelChofer, completarViajeCreadoParaFechaPasada, proveedoresParecidos } from './guardasDeViaje';
import { enviarMail, plantillaMail, mailConfigurado, faltanVariablesMail, diagnosticoMail, limpiarTokenMail } from './mailer';
import { armarReporte, filasViajesPorIds, filasViajesEntre, mesDeFecha, esCuentaDePrueba, TIPOS_DE_ENVASE, sumaDeLosTipos, sinLocalidadPorUnidad, TEXTO_SIN_LOCALIDAD, sinViajesDePrueba } from './reporteTorre';
import {
    asegurarTipos as asegurarTiposDeCajon,
    fotoDelStock,
    aplicarInventario,
    guardarCajonesDelViaje,
    agruparPorViaje,
    vacioDeUnViaje,
    claveDeNombre,
    entero as enteroDeCajones,
    signoDelMotivo,
    confirmarVuelta,
    vueltasPendientes,
    armarControl,
    armarHistorial,
    saldoAntesDe,
    AGRUPADORES
} from './stockCajones';
import { armarLibroViajes, resumenHorasPorPersona } from './libroViajes';
import { presupuestoDelAnio } from './presupuestoViajes';
import { metricasDelMes } from './metricasDashboard';
import { subirArchivo, bajarArchivo, listarCarpeta, sharepointConfigurado, faltanVariablesSharepoint, diagnosticoSharepoint, limpiarTokenSharepoint } from './sharepoint';
import { leerPlanillaPagos, conciliarPagos, clave as claveTexto, TITULO_TIPO, LecturaPlanilla, ViajeParaConciliar } from './conciliacionPagos';
import { leerPlanillaCajones, compararCajones, agruparPorPeriodo, repartoDeViaje, MovimientoApp, TipoPlanilla } from './planillaCajones';
import { completarHorasDelViaje, completarHorasAlCerrar, barrerViajesSinHoras } from './horasEstimadas';
import { ralearGpsViejo, ralearVentana, GPS_SEGUNDOS_RALEO } from './gpsRaleo';
import { rutasDeLosPuntos, reasignarGpsDeRutas } from './gpsDeViaje';
import { corregirSalidaDelViaje } from './salidaReal';
import { registrarRutasAsistente } from './asistente/rutas';
import { registrarRutasTorre, avisoDePosicion } from './torreEnVivo';
import { limpiarEstado, limpiarLatido, guardarEstadoCelular, leerReinicio } from './saludCelular';
import type { ConfigGpsApp, LeerTorre } from './contratosTorre';
import { registrarRutasReparto } from './torreReparto';
import { registrarCalidadGps } from './calidadGps';
import { iniciarAvisosGps } from './avisosGps';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';
import cors from 'cors';
import { PrismaClient, Prisma } from '@prisma/client';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import * as XLSX from 'xlsx';
import dotenv from 'dotenv';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { limpiarLote, distanciaMetros, SEPARACION_MINIMA_MS } from './gpsLotes';
import { usarCuotaMapbox, mesActual, TOPE_MENSUAL } from './mapboxCuota';
import { prepararPuntos, armarRecorrido, PuntoGps, Coord, Recorrido } from './recorridoReal';
import helmet from 'helmet';
import compression from 'compression';

dotenv.config();

// DATABASE_URL debe ser una URL de PostgreSQL (Railway la inyecta automáticamente).
if (!process.env.DATABASE_URL) {
    console.error('[startup] ERROR: DATABASE_URL no está definida. Configurá la variable de entorno con la URL de PostgreSQL.');
    process.exit(1);
}
if (!process.env.UPLOADS_DIR && process.env.RAILWAY_ENVIRONMENT) {
    process.env.UPLOADS_DIR = '/data/uploads';
}

const app = express();
const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] }
});
/** Detrás de proxy (Railway, etc.) para IPs y HTTPS correctos */
app.set('trust proxy', 1);
const prisma = new PrismaClient();
const port = Number(process.env.PORT) || 3002;
let startupReady = false;
let startupError: string | null = null;

const uploadsDir = process.env.UPLOADS_DIR
    ? path.resolve(process.env.UPLOADS_DIR)
    : path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadsDir),
    filename: (req, file, cb) => {
        const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1E9)}${path.extname(file.originalname)}`;
        cb(null, uniqueName);
    }
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 } });

// ── Seguridad: Helmet (cabeceras HTTP de protección) ────────────────────────
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));

// ── Performance: gzip/brotli ────────────────────────────────────────────────
// planificacion.html pesa 1.1MB y /api/v1/trips puede devolver 2.6MB de JSON.
// Sin compresion, cada carga descargaba todo eso crudo. Con gzip: ~85% menos.
app.use(compression());

// ── Seguridad: CORS ──────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true); // mobile apps, curl, server-to-server
        if (allowedOrigins.length === 0 || allowedOrigins.includes('*')) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor-Name', 'X-Actor-Id']
}));
// 5 MB: el export manda los ids y la categoria de cada viaje. Con el limite
// por defecto (100 kb) un export de un anio entero se rechazaba con 413.
app.use(express.json({ limit: '5mb' }));

// ── Seguridad: JWT ────────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || 'r14-dev-secret-CAMBIAR-en-produccion';
// Sesiones "para siempre" (10 años) a pedido del usuario: la primera ola de
// vencimientos a 30 dias deslogueo a todos los operadores/choferes a la vez.
// El control de acceso NO se pierde: requireAuth verifica contra la base
// (cache 60s) que el usuario siga existiendo y no este BLOCKED — bloquear a
// alguien en Usuarios le corta el acceso en <1 min aunque su token sea eterno.
const JWT_EXPIRES_IN = '3650d';

function generateToken(user: { id: string; username: string; role: string; fullName: string }): string {
    return jwt.sign(
        { userId: user.id, username: user.username, role: user.role, fullName: user.fullName },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
    );
}

// Kill-switch para tokens eternos: cache (60s) de usuarios existentes y
// bloqueados. Si el usuario fue BLOQUEADO o ELIMINADO, su token deja de
// servir en <1 min aunque no haya vencido. Ante error de DB: fail-open
// (no dejamos a toda la empresa afuera por un hipo de la base).
let _authUserCache: { ids: Set<string>; blocked: Set<string>; ts: number } = { ids: new Set(), blocked: new Set(), ts: 0 };
async function _refreshAuthUserCache(): Promise<void> {
    const rows = await prisma.user.findMany({ select: { id: true, role: true } });
    _authUserCache = {
        ids: new Set(rows.map(r => r.id)),
        blocked: new Set(rows.filter(r => String(r.role || '').toUpperCase() === 'BLOCKED').map(r => r.id)),
        ts: Date.now()
    };
}
async function _tokenUserActive(userId: string): Promise<boolean> {
    try {
        if (Date.now() - _authUserCache.ts > 60_000) await _refreshAuthUserCache();
        // Usuario recien creado que no esta en el cache: refrescar una vez antes de rechazar
        if (!_authUserCache.ids.has(userId)) await _refreshAuthUserCache();
        if (!_authUserCache.ids.has(userId)) return false;   // eliminado
        return !_authUserCache.blocked.has(userId);           // bloqueado
    } catch {
        return true; // fail-open: un error de DB no debe expulsar a todos
    }
}

async function requireAuth(req: any, res: any, next: any) {
    const authHeader = req.headers['authorization'];
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Autenticación requerida. Iniciá sesión.' });
    let payload: any;
    try {
        payload = jwt.verify(token, JWT_SECRET);
    } catch {
        return res.status(401).json({ error: 'Token inválido o expirado. Volvé a iniciar sesión.' });
    }
    const uid = payload?.userId ? String(payload.userId) : '';
    if (uid && !(await _tokenUserActive(uid))) {
        return res.status(401).json({ error: 'Usuario bloqueado o dado de baja. Contactá al administrador.' });
    }
    req.user = payload;
    next();
}

// ── Seguridad: Rate Limiting ───────────────────────────────────────────────────
const generalLimiter = rateLimit({
    windowMs: 60_000,
    max: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas peticiones. Intentá en un minuto.' }
});
const loginLimiter = rateLimit({
    windowMs: 60_000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos de login. Esperá un minuto.' }
});
// 600/min permite ~20 pings/seg por IP. Suficiente para hasta ~50 choferes
// detras del mismo proxy de cellular network (Claro/Movistar) sin falsos rechazos.
const trackingLimiter = rateLimit({
    windowMs: 60_000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    // Por CELULAR, no por IP: varios choferes de la misma compañia salen por la
    // misma IP, y con puntos cada 2 s se frenaban entre ellos.
    keyGenerator: (req: any) => {
        const dev = String(req.body?.deviceId || '').trim().slice(0, 100);
        return dev ? `dev:${dev}` : ipKeyGenerator(String(req.ip || ''));
    },
    message: { error: 'Demasiadas actualizaciones de ubicación.' }
});
// El limite general NO se aplica al reporte de ubicacion: ese camino tiene el
// suyo (trackingLimiter, 600/min). Si no se excluye, el general de 200/min corre
// primero y le gana, y varios choferes detras de la misma IP de Claro/Movistar
// se quedan sin reportar la señal.
app.use('/api/', (req: any, res: any, next: any) => {
    if (req.path === '/v1/tracking/location' || req.path === '/v1/tracking/lote') return next();
    // El Asistente IA llama a este mismo servidor por 127.0.0.1 (src/asistente/puenteAdmin.ts):
    // sin esto todos sus usuarios compartian un solo cupo. Desde afuera nunca llega por loopback.
    if (req.headers['x-r14-asistente'] === '1' && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(String(req.socket?.remoteAddress || ''))) return next();
    return generalLimiter(req, res, next);
});

// ── Seguridad: Auth middleware aplicado a rutas sensibles ──────────────────────
const PROTECTED_PREFIXES = [
    '/api/v1/users',
    '/api/v1/trips',
    '/api/v1/routes',
    '/api/v1/clients',
    '/api/v1/vehicles',
    '/api/v1/maintenance',
    '/api/v1/incidents',
    '/api/v1/audit',
    '/api/v1/salaries',
    '/api/upload-photo',
    '/api/v1/crates',
    '/api/v1/catalogos',
    '/api/v1/control-carga',
    '/api/v1/tarifas',
    '/api/v1/panel-choferes',
    '/api/v1/presupuesto',
    '/api/v1/horas-personas',
];
app.use((req: any, res: any, next: any) => {
    // Excepcion: el export de viajes tambien acepta la clave de servicio, como
    // el resto de /api/admin. Sirve para probarlo sin iniciar sesion.
    const esExportConClave = req.path.endsWith('/trips/export-xlsx') && req.body?.key === 'r14-basestop-2026';
    // Igual el conteo del Presupuesto, que solo lee
    const esPresupuestoConClave = req.method === 'GET' && req.path === '/api/v1/presupuesto' && req.query?.key === 'r14-basestop-2026';
    // Y las horas por persona, que tambien solo leen
    const esHorasConClave = req.method === 'GET' && req.path === '/api/v1/horas-personas' && req.query?.key === 'r14-basestop-2026';
    if (!esExportConClave && !esPresupuestoConClave && !esHorasConClave && PROTECTED_PREFIXES.some(p => req.path.startsWith(p) || (req.originalUrl || '').includes(p))) {
        return requireAuth(req, res, next);
    }
    next();
});

// ── Seguridad: Bcrypt helpers ──────────────────────────────────────────────────
const BCRYPT_ROUNDS = 10;
async function hashPassword(plain: string): Promise<string> {
    return bcrypt.hash(plain, BCRYPT_ROUNDS);
}
async function verifyPassword(plain: string, stored: string): Promise<boolean> {
    if (!stored.startsWith('$2')) return plain === stored; // legacy plain text
    return bcrypt.compare(plain, stored);
}
app.get('/health', (_req, res) => res.status(200).type('text/plain').send('ok'));

// Cache headers: fotos de comprobantes tienen nombre unico (timestamp) → cache largo.
app.use('/uploads', express.static(uploadsDir, { maxAge: '7d', etag: true }));
// HTML siempre revalida (tras un deploy, F5 normal alcanza — ya no hace falta
// Ctrl+F5); assets estaticos (js/css/img) cachean 1h con etag.
const staticCacheHeaders = (res: express.Response, filePath: string) => {
    if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
    } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
    }
};

/** La pagina y sus scripts se revalidan SIEMPRE.
 *  El .html ya salia con no-cache, pero los .js y .css se guardaban una hora:
 *  despues de un deploy el navegador quedaba con el HTML nuevo y el JS viejo,
 *  que es peor que tener los dos viejos, porque son codigo que se llama entre
 *  si. Con ETag la revalidacion contesta 304 sin cuerpo, asi que la pagina no
 *  se pone mas lenta por esto. Las imagenes y las fuentes siguen cacheadas. */
const cabecerasDeLaPagina = (res: express.Response, filePath: string) => {
    if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
    } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
    }
};
app.use(express.static(path.join(__dirname, '../public'), { etag: true, setHeaders: cabecerasDeLaPagina }));
const clientDistDir = path.join(__dirname, '../../client/dist');
app.use('/app', express.static(clientDistDir, { etag: true, setHeaders: staticCacheHeaders }));

app.get(/^\/app(?:\/.*)?$/, (_req, res) => {
    res.sendFile(path.join(clientDistDir, 'index.html'));
});

app.get('/planificacion', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'planificacion.html'));
});

app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${String(req.url).replace(/([?&]key=)[^&]*/g, '$1***')}`);
    next();
});

// Asistente IA de viajes (/api/v1/asistente/*): todo pide sesion; ver src/asistente/rutas.ts
registrarRutasAsistente(app, { prisma, requireAuth });
// Torre de Control 3D: aislada, si falla al registrarse el resto del servidor arranca igual
// leerTorre: la Torre ya armada, para los modulos que la necesitan (null si no se pudo registrar)
let leerTorre: LeerTorre | null = null;
try {
    leerTorre = registrarRutasTorre(app, {
        prisma, requireAuth, io,
        leerConfigGps: () => leerConfigGps(),
        cortesDeGps: (ids: number[]) => cortesDeGps(ids),
        verificarToken: async (token: string) => {
            try {
                const p: any = jwt.verify(String(token || ''), JWT_SECRET);
                const uid = p && p.userId ? String(p.userId) : '';
                if (!uid || !(await _tokenUserActive(uid))) return null;
                return { userId: uid, role: String(p.role || '') };
            } catch { return null; }
        },
    }).leerTorre;
} catch (e: any) {
    console.warn('[torre3d] no se pudo registrar:', e?.message || e);
}
// Torre profesional, ronda 1: vista de un reparto, calidad del GPS y avisos.
// Cada modulo aislado: si uno falla al registrarse, los demas y el servidor arrancan igual.
try { registrarRutasReparto(app, { prisma, requireAuth, leerTorre }); }
catch (e: any) { console.warn('[torre-reparto] no se pudo registrar:', e?.message || e); }
try { registrarCalidadGps(app, { prisma, requireAuth, leerTorre }); }
catch (e: any) { console.warn('[calidad-gps] no se pudo registrar:', e?.message || e); }
// Arranca los relojes (alertas cada 60 s; cierre del dia, mail y Excel cada 5 min). Mail y Excel nacen apagados.
try { iniciarAvisosGps(app, { prisma, requireAuth, io, leerTorre, logAction }); }
catch (e: any) { console.warn('[avisos-gps] no se pudo iniciar:', e?.message || e); }

// ── Audit Log Helper ─────────────────────────────────────────────────────────
async function logAction(
    req: express.Request,
    action: 'CREATE' | 'UPDATE' | 'DELETE',
    entity: string,
    entityId?: string | number | null,
    entityName?: string | null,
    before?: any,
    after?: any
) {
    try {
        const actorName = String(req.headers['x-actor-name'] || '').trim() || null;
        const actorId   = String(req.headers['x-actor-id']   || '').trim() || null;
        const ip = (req.headers['x-forwarded-for'] as string || req.socket?.remoteAddress || '').split(',')[0].trim();
        await (prisma as any).auditLog.create({
            data: {
                userId:     actorId,
                userName:   actorName,
                action,
                entity,
                entityId:   entityId != null ? String(entityId) : null,
                entityName: entityName ?? null,
                before:     before != null ? JSON.stringify(before) : null,
                after:      after  != null ? JSON.stringify(after)  : null,
                ip:         ip || null,
            }
        });
    } catch (e) {
        // Audit never breaks the main flow
        console.warn('[audit] Error logging action:', e);
    }
}

// ── Historial (cambios de negocio: menú, cupos, datos) ──────────────────────
async function logHistorial(
    req: express.Request,
    args: {
        clientId?: string | null,
        clientName?: string | null,
        category: 'MENU' | 'CUPOS' | 'DATOS',
        field: string,
        oldValue?: any,
        newValue?: any,
        note?: string | null,
    }
) {
    try {
        const actorName = String(req.headers['x-actor-name'] || '').trim() || null;
        const actorId   = String(req.headers['x-actor-id']   || '').trim() || null;
        const stringify = (v: any) => v == null ? null : (typeof v === 'object' ? JSON.stringify(v) : String(v));
        await (prisma as any).historial.create({
            data: {
                clientId:   args.clientId ?? null,
                clientName: args.clientName ?? null,
                category:   args.category,
                field:      args.field,
                oldValue:   stringify(args.oldValue),
                newValue:   stringify(args.newValue),
                userId:     actorId,
                userName:   actorName,
                note:       args.note ?? null,
            }
        });
    } catch (e) {
        console.warn('[historial] Error logging change:', e);
    }
}

app.get('/api/v1/historial', async (req, res) => {
    try {
        const limit    = Math.min(Number(req.query.limit  || 200), 500);
        const offset   = Number(req.query.offset || 0);
        const category = String(req.query.category || '').trim() || undefined;
        const clientId = String(req.query.clientId || '').trim() || undefined;
        const user     = String(req.query.user || '').trim() || undefined;
        const from     = req.query.from ? new Date(String(req.query.from)) : undefined;
        const to       = req.query.to   ? new Date(String(req.query.to))   : undefined;

        const where: any = {};
        if (category) where.category = category;
        if (clientId) where.clientId = clientId;
        if (user)     where.userName = { contains: user };
        if (from || to) {
            where.createdAt = {};
            if (from) where.createdAt.gte = from;
            if (to)   where.createdAt.lte = to;
        }

        const [logs, total] = await Promise.all([
            (prisma as any).historial.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip: offset,
            }),
            (prisma as any).historial.count({ where })
        ]);
        res.json({ logs, total, limit, offset });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error en historial' });
    }
});

// ── Audit Log Endpoint ───────────────────────────────────────────────────────
/** Health check liviano para que el dispositivo mida latencia y señal. */
app.get('/api/v1/ping', (_req, res) => {
    res.json({ ok: true, ts: Date.now() });
});

app.get('/api/v1/audit', async (req, res) => {
    try {
        const limit  = Math.min(Number(req.query.limit  || 200), 500);
        const offset = Number(req.query.offset || 0);
        const entity = String(req.query.entity || '').trim() || undefined;
        const user   = String(req.query.user   || '').trim() || undefined;
        const from   = req.query.from ? new Date(String(req.query.from)) : undefined;
        const to     = req.query.to   ? new Date(String(req.query.to))   : undefined;

        const where: any = {};
        if (entity) where.entity = entity;
        if (user)   where.userName = { contains: user };
        if (from || to) {
            where.createdAt = {};
            if (from) where.createdAt.gte = from;
            if (to)   where.createdAt.lte = to;
        }

        const [logs, total] = await Promise.all([
            (prisma as any).auditLog.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                take: limit,
                skip: offset
            }),
            (prisma as any).auditLog.count({ where })
        ]);
        res.json({ logs, total, limit, offset });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error en audit log' });
    }
});

// Seed Initial Tenant
async function initTenant() {
    const tenantId = 'default-tenant';
    await prisma.tenant.upsert({
        where: { id: tenantId },
        update: {},
        create: { id: tenantId, name: 'Real de Catorce' }
    });
}

function runPrismaDbPush(): Promise<void> {
    return new Promise((resolve, reject) => {
        const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
        // SIN --accept-data-loss: si Prisma detecta que va a borrar columnas/tablas, falla.
        // Esto protege los datos del operador en producción.
        const child = spawn(npxCmd, ['prisma', 'db', 'push'], {
            cwd: path.join(__dirname, '..'),
            stdio: 'inherit'
        });

        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`prisma db push failed with exit code ${code}`));
        });
    });
}

async function applyColumnMigrations() {
    // Migraciones aditivas seguras (ADD COLUMN IF NOT EXISTS): no destruyen datos.
    // Cada migración es idempotente y solo agrega lo que falta.
    const migrations: { name: string; sql: string }[] = [
        {
            name: 'DeviceLocation.isActive',
            sql: `ALTER TABLE "DeviceLocation" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true`
        },
        {
            name: 'DeviceLocation.isActive index',
            sql: `CREATE INDEX IF NOT EXISTS "DeviceLocation_isActive_timestamp_idx" ON "DeviceLocation"("isActive", "timestamp")`
        },
    ];
    for (const m of migrations) {
        try {
            await prisma.$executeRawUnsafe(m.sql);
            console.log(`[startup] Migration OK: ${m.name}`);
        } catch (e: any) {
            console.warn(`[startup] Migration skipped (${m.name}): ${e?.message?.slice(0, 100)}`);
        }
    }
}

async function ensureSchemaReady() {
    // SOLO correr db push si las tablas core no existen (DB recién creada).
    // NUNCA correr en cada arranque: aunque db push sin --accept-data-loss falla
    // ante data-loss, igual puede modificar índices o columnas opcionales.
    // Si falta una tabla, lo detectamos por el query de Tenant.
    try {
        await prisma.$queryRawUnsafe('SELECT 1 FROM "Tenant" LIMIT 1');
        // Si Tenant existe, asumimos que el schema base ya fue aplicado.
        // Aplicar solo migraciones aditivas (ADD COLUMN IF NOT EXISTS) que son seguras.
        await applyColumnMigrations();
        console.log('[startup] Schema check OK (Tenant table exists).');
    } catch (err: any) {
        const code = err?.code;
        const msg = String(err?.message || '');
        const missingTable =
            code === 'P2021' ||
            (code === 'P2010' && (
                /no such table:\s*tenant/i.test(msg) ||
                /relation "Tenant" does not exist/i.test(msg) ||
                /relation "tenant" does not exist/i.test(msg)
            ));
        if (!missingTable) {
            console.error('[startup] Unexpected DB error during schema check:', msg);
            throw err;
        }
        console.warn('[startup] Tenant table missing, running `prisma db push` (sin --accept-data-loss)...');
        await runPrismaDbPush();
        await prisma.$queryRawUnsafe('SELECT 1 FROM "Tenant" LIMIT 1');
        console.log('[startup] Prisma schema applied successfully.');
    }
}

/** Usuario chofer para rutas vinculadas a viajes semanales (username = nombre en mayúsculas). */
async function upsertDriverUserForPlanning(driverName: string | null | undefined, tenantId: string) {
    const username = String(driverName ?? '').trim().toUpperCase();
    if (!username || username === 'SIN CHOFER') {
        throw new Error('Asigná un chofer válido al viaje');
    }
    return prisma.user.upsert({
        where: { username },
        update: { fullName: username },
        create: {
            username,
            password: 'r14',
            fullName: username,
            role: 'DRIVER',
            tenantId
        }
    });
}

/**
 * Dado un Trip, resuelve QUÉ usuario de la app móvil debe recibir la ruta.
 * Prioriza trip.assignedMobileUser (chofer nombrado) > trip.reparto > trip.driver (legacy).
 * Devuelve el User correspondiente o null si no se puede resolver.
 */
/** Busca la cuenta del chofer por nombre, probando con espacios y con guiones
 *  bajos. Sin distinguir mayusculas: antes buscaba "JUAN" exacto y un chofer
 *  creado como "juan" nunca era encontrado, asi que sus viajes quedaban
 *  asignados a otro usuario y en su app no le aparecia nada.
 *
 *  Mira el usuario Y el nombre completo, y no solo los DRIVER: si la cuenta
 *  existe con el usuario mal escrito, o quedo con rol CHOFER, o esta dada de
 *  baja, hay que ENCONTRARLA igual. Si no, cada viaje con ese nombre fabricaba
 *  una cuenta nueva y los duplicados volvian solos. */
async function findDriverUser(name: string) {
    const base = String(name || '').trim();
    if (!base) return null;
    const variantes = [...new Set([base, base.replace(/\s+/g, '_'), base.replace(/_/g, ' ')])];
    // Primero la cuenta que puede recibir viajes; despues cualquiera con ese nombre
    for (const roles of [['DRIVER'], ['CHOFER'], ['BLOCKED']]) {
        for (const v of variantes) {
            const user = await prisma.user.findFirst({
                where: {
                    role: { in: roles },
                    OR: [
                        { username: { equals: v, mode: 'insensitive' } },
                        { fullName: { equals: v, mode: 'insensitive' } }
                    ]
                }
            });
            if (user) return user;
        }
    }
    return null;
}

async function resolveRepartoUserForTrip(trip: { reparto?: string | null; driver?: string | null; assignedMobileUser?: string | null }, tenantId: string) {
    // 1. Prioridad máxima: chofer asignado con nombre propio
    const mobileUser = String(trip.assignedMobileUser ?? '').trim();
    if (mobileUser) {
        const user = await findDriverUser(mobileUser);
        if (user) return user;
    }
    // 2. Reparto como usuario móvil (modelo anterior)
    const repartoName = String(trip.reparto ?? '').trim();
    if (repartoName) {
        const user = await findDriverUser(repartoName);
        if (user) return user;
    }
    // 3. Fallback legacy: el campo driver es el username del usuario móvil
    const driverName = String(trip.driver ?? '').trim();
    if (driverName && driverName.toUpperCase() !== 'SIN CHOFER') {
        const existing = await findDriverUser(driverName);
        if (existing) return existing;
        // Si no existe, usamos upsert legacy para no romper viajes viejos
        return upsertDriverUserForPlanning(driverName, tenantId);
    }
    return null;
}

// --- Redirigir raíz directo al sistema de planificación ---
app.get('/', (_req, res) => {
    res.redirect(302, '/planificacion');
});

// --- NEW V1 API (SaaS / VRP) ---

// Health check (para que el cliente detecte si la API está online)
app.get('/api/health', (req, res) => {
    res.json({
        ok: true,
        ready: startupReady,
        startupError,
        timestamp: new Date().toISOString()
    });
});

// Preflight operativo diario: API, Maps, choferes, credenciales y rutas de hoy.
app.get('/api/v1/preflight', async (_req, res) => {
    try {
        const now = new Date();
        const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

        const [drivers, todayRoutes, mapsSetting] = await Promise.all([
            prisma.user.findMany({
                where: { role: { in: ['DRIVER', 'BLOCKED'] } },
                select: { id: true, username: true, role: true, password: true }
            }),
            prisma.route.findMany({
                where: { date: { gte: dayStart, lte: dayEnd } },
                select: { id: true, driverId: true }
            }),
            prisma.appSettings.findUnique({ where: { key: 'google_maps_api_key_server' }, select: { value: true } })
        ]);

        const activeDrivers = drivers.filter((d) => String(d.role).toUpperCase() === 'DRIVER');
        const blockedDrivers = drivers.filter((d) => String(d.role).toUpperCase() === 'BLOCKED');
        const routeCountByDriver = new Map<string, number>();
        for (const r of todayRoutes) {
            if (!r.driverId) continue;
            routeCountByDriver.set(r.driverId, (routeCountByDriver.get(r.driverId) || 0) + 1);
        }

        const driversWithoutRoute = activeDrivers
            .filter((d) => (routeCountByDriver.get(d.id) || 0) === 0)
            .map((d) => d.username)
            .sort((a, b) => a.localeCompare(b, 'es'));

        const driversWithoutPassword = activeDrivers
            .filter((d) => !String(d.password || '').trim())
            .map((d) => d.username)
            .sort((a, b) => a.localeCompare(b, 'es'));

        let mapsKey = '';
        try {
            const parsed = mapsSetting?.value ? JSON.parse(mapsSetting.value) : '';
            if (typeof parsed === 'string') mapsKey = parsed.trim();
        } catch {
            mapsKey = '';
        }
        if (!mapsKey) {
            mapsKey =
                process.env.GOOGLE_DIRECTIONS_API_KEY ||
                process.env.GOOGLE_MAPS_API_KEY ||
                process.env.GOOGLE_MAPS_SERVER_KEY ||
                '';
            mapsKey = String(mapsKey).trim();
        }

        let googleMapsReachable = false;
        let googleMapsMessage = '';
        if (!mapsKey) {
            googleMapsMessage = 'Sin clave configurada en settings/env.';
        } else {
            try {
                const testUrl =
                    'https://maps.googleapis.com/maps/api/geocode/json' +
                    `?address=${encodeURIComponent('Burzaco Buenos Aires')}` +
                    `&key=${encodeURIComponent(mapsKey)}`;
                const gRes = await fetchWithTimeout(testUrl, {}, 5000);
                const gData = (await gRes.json().catch(() => ({}))) as { status?: string; error_message?: string };
                googleMapsReachable = gRes.ok && gData?.status === 'OK';
                googleMapsMessage = googleMapsReachable
                    ? 'Clave válida y API de Google operativa.'
                    : `Google respondió: ${gData?.status || `HTTP ${gRes.status}`}${gData?.error_message ? ` - ${gData.error_message}` : ''}`;
            } catch (e: any) {
                googleMapsReachable = false;
                googleMapsMessage = e?.message || 'No se pudo validar Google Maps.';
            }
        }

        const checks = {
            api: {
                status: startupReady ? 'pass' : 'fail',
                message: startupReady ? 'API en línea.' : `Startup no listo: ${startupError || 'sin detalle'}`
            },
            googleMaps: {
                status: googleMapsReachable ? 'pass' : 'fail',
                message: googleMapsMessage
            },
            drivers: {
                status: activeDrivers.length > 0 ? 'pass' : 'fail',
                totalActive: activeDrivers.length,
                totalBlocked: blockedDrivers.length,
                message: activeDrivers.length > 0 ? 'Choferes activos detectados.' : 'No hay choferes activos.'
            },
            credentials: {
                status: driversWithoutPassword.length === 0 ? 'pass' : 'fail',
                withoutPassword: driversWithoutPassword,
                message:
                    driversWithoutPassword.length === 0
                        ? 'Todos los choferes activos tienen contraseña.'
                        : `Choferes sin contraseña: ${driversWithoutPassword.length}`
            },
            routesToday: {
                status: driversWithoutRoute.length === 0 ? 'pass' : (todayRoutes.length > 0 ? 'warn' : 'fail'),
                totalRoutes: todayRoutes.length,
                withoutRoute: driversWithoutRoute,
                message:
                    todayRoutes.length === 0
                        ? 'No hay rutas cargadas para hoy.'
                        : driversWithoutRoute.length === 0
                            ? 'Todos los choferes activos tienen ruta hoy.'
                            : `Choferes sin ruta hoy: ${driversWithoutRoute.length}`
            }
        };

        res.json({
            ok: checks.api.status === 'pass' && checks.googleMaps.status === 'pass' && checks.drivers.status === 'pass',
            generatedAt: new Date().toISOString(),
            date: dayStart.toISOString().slice(0, 10),
            checks
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error ejecutando preflight operativo' });
    }
});

// Auth
app.post('/api/auth/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;
        // La app movil manda el usuario en MAYUSCULAS y sin espacios, pero en la
        // base hay usuarios creados en minusculas (ej. "juan"): con busqueda exacta
        // no los encontraba y respondia "Credenciales invalidas" aunque la clave
        // fuera correcta. Primero exacto; si no, sin distinguir mayusculas.
        const uname = String(username || '').trim();
        const user = (await prisma.user.findUnique({ where: { username: uname } }))
            || (uname ? await prisma.user.findFirst({ where: { username: { equals: uname, mode: 'insensitive' } } }) : null);
        if (!user) return res.status(401).json({ error: "Credenciales inválidas" });

        if (String(user.role || '').toUpperCase() === 'BLOCKED') {
            return res.status(403).json({ error: "Usuario bloqueado. Contactá al administrador." });
        }

        // CHOFER y AUXILIAR son fichas de personal, NO cuentas de acceso: se crean
        // solas desde los nombres que figuran en los viajes y quedan con la clave
        // "-". Sin este corte, cualquiera que supiera el nombre de la ficha entraba
        // al sistema escribiendo "-".
        if (['CHOFER', 'AUXILIAR'].includes(String(user.role || '').toUpperCase())) {
            return res.status(403).json({ error: "Esa ficha es de personal, no una cuenta para entrar al sistema." });
        }

        // Verificación: soporte de contraseñas bcrypt (hash $2*) y plain-text legacy
        let isValid = false;
        const isBcrypt = user.password.startsWith('$2');
        if (isBcrypt) {
            isValid = await verifyPassword(password, user.password).catch(() => false);
        } else {
            // Contraseña plain-text (migración legacy): comparar y luego hashear
            isValid = (password === user.password);
            if (isValid) {
                const hashed = await hashPassword(password);
                await prisma.user.update({ where: { id: user.id }, data: { password: hashed } }).catch(() => {});
            }
        }

        if (!isValid) return res.status(401).json({ error: "Credenciales inválidas" });

        const token = generateToken({ id: user.id, username: user.username, role: user.role, fullName: user.fullName });
        return res.json({
            success: true,
            token,
            user: { id: user.id, fullName: user.fullName, role: user.role, tenantId: user.tenantId }
        });
    } catch (e) {
        res.status(500).json({ error: "Error de login" });
    }
});

// --- ALERTS API ---
app.get('/api/v1/alerts', async (req, res) => {
    try {
        const alerts = await prisma.alert.findMany({
            where: { tenantId: 'default-tenant' },
            orderBy: { createdAt: 'desc' }
        });
        res.json(alerts);
    } catch (e) {
        res.status(500).json({ error: "Failed to fetch alerts" });
    }
});

app.post('/api/v1/alerts', async (req, res) => {
    try {
        const alert = await prisma.alert.create({
            data: { ...req.body, tenantId: 'default-tenant' }
        });
        res.json(alert);
    } catch (e) {
        res.status(500).json({ error: "Failed to create alert" });
    }
});

app.delete('/api/v1/alerts/cleanup', async (req, res) => {
    try {
        const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const result = await prisma.alert.deleteMany({
            where: {
                createdAt: { lt: twentyFourHoursAgo }
            }
        });
        res.json({ success: true, count: result.count });
    } catch (e) {
        res.status(500).json({ error: "Failed to cleanup alerts" });
    }
});

// Fleet & Clients
app.get('/api/v1/vehicles', async (req, res) => {
    res.json(await prisma.vehicle.findMany({ where: { tenantId: 'default-tenant' } }));
});

app.post('/api/v1/vehicles', async (req, res) => {
    try {
        const body = req.body || {};
        const plate = String(body.plate || '').trim();
        if (!plate) return res.status(400).json({ error: 'plate es obligatorio' });

        // Whitelist de campos del schema Vehicle. Cualquier otro campo se descarta
        // silenciosamente para no romper con "Unknown argument" de Prisma.
        const ALLOWED = [
            'model', 'capacityWeight', 'capacityVolume', 'isRefrigerated',
            'status', 'contractType', 'driverName', 'fuelType', 'insurance',
            'usefulLife', 'vehicleType', 'currentKm'
        ] as const;

        const toNum = (v: any): number | null => {
            if (v === null || v === undefined || v === '') return null;
            const n = Number(String(v).replace(/[^\d.-]/g, ''));
            return Number.isFinite(n) ? n : null;
        };

        const data: any = {};
        for (const key of ALLOWED) {
            if (body[key] === undefined) continue;
            if (key === 'capacityWeight' || key === 'capacityVolume' || key === 'currentKm') {
                data[key] = toNum(body[key]);
            } else if (key === 'isRefrigerated') {
                data[key] = !!body[key];
            } else {
                const s = String(body[key] ?? '').trim();
                data[key] = s === '' ? null : s;
            }
        }

        const tenantId = 'default-tenant';
        const vehicle = await prisma.vehicle.upsert({
            where: { plate },
            update: data,
            create: { plate, tenantId, ...data }
        });

        // Auto-crear usuario login para el chofer si el vehiculo es Propio.
        // Esto ocurre SOLO cuando el operador da de alta o actualiza un vehiculo
        // (no en cada lectura del modulo de flota).
        let driverUserCreated = false;
        if (data.contractType && String(data.contractType).toLowerCase() === 'propio'
            && data.driverName && String(data.driverName).trim() !== ''
            && String(data.driverName).trim().toUpperCase() !== 'SIN CHOFER') {
            const username = String(data.driverName).trim().toUpperCase();
            const before = await prisma.user.findUnique({ where: { username } });
            await prisma.user.upsert({
                where: { username },
                update: { fullName: username },
                create: {
                    username,
                    password: 'r14',
                    fullName: username,
                    role: 'DRIVER',
                    tenantId
                }
            });
            driverUserCreated = !before;
        }

        res.json({ ...vehicle, _meta: { driverUserCreated } });
    } catch (e: any) {
        console.error("Error saving vehicle:", e);
        const msg = e?.message || 'Error al guardar vehiculo';
        // P2002 = unique constraint, P2025 = not found
        if (e?.code === 'P2002') return res.status(409).json({ error: 'Patente duplicada' });
        res.status(500).json({ error: msg });
    }
});

app.delete('/api/v1/vehicles/:id', async (req, res) => {
    try {
        await prisma.vehicle.delete({ where: { id: req.params.id } });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: "Failed to delete vehicle" });
    }
});

/** Geocodificación inversa: lat/lng → dirección con calle y altura. */
async function reverseGeocode(lat: number, lng: number): Promise<string | null> {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`;
    const res = await fetch(url, {
        headers: { 'User-Agent': 'RealDeCatorce-App/1.0 (logistica; contacto@ejemplo.com)' }
    });
    if (!res.ok) return null;
    const data = await res.json();
    const addr = data?.address;
    if (!addr) return null;
    const calle = (addr.road || addr.street || addr.pedestrian || addr.footway || '').trim();
    const altura = (addr.house_number || addr.house_name || '').trim() || 'S/N';
    const direccionYAltura = calle ? `${calle} ${altura}` : (altura !== 'S/N' ? altura : null);
    const resto = [
        addr.suburb || addr.neighbourhood || addr.quarter,
        addr.city || addr.town || addr.village || addr.municipality,
        addr.state,
        addr.country
    ].filter(Boolean);
    const full = direccionYAltura ? [direccionYAltura, ...resto].join(', ') : resto.join(', ');
    return full.replace(/\s+/g, ' ').trim() || data?.display_name || null;
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

app.post('/api/v1/clients', async (req, res) => {
    try {
        const raw = req.body || {};
        const name = String(raw.name ?? '').trim();
        if (!name) {
            return res.status(400).json({ error: 'El nombre es obligatorio' });
        }
        let serviceTime = parseInt(String(raw.serviceTime), 10);
        if (!Number.isFinite(serviceTime) || serviceTime < 1) serviceTime = 15;
        const latNum = raw.latitude != null && raw.latitude !== '' ? Number(raw.latitude) : NaN;
        const lngNum = raw.longitude != null && raw.longitude !== '' ? Number(raw.longitude) : NaN;
        const lat = Number.isFinite(latNum) ? latNum : null;
        const lng = Number.isFinite(lngNum) ? lngNum : null;
        const data: any = {
            tenantId: 'default-tenant',
            name,
            address: raw.address != null && String(raw.address).trim() ? String(raw.address).trim() : null,
            latitude: lat,
            longitude: lng,
            timeWindowStart: raw.timeWindowStart ? String(raw.timeWindowStart) : null,
            timeWindowEnd: raw.timeWindowEnd ? String(raw.timeWindowEnd) : null,
            serviceTime,
            zone: raw.zone != null && String(raw.zone).trim() ? String(raw.zone).trim() : null,
            barrio: raw.barrio != null && String(raw.barrio).trim() ? String(raw.barrio).trim() : null,
            priority: parseInt(String(raw.priority), 10) || 0,
            menu: raw.menu != null && String(raw.menu).trim() ? String(raw.menu).trim() : null,
            cupos: raw.cupos == null
                ? null
                : (typeof raw.cupos === 'object' ? JSON.stringify(raw.cupos) : String(raw.cupos)),
            businessUnits: raw.businessUnits == null
                ? null
                : (typeof raw.businessUnits === 'object' ? JSON.stringify(raw.businessUnits) : String(raw.businessUnits)),
            tipo: raw.tipo != null && String(raw.tipo).trim() ? String(raw.tipo).trim() : null,
            localidad: raw.localidad != null && String(raw.localidad).trim() ? String(raw.localidad).trim() : null,
            partido: raw.partido != null && String(raw.partido).trim() ? String(raw.partido).trim() : null,
            contactName: textoContacto(raw.contactName, 120),
            contactStaff: textoContacto(raw.contactStaff, 120),
            contactPhone: textoContacto(raw.contactPhone, 40),
        };
        if (lat != null && lng != null && !data.address) {
            const address = await reverseGeocode(lat, lng);
            if (address) data.address = address;
        }
        const client = await prisma.client.create({ data });
        res.json(client);
    } catch (e: any) {
        console.error('POST /clients:', e);
        res.status(500).json({ error: e?.message || 'Error al crear cliente' });
    }
});

/** Pasa lo que manda la pantalla a lo que entiende la base: recorta, deja en
 *  null lo que queda vacio y guarda como texto lo que viaja en JSON. Lo usan el
 *  guardado de a uno y el de a muchos, para que un campo se limpie igual por
 *  los dos caminos. */
function normalizarDatosDeCliente(raw: any): any {
    const data: any = {};
    if (raw.name !== undefined) data.name = String(raw.name).trim();
    if (raw.address !== undefined) {
        data.address = raw.address != null && String(raw.address).trim() ? String(raw.address).trim() : null;
    }
    if (raw.zone !== undefined) {
        data.zone = raw.zone != null && String(raw.zone).trim() ? String(raw.zone).trim() : null;
    }
    if (raw.barrio !== undefined) {
        data.barrio = raw.barrio != null && String(raw.barrio).trim() ? String(raw.barrio).trim() : null;
    }
    if (raw.timeWindowStart !== undefined) data.timeWindowStart = raw.timeWindowStart ? String(raw.timeWindowStart) : null;
    if (raw.timeWindowEnd !== undefined) data.timeWindowEnd = raw.timeWindowEnd ? String(raw.timeWindowEnd) : null;
    if (raw.serviceTime !== undefined) {
        const st = parseInt(String(raw.serviceTime), 10);
        data.serviceTime = Number.isFinite(st) && st > 0 ? st : 15;
    }
    if (raw.priority !== undefined) data.priority = parseInt(String(raw.priority), 10) || 0;
    if (raw.menu !== undefined) {
        data.menu = raw.menu != null && String(raw.menu).trim() ? String(raw.menu).trim() : null;
    }
    if (raw.cupos !== undefined) {
        // Acepta objeto o string JSON. Lo persistimos como string JSON.
        if (raw.cupos == null) {
            data.cupos = null;
        } else if (typeof raw.cupos === 'object') {
            data.cupos = JSON.stringify(raw.cupos);
        } else {
            data.cupos = String(raw.cupos);
        }
    }
    if (raw.businessUnits !== undefined) {
        // Array de { unidad, reparto }. Lo persistimos como string JSON.
        if (raw.businessUnits == null) {
            data.businessUnits = null;
        } else if (typeof raw.businessUnits === 'object') {
            data.businessUnits = JSON.stringify(raw.businessUnits);
        } else {
            data.businessUnits = String(raw.businessUnits);
        }
    }
    if (raw.tipo !== undefined) data.tipo = raw.tipo != null && String(raw.tipo).trim() ? String(raw.tipo).trim() : null;
    if (raw.localidad !== undefined) data.localidad = raw.localidad != null && String(raw.localidad).trim() ? String(raw.localidad).trim() : null;
    if (raw.partido !== undefined) data.partido = raw.partido != null && String(raw.partido).trim() ? String(raw.partido).trim() : null;
    if (raw.contactName !== undefined) data.contactName = textoContacto(raw.contactName, 120);
    if (raw.contactStaff !== undefined) data.contactStaff = textoContacto(raw.contactStaff, 120);
    if (raw.contactPhone !== undefined) data.contactPhone = textoContacto(raw.contactPhone, 40);
    if (raw.latitude !== undefined) {
        const s = raw.latitude !== null && raw.latitude !== '' ? String(raw.latitude).trim().replace(',', '.') : '';
        const n = s === '' ? NaN : Number(s);
        data.latitude = Number.isFinite(n) ? n : null;
    }
    if (raw.longitude !== undefined) {
        const s = raw.longitude !== null && raw.longitude !== '' ? String(raw.longitude).trim().replace(',', '.') : '';
        const n = s === '' ? NaN : Number(s);
        data.longitude = Number.isFinite(n) ? n : null;
    }
    if (raw.requiresProofPhoto !== undefined) data.requiresProofPhoto = Boolean(raw.requiresProofPhoto);
    return data;
}

/** En que parte de la ficha cae cada campo, para el historial. */
const CATEGORIA_DE_CAMPO: Record<string, 'DATOS' | 'MENU' | 'CUPOS'> = {

            name:            'DATOS',
            address:         'DATOS',
            zone:            'DATOS',
            barrio:          'DATOS',
            timeWindowStart: 'DATOS',
            timeWindowEnd:   'DATOS',
            latitude:        'DATOS',
            longitude:       'DATOS',
            menu:            'MENU',
            cupos:           'CUPOS',
            businessUnits:   'DATOS',
            tipo:            'DATOS',
            localidad:       'DATOS',
            partido:         'DATOS',
            contactName:     'DATOS',
            contactStaff:    'DATOS',
            contactPhone:    'DATOS',
    requiresProofPhoto: 'DATOS',
};

/** Deja anotado en el historial cada campo que cambio de verdad. */
async function logCambiosDeCliente(req: any, prev: any, nuevo: any, data: any): Promise<void> {
    if (!prev) return;
    for (const [f, category] of Object.entries(CATEGORIA_DE_CAMPO)) {
        if (data[f] !== undefined && String(prev[f] ?? '') !== String(nuevo[f] ?? '')) {
            await logHistorial(req, {
                clientId:   nuevo.id,
                clientName: nuevo.name,
                category,
                field:      f,
                oldValue:   prev[f],
                newValue:   nuevo[f],
            });
        }
    }
}

/** Los campos que se pueden cambiar de a muchos.
 *
 *  Quedan afuera a proposito el nombre, la direccion y las coordenadas: son de
 *  cada establecimiento y ponerle el mismo a veinte no quiere decir nada. Los
 *  cupos tampoco: son el numero de chicos de esa escuela. */
const CAMPOS_MASIVOS = ['localidad', 'partido', 'barrio', 'zone', 'tipo', 'menu',
    'serviceTime', 'timeWindowStart', 'timeWindowEnd', 'businessUnits', 'requiresProofPhoto'];
const TOPE_MASIVO = 500;

/** Cambia los mismos campos en varios establecimientos de una.
 *  PATCH /api/v1/clients/bulk { ids: [], data: {} }
 *  Va ANTES que /clients/:id: si no, Express toma "bulk" como un id. */
app.patch('/api/v1/clients/bulk', async (req: any, res: any) => {
    try {
        const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        const pedido = req.body?.data || {};
        if (!ids.length) return res.status(400).json({ error: 'No hay establecimientos seleccionados' });
        if (ids.length > TOPE_MASIVO) return res.status(400).json({ error: `Son demasiados de una: hasta ${TOPE_MASIVO}` });
        const prohibidos = Object.keys(pedido).filter((k) => !CAMPOS_MASIVOS.includes(k));
        if (prohibidos.length) {
            return res.status(400).json({ error: `Estos campos no se cambian de a muchos: ${prohibidos.join(', ')}` });
        }
        const data = normalizarDatosDeCliente(pedido);
        if (!Object.keys(data).length) return res.status(400).json({ error: 'Nada que cambiar' });

        const antes = await prisma.client.findMany({ where: { id: { in: ids } } });
        const porId = new Map(antes.map((c) => [c.id, c]));
        const cambiados: any[] = [], iguales: any[] = [], errores: any[] = [];
        for (const id of ids) {
            const prev: any = porId.get(id);
            if (!prev) { errores.push({ id, name: id, motivo: 'ya no existe' }); continue; }
            // Los que ya tenian ese valor no se tocan: asi el historial queda
            // con los que de verdad cambiaron y no con los veinte seleccionados.
            const distinto = Object.keys(data).some((k) => String(prev[k] ?? '') !== String(data[k] ?? ''));
            if (!distinto) { iguales.push({ id, name: prev.name }); continue; }
            try {
                const nuevo = await prisma.client.update({ where: { id }, data });
                await logCambiosDeCliente(req, prev, nuevo, data);
                cambiados.push({ id, name: nuevo.name });
            } catch (e: any) {
                errores.push({ id, name: prev.name, motivo: e?.message || 'error al guardar' });
            }
        }
        res.json({ ok: true, cambiados: cambiados.length, iguales: iguales.length, errores, detalle: { cambiados, iguales } });
    } catch (e: any) {
        console.error('clients/bulk:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra varios establecimientos de una y dice por que no pudo con los que no.
 *  El motivo importa: el que esta en una parada de un viaje no se puede borrar,
 *  y sin saber cual es uno vuelve a intentarlo sin entender.
 *  POST /api/v1/clients/bulk-delete { ids: [] } */
app.post('/api/v1/clients/bulk-delete', async (req: any, res: any) => {
    try {
        const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ids.length) return res.status(400).json({ error: 'No hay establecimientos seleccionados' });
        if (ids.length > TOPE_MASIVO) return res.status(400).json({ error: `Son demasiados de una: hasta ${TOPE_MASIVO}` });
        const antes = await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
        const porId = new Map(antes.map((c) => [c.id, c]));
        const conParadas = await prisma.stop.groupBy({
            by: ['clientId'], where: { clientId: { in: ids } }, _count: { _all: true }
        });
        const paradasDe = new Map(conParadas.map((g: any) => [g.clientId, g._count._all]));
        const borrados: any[] = [], errores: any[] = [];
        for (const id of ids) {
            const c = porId.get(id);
            if (!c) { errores.push({ id, name: id, motivo: 'ya no existe' }); continue; }
            const n = Number(paradasDe.get(id) || 0);
            if (n > 0) { errores.push({ id, name: c.name, motivo: `está en ${n} parada(s) de viajes` }); continue; }
            try {
                await prisma.client.delete({ where: { id } });
                borrados.push({ id, name: c.name });
            } catch (e: any) {
                errores.push({ id, name: c.name, motivo: e?.message || 'error al borrar' });
            }
        }
        res.json({ ok: true, borrados: borrados.length, errores, detalle: { borrados } });
    } catch (e: any) {
        console.error('clients/bulk-delete:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.patch('/api/v1/clients/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const raw = req.body || {};
        const data: any = normalizarDatosDeCliente(raw);
        const lat = data.latitude !== undefined ? data.latitude : undefined;
        const lng = data.longitude !== undefined ? data.longitude : undefined;
        const addr = data.address !== undefined ? data.address : undefined;
        if (lat != null && lng != null && (addr === undefined || !addr || !String(addr).trim())) {
            const address = await reverseGeocode(lat, lng);
            if (address) data.address = address;
        }
        if (Object.keys(data).length === 0) {
            return res.status(400).json({ error: 'Nada que actualizar' });
        }
        // Leer estado anterior para registrar historial de cambios visibles
        const prevClient = await prisma.client.findUnique({ where: { id: String(id) } });
        // Coordenadas viejas = direccion vieja: el punto del mapa queda apuntando
        // a otro lado y el chofer lo ve asi en el telefono. Se limpian, igual que
        // en la correccion en lote. Si el mismo pedido trae coordenadas, no: eso
        // es mover el punto a mano, no cambiar la direccion.
        if (prevClient && data.address !== undefined
            && data.latitude === undefined && data.longitude === undefined
            // Si antes no tenia direccion, el punto no salio de ella: lo puso
            // alguien a mano en el mapa y hay que dejarlo.
            && String(prevClient.address ?? '').trim()
            && String(prevClient.address ?? '') !== String(data.address ?? '')) {
            data.latitude = null;
            data.longitude = null;
        }
        const updatedClient = await prisma.client.update({
            where: { id: String(id) },
            data
        });
        await logCambiosDeCliente(req, prevClient, updatedClient, data);
        res.json(updatedClient);
    } catch (e: any) {
        console.error("Error updating client:", e);
        res.status(500).json({ error: e?.message || 'Failed to update client' });
    }
});

let backfillAddressesDone = false;
async function backfillAddressesFromCoords(): Promise<void> {
    if (backfillAddressesDone) return;
    backfillAddressesDone = true;
    try {
        const clients = await prisma.client.findMany({
            where: {
                tenantId: 'default-tenant',
                latitude: { not: null },
                longitude: { not: null },
                OR: [{ address: null }, { address: '' }]
            }
        });
        for (const c of clients) {
            await sleep(1100);
            const address = await reverseGeocode(c.latitude!, c.longitude!);
            if (address) await prisma.client.update({ where: { id: c.id }, data: { address } });
        }
    } catch (e) {
        console.error('Backfill addresses from coords:', e);
    }
}

/** Si la vuelta al deposito quedo "En la parada" (ARRIVED) al cerrar el viaje,
 *  la marca como terminada con la hora de cierre. No toca paradas de escuelas. */
async function cerrarParadaDepositoEnLlegada(routeId: number, cierre: Date) {
    try {
        const base = await prisma.stop.findFirst({
            where: { routeId, isReturnToBase: true, status: 'ARRIVED' }
        });
        if (!base) return;
        await prisma.stop.update({
            where: { id: base.id },
            data: { status: 'COMPLETED', actualDeparture: base.actualDeparture || cierre }
        });
    } catch (e: any) {
        console.warn('[deposito] no se pudo cerrar la parada de deposito:', e?.message || e);
    }
}

/** Texto de contacto: recortado, vacio = null. */
function textoContacto(v: any, max: number): string | null {
    if (v === undefined || v === null) return null;
    const t = String(v).trim().slice(0, max);
    return t || null;
}

app.get('/api/v1/clients', async (req, res) => {
    res.json(await prisma.client.findMany({ where: { tenantId: 'default-tenant' } }));
});

/** POST /api/v1/admin/merge-clients
 *  Body: { sourceId, targetId }
 *  Mueve todas las paradas (Stop), TripStop, EstablishmentMapping del cliente
 *  `source` al cliente `target`, y después borra el source. Útil para resolver
 *  duplicados que tienen paradas vinculadas. */
app.post('/api/v1/admin/merge-clients', async (req, res) => {
    try {
        const sourceId = String(req.body?.sourceId || '').trim();
        const targetId = String(req.body?.targetId || '').trim();
        if (!sourceId || !targetId) return res.status(400).json({ error: 'sourceId y targetId son obligatorios' });
        if (sourceId === targetId) return res.status(400).json({ error: 'source y target no pueden ser el mismo' });

        const source = await prisma.client.findUnique({ where: { id: sourceId } });
        const target = await prisma.client.findUnique({ where: { id: targetId } });
        if (!source) return res.status(404).json({ error: 'source no encontrado' });
        if (!target) return res.status(404).json({ error: 'target no encontrado' });

        // Reasignar paradas (Stop) del source al target
        const movedStops = await prisma.stop.updateMany({
            where: { clientId: sourceId },
            data: { clientId: targetId }
        });

        // Reasignar TripStop (si tiene el clientId)
        const movedTripStops = await (prisma as any).tripStop.updateMany({
            where: { clientId: sourceId },
            data: { clientId: targetId }
        });

        // Reasignar EstablishmentMapping (algunos pueden generar conflictos por excelName único)
        try {
            await (prisma as any).establishmentMapping.updateMany({
                where: { clientId: sourceId },
                data: { clientId: targetId }
            });
        } catch (e) {
            // ignoramos conflictos — los mappings ya pueden existir
        }

        // Borrar el source
        await prisma.client.delete({ where: { id: sourceId } });
        await logAction(req, 'DELETE', 'client', sourceId, source.name, source, null);
        await logAction(req, 'UPDATE', 'client', targetId, target.name, null,
            { mergedFrom: source.name, movedStops: movedStops.count, movedTripStops: movedTripStops.count });

        res.json({
            success: true,
            movedStops: movedStops.count,
            movedTripStops: movedTripStops.count,
            deletedSourceName: source.name,
            targetName: target.name
        });
    } catch (e: any) {
        console.error('merge-clients:', e);
        res.status(500).json({ error: e?.message || 'Error al hacer merge' });
    }
});

app.delete('/api/v1/clients/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const clientId = String(id || '').trim();
        if (!clientId) return res.status(400).json({ error: 'ID inválido' });

        const linkedStops = await prisma.stop.count({ where: { clientId } });
        if (linkedStops > 0) {
            return res.status(409).json({
                error: `No se puede eliminar: el cliente está vinculado a ${linkedStops} parada(s) de rutas.`
            });
        }

        await prisma.client.delete({ where: { id: clientId } });
        return res.json({ ok: true, id: clientId });
    } catch (e: any) {
        console.error('DELETE /clients/:id:', e);
        return res.status(500).json({ error: e?.message || 'Error al eliminar cliente' });
    }
});

// --- SALARIES API ---
/** El anio de un sueldo: el que viene, o el de hoy en Buenos Aires. */
function anioDeSueldo(v: any): number {
    const n = Number(v);
    return Number.isInteger(n) && n >= 2020 && n <= 2100 ? n : Number(buenosAiresYmd().slice(0, 4));
}

/** La misma persona en la liquidacion de un mes: anio + mes + apellido +
 *  nombre (sin importar mayusculas). Antes era mes + apellido y nada mas. */
function mismaPersonaSueldo(year: number, month: string, lastName: string, firstName: string | null) {
    return {
        year,
        month: String(month).toLowerCase(),
        lastName: { equals: lastName, mode: 'insensitive' as const },
        firstName: firstName ? { equals: firstName, mode: 'insensitive' as const } : null
    };
}

app.get('/api/v1/salaries', async (req, res) => {
    try {
        const anio = Number(req.query.year);
        const salaries = await prisma.employeeSalary.findMany({
            where: Number.isInteger(anio) && anio > 0 ? { year: anio } : undefined,
            orderBy: [{ year: 'asc' }, { lastName: 'asc' }]
        });
        const mapped = salaries.map(s => ({
            id: s.id,
            year: s.year,
            month: s.month,
            Nombre: s.firstName,
            Apellido: s.lastName,
            "Tipo Puesto": s.role,
            Bruto: s.grossSalary,
            Jornal: s.dailyWage,
            Antigüedad: s.seniority,
            "Escala Base": s.baseScale
        }));
        res.json(mapped);
    } catch (e) {
        res.status(500).json({ error: "Failed to fetch salaries" });
    }
});

app.post('/api/v1/salaries', async (req, res) => {
    try {
        const body = req.body || {};
        const month = String(body.month || '').trim().toLowerCase();
        const year = anioDeSueldo(body.year);
        const lastName = String(body.Apellido || '').trim().toUpperCase();
        if (!month) return res.status(400).json({ error: 'month es obligatorio' });
        if (!lastName) return res.status(400).json({ error: 'Apellido es obligatorio' });

        const toFloat = (v: any): number | null => {
            if (v === null || v === undefined || v === '') return null;
            const n = parseFloat(String(v).replace(/[^\d.-]/g, ''));
            return Number.isFinite(n) ? n : null;
        };
        const toInt = (v: any): number | null => {
            if (v === null || v === undefined || v === '') return null;
            const n = parseInt(String(v).replace(/[^\d-]/g, ''), 10);
            return Number.isFinite(n) ? n : null;
        };

        const firstName = String(body.Nombre || '').trim() || null;
        const role = String(body['Tipo Puesto'] || '').trim() || null;
        const grossSalary = toFloat(body.Bruto);
        const dailyWage = toFloat(body.Jornal);
        const seniority = toInt(body['Antigüedad']);
        const baseScale = toFloat(body['Escala Base']);

        const datos = { year, month, lastName, firstName, role, grossSalary, dailyWage, seniority, baseScale };
        // Editar manda el id de la fila: asi se puede corregir el apellido o el
        // nombre sin dejar la fila vieja colgada. Sin id, es la misma persona
        // si coincide anio + mes + apellido + nombre.
        const id = /^[0-9a-f-]{36}$/i.test(String(body.id || '')) ? String(body.id) : null;
        const otra = await prisma.employeeSalary.findFirst({
            where: { ...mismaPersonaSueldo(year, month, lastName, firstName), ...(id ? { id: { not: id } } : {}) }
        });
        let salary;
        if (id) {
            if (otra) return res.status(409).json({ error: `Ya hay un sueldo de ${lastName}${firstName ? ' ' + firstName : ''} en ${month} ${year}.` });
            salary = await prisma.employeeSalary.update({ where: { id }, data: datos });
        } else if (otra) {
            salary = await prisma.employeeSalary.update({ where: { id: otra.id }, data: datos });
        } else {
            salary = await prisma.employeeSalary.create({ data: datos });
        }
        res.json(salary);
    } catch (e: any) {
        console.error("Error saving salary:", e);
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Ese sueldo ya no existe. Recargá la pantalla.' });
        res.status(500).json({ error: e?.message || 'Error al guardar salario' });
    }
});

app.delete('/api/v1/salaries/:id', async (req, res) => {
    try {
        await prisma.employeeSalary.delete({ where: { id: String(req.params.id) } });
        res.json({ success: true });
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Ese sueldo ya no existe' });
        res.status(500).json({ error: "Failed to delete salary" });
    }
});

// --- MAINTENANCE API ---
app.get('/api/v1/maintenance', async (req, res) => {
    try {
        const records = await prisma.maintenanceRecord.findMany({
            orderBy: { createdAt: 'desc' }
        });
        res.json(records);
    } catch (e) {
        res.status(500).json({ error: "Failed to fetch maintenance records" });
    }
});

app.post('/api/v1/maintenance', async (req, res) => {
    try {
        const { id, ...data } = req.body;
        let record;
        if (id && id.toString().startsWith('r')) {
            const { id: _, ...createData } = req.body;
            record = await prisma.maintenanceRecord.create({ data: createData });
        } else if (id) {
            record = await prisma.maintenanceRecord.upsert({
                where: { id: id.toString() },
                update: data,
                create: { id: id.toString(), ...data }
            });
        } else {
            record = await prisma.maintenanceRecord.create({ data });
        }
        res.json(record);
    } catch (e) {
        console.error("Error saving maintenance record:", e);
        res.status(500).json({ error: "Failed to save maintenance record" });
    }
});

app.patch('/api/v1/maintenance/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const record = await prisma.maintenanceRecord.update({
            where: { id },
            data: req.body
        });
        res.json(record);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/v1/maintenance/:id', async (req, res) => {
    try {
        await prisma.maintenanceRecord.delete({ where: { id: req.params.id } });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: "Failed to delete maintenance record" });
    }
});

// --- AVISOS POR MAIL ─────────────────────────────────────────────────────
// Config guardada en AppSettings (key 'mail_avisos'):
//   { to: ['x@y'], hora: '15:00', activo: true }
// La hora es de Buenos Aires. Los destinatarios pueden venir tambien de MAIL_TO.
type ConfigAvisos = { to: string[]; hora: string; activo: boolean };

async function leerConfigAvisos(): Promise<ConfigAvisos> {
    const base: ConfigAvisos = {
        to: String(process.env.MAIL_TO || '').split(',').map((x) => x.trim()).filter(Boolean),
        hora: '15:00',
        activo: true,
    };
    try {
        const row = await prisma.appSettings.findUnique({ where: { key: 'mail_avisos' } });
        if (!row) return base;
        const v = JSON.parse(row.value) || {};
        return {
            to: Array.isArray(v.to) && v.to.length ? v.to.map((x: any) => String(x).trim()).filter(Boolean) : base.to,
            hora: /^\d{1,2}:\d{2}$/.test(String(v.hora || '')) ? String(v.hora) : base.hora,
            activo: v.activo === undefined ? true : !!v.activo,
        };
    } catch {
        return base;
    }
}

/** Hora y minuto actuales en Buenos Aires. */
function horaBuenosAires(): { hh: number; mm: number } {
    // hourCycle 'h23' y no hour12:false: con hour12:false la medianoche se lee
    // como las "24", y el aviso de las 15:00 salia apenas pasaba la medianoche.
    const f = new Intl.DateTimeFormat('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    const hh = Number(f.find((p) => p.type === 'hour')?.value || 0) % 24;
    const mm = Number(f.find((p) => p.type === 'minute')?.value || 0);
    return { hh, mm };
}

/** "hace 25 min", "hace 3 h", "hace 9 dias" — mas claro que 12959 minutos. */
function haceCuanto(minutos: number | null): string {
    if (minutos == null) return 'sin señal';
    if (minutos < 90) return `hace ${minutos} min`;
    if (minutos < 48 * 60) return `hace ${Math.round(minutos / 60)} h`;
    return `hace ${Math.round(minutos / 1440)} días`;
}

function hhmmBA(fecha: Date | null | undefined): string {
    if (!fecha) return '—';
    try {
        return new Date(fecha).toLocaleTimeString('es-AR', {
            timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        });
    } catch { return '—'; }
}

/** Viajes de HOY que todavia no se cerraron (sin hora de fin). */
async function viajesSinCerrarHoy() {
    const ymd = buenosAiresYmd();
    const { start, end } = utcDayRange(ymd);
    const rutas = await prisma.route.findMany({
        where: { date: { gte: start, lte: end }, actualEndTime: null, driverId: { not: null } },
        include: {
            driver: { select: { id: true, username: true, fullName: true } },
            trip: { select: { id: true, reparto: true, driver: true, status: true, businessUnit: true } },
            stops: { select: { status: true, isReturnToBase: true } },
        },
        orderBy: { id: 'asc' },
    });
    const abiertos = rutas.filter((r) => !['COMPLETED', 'RETURNED', 'CANCELLED'].includes(String(r.trip?.status || '').toUpperCase()));
    // Ultima señal de cada telefono, para avisar si ademas esta sin reportar
    const ids = [...new Set(abiertos.map((r) => r.driverId).filter(Boolean))] as string[];
    const ultimaSenal: Record<string, Date> = {};
    if (ids.length) {
        try {
            const filas = await prisma.$queryRaw<any[]>`
                SELECT DISTINCT ON ("driverId") "driverId", timestamp
                FROM "DeviceLocation"
                WHERE "driverId" = ANY(${ids}::text[])
                ORDER BY "driverId", timestamp DESC`;
            for (const f of filas) ultimaSenal[f.driverId] = f.timestamp;
        } catch { /* sin señal es un dato opcional */ }
    }
    return abiertos.map((r) => {
        const hechas = r.stops.filter((s) => ['COMPLETED', 'UNDELIVERABLE'].includes(String(s.status).toUpperCase())).length;
        const senal = r.driverId ? ultimaSenal[r.driverId] : null;
        return {
            tripId: r.trip?.id ?? null,
            // Fecha de la ruta: siempre tiene que ser la del dia. Si apareciera
            // otra, es que la ruta quedo cargada con fecha equivocada.
            fecha: r.date ? new Date(r.date).toISOString().slice(0, 10) : null,
            reparto: r.trip?.reparto || r.driver?.username || '—',
            chofer: r.trip?.driver || r.driver?.fullName || r.driver?.username || '—',
            usuarioApp: r.driver?.username || '—',
            arranco: r.actualStartTime ? hhmmBA(r.actualStartTime) : null,
            paradas: `${hechas}/${r.stops.length}`,
            faltan: r.stops.length - hechas,
            ultimaSenal: senal ? hhmmBA(senal) : null,
            minutosSinSenal: senal ? Math.round((Date.now() - new Date(senal).getTime()) / 60000) : null,
            senalTexto: senal ? haceCuanto(Math.round((Date.now() - new Date(senal).getTime()) / 60000)) : 'nunca reportó',
            estado: r.actualStartTime ? 'En curso' : 'No arrancó',
        };
    });
}

function htmlViajesSinCerrar(filas: any[], ymd: string): string {
    const fechaLinda = ymd.split('-').reverse().join('/');
    const celda = (v: any, extra = '') => `<td style="border:1px solid #d9dfec;padding:6px 8px;font-size:13px;${extra}">${v ?? '—'}</td>`;
    const cuerpo = filas.map((f) => {
        const sinSenal = f.minutosSinSenal != null && f.minutosSinSenal > 45;
        return `<tr>
            ${celda(`<b>${f.reparto}</b>`)}
            ${celda(f.chofer)}
            ${celda(f.estado, f.estado === 'No arrancó' ? 'color:#b45309;font-weight:bold' : '')}
            ${celda(f.arranco)}
            ${celda(f.paradas)}
            ${celda(f.ultimaSenal ? (sinSenal ? `${f.ultimaSenal} · ${f.senalTexto}` : f.ultimaSenal) : 'nunca reportó', sinSenal || !f.ultimaSenal ? 'color:#b91c1c;font-weight:bold' : '')}
        </tr>`;
    }).join('');
    return `<table style="border-collapse:collapse;width:100%">
        <thead><tr style="background:#141F46;color:#fff">
            ${['Reparto', 'Chofer', 'Estado', 'Salió', 'Paradas', 'Última señal'].map((h) => `<th style="border:1px solid #d9dfec;padding:6px 8px;font-size:12px;text-align:left">${h}</th>`).join('')}
        </tr></thead>
        <tbody>${cuerpo}</tbody>
    </table>
    <p style="margin:14px 0 0;font-size:12px;color:#555">Viajes del ${fechaLinda} que a esta hora siguen abiertos en el sistema. Revisalos en Logística Semanal: si el reparto ya volvió, cerralos con «Finalizar».</p>`;
}

/** Arma y (si corresponde) manda el aviso de viajes sin cerrar. */
async function avisarViajesSinCerrar(opciones?: { enviar?: boolean; to?: string[] }) {
    const ymd = buenosAiresYmd();
    const filas = await viajesSinCerrarHoy();
    const cfg = await leerConfigAvisos();
    const destinos = opciones?.to?.length ? opciones.to : cfg.to;
    const asunto = `R14 · ${filas.length} viaje${filas.length === 1 ? '' : 's'} sin cerrar — ${ymd.split('-').reverse().join('/')}`;
    const html = plantillaMail(
        'Viajes sin cerrar',
        filas.length
            ? `Al cierre del control de las ${cfg.hora}, <b>${filas.length}</b> viaje${filas.length === 1 ? '' : 's'} del día siguen abiertos.`
            : 'Todos los viajes del día están cerrados.',
        filas.length ? htmlViajesSinCerrar(filas, ymd) : '<p style="font-size:14px">No hay nada pendiente.</p>'
    );
    if (!opciones?.enviar || !filas.length) return { enviado: false, cantidad: filas.length, filas, asunto, destinos };
    const r = await enviarMail(asunto, html, destinos);
    return { enviado: r.ok, error: r.error, cantidad: filas.length, filas, asunto, destinos: r.destinatarios || destinos };
}

// Revisión cada 5 minutos: a partir de la hora configurada manda UNA vez por día.
// La marca del último envío se guarda en la base, así un reinicio no lo repite.
setInterval(async () => {
    try {
        const cfg = await leerConfigAvisos();
        if (!cfg.activo || !mailConfigurado()) return;
        const [hh, mm] = cfg.hora.split(':').map(Number);
        const ahora = horaBuenosAires();
        if (ahora.hh * 60 + ahora.mm < hh * 60 + mm) return;
        const ymd = buenosAiresYmd();
        const marca = await prisma.appSettings.findUnique({ where: { key: 'mail_aviso_sin_cerrar_ultimo' } });
        if (marca && JSON.parse(marca.value) === ymd) return;
        const r = await avisarViajesSinCerrar({ enviar: true });
        // Se marca el día aunque no haya nada que avisar: el control ya se hizo
        await prisma.appSettings.upsert({
            where: { key: 'mail_aviso_sin_cerrar_ultimo' },
            update: { value: JSON.stringify(ymd) },
            create: { key: 'mail_aviso_sin_cerrar_ultimo', value: JSON.stringify(ymd) },
        });
        if (r.cantidad) console.log(`[mail] aviso de viajes sin cerrar: ${r.cantidad} (enviado: ${r.enviado})`);
    } catch (e: any) {
        console.warn('[mail] revisión de viajes sin cerrar:', e?.message || e);
    }
}, 5 * 60 * 1000);

// ── Reporte para la Torre de Control ──────────────────────────────────────────
// La Torre lee planillas de SharePoint. El TMS le deja cinco, una vez por
// semana, y se desentiende: no hay nadie de afuera pidiendole datos al TMS.

/** Arma el reporte y, si se pide, lo sube. POST /api/admin/reporte-torre
 *  { key, subir?, anio? } */
app.post('/api/admin/reporte-torre', async (req: any, res: any) => {
    const { key, subir, anio } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const t0 = Date.now();
        const archivos = await armarReporte(prisma, anio ? Number(anio) : undefined);
        const resumen = archivos.map((a) => ({ archivo: a.nombre, filas: a.filas.length, kb: Math.round(a.buffer.length / 1024) }));
        if (!subir) {
            return res.json({ subido: false, segundos: Math.round((Date.now() - t0) / 100) / 10, archivos: resumen });
        }
        const subidas = [];
        for (const a of archivos) subidas.push(await subirArchivo(a.nombre, a.buffer));
        res.json({
            subido: true,
            segundos: Math.round((Date.now() - t0) / 100) / 10,
            archivos: resumen,
            resultado: subidas,
            todoOk: subidas.every((x) => x.ok)
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Bajar uno de los archivos para mirarlo antes de que exista SharePoint.
 *  GET /api/admin/reporte-torre/descargar?key=...&archivo=viajes */
app.get('/api/admin/reporte-torre/descargar', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const cual = String(req.query.archivo || 'viajes').toLowerCase();
        const archivos = await armarReporte(prisma, req.query.anio ? Number(req.query.anio) : undefined);
        const a = archivos.find((x) => x.nombre.toLowerCase().includes(cual));
        if (!a) return res.status(404).json({ error: 'No existe ese archivo', hay: archivos.map((x) => x.nombre) });
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${a.nombre}"`);
        res.send(a.buffer);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Estado de la conexion con SharePoint. GET /api/admin/sharepoint-estado?key=... */
app.get('/api/admin/sharepoint-estado', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (req.query.fresh === '1') limpiarTokenSharepoint();
    res.json({
        configurado: sharepointConfigurado(),
        faltan: faltanVariablesSharepoint(),
        carpeta: process.env.SP_CARPETA || 'Operaciones/LOGISTICA/TMS',
        diagnostico: await diagnosticoSharepoint()
    });
});

/** Dia de la semana en Buenos Aires: 0 domingo ... 6 sabado. */
function diaSemanaBA(): number {
    const d = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Argentina/Buenos_Aires', weekday: 'short' })
        .format(new Date());
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(d);
}

// Los sabados a las 03:00 se sube el reporte. Se elige el sabado porque no hay
// repartos: una consulta pesada no le hace cola a nadie. Revisa cada 30 min y
// manda UNA vez; la marca queda en la base, asi un reinicio no lo repite.
setInterval(async () => {
    try {
        if (diaSemanaBA() !== 6) return;
        if (!sharepointConfigurado()) return;
        const { hh } = horaBuenosAires();
        if (hh < 3) return;
        const ymd = buenosAiresYmd();
        const marca = await prisma.appSettings.findUnique({ where: { key: 'reporte_torre_ultimo' } });
        if (marca && JSON.parse(marca.value) === ymd) return;
        const archivos = await armarReporte(prisma);
        const resultados = [];
        for (const a of archivos) resultados.push(await subirArchivo(a.nombre, a.buffer));
        const ok = resultados.filter((r) => r.ok).length;
        await prisma.appSettings.upsert({
            where: { key: 'reporte_torre_ultimo' },
            update: { value: JSON.stringify(ymd) },
            create: { key: 'reporte_torre_ultimo', value: JSON.stringify(ymd) }
        });
        console.log(`[torre] reporte del ${ymd}: ${ok}/${archivos.length} archivos subidos`);
        if (ok < archivos.length && mailConfigurado()) {
            const fallas = resultados.filter((r) => !r.ok).map((r) => `<li>${r.nombre}: ${r.error}</li>`).join('');
            await enviarMail(
                'R14 · No se pudo subir el reporte de la Torre',
                plantillaMail('Reporte de la Torre', 'Algunos archivos no llegaron a SharePoint.', `<ul>${fallas}</ul>`)
            );
        }
    } catch (e: any) {
        console.warn('[torre] reporte semanal:', e?.message || e);
    }
}, 30 * 60 * 1000);

/**
 * Presupuesto: viajes COMPLETADOS por unidad de negocio, mes a mes, con los
 * bloques de la planilla "Conteo de viajes" de administracion.
 * Se calcula en cada pedido (no es una foto): la pantalla lo vuelve a pedir
 * cuando el socket avisa que cambio un viaje.
 * GET /api/v1/presupuesto?anio=2026
 */
app.get('/api/v1/presupuesto', async (req: any, res: any) => {
    try {
        const anioHoy = Number(buenosAiresYmd().slice(0, 4));
        const anio = Number(req.query.anio) || anioHoy;
        if (anio < 2020 || anio > anioHoy + 1) return res.status(400).json({ error: 'Anio fuera de rango: ' + req.query.anio });
        // Las tablas de localidades, zonas y repartos son las del Panel
        // logistico. Se leen en cada pedido: si alguien las edita, ya cuentan.
        const rutaCfg = path.join(__dirname, '..', 'public', 'js', 'trip-categories-config.json');
        const cfg = JSON.parse(fs.readFileSync(rutaCfg, 'utf8'));
        res.json(await presupuestoDelAnio(prisma, anio, cfg));
    } catch (e: any) {
        console.error('GET presupuesto:', e);
        res.status(500).json({ error: e?.message || 'Error al contar los viajes' });
    }
});

/**
 * Export de viajes con formato y tabla dinamica.
 * La web manda los ids que tiene en pantalla, asi el archivo sale con lo mismo
 * que esta viendo el operador: si filtro por mes o por dia, eso baja.
 * POST /api/v1/trips/export-xlsx { ids: [...], titulo? }
 */
/** Horas trabajadas de cada chofer propio y cada auxiliar en un mes, para el
 *  reporte de la pantalla. Es la misma cuenta que la hoja "Horas por persona"
 *  del Excel (resumenHorasPorPersona), sobre las mismas filas.
 *  GET /api/v1/horas-personas?month=noviembre|11&year=2026 */
app.get('/api/v1/horas-personas', async (req: any, res: any) => {
    try {
        const anio = Number(req.query.year) || new Date().getFullYear();
        const m = String(req.query.month || '').trim().toLowerCase();
        const nombres = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
        const mes = /^\d+$/.test(m) ? Number(m) - 1 : nombres.indexOf(m);
        if (!(mes >= 0 && mes <= 11)) return res.status(400).json({ error: 'Falta el mes (enero..diciembre o 1..12)' });
        const desde = new Date(Date.UTC(anio, mes, 1));
        const hasta = new Date(Date.UTC(anio, mes + 1, 0, 23, 59, 59, 999));
        const filas = await filasViajesEntre(prisma, desde, hasta);
        const r = resumenHorasPorPersona(filas.filter((f: any) => f._tipo !== 'hijo'));
        res.json({ mes: nombres[mes], anio, ...r });
    } catch (e: any) {
        console.error('GET horas-personas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/v1/trips/export-xlsx', async (req: any, res: any) => {
    try {
        // La web entra con su sesion. La clave de servicio se acepta igual que en
        // el resto de /api/admin, para poder probar el armado sin iniciar sesion.
        if (req.body?.key && req.body.key !== 'r14-basestop-2026') {
            return res.status(403).json({ error: 'Forbidden' });
        }
        const ids = (Array.isArray(req.body?.ids) ? req.body.ids : [])
            .map((x: any) => Number(x))
            .filter((n: number) => Number.isFinite(n));
        if (!ids.length) return res.status(400).json({ error: 'No mandaste ningun viaje' });
        if (ids.length > 20000) return res.status(400).json({ error: 'Demasiados viajes de una vez' });

        const filas = await filasViajesPorIds(prisma, ids);
        // La categoria del conteo la calcula la web (las mismas tablas de la
        // pantalla) y llega como { tripId: { region, categoria } }.
        const categorias = req.body?.categorias || {};
        // La columna Mes va entre Fecha y Reparto: la dinamica agrupa por ahi
        const conMes = filas.map((f: any) => {
            const c = categorias[String(f['ID viaje'])] || {};
            return {
                ...f,
                Mes: mesDeFecha(f['Fecha']),
                // El partido sale de la tabla de equivalencias que vive en la web.
                // DESARROLLO no lleva LOCALIDAD, pero si lleva partido: es la
                // unidad geografica con la que se maneja. Antes se le borraban
                // las dos y los desarrollos quedaban sin ubicar en ningun lado.
                Partido: c.partido || '',
                'Region UN': c.region || '',
                'Categoria UN': c.categoria || ''
            };
        });
        // El analisis lo calcula la web con lo que tiene en pantalla; aca solo
        // se escribe. Si no viene, el Excel sale con esa hoja vacia.
        const analisis = Array.isArray(req.body?.analisis) ? req.body.analisis : [];
        const buffer = armarLibroViajes(conMes, String(req.body?.titulo || 'VIAJES'), analisis);

        const nombre = `R14 Viajes ${buenosAiresYmd()}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
        res.send(buffer);
    } catch (e: any) {
        console.error('POST trips/export-xlsx:', e);
        res.status(500).json({ error: e?.message || 'Error al armar el Excel' });
    }
});

/**
 * Numeros operativos del mes para el dashboard.
 * GET /api/v1/dashboard/metricas?month=septiembre&year=2026
 * (o ?desde=YYYY-MM-DD&hasta=YYYY-MM-DD)
 */
app.get('/api/v1/dashboard/metricas', async (req: any, res: any) => {
    try {
        let desde: Date, hasta: Date;
        if (req.query.desde && req.query.hasta) {
            desde = utcDayRange(String(req.query.desde)).start;
            hasta = utcDayRange(String(req.query.hasta)).end;
        } else {
            const anio = Number(req.query.year) || new Date().getFullYear();
            const mes = MONTH_TO_NUM[String(req.query.month || '').toLowerCase()];
            if (mes === undefined) return res.status(400).json({ error: 'Falta el mes' });
            desde = new Date(Date.UTC(anio, mes, 1, 0, 0, 0));
            hasta = new Date(Date.UTC(anio, mes + 1, 0, 23, 59, 59));
        }
        res.json(await metricasDelMes(prisma, desde, hasta));
    } catch (e: any) {
        console.error('GET dashboard/metricas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── OTIF: entregas a tiempo y completas (ver otif.ts) ─────────────────────
/** El rango de un mes (o del ano, sin mes), igual que las metricas del panel. */
function rangoDelPeriodo(q: any): { desde: Date; hasta: Date } | null {
    const anio = Number(q.year) || new Date().getFullYear();
    if (!q.month) return { desde: new Date(Date.UTC(anio, 0, 1)), hasta: new Date(Date.UTC(anio, 11, 31, 23, 59, 59)) };
    const mes = MONTH_TO_NUM[String(q.month).toLowerCase()];
    if (mes === undefined) return null;
    return { desde: new Date(Date.UTC(anio, mes, 1)), hasta: new Date(Date.UTC(anio, mes + 1, 0, 23, 59, 59)) };
}

/** Sesion iniciada, o la clave de servicio (como el export y el Presupuesto):
 *  sirve para cargar la planilla de incidencias desde un script. */
function sesionOClave(req: any, res: any, next: any) {
    if ((req.query?.key || req.body?.key) === 'r14-basestop-2026') return next();
    return requireAuth(req, res, next);
}

/** GET /api/v1/kpi/otif?month=octubre&year=2026  (sin month: el ano)
 *  ?detalle=1 agrega cada entrega (para bajarla a Excel). */
app.get('/api/v1/kpi/otif', sesionOClave, async (req: any, res: any) => {
    try {
        const rango = rangoDelPeriodo(req.query);
        if (!rango) return res.status(400).json({ error: 'Mes invalido' });
        const crudos = await prisma.trip.findMany({
            where: { date: { gte: rango.desde, lte: rango.hasta } },
            select: {
                id: true, date: true, reparto: true, driver: true, contractType: true, businessUnit: true, assignedMobileUser: true,
                linkedRoute: {
                    select: {
                        stops: {
                            select: {
                                sequence: true, status: true, ruta: true, isReturnToBase: true,
                                actualArrival: true, actualDeparture: true, client: { select: { name: true } }
                            }
                        }
                    }
                }
            }
        });
        const mapaU = await unidadesPorRutaCacheado();
        const entregas: EntregaOtif[] = [];
        // Hoy y los dias que vienen no cuentan: sus paradas todavia no se
        // hicieron y saldrian "sin marcar" (con el mes en curso daba 33%).
        const hoyAR = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
        let hastaDia = '';
        for (const t of sinViajesDePrueba(crudos as any[])) {
            const fecha = new Date(t.date).toISOString().slice(0, 10);
            if (fecha >= hoyAR) continue;
            if (fecha > hastaDia) hastaDia = fecha;
            const unidades = unidadesDeTexto(t.businessUnit);
            for (const s of t.linkedRoute?.stops || []) {
                if (esVueltaAlDeposito(s as any)) continue;
                entregas.push({
                    viajeId: t.id, fecha,
                    reparto: t.reparto || '', chofer: t.driver || '', contrato: t.contractType || '',
                    unidad: unidadDeParada(s as any, mapaU, unidades), escuela: s.client?.name || '',
                    estado: s.status || 'PENDING', llegada: s.actualArrival, salida: s.actualDeparture
                });
            }
        }
        // Solo las del periodo (como en el Excel de octubre). Una del 30/9 con
        // margen se pegaria a una entrega del 1/10, que no es la suya.
        const filasInc = await prisma.incidenciaCliente.findMany({
            where: { fecha: { gte: rango.desde, lte: rango.hasta } }
        });
        const incidencias: IncidenciaOtif[] = filasInc.map((i) => ({
            fecha: i.fecha.toISOString().slice(0, 10), unidad: i.unidad || '', establecimiento: i.establecimiento, tipo: i.tipo || ''
        })).filter((i) => i.fecha < hoyAR);
        const r = calcularOtif(entregas, incidencias);
        const carga = await prisma.appSettings.findUnique({ where: { key: 'otif_incidencias_carga' } }).catch(() => null);
        res.json({
            formula: r.formula, aTiempo: r.aTiempo, completas: r.completas, fuera: r.fuera,
            // El periodo llega hasta hoy o despues: se corto en ayer
            hastaDia: rango.hasta.getTime() >= new Date(hoyAR + 'T00:00:00Z').getTime() ? hastaDia : null,
            porUnidad: r.porUnidad, motivos: r.motivos,
            incidencias: {
                delPeriodo: incidencias.length,
                asignadas: r.incidencias.asignadas,
                generales: r.incidencias.generales,
                sinAsignar: r.incidencias.sinAsignar
            },
            reglas: REGLAS_OTIF,
            ultimaCarga: carga ? JSON.parse(carga.value || 'null') : null,
            ...(req.query.detalle ? {
                detalle: r.entregas.map((e) => ({
                    fecha: e.fecha, viaje: e.viajeId, reparto: e.reparto, chofer: e.chofer, contrato: e.contrato,
                    unidad: e.unidad, escuela: e.escuela, estado: e.estado, hora: e.hora, limite: e.limite,
                    aTiempo: e.fuera ? null : e.aTiempo, incidencias: e.incidencias.join(' / '),
                    completa: e.fuera ? null : e.completa, otif: e.fuera ? 'Fuera' : (e.otif ? 'Si' : 'No'), motivo: e.motivo
                }))
            } : {})
        });
    } catch (e: any) {
        console.error('GET kpi/otif:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Sube las incidencias de la planilla de Atencion al Cliente. Reemplaza las
 *  de los meses que trae el archivo: subir la planilla actualizada pisa la
 *  version anterior de esos meses y no duplica nada.
 *  POST /api/v1/kpi/incidencias { archivo, filas: [{ fecha: 'AAAA-MM-DD', unidad, establecimiento, tipo, ... }] } */
app.post('/api/v1/kpi/incidencias', sesionOClave, async (req: any, res: any) => {
    try {
        const filas = Array.isArray(req.body?.filas) ? req.body.filas : [];
        if (!filas.length) return res.status(400).json({ error: 'El archivo no trae incidencias' });
        if (filas.length > 30000) return res.status(400).json({ error: 'Demasiadas filas' });
        const txt = (v: any, max = 500) => { const s = String(v ?? '').trim(); return s ? s.slice(0, max) : null; };
        const quien = String(req.headers['x-actor-name'] || req.user?.fullName || '').trim() || null;
        const datos = filas
            .filter((f: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(f?.fecha || '')) && txt(f?.establecimiento))
            .map((f: any) => ({
                fecha: new Date(String(f.fecha) + 'T12:00:00Z'),
                unidad: txt(f.unidad, 80), municipio: txt(f.municipio, 80), establecimiento: txt(f.establecimiento, 200)!,
                tipo: txt(f.tipo, 120), reparto: txt(f.reparto, 80), detalle: txt(f.detalle, 1000),
                resolucion: txt(f.resolucion, 1000), responsable: txt(f.responsable, 120), cargadoPor: txt(f.cargadoPor, 120),
                subidoPor: quien
            }));
        if (!datos.length) return res.status(400).json({ error: 'Ninguna fila tiene fecha y establecimiento' });
        const meses = [...new Set(datos.map((d: any) => d.fecha.toISOString().slice(0, 7)))].sort() as string[];
        await prisma.$transaction([
            ...meses.map((m) => {
                const [a, mm] = m.split('-').map(Number);
                return prisma.incidenciaCliente.deleteMany({
                    where: { fecha: { gte: new Date(Date.UTC(a, mm - 1, 1)), lte: new Date(Date.UTC(a, mm, 0, 23, 59, 59)) } }
                });
            }),
            prisma.incidenciaCliente.createMany({ data: datos })
        ]);
        const carga = { archivo: txt(req.body?.archivo, 200), subidoPor: quien, cuando: new Date().toISOString(), filas: datos.length, meses };
        await prisma.appSettings.upsert({
            where: { key: 'otif_incidencias_carga' },
            create: { key: 'otif_incidencias_carga', value: JSON.stringify(carga) },
            update: { value: JSON.stringify(carga) }
        });
        await logAction(req, 'UPDATE', 'settings', 0, `Incidencias para OTIF (${datos.length} filas, ${meses.join(', ')})`, null, carga);
        res.json({ ok: true, ...carga, descartadas: filas.length - datos.length });
    } catch (e: any) {
        console.error('POST kpi/incidencias:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── TARIFAS POR PROVEEDOR ────────────────────────────────────────────────
// Lo que se le paga a cada proveedor por viaje, mes a mes. Es lo que define el
// valor de un viaje tercerizado cuando el reparto no tiene una tarifa propia.

/** GET /api/v1/tarifas — la matriz entera: un renglon por proveedor y una
 *  columna por mes. */
app.get('/api/v1/tarifas', async (_req: any, res: any) => {
    try {
        const tabla = await tablaDeTarifas();
        const proveedores = await prisma.provider.findMany({
            where: { active: true }, select: { name: true }, orderBy: { name: 'asc' }
        });
        // Los meses que ya tienen algo cargado, mas el actual.
        const meses = [...new Set([...Object.keys(tabla), mesDeLaFecha(null)])].sort();
        res.json({
            meses,
            proveedores: proveedores.map((p) => p.name),
            tabla
        });
    } catch (e: any) {
        console.error('GET tarifas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** GET /api/v1/panel-choferes?mes=YYYY-MM
 *
 *  Todo lo que el operador necesita ver y corregir de una sola pantalla, en un
 *  solo pedido: cada chofer con su contrato, su proveedor, la tarifa que le
 *  corresponde ese mes y cuantos viajes hizo. Mas los dos agujeros que antes
 *  quedaban escondidos: choferes que aparecen en viajes y no tienen ficha, y
 *  proveedores en uso sin tarifa cargada.
 *
 *  Es de lectura. Para corregir se usan los endpoints que ya existen:
 *  PATCH /users/:id (contrato y proveedor) y POST /tarifas (la tarifa). */
app.get('/api/v1/panel-choferes', async (req: any, res: any) => {
    try {
        const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? String(req.query.mes) : mesDeLaFecha(null);
        const [anio, m] = mes.split('-').map(Number);
        const desde = new Date(Date.UTC(anio, m - 1, 1));
        const hasta = new Date(Date.UTC(anio, m, 0, 23, 59, 59));
        // Para buscar la tarifa se usa el MEDIODIA DEL 15: mesDeLaFecha() pasa
        // la fecha a hora de Buenos Aires, y el 1 a las 00:00 UTC cae el 30 del
        // mes anterior. Con el 1 se buscaba la tarifa del mes equivocado.
        const medioDelMes = new Date(Date.UTC(anio, m - 1, 15, 12, 0, 0));

        const [gente, proveedores, viajes, tabla, rangoViajes] = await Promise.all([
            prisma.user.findMany({
                where: { role: { in: ['CHOFER', 'DRIVER'] } },
                select: {
                    id: true, username: true, fullName: true, role: true,
                    active: true, contractType: true, providerId: true
                }
            }),
            prisma.provider.findMany({ select: { id: true, name: true, active: true }, orderBy: { name: 'asc' } }),
            prisma.trip.findMany({
                where: { date: { gte: desde, lte: hasta } },
                select: { driver: true, contractType: true, provider: true, value: true }
            }),
            tablaDeTarifas(),
            prisma.trip.aggregate({ _min: { date: true }, _max: { date: true } })
        ]);

        // ── Los meses que ofrece el selector ───────────────────────────────
        // Antes solo aparecian los que ya tenian tarifa cargada, asi que no se
        // podia ni mirar un mes viejo ni dejar cargada la tarifa del que viene.
        // Ahora va desde el primer mes con viajes (o con tarifa, lo que sea mas
        // viejo) hasta un año despues del mes actual.
        const sumarMeses = (clave: string, n: number) => {
            const [a, b] = clave.split('-').map(Number);
            const total = a * 12 + (b - 1) + n;
            return Math.floor(total / 12) + '-' + String((total % 12) + 1).padStart(2, '0');
        };
        const mesActual = mesDeLaFecha(null);
        const conTarifa = Object.keys(tabla)
            .filter((k) => /^\d{4}-\d{2}$/.test(k) && Object.keys(tabla[k] || {}).length)
            .sort();
        const candidatosIni = [mesActual, mes];
        if (rangoViajes._min.date) candidatosIni.push(mesDeLaFecha(rangoViajes._min.date));
        if (conTarifa.length) candidatosIni.push(conTarifa[0]);
        const candidatosFin = [sumarMeses(mesActual, 12), mes];
        if (rangoViajes._max.date) candidatosFin.push(mesDeLaFecha(rangoViajes._max.date));
        if (conTarifa.length) candidatosFin.push(conTarifa[conTarifa.length - 1]);

        const desdeMes = candidatosIni.sort()[0];
        const hastaMes = candidatosFin.sort().reverse()[0];
        const todosLosMeses: string[] = [];
        for (let k = desdeMes; k <= hastaMes && todosLosMeses.length < 240; k = sumarMeses(k, 1)) {
            todosLosMeses.push(k);
        }

        const nombreProv = new Map(proveedores.map((p) => [p.id, p.name]));

        /** "R1", "R 12", "Reparto 2": son cuentas del celular de un reparto, no
         *  personas. En el panel de choferes no van: nadie les va a cargar un
         *  contrato porque no son nadie. */
        const esCuentaDeReparto = (nombre: any) => {
            const n = String(nombre || '').trim().toUpperCase();
            return /^R\s*\d{1,2}$/.test(n) || /^REPARTO\b/.test(n);
        };

        // Una fila por persona. Si la misma persona tiene ficha de CHOFER y de
        // DRIVER (con login), se junta: gana la que tenga el contrato cargado.
        type Fila = any;
        const filas: Fila[] = [];
        for (const u of gente) {
            const nombre = String(u.fullName || u.username || '').trim();
            if (!nombre || esCuentaDePrueba(u.username) || esCuentaDePrueba(u.fullName)) continue;
            if (esCuentaDeReparto(nombre) || esCuentaDeReparto(u.username)) continue;
            const ya = filas.find((f) => mismoNombrePersona(f.nombre, nombre));
            const contrato = u.contractType ? String(u.contractType).trim().toUpperCase() : null;
            if (ya) {
                // Se queda la ficha mas completa, pero se recuerdan las dos.
                ya.fichas.push({ id: u.id, usuario: u.username, rol: u.role });
                if (!ya.contrato && contrato) { ya.contrato = contrato; ya.id = u.id; ya.usuario = u.username; ya.rol = u.role; }
                if (!ya.proveedorId && u.providerId) { ya.proveedorId = u.providerId; }
                if (u.active !== false) ya.activo = true;
                continue;
            }
            filas.push({
                id: u.id, usuario: u.username, nombre, rol: u.role,
                activo: u.active !== false,
                contrato,
                proveedorId: u.providerId || null,
                fichas: [{ id: u.id, usuario: u.username, rol: u.role }]
            });
        }

        // Viajes del mes por chofer, y lo que de verdad quedo cargado en ellos.
        const porChofer = new Map<string, { viajes: number; valores: Set<number>; proveedores: Set<string> }>();
        for (const t of viajes) {
            const n = String(t.driver || '').trim();
            if (!n) continue;
            if (!porChofer.has(n)) porChofer.set(n, { viajes: 0, valores: new Set(), proveedores: new Set() });
            const r = porChofer.get(n)!;
            r.viajes++;
            if (Number(t.value) > 0) r.valores.add(Number(t.value));
            if (String(t.provider || '').trim()) r.proveedores.add(String(t.provider).trim());
        }

        const usados = new Set<string>();
        for (const f of filas) {
            let vj = 0;
            const valores = new Set<number>();
            for (const [n, r] of porChofer.entries()) {
                if (!mismoNombrePersona(n, f.nombre)) continue;
                usados.add(n);
                vj += r.viajes;
                r.valores.forEach((v) => valores.add(v));
            }
            f.viajes = vj;
            f.valoresEnLosViajes = [...valores].sort((a, b) => a - b);

            f.proveedor = f.proveedorId ? (nombreProv.get(f.proveedorId) || '(proveedor borrado)') : null;
            const tar = f.contrato === 'TERCERIZADO' && f.proveedor
                ? buscarEnLaTablaDeTarifas(tabla, f.proveedor, medioDelMes)
                : null;
            f.tarifa = tar ? tar.valor : null;

            if (!f.contrato) f.problema = 'Sin identificar: no se sabe si es propio o tercerizado';
            else if (f.contrato === 'TERCERIZADO' && !f.proveedor) f.problema = 'Tercerizado sin proveedor';
            else if (f.contrato === 'TERCERIZADO' && !f.tarifa) f.problema = 'El proveedor no tiene tarifa cargada';
            else if (f.contrato === 'TERCERIZADO' && f.valoresEnLosViajes.some((v: number) => v !== f.tarifa)) {
                f.problema = 'Hay viajes con otro valor: ' + f.valoresEnLosViajes.join(' / ');
            } else f.problema = null;
            delete f.fichas;
        }

        // Fuera del panel lo que no es nada que corregir:
        //  - fichas dadas de baja sin viajes en el mes (duplicados viejos)
        //  - cuentas de celular sin contrato, sin proveedor y sin viajes
        // Todo lo que tenga viajes se queda, aunque este de baja: si manejo,
        // tiene que poder explicarse.
        const visibles = filas.filter((f) => {
            if (f.viajes > 0) return true;
            if (!f.activo) return false;
            if (f.rol === 'DRIVER' && !f.contrato && !f.proveedorId) return false;
            return true;
        });

        // Los que manejan y no tienen ficha. Antes quedaban tapados porque el
        // contrato lo ponia el reparto; ahora hay que verlos.
        const sinFicha = [...porChofer.entries()]
            .filter(([n]) => !usados.has(n) && n !== '(sin chofer)')
            .map(([nombre, r]) => ({ nombre, viajes: r.viajes, proveedoresEnLosViajes: [...r.proveedores] }))
            .sort((a, b) => b.viajes - a.viajes);

        // Proveedores que estan en uso y no tienen tarifa cargada para el mes.
        const enUso = new Set<string>();
        for (const f of visibles) if (f.contrato === 'TERCERIZADO' && f.proveedor) enUso.add(f.proveedor);

        // Al reves: proveedores que SI tienen tarifa cargada y no le quedo
        // ningun chofer asignado. La tarifa se edita en la fila del chofer, asi
        // que sin fila no habria donde tocarla: se listan aparte para que no
        // quede un numero que nadie puede corregir.
        const conTarifaCargada = new Set<string>();
        for (const fila of Object.values<any>(tabla)) {
            for (const [nombre, valor] of Object.entries<any>(fila || {})) {
                if (Number(valor) > 0) conTarifaCargada.add(nombre);
            }
        }
        const sinChofer = [...conTarifaCargada]
            .filter((p) => ![...enUso].some((u) => mismoNombrePersona(u, p)))
            .map((p) => ({
                nombre: p,
                tarifa: buscarEnLaTablaDeTarifas(tabla, p, medioDelMes)?.valor ?? null,
                viajes: viajes.filter((v: any) => mismoNombrePersona(v.provider, p)).length
            }))
            .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
        const sinTarifa = [...enUso]
            .filter((p) => !buscarEnLaTablaDeTarifas(tabla, p, medioDelMes))
            .sort();

        res.json({
            mes,
            // Para el selector: todos. Para la matriz de abajo: solo los que
            // tienen algo cargado, mas el que se esta mirando, asi no se
            // convierte en una tabla de veinte columnas vacias.
            meses: todosLosMeses,
            mesesConTarifa: [...new Set([...conTarifa, mesActual, mes])].sort(),
            proveedores: proveedores.map((p) => ({ id: p.id, name: p.name, active: p.active !== false })),
            tabla,
            choferes: visibles.sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es')),
            sinFicha,
            proveedoresSinTarifa: sinTarifa,
            proveedoresSinChofer: sinChofer,
            ocultos: filas.length - visibles.length,
            resumen: {
                choferes: visibles.length,
                sinIdentificar: visibles.filter((f) => !f.contrato).length,
                propios: visibles.filter((f) => f.contrato === 'PROPIO').length,
                tercerizados: visibles.filter((f) => f.contrato === 'TERCERIZADO').length,
                conProblema: visibles.filter((f) => !!f.problema).length
            }
        });
    } catch (e: any) {
        console.error('GET panel-choferes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** POST /api/v1/tarifas { tabla: { "2026-10": { "JAVIER GAREIS": 290000 } } }
 *  Guarda la matriz completa. Tambien acepta { mes, tarifas } para un solo mes. */
app.post('/api/v1/tarifas', async (req: any, res: any) => {
    try {
        let entrada: Record<string, any> | null = null;
        if (req.body?.tabla && typeof req.body.tabla === 'object') {
            entrada = req.body.tabla;
        } else if (req.body?.mes && req.body?.tarifas) {
            entrada = { [String(req.body.mes)]: req.body.tarifas };
        }
        if (!entrada) return res.status(400).json({ error: 'Falta "tabla" (o "mes" y "tarifas")' });

        const limpia: Record<string, Record<string, number>> = {};
        for (const [mes, fila] of Object.entries<any>(entrada)) {
            if (!/^\d{4}-\d{2}$/.test(String(mes))) continue;
            const delMes: Record<string, number> = {};
            for (const [nombre, valor] of Object.entries<any>(fila || {})) {
                const n = String(nombre || '').trim();
                const v = Number(valor);
                if (n && Number.isFinite(v) && v > 0) delMes[n] = Math.round(v);
            }
            // Un mes sin ninguna tarifa no se guarda: mirar un mes en el panel
            // le agrega su columna a la matriz, y si no se escribe nada ahi el
            // mes quedaba cargado vacio y figuraba como si tuviera algo.
            if (Object.keys(delMes).length) limpia[mes] = delMes;
        }

        const antes = await tablaDeTarifas();
        // Si vino un solo mes, los demas no se tocan.
        const nueva = req.body?.tabla ? limpia : { ...antes, ...limpia };
        const meses = Object.keys(limpia);

        // Con previo:true no se guarda nada: solo se informa a cuantos viajes
        // ya cargados les cambiaria el valor, para poder preguntar antes.
        if (req.body?.previo === true) {
            // Se calcula contra la tabla nueva, que es la que se va a guardar.
            const guardada = await tablaDeTarifas();
            await prisma.appSettings.upsert({
                where: { key: CLAVE_TARIFAS },
                update: { value: JSON.stringify(nueva) },
                create: { key: CLAVE_TARIFAS, value: JSON.stringify(nueva) }
            });
            const previo = await aplicarTarifasAViajes(meses, true, false);
            // y se deja la tabla como estaba
            await prisma.appSettings.upsert({
                where: { key: CLAVE_TARIFAS },
                update: { value: JSON.stringify(guardada) },
                create: { key: CLAVE_TARIFAS, value: JSON.stringify(guardada) }
            });
            return res.json({ previo: true, viajesQueCambian: previo.cambios.length, sinTarifa: previo.sinTarifa, detalle: previo.cambios.slice(0, 30) });
        }

        await prisma.appSettings.upsert({
            where: { key: CLAVE_TARIFAS },
            update: { value: JSON.stringify(nueva) },
            create: { key: CLAVE_TARIFAS, value: JSON.stringify(nueva) }
        });
        // Lo que se carga aca manda: se lo pone a los viajes ya cargados de
        // esos meses, no solo a los que se creen despues.
        let viajesActualizados = 0;
        let sinTarifa: any[] = [];
        if (req.body?.aplicarAViajes !== false) {
            const r = await aplicarTarifasAViajes(meses, true, true);
            viajesActualizados = r.cambios.length;
            sinTarifa = r.sinTarifa;
        }

        res.json({
            ok: true,
            meses: Object.keys(nueva).length,
            cargadas: Object.values(nueva).reduce((n, f) => n + Object.keys(f).length, 0),
            viajesActualizados,
            sinTarifa
        });

        // La auditoria va DESPUES de contestar: son dos escrituras mas a la
        // base y el operador las estaba esperando sin necesidad.
        logAction(req, 'UPDATE', 'settings', 0, 'Tarifas por proveedor', antes, nueva)
            .catch((e: any) => console.error('logAction tarifas:', e?.message || e));
        if (viajesActualizados) {
            logAction(req, 'UPDATE', 'trip', 0, `${viajesActualizados} viajes con la tarifa nueva`, null, { meses, viajesActualizados })
                .catch((e: any) => console.error('logAction tarifas/viajes:', e?.message || e));
        }
    } catch (e: any) {
        console.error('POST tarifas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le pone a los viajes tercerizados de un mes el valor que corresponde segun
 *  la tabla de Tarifas. Sin pisar solo toca los que estan en cero; con
 *  pisar:true normaliza tambien los que tienen otro valor.
 *  POST /api/admin/aplicar-tarifas { key, mes, pisar?, aplicar? } */
app.post('/api/admin/aplicar-tarifas', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const mes = String(req.body?.mes || '').trim();
    if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ error: 'Falta "mes" (YYYY-MM)' });
    const pisar = req.body?.pisar === true;
    const aplicar = req.body?.aplicar === true;
    try {
        const [anio, m] = mes.split('-').map(Number);
        const desde = new Date(Date.UTC(anio, m - 1, 1));
        const hasta = new Date(Date.UTC(anio, m, 0, 23, 59, 59));
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: desde, lte: hasta }, contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
            select: { id: true, date: true, reparto: true, driver: true, provider: true, value: true }
        });

        const r = await aplicarTarifasAViajes([mes], pisar, aplicar);
        if (aplicar && r.cambios.length) {
            await logAction(req, 'UPDATE', 'trip', 0, `${r.cambios.length} viajes con tarifa de ${mes}`, null, { mes, cambios: r.cambios.length });
        }
        res.json({
            aplicado: aplicar, mes, pisar,
            viajesTercerizados: viajes.length,
            cambios: r.cambios.length,
            sinTarifa: r.sinTarifa,
            detalle: r.cambios
        });
    } catch (e: any) {
        console.error('aplicar-tarifas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Arma la tabla de tarifas a partir de lo que ya dicen los viajes: para cada
 *  proveedor y cada mes, el valor que mas se repite en sus viajes tercerizados.
 *  POST /api/admin/tarifas-desde-viajes { key, aplicar? } */
app.post('/api/admin/tarifas-desde-viajes', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const aplicar = req.body?.aplicar === true;
    try {
        const viajes = await prisma.trip.findMany({
            where: { contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
            select: { date: true, provider: true, value: true }
        });
        const proveedores = await prisma.provider.findMany({ where: { active: true }, select: { name: true } });

        // mes -> proveedor -> cuantas veces aparece cada valor
        const conteo = new Map<string, Map<string, Map<number, number>>>();
        for (const t of viajes as any[]) {
            const prov = proveedores.find((p) => mismoNombrePersona(p.name, t.provider));
            if (!prov) continue;
            const v = Number(t.value);
            if (!(v > 0)) continue;
            const mes = mesDeLaFecha(t.date);
            if (!conteo.has(mes)) conteo.set(mes, new Map());
            const delMes = conteo.get(mes)!;
            if (!delMes.has(prov.name)) delMes.set(prov.name, new Map());
            const c = delMes.get(prov.name)!;
            c.set(v, (c.get(v) || 0) + 1);
        }

        const tabla: Record<string, Record<string, number>> = {};
        const detalle: any[] = [];
        for (const [mes, delMes] of [...conteo.entries()].sort()) {
            tabla[mes] = {};
            for (const [nombre, c] of delMes.entries()) {
                // La mas repetida; si empatan, la mas alta.
                const [valor, veces] = [...c.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
                tabla[mes][nombre] = valor;
                detalle.push({ mes, proveedor: nombre, tarifa: valor, viajesConEseValor: veces, valoresDistintos: c.size });
            }
        }

        if (aplicar) {
            const antes = await tablaDeTarifas();
            // No se pisa un mes que ya se haya cargado a mano.
            const nueva = { ...tabla, ...antes };
            await prisma.appSettings.upsert({
                where: { key: CLAVE_TARIFAS },
                update: { value: JSON.stringify(nueva) },
                create: { key: CLAVE_TARIFAS, value: JSON.stringify(nueva) }
            });
        }
        res.json({ aplicado: aplicar, meses: Object.keys(tabla), tabla, detalle });
    } catch (e: any) {
        console.error('tarifas-desde-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Aplica las tarifas cargadas a los viajes tercerizados de un mes que
 *  quedaron sin valor. POST /api/v1/tarifas/aplicar { mes, pisar?, aplicar? } */
app.post('/api/v1/tarifas/aplicar', async (req: any, res: any) => {
    try {
        const mes = String(req.body?.mes || '').trim();
        if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ error: 'Falta "mes" (YYYY-MM)' });
        const pisar = req.body?.pisar === true;
        const aplicar = req.body?.aplicar === true;

        const [anio, m] = mes.split('-').map(Number);
        const desde = new Date(Date.UTC(anio, m - 1, 1));
        const hasta = new Date(Date.UTC(anio, m, 0, 23, 59, 59));
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: desde, lte: hasta }, contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
            select: { id: true, date: true, reparto: true, driver: true, provider: true, value: true }
        });

        const cambios: any[] = [];
        // La tabla se lee UNA vez: antes se preguntaba por cada viaje.
        const tablaTar = await tablaDeTarifas();
        for (const t of viajes as any[]) {
            if (!pisar && Number(t.value) > 0) continue;
            // La tarifa la pone el PROVEEDOR del viaje. El reparto no interviene.
            const tarifa = buscarEnLaTablaDeTarifas(tablaTar, t.provider, t.date)?.valor || null;
            if (!tarifa || tarifa === Number(t.value)) continue;
            cambios.push({
                tripId: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, chofer: t.driver, proveedor: t.provider,
                antes: Number(t.value) || 0, despues: tarifa,
                segun: 'proveedor'
            });
            if (aplicar) await prisma.trip.update({ where: { id: t.id }, data: { value: tarifa } });
        }
        res.json({ aplicado: aplicar, mes, viajesRevisados: viajes.length, cambios: cambios.length, detalle: cambios.slice(0, 50) });
    } catch (e: any) {
        console.error('POST tarifas/aplicar:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// --- SETTINGS API ---
app.get('/api/v1/settings/:key', async (req, res) => {
    try {
        const setting = await prisma.appSettings.findUnique({ where: { key: req.params.key } });
        let value = setting ? JSON.parse(setting.value) : null;
        
        if (req.params.key === 'google_maps_api_key_server' && !value) {
            value = process.env.GOOGLE_DIRECTIONS_API_KEY ||
                    process.env.GOOGLE_MAPS_API_KEY ||
                    process.env.GOOGLE_MAPS_SERVER_KEY ||
                    null;
        }
        // Fallback para token publico de Mapbox: usar env var si no esta en DB.
        // Esto permite al frontend (Torre de Control) cargar Mapbox GL JS
        // sin tener que configurar nada extra cuando MAPBOX_ACCESS_TOKEN
        // ya esta seteado en Railway.
        if (req.params.key === 'mapbox_access_token_public' && !value) {
            value = process.env.MAPBOX_ACCESS_TOKEN ||
                    process.env.MAPBOX_TOKEN ||
                    null;
        }
        res.json(value);
    } catch (e) {
        res.status(500).json({ error: "Failed to fetch setting" });
    }
});

/** Guardar un ajuste PIDE SESION.
 *
 *  Estaba abierto: cualquiera con la direccion podia escribir cualquier ajuste
 *  (tarifas, reglas por reparto, catalogos) sin estar logueado. Y de hecho
 *  pasaba sin mala intencion: una pestana vieja le devolvia al servidor su
 *  copia del catalogo de unidades de negocio y resucitaba lo que alguien
 *  acababa de borrar. Esas escrituras automaticas iban sin credenciales, asi
 *  que pedirlas las corta de raiz, incluso en pestanas que todavia no se
 *  recargaron con el codigo nuevo.
 *
 *  LEER sigue abierto: la pantalla pide varios ajustes antes de iniciar sesion. */
/** Las claves que YA NO se guardan por aca. Tienen su propio endpoint.
 *
 *  El catalogo de unidades de negocio se borraba y volvia solo. La causa: el
 *  navegador le devolvia su copia entera con un POST aca, desde codigo viejo
 *  que seguia corriendo en pestanas abiertas. Pedir sesion no alcanzo, porque
 *  la pagina le inyecta el token a todas las llamadas: la pestana vieja pasaba
 *  igual. Sacando la clave de este endpoint, el codigo viejo no tiene por donde
 *  escribirla: solo conoce esta direccion, y aca ya no entra. */
const CLAVES_CON_ENDPOINT_PROPIO: Record<string, string> = {
    business_units: 'POST /api/v1/catalogos/guardar',
    vehicle_types: 'POST /api/v1/catalogos/guardar'
};

app.post('/api/v1/settings', requireAuth, async (req: any, res: any) => {
    try {
        const { key, value } = req.body;
        const propio = CLAVES_CON_ENDPOINT_PROPIO[String(key || '')];
        if (propio) {
            return res.status(409).json({
                error: `"${key}" no se guarda por aca. Usa ${propio}.`,
                code: 'CLAVE_CON_ENDPOINT_PROPIO'
            });
        }
        const setting = await prisma.appSettings.upsert({
            where: { key },
            update: { value: JSON.stringify(value) },
            create: { key, value: JSON.stringify(value) }
        });
        res.json(setting);
    } catch (e) {
        res.status(500).json({ error: "Failed to save setting" });
    }
});

// --- RASTREO SATELITAL (app móvil choferes ↔ Torre de Control) ---
app.post('/api/v1/tracking/location', trackingLimiter, async (req, res) => {
    try {
        const { deviceId, deviceLabel, driverId, routeId, latitude, longitude, accuracy, speed, heading, capturedAt } =
            req.body || {};
        if (latitude == null || longitude == null || !deviceId) {
            return res.status(400).json({ error: 'Faltan deviceId, latitude o longitude' });
        }
        const lat = Number(latitude);
        const lng = Number(longitude);
        if (Number.isNaN(lat) || Number.isNaN(lng)) {
            return res.status(400).json({ error: 'latitude y longitude deben ser números' });
        }
        const rid = routeId != null && String(routeId).trim() !== '' && Number.isFinite(Number(routeId)) ? Number(routeId) : null;
        const did = driverId != null && String(driverId).trim() !== '' ? String(driverId).trim() : null;

        // INSERT primero — no esperar el cálculo de offRoute para responder rápido
        const record = await prisma.deviceLocation.create({
            data: {
                deviceId: String(deviceId).trim(),
                deviceLabel: deviceLabel ? String(deviceLabel).trim() : null,
                driverId: did,
                routeId: rid,
                latitude: lat,
                longitude: lng,
                accuracy: accuracy != null && Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
                speed: speed != null && Number.isFinite(Number(speed)) ? Number(speed) : null,
                heading: heading != null && Number.isFinite(Number(heading)) ? Number(heading) : null,
                offRouteMeters: null,
                // sanitizeClientDate descarta relojes fuera de rango: si el celular
                // tiene la fecha mal, guardamos null y manda la hora del servidor.
                capturedAt: sanitizeClientDate(capturedAt, null)
            }
        });
        avisarPosicionEnVivo(record);
        res.json(record);

        // Calcular offRoute en background — no bloquea la respuesta HTTP
        if (rid != null) {
            setImmediate(async () => {
                try {
                    const poly = await getRoutePolylinePointsCachedOrBuild(rid);
                    if (poly && poly.length >= 2) {
                        const meters = minDistanceToPolylineMeters(lat, lng, poly);
                        await prisma.deviceLocation.update({
                            where: { id: record.id },
                            data: { offRouteMeters: meters }
                        }).catch(() => {});
                    }
                } catch { /* sin geometría o sin API key */ }
            });
        }
    } catch (e: any) {
        console.error('POST /tracking/location:', e);
        res.status(500).json({ error: e?.message || 'Error al guardar ubicación' });
    }
});

// ── Posiciones en vivo ──────────────────────────────────────────────────────
// Lo ultimo que se le aviso a la Torre de cada celular. Un punto mas viejo (la
// cola de un celular que recupero señal) se guarda, pero NO mueve el camion:
// antes lo hacia saltar para atras.
const _ultimoAvisoPorCelular = new Map<string, number>();
// El ultimo punto guardado de cada celular, para descartar rebotes del GPS sin
// ir a la base en cada lote.
const _ultimoPuntoPorCelular = new Map<string, { lat: number; lng: number; t: Date }>();

function avisarPosicionEnVivo(record: any) {
    const dev = String(record?.deviceId || '');
    const t = new Date(record?.capturedAt || record?.timestamp || Date.now()).getTime();
    if (dev) {
        const ult = _ultimoAvisoPorCelular.get(dev) || 0;
        if (t < ult) return;
        _ultimoAvisoPorCelular.set(dev, t);
    }
    // La Torre arma la clave del camion con el celular: "gps-<celular>"
    const aviso = { ...record, tripKey: dev ? `gps-${dev}` : null };
    io.to('torre').emit('location:update', aviso);
    if (record?.driverId) io.to(`driver:${record.driverId}`).emit('location:own', aviso);
    // Torre nueva: va al final y aislada, asi un error aca no frena los avisos de arriba
    try {
        io.to('torre3d').emit('torre:posicion', avisoDePosicion(record, new Date()));
    } catch (e: any) {
        console.warn('[torre3d] aviso de posicion fallo:', e?.message || e);
    }
}

/** Como manda los puntos la app. Se puede cambiar sin publicar la app:
 *  lotes = todos los puntos juntos y con su hora (si no, el camino viejo de a
 *  uno); intervaloMs / distanciaM = cada cuanto toma un punto el celular. */
type ListaGps = 'todos' | 'ninguno' | string[];
const LATIDO_CADA_MS = 60000;
async function leerConfigGps(): Promise<{
    lotes: ListaGps; autoInicio: ListaGps; intervaloMs: number; distanciaM: number;
    latido: ListaGps; exigirSiempre: ListaGps; reparar: ListaGps; telefonoOficina: string | null;
}> {
    const porDefecto = {
        lotes: 'ninguno' as const, autoInicio: 'ninguno' as const, intervaloMs: 5000, distanciaM: 15,
        latido: 'ninguno' as const, exigirSiempre: 'ninguno' as const, reparar: 'ninguno' as const, telefonoOficina: null
    };
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: 'gps_config' } });
        if (!fila) return porDefecto;
        const v = JSON.parse(fila.value || '{}');
        return {
            lotes: v.lotes === 'todos' || Array.isArray(v.lotes) ? v.lotes : 'ninguno',
            // El GPS arranca solo al abrir la app (sin esperar «Fichar entrada»)
            autoInicio: v.autoInicio === 'todos' || Array.isArray(v.autoInicio) ? v.autoInicio : 'ninguno',
            // El celular avisa que esta vivo una vez por minuto aunque no se mueva
            latido: v.latido === 'todos' || Array.isArray(v.latido) ? v.latido : 'ninguno',
            // La app pide «Permitir todo el tiempo» antes de salir
            exigirSiempre: v.exigirSiempre === 'todos' || Array.isArray(v.exigirSiempre) ? v.exigirSiempre : 'ninguno',
            // Con la app abierta, reinicia el GPS que figura prendido pero no entrega puntos
            reparar: v.reparar === 'todos' || Array.isArray(v.reparar) ? v.reparar : 'ninguno',
            telefonoOficina: typeof v.telefonoOficina === 'string' && v.telefonoOficina.trim() ? v.telefonoOficina.trim().slice(0, 40) : null,
            intervaloMs: Math.min(30000, Math.max(1000, Number(v.intervaloMs) || porDefecto.intervaloMs)),
            distanciaM: Math.min(100, Math.max(0, Number.isFinite(Number(v.distanciaM)) ? Number(v.distanciaM) : porDefecto.distanciaM))
        };
    } catch {
        return porDefecto;
    }
}

/** La app lo pide al fichar entrada. GET /api/v1/tracking/config?driverId=...&deviceId=... */
app.get('/api/v1/tracking/config', async (req: any, res: any) => {
    const cfg = await leerConfigGps();
    const driverId = String(req.query.driverId || '').trim();
    const deviceId = String(req.query.deviceId || '').trim();
    const incluye = (l: ListaGps) => l === 'todos' || (Array.isArray(l) && (l.includes(driverId) || l.includes(deviceId)));
    const enLotes = incluye(cfg.lotes);
    // La orden de destrabar de la oficina, si hay (la app la aplica una vez)
    const destrabar = driverId ? ((await ordenesDestrabar())[driverId] || null) : null;
    // La orden de reiniciar el GPS, por si el aviso en vivo no le llego
    const reiniciarGps = await leerReinicio(prisma, deviceId, new Date());
    // Lo rapido va con el modo lotes: el camino viejo no da abasto cada 2 s
    const respuesta: ConfigGpsApp = {
        ...(enLotes
            ? { lotes: true, intervaloMs: cfg.intervaloMs, distanciaM: cfg.distanciaM }
            : { lotes: false, intervaloMs: 5000, distanciaM: 15 }),
        autoInicio: incluye(cfg.autoInicio),
        destrabar,
        latido: incluye(cfg.latido),
        latidoCadaMs: LATIDO_CADA_MS,
        exigirSiempre: incluye(cfg.exigirSiempre),
        reparar: incluye(cfg.reparar),
        telefonoOficina: cfg.telefonoOficina,
        reiniciarGps
    };
    res.json(respuesta);
});

/** Prender o apagar el modo nuevo, para todos o para algunos choferes.
 *  POST /api/admin/gps-config { key, lotes?, autoInicio?, intervaloMs?, distanciaM?, latido?, exigirSiempre?, reparar?, telefonoOficina? }
 *  lotes / autoInicio / latido / exigirSiempre / reparar: 'todos' | 'ninguno' | [driverId...]
 *  telefonoOficina: texto; vacio o null lo borra */
app.post('/api/admin/gps-config', async (req: any, res: any) => {
    const { key, lotes, autoInicio, intervaloMs, distanciaM, latido, exigirSiempre, reparar, telefonoOficina } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const actual = await leerConfigGps();
    const lista = (v: any, antes: ListaGps): ListaGps => v === 'todos' || v === 'ninguno' ? v
        : Array.isArray(v) ? v.map((x: any) => String(x).trim()).filter(Boolean) : antes;
    const nuevo = {
        lotes: lista(lotes, actual.lotes),
        autoInicio: lista(autoInicio, actual.autoInicio),
        intervaloMs: intervaloMs != null ? Number(intervaloMs) : actual.intervaloMs,
        distanciaM: distanciaM != null ? Number(distanciaM) : actual.distanciaM,
        latido: lista(latido, actual.latido),
        exigirSiempre: lista(exigirSiempre, actual.exigirSiempre),
        reparar: lista(reparar, actual.reparar),
        telefonoOficina: telefonoOficina === undefined ? actual.telefonoOficina : (String(telefonoOficina ?? '').trim().slice(0, 40) || null)
    };
    await prisma.appSettings.upsert({
        where: { key: 'gps_config' },
        create: { key: 'gps_config', value: JSON.stringify(nuevo) },
        update: { value: JSON.stringify(nuevo) }
    });
    await logAction(req, 'UPDATE', 'settings', 0, 'gps_config (admin)', actual, nuevo);
    res.json({ antes: actual, ahora: await leerConfigGps() });
});

/** Lo que se le pidio a Mapbox este mes y el anterior. GET /api/admin/mapbox-uso?key=... */
app.get('/api/admin/mapbox-uso', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const filas = await prisma.mapboxUso.findMany({ orderBy: [{ mes: 'desc' }, { api: 'asc' }], take: 12 });
    res.json({ mes: mesActual(), topes: TOPE_MENSUAL, filas });
});

/** Puntos GPS en lote, con la hora en que los tomo el celular.
 *  POST /api/v1/tracking/lote
 *  { deviceId, deviceLabel?, driverId?, routeId?, points: [{ lat, lng, acc?, spd?, hdg?, t }], estado?, latido? } (max 500)
 *  Con `estado` o `latido`, `points` puede venir vacio (ver CuerpoLote en contratosTorre.ts). */
app.post('/api/v1/tracking/lote', trackingLimiter, async (req: any, res: any) => {
    try {
        const { deviceId, deviceLabel, driverId, routeId, enviadoEn } = req.body || {};
        let { points } = req.body || {};
        const dev = String(deviceId || '').trim();
        if (!dev) return res.status(400).json({ error: 'Falta deviceId' });
        const did = driverId != null && String(driverId).trim() !== '' ? String(driverId).trim() : null;
        const label = deviceLabel ? String(deviceLabel).trim().slice(0, 120) : null;
        // Como esta el celular: va a EstadoCelular, nunca a DeviceLocation. No tira error.
        const guardarSalud = (ultimoPuntoEn: Date | null) => {
            const ahora = new Date();
            return guardarEstadoCelular(prisma, {
                deviceId: dev, driverId: did, deviceLabel: label, ultimoPuntoEn,
                estado: limpiarEstado(req.body.estado), latido: limpiarLatido(req.body.latido, enviadoEn, ahora)
            }, ahora);
        };
        if (!Array.isArray(points) || !points.length) {
            await guardarSalud(null);
            return res.json({ ok: true, guardados: 0 });
        }
        if (points.length > 500) return res.status(400).json({ error: 'Máximo 500 puntos por lote' });
        // Celular con el reloj desfasado (los hay: ver driver-status). La hora
        // de cada punto es la del reloj del celular, asi que se corrige con la
        // diferencia entre su reloj y el del servidor al mandar. Sin esto, un
        // reloj 3 h atrasado dejaba el recorrido fuera del viaje.
        const msEnviado = enviadoEn ? Date.parse(String(enviadoEn)) : NaN;
        const desfase = Number.isFinite(msEnviado) ? Date.now() - msEnviado : 0;
        if (Math.abs(desfase) > 30_000 && Math.abs(desfase) < 7 * 24 * 3600_000) {
            points = points.map((p: any) => {
                const ms = p?.t != null ? Date.parse(String(p.t)) : NaN;
                return Number.isFinite(ms) ? { ...p, t: new Date(ms + desfase).toISOString() } : p;
            });
        }

        const rid = routeId != null && String(routeId).trim() !== '' && Number.isFinite(Number(routeId)) ? Number(routeId) : null;

        // El ultimo punto guardado de este celular (memoria, o la base)
        let anterior = _ultimoPuntoPorCelular.get(dev) || null;
        if (!anterior) {
            const u = await prisma.deviceLocation.findFirst({
                where: { deviceId: dev, timestamp: { gte: new Date(Date.now() - 2 * 3600 * 1000) } },
                orderBy: { timestamp: 'desc' },
                select: { latitude: true, longitude: true, timestamp: true }
            });
            if (u) anterior = { lat: u.latitude, lng: u.longitude, t: u.timestamp };
        }
        const limpio = limpiarLote(points, anterior, new Date());
        const descartados = limpio.descartados;
        let buenos = limpio.buenos;
        // Un lote reenviado (el celular no recibio la respuesta a tiempo y lo
        // vuelve a mandar) trae puntos que YA estan guardados: los anteriores al
        // ultimo punto de este celular se comparan con la base y no se repiten.
        if (anterior && buenos.some((p) => p.t <= anterior!.t)) {
            const viejos = buenos.filter((p) => p.t <= anterior!.t);
            const existentes = await prisma.deviceLocation.findMany({
                where: {
                    deviceId: dev,
                    timestamp: {
                        gte: new Date(viejos[0].t.getTime() - SEPARACION_MINIMA_MS),
                        lte: new Date(viejos[viejos.length - 1].t.getTime() + SEPARACION_MINIMA_MS)
                    }
                },
                select: { timestamp: true }, take: 20000
            });
            const ya = existentes.map((e) => e.timestamp.getTime());
            const antes = buenos.length;
            buenos = buenos.filter((p) => p.t > anterior!.t || !ya.some((x) => Math.abs(x - p.t.getTime()) < SEPARACION_MINIMA_MS));
            descartados.repetidos += antes - buenos.length;
        }
        if (!buenos.length) {
            await guardarSalud(null);
            return res.json({ ok: true, guardados: 0, descartados });
        }

        // Cada punto va al viaje que ESTE chofer tenia en curso a esa hora, no
        // al que tiene elegido el celular: con dos o tres viajes en el dia, el
        // celular seguia mandando con el primero (ver gpsDeViaje.ts).
        const rutaDe = new Map<typeof buenos[number], number | null>();
        const rutas = await rutasDeLosPuntos(prisma, did, buenos.map((p) => p.t), rid).catch(() => buenos.map(() => rid));
        buenos.forEach((p, i) => rutaDe.set(p, rutas[i]));
        const fila = (p: typeof buenos[number]) => ({
            deviceId: dev, deviceLabel: label, driverId: did, routeId: rutaDe.get(p) ?? rid,
            latitude: p.lat, longitude: p.lng,
            accuracy: p.acc, speed: p.spd, heading: p.hdg,
            capturedAt: p.horaDelServidor ? null : p.t,
            // La hora del punto es la del GPS: asi el recorrido sale en orden
            // aunque los puntos lleguen tarde y mezclados.
            timestamp: p.t
        });
        // El mas nuevo va aparte para tener su id (el desvio se le calcula a el)
        const ultimo = buenos[buenos.length - 1];
        if (buenos.length > 1) await prisma.deviceLocation.createMany({ data: buenos.slice(0, -1).map(fila) });
        const record = await prisma.deviceLocation.create({ data: fila(ultimo) });

        const previo = _ultimoPuntoPorCelular.get(dev);
        if (!previo || ultimo.t >= previo.t) _ultimoPuntoPorCelular.set(dev, { lat: ultimo.lat, lng: ultimo.lng, t: ultimo.t });
        avisarPosicionEnVivo(record);
        res.json({ ok: true, guardados: buenos.length, descartados });
        // Despues de responder: el celular no espera por esto. Un lote atrasado no hace retroceder la hora.
        void guardarSalud(anterior && anterior.t > ultimo.t ? anterior.t : ultimo.t);

        const ridUltimo = rutaDe.get(ultimo) ?? rid;
        if (ridUltimo != null) {
            setImmediate(async () => {
                try {
                    const poly = await getRoutePolylinePointsCachedOrBuild(ridUltimo);
                    if (poly && poly.length >= 2) {
                        const meters = minDistanceToPolylineMeters(ultimo.lat, ultimo.lng, poly);
                        await prisma.deviceLocation.update({ where: { id: record.id }, data: { offRouteMeters: meters } }).catch(() => {});
                    }
                } catch { /* sin geometria */ }
            });
        }
    } catch (e: any) {
        console.error('POST /tracking/lote:', e);
        res.status(500).json({ error: e?.message || 'Error al guardar ubicaciones' });
    }
});

/** El chofer terminó el recorrido: marcar todas sus DeviceLocations activas como inactivas */
app.post('/api/v1/tracking/deactivate-device', async (req, res) => {
    try {
        const { deviceId } = req.body || {};
        if (!deviceId) return res.status(400).json({ error: 'deviceId requerido' });
        const result = await prisma.deviceLocation.updateMany({
            where: { deviceId: String(deviceId), isActive: true },
            data: { isActive: false }
        });
        res.json({ deactivated: result.count });
    } catch (e: any) {
        console.error('POST /tracking/deactivate-device:', e);
        res.status(500).json({ error: e?.message || 'Error al desactivar dispositivo' });
    }
});

/** Historial de posiciones para dibujar el recorrido real en el mapa (operador) */
app.get('/api/v1/tracking/history', async (req, res) => {
    try {
        const routeId = Number(req.query.routeId);
        if (!Number.isFinite(routeId)) {
            return res.status(400).json({ error: 'Query routeId requerido (número)' });
        }
        const hours = Math.min(72, Math.max(1, Number(req.query.hours) || 24));
        const since = new Date(Date.now() - hours * 3600000);
        const take = Math.min(8000, Math.max(100, Number(req.query.limit) || 4000));
        const rows = await prisma.deviceLocation.findMany({
            where: { routeId, timestamp: { gte: since } },
            orderBy: { timestamp: 'asc' },
            take,
            select: {
                latitude: true,
                longitude: true,
                timestamp: true,
                accuracy: true,
                offRouteMeters: true,
                speed: true
            }
        });
        res.json({ routeId, count: rows.length, points: rows });
    } catch (e: any) {
        console.error('GET /tracking/history:', e);
        res.status(500).json({ error: e?.message || 'Error al leer historial' });
    }
});

/** Resumen operativo: tramos entre paradas + último GPS / desvío */
app.get('/api/v1/routes/:id/live-summary', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID inválido' });
        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                driver: { select: { id: true, fullName: true, username: true } },
                vehicle: { select: { plate: true } }
            }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });

        const sorted = [...(route.stops || [])].sort((a, b) => a.sequence - b.sequence);
        const stopsOut = sorted.map((s, i) => {
            const prev = i > 0 ? sorted[i - 1] : null;
            let legFromPreviousMinutes: number | null = null;
            if (prev && s.actualArrival) {
                const t0 = prev.actualDeparture
                    ? new Date(prev.actualDeparture).getTime()
                    : prev.actualArrival
                      ? new Date(prev.actualArrival).getTime()
                      : null;
                const t1 = new Date(s.actualArrival).getTime();
                if (t0 != null && t1 > t0) legFromPreviousMinutes = Math.round(((t1 - t0) / 60000) * 10) / 10;
            }
            return {
                stopId: s.id,
                sequence: s.sequence,
                name: s.client?.name || `Parada ${s.sequence}`,
                status: s.status,
                plannedEta: s.plannedEta?.toISOString() ?? null,
                actualArrival: s.actualArrival?.toISOString() ?? null,
                actualDeparture: s.actualDeparture?.toISOString() ?? null,
                observations: s.observations ?? null,
                proofPhotoUrl: s.proofPhotoUrl ?? null,
                deliveryWithoutIssues: s.deliveryWithoutIssues ?? null,
                legFromPreviousMinutes
            };
        });

        const since24 = new Date(Date.now() - 24 * 3600000);
        const lastPing = await prisma.deviceLocation.findFirst({
            where: { routeId, timestamp: { gte: since24 } },
            orderBy: { timestamp: 'desc' }
        });
        const pingCount = await prisma.deviceLocation.count({
            where: { routeId, timestamp: { gte: since24 } }
        });

        res.json({
            routeId: route.id,
            date: route.date.toISOString(),
            status: route.status,
            actualStartTime: route.actualStartTime?.toISOString() ?? null,
            actualEndTime: route.actualEndTime?.toISOString() ?? null,
            driver: route.driver,
            vehicle: route.vehicle,
            stops: stopsOut,
            tracking: lastPing
                ? {
                      lastTimestamp: lastPing.timestamp.toISOString(),
                      latitude: lastPing.latitude,
                      longitude: lastPing.longitude,
                      offRouteMeters: lastPing.offRouteMeters,
                      accuracy: lastPing.accuracy,
                      pings24h: pingCount
                  }
                : { lastTimestamp: null, pings24h: pingCount }
        });
    } catch (e: any) {
        console.error('GET /routes/:id/live-summary:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** A) ENDPOINT DE DIAGNOSTICO
 *  GET /api/v1/admin/diagnose-driver/:driverId
 *  Devuelve TODA la info que el operador necesita para entender que esta viendo el chofer:
 *  - Rutas asignadas hoy segun la BD
 *  - Status de cada ruta y trip
 *  - Stops con sus status y horarios
 *  - Que devuelve el endpoint /api/v1/routes (con y sin filtro)
 *  - Fecha local del server vs UTC
 *  Util para confirmar si el problema es server-side o cache-side.
 */
app.get('/api/v1/admin/diagnose-driver/:driverId', async (req, res) => {
    try {
        const driverId = String(req.params.driverId || '').trim();
        if (!driverId) return res.status(400).json({ error: 'driverId requerido' });

        const now = new Date();
        const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

        // Ver TODAS las rutas del chofer hoy (sin filtros)
        const allRoutes = await prisma.route.findMany({
            where: { driverId, date: { gte: dayStart, lte: dayEnd } },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: { select: { id: true, name: true } } } },
                trip: { select: { id: true, status: true, completedAt: true, businessUnit: true, reparto: true } }
            },
            orderBy: { id: 'asc' }
        });

        // Aplicar el MISMO filtro que aplica /api/v1/routes con excludeFinished=true (default)
        const routesFiltered = allRoutes.filter((r: any) => {
            if (r.actualEndTime) return false;
            const ts = String(r.trip?.status || '').toUpperCase();
            if (ts === 'COMPLETED' || ts === 'RETURNED') return false;
            return true;
        });

        const driver = await prisma.user.findUnique({
            where: { id: driverId },
            select: { id: true, username: true, fullName: true, role: true }
        });

        res.json({
            now: now.toISOString(),
            serverLocalDay: `${dayStart.toISOString()} → ${dayEnd.toISOString()}`,
            driver,
            summary: {
                rutasAsignadasHoy: allRoutes.length,
                rutasQueRecibeApp: routesFiltered.length,
                rutasFiltradas: allRoutes.length - routesFiltered.length
            },
            allRoutesInDB: allRoutes.map((r: any) => ({
                routeId: r.id,
                tripId: r.tripId,
                date: r.date,
                status: r.status,
                actualStartTime: r.actualStartTime,
                actualEndTime: r.actualEndTime,
                tripStatus: r.trip?.status,
                tripCompletedAt: r.trip?.completedAt,
                reparto: r.trip?.reparto || r.trip?.businessUnit,
                stops: r.stops.map((s: any) => ({
                    id: s.id, sequence: s.sequence, status: s.status,
                    clientName: s.client?.name,
                    actualArrival: s.actualArrival, actualDeparture: s.actualDeparture
                })),
                _willBeFilteredOut: !routesFiltered.find((x: any) => x.id === r.id),
                _reasonIfFiltered: r.actualEndTime ? 'actualEndTime != null' :
                    (r.trip?.status === 'COMPLETED' ? 'trip.status = COMPLETED' :
                     r.trip?.status === 'RETURNED' ? 'trip.status = RETURNED' : null)
            }))
        });
    } catch (e: any) {
        console.error('GET /admin/diagnose-driver:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Ordenes de destrabar por chofer (driverId -> hora ISO). En memoria y en
 *  appSettings, asi sobreviven a un reinicio del servidor. */
let _ordenesDestrabar: Record<string, string> | null = null;
async function ordenesDestrabar(): Promise<Record<string, string>> {
    if (_ordenesDestrabar) return _ordenesDestrabar;
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: 'app_destrabar' } });
        _ordenesDestrabar = fila ? JSON.parse(fila.value) || {} : {};
    } catch {
        _ordenesDestrabar = {};
    }
    return _ordenesDestrabar!;
}
async function guardarOrdenDestrabar(driverId: string, at: string) {
    const o = await ordenesDestrabar();
    o[driverId] = at;
    // Solo lo del ultimo dia: lo viejo ya no se aplica
    const limite = Date.now() - 24 * 3600 * 1000;
    for (const [k, v] of Object.entries(o)) if (!(Date.parse(v) > limite)) delete o[k];
    await prisma.appSettings.upsert({
        where: { key: 'app_destrabar' },
        create: { key: 'app_destrabar', value: JSON.stringify(o) },
        update: { value: JSON.stringify(o) }
    });
}

/** B1) ENDPOINT FORCE REFRESH
 *  POST /api/v1/admin/force-refresh/:driverId
 *  Emite un evento socket `cache:invalidate` al chofer especifico para que su app
 *  borre el cache local y refresque desde el server. Util cuando el chofer tiene
 *  cache stale y no quiere/puede cerrar y abrir la app.
 */
app.post('/api/v1/admin/force-refresh/:driverId', async (req, res) => {
    try {
        const driverId = String(req.params.driverId || '').trim();
        if (!driverId) return res.status(400).json({ error: 'driverId requerido' });
        // Emitir al room del chofer y tambien broadcast (por compatibilidad si el chofer no joineo)
        io.to(`driver:${driverId}`).emit('cache:invalidate', { driverId, ts: Date.now() });
        io.emit('cache:invalidate', { driverId, ts: Date.now() });
        // DESTRABAR (20-nov-2026): la app nueva suelta el GPS y las colas,
        // reintenta lo pendiente y recarga el viaje. Llega al instante si el
        // celular esta conectado; si no, la orden queda guardada y la app la
        // toma la proxima vez que consulta la configuracion (vale 30 min).
        const at = new Date().toISOString();
        await guardarOrdenDestrabar(driverId, at);
        io.to(`driver:${driverId}`).emit('app:destrabar', { driverId, at });
        io.emit('app:destrabar', { driverId, at });
        await logAction(req as any, 'UPDATE', 'user', driverId, 'Destrabar app del chofer', null, { at });
        console.log(`[admin] destrabar emitido para driver ${driverId}`);
        res.json({ ok: true, driverId, emittedAt: at });
    } catch (e: any) {
        console.error('POST /admin/force-refresh:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cache en memoria para snap-to-roads (evita gastar Roads API por puntos repetidos).
 *  Key exacta: lat,lng redondeado a 5 decimales (~1m). TTL 10 min. */
const _snapCache = new Map<string, { snapped: { lat: number; lng: number }; expires: number }>();
const _SNAP_TTL = 10 * 60 * 1000;
const _SNAP_KEY = (lat: number, lng: number) => `${lat.toFixed(5)},${lng.toFixed(5)}`;

/** Cache espacial con grilla más chica (~10m) — antes era 50m pero el marker
 *  quedaba "congelado" mientras el chofer avanzaba dentro del cuadrante.
 *  Con Mapbox (100k req/mes gratis) tenemos margen para snapear más seguido.
 *  Cell-size: 10m / 111km/grado ≈ 0.00009 grados. */
const _SNAP_GRID_SIZE = 0.00009;  // ~10m
const _SNAP_GRID_TTL = 5 * 60 * 1000;
const _snapGridCache = new Map<string, { snapped: { lat: number; lng: number }; expires: number }>();
const _SNAP_GRID_KEY = (lat: number, lng: number) =>
    `${Math.floor(lat / _SNAP_GRID_SIZE)},${Math.floor(lng / _SNAP_GRID_SIZE)}`;

/** Llama a Mapbox Map Matching API (modo "matching/v5") con un set de puntos.
 *  Devuelve los puntos snappeados en el mismo orden (o null si no hay match).
 *  Mapbox Map Matching: $0/mes los primeros 100k, después $0.50/1000.
 *  Free tier suele alcanzar para ~50 choferes activos. */
async function mapboxSnapPoints(
    points: Array<{ lat: number; lng: number }>,
    token: string
): Promise<Array<{ lat: number; lng: number } | null>> {
    if (points.length === 0) return [];
    // Mes en el tope: sin pegar a la calle (se usa el punto tal cual)
    if (!(await usarCuotaMapbox(prisma, 'matching'))) return points.map(() => null);
    // Map Matching requiere al menos 2 puntos. Para 1 punto, repetimos el mismo
    // dos veces (Mapbox lo acepta y devuelve la calle más cercana).
    const coords = points.length === 1
        ? `${points[0].lng},${points[0].lat};${points[0].lng},${points[0].lat}`
        : points.map(p => `${p.lng},${p.lat}`).join(';');
    const radiuses = points.length === 1
        ? '25;25'
        : new Array(points.length).fill('25').join(';');
    const url = `https://api.mapbox.com/matching/v5/mapbox/driving/${coords}` +
        `?geometries=geojson&overview=full&radiuses=${radiuses}&tidy=true&access_token=${token}`;
    try {
        const r = await fetchWithTimeout(url, {}, 6000);
        const data: any = await r.json().catch(() => ({}));
        // Mapbox devuelve tracepoints (uno por cada punto de entrada).
        // Algunos pueden ser null si no encontró calle.
        const tps: any[] = Array.isArray(data?.tracepoints) ? data.tracepoints : [];
        const out: Array<{ lat: number; lng: number } | null> = [];
        const n = points.length;
        for (let i = 0; i < n; i++) {
            const tp = tps[i];
            if (tp && tp.location && Array.isArray(tp.location)) {
                out.push({ lat: Number(tp.location[1]), lng: Number(tp.location[0]) });
            } else {
                out.push(null);
            }
        }
        return out;
    } catch (e) {
        console.warn('mapbox match fetch:', e);
        return points.map(() => null);
    }
}

/** Fallback a Google Roads API (Snap to Roads). */
async function googleSnapPoints(
    points: Array<{ lat: number; lng: number }>,
    apiKey: string
): Promise<Array<{ lat: number; lng: number } | null>> {
    const path = points.map(p => `${p.lat},${p.lng}`).join('|');
    const url = `https://roads.googleapis.com/v1/snapToRoads?path=${encodeURIComponent(path)}&interpolate=false&key=${apiKey}`;
    try {
        const r = await fetchWithTimeout(url, {}, 6000);
        const data: any = await r.json().catch(() => ({}));
        const sps: any[] = Array.isArray(data?.snappedPoints) ? data.snappedPoints : [];
        const out: Array<{ lat: number; lng: number } | null> = points.map(() => null);
        for (const sp of sps) {
            const oi = sp?.originalIndex;
            if (typeof oi !== 'number') continue;
            const snapped = { lat: Number(sp.location?.latitude), lng: Number(sp.location?.longitude) };
            if (Number.isFinite(snapped.lat) && Number.isFinite(snapped.lng)) {
                out[oi] = snapped;
            }
        }
        return out;
    } catch (e) {
        console.warn('google snap fetch:', e);
        return points.map(() => null);
    }
}

/** POST /control/snap-to-roads
 *  Body: { points: [{lat, lng}, ...] }   (max 100 por request)
 *  Devuelve: { snapped: [{lat, lng}, ...] } en mismo orden.
 *  Provider: Mapbox primero (free tier 100k/mes); si falla → Google Roads como fallback.
 */
app.post('/api/v1/control/snap-to-roads', async (req, res) => {
    try {
        const points: Array<{ lat: number; lng: number }> = Array.isArray(req.body?.points) ? req.body.points : [];
        if (points.length === 0) return res.json({ snapped: [] });
        if (points.length > 100) return res.status(400).json({ error: 'Max 100 puntos por request' });

        const now = Date.now();
        const result: Array<{ lat: number; lng: number }> = new Array(points.length);
        const toSnap: number[] = [];

        // 1) Resolver desde cache: primero exacto (~1m), después espacial (~10m)
        for (let i = 0; i < points.length; i++) {
            const p = points[i];
            if (typeof p?.lat !== 'number' || typeof p?.lng !== 'number') {
                result[i] = { lat: 0, lng: 0 };
                continue;
            }
            const exactKey = _SNAP_KEY(p.lat, p.lng);
            const exact = _snapCache.get(exactKey);
            if (exact && exact.expires > now) {
                result[i] = exact.snapped;
                continue;
            }
            const gridKey = _SNAP_GRID_KEY(p.lat, p.lng);
            const grid = _snapGridCache.get(gridKey);
            if (grid && grid.expires > now) {
                result[i] = grid.snapped;
                _snapCache.set(exactKey, { snapped: grid.snapped, expires: now + _SNAP_TTL });
                continue;
            }
            toSnap.push(i);
        }

        // 2) Llamar al provider para los no cacheados
        let providerUsed = 'cache';
        if (toSnap.length > 0) {
            const pendingPoints = toSnap.map(i => points[i]);
            let snapped: Array<{ lat: number; lng: number } | null> = [];

            // 2a) Intentar Mapbox primero
            const mapboxToken = await resolveMapboxAccessToken();
            if (mapboxToken) {
                snapped = await mapboxSnapPoints(pendingPoints, mapboxToken);
                providerUsed = 'mapbox';
            }

            // 2b) Para los que Mapbox no resolvió (o si no hay token), intentar Google
            const stillUnresolved: number[] = [];
            for (let i = 0; i < pendingPoints.length; i++) {
                if (!snapped[i]) stillUnresolved.push(i);
            }
            if (stillUnresolved.length > 0) {
                const googleKey = await resolveGoogleDirectionsApiKey();
                if (googleKey) {
                    const remaining = stillUnresolved.map(i => pendingPoints[i]);
                    const googleResult = await googleSnapPoints(remaining, googleKey);
                    for (let k = 0; k < stillUnresolved.length; k++) {
                        if (googleResult[k]) snapped[stillUnresolved[k]] = googleResult[k];
                    }
                    if (providerUsed === 'cache') providerUsed = 'google';
                    else providerUsed = 'mapbox+google';
                }
            }

            // 2c) Guardar resultados en caches y construir result
            for (let i = 0; i < pendingPoints.length; i++) {
                const realIdx = toSnap[i];
                const sp = snapped[i];
                if (sp) {
                    result[realIdx] = sp;
                    _snapCache.set(_SNAP_KEY(pendingPoints[i].lat, pendingPoints[i].lng), {
                        snapped: sp, expires: now + _SNAP_TTL
                    });
                    _snapGridCache.set(_SNAP_GRID_KEY(pendingPoints[i].lat, pendingPoints[i].lng), {
                        snapped: sp, expires: now + _SNAP_GRID_TTL
                    });
                } else {
                    // Fallback: usar el punto original sin snap
                    result[realIdx] = pendingPoints[i];
                }
            }
        }

        // Limpieza periódica del cache
        if (_snapCache.size > 5000) {
            for (const [k, v] of _snapCache) {
                if (v.expires <= now) _snapCache.delete(k);
            }
        }

        res.json({ snapped: result, provider: providerUsed });
    } catch (e: any) {
        console.error('POST /control/snap-to-roads:', e);
        res.status(500).json({ error: e?.message || 'Error en snap-to-roads' });
    }
});

/** POST /control/map-matching-batch
 *  Body: { points: [{lat,lng,timestamp?}, ...] }  (max 100 puntos)
 *  Devuelve: { geometry: [{lat,lng}, ...], confidence, provider }
 *  Toma una secuencia de pings GPS y devuelve la POLYLINE REAL del recorrido,
 *  con los puntos pegados a la red de calles. Usado para pintar el camino
 *  histórico que hizo el chofer durante el día.
 */
app.post('/api/v1/control/map-matching-batch', async (req, res) => {
    try {
        const pts: Array<{ lat: number; lng: number }> =
            Array.isArray(req.body?.points) ? req.body.points : [];
        if (pts.length < 2) {
            return res.json({ geometry: pts.map(p => ({ lat: p.lat, lng: p.lng })), confidence: 0, provider: 'none' });
        }
        if (pts.length > 100) {
            return res.status(400).json({ error: 'Max 100 puntos por request' });
        }
        const valid = pts.filter(p =>
            typeof p?.lat === 'number' && typeof p?.lng === 'number' &&
            Number.isFinite(p.lat) && Number.isFinite(p.lng)
        );
        if (valid.length < 2) {
            return res.json({ geometry: valid, confidence: 0, provider: 'none' });
        }

        // `motivo` dice POR QUE se cayo al plan B. Desde afuera solo se veia
        // "raw" y no habia manera de saber si faltaba el token, si Mapbox
        // rechazaba la llamada o si no encontraba camino. Nunca lleva el token.
        let motivo = 'sin-token';
        let mapboxToken = await resolveMapboxAccessToken();
        if (mapboxToken && !(await usarCuotaMapbox(prisma, 'matching'))) {
            motivo = 'tope-mensual';
            mapboxToken = null;
        }
        if (mapboxToken) {
            const coords = valid.map(p => `${p.lng},${p.lat}`).join(';');
            // SIN `radiuses`. Con un radio fijo de 25 m, Mapbox devolvia el
            // recorrido con confianza 0: forzado a pegar cada ping a 25 m, no
            // encontraba un camino coherente. Dejandolo elegir, el mismo tramo
            // pasa de confianza 0 a 0,97.
            const url = `https://api.mapbox.com/matching/v5/mapbox/driving/${coords}` +
                `?geometries=geojson&overview=full&tidy=true&access_token=${mapboxToken}`;
            try {
                const r = await fetchWithTimeout(url, {}, 8000);
                const data: any = await r.json().catch(() => ({}));
                // Cuando el recorrido no se puede pegar de una sola pieza (el
                // chofer para, entra a un playon, pierde senal), Mapbox lo
                // parte en tramos. Antes se usaba solo el primero y se perdia
                // el resto del viaje: van todos, uno detras del otro.
                const tramos: any[] = Array.isArray(data?.matchings) ? data.matchings : [];
                const geometry: Array<{ lat: number; lng: number }> = [];
                for (const t of tramos) {
                    const cs: Array<[number, number]> = t?.geometry?.coordinates || [];
                    for (const c of cs) {
                        const punto = { lat: Number(c[1]), lng: Number(c[0]) };
                        const ult = geometry[geometry.length - 1];
                        if (ult && ult.lat === punto.lat && ult.lng === punto.lng) continue;
                        geometry.push(punto);
                    }
                }
                if (geometry.length >= 2) {
                    const confianzas = tramos.map((t: any) => Number(t?.confidence ?? 0));
                    return res.json({
                        geometry,
                        confidence: confianzas.length ? Math.max(...confianzas) : 0,
                        tramos: tramos.length,
                        provider: 'mapbox'
                    });
                }
                motivo = r.ok
                    ? `sin-matchings:${String(data?.code || 'n/d')}`
                    : `http-${r.status}:${String(data?.code || data?.message || 'n/d')}`;
            } catch (e: any) {
                motivo = `error:${String(e?.name || '')}:${String(e?.message || e).slice(0, 140)}`;
                console.warn('mapbox map-matching batch:', e);
            }
        }

        // Fallback: devolver los puntos crudos como geometría
        return res.json({
            geometry: valid.map(p => ({ lat: p.lat, lng: p.lng })),
            confidence: 0,
            provider: 'raw',
            motivo
        });
    } catch (e: any) {
        console.error('POST /control/map-matching-batch:', e);
        res.status(500).json({ error: e?.message || 'Error en map-matching' });
    }
});

/** Lista las rutas/viajes ACTIVOS hoy con sus paradas y horarios reales.
 *  Usado por Torre de Control para mostrar todas las paradas a la vez sin filtrar. */
// ── Fecha operativa (Buenos Aires) ────────────────────────────────────────────
// El server corre en UTC en Railway, asi que a partir de las 21:00 de Argentina
// `new Date()` ya devuelve el dia siguiente. Sin esto, el panel de Estado de
// Choferes mostraba los viajes de MAÑANA justo en el horario en que el operador
// de la tarde revisa los de HOY.
// Las rutas se guardan con `date` a medianoche UTC del dia previsto, asi que la
// ventana se arma en UTC a partir del YMD de Buenos Aires.
function buenosAiresYmd(d: Date = new Date()): string {
    // en-CA da directamente YYYY-MM-DD
    return d.toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
}
/** Ventana [00:00, 23:59:59.999] UTC del dia YMD indicado. */
function utcDayRange(ymd: string): { start: Date; end: Date } {
    return {
        start: new Date(`${ymd}T00:00:00.000Z`),
        end: new Date(`${ymd}T23:59:59.999Z`)
    };
}

/** Valida una fecha que mando el celular. La app manda sus propias horas para
 *  que el trabajo offline conserve el horario real, pero hay ROMs de Android
 *  con el reloj corrido: aceptamos solo lo que caiga en una ventana razonable
 *  (ultimos 7 dias hasta 5 min en el futuro) y si no, devolvemos el fallback. */
function sanitizeClientDate(v: any, fallback: Date | null = null): Date | null {
    if (v == null || v === '') return fallback;
    const d = new Date(v);
    const ms = d.getTime();
    if (!Number.isFinite(ms)) return fallback;
    const now = Date.now();
    if (ms < now - 7 * 24 * 3600 * 1000 || ms > now + 5 * 60 * 1000) return fallback;
    return d;
}

// Umbrales unicos de "reporta señal". Antes convivian tres numeros distintos:
// 10 min en el badge del modal de viaje y 45 min hardcodeado dos veces en la
// Torre de Control, asi que la misma ruta salia "OK" en un lado y "Demorado"
// en el otro.
const DRIVER_SIGNAL_OK_MIN = 10;     // <= 10 min → verde
const DRIVER_SIGNAL_STALE_MIN = 30;  // <= 30 min → amarillo; mas → rojo

app.get('/api/v1/control/active-routes', async (_req, res) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const routes = await prisma.route.findMany({
            where: {
                date: { gte: startOfDay, lte: endOfDay },
                status: { in: ['PLANNED', 'IN_PROGRESS', 'STARTED', 'OUT_OF_PLANT', 'PENDING'] }
            },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                driver: { select: { id: true, fullName: true, username: true } },
                vehicle: { select: { plate: true } },
                trip: true
            },
            orderBy: { id: 'asc' }
        });

        // Traer la última DeviceLocation por route en UNA sola query (en vez de N).
        // Usamos un SQL crudo via $queryRaw para tomar el row más reciente por routeId.
        const routeIds = routes.map(r => r.id);
        const lastLocations: Record<number, any> = {};
        if (routeIds.length > 0) {
            try {
                const rows = await prisma.$queryRaw<any[]>`
                    SELECT DISTINCT ON ("routeId")
                        "routeId", id, latitude, longitude, accuracy, speed, heading,
                        "offRouteMeters", "capturedAt", timestamp, "deviceLabel"
                    FROM "DeviceLocation"
                    WHERE "routeId" = ANY(${routeIds}::int[])
                    ORDER BY "routeId", timestamp DESC
                `;
                for (const row of rows) {
                    lastLocations[row.routeId] = {
                        latitude: Number(row.latitude),
                        longitude: Number(row.longitude),
                        accuracy: row.accuracy != null ? Number(row.accuracy) : null,
                        speed: row.speed != null ? Number(row.speed) : null,
                        heading: row.heading != null ? Number(row.heading) : null,
                        offRouteMeters: row.offRouteMeters != null ? Number(row.offRouteMeters) : null,
                        // Hora del SERVIDOR: con la del celular, un reloj desfasado
                        // marcaba 'Demorado' a un chofer que acababa de reportar.
                        timestamp: row.timestamp?.toISOString?.() ?? null,
                        capturedAt: row.capturedAt?.toISOString?.() ?? null,
                        deviceLabel: row.deviceLabel ?? null,
                    };
                }
            } catch (e: any) {
                console.warn('active-routes: error trayendo locations:', e?.message || e);
            }
        }

        const out = routes.map((route: any) => {
            const sortedStops = [...(route.stops || [])].sort((a, b) => a.sequence - b.sequence);
            return {
                routeId: route.id,
                tripId: route.tripId,
                date: route.date.toISOString(),
                status: route.status,
                actualStartTime: route.actualStartTime?.toISOString() ?? null,
                actualEndTime: route.actualEndTime?.toISOString() ?? null,
                driver: route.driver?.fullName || route.driver?.username || route.trip?.driver || 'SIN CHOFER',
                vehicle: route.vehicle?.plate || route.trip?.vehicle || 'S/D',
                reparto: route.trip?.reparto || route.trip?.businessUnit || `Ruta #${route.id}`,
                businessUnit: route.trip?.businessUnit ?? null,
                auxiliar: route.trip?.auxiliar ?? null,
                auxiliar2: route.trip?.auxiliar2 ?? null,
                lastLocation: lastLocations[route.id] ?? null,
                stops: sortedStops.map((s: any) => ({
                    stopId: s.id,
                    sequence: s.sequence,
                    name: s.client?.name || `Parada ${s.sequence}`,
                    // Coordenadas de la parada. Van aca para que el mapa pueda
                    // dibujarlas sin pasar por Google Directions, que esta caido.
                    clientId: s.clientId ?? null,
                    address: s.client?.address ?? null,
                    lat: s.client?.latitude != null ? Number(s.client.latitude) : null,
                    lng: s.client?.longitude != null ? Number(s.client.longitude) : null,
                    status: s.status,
                    actualArrival: s.actualArrival?.toISOString() ?? null,
                    actualDeparture: s.actualDeparture?.toISOString() ?? null,
                    observations: s.observations ?? null,
                    deliveryWithoutIssues: s.deliveryWithoutIssues ?? null,
                    proofPhotoUrl: s.proofPhotoUrl ?? null
                }))
            };
        });

        res.json(out);
    } catch (e: any) {
        console.error('GET /control/active-routes:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener rutas activas' });
    }
});

/** Estado de señal de TODOS los choferes con viaje asignado — alimenta la
 *  sección "Estado de Choferes" de la web.
 *
 *  Diferencia clave con /fleet/locations: ahí se filtra por pings de la última
 *  hora, así que el chofer con el GPS muerto DESAPARECE de la lista — justo el
 *  que hay que mirar. Acá la fila existe siempre que haya ruta asignada, y el
 *  que nunca reportó sale con signal:'never'.
 *
 *  Query: ?date=YYYY-MM-DD (default: hoy). */
/** Cuantas veces se corto el GPS con el camion andando, en cada viaje: dos
 *  puntos seguidos separados por mas de 3 min Y mas de 300 m (se movio sin
 *  reportar). Parado en una escuela el celular no manda puntos a proposito,
 *  y eso no cuenta. Se guarda 60 s: la pantalla lo pide cada 15. */
const _cortesCache = new Map<string, { hecho: number; datos: Record<number, { puntos: number; cortes: number; seg: number }> }>();
async function cortesDeGps(routeIds: number[]): Promise<Record<number, { puntos: number; cortes: number; seg: number }>> {
    if (!routeIds.length) return {};
    const clave = [...routeIds].sort((a, b) => a - b).join(',');
    const c = _cortesCache.get(clave);
    if (c && Date.now() - c.hecho < 60000) return c.datos;
    const datos: Record<number, { puntos: number; cortes: number; seg: number }> = {};
    // La hora va desde aca, pasada a UTC sin zona: las columnas guardan UTC sin
    // zona, y NOW() o una fecha con zona se comparan segun la zona de la base
    // (corridas 3 h si la base no esta en UTC)
    const ahora = new Date();
    try {
        const filas = await prisma.$queryRaw<any[]>`
            SELECT x."routeId",
                   COUNT(*)::int AS puntos,
                   COUNT(*) FILTER (WHERE x.seg > 180 AND x.m > 300)::int AS cortes,
                   COALESCE(SUM(x.seg) FILTER (WHERE x.seg > 180 AND x.m > 300), 0)::float AS seg
            FROM (
                SELECT d."routeId",
                       EXTRACT(EPOCH FROM d.timestamp - LAG(d.timestamp) OVER w) AS seg,
                       SQRT(POWER((d.latitude - LAG(d.latitude) OVER w) * 111320, 2)
                          + POWER((d.longitude - LAG(d.longitude) OVER w) * 111320 * COS(RADIANS(d.latitude)), 2)) AS m
                FROM "DeviceLocation" d
                JOIN "Route" r ON r.id = d."routeId"
                WHERE d."routeId" = ANY(${routeIds}::int[])
                  AND r."actualStartTime" IS NOT NULL
                  AND d.timestamp >= r."actualStartTime"
                  AND d.timestamp <= COALESCE(r."actualEndTime", (${ahora}::timestamptz AT TIME ZONE 'UTC'))
                WINDOW w AS (PARTITION BY d."routeId" ORDER BY d.timestamp)
            ) x
            GROUP BY x."routeId"
        `;
        for (const f of filas) datos[Number(f.routeId)] = { puntos: Number(f.puntos) || 0, cortes: Number(f.cortes) || 0, seg: Number(f.seg) || 0 };
    } catch (e: any) {
        console.warn('[driver-status] cortes de GPS:', e?.message || e);
    }
    _cortesCache.set(clave, { hecho: Date.now(), datos });
    if (_cortesCache.size > 50) for (const [k, v] of _cortesCache) if (Date.now() - v.hecho > 600000) _cortesCache.delete(k);
    return datos;
}

app.get('/api/v1/control/driver-status', async (req, res) => {
    try {
        const dateStr = String(req.query.date || '');
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : buenosAiresYmd();
        const { start: startOfDay, end: endOfDay } = utcDayRange(ymd);
        if (isNaN(startOfDay.getTime())) return res.status(400).json({ error: 'Fecha inválida (YYYY-MM-DD)' });

        const routes = await prisma.route.findMany({
            where: { date: { gte: startOfDay, lte: endOfDay }, driverId: { not: null } },
            include: {
                driver: { select: { id: true, fullName: true, username: true } },
                vehicle: { select: { plate: true } },
                trip: { select: { id: true, reparto: true, businessUnit: true, status: true, vehicle: true } },
                stops: { select: { status: true, isReturnToBase: true, retryCount: true } }
            },
            orderBy: { id: 'asc' }
        });

        // Ultimo ping POR CHOFER (no por ruta): si el chofer arranco el GPS sin
        // ruta seleccionada, los pings van con routeId null y por ruta no se veian.
        const driverIds = [...new Set(routes.map((r: any) => r.driverId).filter(Boolean))] as string[];
        const lastByDriver: Record<string, { at: Date; atDispositivo: Date | null; lat: number; lng: number }> = {};
        if (driverIds.length > 0) {
            try {
                const rows = await prisma.$queryRaw<any[]>`
                    SELECT DISTINCT ON ("driverId")
                        "driverId", latitude, longitude, "capturedAt", timestamp
                    FROM "DeviceLocation"
                    WHERE "driverId" = ANY(${driverIds}::text[])
                    ORDER BY "driverId", timestamp DESC
                `;
                for (const row of rows) {
                    lastByDriver[row.driverId] = {
                        // La antiguedad se mide con la hora del SERVIDOR, no con la
                        // del celular: hay telefonos con el reloj desfasado y el panel
                        // mostraba 'sin senal hace 42 dias' en choferes que estaban
                        // reportando bien hacia 25 minutos.
                        at: row.timestamp,
                        atDispositivo: row.capturedAt || null,
                        lat: Number(row.latitude),
                        lng: Number(row.longitude)
                    };
                }
            } catch (e: any) {
                console.warn('[driver-status] error trayendo ultimos pings:', e?.message || e);
            }
        }

        // Ultima parada que marco cada chofer (ultimos 30 dias). Sirve para
        // separar "el telefono no tiene senal" de "el telefono anda pero no
        // manda la ubicacion": marcar una parada prueba que tiene internet.
        const ultimaParadaPorChofer: Record<string, Date> = {};
        if (driverIds.length > 0) {
            try {
                const filas = await prisma.$queryRaw<any[]>`
                    SELECT r."driverId",
                           MAX(LEAST(GREATEST(s."actualArrival", s."actualDeparture"), NOW())) AS ultima
                    FROM "Stop" s
                    JOIN "Route" r ON r.id = s."routeId"
                    WHERE r."driverId" = ANY(${driverIds}::text[])
                      AND s."actualArrival" IS NOT NULL
                      AND r.date >= NOW() - INTERVAL '30 days'
                    GROUP BY r."driverId"
                `;
                for (const f of filas) if (f.ultima) ultimaParadaPorChofer[f.driverId] = new Date(f.ultima);
            } catch (e: any) {
                console.warn('[driver-status] error trayendo ultimas paradas:', e?.message || e);
            }
        }

        const cortes = await cortesDeGps(routes.filter((r: any) => r.actualStartTime).map((r: any) => Number(r.id)));

        const now = Date.now();
        const out = routes.map((route: any) => {
            const stops = route.stops || [];
            const done = stops.filter((s: any) => {
                const st = String(s.status || '').toUpperCase();
                return st === 'COMPLETED' || st === 'UNDELIVERABLE';
            }).length;
            const last = route.driverId ? lastByDriver[route.driverId] : null;
            const minutesAgo = last?.at ? Math.round((now - new Date(last.at).getTime()) / 60000) : null;
            const closed = !!route.actualEndTime || ['COMPLETED', 'RETURNED'].includes(String(route.trip?.status || '').toUpperCase());
            let signal: 'ok' | 'stale' | 'dead' | 'never' | 'nogps';
            if (minutesAgo == null) signal = 'never';
            else if (minutesAgo <= DRIVER_SIGNAL_OK_MIN) signal = 'ok';
            else if (minutesAgo <= DRIVER_SIGNAL_STALE_MIN) signal = 'stale';
            else signal = 'dead';
            // El telefono marco paradas DESPUES del ultimo GPS: tiene internet,
            // lo que no anda es la ubicacion (GPS del celular apagado, permiso
            // de ubicacion o ahorro de bateria). Antes salia "Sin senal hace
            // 255 h" en choferes que marcaban todas las paradas (nov 2026).
            // Dos casos: esta marcando paradas AHORA sin GPS (ultimas 2 h), o
            // lleva mas de un dia marcando sin GPS (problema del telefono). El
            // que ayer apago el GPS un rato antes de terminar no entra: a la
            // manana siguiente sigue siendo "sin senal" como todos.
            const ultimaParada = route.driverId ? ultimaParadaPorChofer[route.driverId] : null;
            if ((signal === 'dead' || signal === 'never') && ultimaParada) {
                const msParada = ultimaParada.getTime();
                const msGps = last?.at ? new Date(last.at).getTime() : null;
                const marcandoAhora = now - msParada <= 2 * 3600000
                    && (msGps == null || msParada > msGps + 10 * 60000);
                const haceDiasSinGps = msGps == null || msParada - msGps > 24 * 3600000;
                if (marcandoAhora || haceDiasSinGps) signal = 'nogps';
            }
            return {
                routeId: route.id,
                tripId: route.tripId ?? null,
                driverId: route.driverId,
                driverName: route.driver?.fullName || route.driver?.username || 'SIN CHOFER',
                reparto: route.trip?.reparto || route.trip?.businessUnit || `Ruta #${route.id}`,
                vehicle: route.vehicle?.plate || route.trip?.vehicle || null,
                punchedIn: !!route.actualStartTime,
                startedAt: route.actualStartTime?.toISOString() ?? null,
                endedAt: route.actualEndTime?.toISOString() ?? null,
                routeStatus: route.status,
                tripStatus: route.trip?.status ?? null,
                closed,
                stopsTotal: stops.length,
                stopsDone: done,
                // Paradas que el chofer pospuso y todavia tiene que reintentar:
                // son las que pueden dejar el viaje sin cerrar.
                stopsRetry: stops.filter((s: any) => String(s.status || '').toUpperCase() === 'RETRY').length,
                hasBaseStop: stops.some((s: any) => s.isReturnToBase === true),
                lastPingAt: last?.at ? new Date(last.at).toISOString() : null,
                lastStopAt: ultimaParada ? ultimaParada.toISOString() : null,
                minutesSinceStop: ultimaParada ? Math.max(0, Math.round((now - ultimaParada.getTime()) / 60000)) : null,
                lastLat: last?.lat ?? null,
                lastLng: last?.lng ?? null,
                minutesAgo,
                signal,
                // Cortes del GPS con el camion en movimiento durante el viaje
                gpsPuntos: cortes[route.id]?.puntos ?? (route.actualStartTime ? 0 : null),
                gpsCortes: cortes[route.id]?.cortes ?? null,
                gpsMinSinDatos: cortes[route.id] ? Math.round(cortes[route.id].seg / 60) : null
            };
        });

        res.json({
            date: ymd,
            thresholds: { ok: DRIVER_SIGNAL_OK_MIN, stale: DRIVER_SIGNAL_STALE_MIN },
            drivers: out
        });
    } catch (e: any) {
        console.error('GET /control/driver-status:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener el estado de los choferes' });
    }
});

/** Historial de rutas FINALIZADAS (HDR — Historial de Rutas).
 *  Filtros: from (YYYY-MM-DD), to (YYYY-MM-DD), driver, reparto.
 *  Devuelve un resumen por cada ruta con stops + métricas. */
app.get('/api/v1/history/completed-routes', async (req, res) => {
    try {
        const fromStr = String(req.query.from || '');
        const toStr = String(req.query.to || '');
        const now = new Date();
        const defaultFrom = new Date(now.getTime() - 30 * 24 * 3600000); // últimos 30 días
        const from = fromStr ? new Date(fromStr + 'T00:00:00') : defaultFrom;
        const to = toStr ? new Date(toStr + 'T23:59:59') : now;
        const driverFilter = String(req.query.driver || '').trim().toLowerCase();
        const repartoFilter = String(req.query.reparto || '').trim().toLowerCase();

        const routes = await prisma.route.findMany({
            where: {
                date: { gte: from, lte: to },
                OR: [
                    { status: 'COMPLETED' },
                    { actualEndTime: { not: null } }
                ]
            },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                driver: { select: { id: true, fullName: true, username: true } },
                vehicle: { select: { plate: true } },
                trip: true
            },
            orderBy: { date: 'desc' }
        });

        const out = routes
            .map((route: any) => {
                const stops = [...(route.stops || [])].sort((a, b) => a.sequence - b.sequence);
                const completed = stops.filter((s: any) => s.status === 'COMPLETED').length;
                const failed = stops.filter((s: any) => s.status === 'UNDELIVERABLE').length;
                const driver = route.driver?.fullName || route.driver?.username || route.trip?.driver || 'SIN CHOFER';
                const reparto = route.trip?.reparto || route.trip?.businessUnit || `Ruta #${route.id}`;
                const startedAt = route.actualStartTime;
                const endedAt = route.actualEndTime;
                const durationMin = startedAt && endedAt
                    ? Math.round((new Date(endedAt).getTime() - new Date(startedAt).getTime()) / 60000)
                    : null;
                return {
                    routeId: route.id,
                    tripId: route.tripId,
                    date: route.date.toISOString(),
                    status: route.status,
                    actualStartTime: startedAt?.toISOString() ?? null,
                    actualEndTime: endedAt?.toISOString() ?? null,
                    durationMin,
                    driver,
                    vehicle: route.vehicle?.plate || route.trip?.vehicle || 'S/D',
                    reparto,
                    businessUnit: route.trip?.businessUnit ?? null,
                    totalStops: stops.length,
                    completedStops: completed,
                    failedStops: failed
                };
            })
            .filter((r: any) => {
                if (driverFilter && !r.driver.toLowerCase().includes(driverFilter)) return false;
                if (repartoFilter && !r.reparto.toLowerCase().includes(repartoFilter)) return false;
                return true;
            });

        res.json({ from: from.toISOString(), to: to.toISOString(), count: out.length, routes: out });
    } catch (e: any) {
        console.error('GET /history/completed-routes:', e);
        res.status(500).json({ error: e?.message || 'Error al leer historial' });
    }
});

/** Detalle completo de una ruta del historial: stops, locations GPS y resumen. */
// ── Recorrido real pegado a las calles (ver recorridoReal.ts) ──────────────
// Lo ya pegado de cada ventana de 100 puntos, para no volver a pedirlo: el
// recorrido en vivo se rearma cada minuto y solo cambia la ultima ventana.
const _ventanasPegadas = new Map<string, { pedazos: Coord[][] | null; vence: number }>();

async function mapboxPegar(puntos: PuntoGps[]): Promise<Coord[][] | null> {
    if (puntos.length < 2) return null;
    const a = puntos[0], z = puntos[puntos.length - 1];
    const clave = `${puntos.length}|${a.t.getTime()}|${z.t.getTime()}|${a.lat.toFixed(5)},${a.lng.toFixed(5)}|${z.lat.toFixed(5)},${z.lng.toFixed(5)}`;
    const guardado = _ventanasPegadas.get(clave);
    if (guardado && guardado.vence > Date.now()) return guardado.pedazos;
    const token = await resolveMapboxAccessToken();
    if (!token || !(await usarCuotaMapbox(prisma, 'matching'))) return null;
    const coords = puntos.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
    const tiempos = puntos.map((p) => Math.floor(p.t.getTime() / 1000)).join(';');
    // Sin `radiuses`: con un radio fijo Mapbox no encontraba camino (ver map-matching-batch)
    const url = `https://api.mapbox.com/matching/v5/mapbox/driving/${coords}` +
        `?geometries=geojson&overview=full&tidy=true&timestamps=${tiempos}&access_token=${token}`;
    let pedazos: Coord[][] | null = null;
    try {
        const r = await fetchWithTimeout(url, {}, 10000);
        const d: any = await r.json().catch(() => ({}));
        const lista: Coord[][] = (Array.isArray(d?.matchings) ? d.matchings : [])
            .map((m: any) => ((m?.geometry?.coordinates || []) as any[]).map((c) => [Number(c[0]), Number(c[1])] as Coord))
            .filter((c: Coord[]) => c.length >= 2);
        pedazos = lista.length ? lista : null;
    } catch (e: any) {
        console.warn('[recorrido] map matching:', e?.message || e);
    }
    // Lo que salio bien se guarda 12 h; lo que fallo se reintenta en 10 min
    _ventanasPegadas.set(clave, { pedazos, vence: Date.now() + (pedazos ? 12 * 3600_000 : 10 * 60_000) });
    if (_ventanasPegadas.size > 3000) {
        const ahora = Date.now();
        for (const [k, v] of _ventanasPegadas) if (v.vence < ahora) _ventanasPegadas.delete(k);
    }
    return pedazos;
}

/** El camino por calles entre dos puntos (para completar un hueco). */
async function mapboxCamino(a: PuntoGps, b: PuntoGps): Promise<Coord[] | null> {
    const token = await resolveMapboxAccessToken();
    if (!token || !(await usarCuotaMapbox(prisma, 'directions'))) return null;
    const url = `https://api.mapbox.com/directions/v5/mapbox/driving/${a.lng.toFixed(6)},${a.lat.toFixed(6)};${b.lng.toFixed(6)},${b.lat.toFixed(6)}` +
        `?geometries=geojson&overview=full&access_token=${token}`;
    try {
        const r = await fetchWithTimeout(url, {}, 8000);
        const d: any = await r.json().catch(() => ({}));
        const c = d?.routes?.[0]?.geometry?.coordinates;
        return Array.isArray(c) && c.length >= 2 ? c.map((x: any) => [Number(x[0]), Number(x[1])] as Coord) : null;
    } catch {
        return null;
    }
}

/** Arma el recorrido de una ruta con sus puntos GPS (no guarda nada). */
async function construirRecorrido(routeId: number) {
    const route = await prisma.route.findUnique({
        where: { id: routeId },
        select: { id: true, tripId: true, actualStartTime: true, actualEndTime: true }
    });
    if (!route) return null;
    const margen = 5 * 60000;
    const filas = await prisma.deviceLocation.findMany({
        where: {
            routeId,
            ...(route.actualStartTime || route.actualEndTime ? {
                timestamp: {
                    ...(route.actualStartTime ? { gte: new Date(route.actualStartTime.getTime() - margen) } : {}),
                    ...(route.actualEndTime ? { lte: new Date(route.actualEndTime.getTime() + margen) } : {})
                }
            } : {})
        },
        orderBy: { timestamp: 'asc' },
        select: { latitude: true, longitude: true, timestamp: true, accuracy: true },
        // A 1 punto por segundo (desde 20-nov-2026), 30.000 cortaba un viaje
        // de mas de 8 horas. 100.000 son mas de 27 horas.
        take: 100000
    });
    const puntos = prepararPuntos(
        filas.map((f) => ({ lat: f.latitude, lng: f.longitude, t: f.timestamp, acc: f.accuracy })),
        route.actualStartTime, route.actualEndTime
    );
    const rec: Recorrido = await armarRecorrido(puntos, mapboxPegar, mapboxCamino);
    return { route, rec };
}

/** Arma y guarda el recorrido de una ruta YA cerrada. */
async function guardarRecorrido(routeId: number) {
    const r = await construirRecorrido(routeId);
    if (!r || !r.route.actualEndTime) return r;
    const datos = {
        tripId: r.route.tripId,
        tramos: r.rec.tramos as any,
        km: r.rec.km,
        puntos: r.rec.puntos,
        pedidos: r.rec.pedidos,
        ventanaInicio: r.route.actualStartTime,
        ventanaFin: r.route.actualEndTime,
        calculadoEl: new Date()
    };
    await prisma.recorridoReal.upsert({ where: { routeId }, create: { routeId, ...datos }, update: datos });
    return r;
}

/** Cada 5 minutos arma los recorridos de los viajes cerrados de los ultimos 3
 *  dias que no lo tienen, o que hay que rearmar: el operador corrigio las
 *  horas, o llegaron puntos atrasados de un celular que estaba sin señal.
 *  De a pocos por vez, para no cargar la base ni Mapbox. */
let _armandoRecorridos = false;
async function barrerRecorridos() {
    if (_armandoRecorridos) return;
    _armandoRecorridos = true;
    try {
        // Horas desde aca, no con now(): ver cortesDeGps
        const hace3dias = new Date(Date.now() - 3 * 24 * 3600_000);
        const hace10min = new Date(Date.now() - 10 * 60_000);
        const pendientes = await prisma.$queryRaw<Array<{ id: number }>>`
            SELECT r.id FROM "Route" r
            LEFT JOIN "RecorridoReal" rr ON rr."routeId" = r.id
            WHERE r."actualEndTime" IS NOT NULL
              AND r."actualEndTime" > (${hace3dias}::timestamptz AT TIME ZONE 'UTC')
              AND r."actualEndTime" < (${hace10min}::timestamptz AT TIME ZONE 'UTC')
              AND (rr."routeId" IS NULL
                   OR rr."ventanaFin" IS DISTINCT FROM r."actualEndTime"
                   OR rr."ventanaInicio" IS DISTINCT FROM r."actualStartTime"
                   OR EXISTS (
                        SELECT 1 FROM "DeviceLocation" d
                        WHERE d."routeId" = r.id
                          AND d."createdAt" > rr."calculadoEl"
                          AND d.timestamp >= COALESCE(r."actualStartTime", r."actualEndTime" - interval '1 day') - interval '5 minutes'
                          AND d.timestamp <= r."actualEndTime" + interval '5 minutes'))
            ORDER BY r."actualEndTime" DESC
            LIMIT 8
        `;
        for (const p of pendientes) {
            try { await guardarRecorrido(Number(p.id)); }
            catch (e: any) { console.warn('[recorrido] ruta ' + p.id + ':', e?.message || e); }
        }
        if (pendientes.length) console.log(`[recorrido] armados ${pendientes.length}`);
    } catch (e: any) {
        console.warn('[recorrido] barrido:', e?.message || e);
    } finally {
        _armandoRecorridos = false;
    }
}
setTimeout(() => { void barrerRecorridos(); setInterval(() => void barrerRecorridos(), 5 * 60000); }, 2 * 60000);

/** Cada 30 min: los puntos de las ultimas 26 h que quedaron en otro viaje del
 *  mismo chofer (o en ninguno) pasan al viaje que estaba en curso a esa hora.
 *  Cubre los viajes que se iniciaron despues de que llegaron sus puntos y los
 *  puntos viejos que el celular mando al recuperar señal. */
async function repasarGpsDeViajes() {
    try {
        const ahora = new Date();
        const r = await reasignarGpsDeRutas(prisma, new Date(ahora.getTime() - 26 * 3600 * 1000), ahora);
        if (r.puntosMovidos) console.log(`[gps] ${r.puntosMovidos} puntos pasados a su viaje (${r.porRuta.map((x) => 'ruta ' + x.routeId).join(', ')})`);
    } catch (e: any) {
        console.warn('[gps] repaso de viajes:', e?.message || e);
    }
}
setTimeout(() => { void repasarGpsDeViajes(); setInterval(() => void repasarGpsDeViajes(), 30 * 60000); }, 4 * 60000);

/** Deja como mucho un punto cada N segundos por celular en una ventana.
 *  POST /api/admin/ralear-gps { key, desde: ISO, hasta: ISO, segundos?: 1, dryRun? } */
app.post('/api/admin/ralear-gps', async (req: any, res: any) => {
    const { key, desde, hasta, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const d = new Date(String(desde || '')), h = new Date(String(hasta || ''));
    const seg = Math.max(1, Math.min(60, Math.round(Number(req.body?.segundos) || 1)));
    if (!Number.isFinite(d.getTime()) || !Number.isFinite(h.getTime()) || h <= d || h.getTime() - d.getTime() > 3 * 86400000) {
        return res.status(400).json({ error: 'desde y hasta (ISO), hasta 3 dias' });
    }
    try {
        const n = await ralearVentana(prisma, d, h, seg, !!dryRun);
        if (!dryRun && n) {
            await logAction(req, 'UPDATE', 'settings', 0, `GPS raleado a 1 cada ${seg} s`, null, { desde: d.toISOString(), hasta: h.toISOString(), sacados: n });
        }
        res.json({ dryRun: !!dryRun, segundos: seg, puntos: n });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** La salida real (GPS del deposito) de viajes que tomaron como salida la
 *  hora de su primera parada. Ver salidaReal.ts.
 *  POST /api/admin/corregir-salidas { key, ids: [...], dryRun? } */
app.post('/api/admin/corregir-salidas', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
    if (!ids.length || ids.length > 500) return res.status(400).json({ error: 'Mandá entre 1 y 500 viajes' });
    const quien = String(req.headers['x-actor-name'] || '').trim() || undefined;
    const resultado: any[] = [];
    for (const id of ids) {
        try {
            const maximoMin = Number(req.body?.maximoMin) > 0 ? Number(req.body.maximoMin) : undefined;
            const r = await corregirSalidaDelViaje(prisma, { tripId: id }, { dryRun: !!dryRun, quien, maximoMin });
            if (r?.guardado) io.emit('trip:updated', { tripId: id });
            resultado.push(r ? { id, ...r } : { id, motivo: 'no tiene recorrido' });
        } catch (e: any) {
            resultado.push({ id, error: e?.message || String(e) });
        }
    }
    res.json({ dryRun: !!dryRun, resultado });
});

/** Pasa a cada viaje los puntos de su chofer guardados con otro viaje.
 *  rutas: [routeId] = solo esas reciben puntos (para no tocar el resto del dia).
 *  POST /api/admin/reasignar-gps { key, desde: 'AAAA-MM-DD', hasta: 'AAAA-MM-DD', rutas?, dryRun? } */
app.post('/api/admin/reasignar-gps', async (req: any, res: any) => {
    const { key, desde, hasta, dryRun } = req.body || {};
    const soloRutas = (Array.isArray(req.body?.rutas) ? req.body.rutas : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(desde || '')) ? utcDayRange(String(desde)).start : null;
    const h = /^\d{4}-\d{2}-\d{2}$/.test(String(hasta || '')) ? utcDayRange(String(hasta)).end : null;
    if (!d || !h || h < d) return res.status(400).json({ error: 'desde y hasta (AAAA-MM-DD)' });
    try {
        const r = await reasignarGpsDeRutas(prisma, d, h, { dryRun: !!dryRun, soloRutas });
        if (!dryRun && r.puntosMovidos) {
            await logAction(req, 'UPDATE', 'settings', 0, `GPS reasignado a su viaje (${desde} a ${hasta})`, null,
                { puntos: r.puntosMovidos, rutas: r.porRuta.map((x) => x.routeId) });
        }
        res.json({ dryRun: !!dryRun, ...r });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Arma el recorrido ahora (la hoja de ruta lo pide si todavia no esta).
 *  Viaje cerrado: lo guarda. En curso: lo devuelve sin guardar.
 *  POST /api/v1/history/routes/:id/recorrido */
app.post('/api/v1/history/routes/:id/recorrido', async (req: any, res: any) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID inválido' });
        const r = await guardarRecorrido(routeId);
        if (!r) return res.status(404).json({ error: 'Ruta no encontrada' });
        res.json({ routeId, cerrado: !!r.route.actualEndTime, tramos: r.rec.tramos, km: r.rec.km, puntos: r.rec.puntos });
    } catch (e: any) {
        console.error('POST recorrido:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** El recorrido de un viaje EN CURSO, pegado a las calles, para la Torre.
 *  Lo arma el servidor una vez por minuto y lo comparten todas las pantallas
 *  (antes lo pedia cada navegador por su cuenta).
 *  GET /api/v1/tracking/recorrido-vivo/:id (junto al resto de los datos GPS de la
 *  Torre, que no piden sesion; /routes si la pide) */
const _recorridoVivo = new Map<number, { hecho: number; datos: any; enCurso?: Promise<any> }>();
app.get('/api/v1/tracking/recorrido-vivo/:id', async (req: any, res: any) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID inválido' });
        const c = _recorridoVivo.get(routeId);
        if (c && Date.now() - c.hecho < 60000) return res.json(c.datos);
        if (c?.enCurso) return res.json(await c.enCurso);
        const enCurso = (async () => {
            const guardado = await prisma.recorridoReal.findUnique({ where: { routeId } });
            const r = guardado ? null : await construirRecorrido(routeId);
            const datos = guardado
                ? { routeId, tramos: guardado.tramos, km: guardado.km, puntos: guardado.puntos, cerrado: true }
                : { routeId, tramos: r?.rec.tramos || [], km: r?.rec.km || 0, puntos: r?.rec.puntos || 0, cerrado: !!r?.route.actualEndTime };
            _recorridoVivo.set(routeId, { hecho: Date.now(), datos });
            return datos;
        })().catch((e) => {
            // Que el proximo pedido lo vuelva a intentar (no quedar trabado en el error)
            _recorridoVivo.delete(routeId);
            throw e;
        });
        _recorridoVivo.set(routeId, { hecho: c?.hecho || 0, datos: c?.datos, enCurso });
        res.json(await enCurso);
        if (_recorridoVivo.size > 200) {
            for (const [k, v] of _recorridoVivo) if (Date.now() - v.hecho > 3600_000) _recorridoVivo.delete(k);
        }
    } catch (e: any) {
        console.error('GET recorrido-vivo:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.get('/api/v1/history/routes/:id', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID inválido' });
        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                driver: { select: { id: true, fullName: true, username: true } },
                vehicle: { select: { plate: true } },
                trip: true
            }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });

        // Traer todos los puntos GPS sin tope de horas (es histórico)
        const locations = await prisma.deviceLocation.findMany({
            where: { routeId },
            orderBy: { timestamp: 'asc' },
            select: { latitude: true, longitude: true, timestamp: true, accuracy: true, speed: true, offRouteMeters: true },
            take: 20000
        });

        const stops = [...(route.stops || [])].sort((a, b) => a.sequence - b.sequence).map((s: any, i, arr) => {
            const prev = i > 0 ? arr[i - 1] : null;
            let legFromPreviousMinutes: number | null = null;
            if (prev && s.actualArrival) {
                const t0 = prev.actualDeparture
                    ? new Date(prev.actualDeparture).getTime()
                    : prev.actualArrival
                      ? new Date(prev.actualArrival).getTime()
                      : null;
                const t1 = new Date(s.actualArrival).getTime();
                if (t0 != null && t1 > t0) legFromPreviousMinutes = Math.round(((t1 - t0) / 60000) * 10) / 10;
            }
            return {
                stopId: s.id,
                sequence: s.sequence,
                name: s.client?.name || `Parada ${s.sequence}`,
                address: s.client?.address || null,
                latitude: s.client?.latitude ?? null,
                longitude: s.client?.longitude ?? null,
                status: s.status,
                actualArrival: s.actualArrival?.toISOString() ?? null,
                actualDeparture: s.actualDeparture?.toISOString() ?? null,
                observations: s.observations ?? null,
                proofPhotoUrl: s.proofPhotoUrl ?? null,
                deliveryWithoutIssues: s.deliveryWithoutIssues ?? null,
                reasonCode: s.reasonCode ?? null,
                legFromPreviousMinutes,
                // Donde estaba el celular al marcar, y a cuantos metros de la escuela
                llegadaLat: s.llegadaLat ?? null,
                llegadaLng: s.llegadaLng ?? null,
                salidaLat: s.salidaLat ?? null,
                salidaLng: s.salidaLng ?? null,
                ubicacionOrigen: s.ubicacionOrigen ?? null,
                llegadaDistanciaM: distanciaDeMarca(s.llegadaLat, s.llegadaLng, s.client),
                salidaDistanciaM: distanciaDeMarca(s.salidaLat, s.salidaLng, s.client)
            };
        });

        const driver = route.driver?.fullName || route.driver?.username || route.trip?.driver || 'SIN CHOFER';
        const reparto = route.trip?.reparto || route.trip?.businessUnit || `Ruta #${route.id}`;
        // El recorrido pegado a las calles, si ya esta armado
        const rr = await prisma.recorridoReal.findUnique({ where: { routeId } }).catch(() => null);

        res.json({
            routeId: route.id,
            tripId: route.tripId,
            date: route.date.toISOString(),
            status: route.status,
            driver,
            vehicle: route.vehicle?.plate || route.trip?.vehicle || 'S/D',
            reparto,
            businessUnit: route.trip?.businessUnit ?? null,
            actualStartTime: route.actualStartTime?.toISOString() ?? null,
            actualEndTime: route.actualEndTime?.toISOString() ?? null,
            stops,
            recorrido: rr ? { tramos: rr.tramos, km: rr.km, puntos: rr.puntos, calculadoEl: rr.calculadoEl } : null,
            locations: locations.map(l => ({
                lat: l.latitude,
                lng: l.longitude,
                t: l.timestamp.toISOString(),
                accuracy: l.accuracy ?? null,
                speed: l.speed ?? null,
                offRouteMeters: l.offRouteMeters ?? null
            }))
        });
    } catch (e: any) {
        console.error('GET /history/routes/:id:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.get('/api/v1/tracking/locations', async (req, res) => {
    try {
        const since = new Date(Date.now() - 24 * 3600000);
        const recent = await prisma.deviceLocation.findMany({
            where: { timestamp: { gte: since } },
            orderBy: { timestamp: 'desc' }
        });
        const byDevice = new Map<string, { deviceId: string; deviceLabel: string | null; latitude: number; longitude: number; accuracy: number | null; timestamp: string }>();
        for (const r of recent) {
            if (!byDevice.has(r.deviceId)) {
                byDevice.set(r.deviceId, {
                    deviceId: r.deviceId,
                    deviceLabel: r.deviceLabel ?? null,
                    latitude: r.latitude,
                    longitude: r.longitude,
                    accuracy: r.accuracy ?? null,
                    timestamp: r.timestamp.toISOString()
                });
            }
        }
        res.json(Array.from(byDevice.values()));
    } catch (e: any) {
        console.error('GET /tracking/locations:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener ubicaciones' });
    }
});

/** Historial de posiciones de un dispositivo específico para dibujar su recorrido */
app.get('/api/v1/tracking/device-history', async (req, res) => {
    try {
        const { deviceId } = req.query;
        if (!deviceId || typeof deviceId !== 'string') {
            return res.status(400).json({ error: 'Query deviceId requerido' });
        }
        const hours = Math.min(24, Math.max(1, Number(req.query.hours) || 8));
        const since = new Date(Date.now() - hours * 3600000);
        const points = await prisma.deviceLocation.findMany({
            where: { deviceId: String(deviceId), timestamp: { gte: since } },
            orderBy: { timestamp: 'asc' },
            take: 500,
            select: { latitude: true, longitude: true, timestamp: true, accuracy: true }
        });
        res.json({ deviceId, count: points.length, points: points.map(p => ({
            latitude: p.latitude,
            longitude: p.longitude,
            accuracy: p.accuracy,
            timestamp: p.timestamp.toISOString()
        })) });
    } catch (e: any) {
        console.error('GET /tracking/device-history:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener historial' });
    }
});

// --- REPARTOS (Excel: col 1 = reparto, col 2 = establecimiento) ---
const REPARTOS_EXCEL_PATHS = [
    'C:\\Users\\juanma\\Desktop\\Repartos y colegios .xlsx',
    'C:\\Users\\juanma\\Desktop\\Repartos y colegios.xlsx',
];

function getRepartosExcelPath(): string | null {
    for (const p of REPARTOS_EXCEL_PATHS) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

/** Orden natural: R1, R2, R3 ... R9, R10 (no R1, R10, R2) */
function naturalSort(a: string, b: string): number {
    const split = (s: string) => s.trim().toLowerCase().split(/(\d+)/).filter(Boolean);
    const partsA = split(a);
    const partsB = split(b);
    for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
        const x = partsA[i] ?? '';
        const y = partsB[i] ?? '';
        const nx = parseInt(x, 10);
        const ny = parseInt(y, 10);
        if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
            if (nx !== ny) return nx - ny;
        } else {
            if (x !== y) return x.localeCompare(y);
        }
    }
    return 0;
}

const DEPOT_NAME = 'Real 14';
const DEPOT_ADDRESS = 'Ombu 1269, Burzaco';

function normalizeForMatch(s: string): string {
    return s
        .trim()
        .toLowerCase()
        .normalize('NFD')
        .replace(/\p{Diacritic}/gu, '')
        .replace(/\s+/g, ' ');
}

// Bug fix: el matching por "diferencia de longitud" era demasiado laxo — devolvía
// CUALQUIER cliente cuya longitud difiriera <=10 caracteres, sin chequear similitud
// real. Ej.: "EP 25" y "EP 26" podían matchear al mismo Client.
// Ahora exigimos similitud real: o coincide exactamente, o uno es substring del otro
// (con normalización), o pasamos un umbral de tokens compartidos.
function findBestMatchingClient(excelName: string, clients: { id: string; name: string }[]): { id: string; name: string } | null {
    if (!excelName || clients.length === 0) return null;
    const normExcel = normalizeForMatch(excelName);
    if (!normExcel) return null;

    // 1) Match exacto (normalizado)
    const exact = clients.find(c => normalizeForMatch(c.name) === normExcel);
    if (exact) return exact;

    // 2) Substring exacto en cualquiera de los dos sentidos
    const contains = clients.find(c => {
        const n = normalizeForMatch(c.name);
        return n.length > 0 && (n.includes(normExcel) || normExcel.includes(n));
    });
    if (contains) return contains;

    // 3) Similitud por tokens: el % de palabras compartidas debe ser >= 70%
    //    (umbral conservador para no mappear escuelas distintas que comparten 1 palabra)
    const tokensExcel = new Set(normExcel.split(' ').filter(t => t.length >= 3));
    if (tokensExcel.size === 0) return null;
    let best: { c: { id: string; name: string }; score: number } | null = null;
    for (const c of clients) {
        const nClient = normalizeForMatch(c.name);
        const tokensClient = new Set(nClient.split(' ').filter(t => t.length >= 3));
        if (tokensClient.size === 0) continue;
        const shared = [...tokensExcel].filter(t => tokensClient.has(t)).length;
        const total = Math.max(tokensExcel.size, tokensClient.size);
        const score = shared / total;
        if (!best || score > best.score) best = { c, score };
    }
    if (best && best.score >= 0.7) return best.c;
    return null;
}

async function ensureDepotClient(): Promise<void> {
    const tenantId = 'default-tenant';
    const all = await prisma.client.findMany({ where: { tenantId } });
    const existing = all.find(c =>
        (c.name && c.name.toUpperCase().includes(DEPOT_NAME.toUpperCase())) ||
        (c.address && c.address.includes('Ombu 1269'))
    );
    if (existing) {
        await prisma.client.update({
            where: { id: existing.id },
            data: { name: DEPOT_NAME, address: DEPOT_ADDRESS }
        });
        return;
    }
    await prisma.client.create({
        data: { tenantId, name: DEPOT_NAME, address: DEPOT_ADDRESS }
    });
}

async function syncRepartosFromExcel(): Promise<void> {
    const excelPath = getRepartosExcelPath();
    if (!excelPath) return;
    await ensureDepotClient();

    const workbook = XLSX.readFile(excelPath);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rows: any[][] = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: '' });
    const firstCell = rows[0]?.[0] != null ? String(rows[0][0]).trim().toLowerCase() : '';
    const looksLikeHeader = /reparto|nombre|establecimiento|colegio|escuela|columna/.test(firstCell) && rows.length > 1;
    const startRow = looksLikeHeader ? 1 : 0;
    const byReparto: Record<string, string[]> = {};
    for (let i = startRow; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row)) continue;
        const repartoName = row[0] != null ? String(row[0]).trim() : '';
        const establecimiento = row[1] != null ? String(row[1]).trim() : '';
        if (!repartoName) continue;
        if (!byReparto[repartoName]) byReparto[repartoName] = [];
        if (establecimiento) byReparto[repartoName].push(establecimiento);
    }

    await prisma.repartoEstablishment.deleteMany({});
    await prisma.reparto.deleteMany({ where: { tenantId: 'default-tenant' } });
    for (const [repartoName, establecimientos] of Object.entries(byReparto)) {
        const reparto = await prisma.reparto.create({
            data: { name: repartoName, tenantId: 'default-tenant' }
        });
        await prisma.repartoEstablishment.createMany({
            data: establecimientos.map((excelName, idx) => ({
                repartoId: reparto.id,
                excelName,
                sequence: idx + 1
            }))
        });
    }

    const clients = await prisma.client.findMany({
        where: { tenantId: 'default-tenant' },
        select: { id: true, name: true }
    });
    const uniqueExcelNames = [...new Set(Object.values(byReparto).flat())];
    const usedClientIds = new Set<string>();
    for (const excelName of uniqueExcelNames) {
        if (!excelName.trim()) continue;
        const availableClients = clients.filter(c => !usedClientIds.has(c.id));
        const client = findBestMatchingClient(excelName, availableClients);
        if (client) {
            usedClientIds.add(client.id);
            await prisma.client.update({
                where: { id: client.id },
                data: { name: excelName.trim() }
            });
            await prisma.establishmentMapping.upsert({
                where: { excelName: excelName.trim() },
                update: { clientId: client.id },
                create: { excelName: excelName.trim(), clientId: client.id }
            });
        }
    }
}

// Bug fix: antes este GET ejecutaba syncRepartosFromExcel() en CADA request, lo que
// genera race conditions si dos clientes (o dos pestañas) llaman al mismo tiempo:
// uno borra mientras el otro crea → datos parciales o constraint violation.
// Ahora usamos un mutex global para serializar el sync, y solo ejecutamos si pasó
// al menos REPARTO_SYNC_MIN_INTERVAL_MS desde el último sync exitoso.
let _repartoSyncInFlight: Promise<void> | null = null;
let _repartoSyncLastRun = 0;
const REPARTO_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutos

async function ensureRepartosSynced(force = false): Promise<void> {
    const excelPath = getRepartosExcelPath();
    if (!excelPath) return;
    if (!force && Date.now() - _repartoSyncLastRun < REPARTO_SYNC_MIN_INTERVAL_MS) {
        return; // Skip: sync reciente, los datos están al día
    }
    if (_repartoSyncInFlight) {
        // Hay un sync en curso — esperamos a que termine en vez de lanzar otro
        await _repartoSyncInFlight;
        return;
    }
    _repartoSyncInFlight = (async () => {
        try {
            await syncRepartosFromExcel();
            _repartoSyncLastRun = Date.now();
        } finally {
            _repartoSyncInFlight = null;
        }
    })();
    await _repartoSyncInFlight;
}

app.get('/api/v1/repartos', async (req, res) => {
    try {
        // Forzar resync si el cliente lo pide explícitamente (?refresh=1)
        const force = String(req.query.refresh || '') === '1';
        await ensureRepartosSynced(force);
        const repartos = await prisma.reparto.findMany({
            where: { tenantId: 'default-tenant' },
            include: { stops: { orderBy: { sequence: 'asc' } } },
            orderBy: { name: 'asc' }
        });
        const mappings = await prisma.establishmentMapping.findMany({ include: { client: true } });
        const mapByExcelName: Record<string, { clientId: string; clientName: string; address: string | null }> = {};
        mappings.forEach(m => {
            mapByExcelName[m.excelName] = {
                clientId: m.clientId,
                clientName: m.client.name,
                address: m.client.address ?? null
            };
        });

        const result = repartos.map(r => ({
            id: r.id,
            name: r.name,
            establishments: r.stops.map((s) => ({
                excelName: s.excelName,
                sequence: s.sequence,
                displayName: mapByExcelName[s.excelName]?.clientName ?? s.excelName,
                clientId: mapByExcelName[s.excelName]?.clientId ?? null,
                address: mapByExcelName[s.excelName]?.address ?? null
            }))
        }));
        result.sort((a, b) => naturalSort(a.name, b.name));
        const allExcelNames = [...new Set(repartos.flatMap(r => r.stops.map(s => s.excelName)))];
        const unmatchedEstablishments = allExcelNames.filter(name => !mapByExcelName[name]).sort();
        res.json({ repartos: result, unmatchedEstablishments });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Failed to fetch repartos' });
    }
});

app.get('/api/v1/establishment-mappings', async (req, res) => {
    try {
        const list = await prisma.establishmentMapping.findMany({ include: { client: true } });
        res.json(list.map(m => ({ excelName: m.excelName, clientId: m.clientId, clientName: m.client.name })));
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Failed to fetch mappings' });
    }
});

app.post('/api/v1/establishment-mappings', async (req, res) => {
    try {
        const { excelName, clientId } = req.body;
        if (!excelName || !clientId) return res.status(400).json({ error: 'Faltan excelName o clientId' });
        const excelNameTrim = String(excelName).trim();
        const mapping = await prisma.establishmentMapping.upsert({
            where: { excelName: excelNameTrim },
            update: { clientId },
            create: { excelName: excelNameTrim, clientId }
        });
        const withClient = await prisma.establishmentMapping.findUnique({
            where: { id: mapping.id },
            include: { client: true }
        });
        res.json(withClient);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Failed to save mapping' });
    }
});

app.delete('/api/v1/establishment-mappings/:excelName', async (req, res) => {
    try {
        const excelName = decodeURIComponent(req.params.excelName);
        await prisma.establishmentMapping.deleteMany({ where: { excelName } });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Failed to delete mapping' });
    }
});

// Sync Salaries from Excel
app.get('/api/v1/sync-salaries-excel', (req, res) => {
    const excelPath = 'C:\\Users\\juanma\\Desktop\\Costos empleados choferes y auxiliares.xlsx';
    
    const pyScript = `
import pandas as pd
import json
import os

path = r'${excelPath}'
if not os.path.exists(path):
    print(json.dumps({"error": "File not found"}))
else:
    df = pd.read_excel(path)
    # Clean and calculate dynamic fields
    df['Bruto'] = pd.to_numeric(df['Bruto'], errors='coerce').fillna(0)
    # Estimate Jornal for Auxiliaries (Bruto / 22 days approx as fallback)
    df['Jornal'] = (df['Bruto'] / 22).round(0)
    print(df.to_json(orient='records'))
    `;

    const py = spawn('python', ['-c', pyScript]);
    let output = '';
    py.stdout.on('data', (data) => output += data.toString());
    py.stderr.on('data', (data) => console.error(`Py Error: ${data}`));
    py.on('close', () => {
        try {
            res.json(JSON.parse(output));
        } catch (e) {
            res.status(500).json({ error: "Failed to parse excel data" });
        }
    });
});
app.post('/api/v1/sync-deep', async (req, res) => {
    try {
        const { fleet, employees, trips, month } = req.body;
        const tenantId = 'default-tenant';

        // 1. Sincronizar Flota
        if (fleet && Array.isArray(fleet)) {
            for (const v of fleet) {
                await prisma.vehicle.upsert({
                    where: { plate: v.plate },
                    update: {
                        driverName: v.driver,
                        contractType: v.contract,
                        vehicleType: v.vType,
                        fuelType: v.fuel,
                        insurance: v.insurance,
                        usefulLife: v.life
                    },
                    create: {
                        plate: v.plate,
                        tenantId,
                        driverName: v.driver,
                        contractType: v.contract,
                        vehicleType: v.vType,
                        fuelType: v.fuel,
                        insurance: v.insurance,
                        usefulLife: v.life
                    }
                });
            }
        }

        // 2. Sincronizar Personal (Crear Usuarios para App Choferes)
        if (employees && Array.isArray(employees)) {
            for (const e of employees) {
                const username = `${e.Apellido.trim().toUpperCase()} ${e.Nombre ? e.Nombre.trim().toUpperCase() : ''}`.trim();
                if (!username) continue;

                await prisma.user.upsert({
                    where: { username },
                    update: { fullName: username },
                    create: {
                        username,
                        password: 'r14', // Password por defecto
                        fullName: username,
                        role: (e['Tipo Puesto'] || '').toUpperCase().includes('CHOFER') ? 'DRIVER' : 'AUXILIAR',
                        tenantId
                    }
                });
            }
        }

        // 3. Sincronizar Viajes (Convertir Planning a Routes para la App)
        // Solo para el mes seleccionado para no sobreescribir todo
        if (trips && Array.isArray(trips)) {
            // Buscamos los usuarios para asignar driverId a la ruta
            const allUsers = await prisma.user.findMany({ where: { tenantId } });

            for (const t of trips) {
                const driverName = (t.driver || '').trim().toUpperCase();
                // Bug fix: antes usaba .includes() en ambos sentidos, lo que confundia
                // "MARTIN GARCIA" con "MARTIN LOPEZ". Ahora intenta match exacto primero
                // y solo cae al fuzzy si el exacto no aparece.
                const user =
                    allUsers.find(u => (u.fullName || '').trim().toUpperCase() === driverName) ||
                    allUsers.find(u => (u.username || '').trim().toUpperCase() === driverName) ||
                    allUsers.find(u => {
                        const fn = (u.fullName || '').trim().toUpperCase();
                        // fuzzy match estricto: el nombre buscado tiene que ser una palabra completa
                        // del fullName (separada por espacios) o coincidir exactamente con un token.
                        if (!fn || !driverName) return false;
                        const tokens = fn.split(/\s+/);
                        return tokens.includes(driverName) || fn === driverName;
                    });

                // Si el viaje ya existe como "Trip", lo actualizamos
                await prisma.trip.upsert({
                    where: { id: t.id || -1 },
                    update: { ...t, date: new Date(t.date) },
                    create: { ...t, date: new Date(t.date) }
                });

                // Si tiene chofer identificado, le creamos una "Route" base si es para hoy o futuro
                if (user && user.role === 'DRIVER') {
                    const vehicle = await prisma.vehicle.findFirst({ where: { driverName: { contains: driverName } } });

                    // Bug fix: antes hacia `new Date(tripDate.setHours(0,..))` y luego
                    // `new Date(tripDate.setHours(23,..))` sobre el MISMO objeto tripDate.
                    // setHours muta in-place: ambos quedaban con 23:59 → rango vacio →
                    // existingRoute siempre null → duplicabamos Routes.
                    const tripDate = new Date(t.date);
                    const dayStart = new Date(tripDate); dayStart.setHours(0, 0, 0, 0);
                    const dayEnd = new Date(tripDate); dayEnd.setHours(23, 59, 59, 999);
                    const existingRoute = await prisma.route.findFirst({
                        where: {
                            driverId: user.id,
                            date: { gte: dayStart, lte: dayEnd }
                        }
                    });

                    if (!existingRoute) {
                        await prisma.route.create({
                            data: {
                                tenantId,
                                date: new Date(t.date),
                                driverId: user.id,
                                vehicleId: vehicle ? vehicle.id : null,
                                status: 'PLANNED'
                            }
                        });
                    }
                }
            }
        }

        res.json({ success: true, message: 'Sincronización profunda completada con éxito' });
    } catch (e: any) {
        console.error("Deep Sync Error:", e);
        res.status(500).json({ error: "Falló la sincronización profunda", details: e.message });
    }
});

// Direct Route Push: Crea una ruta filtrada por chofer y fecha con paradas pre-seleccionadas
app.post('/api/v1/routes-direct', async (req, res) => {
    try {
        const { date, driverName, vehicleId, stops } = req.body;
        const tenantId = 'default-tenant';

        // 1. Identificar o CREAR Driver automáticamente (Para que no haga falta el paso 1)
        const username = driverName.trim().toUpperCase();
        const user = await prisma.user.upsert({
            where: { username },
            update: { fullName: username },
            create: {
                username,
                password: 'r14',
                fullName: username,
                role: 'DRIVER',
                tenantId
            }
        });

        // 2. Limpiar rutas anteriores del día para ese chofer (Re-publicación)
        // B13 fix: antes mutaba `d` con setHours(0,...) y luego setHours(23,...) sobre EL MISMO objeto.
        // El primer .setHours mutaba `d`, asi que el segundo .setHours partia desde 00:00:00 y ponia 23:59:59
        // — pero como `gte` y `lte` recibian el MISMO objeto Date mutado, ambos quedaban a 23:59:59 →
        // el rango era VACIO y NUNCA borraba nada (re-publicacion no funcionaba).
        const d = new Date(date);
        const dayStartLocal = new Date(d); dayStartLocal.setHours(0, 0, 0, 0);
        const dayEndLocal = new Date(d); dayEndLocal.setHours(23, 59, 59, 999);
        await prisma.route.deleteMany({
            where: {
                driverId: user.id,
                tripId: null,
                date: { gte: dayStartLocal, lte: dayEndLocal }
            }
        });

        // 3. Identificar o CREAR Vehículo automáticamente
        let vId = null;
        if (vehicleId) {
            const v = await prisma.vehicle.upsert({
                where: { plate: vehicleId }, // Asumimos que vehicleId es la patente desde el dashboard
                update: { driverName: username },
                create: {
                    plate: vehicleId,
                    tenantId,
                    driverName: username,
                    status: 'ACTIVE'
                }
            });
            vId = v.id;
        }

        // 4. Crear nueva ruta con sus paradas
        const route = await prisma.route.create({
            data: {
                tenantId,
                date: new Date(date),
                driverId: user.id,
                vehicleId: vId,
                status: 'PLANNED',
                stops: {
                    create: (stops || []).map((s: any, idx: number) => ({
                        clientId: s.clientId,
                        sequence: s.sequence ?? idx + 1,
                        ...(s.plannedEta ? { plannedEta: new Date(s.plannedEta) } : {}),
                        status: 'PENDING'
                    }))
                }
            },
            include: { stops: true }
        });

        // Notificar al chofer que tiene una nueva ruta asignada
        if (user.pushToken) {
            const dateStr = new Date(date).toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'short' });
            sendExpoPush(
                user.pushToken,
                '🗺️ Nueva ruta asignada',
                `Tenés ${(stops || []).length} paradas para ${dateStr}`,
                { routeId: route.id }
            ).catch(() => {});
        }

        res.json({ success: true, routeId: route.id });
    } catch (e: any) {
        console.error("Direct Route Error:", e);
        res.status(500).json({ error: "Error al publicar la ruta", details: e.message });
    }
});

// Sync Propio Drivers: Asegura que todos los choferes de la flota propia puedan loguearse
app.post('/api/v1/sync-fleet-auth', async (req, res) => {
    try {
        const { drivers } = req.body; // Array de strings (nombres de choferes)
        const tenantId = 'default-tenant';

        if (!drivers || !Array.isArray(drivers)) {
            return res.status(400).json({ error: 'Drivers list required' });
        }

        const results = [];
        for (const name of drivers) {
            const username = name.trim().toUpperCase();
            if (!username || username === 'SIN CHOFER') continue;

            const user = await prisma.user.upsert({
                where: { username },
                update: { fullName: username },
                create: {
                    username,
                    password: 'r14',
                    fullName: username,
                    role: 'DRIVER',
                    tenantId
                }
            });
            results.push(user.username);
        }

        res.json({ success: true, synced: results.length });
    } catch (e: any) {
        console.error("Fleet Auth Sync Error:", e);
        res.status(500).json({ error: "Fail to sync fleet drivers" });
    }
});

// Route & Execution (planificación: rutas asignadas a choferes con paradas)
app.get('/api/v1/routes', async (req, res) => {
    const { driverId, date, fromDate, toDate, days, excludeFinished } = req.query;
    const where: any = {};
    if (driverId) where.driverId = String(driverId);
    if (date && typeof date === 'string') {
        // Parse YYYY-MM-DD as local day to avoid UTC offset issues on mobile.
        const parts = date.split('-').map((v) => Number(v));
        const hasValidDate = parts.length === 3 && parts.every((n) => Number.isFinite(n));
        const base = hasValidDate
            ? new Date(parts[0], parts[1] - 1, parts[2])
            : new Date(date);
        const start = new Date(base);
        start.setHours(0, 0, 0, 0);
        const end = new Date(base);
        end.setHours(23, 59, 59, 999);
        where.date = { gte: start, lte: end };
    }
    // Rango de fechas para historial de la app móvil
    if (!date) {
        const dateRange: any = {};
        if (fromDate && typeof fromDate === 'string') {
            const d = new Date(fromDate); d.setHours(0, 0, 0, 0);
            dateRange.gte = d;
        } else if (days && typeof days === 'string') {
            const n = parseInt(days, 10);
            if (n > 0 && n <= 365) {
                const d = new Date(); d.setDate(d.getDate() - n); d.setHours(0, 0, 0, 0);
                dateRange.gte = d;
            }
        }
        if (toDate && typeof toDate === 'string') {
            const d = new Date(toDate); d.setHours(23, 59, 59, 999);
            dateRange.lte = d;
        }
        if (Object.keys(dateRange).length > 0) where.date = dateRange;
    }
    // Bug fix: antes solo aplicaba excludeFinished cuando había driverId Y date exacto.
    // Si la app pedía rutas por driverId+fromDate (sin date), o por days, NO filtraba
    // y mostraba rutas COMPLETED como activas. Ahora excludeFinished se aplica por defecto
    // (a menos que se mande `excludeFinished=false` explícito), independientemente de
    // qué combinación de filtros venga. El historial sigue funcionando porque HistoryScreen
    // pasa excludeFinished=false.
    const shouldExcludeFinished =
        String(excludeFinished || '').toLowerCase() !== 'false';
    if (shouldExcludeFinished) {
        where.actualEndTime = null;
        where.NOT = [
            { trip: { status: 'COMPLETED' } },
            { trip: { status: 'RETURNED' } },
            { status: 'COMPLETED' }
        ];
    }
    const routes = await prisma.route.findMany({
        where,
        include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } }, vehicle: true, driver: true, trip: { select: { id: true, businessUnit: true, reparto: true, zone: true, status: true, completedAt: true, isManual: true, rutas: true, observacionChofer: true, tramos: { orderBy: { orden: 'asc' } } } } },
        orderBy: { date: 'desc' }
    });
    // Un viaje manual no va a ningun celular: se filtra cuando la consulta viene
    // de la app (pide por chofer). La web no manda driverId y los sigue viendo.
    const visibles = driverId ? routes.filter((r: any) => r.trip?.isManual !== true) : routes;
    const mapaU = await unidadesPorRutaCacheado();
    res.json(visibles.map((r: any) => conUnidadDeParada(withRetryReason(r), mapaU)));
});

/** El mapa ruta -> unidad de negocio, en memoria.
 *
 *  Lo piden todas las rutas de todos los choferes cada vez que abren la app,
 *  y las plantillas cambian una vez cada tanto: leerlo de la base en cada
 *  pedido seria pagar una consulta por gusto. Se refresca solo cada minuto.
 */
let _mapaUnidades: Map<string, string> = new Map();
let _mapaUnidadesAl = 0;
async function unidadesPorRutaCacheado(): Promise<Map<string, string>> {
    if (Date.now() - _mapaUnidadesAl < 60000 && _mapaUnidades.size) return _mapaUnidades;
    try {
        _mapaUnidades = await mapaUnidadPorRuta(prisma as any);
        _mapaUnidadesAl = Date.now();
    } catch (e: any) {
        console.error('unidadesPorRutaCacheado:', e?.message || e);
    }
    return _mapaUnidades;
}

/** Le pone a cada parada de que unidad de negocio es.
 *
 *  La parada sabe de que ruta vino y la ruta sabe su unidad. Con eso la app y
 *  la web pueden mostrar la lista en bloques, con el nombre de la unidad arriba
 *  de cada uno, sin tener que bajarse las plantillas.
 */
function conUnidadDeParada(route: any, mapa: Map<string, string>) {
    if (!route?.stops) return route;
    const unidades = unidadesDeTexto(route?.trip?.businessUnit);
    return {
        ...route,
        stops: route.stops.map((s: any) => ({
            ...s,
            unidad: unidadDeParada(s, mapa, unidades)
        }))
    };
}

/** Expone el motivo del ULTIMO intento fallido como campo plano `retryReason`,
 *  para que la app y la web lo muestren sin tener que leer el JSON de la
 *  bitacora. El log completo viaja igual en `retryLog`. */
function withRetryReason(route: any) {
    if (!route?.stops) return route;
    return {
        ...route,
        stops: route.stops.map((s: any) => {
            const log = Array.isArray(s.retryLog) ? s.retryLog : [];
            const last = log.length ? log[log.length - 1] : null;
            return { ...s, retryReason: last?.reason ?? null, retryAt: last?.at ?? null };
        })
    };
}

/** Detalle de ruta (mismo shape que en el listado) — útil para apps que refrescan por id. */
app.get('/api/v1/routes/:id', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) {
            return res.status(400).json({ error: 'ID de ruta inválido' });
        }
        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } }, vehicle: true, driver: true }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });
        res.json(route);
    } catch (e: any) {
        console.error('GET /routes/:id:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener ruta' });
    }
});

/** Eliminar una ruta y sus paradas */
app.delete('/api/v1/routes/:id', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) {
            return res.status(400).json({ error: 'ID de ruta inválido' });
        }
        const route = await prisma.route.findUnique({ where: { id: routeId } });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });
        // Delete stops first, then the route
        await prisma.stop.deleteMany({ where: { routeId } });
        await prisma.route.delete({ where: { id: routeId } });
        res.json({ ok: true, deleted: routeId });
    } catch (e: any) {
        console.error('DELETE /routes/:id:', e);
        res.status(500).json({ error: e?.message || 'Error al eliminar ruta' });
    }
});

/** El chofer ya esta en otro viaje de ese mismo dia.
 *
 *  Un chofer no puede estar en dos viajes a la vez: ni arrancar los dos a la
 *  misma hora, ni arrancar uno mientras el anterior sigue en camino. Cuando
 *  pasa, las horas de los dos se cuentan por separado y el mes termina con
 *  horas que nadie trabajo -- en octubre son 11 pares, unas 16 horas.
 *
 *  Solo mira el MISMO DIA a proposito. Un viaje que quedo abierto de ayer no
 *  puede dejar al chofer sin poder arrancar hoy: eso lo frenaria en la calle
 *  por un error de carga viejo.
 *
 *  Devuelve el viaje que esta en camino, o null si no hay.
 */
async function choferYaEnOtroViaje(tripId: number): Promise<any | null> {
    const t = await prisma.trip.findUnique({
        where: { id: tripId },
        select: { id: true, date: true, driver: true, linkedRoute: { select: { driverId: true } } }
    });
    if (!t?.date) return null;

    const norm = (v: any) => String(v ?? '').trim().toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const nombre = norm(t.driver);
    const driverId = (t as any).linkedRoute?.driverId || null;
    if (!nombre && !driverId) return null;

    const dia = new Date(t.date);
    const desde = new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate(), 0, 0, 0));
    const hasta = new Date(Date.UTC(dia.getUTCFullYear(), dia.getUTCMonth(), dia.getUTCDate(), 23, 59, 59));

    const abiertas = await prisma.route.findMany({
        where: {
            tripId: { not: tripId },
            actualStartTime: { not: null },
            actualEndTime: null,
            date: { gte: desde, lte: hasta }
        },
        select: {
            tripId: true, driverId: true, actualStartTime: true,
            trip: { select: { id: true, driver: true, reparto: true } }
        }
    });

    for (const r of abiertas as any[]) {
        const mismoPorId = driverId && r.driverId && r.driverId === driverId;
        const mismoPorNombre = nombre && norm(r.trip?.driver) === nombre;
        if (mismoPorId || mismoPorNombre) {
            return {
                tripId: r.tripId,
                reparto: r.trip?.reparto || null,
                chofer: r.trip?.driver || null,
                desde: r.actualStartTime
            };
        }
    }
    return null;
}

/** El texto del aviso, uno solo para las dos puertas. */
function avisoChoferOcupado(otro: any): string {
    const hora = otro?.desde
        ? new Date(otro.desde).toLocaleTimeString('es-AR',
            { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' })
        : null;
    return `${otro?.chofer || 'Ese chofer'} ya está en el viaje #${otro?.tripId}`
        + (otro?.reparto ? ` (${otro.reparto})` : '')
        + (hora ? `, que arrancó ${hora} y sigue abierto` : ', que sigue abierto')
        + '. Cerralo antes de arrancar este.';
}

/** Inicio / fin de recorrido real (app chofer). Valida que el chofer sea el asignado a la ruta. */
app.patch('/api/v1/routes/:id/recorrido', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        const { driverId, action, at } = req.body || {};
        if (!Number.isFinite(routeId) || !driverId || (action !== 'start' && action !== 'end')) {
            return res.status(400).json({ error: 'Se requiere driverId y action: start | end' });
        }
        const route = await prisma.route.findUnique({ where: { id: routeId } });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });
        if (route.driverId !== String(driverId)) {
            return res.status(403).json({ error: 'Esta ruta no está asignada a tu usuario' });
        }
        const serverNow = new Date();
        // `at` = hora real del fichaje en el celular. Existe para la cola offline:
        // si el chofer ficha entrada a las 06:40 sin señal y la app sincroniza a
        // las 09:15, el viaje tiene que quedar iniciado a las 06:40. Se acepta
        // solo dentro de una ventana razonable (relojes de celular desfasados).
        const now = (() => {
            if (!at) return serverNow;
            const d = new Date(at);
            const ms = d.getTime();
            if (!Number.isFinite(ms)) return serverNow;
            const lower = new Date(route.date || serverNow).getTime() - 12 * 3600 * 1000;
            const upper = serverNow.getTime() + 5 * 60 * 1000;
            if (ms < lower || ms > upper) {
                console.warn(`[routes/recorrido] 'at' fuera de rango en ruta ${routeId}: ${at}`);
                return serverNow;
            }
            return d;
        })();
        if (action === 'start') {
            // Si la ruta ya está iniciada o cerrada, devolvemos OK silencioso (no rompemos al chofer)
            if (route.actualStartTime || route.actualEndTime) {
                // Fix retroactivo: puede que la ruta esté iniciada pero el Trip haya
                // quedado en PENDING (bug de sincronización previo a este commit). Si
                // detectamos esa inconsistencia, actualizamos el Trip ahora.
                if (route.tripId) {
                    try {
                        const linkedTrip = await prisma.trip.findUnique({ where: { id: route.tripId }, select: { status: true, startedAt: true } });
                        const yaTermino = linkedTrip
                            && ['COMPLETED', 'RETURNED'].includes(String(linkedTrip.status || '').toUpperCase());
                        if (yaTermino) {
                            // EL VIAJE YA TERMINO: aca solo se completa la hora de
                            // arranque si falta, NUNCA el estado.
                            //
                            // Esto es lo que reabria viajes ya cerrados. Cuando el
                            // chofer no ficha entrada, el viaje cierra sin startedAt;
                            // despues la cola offline reintenta el fichaje, entraba
                            // por aca, y como "no tiene startedAt" lo devolvia a
                            // OUT_OF_PLANT. En la pantalla aparecia como un segundo
                            // viaje abierto del mismo chofer, con el recorrido ya
                            // cerrado y returnTime puesto.
                            if (!linkedTrip!.startedAt && (route.actualStartTime || now)) {
                                await prisma.trip.update({
                                    where: { id: route.tripId },
                                    data: { startedAt: route.actualStartTime || now }
                                });
                                io.emit('trip:updated', { tripId: route.tripId });
                            }
                        } else if (linkedTrip && (linkedTrip.status === 'PENDING' || !linkedTrip.startedAt)) {
                            await prisma.trip.update({
                                where: { id: route.tripId },
                                data: {
                                    status: 'OUT_OF_PLANT',
                                    startedAt: linkedTrip.startedAt || route.actualStartTime || now
                                }
                            });
                            io.emit('trip:updated', { tripId: route.tripId });
                        }
                    } catch (e) { console.warn('[routes/recorrido start] sync trip skip:', e); }
                }
                return res.json(route);
            }
            // Un chofer no puede estar en dos viajes a la vez. Cuando arranca
            // el segundo, el primero termina ahi: "el deposito es el cierre
            // del viaje, no una parada". Antes se frenaba con 409, pero la app
            // lo descartaba sin mostrarlo y el solape quedaba igual (en octubre
            // de 2026, 6 veces con el mismo chofer). Solo el MISMO DIA: un
            // viaje abierto de ayer es un error de carga viejo y lo arregla el
            // operador.
            if (route.tripId) {
                try {
                    const cierre = await cerrarViajeAnteriorDelChofer(prisma, route.tripId, now);
                    for (const c of [cierre.cerrado, ...cierre.otrosCerrados]) {
                        if (!c) continue;
                        await normalizarViajeCerradoPorArranque(c.tripId);
                        io.emit('trip:updated', { tripId: c.tripId, hint: 'cerrado_por_arranque_siguiente' });
                        logAction(req, 'UPDATE', 'trip', c.tripId,
                            `Cerrado ${now.toISOString()} porque el chofer arranco el viaje #${route.tripId}`,
                            { abiertoDesde: c.abiertoDesde }, { actualEndTime: now, status: 'COMPLETED' })
                            .catch(() => {});
                    }
                } catch (e) { console.warn('[routes/recorrido start] cierre del anterior:', e); }
            }
            const updated = await prisma.route.update({
                where: { id: routeId },
                data: { actualStartTime: now, status: 'IN_PROGRESS' }
            });
            // BUG FIX: cuando el chofer ficha entrada desde la app, tambien hay que
            // marcar el Trip como iniciado. Antes solo se actualizaba la Route, y el
            // operador veia el Trip en PENDING en la web — al darle "Iniciar" el server
            // rechazaba con "El recorrido ya fue iniciado" (endpoint /trips/:id/recorrido-operador).
            if (route.tripId) {
                try {
                    await prisma.trip.update({
                        where: { id: route.tripId },
                        data: { status: 'OUT_OF_PLANT', startedAt: now }
                    });
                } catch (e) { console.warn('[routes/recorrido start] trip update skip:', e); }
            }
            // Avisar a Torre de Control que el chofer arrancó
            try {
                io.emit('route:updated', { routeId, type: 'driver_started' });
                if (route.tripId) io.emit('trip:updated', { tripId: route.tripId });
            } catch (_) { /* */ }
            return res.json(updated);
        }
        // ─── action === 'end' (CHOFER ficha salida) ───
        // POLÍTICA: el chofer NO finaliza el viaje fichando salida. El viaje SOLO se
        // cierra cuando el OPERADOR aprieta "Finalizar" desde la web. La fichada del
        // chofer es un registro de evento (para auditoría/historial) pero no afecta
        // status ni actualEndTime de la ruta ni del trip.
        //
        // Esto evita los bugs históricos:
        //   1. Toque accidental "Fichar salida" cerraba la ruta sin querer
        //   2. Última parada completada disparaba auto-finish y la app perdía la vista
        //   3. Reordenamientos o cambios de paradas dejaban estados COMPLETED zombie
        //      que cerraban el viaje
        try {
            io.emit('route:updated', { routeId, type: 'driver_punch_out_attempt' });
            if (route.tripId) {
                io.emit('trip:updated', { tripId: route.tripId, hint: 'driver_punch_out' });
            }
        } catch (_) { /* */ }
        return res.json({
            ...route,
            // Devolvemos info de que la fichada se registró sin cerrar
            __driverPunchOutAt: now.toISOString(),
            __routeStillOpen: true
        });
    } catch (e: any) {
        console.error('PATCH /routes/:id/recorrido:', e);
        return res.status(500).json({ error: e?.message || 'Error al actualizar recorrido' });
    }
});

function localYmdArgentina(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function driverNamesMatchForRoute(tripDriver: string | null | undefined, userFullName: string | null | undefined): boolean {
    const a = String(tripDriver || '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
    const b = String(userFullName || '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
    if (!a || !b) return false;
    return a.includes(b) || b.includes(a) || a === b;
}

/** Igual que en scripts de verificación R1/R4: cruzar nombres plantilla ↔ escuela (Client). */
function normClientNameForMatch(s: string | null | undefined): string {
    return String(s ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
}

function toGoogleDirUrlByCoords(coords: Array<{ latitude: number; longitude: number }>): string {
    const segment = coords.map(c => `${c.latitude},${c.longitude}`).join('/');
    return `https://www.google.com/maps/dir/${segment}`;
}

/** Decodifica polyline encoded de Google Directions / Maps */
function decodeGooglePolyline(encoded: string): Array<{ lat: number; lng: number }> {
    const points: Array<{ lat: number; lng: number }> = [];
    let index = 0;
    let lat = 0;
    let lng = 0;
    while (index < encoded.length) {
        let b: number;
        let shift = 0;
        let result = 0;
        do {
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlat = (result & 1) ? ~(result >> 1) : result >> 1;
        lat += dlat;
        shift = 0;
        result = 0;
        do {
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        const dlng = (result & 1) ? ~(result >> 1) : result >> 1;
        lng += dlng;
        points.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
    return points;
}

const APP_SETTINGS_GOOGLE_SERVER_KEY = 'google_maps_api_key_server';
const APP_SETTINGS_MAPBOX_TOKEN = 'mapbox_access_token';

function getGoogleDirectionsApiKeyFromEnv(): string | null {
    const k =
        process.env.GOOGLE_DIRECTIONS_API_KEY ||
        process.env.GOOGLE_MAPS_API_KEY ||
        process.env.GOOGLE_MAPS_SERVER_KEY ||
        '';
    const t = k.trim();
    return t || null;
}

/** API key para Directions en servidor: .env primero, luego clave guardada desde planificación */
async function resolveGoogleDirectionsApiKey(): Promise<string | null> {
    const fromEnv = getGoogleDirectionsApiKeyFromEnv();
    if (fromEnv) return fromEnv;
    try {
        const row = await prisma.appSettings.findUnique({ where: { key: APP_SETTINGS_GOOGLE_SERVER_KEY } });
        if (!row?.value) return null;
        const parsed = JSON.parse(row.value) as unknown;
        if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
        return null;
    } catch {
        return null;
    }
}

/** Token de Mapbox (Map Matching API). Provider preferido para snap/matching
 *  porque tiene 100k requests/mes gratis (Google cobra $10/1000). */
function getMapboxTokenFromEnv(): string | null {
    const k =
        process.env.MAPBOX_ACCESS_TOKEN ||
        process.env.MAPBOX_TOKEN ||
        '';
    const t = k.trim();
    return t || null;
}

/** El token de Mapbox del servidor.
 *
 *  Primero el que esta guardado en la base, y recien despues la variable de
 *  entorno. El orden estaba al reves y eso tenia el map matching caido: en
 *  Railway habia quedado un MAPBOX_ACCESS_TOKEN viejo que Mapbox ya rechaza
 *  ("Not Authorized - Invalid Token"), y como ganaba sobre el bueno, el
 *  recorrido de los choferes nunca se pegaba a las calles. El de la base es el
 *  mismo que usa el mapa en pantalla, asi que si ese anda, anda todo.
 *  Se prueban las dos claves: la vieja y la que usa el frente. */
async function resolveMapboxAccessToken(): Promise<string | null> {
    for (const clave of [APP_SETTINGS_MAPBOX_TOKEN, 'mapbox_access_token_public']) {
        try {
            const row = await prisma.appSettings.findUnique({ where: { key: clave } });
            if (!row?.value) continue;
            const parsed = JSON.parse(row.value) as unknown;
            if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
        } catch {
            /* sigue con la proxima clave */
        }
    }
    return getMapboxTokenFromEnv();
}

/** Máximo de puntos por solicitud Directions (origin + hasta 23 intermedios + destination) */
const DIRECTIONS_MAX_POINTS_PER_SEGMENT = 25;

function chunkCoordsForDirections(
    coords: Array<{ lat: number; lng: number }>
): Array<Array<{ lat: number; lng: number }>> {
    if (coords.length <= 1) return coords.length === 1 ? [] : [];
    const chunks: Array<Array<{ lat: number; lng: number }>> = [];
    let i = 0;
    while (i < coords.length) {
        const end = Math.min(i + DIRECTIONS_MAX_POINTS_PER_SEGMENT - 1, coords.length - 1);
        chunks.push(coords.slice(i, end + 1));
        if (end >= coords.length - 1) break;
        i = end;
    }
    return chunks;
}

function mergePolylineParts(
    parts: Array<Array<{ lat: number; lng: number }>>
): Array<{ lat: number; lng: number }> {
    const out: Array<{ lat: number; lng: number }> = [];
    const eps = 1e-6;
    for (const part of parts) {
        for (const p of part) {
            if (
                out.length > 0 &&
                Math.abs(out[out.length - 1].lat - p.lat) < eps &&
                Math.abs(out[out.length - 1].lng - p.lng) < eps
            ) {
                continue;
            }
            out.push(p);
        }
    }
    return out;
}

/** Une polilíneas de cada paso del trayecto (respeta orden origen → waypoints → destino) */
function polylineFromDirectionsRoute(route: any): Array<{ lat: number; lng: number }> {
    const out: Array<{ lat: number; lng: number }> = [];
    const eps = 1e-5;
    const legs = route?.legs || [];
    for (const leg of legs) {
        for (const step of leg?.steps || []) {
            const enc = step?.polyline?.points;
            if (!enc) continue;
            const pts = decodeGooglePolyline(enc);
            for (const p of pts) {
                if (
                    out.length > 0 &&
                    Math.abs(out[out.length - 1].lat - p.lat) < eps &&
                    Math.abs(out[out.length - 1].lng - p.lng) < eps
                ) {
                    continue;
                }
                out.push(p);
            }
        }
    }
    return out;
}

async function fetchDirectionsSegmentPolyline(
    chunk: Array<{ lat: number; lng: number }>,
    apiKey: string
): Promise<Array<{ lat: number; lng: number }>> {
    if (chunk.length < 2) return [];
    const origin = `${chunk[0].lat},${chunk[0].lng}`;
    const dest = `${chunk[chunk.length - 1].lat},${chunk[chunk.length - 1].lng}`;
    let url =
        'https://maps.googleapis.com/maps/api/directions/json?' +
        `origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(dest)}` +
        '&alternatives=false' +
        `&key=${encodeURIComponent(apiKey)}`;
    if (chunk.length > 2) {
        const wps = chunk
            .slice(1, -1)
            .map((p) => `${p.lat},${p.lng}`)
            .join('|');
        url += `&waypoints=${encodeURIComponent(wps)}`;
    }
    // B11: timeout 8s para no colgar el server si Google Directions tarda
    const res = await fetchWithTimeout(url, {}, 8000).catch(() => null);
    if (!res) {
        console.warn('[directions] timeout');
        return chunk.map((c) => ({ lat: c.lat, lng: c.lng }));
    }
    const data: any = await res.json().catch(() => ({}));
    const route0 = data?.routes?.[0];
    if (data.status === 'OK' && route0) {
        const detailed = polylineFromDirectionsRoute(route0);
        if (detailed.length >= 2) return detailed;
        const enc = route0.overview_polyline?.points;
        if (enc) return decodeGooglePolyline(enc);
    }
    console.warn('[directions] segment fallback (straight line):', data.status, data.error_message || '');
    return chunk.map((c) => ({ lat: c.lat, lng: c.lng }));
}

const routeGeometryCache = new Map<string, { expires: number; body: unknown }>();
const ROUTE_GEOMETRY_TTL_MS = 10 * 60 * 1000;
const ROUTE_GEOMETRY_CACHE_MAX = 500; // tope duro: si supera, purga lo expirado o LRU

/** B11 fix: wrapper de fetch con timeout (default 8s). Antes los fetch a Google/OSRM/Mapbox/Expo
 *  no tenían AbortController, asi que si la API externa colgaba se mantenían pending para siempre,
 *  acumulando sockets hasta exhaust del event loop del servidor. */
async function fetchWithTimeout(url: string, init: any = {}, timeoutMs = 8000): Promise<Response> {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: ctrl.signal });
    } finally {
        clearTimeout(tid);
    }
}

// B10 fix: limpieza periódica del cache cada 5 min. Antes solo se chequeaba al leer,
// y entradas que nunca se volvían a pedir quedaban en memoria para siempre →
// fuga progresiva en server long-running con muchas rutas distintas.
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of routeGeometryCache) {
        if (v.expires <= now) routeGeometryCache.delete(k);
    }
    // Si tras la purga sigue por encima del tope, eliminamos las primeras (más viejas en orden de inserción)
    if (routeGeometryCache.size > ROUTE_GEOMETRY_CACHE_MAX) {
        const excess = routeGeometryCache.size - ROUTE_GEOMETRY_CACHE_MAX;
        let i = 0;
        for (const k of routeGeometryCache.keys()) {
            if (i++ >= excess) break;
            routeGeometryCache.delete(k);
        }
    }
    // Lo mismo para snap-cache (exacto + grilla espacial)
    if (typeof _snapCache !== 'undefined') {
        for (const [k, v] of _snapCache) {
            if (v.expires <= now) _snapCache.delete(k);
        }
    }
    if (typeof _snapGridCache !== 'undefined') {
        for (const [k, v] of _snapGridCache) {
            if (v.expires <= now) _snapGridCache.delete(k);
        }
    }
}, 5 * 60 * 1000);

// Bug fix: este cron borraba DeviceLocations >30d cada 1h, pero más abajo `cleanupOldData`
// también borra DeviceLocations >30d cada 24h. Dos jobs paralelos hacían el mismo delete.
// Eliminamos el duplicado — el cleanup unificado (cleanupOldData) cubre GPS + AuditLog + Alerts.
// Se mantiene la constante por si se referencia en otros lugares.
const DEVICE_LOCATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Incluye coords y sequence para invalidar caché si cambia el cliente o el orden (sin depender de PATCH explícitos) */
function routeGeometryCacheKey(routeId: number, validStops: Array<{ id: number; sequence: number; client: { latitude: unknown; longitude: unknown } }>): string {
    const sig = validStops
        .map((s) => {
            const lat = Number(s.client?.latitude);
            const lng = Number(s.client?.longitude);
            const lr = (n: number) => (Number.isFinite(n) ? n.toFixed(5) : 'x');
            return `${s.id}:${s.sequence}:${lr(lat)}:${lr(lng)}`;
        })
        .join('|');
    return `${routeId}:${sig}`;
}

/** Distancia aproximada punto–segmento en metros (proyección local, válida para distancias cortas) */
function distancePointToSegmentMeters(
    px: number,
    py: number,
    ax: number,
    ay: number,
    bx: number,
    by: number
): number {
    const latMid = (ax + bx + px) / 3;
    const kLat = 111320;
    const kLng = 111320 * Math.cos((latMid * Math.PI) / 180);
    const x = px * kLat;
    const y = py * kLng;
    const x1 = ax * kLat;
    const y1 = ay * kLng;
    const x2 = bx * kLat;
    const y2 = by * kLng;
    const vx = x2 - x1;
    const vy = y2 - y1;
    const wx = x - x1;
    const wy = y - y1;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-6) return Math.hypot(x - x1, y - y1);
    let t = (wx * vx + wy * vy) / len2;
    t = Math.max(0, Math.min(1, t));
    const projX = x1 + t * vx;
    const projY = y1 + t * vy;
    return Math.hypot(x - projX, y - projY);
}

function minDistanceToPolylineMeters(
    lat: number,
    lng: number,
    poly: Array<{ lat: number; lng: number }>
): number | null {
    if (!poly || poly.length < 2) return null;
    let min = Infinity;
    for (let i = 0; i < poly.length - 1; i++) {
        const d = distancePointToSegmentMeters(lat, lng, poly[i].lat, poly[i].lng, poly[i + 1].lat, poly[i + 1].lng);
        if (d < min) min = d;
    }
    return Number.isFinite(min) ? min : null;
}

/** Polilínea planificada (misma lógica / caché que GET geometry) para calcular desvío */
async function getRoutePolylinePointsCachedOrBuild(routeId: number): Promise<Array<{ lat: number; lng: number }> | null> {
    const apiKey = await resolveGoogleDirectionsApiKey();
    const route = await prisma.route.findUnique({
        where: { id: routeId },
        include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } } }
    });
    if (!route) return null;
    const validStops = (route.stops || [])
        .filter((s: any) => s?.client?.latitude != null && s?.client?.longitude != null)
        .sort((a: any, b: any) => Number(a.sequence) - Number(b.sequence));
    if (validStops.length < 2) return null;
    const coords = validStops.map((s: any) => ({
        lat: Number(s.client.latitude),
        lng: Number(s.client.longitude)
    }));
    const cacheKey = routeGeometryCacheKey(routeId, validStops as any);
    const now = Date.now();
    const cached = routeGeometryCache.get(cacheKey);
    if (cached && cached.expires > now) {
        const body = cached.body as { points?: Array<{ lat: number; lng: number }> };
        if (Array.isArray(body?.points) && body.points.length >= 2) return body.points;
    }
    if (!apiKey) return null;
    const chunks = chunkCoordsForDirections(coords);
    const segmentPolylines: Array<Array<{ lat: number; lng: number }>> = [];
    for (const chunk of chunks) {
        segmentPolylines.push(await fetchDirectionsSegmentPolyline(chunk, apiKey));
    }
    const points = mergePolylineParts(segmentPolylines);
    const stopsMeta = validStops.map((s: any) => ({
        sequence: Number(s.sequence),
        stopId: s.id,
        name: (s.client?.name || `Parada ${s.sequence}`).toString(),
        lat: Number(s.client.latitude),
        lng: Number(s.client.longitude)
    }));
    const payload = {
        routeId: route.id,
        points,
        segments: chunks.length,
        stopCount: validStops.length,
        stops: stopsMeta
    };
    routeGeometryCache.set(cacheKey, { expires: now + ROUTE_GEOMETRY_TTL_MS, body: payload });
    return points;
}

app.get('/api/v1/routes/:id/google-links', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID de ruta inválido' });

        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } } }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });

        const validStops = (route.stops || []).filter((s: any) =>
            s?.client?.latitude != null && s?.client?.longitude != null
        );
        const allCoords = validStops.map((s: any) => ({
            stopId: s.id,
            sequence: s.sequence,
            clientName: s.client?.name || `Parada ${s.sequence}`,
            latitude: Number(s.client.latitude),
            longitude: Number(s.client.longitude),
            status: s.status
        }));

        const pendingNext = allCoords.find((s: any) => s.status === 'PENDING' || s.status === 'ARRIVED');
        const nextStopLink = pendingNext
            ? `https://www.google.com/maps/dir/?api=1&destination=${pendingNext.latitude},${pendingNext.longitude}&travelmode=driving`
            : null;

        // Tramos de 9 puntos para evitar límites/errores en Google Maps para secuencias largas
        const maxPerBatch = 9;
        const batches: any[] = [];
        for (let i = 0; i < allCoords.length; i += maxPerBatch) {
            const chunk = allCoords.slice(i, i + maxPerBatch);
            batches.push({
                index: Math.floor(i / maxPerBatch) + 1,
                fromSequence: chunk[0]?.sequence ?? null,
                toSequence: chunk[chunk.length - 1]?.sequence ?? null,
                stops: chunk.map((c: any) => ({
                    stopId: c.stopId,
                    sequence: c.sequence,
                    clientName: c.clientName,
                    latitude: c.latitude,
                    longitude: c.longitude
                })),
                googleMapsUrl: toGoogleDirUrlByCoords(chunk)
            });
        }

        res.json({
            routeId: route.id,
            totalStops: route.stops.length,
            stopsWithCoords: allCoords.length,
            nextStopLink,
            batches
        });
    } catch (e: any) {
        console.error('GET /routes/:id/google-links:', e);
        res.status(500).json({ error: e?.message || 'Error generando links de Google Maps' });
    }
});

/** Geometría por calles (Google Directions) para dibujar en Torre de Control; tramos de hasta 25 puntos */
app.get('/api/v1/routes/:id/geometry', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID de ruta inválido' });

        const apiKey = await resolveGoogleDirectionsApiKey();
        if (!apiKey) {
            return res.status(503).json({
                error: 'Falta API key en el servidor',
                hint:
                    'Pulsá «Config Google Maps» en Torre de Control y guardá la key (se guarda en el servidor), o definí GOOGLE_DIRECTIONS_API_KEY / GOOGLE_MAPS_API_KEY en server/.env. Habilitá Directions API.'
            });
        }

        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } } }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });

        const validStops = (route.stops || [])
            .filter((s: any) => s?.client?.latitude != null && s?.client?.longitude != null)
            .sort((a: any, b: any) => Number(a.sequence) - Number(b.sequence));
        if (validStops.length < 2) {
            return res.json({
                routeId: route.id,
                points: [],
                segments: 0,
                stops: [],
                message: 'Se necesitan al menos 2 paradas con coordenadas para trazar la ruta'
            });
        }

        const coords = validStops.map((s: any) => ({
            lat: Number(s.client.latitude),
            lng: Number(s.client.longitude)
        }));
        const stopsMeta = validStops.map((s: any) => ({
            sequence: Number(s.sequence),
            stopId: s.id,
            name: (s.client?.name || `Parada ${s.sequence}`).toString(),
            lat: Number(s.client.latitude),
            lng: Number(s.client.longitude)
        }));
        const cacheKey = routeGeometryCacheKey(routeId, validStops as any);
        const now = Date.now();
        const cached = routeGeometryCache.get(cacheKey);
        if (cached && cached.expires > now) {
            return res.json(cached.body);
        }

        const chunks = chunkCoordsForDirections(coords);
        const segmentPolylines: Array<Array<{ lat: number; lng: number }>> = [];
        for (const chunk of chunks) {
            segmentPolylines.push(await fetchDirectionsSegmentPolyline(chunk, apiKey));
        }
        const points = mergePolylineParts(segmentPolylines);

        const payload = {
            routeId: route.id,
            points,
            segments: chunks.length,
            stopCount: validStops.length,
            stops: stopsMeta
        };
        routeGeometryCache.set(cacheKey, { expires: now + ROUTE_GEOMETRY_TTL_MS, body: payload });
        res.json(payload);
    } catch (e: any) {
        console.error('GET /routes/:id/geometry:', e);
        res.status(500).json({ error: e?.message || 'Error calculando geometría de ruta' });
    }
});

function stripDirectionsHtml(html: string): string {
    return String(html || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Pasos de navegación (Google Directions) desde la posición del chofer hasta la próxima parada PENDING */
app.get('/api/v1/routes/:id/navigation-to-next', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        const lat = Number(req.query.lat);
        const lng = Number(req.query.lng);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID de ruta inválido' });
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            return res.status(400).json({ error: 'Query lat y lng requeridos (ubicación actual)' });
        }
        const apiKey = await resolveGoogleDirectionsApiKey();
        if (!apiKey) {
            return res.status(503).json({
                error: 'Falta API key de Directions en el servidor',
                hint: 'Configurá Google Maps / Directions en el servidor (misma key que geometría).'
            });
        }
        const route = await prisma.route.findUnique({
            where: { id: routeId },
            include: { stops: { orderBy: { sequence: 'asc' }, include: { client: true } } }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });
        const sorted = [...(route.stops || [])].sort((a: any, b: any) => Number(a.sequence) - Number(b.sequence));
        const pending = sorted.find(
            (s: any) =>
                s.status === 'PENDING' && s.client?.latitude != null && s.client?.longitude != null
        );
        if (!pending) {
            return res.json({
                done: true,
                message: 'No hay paradas pendientes con coordenadas',
                steps: [],
                targetStop: null
            });
        }
        const destLat = Number(pending.client.latitude);
        const destLng = Number(pending.client.longitude);
        const url =
            'https://maps.googleapis.com/maps/api/directions/json?' +
            `origin=${encodeURIComponent(`${lat},${lng}`)}` +
            `&destination=${encodeURIComponent(`${destLat},${destLng}`)}` +
            '&mode=driving&language=es&alternatives=false' +
            `&key=${encodeURIComponent(apiKey)}`;
        // B11: timeout 8s — si Google no responde, devolvemos error en vez de colgar
        const dres = await fetchWithTimeout(url, {}, 8000);
        const data: any = await dres.json();
        if (data.status !== 'OK' || !data.routes?.[0]?.legs?.[0]) {
            return res.status(502).json({
                error: 'No se pudieron calcular indicaciones',
                detail: data.status,
                targetStop: {
                    sequence: pending.sequence,
                    name: (pending.client?.name || `Parada ${pending.sequence}`).toString(),
                    lat: destLat,
                    lng: destLng
                },
                steps: []
            });
        }
        const leg = data.routes[0].legs[0];
        const steps = (leg.steps || []).map((st: any) => ({
            instruction: stripDirectionsHtml(st.html_instructions || ''),
            distanceText: st.distance?.text || '',
            distanceMeters: st.distance?.value ?? null,
            durationText: st.duration?.text || '',
            maneuver: st.maneuver || null
        }));
        const overviewPolyline = data.routes[0].overview_polyline?.points || null;
        res.json({
            done: false,
            targetStop: {
                sequence: pending.sequence,
                name: (pending.client?.name || `Parada ${pending.sequence}`).toString(),
                lat: destLat,
                lng: destLng
            },
            summary:
                leg.distance?.text && leg.duration?.text
                    ? `${leg.distance.text} · ${leg.duration.text}`
                    : null,
            steps,
            overviewPolyline
        });
    } catch (e: any) {
        console.error('GET /routes/:id/navigation-to-next:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ═══════════════════════════════════════════════════════════════════════════
// PARADA DE RETORNO A BASE ("Real de Catorce")
// ═══════════════════════════════════════════════════════════════════════════
// El viaje empieza y termina en el deposito. Cuando el chofer marca finalizada
// esa ultima parada, el viaje se cierra solo con ESA hora — no con la hora en
// que el operador se acuerda de cerrarlo desde la web.
//
// Hasta ahora la nocion de "base" vivia solo en el frontend comparando el
// string 'REAL 14'. Ahora es un flag real en la parada (Stop.isReturnToBase),
// y el nombre solo se usa para detectarla y marcarla.

const BASE_STOP_COORDS = {
    name: 'Real de Catorce',
    address: 'Ombú 1269, Burzaco, Almirante Brown',
    latitude: -34.8353338,
    longitude: -58.4233261,
    zone: 'Almirante Brown',
    barrio: 'BURZACO',
};

/** Normaliza para comparar nombres: sin tildes, mayusculas, sin espacios extra. */
function normalizeName(s: string): string {
    return String(s || '')
        .normalize('NFD').replace(/\p{Diacritic}/gu, '')
        .toUpperCase().replace(/\s+/g, ' ').trim();
}

/** true si el nombre del cliente corresponde al deposito / base.
 *  Cubre las variantes historicas: 'REAL 14', 'REAL14', 'REAL DE CATORCE',
 *  'DEPOSITO', 'DEPOSITO PRINCIPAL' (mismo criterio que DEPOT_NAMES en
 *  scripts/import-clientes-from-excel.ts). */
function isBaseStopName(name: string | null | undefined): boolean {
    const n = normalizeName(name || '');
    if (!n) return false;
    // 'R14' anclado a la cadena COMPLETA a proposito: asi se llama el deposito
    // en las plantillas viejas. Sin esto, a las rutas que YA terminaban en el
    // deposito se les agregaba una SEGUNDA parada de deposito, y el chofer se
    // quedaba con dos paradas finales que nadie le dijo que tenia que marcar.
    if (/^R\.?\s*14$/.test(n)) return true;
    return /^(REAL\s*(DE\s*)?(14|CATORCE))\b/.test(n) || /^DEPOSITO\b/.test(n) || n === 'DEPOT';
}

/** Devuelve el Client del deposito, creandolo si no existe.
 *  (Recicla el bloque del endpoint admin add-real14, hoy desactivado.) */
let _baseClientCache: { id: string; name: string } | null = null;
async function ensureBaseClient(tenantId: string): Promise<{ id: string; name: string } | null> {
    if (_baseClientCache) return _baseClientCache;
    try {
        // Buscamos por cualquiera de las variantes de nombre, no solo la exacta.
        const candidates = await prisma.client.findMany({
            where: { tenantId },
            select: { id: true, name: true }
        });
        const found = candidates.find((c) => isBaseStopName(c.name));
        if (found) { _baseClientCache = found; return found; }
        const created = await prisma.client.create({
            data: { tenantId, ...BASE_STOP_COORDS, serviceTime: 15, priority: 0 },
            select: { id: true, name: true }
        });
        console.log(`[base-stop] Cliente deposito creado: ${created.id}`);
        _baseClientCache = created;
        return created;
    } catch (e: any) {
        console.warn('[base-stop] No se pudo resolver el cliente deposito:', e?.message || e);
        return null;
    }
}

/** Cierra ruta + viaje usando la hora en que el chofer marco la parada de base.
 *  Se llama desde PATCH /stops/:id. Devuelve true si cerro algo.
 *
 *  Reemplaza al viejo AUTO_FINISH_ROUTE_ON_LAST_STOP, que se desactivo porque
 *  cerraba viajes de casualidad cuando TODAS las paradas quedaban en estado
 *  final (sync offline, reemplazo de paradas). La condicion de aca es mucho
 *  mas angosta: SOLO la parada marcada como base, y SOLO si la ruta esta
 *  abierta. */
async function tryCloseRouteIfComplete(routeId: number): Promise<boolean> {
    const route = await prisma.route.findUnique({
        where: { id: routeId },
        select: { id: true, tripId: true, date: true, actualStartTime: true, actualEndTime: true }
    });
    if (!route || route.actualEndTime) return false;

    const stops = await prisma.stop.findMany({
        where: { routeId },
        orderBy: { sequence: 'asc' },
        select: {
            id: true, status: true, sequence: true, isReturnToBase: true,
            actualArrival: true, actualDeparture: true,
            client: { select: { name: true } }
        }
    });
    if (stops.length === 0) return false;

    // Si queda alguna sin resolver (PENDING / ARRIVED / RETRY) NO cerramos: el
    // chofer que pospuso una entrega tiene que decir que paso con ella.
    const sinResolver = stops.filter((s) => {
        const st = String(s.status || '').toUpperCase();
        return st !== 'COMPLETED' && st !== 'UNDELIVERABLE';
    });
    if (sinResolver.length > 0) return false;

    // La hora de cierre es la de la vuelta al deposito: NO la del server ni la
    // de la ultima parada que se resolvio. El chofer volvio cuando marco la base.
    const base = stops.find((s) => s.isReturnToBase)
        || [...stops].reverse().find((s) => isBaseStopName(s.client?.name));
    if (!base) return false; // sin parada de base, el cierre lo sigue haciendo el operador

    const now = new Date();
    let closeAt: Date = base.actualDeparture || base.actualArrival || now;

    // Inferir el inicio si el chofer nunca pudo fichar entrada (sin senal).
    let startAt: Date | null = route.actualStartTime || null;
    if (!startAt) {
        const ms: number[] = [];
        for (const s of stops) {
            if (s.actualArrival) ms.push(new Date(s.actualArrival).getTime());
            if (s.actualDeparture) ms.push(new Date(s.actualDeparture).getTime());
        }
        startAt = ms.length ? new Date(Math.min(...ms)) : closeAt;
    }

    // Clamp de cordura contra relojes de celular desfasados.
    const lowerBound = new Date(new Date(route.date || closeAt).getTime() - 12 * 3600 * 1000);
    const upperBound = new Date(now.getTime() + 5 * 60 * 1000);
    const closeMs = closeAt.getTime();
    if (
        !Number.isFinite(closeMs) ||
        closeMs < lowerBound.getTime() ||
        closeMs > upperBound.getTime() ||
        (startAt && closeMs <= startAt.getTime())
    ) {
        console.warn('[base-stop] Hora fuera de rango en ruta ' + route.id + ' - se usa la hora del servidor');
        closeAt = now;
    }

    // Los dos en la MISMA transaccion. Antes la ruta se cerraba y el viaje iba
    // aparte con un .catch que solo escribia en el log: si ese update fallaba,
    // la ruta quedaba cerrada y el viaje abierto para siempre, sin que nadie se
    // enterara. En la pantalla se ve como "el chofer tiene dos viajes abiertos".
    await prisma.$transaction(async (tx) => {
        await tx.route.update({
            where: { id: route.id },
            data: { actualStartTime: startAt, actualEndTime: closeAt, status: 'COMPLETED' }
        });
        if (route.tripId) {
            await tx.trip.update({
                where: { id: route.tripId },
                data: {
                    status: 'COMPLETED',
                    completedAt: closeAt,
                    // returnTime lo levanta el Motor de Costos para las horas del mes.
                    returnTime: closeAt
                }
            });
        }
    });
    await prisma.deviceLocation.updateMany({
        where: { routeId: route.id, isActive: true },
        data: { isActive: false }
    }).catch(() => {});

    // Protocolo de cierre: la ruta ya quedo COMPLETED en la transaccion de
    // arriba; esto ordena las paradas por hora, cierra las que tienen las dos
    // horas y ajusta la ventana. Si falla, el viaje queda cerrado igual.
    await normalizarViajeAlCerrar(prisma, route.id).catch((e: any) =>
        console.warn('[cierre] no se pudo normalizar la ruta ' + route.id + ':', e?.message || e));

    console.log('[base-stop] Ruta ' + route.id + ' cerrada (' + closeAt.toISOString() + ')');
    io.emit('route:updated', { routeId: route.id, type: 'closed_at_base' });
    if (route.tripId) io.emit('trip:updated', { tripId: route.tripId });
    return true;
}


/** Reparacion: cierra los viajes que quedaron colgados con TODO marcado.
 *  Nace del bug del 18-ago (el cierre solo se intentaba al marcar el deposito,
 *  asi que si el chofer resolvia una parada DESPUES, el viaje quedaba abierto).
 *  Queda como herramienta: sirve para cualquier ruta que quedo trabada.
 *
 *  POST /api/admin/close-stuck-routes  { key, date?: 'YYYY-MM-DD', dryRun? } */
/** Backfill: agrega la parada de retorno a las rutas que se crearon ANTES de
 *  que existiera el flag. Sin esto, los viajes ya cargados nunca se cierran
 *  solos — que era el 100% de los viajes el dia que salio la feature.
 *
 *  POST /api/admin/backfill-base-stops  { key, from?: 'YYYY-MM-DD', dryRun? }
 *  Por defecto arranca desde HOY: no tocamos historia ya cerrada. */
app.post('/api/admin/backfill-base-stops', async (req: any, res: any) => {
    const { key, from, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        // Por defecto HOY en Buenos Aires (no el "hoy" UTC del server, que a
        // partir de las 21:00 de Argentina ya es el dia siguiente y se saltearia
        // justamente los viajes del dia en curso).
        const fromYmd = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? String(from) : buenosAiresYmd();
        const { start: startOfDay } = utcDayRange(fromYmd);
        if (isNaN(startOfDay.getTime())) return res.status(400).json({ error: 'from inválido (YYYY-MM-DD)' });

        const tenant = await prisma.tenant.findFirst({ select: { id: true } });
        if (!tenant) return res.status(500).json({ error: 'No hay tenant' });
        const baseClient = await ensureBaseClient(tenant.id);
        if (!baseClient) return res.status(500).json({ error: 'No se pudo resolver el cliente depósito' });

        const routes = await prisma.route.findMany({
            where: { date: { gte: startOfDay }, actualEndTime: null },
            select: {
                id: true,
                stops: {
                    orderBy: { sequence: 'asc' },
                    select: { id: true, sequence: true, isReturnToBase: true, client: { select: { name: true } } }
                }
            },
            orderBy: { id: 'asc' }
        });

        // Diagnostico: que cliente quedo como deposito y si la parada marcada
        // es realmente la ULTIMA. isBaseStopName tambien matchea 'DEPOSITO...',
        // asi que conviene poder confirmar que no agarro un cliente equivocado
        // — se replicaria en todas las rutas nuevas sin que nadie lo note.
        const baseFull = await prisma.client.findUnique({
            where: { id: baseClient.id },
            select: { id: true, name: true, address: true, latitude: true, longitude: true }
        });
        const result = {
            clienteBase: baseFull,
            malUbicadas: [] as any[],
            revisadas: routes.length, yaTenian: 0, marcadas: 0, creadas: 0, sinParadas: 0, detalle: [] as any[]
        };
        for (const r of routes) {
            const stops = r.stops;
            if (stops.length === 0) { result.sinParadas++; continue; }
            if (stops.some((s) => s.isReturnToBase)) {
                result.yaTenian++;
                // Chequeo de sanidad: la parada de base tiene que ser la ultima
                // y apuntar al deposito. Si no, el viaje se cerraria antes de
                // tiempo o no cerraria nunca.
                const flagged = stops.filter((s) => s.isReturnToBase);
                const ultima = stops[stops.length - 1];
                if (flagged.length > 1 || flagged[0].id !== ultima.id || !isBaseStopName(flagged[0].client?.name)) {
                    result.malUbicadas.push({
                        routeId: r.id,
                        marcadas: flagged.length,
                        nombre: flagged[0].client?.name ?? null,
                        esUltima: flagged[0].id === ultima.id
                    });
                }
                continue;
            }
            const last = stops[stops.length - 1];
            if (isBaseStopName(last.client?.name)) {
                // Ya termina en el deposito: solo falta el flag.
                if (!dryRun) {
                    await prisma.stop.update({ where: { id: last.id }, data: { isReturnToBase: true } });
                }
                result.marcadas++;
                result.detalle.push({ routeId: r.id, accion: 'flag', stopId: last.id });
            } else {
                if (!dryRun) {
                    await prisma.stop.create({
                        data: {
                            routeId: r.id,
                            clientId: baseClient.id,
                            sequence: last.sequence + 1,
                            status: 'PENDING',
                            isReturnToBase: true
                        }
                    });
                }
                result.creadas++;
                result.detalle.push({ routeId: r.id, accion: 'crear', sequence: last.sequence + 1 });
            }
        }
        if (!dryRun && (result.marcadas + result.creadas) > 0) {
            io.emit('route:updated', { type: 'base_stop_backfill' });
        }
        console.log(`[backfill-base-stops] ${dryRun ? '(DRY RUN) ' : ''}`, JSON.stringify({ ...result, detalle: undefined }));
        res.json({ dryRun: !!dryRun, desde: fromYmd, ...result });
    } catch (e: any) {
        console.error('backfill-base-stops:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cierra los VIAJES que quedaron abiertos aunque su recorrido ya termino.
 *
 *  close-stuck-routes mira las rutas sin hora de fin; esto mira al reves: la
 *  ruta cerro pero el viaje se quedo en OUT_OF_PLANT. Pasaba cuando el update
 *  del viaje fallaba y el error solo iba al log. En la pantalla se ve como que
 *  el chofer tiene dos viajes abiertos al mismo tiempo.
 *
 *  POST /api/admin/cerrar-viajes-colgados { key, desde?, hasta?, dryRun? } */
app.post('/api/admin/cerrar-viajes-colgados', async (req: any, res: any) => {
    const { key, desde, hasta, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const d1 = ymd(desde), d2 = ymd(hasta);
        const where: any = {
            actualEndTime: { not: null },
            trip: { is: { status: { not: 'COMPLETED' } } }
        };
        if (d1 && d2) where.date = { gte: utcDayRange(d1).start, lte: utcDayRange(d2).end };

        const rutas = await prisma.route.findMany({
            where,
            select: {
                id: true, tripId: true, actualEndTime: true, actualStartTime: true,
                trip: { select: { id: true, date: true, reparto: true, driver: true, status: true, returnTime: true } }
            },
            orderBy: { id: 'asc' }
        });

        const detalle = rutas.map((r) => ({
            tripId: r.tripId,
            routeId: r.id,
            fecha: r.trip?.date ? new Date(r.trip.date).toISOString().slice(0, 10) : null,
            reparto: r.trip?.reparto || null,
            chofer: r.trip?.driver || null,
            estadoViaje: r.trip?.status || null,
            rutaCerradaA: r.actualEndTime ? new Date(r.actualEndTime).toISOString() : null,
            yaTeniaReturnTime: !!r.trip?.returnTime
        }));

        // Cerrar el viaje y dejarle las paradas abiertas es la mitad del arreglo:
        // la hoja de ruta y los reportes miran el estado de cada parada. Se
        // cierran SOLO las que tienen llegada y salida cargadas; una parada sin
        // horario es una que no se visito, y marcarla entregada seria mentir.
        //
        // Esto NO se limita a los viajes que cierra esta pasada: hay paradas
        // abiertas en viajes que ya figuran cerrados, porque los cerro otro
        // camino que no las toco. El estado de una parada no depende del estado
        // del viaje, sino de que el recorrido haya terminado y ella tenga hora.
        const dondeParadas: any = {
            status: { notIn: ['COMPLETED', 'UNDELIVERABLE'] },
            actualArrival: { not: null },
            actualDeparture: { not: null },
            route: { is: { actualEndTime: { not: null } } }
        };
        if (d1 && d2) dondeParadas.route.is.date = { gte: utcDayRange(d1).start, lte: utcDayRange(d2).end };
        const paradasAbiertas = await prisma.stop.findMany({
            where: dondeParadas,
            select: { id: true, routeId: true }
        });

        if (!dryRun) {
            for (const r of rutas) {
                if (!r.tripId || !r.actualEndTime) continue;
                await prisma.trip.update({
                    where: { id: r.tripId },
                    data: {
                        status: 'COMPLETED',
                        completedAt: r.actualEndTime,
                        // Sin returnTime el Motor de Costos le pone las horas por defecto
                        returnTime: r.actualEndTime
                    }
                }).catch((e: any) => console.warn('[colgados] trip ' + r.tripId + ':', e?.message || e));
                io.emit('trip:updated', { tripId: r.tripId, hint: 'cerrado_por_reparacion' });
            }
            if (paradasAbiertas.length) {
                await prisma.stop.updateMany({
                    where: { id: { in: paradasAbiertas.map((p) => p.id) } },
                    data: { status: 'COMPLETED' }
                });
            }
            await logAction(req, 'UPDATE', 'Trip', rutas.map((r) => r.tripId).join(','),
                `${rutas.length} viaje(s) colgados cerrados con la hora de su recorrido`, null,
                { detalle, paradasCerradas: paradasAbiertas.length });
        }
        res.json({ dryRun: !!dryRun, encontrados: rutas.length, paradasQueSeCierran: paradasAbiertas.length, viajes: detalle });
    } catch (e: any) {
        console.error('cerrar-viajes-colgados:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Aplica el protocolo de cierre (paradas en orden de horario, cerradas las que
 *  tienen las dos horas, ventana ajustada) a viajes que YA estan cerrados.
 *  Sirve para los meses anteriores a que existiera el protocolo: el chofer
 *  cerraba las paradas de a saltos y en octubre de 2026 la secuencia estaba
 *  dada vuelta en 413 de 589 viajes. Nunca toca un viaje abierto (lo omite y
 *  lo dice en los avisos).
 *
 *  POST /api/admin/normalizar-viajes { key, ids?: number[], mes?: "2026-10", dryRun? }
 *    ids = ids de VIAJE (Trip). mes = todos los viajes del mes con recorrido.
 *    Devuelve totales, el detalle de lo que cambio por viaje y los avisos que
 *    necesitan un ojo humano (paradas de menos de 2 minutos, solapadas, etc). */
/** El viaje que se cierra solo porque el chofer arranco el siguiente tambien
 *  pasa por el protocolo de cierre. Antes no: quedaba con el arranque tarde
 *  y paradas antes del inicio (9853, 2/11/2026). Nunca rompe el arranque. */
async function normalizarViajeCerradoPorArranque(tripId: number): Promise<void> {
    try {
        const r = await prisma.route.findFirst({ where: { tripId }, select: { id: true } });
        if (r) await normalizarViajeAlCerrar(prisma, r.id);
    } catch (e: any) {
        console.warn('[cierre] no se pudo normalizar el viaje ' + tripId + ':', e?.message || e);
    }
}

app.post('/api/admin/normalizar-viajes', async (req: any, res: any) => {
    // mantenerVentana: ordena las paradas pero no toca la ventana (ni las horas
    // del viaje). Para meses viejos con ventanas corregidas a mano.
    const { key, ids, mes, dryRun, mantenerVentana } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        // Solo rutas cerradas: con fin o en COMPLETED. La funcion vuelve a
        // chequearlo, pero no vale la pena leer las abiertas.
        const where: any = { OR: [{ actualEndTime: { not: null } }, { status: 'COMPLETED' }] };
        if (Array.isArray(ids) && ids.length) {
            const tripIds = ids.map(Number).filter(Number.isFinite);
            if (!tripIds.length) return res.status(400).json({ error: '"ids" tiene que ser una lista de ids de viaje' });
            where.tripId = { in: tripIds };
        } else if (/^\d{4}-\d{2}$/.test(String(mes || ''))) {
            const [y, m] = String(mes).split('-').map(Number);
            where.date = { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) };
        } else {
            return res.status(400).json({ error: 'Falta "ids" (ids de viaje) o "mes" (YYYY-MM)' });
        }

        const rutas = await prisma.route.findMany({
            where,
            select: { id: true, tripId: true, date: true },
            orderBy: { id: 'asc' }
        });

        const totales = { viajes: rutas.length, tocados: 0, omitidos: 0, reordenadas: 0, cerradas: 0, ventanas: 0, conAvisos: 0, errores: 0 };
        const cambios: any[] = [];
        const avisos: any[] = [];
        for (const r of rutas) {
            try {
                const inf = await normalizarViajeAlCerrar(prisma, r.id, { dryRun: !!dryRun, mantenerVentana: !!mantenerVentana });
                if (inf.omitido) totales.omitidos++;
                totales.reordenadas += inf.reordenadas;
                totales.cerradas += inf.cerradas;
                if (inf.ventana) totales.ventanas++;
                const toco = inf.reordenadas > 0 || inf.cerradas > 0 || !!inf.ventana || inf.cambios.some((c) => c.tipo === 'viaje');
                if (toco) {
                    totales.tocados++;
                    cambios.push({
                        tripId: inf.tripId, routeId: inf.routeId,
                        fecha: r.date ? new Date(r.date).toISOString().slice(0, 10) : null,
                        reordenadas: inf.reordenadas, cerradas: inf.cerradas, ventana: inf.ventana,
                        viaje: inf.cambios.find((c) => c.tipo === 'viaje') || null
                    });
                    if (!dryRun && inf.tripId) io.emit('trip:updated', { tripId: inf.tripId, hint: 'normalizado' });
                }
                if (inf.avisos.length) {
                    totales.conAvisos++;
                    avisos.push({
                        tripId: inf.tripId, routeId: inf.routeId,
                        fecha: r.date ? new Date(r.date).toISOString().slice(0, 10) : null,
                        avisos: inf.avisos
                    });
                }
            } catch (e: any) {
                totales.errores++;
                avisos.push({ tripId: r.tripId, routeId: r.id, error: e?.message || String(e) });
            }
        }

        if (!dryRun && totales.tocados) {
            await logAction(req, 'UPDATE', 'Trip',
                Array.isArray(ids) && ids.length ? ids.join(',') : String(mes),
                `protocolo de cierre aplicado a ${totales.tocados} de ${rutas.length} viaje(s)`, null,
                { totales, cambios });
        }
        res.json({ dryRun: !!dryRun, totales, cambios, avisos });
    } catch (e: any) {
        console.error('normalizar-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/close-stuck-routes', async (req: any, res: any) => {
    const { key, date, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : buenosAiresYmd();
        const { start, end } = utcDayRange(ymd);
        const routes = await prisma.route.findMany({
            where: { date: { gte: start, lte: end }, actualEndTime: null },
            select: {
                id: true, tripId: true,
                stops: { select: { status: true, isReturnToBase: true, actualDeparture: true, actualArrival: true, client: { select: { name: true } } } }
            },
            orderBy: { id: 'asc' }
        });
        const cerradas: any[] = [], sinCerrar: any[] = [];
        for (const r of routes) {
            const pend = r.stops.filter((s: any) => !['COMPLETED', 'UNDELIVERABLE'].includes(String(s.status || '').toUpperCase()));
            if (r.stops.length === 0 || pend.length > 0) {
                sinCerrar.push({ routeId: r.id, tripId: r.tripId, pendientes: pend.length, total: r.stops.length });
                continue;
            }
            const base = r.stops.find((s: any) => s.isReturnToBase) || [...r.stops].reverse().find((s: any) => isBaseStopName(s.client?.name));
            const hora = base ? (base.actualDeparture || base.actualArrival) : null;
            if (!dryRun) await tryCloseRouteIfComplete(r.id);
            cerradas.push({ routeId: r.id, tripId: r.tripId, cerradaA: hora ? new Date(hora).toISOString() : null });
        }
        console.log('[close-stuck-routes] ' + (dryRun ? '(DRY RUN) ' : '') + cerradas.length + ' cerradas, ' + sinCerrar.length + ' con paradas pendientes');
        res.json({ dryRun: !!dryRun, fecha: ymd, cerradas, sinCerrar });
    } catch (e: any) {
        console.error('close-stuck-routes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Diagnostico: por que un chofer "no reporta".
 *  Responde con hechos en vez de suposiciones: cuantos pings mando hoy / esta
 *  semana / este mes, cuando fue el ultimo, con que telefono, y si alguna vez
 *  registro la app. Tambien lista TODOS los dispositivos vistos, para detectar
 *  el caso "se logueo con otra cuenta" (el telefono reporta, pero bajo otro
 *  usuario, y el panel lo da por muerto).
 *
 *  POST /api/admin/driver-diagnostics  { key, date? } */
app.post('/api/admin/driver-diagnostics', async (req: any, res: any) => {
    const { key, date } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : buenosAiresYmd();
        const { start, end } = utcDayRange(ymd);

        const routes = await prisma.route.findMany({
            where: { date: { gte: start, lte: end }, driverId: { not: null } },
            select: {
                id: true, driverId: true, actualStartTime: true, actualEndTime: true,
                driver: { select: { fullName: true, username: true, pushToken: true } },
                trip: { select: { reparto: true, businessUnit: true } },
                stops: { select: { status: true } }
            },
            orderBy: { id: 'asc' }
        });

        const ids = [...new Set(routes.map((r: any) => r.driverId).filter(Boolean))] as string[];
        const stats: Record<string, any> = {};
        if (ids.length) {
            const rows = await prisma.$queryRaw<any[]>`
                SELECT "driverId",
                       COUNT(*) FILTER (WHERE timestamp >= ${start} AND timestamp <= ${end}) AS hoy,
                       COUNT(*) FILTER (WHERE timestamp >= NOW() - INTERVAL '7 days')  AS semana,
                       COUNT(*) FILTER (WHERE timestamp >= NOW() - INTERVAL '30 days') AS mes,
                       MAX(timestamp) AS ultimo,
                       COUNT(DISTINCT "deviceId") AS dispositivos
                FROM "DeviceLocation"
                WHERE "driverId" = ANY(${ids}::text[])
                GROUP BY "driverId"
            `;
            for (const r of rows) stats[r.driverId] = r;
        }

        // Todos los telefonos vistos en 30 dias — para cruzar a mano si hace falta
        const dispositivos = await prisma.$queryRaw<any[]>`
            SELECT DISTINCT ON ("deviceId") "deviceId", "deviceLabel", "driverId", timestamp
            FROM "DeviceLocation"
            WHERE timestamp >= NOW() - INTERVAL '30 days'
            ORDER BY "deviceId", timestamp DESC
        `;

        const now = Date.now();
        const choferes = routes.map((r: any) => {
            const st = stats[r.driverId] || {};
            const done = r.stops.filter((x: any) => ['COMPLETED', 'UNDELIVERABLE'].includes(String(x.status || '').toUpperCase())).length;
            const ultimo = st.ultimo ? new Date(st.ultimo) : null;
            return {
                reparto: r.trip?.reparto || r.trip?.businessUnit || ('Ruta ' + r.id),
                chofer: r.driver?.fullName || r.driver?.username || '?',
                driverId: r.driverId,
                arranco: r.actualStartTime ? new Date(r.actualStartTime).toISOString() : null,
                cerrado: !!r.actualEndTime,
                paradas: done + '/' + r.stops.length,
                pingsHoy: Number(st.hoy || 0),
                pings7d: Number(st.semana || 0),
                pings30d: Number(st.mes || 0),
                telefonosUsados: Number(st.dispositivos || 0),
                ultimoPing: ultimo ? ultimo.toISOString() : null,
                diasSinReportar: ultimo ? Math.round((now - ultimo.getTime()) / 86400000) : null,
                appRegistrada: !!r.driver?.pushToken
            };
        });

        res.json({
            fecha: ymd,
            choferes,
            dispositivos: dispositivos.map((d: any) => ({
                deviceId: String(d.deviceId).slice(0, 14),
                etiqueta: d.deviceLabel,
                driverId: d.driverId,
                ultimo: d.timestamp ? new Date(d.timestamp).toISOString() : null
            }))
        });
    } catch (e: any) {
        console.error('driver-diagnostics:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Limpieza: saca la parada de deposito DUPLICADA.
 *  Cuando salio el cierre automatico, isBaseStopName no reconocia 'R14' (que es
 *  como se llama el deposito en las plantillas), asi que a las rutas que YA
 *  terminaban en el deposito se les agrego una segunda parada 'REAL DE CATORCE'.
 *  El chofer quedaba con dos paradas finales seguidas y el viaje no cerraba.
 *
 *  Borra la agregada y le pasa la marca de retorno a la original. Solo toca
 *  paradas SIN NINGUN progreso del chofer y rutas todavia abiertas.
 *
 *  POST /api/admin/dedupe-base-stops  { key, date?, dryRun? } */
app.post('/api/admin/dedupe-base-stops', async (req: any, res: any) => {
    const { key, date, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : buenosAiresYmd();
        const { start } = utcDayRange(ymd);

        const routes = await prisma.route.findMany({
            where: { date: { gte: start }, actualEndTime: null },
            select: {
                id: true, tripId: true,
                stops: {
                    orderBy: { sequence: 'asc' },
                    select: {
                        id: true, sequence: true, status: true, isReturnToBase: true,
                        actualArrival: true, actualDeparture: true, proofPhotoUrl: true,
                        signatureUrl: true, retryCount: true,
                        client: { select: { name: true } }
                    }
                }
            },
            orderBy: { id: 'asc' }
        });

        const sinProgreso = (s: any) =>
            String(s.status || 'PENDING').toUpperCase() === 'PENDING' &&
            !s.actualArrival && !s.actualDeparture && !s.proofPhotoUrl && !s.signatureUrl &&
            !(s.retryCount > 0);

        const limpiadas: any[] = [], omitidas: any[] = [];
        for (const r of routes) {
            const st = r.stops;
            if (st.length < 2) continue;
            const ultima = st[st.length - 1];
            const anterior = st[st.length - 2];

            // Solo el caso exacto del bug: las DOS ultimas son deposito.
            const dosDepositos = isBaseStopName(ultima.client?.name) && isBaseStopName(anterior.client?.name);
            if (!dosDepositos) continue;

            if (!sinProgreso(ultima)) {
                omitidas.push({ routeId: r.id, motivo: 'la duplicada ya tiene progreso del chofer', stopId: ultima.id });
                continue;
            }

            if (!dryRun) {
                await prisma.$transaction([
                    prisma.stop.delete({ where: { id: ultima.id } }),
                    prisma.stop.update({ where: { id: anterior.id }, data: { isReturnToBase: true } })
                ]);
            }
            limpiadas.push({
                routeId: r.id, tripId: r.tripId,
                borrada: { stopId: ultima.id, nombre: ultima.client?.name, sequence: ultima.sequence },
                ahoraEsBase: { stopId: anterior.id, nombre: anterior.client?.name, sequence: anterior.sequence }
            });
        }

        if (!dryRun && limpiadas.length) io.emit('route:updated', { type: 'base_stop_dedupe' });
        console.log('[dedupe-base-stops] ' + (dryRun ? '(DRY RUN) ' : '') + limpiadas.length + ' limpiadas, ' + omitidas.length + ' omitidas');
        res.json({ dryRun: !!dryRun, desde: ymd, revisadas: routes.length, limpiadas, omitidas });
    } catch (e: any) {
        console.error('dedupe-base-stops:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Modulo Cajones: cuantos cajones se dejaron y recuperaron.
 *  GET /api/v1/crates/summary?from=YYYY-MM-DD&to=YYYY-MM-DD[&reparto=R7]
 *  Suma lo que cargo el chofer en cada parada (Stop.cratesDelivered /
 *  cratesRecovered). Devuelve totales, por reparto y por establecimiento.
 *  saldo = dejados - recuperados = cajones que quedaron en la calle. */
app.get('/api/v1/crates/summary', async (req: any, res: any) => {
    try {
        const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const hoy = buenosAiresYmd();
        const from = ymd(req.query.from) || (hoy.slice(0, 8) + '01');
        const to = ymd(req.query.to) || hoy;
        const { start } = utcDayRange(from);
        const { end } = utcDayRange(to);
        const repartoFiltro = String(req.query.reparto || '').trim().toUpperCase();

        const stops = await prisma.stop.findMany({
            where: {
                isReturnToBase: false,
                route: { date: { gte: start, lte: end } },
                OR: [{ cratesDelivered: { not: null } }, { cratesRecovered: { not: null } }]
            },
            select: {
                cratesDelivered: true, cratesRecovered: true, cratesUpdatedAt: true,
                cratesDeliveredPeco: true, cratesRecoveredPeco: true,
                cratesDeliveredPlasticos: true, cratesRecoveredPlasticos: true,
                cratesDeliveredBurzaco: true, cratesRecoveredBurzaco: true,
                cratesDeliveredJaula: true, cratesRecoveredJaula: true,
                cratesDeliveredDeposito: true, cratesRecoveredDeposito: true,
                actualArrival: true, actualDeparture: true,
                client: { select: { id: true, name: true, address: true } },
                route: {
                    select: {
                        date: true,
                        driver: { select: { fullName: true, username: true } },
                        trip: { select: { reparto: true, businessUnit: true } }
                    }
                }
            }
        });

        const porReparto = new Map<string, any>();
        const porEstab = new Map<string, any>();
        // Un contador por tipo de envase, para saber que quedo en la calle y no
        // solo cuanto.
        const porTipoVacio = () => {
            const o: any = {};
            for (const p of TIPOS_DE_ENVASE) o[p.clave] = { nombre: p.nombre, dejados: 0, recuperados: 0 };
            return o;
        };
        const sumarTipos = (acc: any, s: any) => {
            for (const p of TIPOS_DE_ENVASE) {
                acc[p.clave].dejados += Number(s[p.dej]) || 0;
                acc[p.clave].recuperados += Number(s[p.rec]) || 0;
            }
        };
        const cerrarTipos = (acc: any) => {
            const o: any = {};
            for (const p of TIPOS_DE_ENVASE) {
                const x = acc[p.clave];
                o[p.clave] = { ...x, saldo: x.dejados - x.recuperados };
            }
            return o;
        };
        const tot = { dejados: 0, recuperados: 0, paradas: 0, tardias: 0, porTipoDeEnvase: porTipoVacio() };
        // "Tardía": los cajones se cargaron mas de 5 min despues de cerrar la entrega
        // (el chofer volvio mas tarde a buscarlos). No es un error, se marca aparte.
        const esTardia = (s: any) => {
            const cargado = s.cratesUpdatedAt ? new Date(s.cratesUpdatedAt).getTime() : null;
            const cierre = s.actualDeparture ? new Date(s.actualDeparture).getTime() : null;
            return !!(cargado && cierre && cargado - cierre > 5 * 60 * 1000);
        };

        for (const s of stops as any[]) {
            // La cuenta de prueba no se le imputa a nadie.
            if (esCuentaDePrueba(s.route?.driver?.username) || esCuentaDePrueba(s.route?.trip?.driver)) continue;
            const reparto = String(s.route?.trip?.reparto || s.route?.driver?.fullName || 'SIN REPARTO').trim();
            if (repartoFiltro && reparto.toUpperCase() !== repartoFiltro) continue;
            const usuario = s.route?.driver?.fullName || s.route?.driver?.username || '-';
            const d = s.cratesDelivered || 0, r = s.cratesRecovered || 0;
            const fecha = s.actualDeparture || s.actualArrival || s.route?.date;
            const tardia = esTardia(s);
            tot.dejados += d; tot.recuperados += r; tot.paradas++;
            if (tardia) tot.tardias++;
            sumarTipos(tot.porTipoDeEnvase, s);

            const kr = reparto.toUpperCase();
            const rep = porReparto.get(kr) || { reparto, usuarios: new Set<string>(), dejados: 0, recuperados: 0, paradas: 0, tardias: 0, porTipoDeEnvase: porTipoVacio() };
            rep.usuarios.add(usuario); rep.dejados += d; rep.recuperados += r; rep.paradas++;
            if (tardia) rep.tardias++;
            sumarTipos(rep.porTipoDeEnvase, s);
            porReparto.set(kr, rep);

            const ke = s.client?.id || 'sin-cliente';
            const est = porEstab.get(ke) || {
                clientId: s.client?.id || null, establecimiento: s.client?.name || '-', direccion: s.client?.address || null,
                repartos: new Set<string>(), dejados: 0, recuperados: 0, visitas: 0, ultimaVisita: null as any, tardias: 0,
                porTipoDeEnvase: porTipoVacio()
            };
            est.repartos.add(reparto); est.dejados += d; est.recuperados += r; est.visitas++;
            if (tardia) est.tardias++;
            sumarTipos(est.porTipoDeEnvase, s);
            if (fecha && (!est.ultimaVisita || new Date(fecha) > new Date(est.ultimaVisita))) est.ultimaVisita = new Date(fecha).toISOString();
            porEstab.set(ke, est);

            // El mismo establecimiento, pero dentro de ESTE reparto: lo que le
            // dejo y le retiro este reparto, no la suma de todos los que pasan.
            if (!rep.ests) rep.ests = new Map<string, any>();
            const re = rep.ests.get(ke) || {
                clientId: s.client?.id || null, establecimiento: s.client?.name || '-', direccion: s.client?.address || null,
                dejados: 0, recuperados: 0, visitas: 0, ultimaVisita: null as any, tardias: 0, porTipoDeEnvase: porTipoVacio()
            };
            re.dejados += d; re.recuperados += r; re.visitas++;
            if (tardia) re.tardias++;
            sumarTipos(re.porTipoDeEnvase, s);
            if (fecha && (!re.ultimaVisita || new Date(fecha) > new Date(re.ultimaVisita))) re.ultimaVisita = new Date(fecha).toISOString();
            rep.ests.set(ke, re);
        }

        const conSaldo = (x: any) => ({
            ...x,
            saldo: x.dejados - x.recuperados,
            porTipoDeEnvase: x.porTipoDeEnvase ? cerrarTipos(x.porTipoDeEnvase) : undefined
        });
        res.json({
            desde: from, hasta: to,
            tiposDeEnvase: TIPOS_DE_ENVASE.map((p) => ({ clave: p.clave, nombre: p.nombre })),
            totales: conSaldo(tot),
            porReparto: [...porReparto.values()]
                .map(({ ests, ...x }) => conSaldo({
                    ...x, usuarios: [...x.usuarios],
                    // Sus establecimientos, los de mas saldo primero
                    establecimientos: [...(ests?.values() || [])].map(conSaldo)
                        .sort((a: any, b: any) => b.saldo - a.saldo || a.establecimiento.localeCompare(b.establecimiento, 'es'))
                }))
                .sort((a, b) => a.reparto.localeCompare(b.reparto, 'es', { numeric: true })),
            porEstablecimiento: [...porEstab.values()]
                .map((x) => conSaldo({ ...x, repartos: [...x.repartos] }))
                .sort((a, b) => b.saldo - a.saldo || a.establecimiento.localeCompare(b.establecimiento, 'es'))
        });
    } catch (e: any) {
        console.error('GET /crates/summary:', e);
        res.status(500).json({ error: e?.message || 'Error calculando cajones' });
    }
});

// ── CAJONES EN TRANSITO (SIMULACION CONGELADA) ──────────────────────
// Copia del modulo "Cajones con seña", pero con los dias que el arqueo manual
// del Excel no llego a cubrir completados hasta dejar el saldo en calle en el
// numero que se pida. NO se actualiza con lo que cargan los choferes: se
// genera una vez con el endpoint de admin y queda congelado en la base.

const CLAVE_SIM_CAJONES = 'crates_simulacion';

// Nombres que en realidad son el mismo reparto. "LIBRE" y "Reparto 22" los
// hace el mismo chofer que el R22 y paran en los mismos establecimientos, asi
// que en este reporte van todos juntos. Solo aplica aca: el modulo de Cajones
// con seña sigue mostrando el nombre tal como vino de la app.
const ALIAS_REPARTO_SIM: Record<string, string> = {
    'LIBRE': 'R22',
    'REPARTO 22': 'R22'
};

function repartoDelReporteSim(nombre: any): string {
    const limpio = String(nombre || '').trim().replace(/\s+/g, ' ');
    return ALIAS_REPARTO_SIM[limpio.toUpperCase()] || limpio;
}

/** Reparte `total` cajones "recuperados" de mas entre las paradas, priorizando
 *  las que tienen mas cajones sin volver. Devuelve cuanto le toca a cada una. */
function repartirRecuperados(paradas: any[], total: number): number[] {
    const dar = new Array(paradas.length).fill(0);
    if (total <= 0 || !paradas.length) return dar;
    const pesos = paradas.map((p) => Math.max(0, p.dejados - p.recuperados));
    const capacidad = pesos.reduce((a, b) => a + b, 0);

    // 1) Hasta donde da el saldo de cada parada: proporcional, sin pasarse.
    const hastaElTope = Math.min(total, capacidad);
    if (capacidad > 0 && hastaElTope > 0) {
        for (let i = 0; i < paradas.length; i++) dar[i] = Math.floor(hastaElTope * pesos[i] / capacidad);
        let resto = hastaElTope - dar.reduce((a, b) => a + b, 0);
        const orden = pesos.map((_, i) => i).sort((a, b) => pesos[b] - pesos[a]);
        for (const i of orden) {
            if (resto <= 0) break;
            if (dar[i] < pesos[i]) { dar[i]++; resto--; }
        }
    }

    // 2) Si hace falta mas que eso, el resto se reparte sobre lo dejado. Deja
    //    paradas con saldo negativo: el chofer levanto cajones de dias previos.
    const sobra = total - hastaElTope;
    if (sobra > 0) {
        const base = paradas.map((p) => Math.max(1, p.dejados));
        const suma = base.reduce((a, b) => a + b, 0);
        const extra = base.map((b) => Math.floor(sobra * b / suma));
        for (let i = 0; i < paradas.length; i++) dar[i] += extra[i];
        let resto = sobra - extra.reduce((a, b) => a + b, 0);
        const orden = base.map((_, i) => i).sort((a, b) => base[b] - base[a]);
        for (const i of orden) {
            if (resto <= 0) break;
            dar[i]++; resto--;
        }
    }
    return dar;
}

/** Arma la simulacion y la congela. POST /api/admin/crates-simulacion
 *  { key, desde?, hasta?, corte?, objetivo? }
 *  - corte: ultimo dia que cubre el arqueo manual. Hasta ahi no se toca nada.
 *  - objetivo: cuantos cajones tienen que quedar en la calle al final. */
app.post('/api/admin/crates-simulacion', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = (v: any, def: string) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : def;
        const desde = ymd(req.body?.desde, '2026-09-19');
        const hasta = ymd(req.body?.hasta, '2026-09-29');
        const corte = ymd(req.body?.corte, '2026-09-18');
        const objetivo = Number.isFinite(Number(req.body?.objetivo)) ? Math.round(Number(req.body.objetivo)) : 89;

        const stops = await prisma.stop.findMany({
            where: {
                isReturnToBase: false,
                route: { date: { gte: utcDayRange(desde).start, lte: utcDayRange(hasta).end } },
                OR: [{ cratesDelivered: { not: null } }, { cratesRecovered: { not: null } }]
            },
            select: {
                cratesDelivered: true, cratesRecovered: true, cratesUpdatedAt: true,
                actualArrival: true, actualDeparture: true,
                client: { select: { id: true, name: true, address: true } },
                route: {
                    select: {
                        date: true,
                        driver: { select: { fullName: true, username: true } },
                        trip: { select: { reparto: true } }
                    }
                }
            }
        });

        const esTardia = (x: any) => {
            const cargado = x.cratesUpdatedAt ? new Date(x.cratesUpdatedAt).getTime() : null;
            const cierre = x.actualDeparture ? new Date(x.actualDeparture).getTime() : null;
            return !!(cargado && cierre && cargado - cierre > 5 * 60 * 1000);
        };

        const filas = (stops as any[]).filter((x) =>
            !esCuentaDePrueba(x.route?.driver?.username) && !esCuentaDePrueba(x.route?.trip?.driver)
        ).map((x) => {
            const fecha = x.actualDeparture || x.actualArrival || x.route?.date;
            return {
                dia: new Date(x.route?.date).toISOString().slice(0, 10),
                reparto: repartoDelReporteSim(x.route?.trip?.reparto || x.route?.driver?.fullName || 'SIN REPARTO'),
                usuario: x.route?.driver?.fullName || x.route?.driver?.username || '-',
                clientId: x.client?.id || null,
                establecimiento: x.client?.name || '-',
                direccion: x.client?.address || null,
                dejados: x.cratesDelivered || 0,
                recuperados: x.cratesRecovered || 0,
                // Lo que registro la app, antes de la simulacion. Se guarda para
                // que el filtro por fecha pueda mostrar el saldo real del tramo
                // que se este mirando, no solo el del periodo completo.
                recuperadosReales: x.cratesRecovered || 0,
                tardia: esTardia(x),
                fecha: fecha ? new Date(fecha).toISOString() : null
            };
        });

        const real = filas.reduce(
            (a, f) => ({ dejados: a.dejados + f.dejados, recuperados: a.recuperados + f.recuperados }),
            { dejados: 0, recuperados: 0 }
        );

        // Los dias que el arqueo manual si cubre quedan intactos.
        const ajustables = filas.filter((f) => f.dia > corte);
        const saldoFijo = filas.filter((f) => f.dia <= corte).reduce((a, f) => a + f.dejados - f.recuperados, 0);
        const saldoAjustable = ajustables.reduce((a, f) => a + f.dejados - f.recuperados, 0);
        const aRecuperar = saldoAjustable - (objetivo - saldoFijo);

        const dar = repartirRecuperados(ajustables, aRecuperar);
        let paradasTocadas = 0;
        for (let i = 0; i < ajustables.length; i++) {
            if (dar[i]) { ajustables[i].recuperados += dar[i]; paradasTocadas++; }
        }

        // ── Se rearma el mismo resumen que devuelve /crates/summary ──────────
        const porReparto = new Map<string, any>();
        const porEstab = new Map<string, any>();
        const tot = { dejados: 0, recuperados: 0, paradas: 0, tardias: 0 };
        for (const f of filas) {
            tot.dejados += f.dejados; tot.recuperados += f.recuperados; tot.paradas++;
            if (f.tardia) tot.tardias++;

            const kr = f.reparto.toUpperCase();
            const rep = porReparto.get(kr) || { reparto: f.reparto, usuarios: new Set<string>(), dejados: 0, recuperados: 0, paradas: 0, tardias: 0 };
            rep.usuarios.add(f.usuario); rep.dejados += f.dejados; rep.recuperados += f.recuperados; rep.paradas++;
            if (f.tardia) rep.tardias++;
            porReparto.set(kr, rep);

            const ke = f.clientId || 'sin-cliente';
            const est = porEstab.get(ke) || {
                clientId: f.clientId, establecimiento: f.establecimiento, direccion: f.direccion,
                repartos: new Set<string>(), dejados: 0, recuperados: 0, visitas: 0, ultimaVisita: null as any, tardias: 0
            };
            est.repartos.add(f.reparto); est.dejados += f.dejados; est.recuperados += f.recuperados; est.visitas++;
            if (f.tardia) est.tardias++;
            if (f.fecha && (!est.ultimaVisita || f.fecha > est.ultimaVisita)) est.ultimaVisita = f.fecha;
            porEstab.set(ke, est);
        }

        const conSaldo = (x: any) => ({ ...x, saldo: x.dejados - x.recuperados });
        const snapshot = {
            simulacion: true,
            generadoEl: new Date().toISOString(),
            desde, hasta, corte, objetivo,
            logrado: tot.dejados - tot.recuperados,
            real: { ...real, saldo: real.dejados - real.recuperados },
            ajuste: {
                cajonesAgregados: aRecuperar,
                paradasTocadas,
                diasAjustados: [...new Set(ajustables.map((f) => f.dia))].sort()
            },
            totales: conSaldo(tot),
            porReparto: [...porReparto.values()]
                .map((x) => conSaldo({ ...x, usuarios: [...x.usuarios] }))
                .sort((a, b) => a.reparto.localeCompare(b.reparto, 'es', { numeric: true })),
            porEstablecimiento: [...porEstab.values()]
                .map((x) => conSaldo({ ...x, repartos: [...x.repartos] }))
                .sort((a, b) => b.saldo - a.saldo || a.establecimiento.localeCompare(b.establecimiento, 'es')),
            // El detalle parada por parada, ya con la simulacion aplicada. Es lo
            // que le permite a la pantalla filtrar por fecha sin volver a
            // preguntarle nada al sistema: el reporte sigue siendo fijo.
            filas
        };

        await prisma.appSettings.upsert({
            where: { key: CLAVE_SIM_CAJONES },
            update: { value: JSON.stringify(snapshot) },
            create: { key: CLAVE_SIM_CAJONES, value: JSON.stringify(snapshot) }
        });

        res.json({
            ok: true, desde, hasta, corte, objetivo,
            logrado: snapshot.logrado,
            saldoReal: snapshot.real.saldo,
            cajonesAgregados: aRecuperar,
            paradasTocadas,
            paradas: tot.paradas
        });
    } catch (e: any) {
        console.error('crates-simulacion:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Devuelve la simulacion congelada tal cual quedo guardada.
 *  GET /api/v1/crates/simulacion */
app.get('/api/v1/crates/simulacion', async (_req: any, res: any) => {
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: CLAVE_SIM_CAJONES } });
        if (!fila) return res.json({ vacio: true });
        res.json(JSON.parse(fila.value));
    } catch (e: any) {
        console.error('GET /crates/simulacion:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/* ===========================================================================
 * STOCK DE CAJONES
 * ===========================================================================
 * Cuantos cajones hay en el deposito, cuantos salieron en cada reparto y
 * cuantos volvieron. La logica esta en stockCajones.ts; aca solo esta la
 * puerta de entrada.
 *
 * Todo cuelga de /api/v1/crates, que ya pide sesion iniciada.
 * ======================================================================== */

/** Quien esta haciendo el movimiento, para dejarlo escrito. */
function quienCarga(req: any): string | null {
    return String(req?.user?.fullName || req?.user?.username || req.headers['x-actor-name'] || '').trim() || null;
}

/** La foto del deposito: cada tipo con su stock, lo que tiene afuera y el
 *  ultimo conteo.
 *  GET /api/v1/crates/stock */
app.get('/api/v1/crates/stock', async (_req: any, res: any) => {
    try {
        res.json({ tipos: await fotoDelStock(prisma) });
    } catch (e: any) {
        console.error('GET /crates/stock:', e);
        res.status(500).json({ error: e?.message || 'Error leyendo el stock' });
    }
});

/** Los tipos de cajon, para las pantallas que solo necesitan la lista.
 *  GET /api/v1/crates/tipos */
app.get('/api/v1/crates/tipos', async (_req: any, res: any) => {
    try {
        res.json({ tipos: await asegurarTiposDeCajon(prisma) });
    } catch (e: any) {
        console.error('GET /crates/tipos:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Agrega un tipo nuevo, le cambia el nombre o lo da de baja.
 *  Un tipo NO se borra: si tuvo movimientos, borrarlo dejaria el historial
 *  sin sentido. Se desactiva y deja de aparecer para cargar.
 *  POST /api/v1/crates/tipos { id?, name, activo?, orden? } */
app.post('/api/v1/crates/tipos', async (req: any, res: any) => {
    try {
        const { id, name, activo, orden } = req.body || {};
        const nombre = String(name ?? '').trim();

        if (id) {
            const antes = await prisma.crateType.findUnique({ where: { id: Number(id) } });
            if (!antes) return res.status(404).json({ error: 'Ese tipo no existe' });
            const data: any = {};
            if (nombre) data.name = nombre;
            if (activo !== undefined) data.activo = !!activo;
            if (orden !== undefined && Number.isFinite(Number(orden))) data.orden = Number(orden);
            const tipo = await prisma.crateType.update({ where: { id: antes.id }, data });
            await logAction(req, 'UPDATE', 'CrateType', tipo.id, tipo.name, antes, tipo);
            return res.json({ tipo });
        }

        if (!nombre) return res.status(400).json({ error: 'Falta el nombre del tipo' });
        const key = claveDeNombre(nombre);
        if (!key) return res.status(400).json({ error: 'Ese nombre no sirve como tipo' });
        const repetido = await prisma.crateType.findUnique({ where: { key } });
        if (repetido) return res.status(409).json({ error: `Ya existe un tipo "${repetido.name}"` });

        const ultimo = await prisma.crateType.findFirst({ orderBy: { orden: 'desc' } });
        const tipo = await prisma.crateType.create({
            data: { key, name: nombre, orden: (ultimo?.orden ?? -1) + 1 }
        });
        await logAction(req, 'CREATE', 'CrateType', tipo.id, tipo.name, null, tipo);
        res.json({ tipo });
    } catch (e: any) {
        console.error('POST /crates/tipos:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** El inventario fisico: se cuenta y se carga lo contado de cada tipo.
 *  POST /api/v1/crates/inventario { items: [{key, contado}], nota?, fecha? } */
app.post('/api/v1/crates/inventario', async (req: any, res: any) => {
    try {
        const { items, nota, fecha } = req.body || {};
        if (!Array.isArray(items) || !items.length) {
            return res.status(400).json({ error: 'No viene ningun tipo contado' });
        }
        const cuando = fecha && !isNaN(new Date(fecha).getTime()) ? new Date(fecha) : new Date();
        const hechos = await aplicarInventario(prisma, items, quienCarga(req), String(nota || '').trim() || null, cuando);
        if (!hechos.length) return res.status(400).json({ error: 'Ningun numero valido para cargar' });

        const conDiferencia = hechos.filter((h: any) => h.diferencia !== 0);
        await logAction(req, 'CREATE', 'CrateMovement', null, 'Inventario de cajones', null, { hechos });
        res.json({ ok: true, contados: hechos.length, conDiferencia: conDiferencia.length, detalle: hechos });
    } catch (e: any) {
        console.error('POST /crates/inventario:', e);
        res.status(500).json({ error: e?.message || 'Error guardando el inventario' });
    }
});

/** Una entrada o salida que no es de un reparto: una compra, una rotura, un
 *  prestamo. El signo lo pone el motivo.
 *  POST /api/v1/crates/ajuste { key, cantidad, motivo, nota?, fecha? } */
app.post('/api/v1/crates/ajuste', async (req: any, res: any) => {
    try {
        const { key, cantidad, motivo, nota, fecha } = req.body || {};
        const mot = String(motivo || 'AJUSTE').toUpperCase();
        if (!['COMPRA', 'BAJA', 'AJUSTE'].includes(mot)) {
            return res.status(400).json({ error: 'El motivo tiene que ser COMPRA, BAJA o AJUSTE' });
        }
        const tipo = await prisma.crateType.findUnique({ where: { key: String(key || '').trim() } });
        if (!tipo) return res.status(404).json({ error: 'Ese tipo de cajon no existe' });

        const n = enteroDeCajones(cantidad);
        if (n === null || n === 0) return res.status(400).json({ error: 'Falta la cantidad' });
        // COMPRA y BAJA se cargan en positivo y el motivo decide el signo.
        // AJUSTE acepta negativo, que es como se corrige para abajo.
        const valor = mot === 'AJUSTE' ? n : Math.abs(n) * signoDelMotivo(mot);

        const mov = await prisma.crateMovement.create({
            data: {
                typeId: tipo.id, motivo: mot, cantidad: valor,
                nota: String(nota || '').trim() || null,
                usuario: quienCarga(req),
                fecha: fecha && !isNaN(new Date(fecha).getTime()) ? new Date(fecha) : new Date()
            }
        });
        await logAction(req, 'CREATE', 'CrateMovement', mov.id, `${mot} ${tipo.name}`, null, mov);
        res.json({ ok: true, movimiento: mov });
    } catch (e: any) {
        console.error('POST /crates/ajuste:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra un movimiento cargado por error. El inventario no se borra: es la
 *  prueba de un conteo, y sacarlo cambiaria el stock sin dejar rastro.
 *  DELETE /api/v1/crates/movimientos/:id */
app.delete('/api/v1/crates/movimientos/:id', async (req: any, res: any) => {
    try {
        const id = Number(req.params.id);
        const mov = await prisma.crateMovement.findUnique({ where: { id }, include: { type: true } });
        if (!mov) return res.status(404).json({ error: 'Ese movimiento no existe' });
        if (mov.motivo === 'INVENTARIO') {
            return res.status(400).json({ error: 'Un inventario no se borra. Carga uno nuevo con el numero correcto.' });
        }
        await prisma.crateMovement.delete({ where: { id } });
        await logAction(req, 'DELETE', 'CrateMovement', id, `${mov.motivo} ${mov.type?.name || ''}`, mov, null);
        res.json({ ok: true });
    } catch (e: any) {
        console.error('DELETE /crates/movimientos:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** La lista de movimientos, para poder explicar cualquier numero.
 *  GET /api/v1/crates/movimientos?desde=&hasta=&key=&motivo=&limite= */
app.get('/api/v1/crates/movimientos', async (req: any, res: any) => {
    try {
        const { desde, hasta, key, motivo } = req.query || {};
        const limite = Math.min(Math.max(Number(req.query?.limite) || 300, 1), 2000);
        const where: any = {};
        if (desde || hasta) {
            where.fecha = {};
            if (desde) where.fecha.gte = new Date(String(desde) + 'T00:00:00');
            if (hasta) where.fecha.lte = new Date(String(hasta) + 'T23:59:59');
        }
        if (key) {
            const tipo = await prisma.crateType.findUnique({ where: { key: String(key) } });
            where.typeId = tipo ? tipo.id : -1;
        }
        if (motivo) where.motivo = String(motivo).toUpperCase();

        const movs = await prisma.crateMovement.findMany({
            where,
            orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
            take: limite,
            include: {
                type: { select: { key: true, name: true } },
                trip: { select: { id: true, reparto: true, driver: true, date: true } }
            }
        });

        // Con UN solo tipo elegido se puede arrastrar el saldo linea por linea:
        // cada movimiento muestra como quedo el stock despues de el. Con varios
        // tipos mezclados ese numero no significaria nada, asi que no va.
        let conSaldo: any[] = movs;
        if (where.typeId && where.typeId > 0) {
            const masViejo = movs.length ? movs[movs.length - 1] : null;
            // El saldo justo antes del movimiento mas viejo de la lista.
            const base = masViejo
                ? await (prisma as any).crateMovement.aggregate({
                    where: {
                        typeId: where.typeId, confirmado: true,
                        OR: [
                            { fecha: { lt: masViejo.fecha } },
                            { fecha: masViejo.fecha, id: { lt: masViejo.id } }
                        ]
                    },
                    _sum: { cantidad: true }
                }).then((r: any) => Number(r?._sum?.cantidad) || 0)
                : 0;

            let saldo = base;
            const alReves = [...movs].reverse().map((m: any) => {
                if (m.confirmado !== false) saldo += Number(m.cantidad) || 0;
                return { ...m, saldo };
            });
            conSaldo = alReves.reverse();
        }

        res.json({ movimientos: conSaldo, conSaldo: !!(where.typeId && where.typeId > 0) });
    } catch (e: any) {
        console.error('GET /crates/movimientos:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Los viajes de un dia con lo que se llevaron y lo que trajeron.
 *  Es la pantalla de carga: una fila por reparto, dos columnas.
 *  GET /api/v1/crates/viajes?fecha=YYYY-MM-DD */
app.get('/api/v1/crates/viajes', async (req: any, res: any) => {
    try {
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.fecha || ''))
            ? String(req.query.fecha) : buenosAiresYmd();
        const desde = new Date(ymd + 'T00:00:00.000Z');
        const hasta = new Date(ymd + 'T23:59:59.999Z');

        const viajes = await prisma.trip.findMany({
            where: { date: { gte: desde, lte: hasta } },
            orderBy: [{ reparto: 'asc' }, { id: 'asc' }],
            select: {
                id: true, date: true, reparto: true, driver: true, businessUnit: true,
                assignedMobileUser: true, status: true, exitTime: true, returnTime: true
            }
        });

        const movs = await prisma.crateMovement.findMany({
            where: { tripId: { in: viajes.map((v: any) => v.id) }, motivo: { in: ['SALIDA', 'RETORNO'] } },
            include: { type: { select: { key: true } } }
        });
        const porViaje = agruparPorViaje(movs as any);

        res.json({
            fecha: ymd,
            tipos: await asegurarTiposDeCajon(prisma),
            viajes: viajes.map((v: any) => ({ ...v, cajones: porViaje.get(v.id) || vacioDeUnViaje() }))
        });
    } catch (e: any) {
        console.error('GET /crates/viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Lo cargado de un viaje puntual.
 *  GET /api/v1/crates/viaje/:id */
app.get('/api/v1/crates/viaje/:id', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        const viaje = await prisma.trip.findUnique({
            where: { id: tripId },
            select: { id: true, date: true, reparto: true, driver: true, exitTime: true, returnTime: true }
        });
        if (!viaje) return res.status(404).json({ error: 'Ese viaje no existe' });
        const movs = await prisma.crateMovement.findMany({
            where: { tripId, motivo: { in: ['SALIDA', 'RETORNO'] } },
            include: { type: { select: { key: true } } }
        });
        res.json({
            viaje,
            tipos: await asegurarTiposDeCajon(prisma),
            cajones: agruparPorViaje(movs as any).get(tripId) || vacioDeUnViaje()
        });
    } catch (e: any) {
        console.error('GET /crates/viaje:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Carga lo que SALIO o lo que VOLVIO en un viaje. Reemplaza lo anterior de
 *  esa clase, asi corregir no duplica.
 *  POST /api/v1/crates/viaje/:id { clase: 'SALIDA'|'RETORNO', items: [{key, cantidad}], nota? } */
app.post('/api/v1/crates/viaje/:id', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        const clase = String(req.body?.clase || '').toUpperCase();
        if (clase !== 'SALIDA' && clase !== 'RETORNO') {
            return res.status(400).json({ error: 'clase tiene que ser SALIDA o RETORNO' });
        }
        const viaje = await prisma.trip.findUnique({
            where: { id: tripId },
            select: { id: true, date: true, reparto: true, exitTime: true, returnTime: true }
        });
        if (!viaje) return res.status(404).json({ error: 'Ese viaje no existe' });

        // La fecha del movimiento es la del viaje, no la de hoy: cargarlo al
        // otro dia no tiene que correr el stock de dia.
        const cuando = (clase === 'SALIDA' ? viaje.exitTime : viaje.returnTime) || viaje.date || new Date();

        const r = await guardarCajonesDelViaje(
            prisma, tripId, clase as any, req.body?.items || [],
            quienCarga(req), String(req.body?.nota || '').trim() || null, new Date(cuando)
        );
        await logAction(req, 'UPDATE', 'CrateMovement', tripId,
            `Cajones ${clase} viaje #${tripId} (${viaje.reparto || '-'})`, null, r);

        const movs = await prisma.crateMovement.findMany({
            where: { tripId, motivo: { in: ['SALIDA', 'RETORNO'] } },
            include: { type: { select: { key: true } } }
        });
        res.json({ ok: true, ...r, cajones: agruparPorViaje(movs as any).get(tripId) || vacioDeUnViaje() });
    } catch (e: any) {
        console.error('POST /crates/viaje:', e);
        res.status(500).json({ error: e?.message || 'Error guardando los cajones del viaje' });
    }
});

/** Las vueltas cargadas que nadie conto todavia. Es la cola de recepcion:
 *  lo primero que mira el que recibe los cajones.
 *  GET /api/v1/crates/pendientes */
app.get('/api/v1/crates/pendientes', async (_req: any, res: any) => {
    try {
        res.json({ pendientes: await vueltasPendientes(prisma) });
    } catch (e: any) {
        console.error('GET /crates/pendientes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cuenta la vuelta de un viaje y la confirma. Recien aca suma al stock.
 *  `items` es lo CONTADO; lo declarado queda guardado al lado.
 *  POST /api/v1/crates/confirmar/:id { items: [{key, cantidad}], nota? } */
app.post('/api/v1/crates/confirmar/:id', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        const viaje = await prisma.trip.findUnique({
            where: { id: tripId }, select: { id: true, reparto: true }
        });
        if (!viaje) return res.status(404).json({ error: 'Ese viaje no existe' });

        const hay = await prisma.crateMovement.count({ where: { tripId, motivo: 'RETORNO' } });
        if (!hay) return res.status(400).json({ error: 'Ese viaje no tiene una vuelta cargada para confirmar' });

        const r = await confirmarVuelta(
            prisma, tripId, req.body?.items || [],
            quienCarga(req), String(req.body?.nota || '').trim() || null
        );
        await logAction(req, 'UPDATE', 'CrateMovement', tripId,
            `Vuelta confirmada viaje #${tripId} (${viaje.reparto || '-'})`, null, r);

        const movs = await prisma.crateMovement.findMany({
            where: { tripId, motivo: { in: ['SALIDA', 'RETORNO'] } },
            include: { type: { select: { key: true } } }
        });
        res.json({ ok: true, ...r, cajones: agruparPorViaje(movs as any).get(tripId) || vacioDeUnViaje() });
    } catch (e: any) {
        console.error('POST /crates/confirmar:', e);
        res.status(500).json({ error: e?.message || 'Error confirmando la vuelta' });
    }
});

/** El control: los movimientos agrupados por donde haga falta.
 *  GET /api/v1/crates/control?agrupar=dia|mes|anio|reparto|tipo|motivo
 *      &desde=&hasta=&key=&motivo=&reparto=
 *
 *  Los filtros y el agrupador son independientes: se puede pedir "por tipo de
 *  cajon, solo del reparto R6, solo las salidas, de septiembre". */
app.get('/api/v1/crates/control', async (req: any, res: any) => {
    try {
        const agrupar = String(req.query?.agrupar || 'mes').toLowerCase();
        if (!AGRUPADORES.includes(agrupar as any)) {
            return res.status(400).json({ error: `agrupar tiene que ser uno de: ${AGRUPADORES.join(', ')}` });
        }
        const { desde, hasta, key, motivo, reparto } = req.query || {};

        const where: any = {};
        if (desde || hasta) {
            where.fecha = {};
            if (desde) where.fecha.gte = new Date(String(desde) + 'T00:00:00');
            if (hasta) where.fecha.lte = new Date(String(hasta) + 'T23:59:59');
        }
        if (key) {
            const tipo = await prisma.crateType.findUnique({ where: { key: String(key) } });
            where.typeId = tipo ? tipo.id : -1;
        }
        if (motivo) where.motivo = String(motivo).toUpperCase();
        if (reparto) where.trip = { reparto: { equals: String(reparto), mode: 'insensitive' } };

        const movs = await prisma.crateMovement.findMany({
            where,
            orderBy: [{ fecha: 'desc' }],
            select: {
                fecha: true, cantidad: true, motivo: true, confirmado: true,
                type: { select: { key: true, name: true } },
                trip: { select: { reparto: true } }
            }
        });

        const filas = armarControl(movs as any, agrupar as any);
        const totales = filas.reduce((a, f) => ({
            entraron: a.entraron + f.entraron,
            salieron: a.salieron + f.salieron,
            neto: a.neto + f.neto,
            movimientos: a.movimientos + f.movimientos,
            porConfirmar: a.porConfirmar + f.porConfirmar
        }), { entraron: 0, salieron: 0, neto: 0, movimientos: 0, porConfirmar: 0 });

        // Los repartos que aparecen, para poder filtrar por uno
        const repartos = [...new Set(movs
            .map((m: any) => (m.trip?.reparto || '').trim().toUpperCase())
            .filter(Boolean))].sort();

        res.json({ agrupar, filas, totales, repartos });
    } catch (e: any) {
        console.error('GET /crates/control:', e);
        res.status(500).json({ error: e?.message || 'Error armando el control' });
    }
});

/** El historial del stock: con cuanto se arranco cada periodo, que se movio
 *  y con cuanto se termino. El saldo final de un periodo es el inicial del
 *  siguiente, asi que se puede mirar una fecha y saber cuantos habia.
 *
 *  GET /api/v1/crates/historial?agrupar=dia|mes|anio&desde=&hasta=&key= */
// ── PLANILLA DE CAJONES DE TRAFICO vs APP (ver planillaCajones.ts) ──────────
// La planilla vive en SharePoint y la carga Trafico a mano. Se baja cada vez
// que alguien la pide, salvo que se haya bajado hace menos de 5 minutos.
let _planillaCajones: { leida: number; buffer: Buffer; nombre?: string; modificado?: string; url?: string } | null = null;
async function planillaDeCajones(refrescar: boolean) {
    if (!refrescar && _planillaCajones && Date.now() - _planillaCajones.leida < 5 * 60_000) return _planillaCajones;
    const ruta = process.env.SP_PLANILLA_CAJONES || 'Operaciones/LOGISTICA/CONTROL CAJONES Y PALLET_ TRAFICO.xlsx';
    const r = await bajarArchivo(ruta);
    if (!r.ok || !r.buffer) throw new Error(`No se pudo leer la planilla de SharePoint (${ruta}): ${r.error || 'sin datos'}`);
    _planillaCajones = { leida: Date.now(), buffer: r.buffer, nombre: r.nombre, modificado: r.modificado, url: r.url };
    return _planillaCajones;
}

/** El primer dia en que algun chofer cargo cajones por tipo en la app. Antes
 *  de eso la app no los pedia: no hay con que comparar la planilla. */
let _appDesde: { valor: string | null; al: number } | null = null;
async function primerDiaConCajonesEnLaApp(): Promise<string | null> {
    if (_appDesde && Date.now() - _appDesde.al < 3600_000) return _appDesde.valor;
    const s = await prisma.stop.findFirst({
        where: { isReturnToBase: false, OR: TIPOS_DE_ENVASE.flatMap((t) => [{ [t.dej]: { not: null } }, { [t.rec]: { not: null } }]) as any },
        orderBy: { route: { date: 'asc' } },
        select: { route: { select: { date: true } } }
    });
    const valor = s?.route?.date ? new Date(new Date(s.route.date).getTime() - 3 * 3600_000).toISOString().slice(0, 10) : null;
    _appDesde = { valor, al: Date.now() };
    return valor;
}

/** GET /api/v1/cajones/planilla-vs-app?desde=AAAA-MM-DD&hasta=AAAA-MM-DD[&refrescar=1] */
app.get('/api/v1/cajones/planilla-vs-app', sesionOClave, async (req: any, res: any) => {
    try {
        const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const hoy = buenosAiresYmd();
        const desde = ymd(req.query.desde) || hoy.slice(0, 8) + '01';
        const hasta = ymd(req.query.hasta) || hoy;
        if (desde > hasta) return res.status(400).json({ error: 'La fecha desde es posterior a hasta' });

        const pl = await planillaDeCajones(String(req.query.refrescar || '') === '1');
        const lectura = leerPlanillaCajones(pl.buffer, desde, hasta);
        const patentesLibre = lectura.hojas.map((h) => h.patente).filter(Boolean) as string[];

        // Lo que cargaron los choferes: las paradas con envases de los viajes
        // de esos dias (el dia del viaje, en hora de Buenos Aires).
        const ini = new Date(`${desde}T03:00:00.000Z`);
        const fin = new Date(new Date(`${hasta}T03:00:00.000Z`).getTime() + 24 * 3600_000);
        const campos: any = {};
        for (const t of TIPOS_DE_ENVASE) { campos[t.dej] = true; campos[t.rec] = true; }
        const stops = await prisma.stop.findMany({
            where: {
                isReturnToBase: false,
                route: { trip: { is: { date: { gte: ini, lt: fin } } } },
                OR: TIPOS_DE_ENVASE.flatMap((t) => [{ [t.dej]: { not: null } }, { [t.rec]: { not: null } }]) as any
            },
            select: {
                ...campos, cratesDelivered: true, cratesRecovered: true,
                route: { select: { trip: { select: { id: true, date: true, reparto: true, assignedMobileUser: true, vehicle: true, driver: true } } } }
            }
        });
        const movs: MovimientoApp[] = [];
        let sinTipo = 0;
        for (const s of stops as any[]) {
            const t = s.route?.trip;
            if (!t || esCuentaDePrueba(t.assignedMobileUser) || esCuentaDePrueba(t.driver)) continue;
            const codigo = repartoDeViaje(t, patentesLibre);
            const fecha = new Date(new Date(t.date).getTime() - 3 * 3600_000).toISOString().slice(0, 10);
            let algo = false;
            for (const tipo of TIPOS_DE_ENVASE) {
                const d = Number(s[tipo.dej]) || 0, r = Number(s[tipo.rec]) || 0;
                if (!d && !r) continue;
                algo = true;
                movs.push({ codigo, fecha, tipo: tipo.clave as TipoPlanilla, dejados: d, recuperados: r, viajeId: t.id });
            }
            // Paradas viejas con el total pero sin el tipo: no se pueden comparar
            if (!algo && ((Number(s.cratesDelivered) || 0) || (Number(s.cratesRecovered) || 0))) sinTipo++;
        }
        const appDesde = await primerDiaConCajonesEnLaApp();
        const comp = compararCajones(lectura.filas, movs, lectura.hojas, appDesde);
        // ?agrupar=dia|mes|anio: los totales por periodo, sin el detalle de cada
        // dia de cada reparto (con un año entero seria mucho para nada).
        const agrupar = String(req.query.agrupar || '');
        if (agrupar === 'dia' || agrupar === 'mes' || agrupar === 'anio') {
            const periodos = agruparPorPeriodo(comp.repartos, agrupar);
            return res.json({
                desde, hasta, agrupar,
                planilla: { nombre: pl.nombre, url: pl.url, modificado: pl.modificado, leida: new Date(pl.leida).toISOString(), hojas: lectura.hojas, ignoradas: lectura.ignoradas },
                paradasSinTipo: sinTipo, tipos: comp.tipos, appDesde,
                repartos: comp.repartos.map((r) => ({ codigo: r.codigo, hoja: r.hoja, resumen: r.resumen, resumenSalida: r.resumenSalida, resumenEntrada: r.resumenEntrada })),
                periodos
            });
        }
        res.json({
            desde, hasta,
            planilla: {
                nombre: pl.nombre, url: pl.url, modificado: pl.modificado, leida: new Date(pl.leida).toISOString(),
                hojas: lectura.hojas, ignoradas: lectura.ignoradas
            },
            paradasSinTipo: sinTipo, appDesde,
            ...comp
        });
    } catch (e: any) {
        console.error('GET cajones/planilla-vs-app:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.get('/api/v1/crates/historial', async (req: any, res: any) => {
    try {
        const agrupar = String(req.query?.agrupar || 'mes').toLowerCase();
        if (!['dia', 'mes', 'anio'].includes(agrupar)) {
            return res.status(400).json({ error: 'agrupar tiene que ser dia, mes o anio' });
        }
        const { desde, hasta, key } = req.query || {};

        let typeId: number | null = null;
        if (key) {
            const tipo = await prisma.crateType.findUnique({ where: { key: String(key) } });
            typeId = tipo ? tipo.id : -1;
        }

        const where: any = {};
        if (typeId) where.typeId = typeId;
        const dDesde = desde ? new Date(String(desde) + 'T00:00:00') : null;
        if (desde || hasta) {
            where.fecha = {};
            if (dDesde) where.fecha.gte = dDesde;
            if (hasta) where.fecha.lte = new Date(String(hasta) + 'T23:59:59');
        }

        // Lo que habia ANTES del primer periodo. Sin esto los saldos arrancan
        // en cero y todo el historial queda corrido.
        const saldoAntes = await saldoAntesDe(prisma, dDesde, typeId);

        const movs = await prisma.crateMovement.findMany({
            where,
            orderBy: [{ fecha: 'asc' }, { id: 'asc' }],
            select: { fecha: true, cantidad: true, confirmado: true }
        });

        const filas = armarHistorial(movs as any, agrupar as any, saldoAntes);
        res.json({
            agrupar,
            saldoAntes,
            saldoHoy: filas.length ? filas[0].saldoFinal : saldoAntes,
            filas,
            tipo: key ? String(key) : null
        });
    } catch (e: any) {
        console.error('GET /crates/historial:', e);
        res.status(500).json({ error: e?.message || 'Error armando el historial' });
    }
});

/** Lo mismo que /crates/stock pero con la clave de servicio, para poder
 *  revisarlo sin iniciar sesion. Solo lee.
 *  POST /api/admin/cajones-stock { key } */
/** Carga los tipos de cajon que existen de verdad y su conteo, de una vez.
 *
 *  La pantalla deja hacerlo a mano: "+ Tipo" uno por uno y despues "Hacer
 *  inventario". Para arrancar de cero con ocho tipos eso son dieciseis pasos
 *  y la primera oportunidad de equivocarse. Esto hace lo mismo en un paso.
 *
 *  Cada tipo que no existe se crea; el que ya existe se respeta. Despues se
 *  asienta el conteo con el mismo camino que usa la pantalla, asi que la
 *  diferencia queda en el historial igual que si se hubiera cargado a mano.
 *
 *  `desactivar` da de baja los tipos que sobran: no se borran, porque borrar
 *  un tipo con movimientos deja el historial sin sentido. Dejan de aparecer
 *  para cargar y listo.
 *
 *  POST /api/admin/cajones-inventario
 *       { key, tipos: [{ nombre, contado }], desactivar?: [clave], nota?, dryRun? } */
app.post('/api/admin/cajones-inventario', async (req: any, res: any) => {
    const { key, tipos, desactivar, renombrar, nota, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });

    // Cambiarle el nombre visible a un tipo. La clave interna no se toca: es la
    // que ata los movimientos, y tocarla dejaria el historial colgando. Por eso
    // el nombre puede llevar tildes aunque la clave no.
    if (Array.isArray(renombrar) && renombrar.length) {
        const hechos: any[] = [];
        for (const r of renombrar as any[]) {
            const clave = String(r?.clave || '').trim();
            const nombre = String(r?.nombre || '').trim();
            if (!clave || !nombre) continue;
            const antes = await prisma.crateType.findUnique({ where: { key: clave } });
            if (!antes) { hechos.push({ clave, error: 'no existe' }); continue; }
            if (!dryRun) await prisma.crateType.update({ where: { key: clave }, data: { name: nombre } });
            hechos.push({ clave, antes: antes.name, ahora: nombre });
        }
        if (!Array.isArray(tipos) || !tipos.length) {
            return res.json({ dryRun: !!dryRun, renombrados: hechos });
        }
    }

    if (!Array.isArray(tipos) || !tipos.length) return res.status(400).json({ error: 'Falta "tipos"' });

    try {
        const existentes = await asegurarTiposDeCajon(prisma);
        const porClave = new Map(existentes.map((t: any) => [t.key, t]));
        const foto = await fotoDelStock(prisma);
        const stockPorClave = new Map(foto.map((f: any) => [f.key, f.stock]));

        const plan: any[] = [];
        for (const t of tipos as any[]) {
            const nombre = String(t?.nombre ?? '').trim();
            const contado = enteroDeCajones(t?.contado);
            if (!nombre) { plan.push({ nombre: t?.nombre, error: 'sin nombre' }); continue; }
            if (contado === null || contado < 0) { plan.push({ nombre, error: 'cantidad invalida' }); continue; }
            const clave = claveDeNombre(nombre);
            const ya: any = porClave.get(clave);
            const antes = ya ? (stockPorClave.get(clave) || 0) : 0;
            plan.push({
                nombre, clave, contado,
                esNuevo: !ya, antes, diferencia: contado - antes
            });
        }

        const bajas = (Array.isArray(desactivar) ? desactivar : [])
            .map((k: any) => String(k || '').trim())
            .filter((k: string) => porClave.has(k))
            .map((k: string) => ({ clave: k, nombre: (porClave.get(k) as any).name, stock: stockPorClave.get(k) || 0 }));

        if (dryRun) return res.json({ dryRun: true, plan, bajas });

        const malos = plan.filter((p: any) => p.error);
        if (malos.length) return res.status(400).json({ error: 'Hay tipos mal cargados', plan });

        // 1. Los tipos que faltan
        let orden = Math.max(-1, ...existentes.map((t: any) => Number(t.orden) || 0));
        for (const p of plan) {
            if (!p.esNuevo) continue;
            await prisma.crateType.create({ data: { key: p.clave, name: p.nombre, orden: ++orden } });
        }

        // 2. El conteo, por el mismo camino que la pantalla
        const hechos = await aplicarInventario(
            prisma,
            plan.map((p: any) => ({ key: p.clave, contado: p.contado })),
            quienCarga(req),
            String(nota || '').trim() || null
        );

        // 3. Los que sobran, de baja
        for (const b of bajas) {
            await prisma.crateType.update({ where: { key: b.clave }, data: { activo: false } });
        }

        await logAction(req, 'CREATE', 'CrateMovement', null,
            `Inventario inicial: ${hechos.length} tipo(s)`, null, { hechos, bajas });

        const despues = await fotoDelStock(prisma);
        res.json({
            ok: true,
            creados: plan.filter((p: any) => p.esNuevo).length,
            contados: hechos.length,
            dadosDeBaja: bajas.length,
            hechos,
            stock: despues.filter((f: any) => f.activo).map((f: any) => ({
                tipo: f.name, stock: f.stock, enLaCalle: f.enLaCalle, total: f.total
            }))
        });
    } catch (e: any) {
        console.error('cajones-inventario:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/cajones-stock', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const tipos = await fotoDelStock(prisma);
        const ultimos = await prisma.crateMovement.findMany({
            orderBy: [{ fecha: 'desc' }, { id: 'desc' }],
            take: 20,
            include: { type: { select: { key: true, name: true } }, trip: { select: { id: true, reparto: true } } }
        });
        res.json({ tipos, ultimosMovimientos: ultimos });
    } catch (e: any) {
        console.error('POST /admin/cajones-stock:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Crea un viaje con las paradas de una ruta predefinida (R1, R7, ...) y se lo
 *  asigna a un usuario de la app. Es el mismo alta que hace el operador en la
 *  web, pero sin pasar por el navegador.
 *  POST /api/admin/create-trip-from-template
 *  { key, reparto, mobileUser, date?: 'YYYY-MM-DD', vehicleType?, zone?, contractType?, dryRun? } */
app.post('/api/admin/create-trip-from-template', async (req: any, res: any) => {
    const { key, reparto, mobileUser, date, vehicleType, zone, contractType, businessUnit, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const nombre = String(reparto || '').trim();
        const usuarioApp = String(mobileUser || '').trim();
        if (!nombre || !usuarioApp) return res.status(400).json({ error: 'Faltan reparto y mobileUser' });
        const ymd = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? String(date) : buenosAiresYmd();
        const tenantId = 'default-tenant';

        const chofer = await findDriverUser(usuarioApp);
        if (!chofer) return res.status(404).json({ error: `No existe el usuario de app "${usuarioApp}"` });

        // Paradas de la plantilla, resueltas contra los clientes reales
        const plantillas = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true } });
        const hit = plantillas.find((t: any) => String(t.name).trim().toUpperCase() === nombre.toUpperCase());
        if (!hit) return res.status(404).json({ error: `No hay ruta predefinida "${nombre}"` });
        const template = await (prisma as any).routeTemplate.findUnique({
            where: { id: hit.id }, include: { stops: { orderBy: { sequence: 'asc' } } }
        });
        const clients = await prisma.client.findMany({ select: { id: true, name: true } });
        const byNorm = new Map<string, any>();
        for (const c of clients) {
            const n = normClientNameForMatch(c.name);
            if (n && !byNorm.has(n)) byNorm.set(n, c);
        }
        const clientIds: string[] = [];
        const paradas: any[] = [];
        const sinCliente: string[] = [];
        for (const st of template.stops as any[]) {
            const c = byNorm.get(normClientNameForMatch(st.name));
            if (c) { clientIds.push(c.id); paradas.push({ clientId: c.id, name: c.name }); }
            else sinCliente.push(st.name);
        }
        if (!clientIds.length) return res.status(400).json({ error: 'La plantilla no tiene paradas que coincidan con clientes cargados' });

        if (dryRun) return res.json({ dryRun: true, reparto: template.name, fecha: ymd, chofer: chofer.username, paradas, sinCliente });

        // El dia del viaje se guarda al mediodia de Buenos Aires, igual que la web
        const trip = await prisma.trip.create({
            data: {
                date: new Date(`${ymd}T15:00:00.000Z`),
                driver: chofer.fullName || chofer.username,
                assignedMobileUser: chofer.username,
                reparto: template.name,
                tripType: template.name,
                vehicleType: vehicleType ? String(vehicleType) : null,
                zone: zone ? String(zone) : null,
                // La unidad sale de la ruta predefinida. Se puede pisar a mano,
                // pero no se deja vacia: la ruta ya sabe de quien es.
                businessUnit: businessUnit ? String(businessUnit) : (template.businessUnit || null),
                contractType: contractType ? String(contractType) : 'Propio',
                status: 'PENDING',
                priority: '1'
            } as any
        });

        const route = await prisma.route.create({
            data: { tenantId, date: new Date(`${ymd}T15:00:00.000Z`), driverId: chofer.id, status: 'PLANNED', tripId: trip.id }
        });

        // Vuelta al deposito como ultima parada: sin ella el viaje no cierra solo
        const base = await ensureBaseClient(tenantId);
        if (base && clientIds[clientIds.length - 1] !== base.id) clientIds.push(base.id);
        // Cada parada se queda con la ruta de la que vino. Sin eso, despues
        // nadie puede decir de que unidad de negocio es: ni la hoja de ruta, ni
        // el reparto de horas, ni el exportable. El deposito no es de ninguna.
        await prisma.$transaction(clientIds.map((clientId, idx) => {
            const esBase = !!base && clientId === base.id && idx === clientIds.length - 1;
            return prisma.stop.create({
                data: {
                    routeId: route.id, clientId, sequence: idx + 1, status: 'PENDING',
                    ruta: esBase ? null : template.name,
                    isReturnToBase: esBase
                }
            });
        }));

        io.emit('trip:created', { trip });
        // Solo se avisa por un viaje que todavia no paso. Al completar un mes
        // cerrado se crean decenas de viajes viejos: avisarle al chofer de un
        // viaje que ya hizo no le sirve y le llena el celular.
        if (ymd >= buenosAiresYmd()) {
            notifyDriver(chofer.username, 'Nuevo viaje asignado', `Tenés un viaje asignado para ${ymd}`, { tripId: trip.id });
        }
        // Contrato y proveedor segun la ficha del chofer. El 'Propio' de arriba
        // es un valor por defecto, no una eleccion: por eso se pisa con la
        // ficha salvo que el que llamo haya mandado contractType a proposito.
        // Y si el dia ya paso y la ruta tiene ventana, queda cerrado. Sin esto,
        // los 91 viajes con que se completaron septiembre y octubre de 2026
        // nacieron en PENDING, sin proveedor y con sus paradas abiertas.
        let completado: any = null;
        try {
            completado = await completarViajeCreadoParaFechaPasada(prisma, trip.id, {
                ficha: (c) => loQueEsElChofer(c, ymd),
                pisarContratoConFicha: !contractType
            });
        } catch (e) { console.warn('create-trip-from-template: completar:', e); }
        res.json({
            ok: true, tripId: trip.id, routeId: route.id, fecha: ymd, reparto: template.name,
            chofer: chofer.username, paradas: clientIds.length, sinCliente, completado
        });
    } catch (e: any) {
        console.error('create-trip-from-template:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Los dias habiles (lunes a viernes) de un mes "2026-11". */
function diasHabilesDelMes(mes: string): string[] {
    const [anio, m] = mes.split('-').map(Number);
    const salida: string[] = [];
    const ultimo = new Date(Date.UTC(anio, m, 0)).getUTCDate();
    for (let d = 1; d <= ultimo; d++) {
        const f = new Date(Date.UTC(anio, m - 1, d, 12));
        if (f.getUTCDay() >= 1 && f.getUTCDay() <= 5) {
            salida.push(`${anio}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
        }
    }
    return salida;
}
const DIAS_SAM = ['DOMINGO', 'LUNES', 'MARTES', 'MIERCOLES', 'JUEVES', 'VIERNES', 'SABADO'];
function diaDeLaSemana(ymd: string): number {
    return new Date(`${ymd}T12:00:00.000Z`).getUTCDay();
}
function sinTildes(s: any): string {
    return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
}

/** El valor que mas se repite entre los viajes de referencia. Se usa el que
 *  mas aparece y no el ultimo: si un dia fue otro chofer de reemplazo, el
 *  habitual sigue siendo el habitual. */
function masRepetido(viajes: any[], campo: string): any {
    const cuenta = new Map<string, { v: any; n: number }>();
    for (const t of viajes) {
        const v = (t as any)[campo];
        if (v === null || v === undefined || v === '') continue;
        const k = String(v);
        const y = cuenta.get(k) || { v, n: 0 };
        y.n++;
        cuenta.set(k, y);
    }
    let mejor: { v: any; n: number } | null = null;
    for (const y of cuenta.values()) if (!mejor || y.n > mejor.n) mejor = y;
    return mejor ? mejor.v : null;
}

/** Completa un mes con los viajes que faltan, copiando los datos del mes
 *  anterior.
 *
 *  Cada reparto hace la ruta predefinida que se llama igual que el y, los dias
 *  que corresponde, tambien la SAM de ese dia ("SAM 3 MIERCOLES R13"). La
 *  unidad de negocio NO se copia del mes pasado: sale de las rutas, que es
 *  donde esta bien cargada.
 *
 *  Los datos de la gente (chofer, auxiliares) y del lugar (zona, localidad,
 *  subzona) salen de la ULTIMA SEMANA del mes de referencia que tenga viajes
 *  de ese reparto, tomando el valor que mas se repite.
 *
 *  POST /api/admin/crear-viajes-faltantes
 *  { key, mes: "2026-11", referencia?: "2026-10", repartos?: ["R18"], dryRun? } */
app.post('/api/admin/crear-viajes-faltantes', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const mes = String(req.body?.mes || '').trim();
    if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ error: 'Falta "mes" (YYYY-MM)' });
    const [anioM, numM] = mes.split('-').map(Number);
    const referencia = /^\d{4}-\d{2}$/.test(String(req.body?.referencia || ''))
        ? String(req.body.referencia)
        : `${numM === 1 ? anioM - 1 : anioM}-${String(numM === 1 ? 12 : numM - 1).padStart(2, '0')}`;
    const soloEstos: string[] = Array.isArray(req.body?.repartos)
        ? req.body.repartos.map((x: any) => sinTildes(x)).filter(Boolean) : [];
    const aplicar = req.body?.dryRun === false;

    try {
        const rango = (m: string) => {
            const [a, n] = m.split('-').map(Number);
            return { gte: new Date(Date.UTC(a, n - 1, 1)), lte: new Date(Date.UTC(a, n, 0, 23, 59, 59)) };
        };
        const campos = {
            id: true, date: true, reparto: true, driver: true, assignedMobileUser: true,
            auxiliar: true, auxiliar2: true, auxiliar3: true, zone: true, locality: true, subzona: true,
            contractType: true, provider: true, vehicleType: true, vehicle: true,
            isRefrigerated: true, vuelta: true, priority: true
        };
        const [delMes, deRef, plantillas, clientes] = await Promise.all([
            prisma.trip.findMany({ where: { date: rango(mes) }, select: { date: true, reparto: true } }),
            prisma.trip.findMany({ where: { date: rango(referencia) }, select: campos, orderBy: { date: 'asc' } }),
            (prisma as any).routeTemplate.findMany({ include: { stops: { orderBy: { sequence: 'asc' } } } }),
            prisma.client.findMany({ select: { id: true, name: true } })
        ]);

        const ymd = (d: any) => new Date(d).toISOString().slice(0, 10);
        const habiles = diasHabilesDelMes(mes);
        const yaEsta = new Set(delMes.map((t: any) => `${sinTildes(t.reparto)}|${ymd(t.date)}`));

        // Los repartos a completar: los que tuvieron viajes en la referencia.
        // Por defecto solo los R<numero>: lo demas (LIBRE, retiros) se carga a
        // mano cuando aparece, no todos los dias.
        const repartosRef = [...new Set(deRef.map((t: any) => sinTildes(t.reparto)).filter(Boolean))]
            .filter((r) => (soloEstos.length ? soloEstos.includes(r) : /^R\d+$/.test(r)))
            .sort((a, b) => (Number(a.slice(1)) || 0) - (Number(b.slice(1)) || 0));

        const porNombre = new Map<string, any>();
        for (const t of plantillas as any[]) porNombre.set(sinTildes(t.name), t);
        const porCliente = new Map<string, any>();
        for (const c of clientes) {
            const n = normClientNameForMatch(c.name);
            if (n && !porCliente.has(n)) porCliente.set(n, c);
        }
        // "SAM 4 MIECOLES R17" aparece escrito de las dos formas en los datos
        const plantillaSam = (reparto: string, dia: string) => {
            for (const [nombre, t] of porNombre) {
                if (!nombre.startsWith('SAM ')) continue;
                if (!nombre.endsWith(' ' + reparto)) continue;
                const d = sinTildes(dia);
                if (!(nombre.includes(d) || (d === 'MIERCOLES' && nombre.includes('MIECOLES')))) continue;
                // Las de una sola parada y sin unidad son cascaras vacias
                if ((t.stops || []).length < 2) continue;
                return t;
            }
            return null;
        };

        const plan: any[] = [], sinPlantilla: string[] = [], creados: any[] = [], fallados: any[] = [];
        for (const reparto of repartosRef) {
            const base = porNombre.get(reparto);
            if (!base) { sinPlantilla.push(reparto); continue; }
            const suyos = deRef.filter((t: any) => sinTildes(t.reparto) === reparto);
            // La ultima semana con viajes de ese reparto
            const ultimo = ymd(suyos[suyos.length - 1].date);
            const desde = new Date(new Date(`${ultimo}T12:00:00.000Z`).getTime() - 6 * 86400000);
            const semana = suyos.filter((t: any) => new Date(t.date) >= desde);
            const muestra = semana.length ? semana : suyos;
            const copia: any = {};
            for (const c of ['driver', 'assignedMobileUser', 'auxiliar', 'auxiliar2', 'auxiliar3',
                'zone', 'locality', 'subzona', 'contractType', 'provider', 'vehicleType', 'vehicle',
                'isRefrigerated', 'vuelta', 'priority']) copia[c] = masRepetido(muestra, c);

            for (const dia of habiles) {
                if (yaEsta.has(`${reparto}|${dia}`)) continue;
                const sam = plantillaSam(reparto, DIAS_SAM[diaDeLaSemana(dia)]);
                const rutas = [base, ...(sam ? [sam] : [])];
                // La parada con unidad propia en la ruta (el CPII 6 de Lomas en
                // el R22) va con esa unidad, y el viaje la suma.
                const unidades = [...new Set([
                    ...rutas.map((t: any) => String(t.businessUnit || '').trim()),
                    ...rutas.flatMap((t: any) => (t.stops || []).map((st: any) => String(st.businessUnit || '').trim().toUpperCase()))
                ].filter(Boolean))];
                const paradas: any[] = [];
                const sinCliente: string[] = [];
                for (const t of rutas) {
                    for (const st of (t.stops || [])) {
                        const c = porCliente.get(normClientNameForMatch(st.name));
                        if (c) paradas.push({ clientId: c.id, nombre: c.name, ruta: String(st.businessUnit || '').trim().toUpperCase() || t.name, propia: !!String(st.businessUnit || '').trim() });
                        else sinCliente.push(`${t.name}: ${st.name}`);
                    }
                }
                plan.push({
                    reparto, fecha: dia, diaSemana: DIAS_SAM[diaDeLaSemana(dia)],
                    rutas: rutas.map((t: any) => t.name),
                    unidadDeNegocio: unidades.join(', '),
                    chofer: copia.driver, usuarioApp: copia.assignedMobileUser,
                    auxiliar: [copia.auxiliar, copia.auxiliar2, copia.auxiliar3].filter(Boolean).join(' / ') || null,
                    localidad: copia.zone, subzona: copia.subzona,
                    contrato: copia.contractType, proveedor: copia.provider,
                    paradas: paradas.length, sinCliente,
                    _copia: copia, _paradas: paradas
                });
            }
        }

        if (!aplicar) {
            return res.json({
                dryRun: true, mes, referencia,
                repartos: repartosRef, sinPlantilla,
                viajesACrear: plan.length,
                porReparto: Object.fromEntries(repartosRef.map((r) => [r, plan.filter((p) => p.reparto === r).length])),
                detalle: plan.map(({ _copia, _paradas, ...x }) => x)
            });
        }

        const tenantId = 'default-tenant';
        const deposito = await ensureBaseClient(tenantId);
        for (const p of plan) {
            try {
                const cuando = new Date(`${p.fecha}T15:00:00.000Z`);
                const c = p._copia;
                const trip = await prisma.trip.create({
                    data: {
                        date: cuando, reparto: p.reparto, tripType: p.reparto,
                        rutas: p.rutas as any,
                        businessUnit: p.unidadDeNegocio || null,
                        driver: c.driver || null, assignedMobileUser: c.assignedMobileUser || null,
                        auxiliar: c.auxiliar || null, auxiliar2: c.auxiliar2 || null, auxiliar3: c.auxiliar3 || null,
                        zone: c.zone || null, locality: c.locality || null, subzona: c.subzona || null,
                        contractType: c.contractType || 'Propio', provider: c.provider || null,
                        vehicleType: c.vehicleType || null, vehicle: c.vehicle || null,
                        isRefrigerated: c.isRefrigerated ?? null, vuelta: c.vuelta ?? null,
                        priority: c.priority || '1',
                        status: 'PENDING',
                        // Con una parada de otra unidad las horas por unidad salen del
                        // horario de cada parada, no de los tramos (ver Trip.unidadesAMano)
                        ...(p._paradas.some((st: any) => st.propia) ? { unidadesAMano: true } : {})
                    } as any
                });
                const chofer = c.assignedMobileUser ? await findDriverUser(String(c.assignedMobileUser)) : null;
                const route = await prisma.route.create({
                    data: { tenantId, date: cuando, driverId: chofer ? chofer.id : null, status: 'PLANNED', tripId: trip.id } as any
                });
                const lista = [...p._paradas];
                if (deposito) lista.push({ clientId: deposito.id, nombre: deposito.name, ruta: null });
                await prisma.$transaction(lista.map((st: any, i: number) => prisma.stop.create({
                    data: {
                        routeId: route.id, clientId: st.clientId, sequence: i + 1, status: 'PENDING',
                        ruta: st.ruta, isReturnToBase: !st.ruta
                    }
                })));
                creados.push({ tripId: trip.id, reparto: p.reparto, fecha: p.fecha, paradas: lista.length, rutas: p.rutas });
            } catch (e: any) {
                fallados.push({ reparto: p.reparto, fecha: p.fecha, motivo: e?.message || 'error' });
            }
        }
        // Los viajes del mes copian contrato y proveedor del mes anterior; si
        // quedo alguno tercerizado sin proveedor, lo pone la ficha del chofer.
        // Los dias que ya pasaron se cierran si la ruta tiene ventana; recien
        // creados no la tienen, asi que quedan listos para cuando se cargue.
        const completados: any[] = [];
        for (const c of creados) {
            try {
                const r = await completarViajeCreadoParaFechaPasada(prisma, c.tripId, {
                    ficha: (ch) => loQueEsElChofer(ch, c.fecha)
                });
                if (r.cambios.contractType || r.cambios.provider || r.cambios.viajeCerrado) completados.push(r);
            } catch (e: any) {
                fallados.push({ reparto: c.reparto, fecha: c.fecha, motivo: 'completar: ' + (e?.message || 'error') });
            }
        }
        await logAction(req, 'CREATE', 'trip', 0, `${creados.length} viajes de ${mes} creados desde ${referencia}`, null,
            { mes, referencia, creados: creados.length, fallados: fallados.length });
        res.json({ ok: true, mes, referencia, creados: creados.length, fallados, detalle: creados, completados });
    } catch (e: any) {
        console.error('crear-viajes-faltantes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le agrega una ruta predefinida a viajes que ya existen.
 *
 *  Las paradas de la plantilla se meten ANTES de la vuelta al deposito, cada
 *  una marcada con el nombre de la ruta: de ahi salen despues la unidad de
 *  negocio de cada parada, el reparto de horas y los bloques de la hoja de
 *  ruta. La unidad del viaje pasa a ser la union de las dos.
 *
 *  POST /api/admin/agregar-ruta-a-viajes
 *  { key, plantilla: "CDI DIARIO", ids?: [1,2], mes?: "2026-11", reparto?: "R22", dryRun } */
app.post('/api/admin/agregar-ruta-a-viajes', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const nombrePlantilla = String(req.body?.plantilla || '').trim();
    if (!nombrePlantilla) return res.status(400).json({ error: 'Falta "plantilla"' });
    const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isFinite) : [];
    const mes = String(req.body?.mes || '').trim();
    const reparto = String(req.body?.reparto || '').trim();
    if (!ids.length && !(mes && reparto)) {
        return res.status(400).json({ error: 'Falta "ids", o "mes" y "reparto"' });
    }
    const aplicar = req.body?.dryRun === false;

    try {
        const plantillas = await (prisma as any).routeTemplate.findMany({ include: { stops: { orderBy: { sequence: 'asc' } } } });
        const plantilla = plantillas.find((t: any) => sinTildes(t.name) === sinTildes(nombrePlantilla));
        if (!plantilla) return res.status(404).json({ error: `No existe la ruta predefinida "${nombrePlantilla}"` });

        const clientes = await prisma.client.findMany({ select: { id: true, name: true } });
        const porNombre = new Map<string, any>();
        for (const c of clientes) {
            const n = normClientNameForMatch(c.name);
            if (n && !porNombre.has(n)) porNombre.set(n, c);
        }
        const nuevas: any[] = [], sinCliente: string[] = [];
        for (const st of (plantilla.stops || [])) {
            const c = porNombre.get(normClientNameForMatch(st.name));
            if (c) nuevas.push(c); else sinCliente.push(st.name);
        }
        if (!nuevas.length) return res.status(400).json({ error: 'Ninguna parada de la plantilla coincide con un cliente' });

        let donde: any;
        if (ids.length) donde = { id: { in: ids } };
        else {
            const [a, n] = mes.split('-').map(Number);
            donde = {
                date: { gte: new Date(Date.UTC(a, n - 1, 1)), lte: new Date(Date.UTC(a, n, 0, 23, 59, 59)) },
                reparto: { equals: reparto, mode: 'insensitive' }
            };
        }
        const viajes = await prisma.trip.findMany({
            where: donde,
            select: {
                id: true, date: true, reparto: true, businessUnit: true, rutas: true,
                linkedRoute: { select: { id: true, stops: { orderBy: { sequence: 'asc' }, select: { id: true, sequence: true, ruta: true, isReturnToBase: true, clientId: true } } } }
            },
            orderBy: { date: 'asc' }
        });

        const plan: any[] = [], saltados: any[] = [], hechos: any[] = [], fallados: any[] = [];
        for (const t of viajes as any[]) {
            const ruta = t.linkedRoute;
            if (!ruta) { saltados.push({ id: t.id, motivo: 'el viaje no tiene ruta creada' }); continue; }
            const stops = ruta.stops || [];
            if (stops.some((p: any) => sinTildes(p.ruta) === sinTildes(plantilla.name))) {
                saltados.push({ id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10), motivo: 'ya la tiene' });
                continue;
            }
            const unidades = [...new Set([
                ...String(t.businessUnit || '').split(',').map((x) => x.trim()).filter(Boolean),
                ...(plantilla.businessUnit ? [String(plantilla.businessUnit).trim()] : [])
            ])];
            const rutasAhora = Array.isArray(t.rutas) ? t.rutas.map(String) : (t.reparto ? [t.reparto] : []);
            plan.push({
                id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10), reparto: t.reparto,
                paradasAntes: stops.length, paradasDespues: stops.length + nuevas.length,
                unidadAntes: t.businessUnit || '', unidadDespues: unidades.join(', '),
                rutasDespues: [...new Set([...rutasAhora, plantilla.name])],
                _stops: stops, _routeId: ruta.id, _unidades: unidades.join(', ')
            });
        }

        if (!aplicar) {
            return res.json({
                dryRun: true, plantilla: plantilla.name, unidadDeLaPlantilla: plantilla.businessUnit || null,
                paradasQueAgrega: nuevas.map((c) => c.name), sinCliente,
                viajesAModificar: plan.length, saltados,
                detalle: plan.map(({ _stops, _routeId, _unidades, ...x }) => x)
            });
        }

        for (const p of plan) {
            try {
                // Las paradas nuevas van antes de la vuelta al deposito, que
                // siempre cierra el viaje.
                const previas = p._stops.filter((x: any) => !x.isReturnToBase);
                const base = p._stops.filter((x: any) => x.isReturnToBase);
                let n = 0;
                await prisma.$transaction([
                    ...previas.map((x: any) => prisma.stop.update({ where: { id: x.id }, data: { sequence: ++n } })),
                    ...nuevas.map((c: any) => prisma.stop.create({
                        data: { routeId: p._routeId, clientId: c.id, sequence: ++n, status: 'PENDING', ruta: plantilla.name, isReturnToBase: false }
                    })),
                    ...base.map((x: any) => prisma.stop.update({ where: { id: x.id }, data: { sequence: ++n } })),
                    prisma.trip.update({
                        where: { id: p.id },
                        data: { businessUnit: p._unidades || null, rutas: p.rutasDespues as any }
                    })
                ]);
                hechos.push({ id: p.id, fecha: p.fecha, paradas: n, unidad: p._unidades });
            } catch (e: any) {
                fallados.push({ id: p.id, fecha: p.fecha, motivo: e?.message || 'error' });
            }
        }
        await logAction(req, 'UPDATE', 'trip', 0, `ruta ${plantilla.name} agregada a ${hechos.length} viajes`, null,
            { plantilla: plantilla.name, viajes: hechos.length });
        res.json({ ok: true, plantilla: plantilla.name, modificados: hechos.length, saltados, fallados, detalle: hechos });
    } catch (e: any) {
        console.error('agregar-ruta-a-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cambia el nombre de una ruta en todos lados donde quedo escrito.
 *
 *  El nombre de una ruta vive en tres lugares, y si no coinciden la misma
 *  ruta se cuenta dos veces en los reportes y en el reparto de horas:
 *    - trip.reparto  (como se llama el viaje)
 *    - trip.rutas    (la lista de rutas que lleva ese viaje)
 *    - stop.ruta     (de que ruta es cada parada)
 *
 *  Hizo falta para "SAM 4 MIECOLES R17", que esta escrito sin la R en algunos
 *  viajes. El codigo lo tolera en dos lugares, pero conviven dos nombres para
 *  la misma ruta.
 *
 *  Compara sin tildes y sin mayusculas, asi que sirve igual para unificar
 *  acentos. No crea nada: solo reescribe lo que ya existe.
 *
 *  POST /api/admin/renombrar-ruta { key, de, a, dryRun? } */
app.post('/api/admin/renombrar-ruta', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const de = String(req.body?.de || '').trim();
    const a = String(req.body?.a || '').trim();
    if (!de || !a) return res.status(400).json({ error: 'Faltan "de" y "a"' });
    if (sinTildes(de) === sinTildes(a) && de === a) return res.status(400).json({ error: '"de" y "a" son el mismo texto' });
    const aplicar = req.body?.dryRun === false;

    try {
        const viajes = await prisma.trip.findMany({
            select: { id: true, date: true, reparto: true, rutas: true, tripType: true },
            orderBy: { date: 'asc' }
        });
        const paradas = await prisma.stop.findMany({
            where: { ruta: { not: null } },
            select: { id: true, ruta: true, routeId: true }
        });

        const esEl = (x: any) => !!x && sinTildes(String(x)) === sinTildes(de);
        const tocaViaje: any[] = [];
        for (const t of viajes as any[]) {
            const rutasAhora = Array.isArray(t.rutas) ? t.rutas.map(String) : null;
            const cambiaReparto = esEl(t.reparto);
            const cambiaTipo = esEl(t.tripType);
            const cambiaRutas = !!rutasAhora && rutasAhora.some(esEl);
            if (!cambiaReparto && !cambiaRutas && !cambiaTipo) continue;
            tocaViaje.push({
                id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: cambiaReparto ? { antes: t.reparto, despues: a } : null,
                rutas: cambiaRutas ? { antes: rutasAhora, despues: rutasAhora!.map((x: string) => (esEl(x) ? a : x)) } : null,
                tripType: cambiaTipo ? { antes: t.tripType, despues: a } : null
            });
        }
        const tocaParada = paradas.filter((p: any) => esEl(p.ruta));

        if (!aplicar) {
            return res.json({
                dryRun: true, de, a,
                viajes: tocaViaje.length, paradas: tocaParada.length,
                detalle: tocaViaje
            });
        }

        for (const v of tocaViaje) {
            const data: any = {};
            if (v.reparto) data.reparto = a;
            if (v.tripType) data.tripType = a;
            if (v.rutas) data.rutas = v.rutas.despues;
            await prisma.trip.update({ where: { id: v.id }, data });
        }
        if (tocaParada.length) {
            await prisma.stop.updateMany({ where: { id: { in: tocaParada.map((p: any) => p.id) } }, data: { ruta: a } });
        }
        await logAction(req, 'UPDATE', 'trip', 0, `ruta "${de}" renombrada a "${a}"`, { de }, { a, viajes: tocaViaje.length, paradas: tocaParada.length });
        res.json({ ok: true, de, a, viajes: tocaViaje.length, paradas: tocaParada.length, detalle: tocaViaje });
    } catch (e: any) {
        console.error('renombrar-ruta:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Lista los clientes con su direccion (solo lectura, para auditar o comparar
 *  contra una planilla). GET /api/admin/clients-dump?key=...&q= */
app.get('/api/admin/clients-dump', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const q = String(req.query.q || '').trim();
        const clients = await prisma.client.findMany({
            where: q ? { name: { contains: q, mode: 'insensitive' } } : undefined,
            select: { id: true, name: true, address: true, localidad: true, partido: true, latitude: true, longitude: true, businessUnits: true },
            orderBy: { name: 'asc' }
        });
        res.json({ total: clients.length, clients });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Auditoria de los viajes de un mes: los 19 controles que en octubre 2026 se
 *  corrieron con un script de afuera, adentro del sistema. Solo lee.
 *
 *  GET /api/admin/auditoria-mes?key=...&mes=2026-10
 *      &solo=Tarifa,Duplicados   (opcional: deja solo esos controles; vale el
 *                                 principio del nombre, "parada" trae los 4 de paradas)
 *
 *  Devuelve { mes, anio, viajes, paradas,
 *             resumen: [{ control, hallazgos, viajes, queSignifica }],   // de mayor a menor
 *             hallazgos: [{ control, viaje, fecha, reparto, chofer, contrato, valor, horas, detalle, dato }] } */
app.get('/api/admin/auditoria-mes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const m = /^(\d{4})-(\d{1,2})$/.exec(String(req.query.mes || '').trim());
        if (!m) return res.status(400).json({ error: 'Falta mes=AAAA-MM (ej. 2026-10)' });
        const anio = Number(m[1]), mes = Number(m[2]);
        if (mes < 1 || mes > 12) return res.status(400).json({ error: 'Mes invalido: ' + req.query.mes });

        const informe = await auditarMes(prisma, anio, mes);
        const solo = String(req.query.solo || '').split(',').map((s: string) => s.trim()).filter(Boolean);
        res.json(solo.length ? filtrarInforme(informe, solo) : informe);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Corrige direcciones de clientes en lote, con copia de respaldo previa.
 *  Al cambiar la direccion se borran las coordenadas viejas (quedaban apuntando
 *  al lugar equivocado); se vuelven a geocodificar cuando haga falta.
 *  POST /api/admin/update-client-addresses { key, updates: [{id, address, localidad?}], dryRun? } */
/** Pone coordenadas ya resueltas en los establecimientos.
 *
 *  Hace falta porque los dos geocodificadores que usan OpenStreetMap
 *  (Overpass para esquinas, Nominatim para el resto) no contestan desde el
 *  servidor, pero si desde afuera. Asi se puede resolver la direccion donde
 *  haya salida a internet y traer el resultado para guardarlo.
 *
 *  Un establecimiento mal ubicado manda al chofer al lugar equivocado, asi que
 *  no entra cualquier par de numeros:
 *   - tiene que caer dentro del AMBA,
 *   - el que ya tiene ubicacion no se pisa salvo que se pida de prepo.
 *  Antes de escribir guarda como estaba todo, por si hay que volver.
 *
 *  POST /api/admin/clientes-set-coordenadas
 *       { key, coords: [{ id, lat, lon, origen? }], dryRun?, pisar? } */
/** Donde estuvo el camion cuando el chofer marco esta parada.
 *
 *  Para un establecimiento al que nadie le cargo la direccion, el rastro del
 *  GPS es lo unico que dice donde queda de verdad. Se juntan los puntos de
 *  todas las visitas y se buscan los que estan quietos: un camion parado
 *  varios minutos en el mismo lugar esta entregando.
 *
 *  OJO: esto NO vale si el chofer cerro la parada desde otro lado (pasa
 *  cuando marca varias juntas al volver al deposito). Por eso devuelve las
 *  visitas una por una, con su hora y su velocidad, para poder mirarlas
 *  antes de creerles.
 *
 *  Solo lee. No escribe ninguna coordenada.
 *  POST /api/admin/rastro-de-parada { key, nombres: ["J. LUCECITAS", ...] } */
app.post('/api/admin/rastro-de-parada', async (req: any, res: any) => {
    const { key, nombres } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(nombres) || !nombres.length) return res.status(400).json({ error: 'Faltan nombres' });

    const hhmm = (d: Date | null) => d
        ? new Date(d).toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires',
            day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
        : '--';
    /** Metros entre dos puntos. */
    const metros = (a: any, b: any) => {
        const R = 6371000, g = Math.PI / 180;
        const dLat = (b.lat - a.lat) * g, dLon = (b.lon - a.lon) * g;
        const x = Math.sin(dLat / 2) ** 2
            + Math.cos(a.lat * g) * Math.cos(b.lat * g) * Math.sin(dLon / 2) ** 2;
        return 2 * R * Math.asin(Math.sqrt(x));
    };

    try {
        const clientes = await prisma.client.findMany({
            select: { id: true, name: true, latitude: true, longitude: true }
        });
        const buscados = nombres.map((n: any) => normClientNameForMatch(n));
        const elegidos = clientes.filter((c) => buscados.includes(normClientNameForMatch(c.name)));
        if (!elegidos.length) return res.json({ error: 'Ninguno de esos nombres esta en el directorio' });

        const salida: any[] = [];
        for (const c of elegidos) {
            const paradas = await prisma.stop.findMany({
                where: { clientId: c.id, actualArrival: { not: null } },
                orderBy: { actualArrival: 'desc' },
                take: 40,
                select: {
                    actualArrival: true, actualDeparture: true,
                    route: { select: { id: true, trip: { select: { id: true, reparto: true, driver: true } } } }
                }
            });

            const visitas: any[] = [];
            for (const p of paradas as any[]) {
                if (!p.route?.id) continue;
                const desde = new Date(new Date(p.actualArrival).getTime() - 3 * 60000);
                const hasta = new Date(new Date(p.actualDeparture || p.actualArrival).getTime() + 3 * 60000);
                const puntos = await prisma.deviceLocation.findMany({
                    where: { routeId: p.route.id, timestamp: { gte: desde, lte: hasta } },
                    orderBy: { timestamp: 'asc' },
                    select: { latitude: true, longitude: true, speed: true, accuracy: true, timestamp: true }
                });
                if (!puntos.length) continue;
                // El centro de lo que se quedo quieto
                const quietos = puntos.filter((x: any) => x.speed == null || x.speed < 1.5);
                const base = quietos.length ? quietos : puntos;
                const lat = base.reduce((a: number, x: any) => a + x.latitude, 0) / base.length;
                const lon = base.reduce((a: number, x: any) => a + x.longitude, 0) / base.length;
                const disperso = Math.max(0, ...base.map((x: any) => metros({ lat, lon }, { lat: x.latitude, lon: x.longitude })));
                visitas.push({
                    viaje: p.route.trip?.id, reparto: p.route.trip?.reparto, chofer: p.route.trip?.driver,
                    cuando: hhmm(p.actualArrival),
                    puntos: puntos.length, quietos: quietos.length,
                    lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)),
                    dispersionM: Math.round(disperso)
                });
            }

            // Si varias visitas caen en el mismo lugar, ese lugar es el bueno
            let propuesta: any = null;
            const firmes = visitas.filter((v) => v.dispersionM <= 150 && v.quietos >= 2);
            if (firmes.length >= 2) {
                const lat = firmes.reduce((a, v) => a + v.lat, 0) / firmes.length;
                const lon = firmes.reduce((a, v) => a + v.lon, 0) / firmes.length;
                const entreSi = Math.max(0, ...firmes.map((v) => metros({ lat, lon }, v)));
                propuesta = {
                    lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)),
                    visitasQueCoinciden: firmes.length, separacionM: Math.round(entreSi),
                    confiable: entreSi <= 120
                };
            }

            salida.push({
                nombre: c.name,
                yaUbicada: c.latitude != null && c.longitude != null,
                visitasConRastro: visitas.length,
                propuesta,
                visitas: visitas.slice(0, 15)
            });
        }

        res.json({ resultados: salida });
    } catch (e: any) {
        console.error('rastro-de-parada:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/clientes-set-coordenadas', async (req: any, res: any) => {
    const { key, coords, dryRun, pisar } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(coords) || !coords.length) return res.status(400).json({ error: 'Falta "coords"' });

    // El mismo recuadro que usan los geocodificadores de aca.
    const [oesteX, surX, esteX, norteX] = GEO_BBOX_AMBA.split(',').map(Number);

    try {
        const ids = coords.map((c: any) => String(c?.id));
        const actuales = await prisma.client.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true, address: true, latitude: true, longitude: true }
        });
        const porId = new Map(actuales.map((c) => [c.id, c]));

        const cambios: any[] = [], rechazados: any[] = [];
        for (const c of coords as any[]) {
            const actual: any = porId.get(String(c?.id));
            if (!actual) { rechazados.push({ id: c?.id, motivo: 'no existe ese establecimiento' }); continue; }
            const lat = Number(c?.lat), lon = Number(c?.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
                rechazados.push({ id: actual.id, name: actual.name, motivo: 'coordenadas que no son numeros' }); continue;
            }
            if (lat < surX || lat > norteX || lon < oesteX || lon > esteX) {
                rechazados.push({ id: actual.id, name: actual.name, motivo: `cae fuera del AMBA (${lat}, ${lon})` }); continue;
            }
            if (actual.latitude != null && actual.longitude != null && !pisar) {
                rechazados.push({ id: actual.id, name: actual.name, motivo: 'ya tiene ubicacion; mandar pisar:true para cambiarla' }); continue;
            }
            cambios.push({ id: actual.id, name: actual.name, direccion: actual.address, lat, lon, origen: c?.origen || null });
        }

        if (dryRun) return res.json({ dryRun: true, cambian: cambios.length, cambios, rechazados });

        const respaldo = `clients_coords_backup_${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await prisma.appSettings.create({ data: { key: respaldo, value: JSON.stringify(actuales) } });

        for (const c of cambios) {
            await prisma.client.update({ where: { id: c.id }, data: { latitude: c.lat, longitude: c.lon } });
        }
        if (cambios.length) {
            await logAction(req, 'UPDATE', 'Client', cambios.map((c: any) => c.id).join(','),
                `ubicacion puesta en ${cambios.length} establecimiento(s)`, null,
                { respaldo, detalle: cambios.slice(0, 300) });
        }

        res.json({ ok: true, ubicados: cambios.length, rechazados, respaldo, cambios: cambios.slice(0, 300) });
    } catch (e: any) {
        console.error('clientes-set-coordenadas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/update-client-addresses', async (req: any, res: any) => {
    const { key, updates, dryRun, keepCoords } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(updates) || !updates.length) return res.status(400).json({ error: 'Falta updates' });
    try {
        const ids = updates.map((u: any) => String(u.id));
        const actuales = await prisma.client.findMany({
            where: { id: { in: ids } },
            select: { id: true, name: true, address: true, localidad: true, latitude: true, longitude: true }
        });
        const porId = new Map(actuales.map((c) => [c.id, c]));
        const cambios: any[] = [], sinCliente: string[] = [], iguales: any[] = [];
        for (const u of updates as any[]) {
            const c = porId.get(String(u.id));
            if (!c) { sinCliente.push(String(u.id)); continue; }
            const nueva = String(u.address || '').trim();
            if (!nueva) continue;
            if ((c.address || '').trim() === nueva) { iguales.push({ id: c.id, name: c.name }); continue; }
            cambios.push({ id: c.id, name: c.name, antes: c.address, ahora: nueva, localidad: u.localidad ?? c.localidad });
        }
        if (dryRun) return res.json({ dryRun: true, cambios, iguales: iguales.length, sinCliente });

        const backupKey = `clients_address_backup_${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await prisma.appSettings.create({
            data: { key: backupKey, value: JSON.stringify(actuales) }
        });
        for (const c of cambios) {
            await prisma.client.update({
                where: { id: c.id },
                data: {
                    address: c.ahora,
                    ...(c.localidad ? { localidad: c.localidad } : {}),
                    // Coordenadas viejas = direccion vieja. Se limpian salvo que se pida lo contrario.
                    ...(keepCoords ? {} : { latitude: null, longitude: null })
                }
            });
        }
        res.json({ ok: true, actualizados: cambios.length, iguales: iguales.length, sinCliente, backupKey, cambios });
    } catch (e: any) {
        console.error('update-client-addresses:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Separa establecimientos homonimos que compartian una sola ficha (la misma
 *  escuela numerada existe en dos municipios). Crea la ficha nueva y la deja
 *  apuntada en la ruta predefinida que corresponde, sin tocar el orden.
 *  POST /api/admin/split-template-client
 *  { key, dryRun?, repoint?, items: [{ templateName, oldStopName, newClientName, address, partido?, localidad? }] } */
app.post('/api/admin/split-template-client', async (req: any, res: any) => {
    const { key, items, dryRun, repoint } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Falta items' });
    try {
        const tenantId = 'default-tenant';
        const { start: hoyStart } = utcDayRange(buenosAiresYmd());
        const hechos: any[] = [], problemas: any[] = [];
        for (const it of items as any[]) {
            const tplName = String(it.templateName || '').trim();
            const oldName = String(it.oldStopName || '').trim();
            const newName = String(it.newClientName || '').trim();
            const address = String(it.address || '').trim();
            if (!tplName || !oldName || !newName || !address) { problemas.push({ it, error: 'faltan datos' }); continue; }

            const tpls = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true } });
            const tpl = tpls.find((t: any) => normClientNameForMatch(t.name) === normClientNameForMatch(tplName));
            if (!tpl) { problemas.push({ templateName: tplName, error: 'no existe la ruta predefinida' }); continue; }
            const stops = await (prisma as any).routeStopTemplate.findMany({ where: { routeTemplateId: tpl.id } });
            const stop = stops.find((s: any) => normClientNameForMatch(s.name) === normClientNameForMatch(oldName));
            if (!stop) { problemas.push({ templateName: tplName, oldStopName: oldName, error: 'la parada no esta en esa ruta' }); continue; }

            const viejo = await prisma.client.findFirst({ where: { name: { equals: oldName, mode: 'insensitive' } } });
            let nuevo = await prisma.client.findFirst({ where: { name: { equals: newName, mode: 'insensitive' } } });

            // Rutas futuras que todavia apuntan a la ficha compartida
            const futuras = viejo ? await prisma.stop.findMany({
                where: {
                    clientId: viejo.id, status: 'PENDING',
                    route: { date: { gte: hoyStart }, actualStartTime: null, trip: { reparto: { equals: tpl.name, mode: 'insensitive' } } }
                },
                select: { id: true }
            }) : [];

            if (dryRun) {
                hechos.push({ template: tpl.name, parada: stop.name, fichaNueva: newName, yaExistia: !!nuevo, direccion: address, paradasFuturas: futuras.length });
                continue;
            }
            if (!nuevo) {
                nuevo = await prisma.client.create({
                    data: {
                        tenantId, name: newName, address,
                        partido: it.partido ? String(it.partido) : null,
                        localidad: it.localidad ? String(it.localidad) : null,
                        serviceTime: viejo?.serviceTime ?? 15,
                        tipo: viejo?.tipo ?? null
                    } as any
                });
            } else if ((nuevo.address || '').trim() !== address) {
                nuevo = await prisma.client.update({ where: { id: nuevo.id }, data: { address } });
            }
            await (prisma as any).routeStopTemplate.update({ where: { id: stop.id }, data: { name: newName } });
            let repuntadas = 0;
            if (repoint && futuras.length) {
                const r = await prisma.stop.updateMany({ where: { id: { in: futuras.map((f) => f.id) } }, data: { clientId: nuevo.id } });
                repuntadas = r.count;
            }
            hechos.push({ template: tpl.name, paradaAntes: oldName, paradaAhora: newName, clientId: nuevo.id, direccion: address, paradasFuturasRepuntadas: repuntadas });
        }
        res.json({ dryRun: !!dryRun, hechos, problemas });
    } catch (e: any) {
        console.error('split-template-client:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Limpia fichas de establecimientos duplicadas. Si no las usa ninguna parada
 *  ni ruta predefinida, las borra; si quedaron en viajes viejos, las renombra a
 *  "NO USAR - ..." para que nadie las elija por error.
 *  POST /api/admin/cleanup-clients { key, ids: [...], dryRun? } */
app.post('/api/admin/cleanup-clients', async (req: any, res: any) => {
    const { key, ids, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Falta ids' });
    try {
        const resultado: any[] = [];
        const plantillas = await (prisma as any).routeStopTemplate.findMany({ select: { name: true } });
        for (const rawId of ids as string[]) {
            const c = await prisma.client.findUnique({ where: { id: String(rawId) } });
            if (!c) { resultado.push({ id: rawId, estado: 'no existe' }); continue; }
            const usos = await prisma.stop.count({ where: { clientId: c.id } });
            const enPlantilla = plantillas.some((t: any) => normClientNameForMatch(t.name) === normClientNameForMatch(c.name));
            if (enPlantilla) { resultado.push({ id: c.id, name: c.name, estado: 'NO se toca: la usa una ruta predefinida' }); continue; }
            if (dryRun) { resultado.push({ id: c.id, name: c.name, paradas: usos, accion: usos ? 'renombrar' : 'borrar' }); continue; }
            if (usos === 0) {
                await prisma.client.delete({ where: { id: c.id } });
                resultado.push({ id: c.id, name: c.name, estado: 'borrada' });
            } else {
                const nuevoNombre = c.name.startsWith('NO USAR') ? c.name : `NO USAR - ${c.name}`;
                await prisma.client.update({ where: { id: c.id }, data: { name: nuevoNombre } });
                resultado.push({ id: c.id, name: nuevoNombre, paradas: usos, estado: 'renombrada (la usan viajes viejos)' });
            }
        }
        res.json({ dryRun: !!dryRun, resultado });
    } catch (e: any) {
        console.error('cleanup-clients:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Ubica en el mapa a los establecimientos que no tienen coordenadas, usando
 *  Mapbox y la direccion cargada. Es exigente a proposito: verifica que la calle
 *  que devuelve Mapbox sea la pedida y que caiga dentro del municipio. Si no,
 *  la deja sin ubicar: un pin mal puesto manda al chofer al lugar equivocado.
 *  POST /api/admin/geocode-clients { key, dryRun?, limit?, ids? } */
const GEO_LOCALIDADES: Array<[string, string]> = [
    ['LANUS', 'Lanús'], ['MONTE CHINGOLO', 'Lanús'], ['REMEDIOS DE ESCALADA', 'Lanús'], ['GERLI', 'Lanús'],
    ['VALENTIN ALSINA', 'Lanús'], ['VILLA CARAZA', 'Lanús'], ['VILLA DIAMANTE', 'Lanús'],
    ['LOMAS DE ZAMORA', 'Lomas de Zamora'], ['BANFIELD', 'Lomas de Zamora'], ['TEMPERLEY', 'Lomas de Zamora'],
    ['PARQUE BARON', 'Lomas de Zamora'], ['VILLA FIORITO', 'Lomas de Zamora'], ['INGENIERO BUDGE', 'Lomas de Zamora'],
    ['DON ORIONE', 'Almirante Brown'], ['CLAYPOLE', 'Almirante Brown'], ['LONGCHAMPS', 'Almirante Brown'],
    ['RAFAEL CALZADA', 'Almirante Brown'], ['BURZACO', 'Almirante Brown'], ['GLEW', 'Almirante Brown'],
    ['ADROGUE', 'Almirante Brown'], ['ALMIRANTE BROWN', 'Almirante Brown'], ['SAN FRANCISCO DE ASIS', 'Almirante Brown'],
    ['MINISTRO RIVADAVIA', 'Almirante Brown'], ['MALVINAS ARGENTINAS', 'Almirante Brown'],
    ['QUILMES', 'Quilmes'], ['BERNAL', 'Quilmes'], ['SOLANO', 'Quilmes'], ['EZPELETA', 'Quilmes'], ['LA RIBERA', 'Quilmes'],
];
const GEO_BBOX: Record<string, string> = {
    'Lanús': '-58.43,-34.75,-58.34,-34.66',
    'Lomas de Zamora': '-58.52,-34.85,-58.34,-34.70',
    'Almirante Brown': '-58.48,-34.95,-58.27,-34.75',
    'Quilmes': '-58.33,-34.83,-58.19,-34.66',
};
const GEO_BBOX_AMBA = '-58.60,-35.00,-58.15,-34.62';
// Palabras que no distinguen una calle de otra (Avenida San Martin vs San Martin)
const GEO_GENERICAS = new Set(['AVENIDA', 'AV', 'AVDA', 'CALLE', 'PJE', 'PASAJE', 'DR', 'DOCTOR', 'CNEL', 'CORONEL', 'GRAL', 'GENERAL', 'PRESIDENTE', 'PTE', 'MONS', 'MONSENOR', 'PADRE', 'SAN', 'DE', 'DEL', 'LA', 'LOS', 'LAS', 'EL', 'Y', 'ESQ', 'MZA', 'MANZANA', 'INGENIERO', 'ING', 'PROF', 'PROFESOR', 'JUAN', 'JOSE', 'MARIA', 'BO', 'BARRIO']);
function geoNorm(s: string): string {
    return String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
}
function geoTokens(s: string): Set<string> {
    return new Set(geoNorm(s).split(/[^A-Z0-9]+/).filter((t) => t && !GEO_GENERICAS.has(t)));
}
/** Parecido entre dos nombres de calle, de 0 a 1, por pares de letras.
 *
 *  Comparar palabra por palabra rechazaba calles que SI eran la misma escrita
 *  distinto: "JEAN JUARES" contra "Jean Jaures", "Cnel. Delia" contra "Coronel
 *  Francisco de Elia". Esto las reconoce sin aflojar con las que de verdad son
 *  otra cosa: "Finochietto" contra "Buenos Aires" da casi cero. */
function geoParecido(a: string, b: string): number {
    const limpia = (x: string) => geoNorm(x).replace(/[^A-Z0-9]/g, '');
    const A = limpia(a), B = limpia(b);
    if (!A || !B) return 0;
    if (A === B) return 1;
    const pares = (x: string) => {
        const set = new Set<string>();
        for (let i = 0; i < x.length - 1; i++) set.add(x.slice(i, i + 2));
        return set;
    };
    const pa = pares(A), pb = pares(B);
    if (!pa.size || !pb.size) return 0;
    let comunes = 0;
    for (const p of pa) if (pb.has(p)) comunes++;
    return (2 * comunes) / (pa.size + pb.size);
}
/** De la direccion cargada saca "calle + altura" y el municipio. */
function geoPartirDireccion(address: string, localidad?: string | null, partido?: string | null) {
    let d = String(address || '').replace(/\s*[·|]\s*Maps:.*$/i, '').replace(/\([^)]*\)/g, ' ').trim();
    const ctx = geoNorm([d, localidad, partido].filter(Boolean).join(' '));
    let loc: string | null = null, muni: string | null = null;
    for (const [clave, m] of GEO_LOCALIDADES) {
        if (new RegExp(`\\b${clave}\\b`).test(ctx)) { loc = clave; muni = m; break; }
    }
    d = d.replace(/,\s*\d{1,2}\s*$/, '');                 // codigo de zona de Lanus
    const numeros = d.match(/\b\d{2,5}\b/g) || [];
    // Corta en la primera referencia a otra calle: "e/", "entre", "esquina", " y "
    let base = d.split(/\s+(?:[Ee]\/|entre\s|esq\.?\s|[Ee]squina\s|[Yy]\s)/)[0];
    base = base.replace(/,\s*[A-Za-zÁÉÍÓÚÑáéíóúñ.\s]+$/, '').replace(/\s{2,}/g, ' ');
    base = base.replace(/^[\s,.]+|[\s,.]+$/g, '');
    let calle = base;
    if (!/\d{2,5}\s*$/.test(calle)) {
        // La altura puede estar despues del "entre ...": "Hladnik e/Orione y Colon 3949"
        const alt = numeros[numeros.length - 1];
        const soloTexto = calle.replace(/\b\d{1,5}\b/g, '').replace(/\s{2,}/g, ' ').trim();
        if (alt && soloTexto) calle = `${soloTexto} ${alt}`;
    }
    return { calle, loc, muni, tieneAltura: /\d{2,5}\s*$/.test(calle) };
}
/** El token de Mapbox del servidor: primero el guardado, si no el del entorno. */
async function tokenDeMapbox(): Promise<string> {
    const setting = await prisma.appSettings.findUnique({ where: { key: 'mapbox_access_token_public' } });
    let token = '';
    try { const p = setting?.value ? JSON.parse(setting.value) : ''; if (typeof p === 'string') token = p.trim(); } catch {}
    if (!token) token = String(process.env.MAPBOX_ACCESS_TOKEN || process.env.MAPBOX_TOKEN || '').trim();
    return token;
}

/** Lo que se le pregunta al buscador por una direccion: el texto a buscar y el
 *  recuadro del municipio donde tiene que caer. */
function geoConsulta(address: string, localidad?: string | null, partido?: string | null) {
    const { calle, loc, muni, tieneAltura } = geoPartirDireccion(address || '', localidad, partido);
    const localidadTexto = loc ? loc.charAt(0) + loc.slice(1).toLowerCase() : null;
    return {
        calle, muni, tieneAltura,
        bbox: (muni && GEO_BBOX[muni]) || GEO_BBOX_AMBA,
        q: [calle, localidadTexto, 'Buenos Aires', 'Argentina'].filter(Boolean).join(', '),
    };
}

/** Busca una direccion en el mapa y se asegura de que la calle que devuelve el
 *  buscador sea la que se pidio. Si no coincide, no devuelve punto: una escuela
 *  mal ubicada manda al chofer al lugar equivocado, y eso es peor que dejarla
 *  sin ubicar. */
async function ubicarDireccion(token: string, address: string, localidad?: string | null, partido?: string | null):
    Promise<{ ok: boolean; lat?: number; lon?: number; calleDevuelta?: string; parecido?: number; busca: string; motivo?: string }> {
    const { calle, bbox, q, tieneAltura } = geoConsulta(address, localidad, partido);
    if (!tieneAltura) return { ok: false, busca: q, motivo: 'la direccion no tiene altura (es una esquina o una manzana)' };
    let f: any = null;
    for (const conTipo of [true, false]) {
        if (!(await usarCuotaMapbox(prisma, 'geocoding'))) {
            return { ok: false, busca: q, motivo: 'se llego al tope mensual de busquedas de Mapbox; probá el mes que viene o ubicala tocando el mapa' };
        }
        const url = 'https://api.mapbox.com/search/geocode/v6/forward'
            + `?q=${encodeURIComponent(q)}&country=ar&limit=1&language=es`
            + (conTipo ? '&types=address' : '')
            + `&bbox=${bbox}&access_token=${encodeURIComponent(token)}`;
        const r = await fetchWithTimeout(url, {}, 8000);
        const j: any = await r.json().catch(() => ({}));
        f = j?.features?.[0] || null;
        if (f) break;
    }
    if (!f) return { ok: false, busca: q, motivo: 'Mapbox no encontro esa direccion' };
    const lon = f.properties?.coordinates?.longitude, lat = f.properties?.coordinates?.latitude;
    const calleDevuelta = f.properties?.context?.street?.name || '';
    const sinAltura = calle.replace(/\s*\d{1,5}\s*$/, '');
    const pedidos = geoTokens(sinAltura);
    const dados = geoTokens(calleDevuelta);
    const comunes = [...pedidos].filter((t) => dados.has(t)).length;
    const parecido = geoParecido(sinAltura, calleDevuelta);
    const coincide = (pedidos.size > 0 && dados.size > 0
            && (comunes === pedidos.size || comunes === dados.size || comunes / pedidos.size >= 0.6))
        // Misma calle escrita distinto. El umbral es alto a proposito.
        || parecido >= 0.62;
    if (lat == null || lon == null || !coincide) {
        return { ok: false, busca: q, calleDevuelta, parecido,
            motivo: `Mapbox devolvio otra calle (${calleDevuelta || 'sin calle'}, parecido ${parecido.toFixed(2)})` };
    }
    return { ok: true, lat, lon, calleDevuelta, parecido, busca: q };
}

/** Ubica UN establecimiento desde la direccion que tiene cargada.
 *
 *  Es el boton "Ubicar" de la ficha de la parada: cuando alguien corrige una
 *  direccion, el punto viejo del mapa queda apuntando a otro lado y el chofer
 *  lo ve asi en el telefono. POST /api/v1/clients/:id/ubicar */
app.post('/api/v1/clients/:id/ubicar', async (req: any, res: any) => {
    try {
        const c = await prisma.client.findUnique({ where: { id: String(req.params.id) } });
        if (!c) return res.status(404).json({ error: 'No existe ese establecimiento' });
        if (!c.address || !String(c.address).trim()) {
            return res.json({ ok: false, motivo: 'no tiene dirección cargada' });
        }
        const token = await tokenDeMapbox();
        if (!token) return res.status(400).json({ error: 'No hay token de Mapbox configurado' });
        const u = await ubicarDireccion(token, c.address, c.localidad, c.partido);
        if (!u.ok) return res.json({ ok: false, motivo: u.motivo, busca: u.busca });
        await prisma.client.update({ where: { id: c.id }, data: { latitude: u.lat, longitude: u.lon } });
        for (const [campo, viejo, nuevo] of [['latitude', c.latitude, u.lat], ['longitude', c.longitude, u.lon]] as const) {
            if (String(viejo ?? '') !== String(nuevo ?? '')) {
                await logHistorial(req, { clientId: c.id, clientName: c.name, category: 'DATOS',
                    field: campo, oldValue: viejo, newValue: nuevo });
            }
        }
        res.json({ ok: true, latitude: u.lat, longitude: u.lon, calleDevuelta: u.calleDevuelta, busca: u.busca });
    } catch (e: any) {
        console.error('clients/ubicar:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/geocode-clients', async (req: any, res: any) => {
    const { key, dryRun, limit, ids } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const token = await tokenDeMapbox();
        if (!token) return res.status(400).json({ error: 'No hay token de Mapbox configurado' });

        const clients = await prisma.client.findMany({
            where: {
                ...(Array.isArray(ids) && ids.length ? { id: { in: ids.map(String) } } : {}),
                address: { not: null },
                OR: [{ latitude: null }, { longitude: null }]
            },
            select: { id: true, name: true, address: true, localidad: true, partido: true },
            orderBy: { name: 'asc' },
            take: Math.min(Number(limit) || 300, 600)
        });

        const ubicados: any[] = [], sinUbicar: any[] = [];
        for (const c of clients) {
            if (dryRun) {
                const { q, muni, tieneAltura } = geoConsulta(c.address || '', c.localidad, c.partido);
                if (tieneAltura) ubicados.push({ id: c.id, name: c.name, busca: q, muni });
                else sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: 'la direccion no tiene altura (es una esquina o una manzana)' });
                continue;
            }
            try {
                const u = await ubicarDireccion(token, c.address || '', c.localidad, c.partido);
                if (!u.ok) { sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: u.motivo }); continue; }
                await prisma.client.update({ where: { id: c.id }, data: { latitude: u.lat, longitude: u.lon } });
                ubicados.push({ id: c.id, name: c.name, direccion: c.address, calleDevuelta: u.calleDevuelta,
                    lat: u.lat, lon: u.lon, parecido: Number((u.parecido || 0).toFixed(2)) });
            } catch (e: any) {
                sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: e?.message || 'error de red' });
            }
        }
        res.json({
            dryRun: !!dryRun, revisados: clients.length, ubicados: ubicados.length, sinUbicar: sinUbicar.length,
            detalleUbicados: ubicados.slice(0, 300), detalleSinUbicar: sinUbicar.slice(0, 300)
        });
    } catch (e: any) {
        console.error('geocode-clients:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Ubica los establecimientos cuya direccion es una ESQUINA ("Liniers y
 *  Monteverde"), que el buscador de direcciones no sabe resolver. Busca en
 *  OpenStreetMap el punto donde se cruzan las dos calles, dentro del municipio.
 *  POST /api/admin/geocode-corners { key, dryRun?, limit?, ids? } */
const GEO_BBOX_OSM: Record<string, string> = {
    // formato de Overpass: sur,oeste,norte,este
    'Lanús': '-34.75,-58.43,-34.66,-58.34',
    'Lomas de Zamora': '-34.85,-58.52,-34.70,-58.34',
    'Almirante Brown': '-34.95,-58.48,-34.75,-58.27',
    'Quilmes': '-34.83,-58.33,-34.66,-58.19',
};
const GEO_BBOX_OSM_AMBA = '-35.00,-58.60,-34.62,-58.15';

/** Saca las dos calles que se cruzan de una direccion tipo "A y B", "A e/ B y C"
 *  o "Manzana 27 Calle 26 e/9 y 7" (el barrio Don Orione usa calles numeradas). */
function geoCallesDeEsquina(address: string): [string, string] | null {
    let d = String(address || '')
        .replace(/\s*[·|]\s*Maps:.*$/i, '')
        .replace(/\([^)]*\)/g, ' ')
        .replace(/,\s*\d{1,2}\s*$/, '')
        .replace(/\bS\/N\b/gi, ' ')
        .trim();
    d = d.replace(/,\s*[^,\d]+$/, '').trim();          // saca la localidad del final
    d = d.replace(/\bmanzana\s*\d+|\bmza\.?\s*\d+/gi, ' ').replace(/\s{2,}/g, ' ').trim();
    const partes = d.split(/\s+(?:e\/|entre\s+|esq(?:uina)?\.?\s+|y\s+|e\s+)/i)
        .map((x) => x.replace(/^[\s,.-]+|[\s,.-]+$/g, ''))
        .filter(Boolean);
    if (partes.length < 2) return null;
    const limpiar = (x: string) => x
        .replace(/\bB[°ºo]?\s+[A-ZÁÉÍÓÚÑ ]+$/i, ' ')
        .replace(/[.,]/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
    const a = limpiar(partes[0]), b = limpiar(partes[1]);
    if (!a || !b) return null;
    return [a, b];
}

/** Patron para buscar la calle en OpenStreetMap. Usa la palabra mas distintiva
 *  (suele ser la ultima) e ignora acentos. Las calles numeradas del barrio Don
 *  Orione figuran como "26- Nombre", asi que se busca por el numero adelante. */
function geoPalabraClave(calle: string): string {
    const limpia = calle.replace(/\bcalle\b/gi, ' ').replace(/\s{2,}/g, ' ').trim();
    const soloNumero = limpia.match(/^(\d{1,3})$/);
    if (soloNumero) return `^${soloNumero[1]}[ -]`;
    const tokens = geoNorm(limpia).split(/[^A-Z0-9]+/).filter((t) => t.length > 2 && !GEO_GENERICAS.has(t));
    const elegida = tokens.length ? tokens[tokens.length - 1] : geoNorm(limpia).replace(/[^A-Z0-9]/g, '');
    const acentos: Record<string, string> = { A: '[aáAÁ]', E: '[eéEÉ]', I: '[iíIÍ]', O: '[oóOÓ]', U: '[uúüUÚÜ]', N: '[nñNÑ]', C: '[cçCÇ]' };
    return elegida.split('').map((ch) => acentos[ch] || ch).join('');
}

app.post('/api/admin/geocode-corners', async (req: any, res: any) => {
    const { key, dryRun, limit, ids } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const clients = await prisma.client.findMany({
            where: {
                ...(Array.isArray(ids) && ids.length ? { id: { in: ids.map(String) } } : {}),
                address: { not: null },
                OR: [{ latitude: null }, { longitude: null }]
            },
            select: { id: true, name: true, address: true, localidad: true, partido: true },
            orderBy: { name: 'asc' },
            take: Math.min(Number(limit) || 40, 80)
        });

        const ubicados: any[] = [], sinUbicar: any[] = [];
        for (const c of clients) {
            const calles = geoCallesDeEsquina(c.address || '');
            if (!calles) { sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: 'no parece una esquina' }); continue; }
            const { muni } = geoPartirDireccion(c.address || '', c.localidad, c.partido);
            const bbox = (muni && GEO_BBOX_OSM[muni]) || GEO_BBOX_OSM_AMBA;
            const [a, b] = calles.map(geoPalabraClave);
            if (dryRun) { ubicados.push({ id: c.id, name: c.name, direccion: c.address, busca: `${a} x ${b}`, muni }); continue; }
            try {
                const q = `[out:json][timeout:25];way(${bbox})["name"~"${a}",i]->.w1;way(${bbox})["name"~"${b}",i]->.w2;node(w.w1)(w.w2);out 1;`;
                const r = await fetchWithTimeout('https://overpass-api.de/api/interpreter', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'R14-logistica/1.0' },
                    body: `data=${encodeURIComponent(q)}`
                }, 45000);
                const j: any = await r.json().catch(() => ({}));
                const n = j?.elements?.[0];
                if (!n?.lat) { sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: `no encontro el cruce ${a} x ${b}` }); continue; }
                await prisma.client.update({ where: { id: c.id }, data: { latitude: n.lat, longitude: n.lon } });
                ubicados.push({ id: c.id, name: c.name, direccion: c.address, cruce: `${a} x ${b}`, lat: n.lat, lon: n.lon });
            } catch (e: any) {
                sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: e?.message || 'error de red' });
            }
            // OpenStreetMap es gratis y comunitario: una consulta por segundo como maximo
            await new Promise((r) => setTimeout(r, 1200));
        }
        res.json({ dryRun: !!dryRun, revisados: clients.length, ubicados: ubicados.length, sinUbicar: sinUbicar.length, detalleUbicados: ubicados.slice(0, 100), detalleSinUbicar: sinUbicar.slice(0, 100) });
    } catch (e: any) {
        console.error('geocode-corners:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Segunda pasada para los que Mapbox no conoce (barrios y calles nuevas):
 *  busca la direccion en OpenStreetMap (Nominatim) y verifica que la calle que
 *  devuelve sea la pedida. POST /api/admin/geocode-osm { key, dryRun?, limit?, ids? } */
const GEO_VIEWBOX: Record<string, string> = {
    // formato de Nominatim: oeste,norte,este,sur
    'Lanús': '-58.43,-34.66,-58.34,-34.75',
    'Lomas de Zamora': '-58.52,-34.70,-58.34,-34.85',
    'Almirante Brown': '-58.48,-34.75,-58.27,-34.95',
    'Quilmes': '-58.33,-34.66,-58.19,-34.83',
};
const GEO_VIEWBOX_AMBA = '-58.60,-34.62,-58.15,-35.00';

app.post('/api/admin/geocode-osm', async (req: any, res: any) => {
    const { key, dryRun, limit, ids } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const clients = await prisma.client.findMany({
            where: {
                ...(Array.isArray(ids) && ids.length ? { id: { in: ids.map(String) } } : {}),
                address: { not: null },
                OR: [{ latitude: null }, { longitude: null }]
            },
            select: { id: true, name: true, address: true, localidad: true, partido: true },
            orderBy: { name: 'asc' },
            take: Math.min(Number(limit) || 30, 60)
        });

        const ubicados: any[] = [], sinUbicar: any[] = [];
        for (const c of clients) {
            const { calle, loc, muni, tieneAltura } = geoPartirDireccion(c.address || '', c.localidad, c.partido);
            if (!calle || calle.length < 4) { sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: 'no se entiende la direccion' }); continue; }
            const localidadTexto = loc ? loc.charAt(0) + loc.slice(1).toLowerCase() : null;
            const q = [calle, localidadTexto, muni, 'Buenos Aires'].filter(Boolean).join(', ');
            const viewbox = (muni && GEO_VIEWBOX[muni]) || GEO_VIEWBOX_AMBA;
            if (dryRun) { ubicados.push({ id: c.id, name: c.name, direccion: c.address, busca: q, tieneAltura }); continue; }
            try {
                const url = 'https://nominatim.openstreetmap.org/search'
                    + `?q=${encodeURIComponent(q)}&format=jsonv2&limit=1&countrycodes=ar&addressdetails=1&bounded=1&viewbox=${encodeURIComponent(viewbox)}`;
                const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'R14-logistica/1.0 (sistema de reparto escolar)' } }, 30000);
                const j: any = await r.json().catch(() => []);
                const hit = Array.isArray(j) ? j[0] : null;
                if (!hit?.lat) { sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: 'OpenStreetMap no la encontro' }); continue; }
                const road = hit?.address?.road || hit?.address?.pedestrian || hit?.address?.footway || '';
                const pedidos = geoTokens(calle.replace(/\s*\d{1,5}\s*$/, ''));
                const dados = geoTokens(road);
                const comunes = [...pedidos].filter((t) => dados.has(t)).length;
                const coincide = pedidos.size > 0 && dados.size > 0
                    && (comunes === pedidos.size || comunes === dados.size || comunes / pedidos.size >= 0.6);
                if (!coincide) {
                    sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: `devolvio otra calle (${road || hit.display_name?.slice(0, 40) || 'sin calle'})` });
                    continue;
                }
                const lat = Number(hit.lat), lon = Number(hit.lon);
                await prisma.client.update({ where: { id: c.id }, data: { latitude: lat, longitude: lon } });
                ubicados.push({ id: c.id, name: c.name, direccion: c.address, calleDevuelta: road, lat, lon });
            } catch (e: any) {
                sinUbicar.push({ id: c.id, name: c.name, direccion: c.address, motivo: e?.message || 'error de red' });
            }
            // Nominatim es gratis: una consulta por segundo
            await new Promise((r) => setTimeout(r, 1300));
        }
        res.json({ dryRun: !!dryRun, revisados: clients.length, ubicados: ubicados.length, sinUbicar: sinUbicar.length, detalleUbicados: ubicados.slice(0, 100), detalleSinUbicar: sinUbicar.slice(0, 100) });
    } catch (e: any) {
        console.error('geocode-osm:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Nombres de choferes y auxiliares tal cual figuran cargados en los viajes de
 *  un mes. Sirve para cargar los sueldos con el mismo nombre y que el motor de
 *  costos los encuentre. GET /api/admin/trip-people?key=...&month=9&year=2026 */
app.get('/api/admin/trip-people', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const year = Number(req.query.year) || new Date().getFullYear();
        const mes = Number(req.query.month) || (new Date().getMonth() + 1);
        const desde = new Date(year, mes - 1, 1);
        const hasta = new Date(year, mes, 0, 23, 59, 59);
        const trips = await prisma.trip.findMany({
            where: { date: { gte: desde, lte: hasta } },
            select: { id: true, contractType: true, driver: true, auxiliar: true, auxiliar2: true, auxiliar3: true, assignedMobileUser: true, reparto: true }
        });
        const contar = (lista: (string | null)[]) => {
            const m = new Map<string, number>();
            for (const raw of lista) {
                for (const n of String(raw || '').split(',').map((x) => x.trim())) {
                    if (!n || ['--', 'N/A', 'SIN AUXILIAR'].includes(n.toUpperCase())) continue;
                    m.set(n, (m.get(n) || 0) + 1);
                }
            }
            return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([nombre, viajes]) => ({ nombre, viajes }));
        };
        const propios = trips.filter((t) => String(t.contractType || '').toLowerCase() === 'propio');
        res.json({
            mes, year, viajes: trips.length, viajesPropios: propios.length,
            choferes: contar(trips.map((t) => t.driver)),
            auxiliares: contar(trips.flatMap((t) => [t.auxiliar, t.auxiliar2, t.auxiliar3])),
            auxiliaresEnPropios: contar(propios.flatMap((t) => [t.auxiliar, t.auxiliar2, t.auxiliar3]))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** El catalogo de personal con su contrato y proveedor.
 *  Sirve para contestar "este auxiliar que no tiene sueldo cargado, es propio
 *  o es de un tercero?": si es de un tercero no corresponde que este en la
 *  nomina, y que falte no es un error.
 *  GET /api/admin/personal?key=... */
app.get('/api/admin/personal', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const users = await prisma.user.findMany({
            where: { role: { in: ['CHOFER', 'AUXILIAR', 'DRIVER'] } },
            select: {
                id: true, username: true, fullName: true, role: true, active: true,
                payType: true, contractType: true, providerId: true
            },
            orderBy: { fullName: 'asc' }
        });
        const provs = await prisma.provider.findMany({ select: { id: true, name: true } });
        const nomProv = new Map(provs.map((p: any) => [p.id, p.name]));
        res.json({
            total: users.length,
            personas: users.map((u: any) => ({
                ...u, proveedor: u.providerId ? (nomProv.get(u.providerId) || u.providerId) : null
            }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Crea una cuenta que solo ve el Stock de cajones.
 *
 *  Nace SIN contraseña con la que se pueda entrar: se guarda el hash de un
 *  valor al azar que nadie anota ni ve. La cuenta ya figura en Usuarios, con
 *  sus permisos puestos, pero recien entra cuando alguien le pone una clave
 *  desde "Resetear contraseña". Asi la clave la elige una persona, no un
 *  script, y no viaja por ningun lado para llegar hasta aca.
 *
 *  POST /api/admin/crear-cuenta-stock { key, username, fullName? } */
app.post('/api/admin/crear-cuenta-stock', async (req: any, res: any) => {
    const { key, username, fullName } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const uname = String(username || '').trim().toLowerCase();
    if (!uname) return res.status(400).json({ error: 'Falta username' });

    try {
        const existe = await prisma.user.findFirst({
            where: { username: { equals: uname, mode: 'insensitive' } },
            select: { id: true, username: true, role: true, active: true }
        });
        if (existe) return res.status(409).json({ error: `"${existe.username}" ya existe`, cuenta: existe });

        await prisma.tenant.upsert({
            where: { id: 'default-tenant' },
            update: {},
            create: { id: 'default-tenant', name: 'Real de Catorce' }
        });

        // Clave al azar que se descarta en el acto: solo queda su hash.
        const alAzar = crypto.randomBytes(32).toString('hex');
        const user = await prisma.user.create({
            data: {
                username: uname,
                password: await hashPassword(alAzar),
                fullName: String(fullName || uname).trim(),
                role: 'ADMIN',
                tenantId: 'default-tenant'
            },
            select: { id: true, username: true, fullName: true, role: true, active: true }
        });

        // Los permisos, en la misma lista que usa la pantalla de Usuarios
        const guardados = await prisma.appSettings.findUnique({ where: { key: 'user_profiles' } });
        const perfiles = guardados ? JSON.parse(guardados.value) : {};
        perfiles[uname] = ['stock-cajones'];
        await prisma.appSettings.upsert({
            where: { key: 'user_profiles' },
            update: { value: JSON.stringify(perfiles) },
            create: { key: 'user_profiles', value: JSON.stringify(perfiles) }
        });

        await logAction(req, 'CREATE', 'user', 0, `cuenta ${uname} (solo Stock de cajones, sin clave)`, null, user);
        res.json({
            ok: true,
            cuenta: user,
            modulos: perfiles[uname],
            siguiente: 'Entra con clave recien cuando alguien se la ponga desde Usuarios > Resetear contraseña.'
        });
    } catch (e: any) {
        console.error('crear-cuenta-stock:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Las cuentas con las que se entra al sistema. NO devuelve contraseñas:
 *  solo quien existe, con que rol y si esta activa.
 *  GET /api/admin/cuentas?key=... */
app.get('/api/admin/cuentas', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const users = await prisma.user.findMany({
            where: { NOT: { role: { in: ['CHOFER', 'AUXILIAR'] } } },
            select: { username: true, fullName: true, role: true, active: true, createdAt: true },
            orderBy: { username: 'asc' }
        });
        res.json({ total: users.length, cuentas: users });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Por que cuesta lo que cuesta cada consulta a Claudio. Solo lee: no
 *  devuelve las respuestas, solo numeros, nombres de herramientas y el
 *  principio de la pregunta para reconocerla.
 *  Una "consulta" = lo que la persona escribio + todas las llamadas a la IA
 *  hasta que contesto (cada vuelta con herramientas es otra llamada).
 *  GET /api/admin/asistente-consumo?key=...&dias=7 */
app.get('/api/admin/asistente-consumo', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const dias = Math.min(Math.max(Number(req.query.dias) || 7, 1), 90);
        const desde = new Date(Date.now() - dias * 86400000);
        const filas = await prisma.asistenteMensaje.findMany({
            where: { creadoEn: { gte: desde } },
            orderBy: [{ sesionId: 'asc' }, { orden: 'asc' }],
            select: { sesionId: true, orden: true, rol: true, contenido: true, tokensEntrada: true, tokensSalida: true, costoUsd: true, modelo: true, creadoEn: true, usuario: true },
        });
        const bloques = (c: string): any[] => {
            try { const v = JSON.parse(c); return Array.isArray(v) ? v : (typeof v === 'string' ? [{ type: 'text', text: v }] : []); } catch { return [{ type: 'text', text: c }]; }
        };
        const largo = (x: any): number => (typeof x === 'string' ? x.length : JSON.stringify(x ?? '').length);
        type Consulta = {
            sesionId: string; fecha: string; usuario: string | null; pregunta: string;
            llamadas: number; costoUsd: number; contextoMaxTokens: number; salidaTokens: number;
            herramientas: Record<string, number>; resultadosLetras: number;
            resultadoMasGrande: { herramienta: string; letras: number } | null;
            pensamientoBloques: number; sistemaLetras: number;
            /** Cada llamada a la IA: lo que costo, el tamanio de lo que leyo y lo que escribio */
            porLlamada: Array<{ costoUsd: number; contextoTokens: number; salidaTokens: number; minutoDesdeAnterior: number | null }>;
        };
        // Todas las llamadas en orden de tiempo (de todas las conversaciones):
        // el cache de la IA dura 5 minutos y es de todos.
        const tiempos = filas.filter((x) => x.rol === 'assistant').map((x) => x.creadoEn.getTime()).sort((a, b) => a - b);
        const minutosDesdeLaAnterior = (t: number): number | null => {
            let ant: number | null = null;
            for (const x of tiempos) { if (x < t) ant = x; else break; }
            return ant === null ? null : Math.round((t - ant) / 6000) / 10;
        };
        const consultas: Consulta[] = [];
        let actual: Consulta | null = null;
        let sesionAnterior = '';
        const nombrePorId = new Map<string, string>();
        for (const f of filas) {
            const bs = bloques(f.contenido);
            const esResultado = f.rol === 'user' && bs.some((b) => b && b.type === 'tool_result');
            if (f.sesionId !== sesionAnterior) { sesionAnterior = f.sesionId; actual = null; nombrePorId.clear(); }
            if (f.rol === 'user' && !esResultado) {
                const texto = bs.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join(' ').replace(/\s+/g, ' ').trim();
                actual = {
                    sesionId: f.sesionId, fecha: f.creadoEn.toISOString(), usuario: f.usuario, pregunta: texto.slice(0, 90),
                    llamadas: 0, costoUsd: 0, contextoMaxTokens: 0, salidaTokens: 0, herramientas: {}, resultadosLetras: 0,
                    resultadoMasGrande: null, pensamientoBloques: 0, sistemaLetras: 0, porLlamada: [],
                };
                consultas.push(actual);
                continue;
            }
            if (!actual) continue;
            if (f.rol === 'system') { actual.sistemaLetras += largo(f.contenido); continue; }
            if (f.rol === 'assistant') {
                actual.llamadas++;
                actual.costoUsd += Number(f.costoUsd) || 0;
                actual.contextoMaxTokens = Math.max(actual.contextoMaxTokens, Number(f.tokensEntrada) || 0);
                actual.salidaTokens += Number(f.tokensSalida) || 0;
                const t = f.creadoEn.getTime();
                actual.porLlamada.push({
                    costoUsd: Math.round((Number(f.costoUsd) || 0) * 10000) / 10000,
                    contextoTokens: Number(f.tokensEntrada) || 0, salidaTokens: Number(f.tokensSalida) || 0,
                    // minutos desde la llamada anterior (de cualquier conversacion): mas de 5 = el cache ya vencio
                    minutoDesdeAnterior: minutosDesdeLaAnterior(t),
                });
                for (const b of bs) {
                    if (b && b.type === 'tool_use') { actual.herramientas[b.name] = (actual.herramientas[b.name] || 0) + 1; nombrePorId.set(b.id, b.name); }
                    if (b && (b.type === 'thinking' || b.type === 'redacted_thinking')) actual.pensamientoBloques++;
                }
                continue;
            }
            if (esResultado) {
                for (const b of bs) {
                    if (!b || b.type !== 'tool_result') continue;
                    const l = largo(b.content);
                    actual.resultadosLetras += l;
                    const h = nombrePorId.get(b.tool_use_id) || '?';
                    if (!actual.resultadoMasGrande || l > actual.resultadoMasGrande.letras) actual.resultadoMasGrande = { herramienta: h, letras: l };
                }
            }
        }
        const conCosto = consultas.filter((c) => c.costoUsd > 0);
        const total = conCosto.reduce((a, c) => a + c.costoUsd, 0);
        const ordenados = conCosto.map((c) => c.costoUsd).sort((a, b) => a - b);
        const mediana = ordenados.length ? ordenados[Math.floor(ordenados.length / 2)] : 0;
        // Lo que se fue en lo que escribio/penso la IA (salida, US$ 20 el millon en Opus 5.5)
        const salidaUsd = conCosto.reduce((a, c) => a + c.salidaTokens * 20 / 1e6, 0);
        res.json({
            dias, consultas: consultas.length, conCosto: conCosto.length,
            totalUsd: Math.round(total * 10000) / 10000,
            promedioUsd: conCosto.length ? Math.round(total / conCosto.length * 10000) / 10000 : 0,
            medianaUsd: Math.round(mediana * 10000) / 10000,
            salidaUsdAprox: Math.round(salidaUsd * 10000) / 10000,
            llamadasPromedio: conCosto.length ? Math.round(conCosto.reduce((a, c) => a + c.llamadas, 0) / conCosto.length * 10) / 10 : 0,
            detalle: consultas.map((c) => ({ ...c, costoUsd: Math.round(c.costoUsd * 10000) / 10000 })).sort((a, b) => b.costoUsd - a.costoUsd).slice(0, 60),
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Sueldos cargados, para auditar antes de tocar nada.
 *  GET /api/admin/salaries-dump?key=...&month=septiembre */
app.get('/api/admin/salaries-dump', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const month = String(req.query.month || '').trim().toLowerCase();
        const anio = Number(req.query.anio || req.query.year);
        const rows = await prisma.employeeSalary.findMany({
            where: { ...(month ? { month } : {}), ...(Number.isInteger(anio) && anio > 0 ? { year: anio } : {}) },
            orderBy: [{ year: 'asc' }, { month: 'asc' }, { lastName: 'asc' }]
        });
        const porMes: Record<string, number> = {};
        for (const r of rows) porMes[`${r.year}-${r.month}`] = (porMes[`${r.year}-${r.month}`] || 0) + 1;
        res.json({ total: rows.length, porMes, empleados: rows });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Les pone el anio a los meses del Motor de Costos que quedaron guardados sin el.
 *  POST /api/admin/costs-migrar-anio { key, anio?, dryRun? }
 *  "septiembre" pasa a ser "2026-septiembre". Si el destino ya existe no se pisa. */
app.post('/api/admin/costs-migrar-anio', async (req: any, res: any) => {
    const { key, anio, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const year = Number(anio) > 0 ? Number(anio) : ANIO_COSTOS_LEGADO;
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
        if (!fila) return res.json({ movidos: 0, mensaje: 'No hay costs_data todavia' });
        let todos: Record<string, any> = {};
        try { todos = JSON.parse(fila.value) || {}; } catch { return res.status(500).json({ error: 'costs_data no es JSON valido' }); }

        const movidos: string[] = [], chocaron: string[] = [];
        for (const k of Object.keys(todos)) {
            if (MONTH_TO_NUM[k.toLowerCase()] === undefined) continue;   // ya tiene anio
            const destino = claveCostos(k, year);
            if (todos[destino]) { chocaron.push(k); continue; }
            if (!dryRun) { todos[destino] = todos[k]; delete todos[k]; }
            movidos.push(`${k} -> ${destino}`);
        }
        if (!dryRun && movidos.length) {
            await prisma.appSettings.update({ where: { key: 'costs_data' }, data: { value: JSON.stringify(todos) } });
        }
        res.json({ dryRun: !!dryRun, movidos, chocaron, claves: Object.keys(todos).sort() });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Volcado de los gastos de flota cargados, para revisarlos sin iniciar sesion.
 *  GET /api/admin/maintenance-dump?key=... [&anio=2026]
 *  Devuelve el resumen por categoria (que es lo que decide a que rubro del Motor
 *  entra cada gasto) y las filas. */
app.get('/api/admin/maintenance-dump', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const anio = String(req.query.anio || '').trim();
        const todos = await prisma.maintenanceRecord.findMany({ orderBy: [{ date: 'asc' }] });
        const regs = anio ? todos.filter((m) => String(m.date || '').startsWith(anio)) : todos;
        const porCategoria: Record<string, { n: number; total: number }> = {};
        for (const m of regs) {
            const c = String(m.category || '').trim() || '(sin categoria)';
            if (!porCategoria[c]) porCategoria[c] = { n: 0, total: 0 };
            porCategoria[c].n++;
            porCategoria[c].total += Number(m.cost) || 0;
        }
        res.json({
            total: regs.length,
            sinFecha: regs.filter((m) => !m.date).length,
            porCategoria,
            registros: regs
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le pone categoria a gastos de flota que no la tienen.
 *  POST /api/admin/maintenance-set-category { key, ids: [...], category, dryRun? }
 *  Sin categoria, el gasto no entra en ningun rubro del Motor de Costos y su
 *  plata no se suma a ningun lado. */
app.post('/api/admin/maintenance-set-category', async (req: any, res: any) => {
    const { key, ids, category, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Faltan ids' });
    if (!category || typeof category !== 'string') return res.status(400).json({ error: 'Falta category' });
    try {
        const antes = await prisma.maintenanceRecord.findMany({ where: { id: { in: ids.map(String) } } });
        if (dryRun) {
            return res.json({
                dryRun: true,
                encontrados: antes.length,
                cambios: antes.map((m) => ({ id: m.id, plate: m.plate, workDone: m.workDone, cost: m.cost, de: m.category, a: category }))
            });
        }
        const r = await prisma.maintenanceRecord.updateMany({
            where: { id: { in: ids.map(String) } },
            data: { category }
        });
        res.json({ actualizados: r.count, category });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Carga sueldos de un mes en lote (crea o actualiza por anio + mes + apellido + nombre).
 *  POST /api/admin/salaries-bulk { key, month, year?, dryRun?, rows: [{ Apellido, Nombre, 'Tipo Puesto', Bruto, Jornal }] } */
app.post('/api/admin/salaries-bulk', async (req: any, res: any) => {
    const { key, month, rows, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const mes = String(month || '').trim().toLowerCase();
    const year = anioDeSueldo(req.body?.year);
    if (!mes) return res.status(400).json({ error: 'Falta month (ej. septiembre)' });
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'Falta rows' });
    try {
        const num = (v: any) => {
            if (v === null || v === undefined || v === '') return null;
            const n = parseFloat(String(v).replace(/[^\d.-]/g, ''));
            return Number.isFinite(n) ? n : null;
        };
        const creados: any[] = [], actualizados: any[] = [], errores: any[] = [];
        for (const r of rows as any[]) {
            const lastName = String(r.Apellido || '').trim().toUpperCase();
            if (!lastName) { errores.push({ fila: r, error: 'sin apellido' }); continue; }
            const datos = {
                firstName: String(r.Nombre || '').trim() || null,
                role: String(r['Tipo Puesto'] || r.role || '').trim() || null,
                grossSalary: num(r.Bruto),
                dailyWage: num(r.Jornal),
                seniority: null as any,
                baseScale: null as any,
            };
            const existe = await prisma.employeeSalary.findFirst({ where: mismaPersonaSueldo(year, mes, lastName, datos.firstName) });
            if (dryRun) {
                (existe ? actualizados : creados).push({ lastName, ...datos, brutoAnterior: existe?.grossSalary ?? null });
                continue;
            }
            const cambios = { firstName: datos.firstName, role: datos.role, grossSalary: datos.grossSalary, dailyWage: datos.dailyWage };
            const guardado = existe
                ? await prisma.employeeSalary.update({ where: { id: existe.id }, data: cambios })
                : await prisma.employeeSalary.create({ data: { year, month: mes, lastName, ...cambios } });
            (existe ? actualizados : creados).push({ lastName, bruto: guardado.grossSalary, jornal: guardado.dailyWage, brutoAnterior: existe?.grossSalary ?? null });
        }
        res.json({ dryRun: !!dryRun, mes, year, creados: creados.length, actualizados: actualizados.length, errores, detalleCreados: creados, detalleActualizados: actualizados });
    } catch (e: any) {
        console.error('salaries-bulk:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Alta de varios establecimientos juntos. Si ya existe uno con el mismo
 *  nombre, no lo duplica: lo devuelve como "existente".
 *  POST /api/admin/clients-bulk-create { key, dryRun?, clients: [{ name, address, localidad, partido, tipo, contactName, contactStaff, contactPhone }] } */
app.post('/api/admin/clients-bulk-create', async (req: any, res: any) => {
    const { key, clients, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(clients) || !clients.length) return res.status(400).json({ error: 'Falta clients' });
    try {
        const todos = await prisma.client.findMany({ select: { id: true, name: true } });
        const creados: any[] = [], existentes: any[] = [];
        for (const c of clients as any[]) {
            const name = String(c.name || '').trim();
            if (!name) continue;
            const ya = todos.find((x) => normClientNameForMatch(x.name) === normClientNameForMatch(name));
            if (ya) { existentes.push(ya); continue; }
            const data: any = {
                tenantId: 'default-tenant',
                name,
                address: textoContacto(c.address, 250),
                localidad: textoContacto(c.localidad, 120),
                partido: textoContacto(c.partido, 120),
                tipo: textoContacto(c.tipo, 60),
                contactName: textoContacto(c.contactName, 120),
                contactStaff: textoContacto(c.contactStaff, 120),
                contactPhone: textoContacto(c.contactPhone, 40),
            };
            if (dryRun) { creados.push(data); continue; }
            const nuevo = await prisma.client.create({ data });
            todos.push({ id: nuevo.id, name: nuevo.name });
            creados.push({ id: nuevo.id, name: nuevo.name, address: nuevo.address });
        }
        res.json({ dryRun: !!dryRun, creados, existentes });
    } catch (e: any) {
        console.error('clients-bulk-create:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Agrega (o actualiza) una unidad de negocio + reparto en varios clientes.
 *  No borra las otras unidades que ya tenga cada uno.
 *  POST /api/admin/clients-set-bu { key, ids: [...], unidad, reparto, dryRun? } */
app.post('/api/admin/clients-set-bu', async (req: any, res: any) => {
    const { key, ids, unidad, reparto, dryRun, desde } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const u = String(unidad || '').trim();
    const r = String(reparto ?? '').trim();
    // Con "desde" se RENOMBRA la unidad que ya tiene (SAE -> SAE BROWN) en vez
    // de agregar una nueva al lado. Sin esto, dividir SAE por partido dejaba a
    // los clientes con las dos, y los viajes nuevos seguian saliendo como SAE.
    // El reparto que ya tenia cargado se conserva: lo que cambia es el nombre.
    const dsd = String(desde || '').trim();
    if (!u || !Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Faltan ids o unidad' });
    try {
        const clientes = await prisma.client.findMany({ where: { id: { in: ids.map(String) } }, select: { id: true, name: true, businessUnits: true } });
        const hechos: any[] = [];
        const saltados: any[] = [];
        for (const c of clientes) {
            let lista: any[] = [];
            try { const p = c.businessUnits ? JSON.parse(c.businessUnits) : []; if (Array.isArray(p)) lista = p; } catch {}
            const antes = JSON.parse(JSON.stringify(lista));
            if (dsd) {
                const i = lista.findIndex((b) => normClientNameForMatch(b?.unidad) === normClientNameForMatch(dsd));
                // Si no la tiene, no se toca: pedi renombrar algo que no esta.
                if (i < 0) { saltados.push({ id: c.id, name: c.name, motivo: `no tiene "${dsd}"` }); continue; }
                lista[i] = { ...lista[i], unidad: u, ...(reparto !== undefined ? { reparto: r } : {}) };
                // Si ya tenia tambien la unidad destino, queda una sola
                lista = lista.filter((b, k) => k === i
                    || normClientNameForMatch(b?.unidad) !== normClientNameForMatch(u));
            } else {
                const idx = lista.findIndex((b) => normClientNameForMatch(b?.unidad) === normClientNameForMatch(u));
                if (idx >= 0) lista[idx] = { ...lista[idx], unidad: u, reparto: r };
                else lista.push({ unidad: u, reparto: r });
            }
            if (!dryRun) await prisma.client.update({ where: { id: c.id }, data: { businessUnits: JSON.stringify(lista) } });
            hechos.push({ id: c.id, name: c.name, antes, businessUnits: lista });
        }
        if (!dryRun && hechos.length) {
            await logAction(req, 'UPDATE', 'Client', hechos.map((h) => h.id).join(','),
                dsd ? `${dsd} -> ${u} en ${hechos.length} cliente(s)` : `${u} en ${hechos.length} cliente(s)`,
                null, { detalle: hechos });
        }
        res.json({ dryRun: !!dryRun, actualizados: hechos.length, saltados, hechos });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

type AperturaUnidad = { horas: number; propio: number; terc: number; viajes: number };

/** Reparte una lista de viajes entre sus unidades de negocio.
 *
 *  Un viaje que reparte para dos le deja a cada una SUS horas y la parte del
 *  costo que les corresponde. Las partes suman el costo del viaje, no lo
 *  repiten: por eso cualquier total de esta apertura da igual al del mes.
 */
function aperturaPorUnidad(
    viajes: any[], mapaU: Map<string, string>,
    /** De donde sale el costo de un viaje. Por defecto, el que tiene cargado.
     *  El costo por unidad le pasa otra para los propios: el que vale hoy. */
    costoDelViaje: (t: any) => number = (t) => Number(t?.value) || 0,
    /** Lo de sus auxiliares, para los que NO son propios (en los propios ya
     *  esta adentro del costo). Va despues del reparto del dia del
     *  tercerizado: ese reparto es de la tarifa, el auxiliar ya viene por viaje. */
    auxDeTercerizados: Map<number, number> | null = null
): Record<string, AperturaUnidad> {
    const acc: Record<string, AperturaUnidad> = {};
    const sumar = (u: string, horas: number, monto: number, esPropio: boolean) => {
        if (!acc[u]) acc[u] = { horas: 0, propio: 0, terc: 0, viajes: 0 };
        acc[u].horas += horas;
        acc[u][esPropio ? 'propio' : 'terc'] += monto;
        acc[u].viajes += 1;
    };
    const horasDe = (t: any) => parseTripDurationHrs(
        { ...t, routeActualStart: t?.linkedRoute?.actualStartTime ?? null, routeActualEnd: t?.linkedRoute?.actualEndTime ?? null } as any,
        0
    );
    // Tercerizado con dos o mas viajes en el dia: el costo del dia se reparte
    // entre esos viajes por horas, y de ahi a sus unidades (costoTercerizado.ts).
    const delDia = costoTercerizadoPorHoras(viajes.map((t: any) => ({
        id: Number(t?.id),
        fecha: t?.date,
        chofer: t?.driver,
        tercerizado: String(t?.contractType || '').trim().toLowerCase() === 'tercerizado',
        valor: costoDelViaje(t),
        horas: horasDe(t),
        texto: `${t?.observations || ''} ${t?.notes || ''}`,
        pagaAparte: t?.pagaAparte === true
    })));
    for (const t of viajes) {
        const r = t?.linkedRoute;
        const horas = horasDe(t);
        const esPropio = String(t?.contractType || '').toLowerCase() === 'propio';
        const monto = (delDia.has(Number(t?.id)) ? delDia.get(Number(t?.id))! : costoDelViaje(t))
            + (!esPropio && auxDeTercerizados ? (auxDeTercerizados.get(Number(t?.id)) || 0) : 0);
        const reparto = repartirHoras(
            {
                businessUnit: t?.businessUnit,
                stops: (r?.stops || []) as any,
                tramos: (t?.tramos || []) as any,
                inicio: r?.actualStartTime || t?.exitTime,
                fin: r?.actualEndTime || t?.returnTime,
                unidadesAMano: t?.unidadesAMano
            },
            mapaU,
            horas
        );
        // Las unidades del viaje van SIEMPRE: un viaje sin horas y sin paradas
        // cargadas (tipico de un tercerizado) igual tiene su unidad, y su costo
        // es de esa unidad. Antes caia en SIN UNIDAD y se llevaba la plata de
        // 19 viajes de octubre, $5.510.000, a un casillero que no es de nadie.
        const claves = [...new Set([
            ...Object.keys(reparto.horas),
            ...Object.keys(reparto.paradas),
            ...unidadesDeTexto((t as any).businessUnit)
        ])];
        if (!claves.length) { sumar(SIN_UNIDAD, horas, monto, esPropio); continue; }
        for (const u of claves) {
            const h = reparto.horas[u] || 0;
            const parte = horas > 0 ? h / horas : 1 / claves.length;
            sumar(u, h, monto * parte, esPropio);
        }
    }
    return acc;
}

/** La apertura en filas listas para mostrar, de mayor a menor costo. */
function aperturaEnFilas(acc: Record<string, AperturaUnidad>) {
    return Object.entries(acc)
        .map(([unidad, v]) => ({
            unidad,
            viajes: v.viajes,
            horas: Math.round(v.horas * 100) / 100,
            propio: Math.round(v.propio),
            tercerizado: Math.round(v.terc),
            costo: Math.round(v.propio + v.terc)
        }))
        .sort((a, b) => b.costo - a.costo);
}

/** La apertura por unidad de TODO un ano, mes por mes.
 *
 *  Una sola consulta para los doce meses: pedirlos de a uno serian doce
 *  viajes a la base para dibujar una tabla.
 *  GET /api/v1/costs/unidades-anual?year=2026 */
app.get('/api/v1/costs/unidades-anual', async (req: any, res: any) => {
    try {
        const anio = Number(req.query.year) > 0 ? Number(req.query.year) : new Date().getFullYear();
        const ini = new Date(anio, 0, 1);
        const fin = new Date(anio, 11, 31, 23, 59, 59);
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            include: {
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: { select: { sequence: true, ruta: true, actualArrival: true, actualDeparture: true, isReturnToBase: true, status: true } }
                    }
                },
                // Los tramos que cerro el chofer: son los que mandan al repartir
                // las horas entre las unidades.
                tramos: { orderBy: { orden: 'asc' } }
            }
        });
        const mapaU = await unidadesPorRutaCacheado();
        const limpios = sinViajesDePrueba(viajes as any[]);
        // El sueldo de los auxiliares que anduvieron en tercerizados
        const aux = await auxiliaresDelPeriodo(ini, fin, 8);
        const auxTerc = new Map<number, number>();
        for (const [id, monto] of aux.porViaje) if (!aux.propio.get(id)) auxTerc.set(id, monto);

        // Los doce meses por separado, y ademas el ano entero
        const porMes: Record<string, any[]> = {};
        for (let m = 0; m < 12; m++) {
            const delMes = limpios.filter((t: any) => new Date(t.date).getMonth() === m);
            porMes[MESES_ES[m]] = aperturaEnFilas(aperturaPorUnidad(delMes, mapaU, undefined, auxTerc));
        }
        const total = aperturaEnFilas(aperturaPorUnidad(limpios, mapaU, undefined, auxTerc));

        res.json({ anio, meses: MESES_ES, porMes, total });
    } catch (e: any) {
        console.error('costs/unidades-anual:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Revisa que los numeros del Panel Logistico cierren entre si.
 *
 *  El panel muestra lo mismo contado de varias maneras: tarjetas arriba,
 *  cuatro graficos, dos tablas de recuento y la apertura por unidad. Si dos
 *  de esas cuentas no dan igual, una esta mal -- y mirando la pantalla no se
 *  nota, porque cada cuadro parece razonable por su cuenta.
 *
 *  Cuidado con una trampa: un viaje que reparte para dos unidades aparece en
 *  las DOS filas de la apertura. Sumar esa columna da mas que la cantidad de
 *  viajes, y eso NO es un error: son viajes-por-unidad, otra cosa. La plata
 *  si tiene que dar igual, porque se parte y no se repite.
 *
 *  Solo lee. No escribe nada.
 *  GET /api/admin/panel-coherencia?key=...&month=septiembre&year=2026 */
app.get('/api/admin/panel-coherencia', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const mes = String(req.query.month || '').toLowerCase();
        const mesNum = MONTH_TO_NUM[mes];
        if (mesNum === undefined) return res.status(400).json({ error: 'Mes invalido' });
        const anio = Number(req.query.year) > 0 ? Number(req.query.year) : new Date().getFullYear();

        const ini = new Date(anio, mesNum, 1);
        const fin = new Date(anio, mesNum + 1, 0, 23, 59, 59);
        const crudos = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            include: {
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: { select: { sequence: true, ruta: true, actualArrival: true, actualDeparture: true, isReturnToBase: true, status: true } }
                    }
                },
                // Los tramos que cerro el chofer: son los que mandan al repartir
                // las horas entre las unidades.
                tramos: { orderBy: { orden: 'asc' } }
            }
        });
        const viajes = sinViajesDePrueba(crudos as any[]);

        const vivo = await _costosPropiosDeHoy(mes, anio);
        const auxTerc = await auxiliaresTercerizadosDelMes(mes, anio);
        const costoDe = (t: any) => vivo.costos.get(Number(t?.id)) ?? (Number(t?.value) || 0);
        const esPropio = (t: any) => String(t?.contractType || '').toLowerCase() === 'propio';
        const horasDe = (t: any) => parseTripDurationHrs({
            ...t,
            routeActualStart: t?.linkedRoute?.actualStartTime ?? null,
            routeActualEnd: t?.linkedRoute?.actualEndTime ?? null
        } as any, 0);

        // ── Contado viaje por viaje, que es como lo hacen las tarjetas ──
        const tarjetas = { viajes: viajes.length, propio: 0, terc: 0, horas: 0, propios: 0, tercerizados: 0 };
        for (const t of viajes as any[]) {
            const c = costoDe(t);
            if (esPropio(t)) { tarjetas.propio += c; tarjetas.propios++; }
            else { tarjetas.terc += c + (auxTerc.get(Number(t?.id)) || 0); tarjetas.tercerizados++; }
            tarjetas.horas += horasDe(t);
        }

        // ── Contado por unidad de negocio, que es como lo hace el cuadro ──
        const mapaU = await unidadesPorRutaCacheado();
        const filas = aperturaEnFilas(aperturaPorUnidad(viajes as any[], mapaU, costoDe, auxTerc));
        const cuadro = filas.reduce((a: any, f: any) => ({
            viajes: a.viajes + f.viajes, propio: a.propio + f.propio,
            terc: a.terc + f.tercerizado, horas: a.horas + f.horas
        }), { viajes: 0, propio: 0, terc: 0, horas: 0 });

        // Cuantos viajes reparten para mas de una unidad: es lo que explica
        // que la columna de viajes del cuadro de mas alta que la tarjeta.
        let conVariasUnidades = 0, unidadesSumadas = 0;
        for (const t of viajes as any[]) {
            const n = unidadesDeTexto(t.businessUnit).length;
            if (n > 1) conVariasUnidades++;
            unidadesSumadas += Math.max(1, n);
        }

        // ── Viajes sin horario: a esos el costo se les inventa ──
        const sinHorario = (viajes as any[]).filter((t) => horasDe(t) <= 0);
        const sinUnidad = filas.find((f: any) => f.unidad === SIN_UNIDAD) || null;

        const redondeo = (x: number) => Math.round(x * 100) / 100;
        const difPlata = redondeo((cuadro.propio + cuadro.terc) - (tarjetas.propio + tarjetas.terc));
        const difHoras = redondeo(cuadro.horas - tarjetas.horas);

        res.json({
            mes, anio,
            tarjetas: {
                viajes: tarjetas.viajes, propios: tarjetas.propios, tercerizados: tarjetas.tercerizados,
                costoPropio: Math.round(tarjetas.propio), costoTercerizado: Math.round(tarjetas.terc),
                costoTotal: Math.round(tarjetas.propio + tarjetas.terc),
                horas: redondeo(tarjetas.horas)
            },
            cuadroPorUnidad: {
                filas: filas.length,
                viajes: cuadro.viajes, costoPropio: Math.round(cuadro.propio),
                costoTercerizado: Math.round(cuadro.terc),
                costoTotal: Math.round(cuadro.propio + cuadro.terc),
                horas: redondeo(cuadro.horas)
            },
            controles: {
                laPlataCierra: Math.abs(difPlata) < 1,
                diferenciaDePlata: difPlata,
                lasHorasCierran: Math.abs(difHoras) < 0.5,
                diferenciaDeHoras: difHoras,
                // Esto NO es un error: son viajes-por-unidad contra viajes.
                viajesDelCuadroMenosTarjeta: cuadro.viajes - tarjetas.viajes,
                viajesConVariasUnidades: conVariasUnidades,
                sumaDeUnidadesPorViaje: unidadesSumadas,
                loExplicaElReparto: unidadesSumadas === cuadro.viajes
            },
            avisos: {
                viajesSinHorario: sinHorario.length,
                detalleSinHorario: sinHorario.slice(0, 20).map((t: any) => ({
                    id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                    reparto: t.reparto, chofer: t.driver, contrato: t.contractType
                })),
                sinUnidad: sinUnidad ? { viajes: sinUnidad.viajes, costo: sinUnidad.costo, horas: sinUnidad.horas } : null,
                origenPropios: vivo.pudo ? 'vivo' : 'guardado'
            }
        });
    } catch (e: any) {
        console.error('panel-coherencia:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Lo que cuesta hoy cada viaje propio de un mes, segun los parametros
 *  guardados. Devuelve vacio si el mes no tiene parametros cargados: ahi no
 *  hay con que calcular y vale lo que haya escrito el Motor.
 *
 *  Corre el Motor en simulacion, asi que NO escribe nada: ni parametros, ni
 *  `Trip.value`, ni la foto por unidad. */
async function _costosPropiosDeHoy(mes: string, anio: number): Promise<{ costos: Map<number, number>; pudo: boolean }> {
    const salida = new Map<number, number>();
    try {
        const guardado = await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
        if (!guardado) return { costos: salida, pudo: false };
        const todos = JSON.parse(guardado.value || '{}');
        const params = todos[claveCostos(mes, anio)];
        if (!params || !(Number(params.horas_reales) > 0)) return { costos: salida, pudo: false };

        const r = await correrMotorDeCostos(mes, anio, params, null, true);
        if (!r || r._malPedido) return { costos: salida, pudo: false };
        // `costoPorViaje` viene completo; `trips` viene cortado en 300.
        for (const [id, valor] of Object.entries(r.costoPorViaje || {})) {
            if (Number.isFinite(Number(id))) salida.set(Number(id), Number(valor) || 0);
        }
    } catch (e: any) {
        console.warn('costos propios en vivo:', e?.message || e);
        return { costos: salida, pudo: false };
    }
    // `pudo` es que habia con que calcular, no que haya salido algo: un mes
    // sin viajes propios calcula bien y da cero, y eso no es estar desactualizado.
    return { costos: salida, pudo: true };
}

/** El costo de los auxiliares de cada viaje de un mes, propios y
 *  tercerizados. Lo usa el Panel Logistico: el tercerizado suma esto a su
 *  tarifa (la planilla de viajes no, sigue con la tarifa sola).
 *  GET /api/v1/costs/auxiliares?month=octubre&year=2026 */
app.get('/api/v1/costs/auxiliares', async (req: any, res: any) => {
    try {
        const mes = String(req.query.month || '').toLowerCase();
        const mesNum = MONTH_TO_NUM[mes];
        if (mesNum === undefined) return res.status(400).json({ error: 'Mes invalido' });
        const anio = Number(req.query.year) > 0 ? Number(req.query.year) : new Date().getFullYear();
        let horasPorDefecto = 8;
        try {
            const guardado = await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
            const p = guardado ? (JSON.parse(guardado.value || '{}') || {})[claveCostos(mes, anio)] : null;
            const fb = parseFloat(p?.fallback_hours);
            if (Number.isFinite(fb) && fb > 0 && fb <= 24) horasPorDefecto = fb;
        } catch { /* 8 */ }
        const r = await auxiliaresDelPeriodo(new Date(anio, mesNum, 1), new Date(anio, mesNum + 1, 0, 23, 59, 59), horasPorDefecto);
        const porViaje: Record<number, number> = {};
        for (const [id, monto] of r.porViaje) porViaje[id] = Math.round(monto);
        const suma = (f: (p: any) => number) => Math.round(r.personas.reduce((a, p) => a + f(p), 0));
        res.json({
            mes, anio, porViaje,
            propios: suma((p) => p.costoPropios),
            tercerizados: suma((p) => p.costoTercerizados),
            sinSueldo: r.sinSueldo
        });
    } catch (e: any) {
        console.error('costs/auxiliares:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** La apertura por unidad de negocio del costo de un mes.
 *
 *  Se calcula EN EL SERVIDOR sobre los costos que los viajes tienen cargados
 *  hoy. A proposito no se lee de una foto guardada: una foto envejece apenas
 *  alguien corrige un viaje, y entonces la tabla diria una cosa y la planilla
 *  otra. Asi siempre dice lo mismo que el resto del sistema.
 *
 *  La foto igual se guarda cuando corre "Calcular costos del mes", y de ahi
 *  sale `calculadoEl`: sirve para saber cuando fue la ultima vez.
 *
 *  GET /api/v1/costs/unidades?month=septiembre&year=2026 */
app.get('/api/v1/costs/unidades', async (req: any, res: any) => {
    try {
        const mes = String(req.query.month || '').toLowerCase();
        // MONTH_TO_NUM cuenta desde CERO (enero = 0), igual que los meses de
        // JavaScript. Por eso se compara contra undefined y no con un if a
        // secas: enero vale 0 y un `if (!mesNum)` lo tomaria por invalido.
        const mesNum = MONTH_TO_NUM[mes];
        if (mesNum === undefined) return res.status(400).json({ error: 'Mes invalido' });
        const anio = Number(req.query.year) > 0 ? Number(req.query.year) : new Date().getFullYear();

        // El mismo rango que usa calculate-month, para que las dos pantallas
        // hablen exactamente del mismo mes.
        const ini = new Date(anio, mesNum, 1);
        const fin = new Date(anio, mesNum + 1, 0, 23, 59, 59);
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            include: {
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: { select: { sequence: true, ruta: true, actualArrival: true, actualDeparture: true, isReturnToBase: true, status: true } }
                    }
                },
                // Los tramos que cerro el chofer: son los que mandan al repartir
                // las horas entre las unidades.
                tramos: { orderBy: { orden: 'asc' } }
            }
        });

        const mapaU = await unidadesPorRutaCacheado();

        // Los PROPIOS se costean en vivo, con los parametros que estan
        // guardados hoy. `Trip.value` lo escribe el Motor cuando corre, asi
        // que apenas alguien corrige las horas de un viaje el cuadro se
        // quedaba viejo mientras las tarjetas de arriba ya mostraban otra
        // cosa. Es el mismo calculo del Motor, no una copia: corre su funcion
        // sin escribir nada.
        const costoVivo = await _costosPropiosDeHoy(mes, anio);
        // Y el sueldo de los auxiliares que anduvieron en tercerizados
        const auxTerc = await auxiliaresTercerizadosDelMes(mes, anio);
        const acc = aperturaPorUnidad(
            sinViajesDePrueba(viajes as any[]), mapaU,
            (t) => costoVivo.costos.get(Number(t?.id)) ?? (Number(t?.value) || 0),
            auxTerc
        );
        const unidades = aperturaEnFilas(acc);

        const foto = await prisma.appSettings.findUnique({
            where: { key: `costos_unidades_${claveCostos(mes, anio)}` }
        });
        let calculadoEl: string | null = null;
        try { calculadoEl = foto ? (JSON.parse(foto.value || '{}')?.calculadoEl ?? null) : null; } catch { /* */ }

        res.json({
            mes, anio, calculadoEl,
            // De donde sale el costo de los propios: 'vivo' si se pudo
            // recalcular con los parametros de hoy, 'guardado' si no habia
            // parametros del mes y quedo lo que escribio el Motor.
            origenPropios: costoVivo.pudo ? 'vivo' : 'guardado',
            unidades
        });
    } catch (e: any) {
        console.error('costs/unidades:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Quien visito de verdad una parada.
 *
 *  Sirve para contestar "esta ruta, ¿de que reparto es?" mirando los viajes
 *  que ya pasaron en vez de deducirlo del nombre de la plantilla, que puede
 *  estar mal escrito.
 *
 *  Solo lee.
 *  POST /api/admin/quien-visita { key, paradas: ["NOMBRE", ...], desde?, hasta? } */
app.post('/api/admin/quien-visita', async (req: any, res: any) => {
    const { key, paradas, desde, hasta } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(paradas) || !paradas.length) return res.status(400).json({ error: 'Faltan paradas' });

    const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

    try {
        const buscadas = paradas.map((p: any) => normClientNameForMatch(p)).filter(Boolean);
        const clientes = await prisma.client.findMany({ select: { id: true, name: true } });
        const ids = clientes
            .filter((c) => buscadas.includes(normClientNameForMatch(c.name)))
            .map((c) => ({ id: c.id, name: c.name }));
        if (!ids.length) return res.json({ encontradas: 0, paradas: [], aviso: 'Ninguna de esas paradas existe en el directorio' });

        const where: any = { clientId: { in: ids.map((x) => x.id) } };
        if (desde || hasta) {
            where.route = { date: {} };
            if (desde) where.route.date.gte = new Date(String(desde) + 'T00:00:00.000Z');
            if (hasta) where.route.date.lte = new Date(String(hasta) + 'T23:59:59.999Z');
        }

        const stops = await prisma.stop.findMany({
            where,
            select: {
                ruta: true,
                client: { select: { name: true } },
                route: {
                    select: {
                        date: true,
                        trip: { select: { id: true, date: true, reparto: true, driver: true, businessUnit: true } }
                    }
                }
            }
        });

        // Resumen: por reparto y por dia de la semana
        const porReparto = new Map<string, any>();
        const detalle: any[] = [];
        for (const st of stops as any[]) {
            const t = st.route?.trip;
            if (!t) continue;
            const ymd = new Date(t.date).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
            const [aa, mm, dd] = ymd.split('-').map(Number);
            const dia = DIAS[new Date(Date.UTC(aa, mm - 1, dd)).getUTCDay()];
            const rep = String(t.reparto || 'SIN REPARTO').trim().toUpperCase();

            const k = `${rep}|${dia}`;
            const v = porReparto.get(k) || { reparto: rep, dia, viajes: new Set(), paradas: 0 };
            v.viajes.add(t.id);
            v.paradas++;
            porReparto.set(k, v);

            detalle.push({
                tripId: t.id, fecha: ymd, dia, reparto: t.reparto,
                chofer: t.driver, parada: st.client?.name, rutaDeLaParada: st.ruta || null
            });
        }

        res.json({
            encontradas: ids.length,
            paradas: ids.map((x) => x.name),
            resumen: [...porReparto.values()]
                .map((v) => ({ reparto: v.reparto, dia: v.dia, viajes: v.viajes.size, paradas: v.paradas }))
                .sort((a, b) => b.viajes - a.viajes),
            detalle: detalle.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha))).slice(0, 120)
        });
    } catch (e: any) {
        console.error('quien-visita:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le agrega a cada viaje la ruta SAM que le corresponde, como SEGUNDA ruta.
 *
 *  Las rutas SAM se llaman diciendo cuando van y con que reparto:
 *  "SAM 4 VIERNES R17" = la SAM 4, los viernes, con el R17. Asi que para un
 *  viaje del R17 de un viernes, esa es la que va.
 *
 *  Agrega la ruta a la lista del viaje, le suma su unidad de negocio y le
 *  pone sus paradas al final, antes del deposito, con la ruta estampada.
 *
 *  No toca un viaje que ya arranco: ahi hay paradas marcadas por el chofer y
 *  renumerar seria pisarle el trabajo.
 *
 *  POST /api/admin/agregar-sam { key, desde, hasta, dryRun? } */
app.post('/api/admin/agregar-sam', async (req: any, res: any) => {
    const { key, desde, hasta, dryRun, excluir } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(desde || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(hasta || ''))) {
        return res.status(400).json({ error: 'Faltan desde y hasta (YYYY-MM-DD)' });
    }

    const norm = (x: any) => String(x ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).join(' ');

    // "MIECOLES" esta mal escrito en una plantilla; se acepta igual.
    const DIAS: Record<string, number> = {
        DOMINGO: 0, LUNES: 1, MARTES: 2, MIERCOLES: 3, MIECOLES: 3,
        JUEVES: 4, VIERNES: 5, SABADO: 6
    };

    try {
        const plantillas = await (prisma as any).routeTemplate.findMany({
            select: { name: true, businessUnit: true, stops: { orderBy: { sequence: 'asc' }, select: { name: true } } }
        });

        /** De "SAM 4 VIERNES R17" saca el dia (5) y el reparto ("R17"). */
        const sams: any[] = [];
        for (const t of plantillas) {
            const n = norm(t.name);
            if (!n.startsWith('SAM')) continue;
            const palabras = n.split(' ');
            let dia: number | null = null;
            for (const p of palabras) if (DIAS[p] !== undefined) { dia = DIAS[p]; break; }
            const reparto = palabras[palabras.length - 1];
            if (dia === null || !reparto) continue;
            // Plantillas que se piden dejar afuera: duplicadas o mal nombradas.
            if (Array.isArray(excluir) && excluir.some((e: any) => norm(e) === n)) continue;
            sams.push({ nombre: String(t.name).trim(), dia, reparto, unidad: norm(t.businessUnit), stops: t.stops || [] });
        }

        // El directorio, para resolver los nombres de la plantilla
        const clients = await prisma.client.findMany({ select: { id: true, name: true } });
        const porNombre = new Map<string, { id: string; name: string }>();
        for (const c of clients) {
            const k = normClientNameForMatch(c.name);
            if (k && !porNombre.has(k)) porNombre.set(k, c);
        }

        const viajes = await prisma.trip.findMany({
            where: {
                date: {
                    gte: new Date(String(desde) + 'T00:00:00.000Z'),
                    lte: new Date(String(hasta) + 'T23:59:59.999Z')
                }
            },
            orderBy: [{ date: 'asc' }, { id: 'asc' }],
            select: {
                id: true, date: true, reparto: true, rutas: true, driver: true,
                businessUnit: true, assignedMobileUser: true,
                linkedRoute: {
                    select: {
                        id: true, actualStartTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, sequence: true, clientId: true, isReturnToBase: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });

        const hechos: any[] = [];
        const saltados: any[] = [];

        for (const t of viajes as any[]) {
            const rep = norm(t.reparto);
            if (!rep) continue;
            // El dia de la semana en Buenos Aires, no en UTC
            const ymd = new Date(t.date).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
            const [aa, mm, dd] = ymd.split('-').map(Number);
            const dow = new Date(Date.UTC(aa, mm - 1, dd)).getUTCDay();

            const candidatas = sams.filter((x) => x.dia === dow && x.reparto === rep);
            if (!candidatas.length) continue;

            const yaTiene = Array.isArray(t.rutas) ? t.rutas.map((r: any) => norm(r)) : [];
            const nuevas = candidatas.filter((x) => !yaTiene.includes(norm(x.nombre)));
            if (!nuevas.length) { saltados.push({ id: t.id, fecha: ymd, reparto: t.reparto, motivo: 'ya tiene su SAM' }); continue; }

            const ruta = t.linkedRoute;
            if (!ruta) { saltados.push({ id: t.id, fecha: ymd, reparto: t.reparto, motivo: 'el viaje no tiene paradas cargadas' }); continue; }
            if (ruta.actualStartTime) { saltados.push({ id: t.id, fecha: ymd, reparto: t.reparto, motivo: 'el viaje ya arranco, no se toca' }); continue; }

            const stops = ruta.stops || [];
            const yaEstan = new Set(stops.map((x: any) => x.clientId));
            const agregar: any[] = [];
            const sinMatch: string[] = [];
            for (const c of nuevas) {
                for (const st of c.stops) {
                    const cl = porNombre.get(normClientNameForMatch(st.name));
                    if (!cl) { sinMatch.push(st.name); continue; }
                    if (yaEstan.has(cl.id)) continue;
                    yaEstan.add(cl.id);
                    agregar.push({ clientId: cl.id, parada: cl.name, ruta: c.nombre });
                }
            }

            const rutasFinales = [
                ...(Array.isArray(t.rutas) ? t.rutas.map((r: any) => String(r)) : (t.reparto ? [String(t.reparto)] : [])),
                ...nuevas.map((x) => x.nombre)
            ];
            const unidades = unidadesDeTexto(t.businessUnit);
            for (const c of nuevas) if (c.unidad && !unidades.includes(c.unidad)) unidades.push(c.unidad);

            hechos.push({
                id: t.id, fecha: ymd, reparto: t.reparto, chofer: t.driver, usuarioApp: t.assignedMobileUser,
                sam: nuevas.map((x) => x.nombre),
                rutasAntes: Array.isArray(t.rutas) ? t.rutas : null,
                rutasDespues: rutasFinales,
                unidadesAntes: t.businessUnit,
                unidadesDespues: unidades.join(', '),
                paradasAntes: stops.length,
                agregar, sinMatch,
                _routeId: ruta.id, _stops: stops
            });
        }

        if (!dryRun) {
            for (const h of hechos) {
                await prisma.trip.update({
                    where: { id: h.id },
                    data: { rutas: h.rutasDespues as any, businessUnit: h.unidadesDespues }
                });
                // Las paradas nuevas van antes del deposito, y se renumera todo
                const stops = h._stops;
                const base = stops.find((x: any) => x.isReturnToBase) || null;
                const orden: any[] = [];
                for (const x of stops) { if (!base || x.id !== base.id) orden.push({ id: x.id }); }
                for (const a of h.agregar) orden.push({ clientId: a.clientId, ruta: a.ruta });
                if (base) orden.push({ id: base.id });

                let sec = 0;
                for (const o of orden) {
                    sec++;
                    if (o.id) await prisma.stop.update({ where: { id: o.id }, data: { sequence: sec } });
                    else await prisma.stop.create({
                        data: {
                            routeId: h._routeId, clientId: o.clientId, sequence: sec,
                            status: 'PENDING', ruta: o.ruta, isReturnToBase: false
                        }
                    });
                }
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Trip', hechos.map((h: any) => h.id).join(','),
                    `ruta SAM agregada a ${hechos.length} viaje(s)`, null,
                    { detalle: hechos.map((h: any) => ({ id: h.id, sam: h.sam, paradas: h.agregar.length })) });
            }
        }

        res.json({
            dryRun: !!dryRun,
            desde, hasta,
            plantillasSam: sams.length,
            viajes: hechos.length,
            paradas: hechos.reduce((a: number, h: any) => a + h.agregar.length, 0),
            hechos: hechos.map(({ _routeId, _stops, ...r }: any) => r),
            saltados
        });
    } catch (e: any) {
        console.error('agregar-sam:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** DESARROLLO pasa a ser DESARROLLO LOMAS / LANUS / BROWN, segun el partido.
 *
 *  Un desarrollo no se reparte en una localidad, pero si pertenece a un
 *  partido: es la unidad geografica con la que se maneja. Igual que SAE, que
 *  ya esta abierto en SAE LANUS / SAE LOMAS / SAE BROWN.
 *
 *  El partido sale de las paradas del viaje: el que mas se repite. Si no se
 *  puede determinar, el viaje NO se toca y se informa: ponerle uno a dedo
 *  seria peor que dejarlo como esta.
 *
 *  Tambien corrige las paradas que digan "DESARROLLO" a secas: si la unidad
 *  pasa a llamarse distinto, esa parada se queda huerfana.
 *
 *  POST /api/admin/desarrollo-por-partido { key, dryRun? } */
app.post('/api/admin/desarrollo-por-partido', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });

    const norm = (x: any) => String(x ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).join(' ');

    /** El partido, con el nombre corto que ya usa el catalogo (SAE LOMAS...). */
    const corto = (texto: any): string | null => {
        const t = norm(texto);
        if (!t) return null;
        if (t.includes('LOMAS')) return 'LOMAS';
        if (t.includes('LANUS')) return 'LANUS';
        if (t.includes('BROWN')) return 'BROWN';
        return null;
    };

    try {
        const viajes = await prisma.trip.findMany({
            where: { businessUnit: { contains: 'DESARROLLO', mode: 'insensitive' } },
            orderBy: { id: 'asc' },
            select: {
                id: true, date: true, reparto: true, driver: true, businessUnit: true,
                zone: true, locality: true,
                linkedRoute: {
                    select: {
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: {
                                id: true, ruta: true,
                                client: { select: { name: true, partido: true, localidad: true, zone: true } }
                            }
                        }
                    }
                }
            }
        });

        const hechos: any[] = [];
        const sinPartido: any[] = [];

        for (const t of viajes as any[]) {
            const unidades = unidadesDeTexto(t.businessUnit);
            if (!unidades.includes('DESARROLLO')) continue;   // ya esta abierto

            // El partido que mas se repite entre las paradas. Si no hay
            // paradas con dato, se mira la zona del viaje.
            //
            // En un viaje de VARIAS unidades se miran SOLO las paradas que son
            // del desarrollo. Si no, el partido podria salir de una parada de
            // otra unidad: en los dos viajes RETIRO + DESARROLLO, el unico dato
            // venia de MAXICONSUMO, que es la parada del RETIRO.
            const todas = t.linkedRoute?.stops || [];
            const delDesarrollo = todas.filter((x: any) => norm(x.ruta) === 'DESARROLLO');
            const stops = (unidades.length > 1 && delDesarrollo.length) ? delDesarrollo : todas;
            const cuenta = new Map<string, number>();
            for (const x of stops) {
                const p = corto(x.client?.partido) || corto(x.client?.localidad) || corto(x.client?.zone);
                if (p) cuenta.set(p, (cuenta.get(p) || 0) + 1);
            }
            let partido: string | null = null;
            let apoyo = '';
            if (cuenta.size) {
                const orden = [...cuenta.entries()].sort((a, b) => b[1] - a[1]);
                partido = orden[0][0];
                apoyo = `${orden[0][1]}/${stops.length} paradas`;
            } else {
                partido = corto(t.zone) || corto(t.locality);
                if (partido) apoyo = 'zona del viaje';
            }

            if (!partido) {
                sinPartido.push({
                    id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                    reparto: t.reparto, chofer: t.driver, unidades: t.businessUnit,
                    zona: t.zone || null, paradas: stops.map((x: any) => x.client?.name).slice(0, 8)
                });
                continue;
            }

            const nueva = `DESARROLLO ${partido}`;
            const unidadesNuevas = unidades.map((u) => (u === 'DESARROLLO' ? nueva : u));
            // Las paradas que decian DESARROLLO a secas pasan a la nueva
            const paradasACambiar = todas
                .filter((x: any) => norm(x.ruta) === 'DESARROLLO')
                .map((x: any) => ({ stopId: x.id, parada: x.client?.name }));

            hechos.push({
                id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, chofer: t.driver,
                antes: t.businessUnit, ahora: unidadesNuevas.join(', '),
                partido, apoyo, paradasACambiar
            });
        }

        if (!dryRun) {
            for (const h of hechos) {
                await prisma.trip.update({ where: { id: h.id }, data: { businessUnit: h.ahora } });
                for (const p of h.paradasACambiar) {
                    await prisma.stop.update({ where: { id: p.stopId }, data: { ruta: `DESARROLLO ${h.partido}` } });
                }
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Trip', hechos.map((h: any) => h.id).join(','),
                    `DESARROLLO abierto por partido en ${hechos.length} viaje(s)`, null, { detalle: hechos });
            }
        }

        res.json({
            dryRun: !!dryRun,
            viajes: hechos.length,
            paradas: hechos.reduce((a: number, h: any) => a + h.paradasACambiar.length, 0),
            hechos,
            sinPartido
        });
    } catch (e: any) {
        console.error('desarrollo-por-partido:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le pone la unidad de negocio a paradas puntuales, nombradas una por una.
 *
 *  Para los viajes que no vienen de una ruta predefinida: ahi no hay plantilla
 *  contra la cual comparar y la unica forma es decir, parada por parada, de
 *  quien es. Es lo mismo que hace el desplegable de la pantalla, pero en
 *  tanda.
 *
 *  Verifica que la unidad sea UNA DE LAS DEL VIAJE: si no, la parada quedaria
 *  igual de huerfana que antes y nadie se enteraria.
 *
 *  POST /api/admin/paradas-set-unidad
 *  { key, items: [{ tripId, parada, unidad }], dryRun? } */
app.post('/api/admin/paradas-set-unidad', async (req: any, res: any) => {
    const { key, items, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Faltan items' });

    const norm = (x: any) => String(x ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).join(' ');

    try {
        const ids = [...new Set(items.map((x: any) => Number(x.tripId)).filter(Number.isFinite))];
        const viajes = await prisma.trip.findMany({
            where: { id: { in: ids } },
            select: {
                id: true, businessUnit: true, reparto: true,
                linkedRoute: {
                    select: {
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, ruta: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });
        const porId = new Map(viajes.map((t: any) => [t.id, t]));

        const hechos: any[] = [];
        const fallaron: any[] = [];

        for (const it of items as any[]) {
            const tripId = Number(it?.tripId);
            const unidad = String(it?.unidad ?? '').trim().toUpperCase();
            const quiero = norm(it?.parada);
            const t: any = porId.get(tripId);

            if (!t) { fallaron.push({ ...it, motivo: 'el viaje no existe' }); continue; }
            const unidades = unidadesDeTexto(t.businessUnit);
            if (!unidades.includes(unidad)) {
                fallaron.push({ ...it, motivo: `"${unidad}" no es una unidad de este viaje (${unidades.join(' + ')})` });
                continue;
            }
            const stops = t.linkedRoute?.stops || [];
            const candidatos = stops.filter((x: any) => norm(x.client?.name) === quiero);
            if (candidatos.length !== 1) {
                fallaron.push({ ...it, motivo: candidatos.length ? 'hay mas de una parada con ese nombre' : 'no se encontro esa parada' });
                continue;
            }
            const stop = candidatos[0];
            hechos.push({
                tripId, stopId: stop.id, parada: stop.client?.name,
                antes: stop.ruta || null, ahora: unidad
            });
        }

        if (!dryRun) {
            for (const h of hechos) {
                await prisma.stop.update({ where: { id: h.stopId }, data: { ruta: h.ahora } });
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Stop',
                    [...new Set(hechos.map((h: any) => h.tripId))].join(','),
                    `unidad de negocio puesta a mano en ${hechos.length} parada(s)`, null, { detalle: hechos });
            }
        }

        res.json({ dryRun: !!dryRun, paradas: hechos.length, hechos, fallaron });
    } catch (e: any) {
        console.error('paradas-set-unidad:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Los viajes que reparten para VARIAS unidades y cuyas paradas no dicen de
 *  cual son. En esos, el reparto de horas manda todo a SIN UNIDAD.
 *
 *  Devuelve cada viaje con sus paradas, el horario de cada una y cuanto duro
 *  el tramo, para poder decidir a quien le toca cada una.
 *
 *  Solo lee.
 *  POST /api/admin/paradas-sin-unidad { key, desde?, hasta?, soloLibre? } */
app.post('/api/admin/paradas-sin-unidad', async (req: any, res: any) => {
    const { key, desde, hasta, soloLibre } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });

    try {
        const where: any = {};
        if (desde || hasta) {
            where.date = {};
            if (desde) where.date.gte = new Date(String(desde) + 'T00:00:00.000Z');
            if (hasta) where.date.lte = new Date(String(hasta) + 'T23:59:59.999Z');
        }

        const viajes = await prisma.trip.findMany({
            where,
            orderBy: { id: 'asc' },
            select: {
                id: true, date: true, reparto: true, rutas: true, driver: true,
                businessUnit: true, exitTime: true, returnTime: true,
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: {
                                id: true, sequence: true, ruta: true, status: true,
                                isReturnToBase: true, actualArrival: true, actualDeparture: true,
                                client: { select: { name: true } }
                            }
                        }
                    }
                }
            }
        });

        const mapaU = await unidadesPorRutaCacheado();
        const hm = (d: any) => d ? new Date(d).toLocaleTimeString('es-AR',
            { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' }) : null;

        const salida: any[] = [];
        for (const t of viajes as any[]) {
            const unidades = unidadesDeTexto(t.businessUnit);
            if (unidades.length < 2) continue;
            if (soloLibre && !/^libre$/i.test(String(t.reparto || '').trim())) continue;

            const stops = t.linkedRoute?.stops || [];
            const utiles = stops.filter((x: any) => !esVueltaAlDeposito(x));
            const sinMarcar = utiles.filter((x: any) => !String(x.ruta || '').trim());
            if (!sinMarcar.length) continue;

            // El tramo de cada parada: desde donde quedo la anterior hasta que
            // se cerro esta. Es exactamente lo que reparte el calculo de horas,
            // asi que sirve para ver cuanto se lleva cada una.
            const inicio = t.linkedRoute?.actualStartTime || t.exitTime || null;
            let cursor = inicio ? new Date(inicio).getTime() : null;
            const paradas = stops.map((x: any) => {
                const cierre = x.actualDeparture || x.actualArrival || null;
                let tramo = null;
                if (cursor != null && cierre) {
                    const tt = new Date(cierre).getTime();
                    if (tt > cursor) { tramo = Math.round((tt - cursor) / 36000) / 100; cursor = tt; }
                }
                return {
                    seq: x.sequence,
                    nombre: x.client?.name || '-',
                    deposito: esVueltaAlDeposito(x),
                    ruta: x.ruta || null,
                    unidad: unidadDeParada(x, mapaU, unidades),
                    llegada: hm(x.actualArrival),
                    salida: hm(x.actualDeparture),
                    horasDelTramo: tramo
                };
            });

            salida.push({
                id: t.id,
                fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto,
                chofer: t.driver,
                unidades,
                inicio: hm(inicio),
                fin: hm(t.linkedRoute?.actualEndTime || t.returnTime),
                paradas,
                sinMarcar: sinMarcar.length,
                total: utiles.length
            });
        }

        res.json({
            viajes: salida.length,
            paradasSinMarcar: salida.reduce((a, v) => a + v.sinMarcar, 0),
            detalle: salida
        });
    } catch (e: any) {
        console.error('paradas-sin-unidad:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Carga la localidad de clientes puntuales (la usa la hoja de ruta).
 *  Por defecto solo completa los que no tienen; pisar = reemplaza la que hay.
 *  Guarda un respaldo de lo que habia en appSettings.
 *  POST /api/admin/clientes-set-localidad { key, items: [{ id, localidad }], pisar?, dryRun? } */
app.post('/api/admin/clientes-set-localidad', async (req: any, res: any) => {
    const { key, items, pisar, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Faltan items' });
    try {
        const ids = items.map((x: any) => String(x?.id || '')).filter(Boolean);
        const actuales = await prisma.client.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, localidad: true } });
        const porId = new Map(actuales.map((c) => [c.id, c]));
        const cambios: any[] = [], saltados: any[] = [];
        for (const it of items as any[]) {
            const c = porId.get(String(it?.id || ''));
            const nueva = String(it?.localidad || '').trim().toUpperCase();
            if (!c) { saltados.push({ id: it?.id, motivo: 'no existe' }); continue; }
            if (!nueva) { saltados.push({ id: c.id, name: c.name, motivo: 'sin localidad' }); continue; }
            if (String(c.localidad || '').trim() && !pisar) { saltados.push({ id: c.id, name: c.name, motivo: 'ya tiene: ' + c.localidad }); continue; }
            if (String(c.localidad || '').trim().toUpperCase() === nueva) continue;
            cambios.push({ id: c.id, name: c.name, antes: c.localidad || null, ahora: nueva });
        }
        if (!dryRun && cambios.length) {
            await prisma.appSettings.create({
                data: { key: `clients_localidad_backup_${new Date().toISOString().replace(/[:.]/g, '-')}`, value: JSON.stringify(actuales) }
            });
            for (const c of cambios) await prisma.client.update({ where: { id: c.id }, data: { localidad: c.ahora } });
            await logAction(req, 'UPDATE', 'client', 0, `Localidad cargada en ${cambios.length} cliente(s)`, null, { cambios }).catch(() => {});
        }
        res.json({ dryRun: !!dryRun, cambios, saltados });
    } catch (e: any) {
        console.error('clientes-set-localidad:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Mete UNA parada en un lugar exacto de los viajes de una ruta: primera, o
 *  despues de otra parada. Es para cuando se cambia una ruta predefinida y los
 *  viajes del mes ya estaban creados con la plantilla vieja (nov 2026: San
 *  Pablo primera en R7, ES 45 despues de ES.924 en R11).
 *
 *  Guarda con guardarParadasDelViaje sin forzar: un viaje que ya arranco o
 *  tiene paradas marcadas por el chofer se rechaza solo y queda como estaba.
 *  Si el viaje ya tiene ese cliente, no lo duplica.
 *
 *  POST /api/admin/insertar-parada-en-viajes
 *  { key, ruta: 'R11', desde: 'YYYY-MM-DD', hasta: 'YYYY-MM-DD', clienteId,
 *    despuesDe?: 'ES.924' (sin esto va primera), dryRun? } */
app.post('/api/admin/insertar-parada-en-viajes', async (req: any, res: any) => {
    const { key, ruta, desde, hasta, clienteId, despuesDe, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const nombreRuta = String(ruta || '').trim().toUpperCase();
    if (!nombreRuta) return res.status(400).json({ error: 'Falta ruta' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(desde || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(hasta || ''))) {
        return res.status(400).json({ error: 'Faltan desde y hasta (YYYY-MM-DD)' });
    }
    try {
        const cliente = await prisma.client.findUnique({ where: { id: String(clienteId || '') }, select: { id: true, name: true } });
        if (!cliente) return res.status(400).json({ error: 'El cliente no existe' });
        const ancla = despuesDe ? normClientNameForMatch(String(despuesDe)) : null;

        const viajes = await prisma.trip.findMany({
            where: { date: { gte: new Date(desde + 'T00:00:00.000Z'), lte: new Date(hasta + 'T23:59:59.999Z') } },
            orderBy: { date: 'asc' },
            select: {
                id: true, date: true, reparto: true, rutas: true, driver: true, status: true,
                linkedRoute: {
                    select: {
                        id: true, actualStartTime: true, actualEndTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, clientId: true, ruta: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });
        const deLaRuta = viajes.filter((t: any) => {
            if (String(t.reparto || '').trim().toUpperCase() === nombreRuta) return true;
            return Array.isArray(t.rutas) && t.rutas.some((r: any) => String(r || '').trim().toUpperCase() === nombreRuta);
        });

        const hechos: any[] = [];
        const saltados: any[] = [];
        for (const t of deLaRuta as any[]) {
            const fecha = new Date(t.date).toISOString().slice(0, 10);
            const r = t.linkedRoute;
            const stops = r?.stops || [];
            if (!stops.length) { saltados.push({ id: t.id, fecha, motivo: 'no tiene paradas cargadas' }); continue; }
            if (r.actualStartTime || r.actualEndTime) { saltados.push({ id: t.id, fecha, motivo: 'ya arranco' }); continue; }
            if (stops.some((x: any) => x.clientId === cliente.id)) { saltados.push({ id: t.id, fecha, motivo: 'ya la tiene' }); continue; }

            let donde = 0;
            if (ancla) {
                const i = stops.findIndex((x: any) => normClientNameForMatch(x.client?.name) === ancla);
                if (i < 0) { saltados.push({ id: t.id, fecha, motivo: `no tiene ${despuesDe}` }); continue; }
                donde = i + 1;
            }
            // La parada nueva es de la misma ruta que la de al lado
            const vecina = stops[ancla ? donde - 1 : 0];
            const clientIds = stops.map((x: any) => x.clientId);
            const rutas = stops.map((x: any) => x.ruta || null);
            clientIds.splice(donde, 0, cliente.id);
            rutas.splice(donde, 0, vecina?.ruta || null);

            const item: any = { id: t.id, fecha, chofer: t.driver, posicion: donde + 1, paradas: clientIds.length };
            if (!dryRun) {
                const g = await guardarParadasDelViaje(t.id, clientIds, { forzar: false, rutas });
                if (!g.ok) { saltados.push({ id: t.id, fecha, motivo: g.body?.error || ('error ' + g.status) }); continue; }
                io.emit('trip:updated', { tripId: t.id, hint: 'paradas_actualizadas' });
            }
            hechos.push(item);
        }

        if (!dryRun && hechos.length) {
            await logAction(req, 'UPDATE', 'trip', 0,
                `${cliente.name} agregada ${ancla ? 'despues de ' + despuesDe : 'primera'} en ${hechos.length} viaje(s) de ${nombreRuta}`,
                null, { ruta: nombreRuta, desde, hasta, viajes: hechos.map((h) => h.id) }).catch(() => {});
        }
        res.json({ dryRun: !!dryRun, cliente: cliente.name, ruta: nombreRuta, viajes: deLaRuta.length, hechos, saltados });
    } catch (e: any) {
        console.error('insertar-parada-en-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Les suma a los viajes las paradas de las rutas que tienen cargadas pero
 *  que nunca trajeron sus paradas.
 *
 *  El caso: se crea el viaje con R17, despues se le agrega SAM 4. Hasta el
 *  arreglo de hoy eso cargaba la ruta y la unidad de negocio pero ni una sola
 *  parada, asi que el chofer no las veia y no entraban en ningun calculo.
 *
 *  Que hace, viaje por viaje:
 *    1. mira las rutas del viaje (Trip.rutas) que coincidan con el filtro;
 *    2. resuelve las paradas de cada plantilla contra el directorio;
 *    3. le pone `ruta` a las paradas que ya estaban y no la tenian;
 *    4. agrega las que faltan, antes del deposito, y renumera.
 *
 *  No toca un viaje que ya arranco: ahi hay paradas marcadas por el chofer y
 *  renumerar seria pisarle el trabajo.
 *
 *  POST /api/admin/sumar-paradas-de-ruta
 *  { key, fecha?: 'YYYY-MM-DD', ids?: [tripId], contiene?: 'SAM', dryRun? } */
app.post('/api/admin/sumar-paradas-de-ruta', async (req: any, res: any) => {
    const { key, fecha, ids, contiene, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });

    const filtro = String(contiene || '').trim().toUpperCase();
    const norm = (x: any) => String(x ?? '').trim().toUpperCase();

    try {
        const where: any = {};
        if (Array.isArray(ids) && ids.length) {
            where.id = { in: ids.map(Number).filter(Number.isFinite) };
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || ''))) {
            where.date = {
                gte: new Date(String(fecha) + 'T00:00:00.000Z'),
                lte: new Date(String(fecha) + 'T23:59:59.999Z')
            };
        } else {
            return res.status(400).json({ error: 'Falta fecha (YYYY-MM-DD) o ids' });
        }

        const viajes = await prisma.trip.findMany({
            where,
            orderBy: { id: 'asc' },
            select: {
                id: true, date: true, reparto: true, rutas: true, driver: true,
                businessUnit: true, assignedMobileUser: true,
                linkedRoute: {
                    select: {
                        id: true, actualStartTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: {
                                id: true, sequence: true, ruta: true, status: true,
                                isReturnToBase: true, clientId: true,
                                client: { select: { id: true, name: true } }
                            }
                        }
                    }
                }
            }
        });

        // El directorio, una sola vez.
        const clients = await prisma.client.findMany({ select: { id: true, name: true } });
        const porNombre = new Map<string, { id: string; name: string }>();
        for (const c of clients) {
            const n = normClientNameForMatch(c.name);
            if (n && !porNombre.has(n)) porNombre.set(n, c);
        }

        // Las plantillas, una sola vez.
        const plantillas = await (prisma as any).routeTemplate.findMany({
            select: { name: true, businessUnit: true, stops: { orderBy: { sequence: 'asc' }, select: { name: true } } }
        });
        const plantillaPorNombre = new Map<string, any>();
        for (const t of plantillas) plantillaPorNombre.set(norm(t.name), t);

        /** Las paradas de una plantilla, ya resueltas contra el directorio. */
        const paradasDe = (nombre: string) => {
            const t = plantillaPorNombre.get(norm(nombre));
            if (!t) return null;
            const encontradas: Array<{ clientId: string; name: string }> = [];
            const sinMatch: string[] = [];
            for (const st of t.stops || []) {
                const c = porNombre.get(normClientNameForMatch(st.name));
                if (c) encontradas.push({ clientId: c.id, name: c.name });
                else sinMatch.push(st.name);
            }
            return { unidad: norm(t.businessUnit), encontradas, sinMatch };
        };

        const hechos: any[] = [];
        const saltados: any[] = [];

        for (const t of viajes as any[]) {
            const lista: string[] = Array.isArray(t.rutas)
                ? t.rutas.map((r: any) => norm(r)).filter(Boolean)
                : [];
            if (lista.length < 2) { saltados.push({ id: t.id, motivo: 'tiene una sola ruta' }); continue; }

            // Las rutas que hay que traer: las que pasan el filtro, sin contar
            // la primera (esa ya trajo sus paradas al crear el viaje).
            const aTraer = lista.slice(1).filter((n) => !filtro || n.includes(filtro));
            if (!aTraer.length) { saltados.push({ id: t.id, rutas: lista, motivo: `ninguna otra ruta contiene "${filtro}"` }); continue; }

            const ruta = t.linkedRoute;
            if (!ruta) { saltados.push({ id: t.id, motivo: 'el viaje no tiene paradas cargadas' }); continue; }
            if (ruta.actualStartTime) { saltados.push({ id: t.id, motivo: 'el viaje ya arranco, no se toca' }); continue; }

            const stops = ruta.stops || [];
            const yaEstan = new Set(stops.map((x: any) => x.clientId));
            const esBase = (x: any) => x.isReturnToBase || /^(REAL\s*(DE\s*)?(14|CATORCE)|DEPOSITO|R\s*14)\b/
                .test(normClientNameForMatch(x.client?.name || '').toUpperCase());

            // De que ruta es cada parada que ya estaba, para las que no lo dicen
            const deQuePlantilla = new Map<string, string>();
            for (const nombre of lista) {
                const p = paradasDe(nombre);
                if (!p) continue;
                for (const e of p.encontradas) if (!deQuePlantilla.has(e.clientId)) deQuePlantilla.set(e.clientId, nombre);
            }

            const marcar: any[] = [];
            for (const x of stops) {
                if (esBase(x)) continue;
                if (String(x.ruta || '').trim()) continue;
                const de = deQuePlantilla.get(x.clientId);
                if (de) marcar.push({ stopId: x.id, parada: x.client?.name, ruta: de });
            }

            const agregar: any[] = [];
            const sinPlantilla: string[] = [];
            const sinMatch: string[] = [];
            for (const nombre of aTraer) {
                const p = paradasDe(nombre);
                if (!p) { sinPlantilla.push(nombre); continue; }
                sinMatch.push(...p.sinMatch);
                for (const e of p.encontradas) {
                    if (yaEstan.has(e.clientId)) continue;
                    yaEstan.add(e.clientId);
                    agregar.push({ clientId: e.clientId, parada: e.name, ruta: nombre });
                }
            }

            if (!marcar.length && !agregar.length) {
                saltados.push({ id: t.id, rutas: lista, motivo: 'no falta nada', sinPlantilla, sinMatch });
                continue;
            }

            hechos.push({
                id: t.id,
                fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, rutas: lista, unidades: t.businessUnit,
                chofer: t.driver, usuarioApp: t.assignedMobileUser,
                paradasAhora: stops.length,
                marcar, agregar, sinPlantilla, sinMatch,
                _routeId: ruta.id,
                _stops: stops
            });
        }

        if (!dryRun) {
            for (const h of hechos) {
                // 1) la ruta de las que ya estaban
                for (const m of h.marcar) {
                    await prisma.stop.update({ where: { id: m.stopId }, data: { ruta: m.ruta } });
                }
                // 2) las nuevas, antes del deposito
                const stops = h._stops;
                const base = stops.find((x: any) => x.isReturnToBase) || null;
                let sec = 0;
                const orden: Array<{ id?: number; clientId: string; ruta?: string }> = [];
                for (const x of stops) {
                    if (base && x.id === base.id) continue;
                    orden.push({ id: x.id, clientId: x.clientId });
                }
                for (const a of h.agregar) orden.push({ clientId: a.clientId, ruta: a.ruta });
                if (base) orden.push({ id: base.id, clientId: base.clientId });

                for (const o of orden) {
                    sec++;
                    if (o.id) {
                        await prisma.stop.update({ where: { id: o.id }, data: { sequence: sec } });
                    } else {
                        await prisma.stop.create({
                            data: {
                                routeId: h._routeId, clientId: o.clientId, sequence: sec,
                                status: 'PENDING', ruta: o.ruta || null, isReturnToBase: false
                            }
                        });
                    }
                }
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Stop', hechos.map((h: any) => h.id).join(','),
                    `paradas de la segunda ruta sumadas a ${hechos.length} viaje(s)`, null,
                    { detalle: hechos.map((h: any) => ({ id: h.id, agregadas: h.agregar.length, marcadas: h.marcar.length })) });
            }
        }

        res.json({
            dryRun: !!dryRun,
            fecha: fecha || null,
            filtro,
            viajes: hechos.length,
            paradasAgregadas: hechos.reduce((a: number, h: any) => a + h.agregar.length, 0),
            paradasMarcadas: hechos.reduce((a: number, h: any) => a + h.marcar.length, 0),
            hechos: hechos.map(({ _routeId, _stops, ...resto }: any) => resto),
            saltados
        });
    } catch (e: any) {
        console.error('sumar-paradas-de-ruta:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Les pone la ruta a las paradas viejas, mirando la plantilla del reparto.
 *
 *  Los viajes de antes de esta semana tienen las paradas sin ruta. Con una
 *  sola unidad no molesta (la parada hereda la unica que hay), pero con dos el
 *  sistema no sabe de quien es cada hora y las manda a SIN UNIDAD.
 *
 *  La idea, que es de juanma: una parada que esta en la ruta predefinida es
 *  del reparto; una que NO esta es del otro trabajo. En los R6 la que sobra es
 *  siempre la panaderia, en los R9 siempre Mi Cabania: son los retiros.
 *
 *  A las que estan se les pone el reparto; a las que no, el nombre de la otra
 *  unidad del viaje. La vuelta al deposito no se toca.
 *
 *  POST /api/admin/paradas-rellenar-ruta { key, ids: [tripId], dryRun? } */
app.post('/api/admin/paradas-rellenar-ruta', async (req: any, res: any) => {
    const { key, ids, desde, hasta, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const lista = Array.isArray(ids) ? ids.map(Number).filter(Number.isFinite) : [];
    const porFecha = /^\d{4}-\d{2}-\d{2}$/.test(String(desde || '')) && /^\d{4}-\d{2}-\d{2}$/.test(String(hasta || ''));
    if (!lista.length && !porFecha) return res.status(400).json({ error: 'Faltan ids o desde/hasta' });

    const norm = (x: any) => String(x ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean).join(' ');
    const esBase = (n: any) => /^(REAL (DE )?(14|CATORCE)|DEPOSITO|R 14)/.test(norm(n));

    try {
        const plantillas = await (prisma as any).routeTemplate.findMany({
            select: { name: true, businessUnit: true, stops: { select: { name: true } } }
        });
        const porNombre = new Map<string, { unidad: string; paradas: Set<string> }>();
        for (const t of plantillas) {
            porNombre.set(norm(t.name), {
                unidad: norm(t.businessUnit),
                paradas: new Set((t.stops || []).map((p: any) => norm(p.name)))
            });
        }

        const viajes = await prisma.trip.findMany({
            where: lista.length
                ? { id: { in: lista } }
                : {
                    date: {
                        gte: new Date(String(desde) + 'T00:00:00.000Z'),
                        lte: new Date(String(hasta) + 'T23:59:59.999Z')
                    }
                },
            select: {
                id: true, date: true, reparto: true, businessUnit: true,
                linkedRoute: {
                    select: {
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, sequence: true, ruta: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });

        const hechos: any[] = [];
        const saltados: any[] = [];
        for (const t of viajes as any[]) {
            const rep = norm(t.reparto);
            const plant = porNombre.get(rep);
            if (!plant) { saltados.push({ id: t.id, reparto: t.reparto, motivo: 'el reparto no es una ruta predefinida' }); continue; }
            const unidades = unidadesDeTexto(t.businessUnit);
            // La "otra" unidad: la del viaje que no es la de la ruta.
            //
            // Con UNA sola unidad no hay "otra", y esta bien: todas las paradas
            // son del reparto. Antes esos viajes se saltaban enteros y se
            // quedaban sin la ruta estampada, que es justo lo que despues hace
            // falta para repartir las horas y para imprimir la hoja.
            const otras = unidades.filter((u) => u !== plant.unidad);
            if (otras.length > 1) {
                saltados.push({ id: t.id, reparto: t.reparto, motivo: `hay mas de una otra unidad (${t.businessUnit})` });
                continue;
            }
            const otra = otras[0] || null;

            const cambios: any[] = [];
            for (const p of (t.linkedRoute?.stops || [])) {
                if (esBase(p.client?.name)) continue;
                if (String(p.ruta || '').trim()) continue;         // ya tiene, no se pisa
                const dentro = plant.paradas.has(norm(p.client?.name));
                // Una parada que no esta en la plantilla y no hay otra unidad a
                // la cual mandarla se deja como esta: inventarle una seria peor.
                if (!dentro && !otra) continue;
                const ruta = dentro ? String(t.reparto).trim() : otra;
                cambios.push({ stopId: p.id, parada: p.client?.name, dentroDeLaRuta: dentro, ruta });
            }
            if (!cambios.length) { saltados.push({ id: t.id, reparto: t.reparto, motivo: 'no hay paradas sin ruta' }); continue; }
            hechos.push({
                id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, unidades: t.businessUnit,
                delReparto: cambios.filter((c) => c.dentroDeLaRuta).length,
                deLaOtra: cambios.filter((c) => !c.dentroDeLaRuta).map((c) => c.parada),
                cambios
            });
        }

        if (!dryRun) {
            for (const h of hechos) {
                for (const c of h.cambios) {
                    await prisma.stop.update({ where: { id: c.stopId }, data: { ruta: c.ruta } });
                }
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Stop', hechos.map((h: any) => h.id).join(','),
                    `ruta rellenada en ${hechos.length} viaje(s)`, null, { detalle: hechos });
            }
        }
        res.json({
            dryRun: !!dryRun,
            viajes: hechos.length,
            paradas: hechos.reduce((a: number, h: any) => a + h.cambios.length, 0),
            saltados, hechos
        });
    } catch (e: any) {
        console.error('paradas-rellenar-ruta:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Las paradas de unos viajes, con sus horarios. Para poder reconstruir a que
 *  hora empezo de verdad la segunda ruta de un viaje partido en dos.
 *  GET /api/admin/paradas-de-viajes?key=...&ids=1,2,3 */
/** Los puntos de GPS de un dia cuyo recorrido ya no existe (el viaje se
 *  borro). Al borrar un viaje los puntos no se borran: quedan con el numero
 *  de la ruta vieja. Sirven para reconstruir a que hora estuvo en cada lugar.
 *  Solo lee. GET /api/admin/gps-huerfano?key=...&fecha=AAAA-MM-DD */
app.get('/api/admin/gps-huerfano', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = String(req.query.fecha || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return res.status(400).json({ error: 'Falta fecha=AAAA-MM-DD' });
        // El dia de Buenos Aires
        const desde = new Date(`${ymd}T03:00:00.000Z`), hasta = new Date(desde.getTime() + 24 * 3600_000);
        const rutasConPuntos = await prisma.deviceLocation.findMany({
            where: { timestamp: { gte: desde, lt: hasta }, routeId: { not: null } },
            distinct: ['routeId'], select: { routeId: true }
        });
        const ids = rutasConPuntos.map((r) => r.routeId!) as number[];
        const vivas = new Set((await prisma.route.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id));
        const huerfanas = ids.filter((id) => !vivas.has(id));
        const salida: any[] = [];
        for (const routeId of huerfanas) {
            const pts = await prisma.deviceLocation.findMany({
                where: { routeId, timestamp: { gte: desde, lt: hasta } },
                orderBy: { timestamp: 'asc' },
                select: { deviceId: true, deviceLabel: true, driverId: true, latitude: true, longitude: true, accuracy: true, speed: true, timestamp: true }
            });
            // Uno cada 10 s alcanza para saber cuando llego y cuando se fue
            const finos: any[] = [];
            let ult = 0;
            for (const p of pts) {
                const t = p.timestamp.getTime();
                if (t - ult < 10_000) continue;
                ult = t;
                finos.push([p.latitude, p.longitude, p.timestamp.toISOString(), p.speed ?? null, p.accuracy ?? null]);
            }
            salida.push({
                routeId, deviceId: pts[0]?.deviceId, deviceLabel: pts[0]?.deviceLabel, driverId: pts[0]?.driverId,
                total: pts.length, desde: pts[0]?.timestamp, hasta: pts[pts.length - 1]?.timestamp, puntos: finos
            });
        }
        res.json({ fecha: ymd, rutasConGps: ids.length, huerfanas: salida.length, rutas: salida });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Por donde anduvo el celular de un usuario de la app en un dia pasado, este
 *  o no en un viaje. Los historiales de la Torre llegan a 24-72 h; esto lee
 *  cualquier dia que el GPS todavia guarde. Uno cada `cada` segundos (60 por
 *  defecto). Solo lee.
 *  GET /api/admin/gps-del-dia?key=...&fecha=AAAA-MM-DD&usuario=R16[&cada=60] */
app.get('/api/admin/gps-del-dia', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = String(req.query.fecha || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return res.status(400).json({ error: 'Falta fecha=AAAA-MM-DD' });
        const usuario = String(req.query.usuario || '').trim();
        if (!usuario) return res.status(400).json({ error: 'Falta usuario (el de la app, ej. R16)' });
        const u = await prisma.user.findFirst({
            where: { username: { equals: usuario, mode: 'insensitive' } },
            select: { id: true, username: true, fullName: true }
        });
        if (!u) return res.status(404).json({ error: 'No existe ese usuario' });
        const cada = Math.max(5, Number(req.query.cada) || 60) * 1000;
        const desde = new Date(`${ymd}T03:00:00.000Z`), hasta = new Date(desde.getTime() + 24 * 3600_000);
        const pts = await prisma.deviceLocation.findMany({
            where: { driverId: u.id, timestamp: { gte: desde, lt: hasta } },
            orderBy: { timestamp: 'asc' },
            select: { deviceId: true, routeId: true, latitude: true, longitude: true, speed: true, accuracy: true, timestamp: true }
        });
        const puntos: any[] = [];
        let ult = 0, rutaAnt: any = undefined;
        for (const p of pts) {
            const t = p.timestamp.getTime();
            // Siempre se guarda el primero de cada recorrido, para ver los cortes
            if (t - ult < cada && p.routeId === rutaAnt) continue;
            ult = t; rutaAnt = p.routeId;
            puntos.push([p.latitude, p.longitude, p.timestamp.toISOString(), p.routeId, p.speed ?? null, p.deviceId]);
        }
        res.json({ fecha: ymd, usuario: u.username, nombre: u.fullName, total: pts.length, puntos });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Vuelve a crear viajes borrados por error, con su MISMO numero, su ruta y
 *  sus paradas (con las horas que se pudieron reconstruir). Si se pasa la
 *  ruta vieja del GPS, le devuelve sus puntos al recorrido nuevo.
 *  No pisa nada: si el numero de viaje ya existe, ese viaje se saltea.
 *  POST /api/admin/restaurar-viajes { key, dryRun?, viajes: [{ trip: {...}, route: {...}, stops: [...] }] } */
app.post('/api/admin/restaurar-viajes', async (req: any, res: any) => {
    const { key, dryRun, viajes } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(viajes) || !viajes.length) return res.status(400).json({ error: 'Faltan viajes' });
    const camposViaje = new Set(Object.values(Prisma.TripScalarFieldEnum) as string[]);
    const camposParada = new Set(Object.values(Prisma.StopScalarFieldEnum) as string[]);
    const resultado: any[] = [];
    for (const v of viajes as any[]) {
        const id = Number(v?.trip?.id);
        try {
            if (!Number.isInteger(id) || id <= 0) { resultado.push({ id, error: 'Falta el numero de viaje' }); continue; }
            if (await prisma.trip.findUnique({ where: { id }, select: { id: true } })) { resultado.push({ id, salteado: 'ya existe' }); continue; }
            const datosViaje: any = {};
            for (const [k, val] of Object.entries(v.trip)) if (camposViaje.has(k) && k !== 'createdAt' && k !== 'updatedAt') datosViaje[k] = val;
            const paradas = (Array.isArray(v.stops) ? v.stops : []).map((s: any) => {
                const d: any = {};
                for (const [k, val] of Object.entries(s)) if (camposParada.has(k) && !['id', 'routeId', 'createdAt', 'updatedAt'].includes(k)) d[k] = val;
                return d;
            });
            const faltanClientes = paradas.filter((p: any) => !p.clientId).length;
            if (faltanClientes) { resultado.push({ id, error: `${faltanClientes} parada(s) sin cliente` }); continue; }
            const gpsDe = Number(v?.route?.gpsRouteId) || null;
            if (dryRun) { resultado.push({ id, dryRun: true, paradas: paradas.length, gpsDe }); continue; }

            const hecho = await prisma.$transaction(async (tx) => {
                const trip = await tx.trip.create({ data: datosViaje });
                const route = await tx.route.create({
                    data: {
                        tenantId: 'default-tenant', date: trip.date, tripId: trip.id,
                        driverId: v.route?.driverId || null, status: v.route?.status || 'COMPLETED',
                        actualStartTime: v.route?.actualStartTime || null, actualEndTime: v.route?.actualEndTime || null
                    }
                });
                if (paradas.length) await tx.stop.createMany({ data: paradas.map((p: any) => ({ ...p, routeId: route.id })) });
                const gps = gpsDe
                    ? (await tx.deviceLocation.updateMany({ where: { routeId: gpsDe }, data: { routeId: route.id, isActive: false } })).count
                    : 0;
                return { routeId: route.id, gps };
            });
            await logAction(req, 'CREATE', 'trip', id, `Restaurado: ${datosViaje.driver || ''} ${datosViaje.reparto || ''}`.trim(), null,
                { restaurado: true, paradas: paradas.length, ...hecho });
            io.emit('trip:updated', { tripId: id });
            resultado.push({ id, restaurado: true, paradas: paradas.length, ...hecho });
        } catch (e: any) {
            resultado.push({ id, error: e?.message || String(e) });
        }
    }
    res.json({ dryRun: !!dryRun, resultado });
});

/** Les pone hora a las paradas de viajes que se cerraron sin marcarlas
 *  (ver src/horasEstimadas.ts): del GPS si lo hay, si no repartida en la
 *  duracion del viaje. Cada parada lo dice en sus observaciones y el antes
 *  queda en Auditoria para poder volver atras.
 *  POST /api/admin/estimar-horas-paradas { key, dryRun?, ids: [...] } */
app.post('/api/admin/estimar-horas-paradas', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
    if (!ids.length || ids.length > 500) return res.status(400).json({ error: 'Mandá entre 1 y 500 viajes' });
    const quien = String(req.headers['x-actor-name'] || '').trim() || undefined;
    const resultado: any[] = [];
    for (const id of ids) {
        try {
            const r = await completarHorasDelViaje(prisma, { tripId: id }, { dryRun: !!dryRun, quien, pendientesConGps: !!req.body?.pendientesConGps });
            if (!r) { resultado.push({ id, salteado: 'no tiene recorrido' }); continue; }
            if (r.guardado) io.emit('trip:updated', { tripId: id });
            resultado.push({ id, ...r });
        } catch (e: any) {
            resultado.push({ id, error: e?.message || String(e) });
        }
    }
    res.json({ dryRun: !!dryRun, resultado });
});

/** Cada 30 minutos: viajes finalizados de los ultimos 10 dias con paradas sin
 *  hora. Atrapa los cierres que no pasan por el protocolo (un viaje LIBRE
 *  que se pasa a Finalizado desde el formulario, por ejemplo). */
async function barrerHorasEstimadas() {
    try {
        const hechos = await barrerViajesSinHoras(prisma, 10);
        for (const h of hechos) if (h.tripId) io.emit('trip:updated', { tripId: h.tripId });
        if (hechos.length) console.log(`[horas estimadas] barrido: ${hechos.map((h) => '#' + h.tripId).join(' ')}`);
    } catch (e: any) {
        console.warn('[horas estimadas] barrido:', e?.message || e);
    }
}
setTimeout(() => { void barrerHorasEstimadas(); setInterval(() => void barrerHorasEstimadas(), 30 * 60000); }, 3 * 60000);

app.get('/api/admin/paradas-de-viajes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ids = String(req.query.ids || '').split(',').map((x) => Number(x.trim())).filter(Number.isFinite);
        if (!ids.length) return res.status(400).json({ error: 'Faltan ids' });
        const viajes = await prisma.trip.findMany({
            where: { id: { in: ids } },
            select: {
                id: true, date: true, reparto: true, driver: true, businessUnit: true,
                exitTime: true, returnTime: true, contractType: true, value: true,
                status: true, vuelta: true,
                provider: true, zone: true, locality: true, subzona: true,
                priority: true, tripType: true, assignedMobileUser: true,
                rutas: true, auxiliar: true, auxiliar2: true, auxiliar3: true,
                vehicleType: true, isRefrigerated: true, temperature: true,
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: {
                                id: true, sequence: true, plannedSequence: true, status: true, ruta: true,
                                isReturnToBase: true,
                                actualArrival: true, actualDeparture: true,
                                client: { select: { name: true } }
                            }
                        }
                    }
                }
            }
        });
        res.json({
            viajes: viajes.map((t: any) => ({
                id: t.id,
                fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, chofer: t.driver, unidad: t.businessUnit,
                contrato: t.contractType, valor: Number(t.value) || 0,
                estado: t.status, vuelta: t.vuelta ?? null,
                proveedor: t.provider ?? null, zona: t.zone ?? null,
                localidad: t.locality ?? null, subzona: t.subzona ?? null,
                prioridad: t.priority ?? null, tipo: t.tripType ?? null,
                usuarioApp: t.assignedMobileUser ?? null,
                rutas: t.rutas ?? null,
                auxiliar: [t.auxiliar, t.auxiliar2, t.auxiliar3].filter(Boolean).join(' / ') || null,
                vehiculo: t.vehicleType || null,
                refrigerado: !!t.isRefrigerated, temperatura: t.temperature ?? null,
                exitTime: t.exitTime, returnTime: t.returnTime,
                gpsInicio: t.linkedRoute?.actualStartTime ?? null,
                gpsFin: t.linkedRoute?.actualEndTime ?? null,
                // id y plan: sin el id de la parada no se puede restaurar un
                // respaldo (hay nombres repetidos en un mismo viaje).
                paradas: (t.linkedRoute?.stops || []).map((p: any) => ({
                    id: p.id, plan: p.plannedSequence ?? null,
                    sec: p.sequence, nombre: p.client?.name || '', estado: p.status, ruta: p.ruta,
                    deposito: !!p.isReturnToBase,
                    llegada: p.actualArrival, salida: p.actualDeparture
                }))
            }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Corrige los horarios de unos viajes.
 *
 *  Toca las horas del GPS de la ruta (actualStartTime / actualEndTime) porque
 *  son LAS QUE MANDAN: parseTripDurationHrs las mira primero y solo cae a
 *  exitTime/returnTime si no hay GPS. Corregir el campo manual no cambiaria
 *  nada de lo que calcula el Motor.
 *
 *  Hace falta para separar los viajes que son UNO con dos rutas (el R a la
 *  manana y el SAM despues) pero quedaron cargados como dos, cada uno con la
 *  ventana completa del deposito. Al tener el chofer los dos viajes abiertos a
 *  la vez, el GPS registro la misma franja en los dos y esas horas se cuentan
 *  dobles en el costo.
 *
 *  POST /api/admin/set-horarios
 *    { key, cambios: [{id, gpsInicio?, gpsFin?, exitTime?, returnTime?}], dryRun? }
 *  Las horas van en ISO completo. null vacia el campo. */
/** Corrige la llegada y la salida de cada parada de UN viaje.
 *
 *  La app del chofer no siempre marca cuando pasa: a veces cierra varias
 *  paradas juntas al final del recorrido, o toca dos en el mismo segundo. Eso
 *  deja horarios que no se pueden leer -- paradas que terminan antes de la
 *  anterior, o seis en el mismo minuto -- y de ahi sale el reparto de horas por
 *  unidad de negocio y la hoja impresa.
 *
 *  No deja escribir cualquier cosa. Antes de tocar nada revisa que:
 *   - cada llegada sea anterior o igual a su salida,
 *   - ninguna parada arranque antes de que termine la anterior,
 *   - todo caiga dentro del arranque y el cierre del viaje.
 *  Si algo de eso no da, no escribe NADA de ese viaje y dice que fallo.
 *
 *  Con modo "sin-empeorar" los controles se vuelven relativos: se acepta el
 *  cambio si no agrega ningun problema que no estuviera ya. Hace falta para
 *  corregir viajes viejos, que casi siempre traen la secuencia dada vuelta
 *  porque el chofer cierra las paradas de a saltos.
 *
 *  POST /api/admin/paradas-set-horarios
 *       { key, id, horarios: [{ sec, llegada, salida }], modo?, dryRun? } */
app.post('/api/admin/paradas-set-horarios', async (req: any, res: any) => {
    const { key, id, horarios, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Number.isFinite(Number(id))) return res.status(400).json({ error: 'Falta id' });
    if (!Array.isArray(horarios) || !horarios.length) return res.status(400).json({ error: 'Falta "horarios"' });

    const fecha = (v: any): Date | null => {
        if (v === null || v === undefined || v === '') return null;
        const d = new Date(String(v));
        return isNaN(d.getTime()) ? null : d;
    };
    const hhmm = (d: Date | null) => d
        ? d.toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false })
        : '--:--';

    try {
        const viaje = await prisma.trip.findUnique({
            where: { id: Number(id) },
            select: {
                id: true, date: true, reparto: true, driver: true,
                linkedRoute: {
                    select: {
                        id: true, actualStartTime: true, actualEndTime: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, sequence: true, actualArrival: true, actualDeparture: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });
        if (!viaje) return res.status(404).json({ error: 'El viaje no existe' });
        if (!viaje.linkedRoute) return res.status(400).json({ error: 'El viaje no tiene paradas cargadas' });

        const porSec = new Map((viaje.linkedRoute.stops || []).map((p: any) => [p.sequence, p]));
        const arranque = viaje.linkedRoute.actualStartTime;
        const cierre = viaje.linkedRoute.actualEndTime;

        // 1. Armar la lista pedida, resolviendo cada parada
        const pedidos: any[] = [];
        const problemas: string[] = [];
        for (const h of horarios) {
            const sec = Number(h?.sec);
            const p: any = porSec.get(sec);
            if (!p) { problemas.push(`no hay parada #${sec} en este viaje`); continue; }
            const lleg = fecha(h?.llegada);
            const sal = fecha(h?.salida);
            if (h?.llegada && !lleg) { problemas.push(`#${sec} ${p.client?.name}: no se entiende la llegada`); continue; }
            if (h?.salida && !sal) { problemas.push(`#${sec} ${p.client?.name}: no se entiende la salida`); continue; }
            pedidos.push({ sec, stopId: p.id, nombre: p.client?.name || '', antes: p, llegada: lleg, salida: sal });
        }

        // 2. Los controles, sobre como queda el viaje ENTERO (lo pedido mas lo
        //    que no se toca): un horario suelto puede estar bien y aun asi
        //    dejar la secuencia dada vuelta.
        const pedidoPorSec = new Map(pedidos.map((x) => [x.sec, x]));
        const linea = (viaje.linkedRoute.stops || []).map((p: any) => {
            const q = pedidoPorSec.get(p.sequence);
            return {
                sec: p.sequence, nombre: p.client?.name || '',
                llegada: q ? q.llegada : p.actualArrival,
                salida: q ? q.salida : p.actualDeparture,
                tocada: !!q
            };
        });

        /** Los controles sobre una linea de paradas. Devuelve una lista de
         *  problemas; cada uno empieza con la parada que lo causa, asi se
         *  pueden comparar dos lineas y ver cuales son nuevos. */
        const revisar = (lista: any[]) => {
            // Cada problema lleva una CLAVE que dice de que se trata y a que
            // paradas afecta, sin las horas. Comparar los textos no sirve: al
            // corregir una parada cambia la hora que aparece en el aviso de
            // otra, y un problema viejo pasaria por nuevo.
            const malos: { clave: string; texto: string }[] = [];
            for (const x of lista) {
                if (x.llegada && x.salida && x.llegada.getTime() > x.salida.getTime()) {
                    malos.push({ clave: `invertida|${x.sec}`,
                        texto: `#${x.sec} ${x.nombre}: sale ${hhmm(x.salida)} antes de llegar ${hhmm(x.llegada)}` });
                }
                if (arranque && x.llegada && x.llegada.getTime() < arranque.getTime()) {
                    malos.push({ clave: `antes-del-arranque|${x.sec}`,
                        texto: `#${x.sec} ${x.nombre}: llega ${hhmm(x.llegada)}, antes de que arranque el viaje (${hhmm(arranque)})` });
                }
                if (cierre && x.salida && x.salida.getTime() > cierre.getTime()) {
                    malos.push({ clave: `despues-del-cierre|${x.sec}`,
                        texto: `#${x.sec} ${x.nombre}: sale ${hhmm(x.salida)}, despues de que cierre el viaje (${hhmm(cierre)})` });
                }
            }
            for (let i = 1; i < lista.length; i++) {
                const ant = lista[i - 1], act = lista[i];
                if (ant.salida && act.llegada && act.llegada.getTime() < ant.salida.getTime()) {
                    malos.push({ clave: `orden|${ant.sec}|${act.sec}`,
                        texto: `#${act.sec} ${act.nombre} llega ${hhmm(act.llegada)}, antes de que #${ant.sec} ${ant.nombre} salga (${hhmm(ant.salida)})` });
                }
            }
            return malos;
        };

        problemas.push(...revisar(linea).map((x) => x.texto));

        // El chofer no visita las paradas en el orden en que estan numeradas:
        // cierra varias juntas y de a saltos. Por eso casi todos los viajes ya
        // vienen con la secuencia dada vuelta, y exigir que cierre impide
        // corregir una sola parada de un viaje viejo.
        //
        // Con modo "sin-empeorar" se acepta el cambio si los problemas que
        // quedan ya estaban antes: lo que no se puede es agregar uno nuevo.
        if (problemas.length && String(req.body?.modo || '') === 'sin-empeorar') {
            const antes = new Set(revisar(
                (viaje.linkedRoute.stops || []).map((p: any) => ({
                    sec: p.sequence, nombre: p.client?.name || '',
                    llegada: p.actualArrival, salida: p.actualDeparture
                }))
            ).map((x) => x.clave));
            const nuevos = revisar(linea).filter((x) => !antes.has(x.clave));
            problemas.length = 0;
            problemas.push(...nuevos.map((x) => x.texto));
        }

        if (problemas.length) {
            return res.status(400).json({ error: 'No se escribio nada: los horarios no cierran', problemas });
        }

        const cambios = pedidos
            .filter((x) => String(x.antes.actualArrival ?? '') !== String(x.llegada ?? '')
                        || String(x.antes.actualDeparture ?? '') !== String(x.salida ?? ''))
            .map((x) => ({
                sec: x.sec, nombre: x.nombre,
                antes: { llegada: hhmm(x.antes.actualArrival), salida: hhmm(x.antes.actualDeparture) },
                despues: { llegada: hhmm(x.llegada), salida: hhmm(x.salida) },
                _stopId: x.stopId, _llegada: x.llegada, _salida: x.salida
            }));

        if (!dryRun) {
            for (const c of cambios) {
                await prisma.stop.update({
                    where: { id: (c as any)._stopId },
                    data: { actualArrival: (c as any)._llegada, actualDeparture: (c as any)._salida }
                });
            }
            if (cambios.length) {
                await logAction(req, 'UPDATE', 'Stop', String(viaje.id),
                    `horarios corregidos en ${cambios.length} parada(s) del viaje ${viaje.id}`, null,
                    { viaje: viaje.id, detalle: cambios.map(({ _stopId, _llegada, _salida, ...r }: any) => r) });
            }
        }

        res.json({
            dryRun: !!dryRun,
            viaje: { id: viaje.id, reparto: viaje.reparto, chofer: viaje.driver, arranque: hhmm(arranque), cierre: hhmm(cierre) },
            cambian: cambios.length,
            cambios: cambios.map(({ _stopId, _llegada, _salida, ...r }: any) => r),
            comoQueda: linea.map((x) => ({ sec: x.sec, nombre: x.nombre, llegada: hhmm(x.llegada), salida: hhmm(x.salida) }))
        });
    } catch (e: any) {
        console.error('paradas-set-horarios:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/set-horarios', async (req: any, res: any) => {
    const { key, cambios, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(cambios) || !cambios.length) return res.status(400).json({ error: 'Falta "cambios"' });

    const fecha = (v: any): Date | null | undefined => {
        if (v === undefined) return undefined;
        if (v === null || v === '') return null;
        const d = new Date(String(v));
        return isNaN(d.getTime()) ? undefined : d;
    };

    try {
        const ids = cambios.map((c: any) => Number(c?.id)).filter(Number.isFinite);
        const viajes = await prisma.trip.findMany({
            where: { id: { in: ids } },
            select: {
                id: true, date: true, reparto: true, driver: true, exitTime: true, returnTime: true,
                linkedRoute: { select: { id: true, actualStartTime: true, actualEndTime: true } }
            }
        });
        const porId = new Map(viajes.map((t: any) => [t.id, t]));
        const hechos: any[] = [];
        const rechazados: any[] = [];

        for (const c of cambios) {
            const t: any = porId.get(Number(c?.id));
            if (!t) { rechazados.push({ id: c?.id, motivo: 'no existe' }); continue; }

            const gi = fecha(c.gpsInicio), gf = fecha(c.gpsFin);
            const ei = fecha(c.exitTime), ef = fecha(c.returnTime);
            if ((c.gpsInicio !== undefined && gi === undefined) || (c.gpsFin !== undefined && gf === undefined)
                || (c.exitTime !== undefined && ei === undefined) || (c.returnTime !== undefined && ef === undefined)) {
                rechazados.push({ id: t.id, motivo: 'alguna fecha no se entiende' });
                continue;
            }
            if ((gi !== undefined || gf !== undefined) && !t.linkedRoute) {
                rechazados.push({ id: t.id, motivo: 'el viaje no tiene ruta con GPS' });
                continue;
            }

            // Un inicio posterior al fin deja el viaje con horas negativas
            const ri = gi !== undefined ? gi : t.linkedRoute?.actualStartTime ?? null;
            const rf = gf !== undefined ? gf : t.linkedRoute?.actualEndTime ?? null;
            if (ri && rf && ri.getTime() >= rf.getTime()) {
                rechazados.push({ id: t.id, motivo: `el inicio (${ri.toISOString()}) no puede ser posterior al fin (${rf.toISOString()})` });
                continue;
            }

            const detalle: any = {};
            const dataRuta: any = {};
            const dataViaje: any = {};
            if (gi !== undefined && String(t.linkedRoute?.actualStartTime ?? '') !== String(gi ?? '')) {
                dataRuta.actualStartTime = gi; detalle.gpsInicio = { antes: t.linkedRoute?.actualStartTime ?? null, despues: gi };
            }
            if (gf !== undefined && String(t.linkedRoute?.actualEndTime ?? '') !== String(gf ?? '')) {
                dataRuta.actualEndTime = gf; detalle.gpsFin = { antes: t.linkedRoute?.actualEndTime ?? null, despues: gf };
            }
            if (ei !== undefined && String(t.exitTime ?? '') !== String(ei ?? '')) {
                dataViaje.exitTime = ei; detalle.exitTime = { antes: t.exitTime, despues: ei };
            }
            if (ef !== undefined && String(t.returnTime ?? '') !== String(ef ?? '')) {
                dataViaje.returnTime = ef; detalle.returnTime = { antes: t.returnTime, despues: ef };
            }
            if (Object.keys(detalle).length) {
                hechos.push({
                    id: t.id, routeId: t.linkedRoute?.id ?? null,
                    fecha: new Date(t.date).toISOString().slice(0, 10),
                    reparto: t.reparto, chofer: t.driver, dataRuta, dataViaje, detalle
                });
            }
        }

        if (!dryRun) {
            for (const h of hechos) {
                if (Object.keys(h.dataRuta).length && h.routeId) {
                    await prisma.route.update({ where: { id: h.routeId }, data: h.dataRuta });
                }
                if (Object.keys(h.dataViaje).length) {
                    await prisma.trip.update({ where: { id: h.id }, data: h.dataViaje });
                }
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'Trip', hechos.map((h: any) => h.id).join(','),
                    `horarios corregidos en ${hechos.length} viaje(s)`, null, { detalle: hechos });
            }
        }
        res.json({ dryRun: !!dryRun, cambian: hechos.length, rechazados, hechos });
    } catch (e: any) {
        console.error('set-horarios:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Fusiona dos viajes que en realidad eran UNO con dos rutas.
 *
 *  Pasa cuando el chofer hace el R a la manana y el SAM despues, pero se
 *  cargaron como dos viajes. Si ademas intercalo paradas de los dos, no hay
 *  punto de corte posible: la unica forma de que cada unidad reciba SUS horas
 *  es tenerlos en un solo viaje, donde cada parada sabe de que ruta es y el
 *  reparto se hace parada por parada.
 *
 *  Que hace:
 *    - le pone a cada parada la ruta de la que vino
 *    - mueve las paradas del segundo a la ruta del primero, renumerando
 *    - une las unidades de negocio y la lista de rutas
 *    - estira la ventana del GPS para cubrir los dos
 *    - borra el segundo viaje
 *
 *  La respuesta del dryRun trae TODO lo que se va a borrar, para poder
 *  rehacerlo si hiciera falta.
 *
 *  POST /api/admin/fusionar-viajes { key, principal, secundario, dryRun? } */
/** Fusiona dos viajes que en realidad fueron uno: el principal se queda con
 *  las paradas, las unidades de negocio y las rutas del secundario, y el
 *  secundario se borra (con copia completa en la auditoria).
 *
 *  Las paradas del secundario entran ANTES de la vuelta al deposito del
 *  principal. La vuelta al deposito del secundario no se pasa si el chofer no
 *  la toco: el viaje termina una sola vez.
 *
 *  marcarEntregadas: true marca como entregadas las paradas del secundario que
 *  no tienen ningun progreso. Sirve cuando el chofer las entrego pero no las
 *  pudo marcar porque ya habia cerrado el viaje.
 *
 *  POST /api/admin/fusionar-viajes { key, principal, secundario, marcarEntregadas?, dryRun? } */
app.post('/api/admin/fusionar-viajes', async (req: any, res: any) => {
    const { key, principal, secundario, dryRun } = req.body || {};
    const marcarEntregadas = req.body?.marcarEntregadas === true;
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const idA = Number(principal), idB = Number(secundario);
    if (!Number.isFinite(idA) || !Number.isFinite(idB) || idA === idB) {
        return res.status(400).json({ error: 'Faltan principal y secundario, y tienen que ser distintos' });
    }
    try {
        const sel = {
            id: true, date: true, reparto: true, rutas: true, driver: true, businessUnit: true,
            contractType: true, value: true, zone: true, locality: true, assignedMobileUser: true,
            linkedRoute: {
                select: {
                    id: true, actualStartTime: true, actualEndTime: true, totalKm: true,
                    stops: {
                        orderBy: { sequence: 'asc' as const },
                        select: {
                            id: true, sequence: true, ruta: true, clientId: true, status: true, isReturnToBase: true,
                            actualArrival: true, actualDeparture: true, proofPhotoUrl: true, signatureUrl: true, retryCount: true
                        }
                    }
                }
            }
        };
        const A: any = await prisma.trip.findUnique({ where: { id: idA }, select: sel });
        const B: any = await prisma.trip.findUnique({ where: { id: idB }, select: sel });
        if (!A || !B) return res.status(404).json({ error: 'Alguno de los dos viajes no existe' });
        if (!A.linkedRoute) return res.status(400).json({ error: 'El principal no tiene ruta: no hay donde poner las paradas' });

        const nom = (t: any) => String(t.reparto || '').trim().toUpperCase() || `VIAJE ${t.id}`;
        const unidades = [...new Set([
            ...unidadesDeTexto(A.businessUnit),
            ...unidadesDeTexto(B.businessUnit)
        ])];
        const comoLista = (v: any) => Array.isArray(v) ? v.map((x) => String(x).trim().toUpperCase()).filter(Boolean) : [];
        const rutas = [...new Set([
            ...(comoLista(A.rutas).length ? comoLista(A.rutas) : [nom(A)]),
            ...(comoLista(B.rutas).length ? comoLista(B.rutas) : [nom(B)])
        ])];

        const horas = [A.linkedRoute?.actualStartTime, B.linkedRoute?.actualStartTime].filter(Boolean).map((d: any) => new Date(d).getTime());
        const fines = [A.linkedRoute?.actualEndTime, B.linkedRoute?.actualEndTime].filter(Boolean).map((d: any) => new Date(d).getTime());
        const nuevoInicio = horas.length ? new Date(Math.min(...horas)) : null;
        const nuevoFin = fines.length ? new Date(Math.max(...fines)) : null;

        const paradasA = A.linkedRoute.stops || [];
        const paradasB = B.linkedRoute?.stops || [];
        const sinProgreso = (p: any) =>
            String(p.status || 'PENDING').toUpperCase() === 'PENDING' &&
            !p.actualArrival && !p.actualDeparture && !p.proofPhotoUrl && !p.signatureUrl && !(p.retryCount > 0);

        // La vuelta al deposito del principal va al final, despues de todo.
        // La del secundario sobra si el chofer nunca la toco.
        const vueltaA = paradasA.filter((p: any) => p.isReturnToBase);
        const restoA = paradasA.filter((p: any) => !p.isReturnToBase);
        const vueltaBQueSobra = paradasB.filter((p: any) => p.isReturnToBase && sinProgreso(p));
        const pasanDeB = paradasB.filter((p: any) => !vueltaBQueSobra.includes(p));
        const seMarcanEntregadas = marcarEntregadas
            ? pasanDeB.filter((p: any) => !p.isReturnToBase && sinProgreso(p))
            : [];
        const ordenFinal = [
            ...restoA.map((p: any) => ({ id: p.id, de: A.id, ruta: String(p.ruta || '').trim() || nom(A) })),
            ...pasanDeB.map((p: any) => ({ id: p.id, de: B.id, ruta: String(p.ruta || '').trim() || nom(B) })),
            ...vueltaA.map((p: any) => ({ id: p.id, de: A.id, ruta: String(p.ruta || '').trim() || nom(A) }))
        ].map((p, i) => ({ ...p, sequence: i + 1 }));

        const plan = {
            principal: { id: A.id, reparto: A.reparto, paradas: paradasA.length },
            secundario: { id: B.id, reparto: B.reparto, paradas: paradasB.length },
            unidadNueva: unidades.join(', '),
            rutasNuevas: rutas,
            gpsNuevo: { inicio: nuevoInicio, fin: nuevoFin },
            paradasQueSeMueven: pasanDeB.length,
            vueltaAlDepositoQueSeBorra: vueltaBQueSobra.map((p: any) => p.id),
            paradasQueSeMarcanEntregadas: seMarcanEntregadas.map((p: any) => p.id),
            ordenFinal,
            // Todo lo del secundario, por si hubiera que rehacerlo
            respaldoDelSecundario: B
        };
        if (dryRun) return res.json({ dryRun: true, plan });

        await prisma.$transaction(async (tx: any) => {
            // 1. la vuelta al deposito del segundo, si nadie la toco, sobra
            for (const p of vueltaBQueSobra) {
                await tx.stop.delete({ where: { id: p.id } });
            }
            // 2. todas las paradas en su ruta y en su lugar: las del primero,
            //    las del segundo, y al final la vuelta al deposito del primero
            for (const p of ordenFinal) {
                await tx.stop.update({
                    where: { id: p.id },
                    data: { routeId: A.linkedRoute.id, sequence: p.sequence, ruta: p.ruta }
                });
            }
            if (seMarcanEntregadas.length) {
                await tx.stop.updateMany({
                    where: { id: { in: seMarcanEntregadas.map((p: any) => p.id) } },
                    data: { status: 'COMPLETED' }
                });
            }
            // 3. el viaje principal se queda con todo
            await tx.trip.update({
                where: { id: A.id },
                data: { businessUnit: unidades.join(', '), rutas: rutas as any }
            });
            if (nuevoInicio || nuevoFin) {
                await tx.route.update({
                    where: { id: A.linkedRoute.id },
                    data: {
                        ...(nuevoInicio ? { actualStartTime: nuevoInicio } : {}),
                        ...(nuevoFin ? { actualEndTime: nuevoFin } : {})
                    }
                });
            }
            // 4. chau el segundo, y su ruta, que ya quedo sin paradas
            //    (borrar el viaje no se la lleva: quedaria huerfana)
            await tx.trip.delete({ where: { id: B.id } });
            if (B.linkedRoute?.id) {
                const quedan = await tx.stop.count({ where: { routeId: B.linkedRoute.id } });
                if (quedan === 0) await tx.route.delete({ where: { id: B.linkedRoute.id } });
            }
        });

        await logAction(req, 'DELETE', 'Trip', String(B.id),
            `viaje ${B.id} fusionado dentro del ${A.id}`, plan.respaldoDelSecundario, plan);
        await recalcularTarifasDe(req, [A, B]);
        res.json({ fusionado: true, plan });
    } catch (e: any) {
        console.error('fusionar-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra paradas sueltas de un viaje (por ejemplo, una entrega cargada dos
 *  veces). Las demas se renumeran sin cambiar su orden. Cada parada borrada
 *  queda completa en la auditoria. No borra la vuelta al deposito ni deja el
 *  viaje sin paradas.
 *
 *  POST /api/admin/borrar-paradas { key, tripId, stopIds: [..], dryRun? } */
/** Pasa paradas de un viaje a otro, con sus marcas, fotos y firmas (es la
 *  misma parada, cambia de ruta). Sirve para separar un viaje que quedo unido
 *  pero lo hicieron dos personas. Las paradas que llegan van antes de la vuelta
 *  al deposito del viaje destino; en los dos viajes se renumeran sin cambiar
 *  el orden.
 *  POST /api/admin/mover-paradas { key, desde, hacia, stopIds: [..], dryRun? } */
app.post('/api/admin/mover-paradas', async (req: any, res: any) => {
    const { key, desde, hacia, stopIds, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const idA = Number(desde), idB = Number(hacia);
    const ids = Array.isArray(stopIds) ? [...new Set(stopIds.map(Number).filter(Number.isFinite))] : [];
    if (!Number.isFinite(idA) || !Number.isFinite(idB) || idA === idB || !ids.length) {
        return res.status(400).json({ error: 'Faltan desde, hacia (distintos) y stopIds' });
    }
    try {
        const sel = { id: true, linkedRoute: { select: { id: true, stops: { orderBy: { sequence: 'asc' as const } } } } };
        const A: any = await prisma.trip.findUnique({ where: { id: idA }, select: sel });
        const B: any = await prisma.trip.findUnique({ where: { id: idB }, select: sel });
        if (!A?.linkedRoute || !B?.linkedRoute) return res.status(404).json({ error: 'Alguno de los dos viajes no existe o no tiene ruta' });
        const deA: any[] = A.linkedRoute.stops;
        const ajenas = ids.filter((s) => !deA.some((p) => p.id === s));
        if (ajenas.length) return res.status(400).json({ error: `No son del viaje ${idA}: ${ajenas.join(', ')}` });
        const vanse = deA.filter((p) => ids.includes(p.id));
        const quedanA = deA.filter((p) => !ids.includes(p.id));
        const deB: any[] = B.linkedRoute.stops;
        const ordenB = [...deB.filter((p) => !p.isReturnToBase), ...vanse, ...deB.filter((p) => p.isReturnToBase)];
        const plan = {
            desde: idA, hacia: idB,
            seMueven: vanse.map((p) => ({ id: p.id, ruta: p.ruta, status: p.status })),
            quedanEn: { [idA]: quedanA.map((p) => p.id), [idB]: ordenB.map((p) => p.id) }
        };
        if (dryRun) return res.json({ dryRun: true, plan });
        await prisma.$transaction([
            ...ordenB.map((p, i) => prisma.stop.update({ where: { id: p.id }, data: { routeId: B.linkedRoute.id, sequence: i + 1 } })),
            ...quedanA.map((p, i) => prisma.stop.update({ where: { id: p.id }, data: { sequence: i + 1 } }))
        ]);
        await logAction(req, 'UPDATE', 'Stop', ids.join(','), `${ids.length} parada(s) del viaje ${idA} pasadas al ${idB}`, vanse, plan);
        io.emit('trip:updated', { tripIds: [idA, idB] });
        res.json({ movidas: ids.length, plan });
    } catch (e: any) {
        console.error('mover-paradas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/borrar-paradas', async (req: any, res: any) => {
    const { key, tripId, stopIds, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const id = Number(tripId);
    const ids = Array.isArray(stopIds) ? [...new Set(stopIds.map(Number).filter(Number.isFinite))] : [];
    if (!Number.isFinite(id) || !ids.length) return res.status(400).json({ error: 'Faltan tripId y stopIds' });
    try {
        const trip: any = await prisma.trip.findUnique({
            where: { id },
            select: { id: true, reparto: true, linkedRoute: { select: { id: true, stops: { orderBy: { sequence: 'asc' } } } } }
        });
        if (!trip?.linkedRoute) return res.status(404).json({ error: 'El viaje no existe o no tiene ruta' });
        const paradas: any[] = trip.linkedRoute.stops;
        const ajenas = ids.filter((s) => !paradas.some((p) => p.id === s));
        if (ajenas.length) return res.status(400).json({ error: `No son de este viaje: ${ajenas.join(', ')}` });
        const seBorran = paradas.filter((p) => ids.includes(p.id));
        if (seBorran.some((p) => p.isReturnToBase)) return res.status(400).json({ error: 'No se borra la vuelta al deposito' });
        const quedan = paradas.filter((p) => !ids.includes(p.id));
        if (!quedan.length) return res.status(400).json({ error: 'El viaje quedaria sin paradas' });
        const orden = quedan.map((p, i) => ({ id: p.id, antes: p.sequence, sequence: i + 1 }));
        const plan = { tripId: id, seBorran: seBorran.map((p) => ({ id: p.id, sequence: p.sequence, clientId: p.clientId, ruta: p.ruta, status: p.status })), orden };
        if (dryRun) return res.json({ dryRun: true, plan });

        await prisma.$transaction([
            prisma.stop.deleteMany({ where: { id: { in: ids }, routeId: trip.linkedRoute.id } }),
            ...orden.filter((o) => o.antes !== o.sequence).map((o) => prisma.stop.update({ where: { id: o.id }, data: { sequence: o.sequence } }))
        ]);
        await logAction(req, 'DELETE', 'Stop', ids.join(','),
            `${ids.length} parada(s) borrada(s) del viaje ${id}`, seBorran, plan);
        res.json({ borradas: ids.length, plan });
    } catch (e: any) {
        console.error('borrar-paradas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** La unidad de negocio de varias rutas predefinidas, de una.
 *  POST /api/admin/rutas-set-bu { key, cambios: [{ruta, businessUnit}], dryRun? } */
app.post('/api/admin/rutas-set-bu', async (req: any, res: any) => {
    const { key, cambios, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(cambios) || !cambios.length) return res.status(400).json({ error: 'Falta "cambios"' });
    try {
        const todas = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true, businessUnit: true } });
        const porNombre = new Map<string, any>();
        for (const t of todas) porNombre.set(String(t.name || '').trim().toUpperCase(), t);

        const hechos: any[] = [];
        const noExisten: string[] = [];
        for (const c of cambios) {
            const nombre = String(c?.ruta || '').trim().toUpperCase();
            const bu = String(c?.businessUnit || '').trim() || null;
            const t = porNombre.get(nombre);
            if (!t) { noExisten.push(nombre); continue; }
            if (String(t.businessUnit || '') === String(bu || '')) continue;   // ya estaba
            hechos.push({ id: t.id, ruta: t.name, antes: t.businessUnit, despues: bu });
        }
        if (!dryRun) {
            for (const h of hechos) {
                await (prisma as any).routeTemplate.update({ where: { id: h.id }, data: { businessUnit: h.despues } });
            }
            if (hechos.length) {
                await logAction(req, 'UPDATE', 'route-template', hechos.map((h) => h.id).join(','),
                    `unidad de negocio en ${hechos.length} ruta(s)`, null, { detalle: hechos });
            }
        }
        res.json({ dryRun: !!dryRun, pedidos: cambios.length, cambian: hechos.length, noExisten, hechos });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Auditoria en crudo, para diagnosticar. Sirve para contestar "esto que
 *  guarde, llego al servidor?" sin tener que iniciar sesion.
 *  GET /api/admin/auditoria?key=...&entity=settings&hours=48 */
app.get('/api/admin/auditoria', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const horas = Math.min(Number(req.query.hours) || 24, 24 * 120);
        const entity = String(req.query.entity || '').trim();
        // ids=1,2,3 -> solo el historial de esos registros (por ejemplo, viajes)
        const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
        const logs = await prisma.auditLog.findMany({
            where: {
                createdAt: { gte: new Date(Date.now() - horas * 3600000) },
                ...(entity ? { entity: { equals: entity, mode: 'insensitive' } } : {}),
                ...(ids.length ? { entityId: { in: ids } } : {})
            },
            orderBy: { createdAt: 'desc' },
            take: Math.min(Number(req.query.limit) || 40, 200)
        });
        res.json({ horas, entity: entity || '(todas)', total: logs.length, logs });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Guarda un catalogo de desplegable con la clave de admin.
 *  El de la web (/api/v1/catalogos/guardar) pide sesion iniciada.
 *  POST /api/admin/catalogo-guardar { key, campo, opciones, dryRun? } */
app.post('/api/admin/catalogo-guardar', async (req: any, res: any) => {
    const { key, campo, opciones, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const clave = ({ businessUnit: 'business_units', vehicleType: 'vehicle_types' } as Record<string, string>)[String(campo || '')];
    if (!clave) return res.status(400).json({ error: 'Campo no editable' });
    if (!Array.isArray(opciones)) return res.status(400).json({ error: 'Falta "opciones"' });
    const limpia = [...new Set(
        opciones.map((x: any) => String(x || '').trim().toUpperCase()).filter(Boolean)
    )].sort((a: any, b: any) => String(a).localeCompare(String(b), 'es'));
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: clave } });
        const antes = fila ? JSON.parse(fila.value) : null;
        if (!dryRun) {
            await prisma.appSettings.upsert({
                where: { key: clave },
                update: { value: JSON.stringify(limpia) },
                create: { key: clave, value: JSON.stringify(limpia) }
            });
            await logAction(req, 'UPDATE', 'settings', 0, `catalogo ${clave} (admin)`, antes, limpia);
        }
        res.json({ dryRun: !!dryRun, clave, antes, despues: limpia, total: limpia.length });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Diagnostico: ultimos cambios de viajes (auditoria) + estado actual de sus rutas.
 *  GET /api/admin/recent-trip-changes?key=...&hours=6 */
app.get('/api/admin/recent-trip-changes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const horas = Math.min(Number(req.query.hours) || 6, 72);
        const desde = new Date(Date.now() - horas * 3600000);
        const logs = await prisma.auditLog.findMany({
            where: { createdAt: { gte: desde }, entity: { in: ['trip', 'route', 'Stop'] } },
            orderBy: { createdAt: 'desc' },
            take: 60
        });
        const tripIds = [...new Set(logs.filter((l) => l.entity === 'trip' && l.entityId).map((l) => Number(l.entityId)))].filter(Number.isFinite);
        const rutas = await prisma.route.findMany({
            where: { tripId: { in: tripIds } },
            select: { id: true, tripId: true, date: true, status: true, driverId: true, actualStartTime: true, actualEndTime: true, updatedAt: true,
                driver: { select: { username: true } },
                trip: { select: { date: true, status: true, reparto: true, driver: true, assignedMobileUser: true } },
                _count: { select: { stops: true } } }
        });
        const recortar = (j: string | null) => {
            if (!j) return null;
            try {
                const o = JSON.parse(j);
                const k = ['date', 'status', 'reparto', 'driver', 'assignedMobileUser', 'tripType', 'startedAt', 'completedAt'];
                const r: any = {}; for (const x of k) if (o && x in o) r[x] = o[x];
                return r;
            } catch { return String(j).slice(0, 200); }
        };
        res.json({
            cambios: logs.map((l) => ({ cuando: l.createdAt, quien: l.userName, accion: l.action, entidad: l.entity, id: l.entityId, nombre: l.entityName, antes: recortar(l.before), despues: recortar(l.after) })),
            rutas
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Repara un viaje: vuelve a poner el Usuario App (y opcionalmente el estado)
 *  y le devuelve la ruta a ese telefono.
 *  POST /api/admin/fix-trip-assignment { key, tripId, mobileUser, status? } */
app.post('/api/admin/fix-trip-assignment', async (req: any, res: any) => {
    const { key, tripId, mobileUser, status } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const id = Number(tripId);
        const user = await findDriverUser(String(mobileUser || ''));
        if (!user) return res.status(404).json({ error: 'No existe ese usuario de app' });
        const trip = await prisma.trip.update({
            where: { id },
            data: { assignedMobileUser: user.username, ...(status ? { status: String(status) } : {}) }
        });
        const route = await prisma.route.findUnique({ where: { tripId: id } });
        if (route) await prisma.route.update({ where: { id: route.id }, data: { driverId: user.id } });
        await logAction(req, 'UPDATE', 'trip', id, trip.driver || String(id), null, { assignedMobileUser: user.username, status: trip.status, reparacion: true });
        io.to(`driver:${user.id}`).emit('route:updated', { routeId: route?.id, tripId: id, type: 'reassigned' });
        io.emit('trip:updated', { trip: { id } });
        res.json({ ok: true, tripId: id, usuarioApp: user.username, estado: trip.status, rutaId: route?.id ?? null });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Viajes cerrados con la vuelta al deposito todavia "En la parada": la cierra
 *  con la hora de fin del viaje. POST /api/admin/fix-open-base-stops { key, dryRun?, days? } */
app.post('/api/admin/fix-open-base-stops', async (req: any, res: any) => {
    const { key, dryRun, days } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const desde = new Date(Date.now() - Math.min(Number(days) || 30, 120) * 86400000);
        const paradas = await prisma.stop.findMany({
            where: { isReturnToBase: true, status: 'ARRIVED', route: { actualEndTime: { not: null }, date: { gte: desde } } },
            select: { id: true, actualArrival: true, actualDeparture: true, route: { select: { id: true, tripId: true, actualEndTime: true, trip: { select: { reparto: true } } } } }
        });
        if (!dryRun) {
            for (const p of paradas) {
                await prisma.stop.update({
                    where: { id: p.id },
                    data: { status: 'COMPLETED', actualDeparture: p.actualDeparture || p.route.actualEndTime }
                });
            }
        }
        res.json({ dryRun: !!dryRun, cantidad: paradas.length, viajes: paradas.map((p) => ({ tripId: p.route.tripId, reparto: p.route.trip?.reparto, llegada: p.actualArrival, cierre: p.route.actualEndTime })) });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cambia la unidad de negocio de los viajes de un mes (ej. DMC -> SAE).
 *  Deja afuera los viajes de HOY, que pueden estar en la calle.
 *  POST /api/admin/trips-set-bu { key, desde: 'DMC', hacia: 'SAE', month, year, incluirHoy?, dryRun? } */
app.post('/api/admin/trips-set-bu', async (req: any, res: any) => {
    const { key, desde, hacia, month, year, incluirHoy, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const origen = String(desde || '').trim();
    const destino = String(hacia || '').trim();
    if (!origen || !destino) return res.status(400).json({ error: 'Faltan desde y hacia' });
    try {
        const hoyYmd = buenosAiresYmd();
        const [anioHoy, mesHoy] = hoyYmd.split('-').map(Number);
        const anio = Number(year) || anioHoy;
        const mes = Number(month) || mesHoy;          // 1..12
        const { start } = utcDayRange(`${anio}-${String(mes).padStart(2, '0')}-01`);
        const finMes = new Date(anio, mes, 0).getDate();
        const { end } = utcDayRange(`${anio}-${String(mes).padStart(2, '0')}-${finMes}`);
        const { start: hoyStart, end: hoyEnd } = utcDayRange(hoyYmd);

        const trips = await prisma.trip.findMany({
            where: {
                date: { gte: start, lte: end },
                businessUnit: { equals: origen, mode: 'insensitive' },
                ...(incluirHoy ? {} : { NOT: { date: { gte: hoyStart, lte: hoyEnd } } })
            },
            select: { id: true, date: true, reparto: true, driver: true, businessUnit: true, status: true }
        });
        const deHoy = await prisma.trip.count({
            where: { date: { gte: hoyStart, lte: hoyEnd }, businessUnit: { equals: origen, mode: 'insensitive' } }
        });
        if (!dryRun && trips.length) {
            await prisma.trip.updateMany({ where: { id: { in: trips.map((t) => t.id) } }, data: { businessUnit: destino } });
            for (const t of trips) io.emit('trip:updated', { trip: { id: t.id } });
            await logAction(req, 'UPDATE', 'trip', 0, `${origen} -> ${destino}`, { businessUnit: origen, viajes: trips.length }, { businessUnit: destino, viajes: trips.map((t) => t.id) });
        }
        res.json({
            dryRun: !!dryRun, desde: origen, hacia: destino, mes, anio,
            cambiados: trips.length, sinTocarDeHoy: incluirHoy ? 0 : deHoy,
            viajes: trips.map((t) => ({ id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10), reparto: t.reparto, chofer: t.driver, estado: t.status }))
        });
    } catch (e: any) {
        console.error('trips-set-bu:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Estado de la configuracion de mails y prueba de envio.
 *  GET  /api/admin/mail-estado?key=...
 *  POST /api/admin/mail-test { key, to? } */
app.get('/api/admin/mail-estado', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const cfg = await leerConfigAvisos();
    res.json({
        configurado: mailConfigurado(),
        faltan: faltanVariablesMail(),
        casillaQueEnvia: process.env.MAIL_FROM || null,
        destinatarios: cfg.to,
        hora: cfg.hora,
        activo: cfg.activo,
        // Hora que lee el servidor: si esta mal, el aviso sale a destiempo.
        horaAhoraBA: `${String(horaBuenosAires().hh).padStart(2, '0')}:${String(horaBuenosAires().mm).padStart(2, '0')}`,
        yaSeAvisoHoy: (await prisma.appSettings.findUnique({ where: { key: 'mail_aviso_sin_cerrar_ultimo' } }))?.value || null,
    });
});

app.get('/api/admin/mail-diagnostico', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (String(req.query.fresh || '') === '1') limpiarTokenMail();
    res.json(await diagnosticoMail());
});

app.post('/api/admin/mail-test', async (req: any, res: any) => {
    const { key, to, fresh } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (fresh) limpiarTokenMail();
    const html = plantillaMail('Prueba de envío', 'Si estás leyendo esto, el sistema ya puede mandar avisos por mail.', '<p style="font-size:14px">No hay que hacer nada con este mensaje.</p>');
    const r = await enviarMail('R14 · Prueba de envío', html, to);
    res.status(r.ok ? 200 : 400).json(r);
});

/** Destinatarios y hora del aviso diario.
 *  POST /api/admin/mail-config { key, to: ['a@b'], hora: '15:00', activo: true } */
app.post('/api/admin/mail-config', async (req: any, res: any) => {
    const { key, to, hora, activo } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const actual = await leerConfigAvisos();
        const nueva = {
            to: Array.isArray(to) ? to.map((x: any) => String(x).trim()).filter(Boolean) : actual.to,
            hora: /^\d{1,2}:\d{2}$/.test(String(hora || '')) ? String(hora) : actual.hora,
            activo: activo === undefined ? actual.activo : !!activo,
        };
        await prisma.appSettings.upsert({
            where: { key: 'mail_avisos' },
            update: { value: JSON.stringify(nueva) },
            create: { key: 'mail_avisos', value: JSON.stringify(nueva) },
        });
        res.json({ ok: true, ...nueva });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Viajes de hoy sin cerrar. Con enviar=true manda el mail en el momento.
 *  POST /api/admin/viajes-sin-cerrar { key, enviar?, to? } */
app.post('/api/admin/viajes-sin-cerrar', async (req: any, res: any) => {
    const { key, enviar, to } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const r = await avisarViajesSinCerrar({ enviar: !!enviar, to });
        res.json(r);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Pone el contrato (Propio/Tercerizado) en viajes ya creados segun LA FICHA
 *  DEL CHOFER. El reparto no decide: lo puede cubrir cualquiera.
 *  Nunca toca los viajes de HOY que estan en camino.
 *  POST /api/admin/trips-set-contract { key, desde, hasta, dryRun? } */
app.post('/api/admin/trips-set-contract', async (req: any, res: any) => {
    const { key, desde, hasta, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ini = utcDayRange(String(desde)).start;
        const fin = utcDayRange(String(hasta)).end;
        const hoy = utcDayRange(buenosAiresYmd());
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            select: { id: true, date: true, reparto: true, driver: true, contractType: true, status: true },
            orderBy: { id: 'asc' }
        });
        const cambios: any[] = [];
        const salteados: any[] = [];
        for (const t of viajes) {
            const suyo = await loQueEsElChofer(t.driver, t.date);
            const sug = suyo?.tipo || null;
            if (!sug) {
                salteados.push({ tripId: t.id, chofer: t.driver, motivo: 'el chofer no tiene ficha ni regla propia' });
                continue;
            }
            if (String(t.contractType || '') === sug) continue;
            const esDeHoy = t.date >= hoy.start && t.date <= hoy.end;
            const enCamino = !['COMPLETED', 'RETURNED', 'CANCELLED'].includes(String(t.status || '').toUpperCase());
            if (esDeHoy && enCamino) {
                salteados.push({ tripId: t.id, reparto: t.reparto, motivo: 'de hoy y en camino' });
                continue;
            }
            cambios.push({ tripId: t.id, reparto: t.reparto, chofer: t.driver, antes: t.contractType || null, despues: sug, segun: suyo?.segun });
        }
        if (!dryRun) {
            for (const c of cambios) {
                await prisma.trip.update({ where: { id: c.tripId }, data: { contractType: c.despues } });
            }
        }
        res.json({ dryRun: !!dryRun, revisados: viajes.length, cambiados: cambios.length, cambios, salteados });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra las marcas de GPS de un equipo puntual (celular dado de baja o una
 *  prueba que quedo en el mapa). Pide el deviceId exacto: no borra por prefijo.
 *  POST /api/admin/borrar-ubicaciones { key, deviceId, dryRun? } */
app.post('/api/admin/borrar-ubicaciones', async (req: any, res: any) => {
    const { key, deviceId, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const id = String(deviceId || '').trim();
    if (!id) return res.status(400).json({ error: 'Falta deviceId' });
    try {
        const cuantas = await prisma.deviceLocation.count({ where: { deviceId: id } });
        if (!dryRun && cuantas) await prisma.deviceLocation.deleteMany({ where: { deviceId: id } });
        res.json({ dryRun: !!dryRun, deviceId: id, encontradas: cuantas, borradas: dryRun ? 0 : cuantas });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Un nombre de lugar de verdad. Descarta la basura que quedo en el campo
 *  localidad de algunas escuelas: numeros sueltos ("14", "8") que en realidad
 *  son parte de la direccion. */
function esNombreDeLugar(v: any): boolean {
    const t = String(v || '').trim();
    if (t.length < 3) return false;
    if (/^\d+$/.test(t)) return false;
    return /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3}/.test(t);
}

/** Localidad util de una escuela: primero la propia, si no el partido.
 *  Se devuelve en mayusculas y SIN acentos, que es como estan cargadas las
 *  zonas de los viajes ("LANUS"): si no, quedarian LANUS y LANUS con tilde
 *  como dos zonas distintas en los filtros. */
function lugarDelCliente(cliente: any): string | null {
    for (const v of [cliente?.localidad, cliente?.zone, cliente?.partido]) {
        if (esNombreDeLugar(v)) {
            return String(v).trim().toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        }
    }
    return null;
}

/** Zona del viaje a partir de sus destinos: la que mas se repite entre las
 *  escuelas de la ruta. Empata -> gana la de la primera parada. */
function zonaMayoritaria(paradas: any[]): { zona: string | null; cuantas: number; total: number } {
    const cuenta = new Map<string, number>();
    const orden: string[] = [];
    let conDato = 0;
    for (const p of paradas) {
        const v = lugarDelCliente(p.client);
        if (!v) continue;
        conDato++;
        if (!cuenta.has(v)) orden.push(v);
        cuenta.set(v, (cuenta.get(v) || 0) + 1);
    }
    if (!cuenta.size) return { zona: null, cuantas: 0, total: paradas.length };
    let mejor = orden[0];
    for (const v of orden) if ((cuenta.get(v) || 0) > (cuenta.get(mejor) || 0)) mejor = v;
    return { zona: mejor, cuantas: cuenta.get(mejor) || 0, total: conDato };
}

/** Saca del campo localidad los valores que no son un lugar (numeros sueltos
 *  que venian de la direccion). POST /api/admin/fix-client-localidad { key, dryRun? } */
app.post('/api/admin/fix-client-localidad', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const clientes = await prisma.client.findMany({
            where: { localidad: { not: null } },
            select: { id: true, name: true, localidad: true, partido: true, address: true }
        });
        const malos = clientes.filter((c: any) => !esNombreDeLugar(c.localidad));
        if (!dryRun) {
            for (const c of malos) {
                await prisma.client.update({ where: { id: c.id }, data: { localidad: null } });
            }
        }
        res.json({
            dryRun: !!dryRun,
            revisados: clientes.length,
            limpiados: malos.length,
            detalle: malos.map((c: any) => ({ escuela: c.name, tenia: c.localidad, partido: c.partido, direccion: c.address }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Completa la zona de los viajes que la tienen vacia (en la web se veian como
 *  "BS AS", que no es una zona real) usando el destino que mas se repite.
 *  POST /api/admin/fix-trip-zone { key, dryRun?, desde?, hasta?, pisarTodo? } */
app.post('/api/admin/fix-trip-zone', async (req: any, res: any) => {
    const { key, dryRun, desde, hasta, pisarTodo } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const where: any = {};
        if (desde && hasta) where.date = { gte: utcDayRange(String(desde)).start, lte: utcDayRange(String(hasta)).end };
        // Solo los que no tienen zona, salvo que se pida repasar todos.
        if (!pisarTodo) where.OR = [{ zone: null }, { zone: '' }];
        const viajes = await prisma.trip.findMany({
            where,
            select: {
                id: true, date: true, zone: true, locality: true, reparto: true,
                linkedRoute: { select: { stops: { select: { sequence: true, client: { select: { localidad: true, zone: true, partido: true } } } } } }
            },
            orderBy: { id: 'asc' }
        });
        const cambios: any[] = [];
        const sinDatos: any[] = [];
        for (const t of viajes) {
            const paradas = [...(t.linkedRoute?.stops || [])].sort((a: any, b: any) => a.sequence - b.sequence);
            const { zona, cuantas, total } = zonaMayoritaria(paradas);
            if (!zona) { sinDatos.push({ tripId: t.id, reparto: t.reparto, paradas: total }); continue; }
            if (String(t.zone || '').trim().toUpperCase() === zona) continue;
            cambios.push({ tripId: t.id, reparto: t.reparto, antes: t.zone || null, despues: zona, apoyo: `${cuantas}/${total}` });
        }
        if (!dryRun) {
            for (const c of cambios) {
                // La localidad se completa igual que la zona: la web las muestra juntas.
                await prisma.trip.update({ where: { id: c.tripId }, data: { zone: c.despues, locality: c.despues } });
            }
        }
        res.json({
            dryRun: !!dryRun,
            revisados: viajes.length,
            cambiados: cambios.length,
            sinParadasConDatos: sinDatos.length,
            cambios: cambios.slice(0, 200),
            sinDatos: sinDatos.slice(0, 50)
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Censo de zonas: cuantos viajes hay con cada texto, para ver los mal tipeados.
 *  GET /api/admin/zonas?key=... */
app.get('/api/admin/zonas', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const filas = await prisma.trip.groupBy({ by: ['zone'], _count: { zone: true } });
        const lista = filas
            .map((f: any) => ({ zona: f.zone, viajes: f._count.zone }))
            .sort((a: any, b: any) => b.viajes - a.viajes);
        res.json({ distintas: lista.length, zonas: lista });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Unifica zonas escritas de varias formas. El mapa viene del que llama, para
 *  que ningun cambio salga de una regla adivinada aca adentro.
 *  POST /api/admin/normalize-trip-zones { key, mapa: { "ALTE BROWN": "ALMIRANTE BROWN" }, dryRun? } */
app.post('/api/admin/normalize-trip-zones', async (req: any, res: any) => {
    const { key, mapa, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!mapa || typeof mapa !== 'object') return res.status(400).json({ error: 'Falta el mapa de equivalencias' });
    try {
        const resultado: any[] = [];
        for (const [viejo, nuevo] of Object.entries<any>(mapa)) {
            const destino = String(nuevo || '').trim();
            if (!destino) continue;
            const viajes = await prisma.trip.findMany({
                where: { zone: viejo },
                select: { id: true, date: true, reparto: true }
            });
            if (!dryRun && viajes.length) {
                await prisma.trip.updateMany({ where: { zone: viejo }, data: { zone: destino, locality: destino } });
            }
            resultado.push({ antes: viejo, despues: destino, viajes: viajes.length, ids: viajes.map((v: any) => v.id) });
        }
        res.json({
            dryRun: !!dryRun,
            grupos: resultado.length,
            viajesTocados: resultado.reduce((a, r) => a + r.viajes, 0),
            detalle: resultado
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Completa la subzona de los viajes ya cargados, a partir del reparto.
 *  POST /api/admin/fix-trip-subzona { key, dryRun? } */
app.post('/api/admin/fix-trip-subzona', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        // Se revisan todos: la subzona ya no depende solo del reparto.
        const viajes = await prisma.trip.findMany({
            select: { id: true, reparto: true, zone: true, locality: true, contractType: true, subzona: true }
        });
        const cambios = viajes
            .map((t: any) => ({
                tripId: t.id, reparto: t.reparto, localidad: t.zone || t.locality, contrato: t.contractType,
                antes: t.subzona, despues: subzonaDelViaje(t.reparto, t.zone || t.locality, t.contractType)
            }))
            .filter((c: any) => c.despues && c.antes !== c.despues);
        if (!dryRun) {
            for (const c of cambios) {
                await prisma.trip.update({ where: { id: c.tripId }, data: { subzona: c.despues } });
            }
        }
        const resumen: Record<string, number> = {};
        for (const c of cambios) {
            const sub = String(c.despues);
            resumen[sub] = (resumen[sub] || 0) + 1;
        }
        res.json({ dryRun: !!dryRun, revisados: viajes.length, cambiados: cambios.length, porSubzona: resumen });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Pone el modulo Cajones en 0: borra los cajones cargados en las paradas.
 *  Antes guarda una copia en AppSettings (crates_backup_<fecha>) para poder volver atras.
 *  POST /api/admin/reset-crates { key, dryRun? } */
/** Unifica a una persona que quedo cargada con el nombre mal escrito.
 *  Cambia el nombre en los viajes (chofer y auxiliares) y en la ficha de
 *  personal. Los sueldos y las reglas por reparto NO se tocan: se informan
 *  para revisarlos a mano, porque ahi el nombre es parte de la clave.
 *
 *  POST /api/admin/renombrar-persona  { key, de, a, aplicar }
 *  Sin aplicar:true solo informa que cambiaria. */
app.post('/api/admin/renombrar-persona', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const de = String(req.body?.de || '').trim();
    const a = String(req.body?.a || '').trim();
    if (!de || !a) return res.status(400).json({ error: 'Faltan "de" y "a"' });
    const aplicar = req.body?.aplicar === true;
    // 'no-tocar' (por defecto) solo informa las cuentas; 'renombrar' las cambia
    const queHacerConUsuarios = String(req.body?.usuarios || 'no-tocar');

    const norm = (v: any) => String(v || '').trim().toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const objetivo = norm(de);
    if (!objetivo) return res.status(400).json({ error: '"de" quedo vacio' });

    /** Un campo puede traer varios nombres separados por coma: se cambia solo
     *  el que coincide, los demas quedan como estaban. */
    const cambiarEnLista = (valor: any): string | null => {
        if (!valor) return null;
        const partes = String(valor).split(',');
        let toco = false;
        const nuevas = partes.map((p) => {
            const limpio = p.trim();
            if (norm(limpio) === objetivo) { toco = true; return a; }
            return limpio;
        });
        return toco ? nuevas.filter(Boolean).join(', ') : null;
    };

    try {
        const CAMPOS = ['driver', 'auxiliar', 'auxiliar2', 'auxiliar3', 'assignedMobileUser'] as const;
        const trips = await prisma.trip.findMany({
            select: { id: true, date: true, reparto: true, driver: true, auxiliar: true, auxiliar2: true, auxiliar3: true, assignedMobileUser: true }
        });
        const cambios: any[] = [];
        for (const t of trips) {
            const data: any = {};
            const detalle: any = {};
            for (const c of CAMPOS) {
                const nuevo = cambiarEnLista((t as any)[c]);
                if (nuevo !== null) { data[c] = nuevo; detalle[c] = { antes: (t as any)[c], despues: nuevo }; }
            }
            if (Object.keys(data).length) {
                cambios.push({ id: t.id, fecha: t.date, reparto: t.reparto, data, detalle });
            }
        }

        const users = await prisma.user.findMany({ select: { id: true, username: true, fullName: true, role: true } });
        const usuariosACambiar = users.filter((u) => norm(u.fullName) === objetivo);
        const usuariosYaConEseNombre = users
            .filter((u) => norm(u.fullName) === norm(a))
            .map((u) => ({ username: u.username, fullName: u.fullName, role: u.role }));

        // Solo se informan: aca el nombre forma parte de la clave
        const sueldos = (await prisma.employeeSalary.findMany())
            .filter((x: any) => norm(`${x.firstName || ''} ${x.lastName}`) === objetivo || norm(x.lastName) === objetivo)
            .map((x: any) => ({ id: x.id, year: x.year, month: x.month, firstName: x.firstName, lastName: x.lastName }));

        // Cuanto se usa cada cuenta, para poder decidir cual conviene dejar
        const candidatas = [...usuariosACambiar, ...users.filter((u) => norm(u.fullName) === norm(a))];
        const usoDeCuentas: any[] = [];
        for (const u of candidatas) {
            const [rutas, ultimaRuta, ubicaciones] = await Promise.all([
                prisma.route.count({ where: { driverId: u.id } }),
                prisma.route.findFirst({ where: { driverId: u.id }, orderBy: { date: 'desc' }, select: { date: true } }),
                prisma.deviceLocation.count({ where: { driverId: u.id } })
            ]);
            usoDeCuentas.push({
                username: u.username, fullName: u.fullName, role: u.role,
                rutasAsignadas: rutas,
                ultimaRuta: ultimaRuta?.date ? new Date(ultimaRuta.date).toISOString().slice(0, 10) : null,
                reportesGps: ubicaciones
            });
        }

        if (aplicar) {
            for (const c of cambios) await prisma.trip.update({ where: { id: c.id }, data: c.data });
            if (queHacerConUsuarios === 'renombrar') {
                for (const u of usuariosACambiar) await prisma.user.update({ where: { id: u.id }, data: { fullName: a } });
            }
        }

        res.json({
            aplicado: aplicar,
            de, a,
            viajes: cambios.length,
            ejemplos: cambios.slice(0, 10).map((c) => ({ id: c.id, fecha: c.fecha, reparto: c.reparto, ...c.detalle })),
            usuarios: queHacerConUsuarios,
            usuariosConEseNombre: usuariosACambiar.map((u) => ({ username: u.username, antes: u.fullName, role: u.role })),
            ojo_usuariosQueYaSeLlamanAsi: usuariosYaConEseNombre,
            usoDeCuentas,
            revisar_sueldos: sueldos
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Junta dos cuentas de la misma persona: pasa todo lo que cuelga de la cuenta
 *  vieja a la que se queda, sin tocar el usuario ni la clave de la que se queda
 *  (el chofer sigue entrando igual que siempre).
 *
 *  Mueve: rutas asignadas, ubicaciones GPS, incidencias y el "usuario de la app"
 *  que guarda cada viaje.
 *
 *  POST /api/admin/migrar-cuenta-chofer  { key, de, a, aplicar }
 *  "de" y "a" son usernames. Sin aplicar:true solo informa. */
app.post('/api/admin/migrar-cuenta-chofer', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const deU = String(req.body?.de || '').trim();
    const aU = String(req.body?.a || '').trim();
    if (!deU || !aU) return res.status(400).json({ error: 'Faltan "de" y "a" (usernames)' });
    if (deU.toUpperCase() === aU.toUpperCase()) return res.status(400).json({ error: 'Son la misma cuenta' });
    const aplicar = req.body?.aplicar === true;

    try {
        const vieja = await prisma.user.findUnique({ where: { username: deU } });
        const queda = await prisma.user.findUnique({ where: { username: aU } });
        if (!vieja) return res.status(404).json({ error: `No existe la cuenta "${deU}"` });
        if (!queda) return res.status(404).json({ error: `No existe la cuenta "${aU}"` });

        const [rutas, ubicaciones, incidencias] = await Promise.all([
            prisma.route.count({ where: { driverId: vieja.id } }),
            prisma.deviceLocation.count({ where: { driverId: vieja.id } }),
            prisma.incident.count({ where: { driverId: vieja.id } })
        ]);
        // Los viajes guardan el usuario de la app por TEXTO, no por id
        const viajesApuntando = await prisma.trip.count({ where: { assignedMobileUser: deU } });

        if (aplicar) {
            await prisma.route.updateMany({ where: { driverId: vieja.id }, data: { driverId: queda.id } });
            await prisma.deviceLocation.updateMany({ where: { driverId: vieja.id }, data: { driverId: queda.id } });
            await prisma.incident.updateMany({ where: { driverId: vieja.id }, data: { driverId: queda.id } });
            await prisma.trip.updateMany({ where: { assignedMobileUser: deU }, data: { assignedMobileUser: aU } });
        }

        res.json({
            aplicado: aplicar,
            de: { username: vieja.username, fullName: vieja.fullName, role: vieja.role },
            a: { username: queda.username, fullName: queda.fullName, role: queda.role },
            movido: { rutas, ubicaciones, incidencias, viajesConEseUsuarioApp: viajesApuntando },
            nota: 'La cuenta vieja queda vacia pero sigue existiendo. Borrarla o bloquearla es aparte.'
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Quien es el "usuario de la app" de cada viaje, y si ese texto resuelve a una
 *  cuenta que existe. Sirve para detectar viajes que quedaron apuntando a una
 *  cuenta que no es.
 *  GET /api/admin/usuarios-app-en-viajes?key=... */
app.get('/api/admin/usuarios-app-en-viajes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const filtro = String(req.query.contiene || '').trim().toUpperCase();
        const trips = await prisma.trip.findMany({
            where: { assignedMobileUser: { not: null } },
            select: { id: true, date: true, assignedMobileUser: true, driver: true }
        });
        const users = await prisma.user.findMany({ select: { username: true, fullName: true, role: true } });
        const existe = new Set(users.map((u) => u.username.toUpperCase()));

        const porUsuario = new Map<string, { viajes: number; ultima: string | null; cuentaExiste: boolean }>();
        for (const t of trips) {
            const mu = String(t.assignedMobileUser || '').trim();
            if (!mu) continue;
            if (filtro && !mu.toUpperCase().includes(filtro)) continue;
            const fecha = new Date(t.date).toISOString().slice(0, 10);
            const prev = porUsuario.get(mu) || { viajes: 0, ultima: null, cuentaExiste: existe.has(mu.toUpperCase()) };
            prev.viajes++;
            if (!prev.ultima || fecha > prev.ultima) prev.ultima = fecha;
            porUsuario.set(mu, prev);
        }
        res.json({
            total: trips.length,
            usuarios: [...porUsuario.entries()]
                .sort((x, y) => y[1].viajes - x[1].viajes)
                .map(([usuarioApp, v]) => ({ usuarioApp, ...v }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra cuentas que ya no se usan. Antes de borrar comprueba que no les
 *  cuelgue nada (rutas, incidencias, ubicaciones, viajes que las tengan como
 *  usuario de la app): si algo cuelga NO borra y lo informa, para migrarlo
 *  primero. Borrar no tiene vuelta atras.
 *
 *  POST /api/admin/borrar-cuentas  { key, usernames: [], aplicar } */
app.post('/api/admin/borrar-cuentas', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const pedidos: string[] = Array.isArray(req.body?.usernames) ? req.body.usernames.map((x: any) => String(x).trim()).filter(Boolean) : [];
    if (!pedidos.length) return res.status(400).json({ error: 'Falta "usernames" (lista)' });
    const aplicar = req.body?.aplicar === true;

    try {
        const informe: any[] = [];
        for (const username of pedidos) {
            const u = await prisma.user.findUnique({ where: { username } });
            if (!u) { informe.push({ username, estado: 'no existe' }); continue; }

            const [rutas, incidencias, ubicaciones, viajes] = await Promise.all([
                prisma.route.count({ where: { driverId: u.id } }),
                prisma.incident.count({ where: { driverId: u.id } }),
                prisma.deviceLocation.count({ where: { driverId: u.id } }),
                prisma.trip.count({ where: { assignedMobileUser: username } })
            ]);
            const cuelga = { rutas, incidencias, ubicaciones, viajes };
            const vacia = rutas === 0 && incidencias === 0 && ubicaciones === 0 && viajes === 0;

            if (!vacia) {
                informe.push({ username, fullName: u.fullName, role: u.role, estado: 'NO se borra: tiene datos', cuelga });
                continue;
            }
            if (aplicar) {
                await prisma.user.delete({ where: { id: u.id } });
                informe.push({ username, fullName: u.fullName, role: u.role, estado: 'borrada' });
            } else {
                informe.push({ username, fullName: u.fullName, role: u.role, estado: 'lista para borrar' });
            }
        }
        res.json({ aplicado: aplicar, cuentas: informe });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Corrige viajes YA cargados.
 *  - El contrato (Propio/Tercerizado) sale de LA FICHA DEL CHOFER; si no esta
 *    identificada, de su regla propia en "Choferes sueltos".
 *  - El proveedor sale del mismo lado.
 *  - La tarifa la pone ese proveedor, desde la tabla de Tarifas.
 *  El reparto no decide nada: lo puede cubrir cualquiera.
 *
 *  No toca los viajes de hoy que todavia estan en camino, ni pisa un proveedor
 *  ya cargado salvo que se pida con pisarProveedor:true.
 *
 *  POST /api/admin/aplicar-reglas-a-viajes
 *      { key, desde, hasta, contrato?, proveedor?, pisarProveedor?, aplicar } */
app.post('/api/admin/aplicar-reglas-a-viajes', async (req: any, res: any) => {
    const { key, desde, hasta, aplicar, pisarProveedor } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!desde || !hasta) return res.status(400).json({ error: 'Faltan "desde" y "hasta" (YYYY-MM-DD)' });
    const tocarContrato = req.body?.contrato !== false;
    const tocarProveedor = req.body?.proveedor !== false;
    // Valor a dejar en los tercerizados cuyo chofer no tiene proveedor conocido
    // (sirve para limpiar un proveedor cargado por error)
    const proveedorSiNoHayRegla = typeof req.body?.proveedorSiNoHayRegla === 'string'
        ? String(req.body.proveedorSiNoHayRegla) : null;
    // Completar la tarifa de los tercerizados que quedaron en cero
    const tocarValor = req.body?.valor === true;

    try {
        const ini = utcDayRange(String(desde)).start;
        const fin = utcDayRange(String(hasta)).end;
        const hoy = utcDayRange(buenosAiresYmd());

        const viajes = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            select: { id: true, date: true, reparto: true, driver: true, contractType: true, provider: true, value: true, status: true },
            orderBy: { id: 'asc' }
        });

        const cambios: any[] = [];
        const salteados: any[] = [];
        const sinFichaDelChofer = new Map<string, number>();
        const sinProveedorParaElChofer = new Map<string, number>();
        const sinTarifa = new Map<string, number>();

        for (const t of viajes) {
            const esDeHoy = t.date >= hoy.start && t.date <= hoy.end;
            const enCamino = !['COMPLETED', 'RETURNED', 'CANCELLED'].includes(String(t.status || '').toUpperCase());
            if (esDeHoy && enCamino) {
                salteados.push({ tripId: t.id, reparto: t.reparto, motivo: 'de hoy y en camino' });
                continue;
            }

            const data: any = {};
            const detalle: any = {};

            if (tocarContrato) {
                // Lo decide el chofer: su ficha de personal y, si no esta
                // identificada, su regla propia. El reparto no entra.
                const sug = (await loQueEsElChofer(t.driver, t.date))?.tipo || null;
                if (!sug) {
                    const quien = String(t.driver || '(sin chofer)').toUpperCase();
                    sinFichaDelChofer.set(quien, (sinFichaDelChofer.get(quien) || 0) + 1);
                }
                if (!sug) { /* no hay de donde sacarlo */ }
                else if (String(t.contractType || '') !== sug) {
                    data.contractType = sug;
                    detalle.contrato = { antes: t.contractType || null, despues: sug };
                }
            }

            if (tocarProveedor) {
                const chofer = String(t.driver || '').trim();
                const prov = (await loQueEsElChofer(chofer, t.date))?.proveedor || null;
                // El contrato que va a quedar despues de este mismo pase
                const contratoFinal = String(data.contractType || t.contractType || '');
                if (!prov) {
                    if (chofer && contratoFinal.toLowerCase() === 'tercerizado') {
                        sinProveedorParaElChofer.set(chofer, (sinProveedorParaElChofer.get(chofer) || 0) + 1);
                        if (proveedorSiNoHayRegla !== null && String(t.provider || '') !== proveedorSiNoHayRegla) {
                            data.provider = proveedorSiNoHayRegla;
                            detalle.proveedor = { antes: t.provider || null, despues: proveedorSiNoHayRegla };
                        }
                    }
                } else if (contratoFinal.toLowerCase() !== 'tercerizado') {
                    // Propio no lleva proveedor: no se carga
                } else {
                    const yaTiene = String(t.provider || '').trim();
                    // Con pisarProveedor tambien se uniforma la grafia: si no,
                    // "PABLO LOSSI" y "Pablo Lossi" salen como dos proveedores
                    // distintos en la Planilla de Pagos.
                    const distinto = pisarProveedor === true
                        ? yaTiene !== prov
                        : yaTiene.toUpperCase() !== prov.toUpperCase();
                    if (distinto && (!yaTiene || pisarProveedor === true)) {
                        data.provider = prov;
                        detalle.proveedor = { antes: t.provider || null, despues: prov };
                    } else if (distinto && yaTiene) {
                        salteados.push({ tripId: t.id, chofer, motivo: `ya tiene proveedor "${yaTiene}" (la regla dice "${prov}")` });
                    }
                }
            }

            // -- Tarifa del viaje tercerizado --------------------------
            // La pone el PROVEEDOR del chofer, desde la tabla de Tarifas.
            // Si ese proveedor no tiene tarifa cargada, el viaje queda en cero
            // y aparece en "sinTarifa": antes se le ponia el precio del
            // reparto, que podia ser el de otro proveedor.
            if (tocarValor) {
                const contratoFinal = String(data.contractType || t.contractType || '').toLowerCase();
                if (contratoFinal === 'tercerizado' && !(Number(t.value) > 0)) {
                    const prov = String(data.provider || t.provider || '').trim();
                    const tarifa: number | null = await tarifaDelProveedor(prov, t.date);
                    const deDonde = 'proveedor';
                    if (tarifa) {
                        data.value = tarifa;
                        detalle.valor = { antes: Number(t.value) || 0, despues: tarifa, segun: deDonde };
                    } else {
                        const k = prov || '(sin proveedor)';
                        sinTarifa.set(k, (sinTarifa.get(k) || 0) + 1);
                    }
                }
            }

            if (Object.keys(data).length) {
                cambios.push({ tripId: t.id, fecha: new Date(t.date).toISOString().slice(0, 10), reparto: t.reparto, chofer: t.driver, data, detalle });
            }
        }

        if (aplicar === true) {
            for (const c of cambios) await prisma.trip.update({ where: { id: c.tripId }, data: c.data });
        }

        const contar = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ nombre: k, viajes: v }));
        // Que proveedor tenian los viajes cuyo proveedor se reemplaza
        const pisados = new Map<string, number>();
        for (const c of cambios) {
            const antes = c.detalle?.proveedor?.antes;
            if (antes) {
                const clave = `${antes} -> ${c.detalle.proveedor.despues}`;
                pisados.set(clave, (pisados.get(clave) || 0) + 1);
            }
        }
        res.json({
            aplicado: aplicar === true,
            revisados: viajes.length,
            cambiados: cambios.length,
            porContrato: cambios.filter((c) => c.detalle.contrato).length,
            porTipoDeEnvase: cambios.filter((c) => c.detalle.proveedor).length,
            porValor: cambios.filter((c) => c.detalle.valor).length,
            repartosSinTarifa: [...sinTarifa.entries()].sort((a, b) => b[1] - a[1]).map(([nombre, viajes]) => ({ nombre, viajes })),
            ejemplos: cambios.slice(0, 15),
            choferesSinFicha: contar(sinFichaDelChofer),
            choferesSinProveedor: contar(sinProveedorParaElChofer),
            proveedoresQueCambian: contar(pisados),
            salteados: salteados.slice(0, 40),
            salteadosTotal: salteados.length
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Que proveedor tiene cargado cada chofer en los viajes de un rango.
 *  Sirve para controlar que la carga masiva no mezclo a dos personas.
 *  GET /api/admin/chofer-proveedor?key=...&desde=YYYY-MM-DD&hasta=YYYY-MM-DD */
app.get('/api/admin/chofer-proveedor', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ini = utcDayRange(String(req.query.desde)).start;
        const fin = utcDayRange(String(req.query.hasta)).end;
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: ini, lte: fin } },
            select: { driver: true, provider: true, contractType: true, reparto: true }
        });
        const m = new Map<string, number>();
        for (const t of viajes) {
            const clave = `${String(t.driver || '(sin chofer)').trim()} | ${String(t.reparto || '(sin reparto)').trim()} | ${String(t.contractType || '-')} | ${String(t.provider || '(sin proveedor)').trim()}`;
            m.set(clave, (m.get(clave) || 0) + 1);
        }
        res.json({
            viajes: viajes.length,
            filas: [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es'))
                .map(([k, v]) => { const [chofer, reparto, contrato, proveedor] = k.split(' | '); return { chofer, reparto, contrato, proveedor, viajes: v }; })
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Borra los viajes de un rango de fechas. BORRAR NO TIENE VUELTA ATRAS.
 *  Sin aplicar:true solo informa que se llevaria puesto.
 *
 *  Las paradas y las marcas de GPS del viaje se borran solas (cascade). Las
 *  rutas NO: quedarian huerfanas con sus paradas, asi que se borran aparte
 *  salvo que se pida lo contrario.
 *
 *  Tambien se le puede pasar una lista de ids en lugar del rango, para
 *  borrar viajes puntuales: en ese caso, antes de borrar se guarda una copia
 *  completa de cada viaje en AppSettings (viajes_backup_<fecha>).
 *
 *  POST /api/admin/borrar-viajes { key, desde, hasta | ids, aplicar, dejarRutas? } */
app.post('/api/admin/borrar-viajes', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const { desde, hasta } = req.body || {};
    const idsPedidos: number[] = Array.isArray(req.body?.ids)
        ? ([...new Set(req.body.ids.map((x: any) => Number(x)).filter((n: any) => Number.isInteger(n) && n > 0))] as number[])
        : [];
    if (!idsPedidos.length && (!desde || !hasta)) {
        return res.status(400).json({ error: 'Faltan "desde" y "hasta" (YYYY-MM-DD), o una lista de "ids"' });
    }
    if (idsPedidos.length > 500) return res.status(400).json({ error: 'Maximo 500 ids por vez' });
    const aplicar = req.body?.aplicar === true;
    const dejarRutas = req.body?.dejarRutas === true;

    try {
        const where: any = idsPedidos.length
            ? { id: { in: idsPedidos } }
            : {
                date: {
                    gte: utcDayRange(String(desde)).start,
                    lte: utcDayRange(String(hasta)).end
                }
            };

        const viajes = await prisma.trip.findMany({
            where,
            select: { id: true, date: true, status: true, linkedRoute: { select: { id: true } } }
        });

        // Si se pidieron ids puntuales, los que no existen se avisan: borrar el
        // id equivocado sin enterarse seria peor que no borrar nada.
        const noEncontrados = idsPedidos.filter((id) => !viajes.some((t) => t.id === id));
        const ids = viajes.map((t) => t.id);
        const routeIds = viajes.map((t: any) => t.linkedRoute?.id).filter(Boolean) as number[];

        const [paradas, ubicaciones, paradasDeRuta, gpsDeRuta] = await Promise.all([
            prisma.tripStop.count({ where: { tripId: { in: ids } } }),
            prisma.tripLocation.count({ where: { tripId: { in: ids } } }),
            routeIds.length ? prisma.stop.count({ where: { routeId: { in: routeIds } } }) : Promise.resolve(0),
            routeIds.length ? prisma.deviceLocation.count({ where: { routeId: { in: routeIds } } }) : Promise.resolve(0)
        ]);

        // Por mes, para poder controlar contra lo que se espera
        const porMes: Record<string, number> = {};
        for (const t of viajes) {
            const k = mesDeLaFecha(t.date);
            porMes[k] = (porMes[k] || 0) + 1;
        }
        const enCamino = viajes.filter((t) => !['COMPLETED', 'RETURNED', 'CANCELLED'].includes(String(t.status || '').toUpperCase())).length;

        // El viaje entero, para poder reconstruirlo si hizo falta. Solo en el
        // borrado por ids: en un rango grande la copia seria enorme.
        let backupKey: string | null = null;
        const completos = idsPedidos.length
            ? await prisma.trip.findMany({
                where: { id: { in: ids } },
                include: { linkedRoute: { include: { stops: true } } }
            })
            : [];

        if (aplicar) {
            if (completos.length) {
                backupKey = `viajes_backup_${new Date().toISOString().replace(/[:.]/g, '-')}`;
                await prisma.appSettings.create({
                    data: { key: backupKey, value: JSON.stringify(completos) }
                });
            }
            if (!dejarRutas && routeIds.length) {
                await prisma.deviceLocation.updateMany({ where: { routeId: { in: routeIds } }, data: { routeId: null } });
                await prisma.stop.deleteMany({ where: { routeId: { in: routeIds } } });
                await prisma.route.deleteMany({ where: { id: { in: routeIds } } });
            }
            // TripStop y TripLocation se van en cascada con el viaje
            await prisma.trip.deleteMany({ where: { id: { in: ids } } });
            await logAction(req, 'DELETE', 'trip', 0, `${ids.length} viaje(s) borrados a mano`, { ids }, { backupKey });
        }

        res.json({
            aplicado: aplicar,
            desde, hasta,
            porIds: !!idsPedidos.length,
            noEncontrados,
            backupKey,
            viajes: viajes.length,
            // Los ids, para poder sacar el respaldo antes de borrar
            ids: aplicar ? undefined : ids,
            // El viaje completo, para revisarlo antes de borrar
            detalle: aplicar ? undefined : completos,
            porMes,
            viajesSinCerrar: enCamino,
            seLlevaTambien: {
                paradasDelViaje: paradas,
                marcasGpsDelViaje: ubicaciones,
                rutas: dejarRutas ? 0 : routeIds.length,
                paradasDeEsasRutas: dejarRutas ? 0 : paradasDeRuta,
                marcasGpsDeEsasRutas: gpsDeRuta
            },
            rutasQueQuedarianHuerfanas: dejarRutas ? routeIds.length : 0
        });
    } catch (e: any) {
        console.error('borrar-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Marca para que proveedor trabaja un chofer (lo mismo que el desplegable de
 *  Personal). Con proveedor vacio o null queda como Propio.
 *  POST /api/admin/asignar-proveedor { key, chofer, proveedor, aplicar } */
app.post('/api/admin/asignar-proveedor', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const chofer = String(req.body?.chofer || '').trim();
    if (!chofer) return res.status(400).json({ error: 'Falta "chofer"' });
    const proveedor = req.body?.proveedor == null ? null : String(req.body.proveedor).trim();
    const aplicar = req.body?.aplicar === true;

    try {
        const users = await prisma.user.findMany({ select: { id: true, username: true, fullName: true, role: true, providerId: true } });
        const candidatos = users.filter((u) =>
            u.username.trim().toUpperCase() === chofer.toUpperCase() ||
            mismoNombrePersona(u.fullName, chofer));
        if (!candidatos.length) return res.status(404).json({ error: `No encontre a "${chofer}"` });

        let prov: any = null;
        if (proveedor) {
            const provs = await prisma.provider.findMany({ select: { id: true, name: true, active: true } });
            prov = provs.find((p) => p.name.trim().toUpperCase() === proveedor.toUpperCase())
                || provs.find((p) => mismoNombrePersona(p.name, proveedor));
            if (!prov) {
                return res.status(404).json({
                    error: `No existe el proveedor "${proveedor}"`,
                    proveedoresCargados: provs.map((p) => p.name)
                });
            }
        }

        if (aplicar) {
            for (const u of candidatos) {
                await prisma.user.update({ where: { id: u.id }, data: { providerId: prov ? prov.id : null } });
            }
        }
        res.json({
            aplicado: aplicar,
            proveedor: prov ? prov.name : '(Propio)',
            cuentas: candidatos.map((u) => ({ username: u.username, fullName: u.fullName, role: u.role, teniaProveedor: u.providerId || null }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** A que cuenta resuelve un nombre de chofer. Sirve para controlar que el
 *  sistema NO vaya a fabricar una cuenta nueva por no encontrar la que existe.
 *  GET /api/admin/buscar-chofer?key=...&nombre=FULANO */
app.get('/api/admin/buscar-chofer', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const nombre = String(req.query.nombre || '').trim();
    if (!nombre) return res.status(400).json({ error: 'Falta "nombre"' });
    try {
        const u = await findDriverUser(nombre);
        const parecidas = await prisma.user.findMany({
            where: { OR: [{ username: { contains: nombre.split(' ')[0], mode: 'insensitive' } },
                          { fullName: { contains: nombre.split(' ')[0], mode: 'insensitive' } }] },
            select: { username: true, fullName: true, role: true }
        });
        // Los viajes de esa persona y a que cuenta apunta la ruta de cada uno:
        // si alguna quedo en otra cuenta, sus paradas no le llegan al celular.
        const viajes = await prisma.trip.findMany({
            where: { driver: { equals: nombre, mode: 'insensitive' } },
            select: { id: true, date: true, driver: true, linkedRoute: { select: { id: true, driverId: true, driver: { select: { username: true } } } } }
        });
        const conRuta = viajes.filter((t: any) => t.linkedRoute);
        const enOtraCuenta = conRuta.filter((t: any) => !u || t.linkedRoute.driverId !== u.id);
        res.json({
            nombre,
            encontrada: u ? { username: u.username, fullName: u.fullName, role: u.role } : null,
            crearia: u ? false : true,
            cuentasParecidas: parecidas,
            viajes: viajes.length,
            viajesConRuta: conRuta.length,
            rutasEnOtraCuenta: enOtraCuenta.map((t: any) => ({
                tripId: t.id,
                fecha: new Date(t.date).toISOString().slice(0, 10),
                rutaDe: t.linkedRoute.driver?.username || '(sin cuenta)'
            }))
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cambia el nombre de usuario con el que una persona entra a la app.
 *  OJO: despues de esto tiene que entrar con el usuario nuevo. La contrasena
 *  no se toca. Arrastra los viajes que lo tuvieran anotado como usuario de app.
 *  POST /api/admin/cambiar-usuario { key, de, a, aplicar } */
app.post('/api/admin/cambiar-usuario', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const de = String(req.body?.de || '').trim();
    const a = String(req.body?.a || '').trim();
    if (!de || !a) return res.status(400).json({ error: 'Faltan "de" y "a"' });
    const aplicar = req.body?.aplicar === true;

    try {
        const user = await prisma.user.findUnique({ where: { username: de } });
        if (!user) return res.status(404).json({ error: `No existe la cuenta "${de}"` });
        if (de === a) return res.json({ sinCambios: true });

        const ocupado = await prisma.user.findUnique({ where: { username: a } });
        if (ocupado && ocupado.id !== user.id) {
            return res.status(409).json({ error: `Ya hay otra cuenta con el usuario "${a}"`, esDe: ocupado.fullName });
        }

        // Los viajes guardan el usuario de la app por texto
        const viajes = await prisma.trip.count({ where: { assignedMobileUser: de } });

        if (aplicar) {
            await prisma.user.update({ where: { id: user.id }, data: { username: a } });
            if (viajes) await prisma.trip.updateMany({ where: { assignedMobileUser: de }, data: { assignedMobileUser: a } });
        }
        res.json({
            aplicado: aplicar,
            de, a,
            persona: user.fullName,
            rol: user.role,
            viajesQueLoTenianAnotado: viajes,
            aviso: 'La contrasena no cambia. A partir de ahora entra con el usuario nuevo.'
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Cuantas cuentas hay de cada tipo. Para ver cuanto de la lista de Usuarios
 *  son cuentas de acceso de verdad y cuanto son fichas de personal.
 *  GET /api/admin/cuentas-por-tipo?key=... */
app.get('/api/admin/cuentas-por-tipo', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const filas = await prisma.user.groupBy({ by: ['role'], _count: { _all: true } });
        const conGuion = await prisma.user.count({ where: { username: { contains: '_' } } });
        const total = filas.reduce((n, f: any) => n + f._count._all, 0);
        res.json({
            total,
            porTipo: filas.map((f: any) => ({ tipo: f.role, cuentas: f._count._all })).sort((a, b) => b.cuentas - a.cuentas),
            conGuionBajo: conGuion
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Viajes repetidos en un rango: mismo dia, mismo reparto, mismo chofer y
 *  misma vuelta. Es lo que queda cuando una carga masiva se ejecuta de mas.
 *  Por defecto solo informa. Con borrar:true deja el mas viejo de cada grupo
 *  (el de id mas bajo, que es el que se cargo primero) y borra el resto, con
 *  sus rutas y paradas.
 *  POST /api/admin/viajes-duplicados { key, desde, hasta, borrar? } */
app.post('/api/admin/viajes-duplicados', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
    const desde = ymd(req.body?.desde);
    const hasta = ymd(req.body?.hasta);
    if (!desde || !hasta) return res.status(400).json({ error: 'Faltan "desde" y "hasta" (YYYY-MM-DD)' });
    const borrar = req.body?.borrar === true;

    try {
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: utcDayRange(desde).start, lte: utcDayRange(hasta).end } },
            select: {
                id: true, date: true, reparto: true, driver: true, vuelta: true, status: true,
                businessUnit: true, contractType: true, value: true, assignedMobileUser: true,
                linkedRoute: { select: { id: true, actualStartTime: true } }
            },
            orderBy: { id: 'asc' }
        });

        const grupos = new Map<string, any[]>();
        for (const t of viajes as any[]) {
            const dia = new Date(t.date).toISOString().slice(0, 10);
            const clave = [dia, String(t.reparto || '').trim().toUpperCase(),
                           String(t.driver || '').trim().toUpperCase(), t.vuelta ?? 1].join(' | ');
            if (!grupos.has(clave)) grupos.set(clave, []);
            grupos.get(clave)!.push(t);
        }

        const repetidos = [...grupos.entries()]
            .filter(([, g]) => g.length > 1)
            .map(([clave, g]) => {
                // Se conserva el primero que se cargo; si alguno ya se empezo a
                // recorrer, ese manda, porque tiene datos reales.
                const conRecorrido = g.filter((t: any) => t.linkedRoute?.actualStartTime);
                const queda = conRecorrido.length ? conRecorrido[0] : g[0];
                return {
                    clave, copias: g.length,
                    queda: queda.id,
                    empezados: conRecorrido.map((t: any) => t.id),
                    sobran: g.filter((t: any) => t.id !== queda.id).map((t: any) => t.id)
                };
            })
            .sort((a, b) => b.copias - a.copias);

        const aBorrar = repetidos.flatMap((r) => r.sobran);
        let borrados = 0;
        if (borrar && aBorrar.length) {
            const LOTE = 400;
            for (let i = 0; i < aBorrar.length; i += LOTE) {
                const lote = aBorrar.slice(i, i + LOTE);
                const rutas = await prisma.route.findMany({ where: { tripId: { in: lote } }, select: { id: true } });
                const rutaIds = rutas.map((r) => r.id);
                if (rutaIds.length) {
                    await prisma.deviceLocation.updateMany({ where: { routeId: { in: rutaIds }, isActive: true }, data: { isActive: false } });
                    await prisma.stop.deleteMany({ where: { routeId: { in: rutaIds } } });
                    await prisma.route.deleteMany({ where: { id: { in: rutaIds } } });
                }
                await prisma.tripLocation.deleteMany({ where: { tripId: { in: lote } } });
                await (prisma as any).tripStop.deleteMany({ where: { tripId: { in: lote } } });
                borrados += (await prisma.trip.deleteMany({ where: { id: { in: lote } } })).count;
            }
            await logAction(req, 'DELETE', 'trip', 0, `${borrados} viajes duplicados`, { ids: aBorrar }, { borrados });
        }

        // Cuantos quedarian por reparto, para poder controlar el numero
        const porReparto = new Map<string, { antes: number; despues: number }>();
        const sobranSet = new Set(aBorrar);
        for (const t of viajes as any[]) {
            const k = String(t.reparto || '(sin reparto)');
            const x = porReparto.get(k) || { antes: 0, despues: 0 };
            x.antes++;
            if (!sobranSet.has(t.id)) x.despues++;
            porReparto.set(k, x);
        }

        res.json({
            borrado: borrar, desde, hasta,
            viajesEnElRango: viajes.length,
            gruposRepetidos: repetidos.length,
            viajesDeMas: aBorrar.length,
            borrados,
            conRecorridoEmpezado: repetidos.filter((r) => r.empezados.length > 1).length,
            porReparto: [...porReparto.entries()].map(([reparto, x]) => ({ reparto, ...x })).sort((a, b) => b.antes - a.antes),
            grupos: repetidos.slice(0, 40)
        });
    } catch (e: any) {
        console.error('viajes-duplicados:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Dar de baja (o reactivar) fichas de personal con la clave de servicio.
 *  POST /api/admin/dar-de-baja { key, usernames: [...], alta? } */
app.post('/api/admin/dar-de-baja', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const pedidos: string[] = Array.isArray(req.body?.usernames)
        ? req.body.usernames.map((x: any) => String(x).trim()).filter(Boolean) : [];
    if (!pedidos.length) return res.status(400).json({ error: 'Falta "usernames" (lista)' });
    const activo = req.body?.alta === true;
    try {
        const informe: any[] = [];
        for (const username of pedidos) {
            const u = await prisma.user.findUnique({ where: { username } });
            if (!u) { informe.push({ username, estado: 'no existe' }); continue; }
            if (u.active === activo) {
                informe.push({ username, fullName: u.fullName, estado: activo ? 'ya estaba activa' : 'ya estaba de baja' });
                continue;
            }
            await prisma.user.update({ where: { id: u.id }, data: { active: activo } });
            informe.push({ username, fullName: u.fullName, role: u.role, estado: activo ? 'reactivada' : 'dada de baja' });
        }
        res.json({ alta: activo, cuentas: informe });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Las fichas de personal a las que todavia les falta el dato que define como
 *  se costean: si el chofer es propio o tercerizado, si el auxiliar cobra fijo
 *  o jornal. Es el mismo listado que muestra "Problemas de carga y costeo",
 *  pero con la clave de servicio y con contexto para poder decidir: en cuantos
 *  viajes aparece cada uno, cuando fue el ultimo y si tiene sueldo cargado.
 *  GET /api/admin/fichas-sin-identificar?key=... */
app.get('/api/admin/fichas-sin-identificar', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const [fichas, viajes, nomina, proveedores] = await Promise.all([
            prisma.user.findMany({
                where: { role: { in: ['CHOFER', 'AUXILIAR'] }, active: { not: false } },
                select: {
                    id: true, username: true, fullName: true, role: true,
                    payType: true, contractType: true, providerId: true, createdAt: true
                }
            }),
            prisma.trip.findMany({
                select: {
                    date: true, driver: true, auxiliar: true, auxiliar2: true, auxiliar3: true,
                    reparto: true, contractType: true, provider: true
                }
            }),
            // El mas nuevo primero: se muestra el sueldo de la ultima liquidacion
            prisma.employeeSalary.findMany({ orderBy: [{ year: 'desc' }, { updatedAt: 'desc' }] }),
            prisma.provider.findMany({ select: { id: true, name: true } })
        ]);

        const nombreProveedor = new Map(proveedores.map((p) => [p.id, p.name]));

        // Los que todavia no tienen definido lo que hace falta para costear.
        // Las cuentas de prueba no son personal: no se identifican ni se cuentan.
        const sinIdentificar = fichas.filter((f: any) =>
            !esCuentaDePrueba(f.username) && !esCuentaDePrueba(f.fullName) &&
            ((f.role === 'CHOFER' && !f.contractType) || (f.role === 'AUXILIAR' && !f.payType)));

        const apariciones = (nombre: string, comoChofer: boolean) => {
            let veces = 0, ultimo: Date | null = null;
            const repartos = new Set<string>();
            const contratos = new Set<string>();
            const proveedoresVistos = new Set<string>();
            for (const t of viajes as any[]) {
                const gente = comoChofer
                    ? [t.driver]
                    : [t.auxiliar, t.auxiliar2, t.auxiliar3]
                        .filter(Boolean)
                        .flatMap((a: any) => String(a).split(',').map((x: string) => x.trim()));
                if (!gente.some((g: any) => g && mismoNombrePersona(g, nombre))) continue;
                veces++;
                if (t.reparto) repartos.add(String(t.reparto));
                if (t.contractType) contratos.add(String(t.contractType));
                if (t.provider) proveedoresVistos.add(String(t.provider));
                if (t.date && (!ultimo || new Date(t.date) > ultimo)) ultimo = new Date(t.date);
            }
            return {
                viajes: veces,
                ultimoViaje: ultimo ? ultimo.toISOString().slice(0, 10) : null,
                repartos: [...repartos].sort().join(', '),
                contratosDeEsosViajes: [...contratos].sort().join(', '),
                proveedoresDeEsosViajes: [...proveedoresVistos].sort().join(', ')
            };
        };

        const filas = sinIdentificar.map((f: any) => {
            const nombre = f.fullName || f.username;
            const esChofer = f.role === 'CHOFER';
            const sueldo = sueldoDeLaPersona(nombre, nomina as any[]);
            return {
                nombre,
                usuario: f.username,
                tipo: esChofer ? 'Chofer' : 'Auxiliar',
                falta: esChofer ? 'Propio o Tercerizado' : 'Fijo o Jornal',
                proveedorDeLaFicha: f.providerId ? (nombreProveedor.get(f.providerId) || '(proveedor borrado)') : '',
                sueldoEnLiquidacion: sueldo
                    ? [Number(sueldo.grossSalary) > 0 ? `bruto $${Number(sueldo.grossSalary).toLocaleString('es-AR')}` : '',
                       Number(sueldo.dailyWage) > 0 ? `jornal $${Number(sueldo.dailyWage).toLocaleString('es-AR')}` : '']
                        .filter(Boolean).join(' + ') || 'figura sin importe'
                    : 'no figura',
                fichaCreada: f.createdAt ? new Date(f.createdAt).toISOString().slice(0, 10) : null,
                ...apariciones(nombre, esChofer)
            };
        }).sort((a: any, b: any) => b.viajes - a.viajes || a.nombre.localeCompare(b.nombre, 'es'));

        res.json({
            total: filas.length,
            choferes: filas.filter((f: any) => f.tipo === 'Chofer').length,
            auxiliares: filas.filter((f: any) => f.tipo === 'Auxiliar').length,
            fichasRevisadas: fichas.length,
            filas
        });
    } catch (e: any) {
        console.error('fichas-sin-identificar:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Le pone el proveedor a los viajes de un chofer en un rango de fechas. Por
 *  defecto solo toca los que quedaron sin proveedor real (vacio, EXTERNO,
 *  R14 LOG, PROPIO, #N/A): no pisa uno ya cargado salvo que se pida.
 *  POST /api/admin/set-proveedor-por-chofer
 *  { key, desde, hasta, pares: [{ chofer, proveedor }], pisar?, aplicar? } */
app.post('/api/admin/set-proveedor-por-chofer', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
    const desde = ymd(req.body?.desde);
    const hasta = ymd(req.body?.hasta);
    if (!desde || !hasta) return res.status(400).json({ error: 'Faltan "desde" y "hasta" (YYYY-MM-DD)' });
    const pares: any[] = Array.isArray(req.body?.pares) ? req.body.pares : [];
    if (!pares.length) return res.status(400).json({ error: 'Falta "pares" (lista de { chofer, proveedor })' });
    const pisar = req.body?.pisar === true;
    const aplicar = req.body?.aplicar === true;

    // Sin proveedor de verdad = vacio, EXTERNO o #N/A: nadie sabe quien es.
    // "R14 LOG" y "PROPIO" NO entran: eso ya dice que el viaje es de la casa,
    // es una afirmacion y no un dato faltante. Con tambienLosPropios:true se
    // incluyen, para cuando hay que corregir viajes mal marcados como propios.
    const GENERICOS = req.body?.tambienLosPropios === true
        ? ['', 'EXTERNO', '#N/A', 'R14 LOG', 'PROPIO']
        : ['', 'EXTERNO', '#N/A'];
    const norm = (v: any) => String(v || '').trim().toUpperCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');

    try {
        const viajes = await prisma.trip.findMany({
            where: { date: { gte: utcDayRange(desde).start, lte: utcDayRange(hasta).end } },
            select: { id: true, date: true, reparto: true, driver: true, contractType: true, provider: true }
        });

        const informe: any[] = [];
        for (const p of pares) {
            const chofer = String(p?.chofer || '').trim();
            const proveedor = String(p?.proveedor || '').trim();
            if (!chofer || !proveedor) { informe.push({ chofer, estado: 'faltan datos' }); continue; }

            const suyos = viajes.filter((t: any) => norm(t.driver) === norm(chofer));
            const aTocar = suyos.filter((t: any) => pisar || GENERICOS.includes(norm(t.provider)));
            if (aplicar) {
                for (const t of aTocar) {
                    await prisma.trip.update({ where: { id: t.id }, data: { provider: proveedor } });
                }
            }
            informe.push({
                chofer, proveedor,
                viajesDelChofer: suyos.length,
                tocados: aTocar.length,
                yaTenianProveedor: suyos.length - aTocar.length,
                ids: aTocar.map((t: any) => t.id),
                estado: aplicar ? 'cargado' : 'listo para cargar'
            });
        }
        res.json({
            aplicado: aplicar, desde, hasta,
            viajesEnElRango: viajes.length,
            totalTocados: informe.reduce((n, x) => n + (x.tocados || 0), 0),
            pares: informe
        });
    } catch (e: any) {
        console.error('set-proveedor-por-chofer:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Todos los nombres de proveedor tal como estan escritos en los viajes,
 *  agrupados por nombre normalizado. Sirve para ver los que son el mismo
 *  proveedor escrito distinto (mayusculas, acentos, espacios de mas).
 *  GET /api/admin/proveedores-en-viajes?key=...[&desde=&hasta=] */
app.get('/api/admin/proveedores-en-viajes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const desde = ymd(req.query.desde);
        const hasta = ymd(req.query.hasta);
        const where: any = { provider: { not: null } };
        if (desde && hasta) where.date = { gte: utcDayRange(desde).start, lte: utcDayRange(hasta).end };

        const viajes = await prisma.trip.findMany({ where, select: { date: true, provider: true } });
        const fichas = await prisma.provider.findMany({ select: { name: true } });
        const norm = (v: any) => String(v || '').trim().toUpperCase()
            .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');

        const grupos = new Map<string, Map<string, { viajes: number; primero: string; ultimo: string }>>();
        for (const t of viajes as any[]) {
            const tal = String(t.provider || '').trim();
            if (!tal) continue;
            const k = norm(tal);
            if (!grupos.has(k)) grupos.set(k, new Map());
            const dentro = grupos.get(k)!;
            const dia = new Date(t.date).toISOString().slice(0, 10);
            const prev = dentro.get(tal) || { viajes: 0, primero: dia, ultimo: dia };
            prev.viajes++;
            if (dia < prev.primero) prev.primero = dia;
            if (dia > prev.ultimo) prev.ultimo = dia;
            dentro.set(tal, prev);
        }

        const nombresFicha = new Set(fichas.map((f) => norm(f.name)));
        const salida = [...grupos.entries()].map(([k, dentro]) => {
            const variantes = [...dentro.entries()]
                .map(([tal, x]) => ({ tal, ...x }))
                .sort((a, b) => b.viajes - a.viajes);
            // El nombre bueno: el de la ficha de proveedor si existe, y si no el
            // que mas viajes tiene.
            const deFicha = fichas.find((f) => norm(f.name) === k);
            return {
                normalizado: k,
                sugerido: deFicha ? deFicha.name : variantes[0].tal,
                existeComoProveedor: nombresFicha.has(k),
                viajes: variantes.reduce((n, v) => n + v.viajes, 0),
                duplicado: variantes.length > 1,
                variantes
            };
        }).sort((a, b) => Number(b.duplicado) - Number(a.duplicado) || b.viajes - a.viajes);

        // Nombres que son la misma persona escrita con una letra distinta
        // ("ALAM AMO" / "ALAN AMO"): la agrupacion de arriba no los ve porque
        // normalizan a dos claves distintas. Se comparan los nombres reales
        // de los viajes y los de las fichas, a 2 letras de distancia o menos.
        const parecidos = proveedoresParecidos([
            ...salida.map((g) => g.sugerido),
            ...fichas.map((f) => f.name)
        ]).map((p) => ({
            ...p,
            viajesA: salida.find((g) => g.normalizado === norm(p.a))?.viajes || 0,
            viajesB: salida.find((g) => g.normalizado === norm(p.b))?.viajes || 0,
            // Cual quedarse: el que tiene ficha; si los dos o ninguno, se decide a mano
            sugerido: nombresFicha.has(norm(p.a)) && !nombresFicha.has(norm(p.b)) ? p.a
                    : nombresFicha.has(norm(p.b)) && !nombresFicha.has(norm(p.a)) ? p.b
                    : null
        }));

        res.json({
            desde: desde || '(todo)', hasta: hasta || '(todo)',
            viajesConProveedor: viajes.length,
            nombresDistintos: [...new Set(viajes.map((t: any) => String(t.provider).trim()))].length,
            proveedoresReales: salida.length,
            duplicadosPorEscritura: salida.filter((x) => x.duplicado).length,
            parecidos,
            parecidosPorEscritura: parecidos.length,
            grupos: salida
        });
    } catch (e: any) {
        console.error('proveedores-en-viajes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Unifica dos nombres de proveedor. El proveedor viaja como texto en el viaje
 *  y tambien en las reglas por reparto, asi que hay que cambiarlo en los tres
 *  lados: los viajes, las reglas y la ficha de proveedor si existe.
 *  POST /api/admin/renombrar-proveedor { key, de, a, aplicar? } */
app.post('/api/admin/renombrar-proveedor', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const de = String(req.body?.de || '').trim();
    // a = "" vacia el proveedor: sirve para sacar basura como "#N/A", que no es
    // un proveedor sino el resto de una formula de Excel.
    const a = req.body?.a === '' ? '' : String(req.body?.a || '').trim();
    if (!de || (a === null || a === undefined)) return res.status(400).json({ error: 'Falta "de"' });
    if (a !== '' && !a) return res.status(400).json({ error: 'Falta "a"' });
    const aplicar = req.body?.aplicar === true;

    const norm = (v: any) => String(v || '').trim().toUpperCase()
        .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
    const objetivo = norm(de);

    try {
        // ── 1) Los viajes ────────────────────────────────────────────────────
        const viajes = await prisma.trip.findMany({
            where: { provider: { not: null } },
            select: { id: true, date: true, reparto: true, driver: true, provider: true, value: true }
        });
        // Solo los que realmente cambian: si ya esta escrito igual al destino,
        // no se toca (la comparacion es sin mayusculas, asi que el grupo entero
        // entra en el filtro pero los que ya estan bien no se reescriben).
        const aCambiar = viajes.filter((t: any) => norm(t.provider) === objetivo && String(t.provider) !== a);
        if (aplicar) {
            for (const t of aCambiar) {
                await prisma.trip.update({ where: { id: t.id }, data: { provider: a === '' ? null : a } });
            }
        }

        // ── 3) La ficha de proveedor, si el nombre viejo existe ──────────────
        const provs = await prisma.provider.findMany({ select: { id: true, name: true } });
        const viejo = provs.find((p) => norm(p.name) === objetivo);
        const nuevo = provs.find((p) => norm(p.name) === norm(a));
        let fichaProveedor = 'el nombre viejo no existe como proveedor';
        if (viejo && nuevo && viejo.id !== nuevo.id) {
            // Los dos existen: se pasan las personas del viejo al nuevo y el
            // viejo se borra.
            const personas = await prisma.user.count({ where: { providerId: viejo.id } });
            if (aplicar) {
                await prisma.user.updateMany({ where: { providerId: viejo.id }, data: { providerId: nuevo.id } });
                await prisma.provider.delete({ where: { id: viejo.id } });
            }
            fichaProveedor = `se unifican los dos proveedores (${personas} persona(s) pasan a ${a}) y se borra "${viejo.name}"`;
        } else if (viejo && !nuevo) {
            if (aplicar) await prisma.provider.update({ where: { id: viejo.id }, data: { name: a } });
            fichaProveedor = `se renombra el proveedor "${viejo.name}" a "${a}"`;
        } else if (!viejo && nuevo) {
            fichaProveedor = `"${a}" ya existe como proveedor; el nombre viejo solo estaba escrito en los viajes`;
        }

        res.json({
            aplicado: aplicar, de, a,
            viajes: aCambiar.length,
            ejemplos: aCambiar.slice(0, 10).map((t: any) => ({
                id: t.id, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, chofer: t.driver, valor: Number(t.value) || 0
            })),
                        fichaProveedor
        });
    } catch (e: any) {
        console.error('renombrar-proveedor:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Como esta hoy el mapa chofer -> contrato y chofer -> proveedor. Sirve para
 *  ver si el formulario de viaje nuevo puede sugerir bien: la sugerencia de
 *  Tercerizado sale del PROVEEDOR de la ficha, no del contrato, asi que un
 *  chofer marcado tercerizado sin proveedor no se sugiere.
 *  GET /api/admin/mapa-choferes?key=... */
app.get('/api/admin/mapa-choferes', async (req: any, res: any) => {
    if (req.query.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const [fichas, proveedores] = await Promise.all([
            prisma.user.findMany({
                where: { role: 'CHOFER', active: { not: false } },
                select: { username: true, fullName: true, contractType: true, providerId: true }
            }),
            prisma.provider.findMany({ select: { id: true, name: true } })
        ]);
        const nombreProv = new Map(proveedores.map((p) => [p.id, p.name]));
        const filas = fichas
            .filter((f: any) => !esCuentaDePrueba(f.username) && !esCuentaDePrueba(f.fullName))
            .map((f: any) => {
                const contrato = f.contractType || null;
                const proveedor = f.providerId ? (nombreProv.get(f.providerId) || '(proveedor borrado)') : null;
                let sugerencia: string;
                if (proveedor) sugerencia = 'Tercerizado + ' + proveedor;
                else if (contrato === 'TERCERIZADO') sugerencia = 'NO SUGIERE (tercerizado sin proveedor)';
                else if (contrato === 'PROPIO') sugerencia = 'Propio (por descarte, no porque lo diga la ficha)';
                else sugerencia = 'NO SUGIERE (ficha sin identificar)';
                return { nombre: f.fullName || f.username, usuario: f.username, contrato, proveedor, sugerencia };
            })
            .sort((a: any, b: any) => a.nombre.localeCompare(b.nombre, 'es'));

        const cuenta = (p: (x: any) => boolean) => filas.filter(p).length;
        res.json({
            choferes: filas.length,
            conContrato: cuenta((f) => !!f.contrato),
            propios: cuenta((f) => f.contrato === 'PROPIO'),
            tercerizados: cuenta((f) => f.contrato === 'TERCERIZADO'),
            conProveedor: cuenta((f) => !!f.proveedor),
            tercerizadosSinProveedor: filas.filter((f: any) => f.contrato === 'TERCERIZADO' && !f.proveedor).map((f: any) => f.nombre),
            propiosConProveedor: filas.filter((f: any) => f.contrato === 'PROPIO' && f.proveedor).map((f: any) => ({ nombre: f.nombre, proveedor: f.proveedor })),
            filas
        });
    } catch (e: any) {
        console.error('mapa-choferes:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Carga de una vez lo que falta en las fichas de personal: si el chofer es
 *  propio o tercerizado, si el auxiliar cobra fijo o jornal.
 *  POST /api/admin/fichas-identificar
 *  { key, aplicar?, fichas: [{ usuario, valor }] }
 *  valor: PROPIO | TERCERIZADO (choferes) | FIJO | JORNAL (auxiliares) */
app.post('/api/admin/fichas-identificar', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const pedidos: any[] = Array.isArray(req.body?.fichas) ? req.body.fichas : [];
    if (!pedidos.length) return res.status(400).json({ error: 'Falta "fichas" (lista de { usuario, valor })' });
    const aplicar = req.body?.aplicar === true;

    const DE_CHOFER = ['PROPIO', 'TERCERIZADO'];
    const DE_AUXILIAR = ['FIJO', 'JORNAL'];

    try {
        const informe: any[] = [];
        for (const p of pedidos) {
            const usuario = String(p?.usuario || '').trim();
            const valor = String(p?.valor || '').trim().toUpperCase();
            if (!usuario || !valor) { informe.push({ usuario, estado: 'faltan datos' }); continue; }

            const u = await prisma.user.findUnique({ where: { username: usuario } });
            if (!u) { informe.push({ usuario, estado: 'no existe esa ficha' }); continue; }

            const rol = String(u.role || '').toUpperCase();
            const esChofer = rol === 'CHOFER';
            const esAuxiliar = rol === 'AUXILIAR';
            if (!esChofer && !esAuxiliar) {
                informe.push({ usuario, fullName: u.fullName, estado: `no es ficha de personal (es ${rol})` });
                continue;
            }
            const validos = esChofer ? DE_CHOFER : DE_AUXILIAR;
            if (!validos.includes(valor)) {
                informe.push({ usuario, fullName: u.fullName, estado: `"${valor}" no sirve para un ${esChofer ? 'chofer' : 'auxiliar'} (va ${validos.join(' o ')})` });
                continue;
            }

            const campo = esChofer ? 'contractType' : 'payType';
            const antes = esChofer ? u.contractType : u.payType;
            if (antes === valor) {
                informe.push({ usuario, fullName: u.fullName, estado: 'ya estaba', campo, valor });
                continue;
            }
            if (aplicar) {
                await prisma.user.update({ where: { id: u.id }, data: { [campo]: valor } });
            }
            informe.push({
                usuario, fullName: u.fullName, tipo: esChofer ? 'Chofer' : 'Auxiliar',
                campo, antes: antes || null, despues: valor,
                estado: aplicar ? 'cargado' : 'listo para cargar'
            });
        }
        const cuenta = (e: string) => informe.filter((x) => x.estado === e).length;
        res.json({
            aplicado: aplicar,
            pedidas: pedidos.length,
            cargadas: cuenta(aplicar ? 'cargado' : 'listo para cargar'),
            yaEstaban: cuenta('ya estaba'),
            conProblema: informe.filter((x) => !['cargado', 'listo para cargar', 'ya estaba'].includes(x.estado)),
            fichas: informe
        });
    } catch (e: any) {
        console.error('fichas-identificar:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── CONTROL DE CARGA Y COSTEO ─────────────────────────────────────────────
// Busca lo que esta mal cargado y hace que un viaje se cueste mal. La regla
// de fondo: el costo de un viaje propio son las horas del vehiculo mas el
// sueldo de sus auxiliares, y ese sueldo se busca POR NOMBRE en la
// liquidacion. Si el nombre no aparece, el sistema costea en cero y no avisa.

const MESES_ES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/** Palabras utiles de un nombre, sin acentos ni signos. */
function palabrasDeNombre(v: any): string[] {
    return String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
}

/** El mismo criterio que usa el calculo del costo para encontrar el sueldo:
 *  todas las palabras del nombre buscado tienen que estar en el de la nomina. */
function sueldoDeLaPersona(nombre: string, nomina: any[]) {
    const buscadas = palabrasDeNombre(nombre);
    if (!buscadas.length) return null;
    return nomina.find((e: any) => {
        const suyas = palabrasDeNombre(`${e.lastName || ''} ${e.firstName || ''}`);
        return buscadas.every((b) => suyas.some((p) => p.includes(b) || b.includes(p)));
    }) || null;
}

/** GET /api/v1/control-carga?desde=YYYY-MM-DD&hasta=YYYY-MM-DD */
app.get('/api/v1/control-carga', async (req: any, res: any) => {
    try {
        const hoy = buenosAiresYmd();
        const desde = String(req.query.desde || hoy.slice(0, 8) + '01');
        const hasta = String(req.query.hasta || hoy);
        const ini = utcDayRange(desde).start;
        const fin = utcDayRange(hasta).end;

        const [viajes, fichas, nominaToda] = await Promise.all([
            prisma.trip.findMany({
                where: { date: { gte: ini, lte: fin } },
                select: {
                    id: true, date: true, reparto: true, driver: true, contractType: true,
                    provider: true, value: true, exitTime: true, returnTime: true,
                    auxiliar: true, auxiliar2: true, auxiliar3: true,
                    // El costo por horas usa PRIMERO las horas reales de la ruta
                    // (lo que marca el chofer desde la app) y recien despues las
                    // horas cargadas a mano.
                    linkedRoute: { select: { actualStartTime: true, actualEndTime: true } }
                }
            }),
            prisma.user.findMany({
                where: { role: { in: ['CHOFER', 'AUXILIAR', 'DRIVER'] } },
                select: { id: true, fullName: true, username: true, role: true, payType: true, contractType: true, providerId: true }
            }),
            prisma.employeeSalary.findMany()
        ]);

        // Por anio y mes: "octubre" de dos anios distintos son dos liquidaciones
        const nominaPorMes = new Map<string, any[]>();
        for (const e of nominaToda) {
            const k = `${e.year}-${String(e.month || '').toLowerCase()}`;
            if (!nominaPorMes.has(k)) nominaPorMes.set(k, []);
            nominaPorMes.get(k)!.push(e);
        }
        const mesDe = (fecha: any) => MESES_ES[new Date(fecha).getMonth()] || '';

        const auxDelViaje = (t: any) => [t.auxiliar, t.auxiliar2, t.auxiliar3]
            .filter(Boolean)
            .flatMap((a: any) => String(a).split(',').map((x) => x.trim()))
            .filter((n) => n && !['--', '-', 'N/A', 'SIN AUXILIAR'].includes(n.toUpperCase()));

        // ── 1) Auxiliares sin sueldo cargado: su costo entra en cero ──────────
        const sinSueldo = new Map<string, { nombre: string; viajes: number; meses: Set<string> }>();
        // ── 2) La ficha dice una cosa y la liquidacion otra ──────────────────
        const desajuste = new Map<string, any>();
        // ── 3) Viajes tercerizados mal cargados ─────────────────────────────
        const tercSinProveedor: any[] = [];
        const tercSinValor: any[] = [];
        // ── 4) Propios sin horario: el costo sale de un valor por defecto ────
        const propiosSinHorario: any[] = [];
        // ── 5) Gente que aparece en viajes y no tiene ficha ─────────────────
        const sinFicha = new Map<string, { nombre: string; viajes: number; tipo: string }>();

        const nombreFicha = (n: string) => {
            const b = palabrasDeNombre(n);
            return fichas.find((f: any) => {
                const suyas = palabrasDeNombre(f.fullName || f.username);
                return b.length && suyas.length && b.every((x) => suyas.includes(x));
            }) || null;
        };

        for (const t of viajes as any[]) {
            const propio = String(t.contractType || '').toLowerCase() === 'propio';
            const mes = mesDe(t.date);
            const nomina = nominaPorMes.get(`${new Date(t.date).getFullYear()}-${mes}`) || [];
            const fecha = new Date(t.date).toISOString().slice(0, 10);

            if (propio) {
                const horasReales = t.linkedRoute?.actualStartTime && t.linkedRoute?.actualEndTime;
                const horasAMano = t.exitTime && t.returnTime;
                if (!horasReales && !horasAMano) propiosSinHorario.push({ tripId: t.id, fecha, reparto: t.reparto, chofer: t.driver });
                for (const nom of auxDelViaje(t)) {
                    const sueldo = sueldoDeLaPersona(nom, nomina);
                    if (!sueldo) {
                        const k = nom.toUpperCase();
                        const prev = sinSueldo.get(k) || { nombre: nom, viajes: 0, meses: new Set<string>() };
                        prev.viajes++; prev.meses.add(mes);
                        sinSueldo.set(k, prev);
                    } else {
                        // La ficha dice Jornal pero la liquidacion no tiene jornal (o al reves)
                        const ficha = nombreFicha(nom);
                        const tieneJornal = Number(sueldo.dailyWage || 0) > 0;
                        const tieneBruto = Number(sueldo.grossSalary || 0) > 0;
                        const pt = String(ficha?.payType || '').toUpperCase();
                        let problema: string | null = null;
                        if (pt === 'JORNAL' && !tieneJornal) problema = 'La ficha dice Jornal pero en la liquidacion no tiene jornal cargado';
                        else if (pt === 'FIJO' && !tieneBruto) problema = 'La ficha dice Fijo pero en la liquidacion no tiene sueldo bruto';
                        else if (!pt && (tieneJornal || tieneBruto)) problema = 'Tiene sueldo cargado pero la ficha no dice si es Fijo o Jornal';
                        if (problema) {
                            const k = nom.toUpperCase() + '|' + mes;
                            const prev = desajuste.get(k) || { nombre: nom, mes, problema, viajes: 0 };
                            prev.viajes++;
                            desajuste.set(k, prev);
                        }
                    }
                }
            } else if (String(t.contractType || '').toLowerCase() === 'tercerizado') {
                const prov = String(t.provider || '').trim();
                const generico = !prov || ['EXTERNO', 'R14 LOG', 'PROPIO'].includes(prov.toUpperCase());
                if (generico) tercSinProveedor.push({ tripId: t.id, fecha, reparto: t.reparto, chofer: t.driver, dice: prov || '(vacio)' });
                if (!(Number(t.value) > 0)) tercSinValor.push({ tripId: t.id, fecha, reparto: t.reparto, chofer: t.driver, proveedor: prov });
            }

            // Gente sin ficha
            const gente: [string, string][] = [];
            if (t.driver) gente.push([String(t.driver).trim(), 'chofer']);
            for (const a of auxDelViaje(t)) gente.push([a, 'auxiliar']);
            for (const [nom, tipo] of gente) {
                if (!nom || nom.toUpperCase() === 'SIN CHOFER') continue;
                if (nombreFicha(nom)) continue;
                const k = nom.toUpperCase();
                const prev = sinFicha.get(k) || { nombre: nom, viajes: 0, tipo };
                prev.viajes++;
                sinFicha.set(k, prev);
            }
        }

        // ── 7) Fichas sin identificar ───────────────────────────────────────
        const fichasSinIdentificar = fichas
            .filter((f: any) => (f.role === 'CHOFER' && !f.contractType) || (f.role === 'AUXILIAR' && !f.payType))
            .map((f: any) => ({
                nombre: f.fullName || f.username,
                tipo: f.role === 'CHOFER' ? 'Chofer' : 'Auxiliar',
                falta: f.role === 'CHOFER' ? 'Propio o Tercerizado' : 'Fijo o Jornal'
            }));

        const bloques = [
            {
                clave: 'aux_sin_sueldo',
                titulo: 'Auxiliares sin sueldo cargado',
                porque: 'Trabajaron en viajes propios y no figuran en Liquidacion de Sueldos. El sistema les pone costo cero, asi que esos viajes salen mas baratos de lo que costaron.',
                gravedad: 'alta',
                items: [...sinSueldo.values()].map((x) => ({ ...x, meses: [...x.meses].join(', ') })).sort((a, b) => b.viajes - a.viajes)
            },
            {
                clave: 'desajuste_ficha_sueldo',
                titulo: 'La ficha no coincide con la liquidacion',
                porque: 'Lo que dice la ficha (Fijo o Jornal) no se corresponde con lo que tiene cargado en Liquidacion. El costo puede salir mal.',
                gravedad: 'alta',
                items: [...desajuste.values()].sort((a, b) => b.viajes - a.viajes)
            },
            {
                clave: 'terc_sin_proveedor',
                titulo: 'Viajes tercerizados sin proveedor real',
                porque: 'Dicen EXTERNO o estan vacios, asi que no se sabe a quien hay que pagarle.',
                gravedad: 'media',
                items: tercSinProveedor
            },
            {
                clave: 'terc_sin_valor',
                titulo: 'Viajes tercerizados sin valor',
                porque: 'Un viaje tercerizado cuesta lo que dice su valor. Sin valor, cuesta cero.',
                gravedad: 'alta',
                items: tercSinValor
            },
            {
                clave: 'fichas_sin_identificar',
                titulo: 'Fichas sin identificar',
                porque: 'Falta decir si el chofer es propio o tercerizado, o si el auxiliar cobra fijo o jornal.',
                gravedad: 'media',
                items: fichasSinIdentificar
            },
            {
                clave: 'sin_ficha',
                titulo: 'Gente en viajes que no tiene ficha',
                porque: 'Aparecen en viajes pero no estan en Personal, asi que no se les puede asignar nada.',
                gravedad: 'baja',
                items: [...sinFicha.values()].sort((a, b) => b.viajes - a.viajes)
            },
            {
                clave: 'propios_sin_horario',
                titulo: 'Viajes propios sin horario',
                porque: 'El costo propio se calcula por horas. Sin hora de salida y llegada se usa una duracion por defecto.',
                gravedad: 'baja',
                items: propiosSinHorario
            }
        ];

        res.json({
            desde, hasta,
            viajesRevisados: viajes.length,
            totalProblemas: bloques.reduce((n, b) => n + b.items.length, 0),
            bloques
        });
    } catch (e: any) {
        console.error('control-carga:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});


/** Corrige un grupo de viajes puntuales: contrato, proveedor y/o valor.
 *  El valor solo se pone en los que estan en cero, para no pisar lo cargado.
 *  POST /api/admin/set-viajes { key, ids, contractType?, provider?, reparto?, businessUnit?, valorSiEstaEnCero?, aplicar } */
app.post('/api/admin/set-viajes', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ids: number[] = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Falta "ids"' });
    const aplicar = req.body?.aplicar === true;
    const contractType = req.body?.contractType ? String(req.body.contractType).trim() : null;
    const provider = req.body?.provider !== undefined ? String(req.body.provider || '').trim() : null;
    const valorSiCero = Number(req.body?.valorSiEstaEnCero) > 0 ? Number(req.body.valorSiEstaEnCero) : null;
    // El valor, pisando lo que haya. Sirve para sacar una tarifa de tercerizado
    // escrita a mano en un viaje propio: se deja en cero y el Motor lo calcula.
    const valor = req.body?.valor !== undefined ? Number(req.body.valor) : null;
    const reparto = req.body?.reparto !== undefined ? String(req.body.reparto || '').trim() : null;
    // La unidad de negocio guarda VARIAS separadas por coma ("SAE, RETIRO"),
    // asi que se pasa el texto completo ya armado: quien llama decide que queda.
    const businessUnit = req.body?.businessUnit !== undefined ? String(req.body.businessUnit || '').trim() : null;
    // Por defecto solo se completa el que esta vacio: pisar un reparto cargado
    // a mano es otra cosa y tiene que pedirse a proposito.
    const pisarReparto = req.body?.pisarReparto === true;

    try {
        const viajes = await prisma.trip.findMany({
            where: { id: { in: ids } },
            select: { id: true, date: true, reparto: true, driver: true, contractType: true, provider: true, value: true, zone: true, locality: true, subzona: true, businessUnit: true }
        });
        const cambios: any[] = [];
        for (const t of viajes) {
            const data: any = {};
            const detalle: any = {};
            if (contractType && t.contractType !== contractType) {
                data.contractType = contractType;
                detalle.contrato = { antes: t.contractType, despues: contractType };
            }
            if (provider !== null && String(t.provider || '') !== provider) {
                data.provider = provider;
                detalle.proveedor = { antes: t.provider, despues: provider };
            }
            if (reparto !== null && (pisarReparto || !String(t.reparto || '').trim()) && String(t.reparto || '') !== reparto) {
                data.reparto = reparto;
                detalle.reparto = { antes: t.reparto, despues: reparto };
                // La subzona sale del reparto, asi que se recalcula sola: si no,
                // el viaje queda con reparto nuevo y la subzona vieja (o vacia).
                const nuevaSubzona = subzonaDelViaje(reparto, t.zone || t.locality, t.contractType);
                if (String(t.subzona || '') !== String(nuevaSubzona || '')) {
                    data.subzona = nuevaSubzona;
                    detalle.subzona = { antes: t.subzona, despues: nuevaSubzona };
                }
            }
            if (businessUnit !== null && String(t.businessUnit || '') !== businessUnit) {
                data.businessUnit = businessUnit;
                detalle.unidad = { antes: t.businessUnit, despues: businessUnit };
            }
            if (valor !== null && Number.isFinite(valor) && Number(t.value) !== valor) {
                data.value = valor;
                detalle.valor = { antes: Number(t.value) || 0, despues: valor };
            }
            if (valorSiCero && !(Number(t.value) > 0)) {
                data.value = valorSiCero;
                detalle.valor = { antes: Number(t.value) || 0, despues: valorSiCero };
            }
            if (Object.keys(data).length) {
                cambios.push({ tripId: t.id, fecha: new Date(t.date).toISOString().slice(0, 10), reparto: t.reparto, chofer: t.driver, data, detalle });
            }
        }
        if (aplicar) {
            for (const c of cambios) await prisma.trip.update({ where: { id: c.tripId }, data: c.data });
            await logAction(req, 'UPDATE', 'Trip', cambios.map((c) => c.tripId).join(','),
                `${cambios.length} viaje(s) actualizados en lote`, null, { detalle: cambios });
        }
        res.json({
            aplicado: aplicar,
            pedidos: ids.length,
            encontrados: viajes.length,
            cambiados: cambios.length,
            noEncontrados: ids.filter((i) => !viajes.some((v) => v.id === i)),
            detalle: cambios
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/admin/reset-crates', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const camposProveedor = TIPOS_DE_ENVASE.flatMap((p) => [p.dej, p.rec]);
        const sel: any = { id: true, cratesDelivered: true, cratesRecovered: true, route: { select: { date: true, trip: { select: { reparto: true } } } } };
        for (const c of camposProveedor) sel[c] = true;
        const stops = await prisma.stop.findMany({
            where: {
                OR: [
                    { cratesDelivered: { not: null } },
                    { cratesRecovered: { not: null } },
                    ...camposProveedor.map((c) => ({ [c]: { not: null } }))
                ]
            },
            select: sel
        });
        const dejados = stops.reduce((a: number, s: any) => a + (s.cratesDelivered || 0), 0);
        const recuperados = stops.reduce((a: number, s: any) => a + (s.cratesRecovered || 0), 0);
        // La simulacion congelada de "Cajones en transito" tambien es historial.
        const sim = await prisma.appSettings.findUnique({ where: { key: CLAVE_SIM_CAJONES } });
        const resumen = { paradas: stops.length, dejados, recuperados, simulacionCongelada: !!sim };
        if (dryRun || (!stops.length && !sim)) return res.json({ dryRun: !!dryRun, ...resumen, detalle: stops.slice(0, 50) });

        const backupKey = `crates_backup_${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await prisma.appSettings.create({
            data: { key: backupKey, value: JSON.stringify({ stops, simulacion: sim?.value ?? null }) }
        });
        let borradas = 0;
        if (stops.length) {
            const limpio: any = { cratesDelivered: null, cratesRecovered: null };
            for (const c of camposProveedor) limpio[c] = null;
            const upd = await prisma.stop.updateMany({
                where: { id: { in: stops.map((s: any) => s.id) } },
                data: limpio
            });
            borradas = upd.count;
        }
        if (sim) await prisma.appSettings.delete({ where: { key: CLAVE_SIM_CAJONES } });
        res.json({ dryRun: false, ...resumen, borradas, simulacionBorrada: !!sim, backupKey });
    } catch (e: any) {
        console.error('reset-crates:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Resincroniza el chofer de las rutas con el "Usuario App" cargado en el viaje.
 *  Nace del bug de mayusculas: a juan (guardado en minusculas) no lo encontraba,
 *  y la ruta quedaba asignada al usuario del reparto. Solo toca rutas de hoy en
 *  adelante que todavia no arrancaron.
 *  POST /api/admin/resync-mobile-users { key, dryRun? } */
app.post('/api/admin/resync-mobile-users', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const { start } = utcDayRange(buenosAiresYmd());
        const routes = await prisma.route.findMany({
            where: { date: { gte: start }, actualStartTime: null, actualEndTime: null, tripId: { not: null } },
            select: {
                id: true, date: true, driverId: true,
                driver: { select: { username: true } },
                trip: { select: { id: true, reparto: true, assignedMobileUser: true } }
            },
            orderBy: { date: 'asc' }
        });
        const cambios: any[] = [], sinUsuario: any[] = [];
        for (const r of routes as any[]) {
            const mu = String(r.trip?.assignedMobileUser || '').trim();
            if (!mu) continue;
            const user = await findDriverUser(mu);
            if (!user) { sinUsuario.push({ tripId: r.trip.id, usuarioApp: mu }); continue; }
            if (user.id === r.driverId) continue;
            if (!dryRun) await prisma.route.update({ where: { id: r.id }, data: { driverId: user.id } });
            cambios.push({
                tripId: r.trip.id, routeId: r.id, fecha: new Date(r.date).toISOString().slice(0, 10),
                reparto: r.trip.reparto, antes: r.driver?.username || null, ahora: user.username
            });
        }
        if (!dryRun && cambios.length) io.emit('route:updated', { type: 'mobile_user_resync' });
        res.json({ dryRun: !!dryRun, revisadas: routes.length, cambios, sinUsuario });
    } catch (e: any) {
        console.error('resync-mobile-users:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** { lat, lng, acc } valido, o null. */
function ubicacionDeMarca(v: any): { lat: number; lng: number; acc: number | null } | null {
    if (!v || typeof v !== 'object') return null;
    const lat = Number(v.lat), lng = Number(v.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
    const acc = Number(v.acc);
    return { lat, lng, acc: Number.isFinite(acc) ? acc : null };
}

/** La marca llego sin ubicacion (app vieja, o el celular no tenia GPS en ese
 *  momento): se usa el punto del recorrido de ese viaje mas cercano en hora,
 *  dentro de los 3 minutos. Nunca pisa una ubicacion que ya tenga. */
async function completarUbicacionDeParada(stopId: number, routeId: number, campo: 'llegada' | 'salida', cuando: Date) {
    try {
        const ms = cuando.getTime();
        if (!Number.isFinite(ms)) return;
        const pts = await prisma.deviceLocation.findMany({
            where: {
                routeId,
                timestamp: { gte: new Date(ms - 3 * 60000), lte: new Date(ms + 3 * 60000) },
                OR: [{ accuracy: null }, { accuracy: { lte: 100 } }]
            },
            select: { latitude: true, longitude: true, accuracy: true, timestamp: true },
            take: 400
        });
        if (!pts.length) return;
        const mejor = pts.reduce((a, b) => Math.abs(b.timestamp.getTime() - ms) < Math.abs(a.timestamp.getTime() - ms) ? b : a);
        const actual = await prisma.stop.findUnique({ where: { id: stopId }, select: { llegadaLat: true, salidaLat: true, ubicacionOrigen: true } });
        if (!actual) return;
        if (campo === 'llegada' && actual.llegadaLat != null) return;
        if (campo === 'salida' && actual.salidaLat != null) return;
        await prisma.stop.update({
            where: { id: stopId },
            data: campo === 'llegada'
                ? { llegadaLat: mejor.latitude, llegadaLng: mejor.longitude, llegadaPrecision: mejor.accuracy, ubicacionOrigen: actual.ubicacionOrigen || 'recorrido' }
                : { salidaLat: mejor.latitude, salidaLng: mejor.longitude, salidaPrecision: mejor.accuracy, ubicacionOrigen: actual.ubicacionOrigen || 'recorrido' }
        });
    } catch (e: any) {
        console.warn('[parada] no se pudo completar la ubicacion de ' + stopId + ':', e?.message || e);
    }
}

/** A cuantos metros de la escuela se marco. null = falta alguno de los dos puntos. */
function distanciaDeMarca(lat: number | null | undefined, lng: number | null | undefined, cliente: any): number | null {
    if (lat == null || lng == null || cliente?.latitude == null || cliente?.longitude == null) return null;
    return Math.round(distanciaMetros({ lat, lng }, { lat: Number(cliente.latitude), lng: Number(cliente.longitude) }));
}

app.patch('/api/v1/stops/:id', async (req, res) => {
    // Bug fix: antes prisma.stop.update y el resto del handler estaban fuera de try/catch.
    // Si Prisma rechazaba (id inexistente, datos inválidos), la promesa burbujeaba
    // y el chofer recibía un 500 sin mensaje útil.
    try {
        const { id } = req.params;
        const stopId = Number(id);
        if (!Number.isFinite(stopId)) {
            res.status(400).json({ error: 'ID de stop inválido' });
            return;
        }
        const body = req.body;
        const data: any = {};
        if (body.actualArrival != null) data.actualArrival = new Date(body.actualArrival);
        if (body.actualDeparture != null) data.actualDeparture = new Date(body.actualDeparture);
        // Donde estaba el celular al marcar. Opcional: la app vieja no lo manda
        // y la marca nunca espera al GPS. Sin esto, se completa con el
        // recorrido (ver completarUbicacionDeParada).
        const ubicLl = ubicacionDeMarca(body.llegadaUbicacion);
        const ubicSa = ubicacionDeMarca(body.salidaUbicacion);
        if (ubicLl && data.actualArrival) {
            data.llegadaLat = ubicLl.lat; data.llegadaLng = ubicLl.lng; data.llegadaPrecision = ubicLl.acc;
            data.ubicacionOrigen = 'celular';
        }
        if (ubicSa && data.actualDeparture) {
            data.salidaLat = ubicSa.lat; data.salidaLng = ubicSa.lng; data.salidaPrecision = ubicSa.acc;
            data.ubicacionOrigen = 'celular';
        }
        if (body.status != null) data.status = String(body.status);
        if (body.observations != null) data.observations = String(body.observations);
        if (body.reasonCode != null) data.reasonCode = String(body.reasonCode);
        if (body.proofPhotoUrl !== undefined) {
            const v = body.proofPhotoUrl;
            data.proofPhotoUrl = v == null || v === '' ? null : String(v);
        }
        if (body.deliveryWithoutIssues !== undefined) {
            const v = body.deliveryWithoutIssues;
            data.deliveryWithoutIssues = v === null ? null : Boolean(v);
        }
        // Cajones dejados / recuperados en la parada. Entero 0..999; null borra.
        for (const campo of ['cratesDelivered', 'cratesRecovered'] as const) {
            if (body[campo] === undefined) continue;
            if (body[campo] === null || body[campo] === '') { data[campo] = null; continue; }
            const n = Number(body[campo]);
            if (!Number.isInteger(n) || n < 0 || n > 999) {
                res.status(400).json({ error: `${campo} debe ser un entero entre 0 y 999` });
                return;
            }
            data[campo] = n;
        }
        // Cajones separados por proveedor del envase (Peco, Plasticos, Burzaco).
        // Es lo que carga el chofer en la app. Los dos totales de arriba los
        // recalcula el servidor como la SUMA de los tres, asi ningun reporte
        // viejo se queda sin dato y los dos numeros nunca se contradicen.
        const camposProveedor = TIPOS_DE_ENVASE.flatMap((p) => [p.dej, p.rec]);
        let tocoProveedores = false;
        for (const campo of camposProveedor) {
            if (body[campo] === undefined) continue;
            tocoProveedores = true;
            if (body[campo] === null || body[campo] === '') { data[campo] = null; continue; }
            const n = Number(body[campo]);
            if (!Number.isInteger(n) || n < 0 || n > 999) {
                res.status(400).json({ error: `${campo} debe ser un entero entre 0 y 999` });
                return;
            }
            data[campo] = n;
        }
        if (tocoProveedores) {
            // Puede venir un solo proveedor: lo que falta se completa con lo
            // que ya tenia la parada, para no borrar los otros dos sin querer.
            const sel: any = {};
            for (const c of camposProveedor) sel[c] = true;
            const actual = await prisma.stop.findUnique({ where: { id: stopId }, select: sel });
            const unido: any = { ...(actual || {}), ...data };
            data.cratesDelivered = sumaDeLosTipos(unido, 'dej');
            data.cratesRecovered = sumaDeLosTipos(unido, 'rec');
        }
        // Retiro tardío: el chofer vuelve más tarde a buscar los cajones, con la
        // entrega (y a veces el viaje entero) ya cerrada. Guardamos cuándo se cargó.
        if (data.cratesDelivered !== undefined || data.cratesRecovered !== undefined || tocoProveedores) {
            data.cratesUpdatedAt = new Date();
        }
        // Si el mensaje trae SOLO cajones, no toca estado ni horarios: no hay que
        // reintentar el cierre del viaje ni la auto-finalización.
        const soloCajones = Object.keys(data).every(
            (k) => k === 'cratesDelivered' || k === 'cratesRecovered' || k === 'cratesUpdatedAt'
                || (camposProveedor as string[]).includes(k)
        ) && (data.cratesDelivered !== undefined || data.cratesRecovered !== undefined || tocoProveedores);
        // Snapshot previo SOLO si el cambio viene del operador desde la web
        // (la app del chofer no manda X-Actor-Name). Sin este filtro, cada marca
        // de cada chofer llenaria la auditoria de ruido y taparia lo que importa:
        // las correcciones hechas a mano despues del viaje.
        const esOperador = !!String(req.headers['x-actor-name'] || '').trim();
        const previo = esOperador
            ? await prisma.stop.findUnique({
                where: { id: stopId },
                select: { status: true, actualArrival: true, actualDeparture: true, observations: true }
            })
            : null;

        const stop = await prisma.stop.update({
            where: { id: stopId },
            data,
            include: {
                client: { select: { name: true } },
                route: { select: { id: true, tripId: true, driverId: true, date: true, actualEndTime: true, actualStartTime: true } }
            }
        });

        if (esOperador && previo) {
            await logAction(
                req, 'UPDATE', 'Stop', stopId,
                `${stop.client?.name || 'Parada'} (viaje ${stop.route?.tripId ?? '?'})`,
                {
                    status: previo.status,
                    actualArrival: previo.actualArrival?.toISOString() ?? null,
                    actualDeparture: previo.actualDeparture?.toISOString() ?? null
                },
                {
                    status: stop.status,
                    actualArrival: stop.actualArrival?.toISOString() ?? null,
                    actualDeparture: stop.actualDeparture?.toISOString() ?? null
                }
            );
        }

        // Marca sin ubicacion: se completa con el punto del recorrido mas
        // cercano en hora. En segundo plano: no demora la respuesta al chofer.
        if (stop.route?.id) {
            if (data.actualArrival && !ubicLl) void completarUbicacionDeParada(stopId, stop.route.id, 'llegada', data.actualArrival);
            if (data.actualDeparture && !ubicSa) void completarUbicacionDeParada(stopId, stop.route.id, 'salida', data.actualDeparture);
        }

        io.emit('stop:updated', { stop });
        // Notificar a Torre de Control y a la app del chofer
        if (stop.route?.driverId) {
            io.to(`driver:${stop.route.driverId}`).emit('route:updated', { routeId: stop.route.id, type: 'stop_status' });
        }

    // === CIERRE AUTOMATICO DEL VIAJE ===
    // BUG (18-ago): antes esto se disparaba SOLO al marcar la parada de deposito.
    // Si el chofer marcaba el deposito y DESPUES resolvia una parada que le habia
    // quedado pendiente, el cierre ya se habia negado y nada volvia a intentarlo:
    // el viaje quedaba abierto para siempre (caso R9 — deposito 14:08, ultima
    // parada resuelta 14:09).
    // Ahora se intenta despues de CUALQUIER parada. tryCloseRouteIfComplete
    // decide: cierra solo si no queda ninguna sin resolver, y siempre con la hora
    // de la vuelta al deposito.
    try {
        if (stop.route?.id && !soloCajones) await tryCloseRouteIfComplete(stop.route.id);
    } catch (e: any) {
        // Nunca romper la marca del chofer por un fallo al cerrar el viaje:
        // la parada ya quedo guardada, el operador puede cerrar a mano.
        console.warn('[base-stop] Error cerrando el viaje:', e?.message || e);
    }

    // === PARADA MARCADA CON EL VIAJE YA CERRADO ===
    // El cierre ajusta la hora del viaje a sus paradas una sola vez, al cerrar.
    // Lo que el chofer marcaba despues (siguio marcando, o la cola sin senal lo
    // mando tarde) quedaba afuera: en noviembre de 2026, 9 viajes con paradas
    // terminadas despues del fin. Se vuelve a pasar el protocolo de cierre, que
    // solo acomoda la ventana a lo que dicen las paradas. Lo que corrige el
    // operador a mano desde la web no se toca.
    try {
        const tocoHoras = data.actualArrival !== undefined || data.actualDeparture !== undefined || data.status !== undefined;
        if (stop.route?.id && stop.route.actualEndTime && tocoHoras && !soloCajones && !esOperador) {
            const inf = await normalizarViajeAlCerrar(prisma, stop.route.id);
            if (inf.ventana && stop.route.tripId) io.emit('trip:updated', { tripId: stop.route.tripId, hint: 'ventana_ajustada' });
        }
    } catch (e: any) {
        console.warn('[cierre] no se pudo reajustar la ruta ' + stop.route?.id + ':', e?.message || e);
    }

    // === AUTO-FINALIZACION DE RUTA — DESACTIVADO ===
    // Antes: al marcar todas las paradas como COMPLETED/UNDELIVERABLE, la ruta y el trip
    // se cerraban automaticamente. El problema: si por sync offline, paradas duplicadas
    // o reemplazo de paradas (PUT delivery-stops), todas las paradas quedaban en estado
    // final accidentalmente, el viaje se finalizaba solo y el chofer perdia la vista de
    // la ruta a mitad de la jornada.
    //
    // Ahora: el viaje SOLO se cierra cuando el chofer aprieta "Finalizar viaje" en la app
    // movil (que llama a /api/v1/trips/:id/recorrido-operador con action:'end') o cuando
    // el operador lo cierra desde la web. Asi no hay sorpresas.
    //
    // Para reactivar el auto-finish, controlar via env var AUTO_FINISH_ROUTE_ON_LAST_STOP.
    if (process.env.AUTO_FINISH_ROUTE_ON_LAST_STOP === 'true' && !soloCajones) {
        try {
            const newStatus = String(stop.status || '').toUpperCase();
            const isFinalState = newStatus === 'COMPLETED' || newStatus === 'UNDELIVERABLE';
            if (isFinalState && stop.route && !stop.route.actualEndTime) {
                const allStops = await prisma.stop.findMany({
                    where: { routeId: stop.route.id },
                    select: { id: true, status: true, actualArrival: true, actualDeparture: true }
                });
                const allFinal = allStops.length > 0 && allStops.every((s) => {
                    const st = String(s.status || '').toUpperCase();
                    return st === 'COMPLETED' || st === 'UNDELIVERABLE';
                });
                if (allFinal) {
                    const now = new Date();
                    let startAt = stop.route.actualStartTime;
                    if (!startAt) {
                        const ms: number[] = [];
                        for (const s of allStops) {
                            if (s.actualArrival) ms.push(new Date(s.actualArrival).getTime());
                            if (s.actualDeparture) ms.push(new Date(s.actualDeparture).getTime());
                        }
                        startAt = ms.length > 0 ? new Date(Math.min(...ms)) : now;
                    }
                    await prisma.route.update({
                        where: { id: stop.route.id },
                        data: { actualStartTime: startAt, actualEndTime: now, status: 'COMPLETED' }
                    });
                    if (stop.route.tripId) {
                        await prisma.trip.update({
                            where: { id: stop.route.tripId },
                            data: { status: 'COMPLETED', completedAt: now }
                        }).catch(() => {});
                    }
                    await prisma.deviceLocation.updateMany({
                        where: { routeId: stop.route.id, isActive: true },
                        data: { isActive: false }
                    });
                    await normalizarViajeAlCerrar(prisma, stop.route.id).catch((e: any) =>
                        console.warn('[cierre] no se pudo normalizar la ruta ' + stop.route.id + ':', e?.message || e));
                    console.log(`[auto-finish] Ruta ${stop.route.id} cerrada automaticamente (${allStops.length} paradas finalizadas)`);
                    io.emit('route:updated', { routeId: stop.route.id, type: 'auto_finished' });
                    if (stop.route.tripId) {
                        io.emit('trip:updated', { tripId: stop.route.tripId });
                    }
                }
            }
        } catch (e: any) {
            console.warn('[auto-finish] Error chequeando auto-finalizacion:', e?.message || e);
        }
    }

        res.json(stop);
    } catch (e: any) {
        console.error('PATCH /api/v1/stops/:id:', e);
        // P2025 = la parada no existe (la borraron/reemplazaron desde la web).
        // Devolver 404 (no 500): la cola offline de la app descarta los 4xx y
        // sigue con las demas paradas. Con 500 el item fantasma bloqueaba la
        // cola del chofer PARA SIEMPRE (la app interpreta 5xx como "server
        // caido, reintentar despues").
        if (e?.code === 'P2025') {
            res.status(404).json({ error: 'La parada no existe o ya fue eliminada' });
            return;
        }
        res.status(500).json({ error: e?.message || 'Error actualizando la parada' });
    }
});

// ── Reordenamiento de paradas por el chofer ───────────────────────────────────
/** Correccion manual de los horarios del recorrido por el operador de trafico.
 *  Los horarios los pone el chofer desde la app, pero cuando algo sale mal
 *  (se olvido de marcar, ficho tarde, el telefono no sincronizo) el operador
 *  tiene que poder corregirlos a mano — hasta ahora solo se podia mirar.
 *
 *  Se escribe en Route (inicio/fin reales) Y en Trip (returnTime / completedAt),
 *  porque returnTime es lo que levanta el Motor de Costos para las horas del mes.
 *  Queda auditado: quien lo cambio, cuando y que valores tenia antes.
 *
 *  PATCH /api/v1/routes/:id/horarios  { actualStartTime, actualEndTime } (ISO) */
app.patch('/api/v1/routes/:id/horarios', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        if (!Number.isFinite(routeId)) return res.status(400).json({ error: 'ID de ruta inválido' });
        const body = req.body || {};

        const route = await prisma.route.findUnique({
            where: { id: routeId },
            select: { id: true, tripId: true, date: true, status: true, actualStartTime: true, actualEndTime: true }
        });
        if (!route) return res.status(404).json({ error: 'Ruta no encontrada' });

        // Acepta ISO completo o null para limpiar. No usamos sanitizeClientDate:
        // esto lo escribe una persona a proposito, no el reloj de un celular.
        const parse = (v: any, campo: string): Date | null | undefined => {
            if (v === undefined) return undefined;      // no lo mandaron: no tocar
            if (v === null || v === '') return null;    // lo mandaron vacio: limpiar
            const d = new Date(v);
            if (!Number.isFinite(d.getTime())) throw new Error(`${campo} inválido`);
            return d;
        };
        let inicio: Date | null | undefined, fin: Date | null | undefined;
        try {
            inicio = parse(body.actualStartTime, 'Hora de inicio');
            fin = parse(body.actualEndTime, 'Hora de fin');
        } catch (e: any) {
            return res.status(400).json({ error: e.message });
        }
        if (inicio === undefined && fin === undefined) {
            return res.status(400).json({ error: 'No enviaste ningún horario para cambiar' });
        }

        const nuevoInicio = inicio === undefined ? route.actualStartTime : inicio;
        const nuevoFin    = fin    === undefined ? route.actualEndTime   : fin;

        // Cordura: el fin no puede ser anterior al inicio, y una jornada no dura
        // mas de 24h. Si el operador se equivoca de dia, el Motor de Costos
        // sumaria horas imposibles.
        if (nuevoInicio && nuevoFin) {
            const horas = (nuevoFin.getTime() - nuevoInicio.getTime()) / 3600000;
            if (horas <= 0) return res.status(400).json({ error: 'La hora de fin tiene que ser posterior a la de inicio' });
            if (horas > 24) return res.status(400).json({ error: `Esa corrección da ${horas.toFixed(1)} h de viaje. Revisá la fecha.` });
        }

        const antes = {
            actualStartTime: route.actualStartTime?.toISOString() ?? null,
            actualEndTime: route.actualEndTime?.toISOString() ?? null
        };

        const data: any = {};
        if (inicio !== undefined) data.actualStartTime = inicio;
        if (fin !== undefined) data.actualEndTime = fin;
        // El estado sigue a los horarios: si le ponen fin, queda cerrada.
        if (nuevoFin) data.status = 'COMPLETED';
        else if (nuevoInicio) data.status = 'IN_PROGRESS';

        const updated = await prisma.route.update({ where: { id: routeId }, data });

        if (route.tripId) {
            const tripData: any = {};
            if (fin !== undefined) {
                tripData.returnTime = nuevoFin;      // <- lo lee el Motor de Costos
                tripData.completedAt = nuevoFin;
                tripData.status = nuevoFin ? 'COMPLETED' : 'OUT_OF_PLANT';
            }
            if (inicio !== undefined) tripData.startedAt = nuevoInicio;
            if (Object.keys(tripData).length) {
                await prisma.trip.update({ where: { id: route.tripId }, data: tripData })
                    .catch((e: any) => console.warn('[horarios] trip update:', e?.message || e));
            }
        }

        await logAction(req, 'UPDATE', 'Route', routeId, `Horarios ruta ${routeId}`, antes, {
            actualStartTime: updated.actualStartTime?.toISOString() ?? null,
            actualEndTime: updated.actualEndTime?.toISOString() ?? null
        });

        // Es el momento en que un viaje de un dia pasado recibe su ventana:
        // si ya tiene inicio y fin, se cierra solo, con su proveedor segun la
        // ficha. Sin esto habia que repasarlo a mano despues.
        if (route.tripId) {
            await completarViajeCreadoParaFechaPasada(prisma, route.tripId, {
                ficha: (c) => loQueEsElChofer(c, route.date)
            }).catch((e: any) => console.warn('[horarios] completar viaje ' + route.tripId + ':', e?.message || e));
        }
        // Con fin cargado: si las paradas no tienen hora, se les estima adentro
        // de la nueva salida y llegada.
        if (nuevoFin) await completarHorasAlCerrar(prisma, { routeId });
        io.emit('route:updated', { routeId, type: 'horarios_editados' });
        if (route.tripId) io.emit('trip:updated', { tripId: route.tripId });

        res.json({
            routeId,
            tripId: route.tripId,
            actualStartTime: updated.actualStartTime?.toISOString() ?? null,
            actualEndTime: updated.actualEndTime?.toISOString() ?? null
        });
    } catch (e: any) {
        console.error('PATCH /routes/:id/horarios:', e);
        res.status(500).json({ error: e?.message || 'Error actualizando los horarios' });
    }
});

app.post('/api/v1/routes/:id/stops/reorder', async (req, res) => {
    try {
        const routeId = Number(req.params.id);
        const { newOrder, justification, driverName } = req.body as {
            newOrder: { stopId: number; sequence: number }[];
            justification: string;
            driverName?: string;
        };
        if (!Array.isArray(newOrder) || newOrder.length === 0) {
            res.status(400).json({ error: 'newOrder requerido' });
            return;
        }

        // Obtener secuencias actuales para preservar plannedSequence original
        const currentStops = await prisma.stop.findMany({
            where: { routeId },
            select: { id: true, sequence: true, plannedSequence: true }
        });
        const currentMap = new Map(currentStops.map(s => [s.id, s]));

        // Bug fix: antes no se validaba nada del payload. Un cliente malformado podía:
        //  - mover paradas que NO pertenecen a este routeId (cross-route corruption),
        //  - dejar dos paradas con la misma sequence,
        //  - omitir paradas de la ruta (queda gap en la numeración).
        // Validamos pertenencia, unicidad de stopId, unicidad de sequence y cobertura completa.
        const orderedIds = newOrder.map(o => Number(o.stopId)).filter(Number.isFinite);
        if (orderedIds.length !== newOrder.length) {
            res.status(400).json({ error: 'newOrder contiene stopId no numéricos' });
            return;
        }
        if (new Set(orderedIds).size !== orderedIds.length) {
            res.status(400).json({ error: 'newOrder contiene stopIds duplicados' });
            return;
        }
        const validStopIds = new Set(currentStops.map(s => s.id));
        const foreign = orderedIds.filter(id => !validStopIds.has(id));
        if (foreign.length > 0) {
            res.status(400).json({ error: `stopIds no pertenecen a la ruta ${routeId}: ${foreign.join(', ')}` });
            return;
        }
        // BUG FIX: antes se exigia recibir TODAS las paradas de la ruta, pero la
        // app manda solo las que quedan por hacer (ReorderModal filtra PENDING).
        // Resultado: "Reordenar paradas" tiraba 400 apenas el chofer entregaba la
        // primera — o sea, casi siempre. Ahora aceptamos un orden PARCIAL: las
        // paradas que no vienen en newOrder (ya entregadas) se dejan como estan.
        // Las posiciones finales las decide el SERVER, no el cliente: tomamos los
        // lugares que esas mismas paradas ya ocupaban, ordenados, y las repartimos
        // en el orden nuevo. Asi es imposible que dos paradas queden con el mismo
        // numero o que se pise a una ya entregada — que es lo que pasaria si las
        // pendientes tuvieran numeros salteados (3, 5, 7 porque la 4 y la 6 ya se
        // entregaron) y el cliente mandara 3, 4, 5.
        const slots = orderedIds
            .map(id => currentMap.get(id)!.sequence)
            .sort((a, b) => a - b);
        const resolvedOrder = orderedIds.map((stopId, i) => ({ stopId, sequence: slots[i] }));

        // Actualizar secuencias en transacción
        await prisma.$transaction(
            resolvedOrder.map(item =>
                prisma.stop.update({
                    // FIX: where compuesto: además de id, exigimos que pertenezca al routeId
                    // del param. Si por alguna race condition la parada cambió de ruta entre
                    // la validación y el update, Prisma tira P2025 en lugar de pisar otra ruta.
                    where: { id: item.stopId, routeId },
                    data: {
                        sequence: item.sequence,
                        // Guardar secuencia original solo la primera vez que se reordena
                        plannedSequence: currentMap.get(item.stopId)?.plannedSequence
                            ?? currentMap.get(item.stopId)?.sequence
                            ?? item.sequence,
                    }
                })
            )
        );

        // Guardar metadata de reordenamiento en la ruta
        const updatedRoute = await prisma.route.update({
            where: { id: routeId },
            data: {
                reorderReason: String(justification || '').trim() || null,
                reorderedAt: new Date(),
                reorderedByDriver: driverName ? String(driverName).trim() : null,
            },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                vehicle: true,
            }
        });

        // Emitir evento para Torre de Control y chofer
        io.emit('route:updated', {
            routeId,
            type: 'reorder',
            reason: justification,
            driverName: driverName || null,
        });

        res.json({ success: true, route: updatedRoute });
    } catch (e: any) {
        console.error('POST /routes/:id/stops/reorder:', e);
        res.status(500).json({ error: e?.message || 'Error al reordenar' });
    }
});

// ── Posponer una parada: "no pude entregar, vuelvo mas tarde" ────────────────
// Antes el chofer solo tenia dos salidas: entregado o NO ENTREGADO definitivo.
// Si el local estaba cerrado y pensaba pasar de nuevo al final del recorrido,
// no tenia como registrarlo: marcaba "no entregado" (y quedaba como fallida
// aunque despues entregara) o no marcaba nada (y la parada quedaba trabada).
//
// POST /api/v1/stops/:id/retry-later
//   { reason, note?, afterStopId?, at? }
//   afterStopId = la parada despues de la cual quiere reintentarla. Si no viene,
//   se manda al final del recorrido (siempre antes del retorno a base).
//   at = hora real del intento fallido (la manda el celular, sobrevive al offline).
app.post('/api/v1/stops/:id/retry-later', async (req, res) => {
    try {
        const stopId = Number(req.params.id);
        if (!Number.isFinite(stopId)) return res.status(400).json({ error: 'ID de parada inválido' });
        const { reason, note, afterStopId, at } = req.body || {};

        const stop = await prisma.stop.findUnique({
            where: { id: stopId },
            select: { id: true, routeId: true, sequence: true, status: true, retryCount: true, retryLog: true, isReturnToBase: true }
        });
        if (!stop) return res.status(404).json({ error: 'La parada no existe o ya fue eliminada' });
        if (stop.isReturnToBase) {
            return res.status(400).json({ error: 'La vuelta al depósito no se puede posponer' });
        }
        const st = String(stop.status || '').toUpperCase();
        if (st === 'COMPLETED') {
            return res.status(409).json({ error: 'Esa parada ya figura entregada' });
        }

        const all = await prisma.stop.findMany({
            where: { routeId: stop.routeId },
            orderBy: { sequence: 'asc' },
            select: { id: true, sequence: true, isReturnToBase: true }
        });

        // Destino: justo despues de afterStopId, o al final del recorrido. En los
        // dos casos NUNCA despues del retorno a base — si no, el viaje se cerraria
        // antes de que el chofer pase de nuevo.
        const base = all.find((s) => s.isReturnToBase);
        const others = all.filter((s) => s.id !== stopId && !s.isReturnToBase);
        let destIndex: number;
        if (afterStopId != null) {
            const idx = others.findIndex((s) => s.id === Number(afterStopId));
            if (idx < 0) return res.status(400).json({ error: 'La parada de referencia no pertenece a este recorrido' });
            destIndex = idx + 1;
        } else {
            destIndex = others.length; // al final, antes de la base
        }
        const nuevoOrden = [...others];
        nuevoOrden.splice(destIndex, 0, { id: stopId, sequence: stop.sequence, isReturnToBase: false });
        if (base) nuevoOrden.push(base);

        const intento = {
            at: sanitizeClientDate(at, null)?.toISOString() ?? new Date().toISOString(),
            reason: reason ? String(reason) : 'sin_motivo',
            note: note ? String(note).slice(0, 500) : null
        };
        const logPrevio = Array.isArray(stop.retryLog) ? (stop.retryLog as any[]) : [];

        await prisma.$transaction([
            ...nuevoOrden.map((s, i) =>
                prisma.stop.update({ where: { id: s.id, routeId: stop.routeId }, data: { sequence: i + 1 } })
            ),
            prisma.stop.update({
                where: { id: stopId },
                data: {
                    status: 'RETRY',
                    // Se limpia el arribo: el chofer va a volver a llegar.
                    actualArrival: null,
                    retryCount: (stop.retryCount || 0) + 1,
                    retryLog: [...logPrevio, intento].slice(-10) as any
                }
            })
        ]);

        const updated = await prisma.stop.findUnique({
            where: { id: stopId },
            include: { client: { select: { name: true } } }
        });
        const route = await prisma.route.findUnique({ where: { id: stop.routeId }, select: { driverId: true } });
        io.emit('stop:updated', { stop: updated });
        io.emit('route:updated', { routeId: stop.routeId, type: 'stop_postponed' });
        if (route?.driverId) io.to(`driver:${route.driverId}`).emit('route:updated', { routeId: stop.routeId, type: 'stop_postponed' });

        res.json(updated);
    } catch (e: any) {
        console.error('POST /stops/:id/retry-later:', e);
        if (e?.code === 'P2025') return res.status(404).json({ error: 'La parada no existe o ya fue eliminada' });
        res.status(500).json({ error: e?.message || 'Error posponiendo la parada' });
    }
});
app.get('/api/v1/trips', async (req, res) => {
    const { contractType, status, driver, month, year } = req.query;
    const where: any = {};
    if (contractType && contractType !== 'ALL') where.contractType = String(contractType);
    if (status && status !== 'ALL') where.status = String(status);
    if (driver && driver !== 'ALL') where.driver = String(driver);
    const monthMap: Record<string, number> = {
        enero: 0,
        febrero: 1,
        marzo: 2,
        abril: 3,
        mayo: 4,
        junio: 5,
        julio: 6,
        agosto: 7,
        septiembre: 8,
        octubre: 9,
        noviembre: 10,
        diciembre: 11
    };
    const monthKey = month ? String(month).toLowerCase() : '';
    const monthIdx = monthKey ? monthMap[monthKey] : undefined;
    const yearNum = year ? Number(year) : undefined;
    // ?id=10063: un viaje por su numero, sea del mes que sea (el buscador de
    // la planilla lo pide cuando el viaje no esta entre los cargados).
    const idNum = Number(req.query.id);
    if (Number.isInteger(idNum) && idNum > 0) where.id = idNum;

    // Bug fix: antes el filtro mes/año se aplicaba en memoria DESPUÉS de take: 2000.
    // Con más de 2000 viajes en la base, los meses viejos quedaban fuera del slice
    // y devolvían VACIO. Ahora aplicamos el rango directo al `where` de Prisma.
    if (!where.id && (monthIdx !== undefined || yearNum)) {
        const yForRange = yearNum || new Date().getFullYear();
        if (monthIdx !== undefined) {
            // Mes específico (con año explícito o asumiendo año actual)
            where.date = {
                gte: new Date(yForRange, monthIdx, 1, 0, 0, 0, 0),
                lte: new Date(yForRange, monthIdx + 1, 0, 23, 59, 59, 999)
            };
        } else if (yearNum) {
            // Solo año, sin mes
            where.date = {
                gte: new Date(yearNum, 0, 1, 0, 0, 0, 0),
                lte: new Date(yearNum, 11, 31, 23, 59, 59, 999)
            };
        }
    }

    const trips = await prisma.trip.findMany({
        where,
        include: { stops: { orderBy: { sequence: 'asc' } } },
        orderBy: { date: 'desc' },
        take: 2000
    });
    // Ya filtrado en la query, mantenemos `filteredTrips` para no romper el resto del handler.
    const filteredTrips = trips;

    let minD: Date | null = null;
    let maxD: Date | null = null;
    for (const t of filteredTrips) {
        const tripDate = new Date(t.date);
        if (Number.isNaN(tripDate.getTime())) continue;
        const start = new Date(tripDate);
        start.setHours(0, 0, 0, 0);
        const end = new Date(tripDate);
        end.setHours(23, 59, 59, 999);
        if (!minD || start < minD) minD = start;
        if (!maxD || end > maxD) maxD = end;
    }
    const tripIds = (filteredTrips as any[]).map((t) => t.id).filter((id: number) => Number.isFinite(id));
    const routesLinkedToTrips =
        tripIds.length > 0
            ? await prisma.route.findMany({
                  where: { tripId: { in: tripIds } },
                  include: { driver: true, stops: { orderBy: { sequence: 'asc' } } }
              })
            : [];
    const routeByTripId = new Map<number, (typeof routesLinkedToTrips)[0]>();
    for (const r of routesLinkedToTrips) {
        if (r.tripId != null) routeByTripId.set(r.tripId, r);
    }
    // Si un viaje tiene Route con Stops (flujo operador actual) pero no tiene TripStops,
    // exponemos esas paradas en `t.stops` para que Reportes pueda contar entregas reales.
    for (const t of filteredTrips as any[]) {
        const r = routeByTripId.get(t.id);
        if (r?.stops?.length && (!t.stops || t.stops.length === 0)) {
            t.stops = r.stops.map((s: any) => ({
                id: s.id,
                clientId: s.clientId,
                sequence: s.sequence,
                status: s.status || 'PENDING',
                actualArrival: s.actualArrival,
                actualDeparture: s.actualDeparture,
                name: null
            }));
        }
    }

    if (minD && maxD) {
        const routesInRange = await prisma.route.findMany({
            where: { date: { gte: minD, lte: maxD } },
            include: { driver: true },
            orderBy: { id: 'desc' }
        });
        for (const t of filteredTrips as any[]) {
            const linked = routeByTripId.get(t.id);
            if (linked) {
                t.routeExecutionId = linked.id;
                t.routeActualStart = linked.actualStartTime;
                t.routeActualEnd = linked.actualEndTime;
                t.routeExecutionStatus = linked.status;
                continue;
            }
            const tripDate = new Date(t.date);
            if (Number.isNaN(tripDate.getTime())) continue;
            const ymd = localYmdArgentina(tripDate);
            const match = routesInRange.find((r) => {
                if (!r.driver?.fullName) return false;
                if (localYmdArgentina(new Date(r.date)) !== ymd) return false;
                return driverNamesMatchForRoute(t.driver, r.driver.fullName);
            });
            if (match) {
                t.routeExecutionId = match.id;
                t.routeActualStart = match.actualStartTime;
                t.routeActualEnd = match.actualEndTime;
                t.routeExecutionStatus = match.status;
            }
        }
    } else {
        for (const t of filteredTrips as any[]) {
            const linked = routeByTripId.get(t.id);
            if (linked) {
                t.routeExecutionId = linked.id;
                t.routeActualStart = linked.actualStartTime;
                t.routeActualEnd = linked.actualEndTime;
                t.routeExecutionStatus = linked.status;
            }
        }
    }

    res.json(filteredTrips);
});

/**
 * Subzona de cada reparto, como las agrupa el Excel GASTOS TRAFICO.
 * No se muestra en ninguna pantalla: se guarda con el viaje para los reportes.
 * Solo el nombre exacto del reparto: "SAM 2 VIERNES R12" es otro servicio y
 * no entra hasta que se diga lo contrario.
 */
const SUBZONA_POR_REPARTO: Record<string, string> = {
    R12: 'Zona 4',
    R13: 'Zona 17',
    R16: 'Zona 8',
    R17: 'Zona 14'
};

function subzonaPorReparto(reparto: any): string | null {
    return SUBZONA_POR_REPARTO[String(reparto || '').trim().toUpperCase()] || null;
}

/** Lomas de Zamora no se agrupa por numero de zona sino por quien hace el
 *  viaje: los jardines que cubre la flota propia van juntos y los que cubre un
 *  tercero van aparte. */
const SUBZONA_LOMAS_PROPIO = 'JARDINES PROPIOS';
const SUBZONA_LOMAS_TERCERIZADO = 'JARDINES TERCERIZADOS';

/** La localidad del viaje vive en el campo "zone" (el "locality" esta casi
 *  siempre vacio), asi que se consulta ese primero. */
function esLomas(localidad: any): boolean {
    return String(localidad || '').trim().toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').includes('LOMAS');
}

/** La subzona que le corresponde a un viaje. Manda la tabla por reparto; si el
 *  reparto no esta en la tabla y el viaje es de Lomas, se agrupa por contrato. */
function subzonaDelViaje(reparto: any, localidad: any, contrato: any): string | null {
    const porReparto = subzonaPorReparto(reparto);
    if (porReparto) return porReparto;
    if (!esLomas(localidad)) return null;
    const c = String(contrato || '').trim().toUpperCase();
    if (c === 'PROPIO') return SUBZONA_LOMAS_PROPIO;
    if (c === 'TERCERIZADO') return SUBZONA_LOMAS_TERCERIZADO;
    return null;   // sin contrato no se puede decidir
}

/**
 * Reglas por reparto y por mes: quien lo hace, si es propio o tercerizado, con
 * que proveedor y a que tarifa. Se cargan desde la pantalla "Reglas por
 * reparto" y viven en AppSettings, porque cambian mes a mes.
 *
 * Forma: { "2026-09": { "R1": { tipo, chofer, proveedor, tarifa } }, ... }
 */

/** Mes de una fecha en formato "YYYY-MM", en hora de Buenos Aires. */
function mesDeLaFecha(fecha: any): string {
    const f = fecha ? new Date(fecha) : new Date();
    if (isNaN(f.getTime())) return buenosAiresYmd().slice(0, 7);
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit'
    }).format(f).slice(0, 7);
}

/** Nombres iguales aunque esten escritos distinto: sin acentos, sin mayusculas
 *  y sin importar el orden. "DAROSA DANIEL" = "Daniel Darosa ". */
function mismoNombrePersona(a: any, b: any): boolean {
    const partes = (v: any) => String(v || '').toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .split(/[^A-Z0-9]+/).filter((x) => x.length > 2);
    const pa = partes(a), pb = partes(b);
    if (!pa.length || !pb.length) return false;
    // Identicos (aunque esten en otro orden o escritos con otros acentos)
    if (pa.length === pb.length && [...pa].sort().join(' ') === [...pb].sort().join(' ')) return true;
    const comunes = pa.filter((x) => pb.includes(x)).length;
    // Con una sola palabra cargada ("Josue") alcanza con que aparezca
    if (pa.length === 1 || pb.length === 1) return comunes >= 1;
    // Si no, tienen que coincidir nombre Y apellido: compartir solo el apellido
    // mezclaria a Javier Gareis con Martin Gareis.
    return comunes >= 2;
}



// "Reglas por reparto" se borro entero. El reparto no decide si un viaje es
// propio o tercerizado, ni con que proveedor, ni a que tarifa: eso lo dice la
// ficha del chofer y la tabla de Tarifas. Lo ultimo que quedaba era el aviso
// del chofer habitual, y tampoco se usa mas.

/** Para los choferes que no tienen reparto propio. Se usa solo cuando el
 *  reparto del viaje no tiene regla. */
/** La tarifa que cobra un proveedor en el mes, sacada de los repartos que
 *  ya tiene asignados. Sirve para los viajes cuyo reparto no tiene tarifa
 *  propia: la tarifa la pone el proveedor, no el reparto. */
const CLAVE_TARIFAS = 'tarifas_proveedor';

/** La tabla completa: { "2026-09": { "JAVIER GAREIS": 290000 }, ... } */
async function tablaDeTarifas(): Promise<Record<string, Record<string, number>>> {
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: CLAVE_TARIFAS } });
        return fila ? (JSON.parse(fila.value) || {}) : {};
    } catch (_) {
        return {};
    }
}

/** La tarifa cargada a mano para ese proveedor EN ESE MES.
 *
 *  Antes, si el mes no tenia nada, se usaba el ultimo mes anterior que si:
 *  la tarifa se arrastraba sola. Eso hacia que un mes sin cargar pareciera
 *  cargado y que los viajes salieran al precio viejo sin que nadie lo
 *  decidiera. Ahora el mes que no tiene tarifa no tiene tarifa, y el viaje
 *  queda en cero hasta que alguien la cargue. En el panel hay un boton para
 *  traer las del mes anterior de una vez, pero hay que apretarlo y guardar. */
function buscarEnLaTablaDeTarifas(
    tabla: Record<string, Record<string, number>>,
    proveedor: any,
    fecha: any
): { valor: number; mes: string } | null {
    const buscado = String(proveedor || '').trim();
    if (!buscado) return null;
    const mes = mesDeLaFecha(fecha);
    for (const [nombre, valor] of Object.entries(tabla[mes] || {})) {
        if (Number(valor) > 0 && mismoNombrePersona(nombre, buscado)) {
            return { valor: Number(valor), mes };
        }
    }
    return null;
}

/** La misma busqueda, leyendo la tabla de la base. Para un viaje suelto. */
async function tarifaDeLaTabla(proveedor: any, fecha: any): Promise<{ valor: number; mes: string } | null> {
    if (!String(proveedor || '').trim()) return null;
    return buscarEnLaTablaDeTarifas(await tablaDeTarifas(), proveedor, fecha);
}

/** La tarifa de un viaje tercerizado: la que tiene cargada SU PROVEEDOR en la
 *  tabla de Tarifas, para el mes del viaje. Unica fuente.
 *  Si el proveedor no tiene tarifa cargada, el viaje queda sin valor y se
 *  informa: es mejor que quede en cero y se vea, a ponerle el precio de otro. */
async function tarifaDelViaje(proveedor: any, fecha: any): Promise<{ valor: number; segun: string } | null> {
    const deLaTabla = await tarifaDeLaTabla(proveedor, fecha);
    return deLaTabla ? { valor: deLaTabla.valor, segun: 'proveedor' } : null;
}

/** El viaje cobra aparte de la tarifa del dia: la casilla "Paga aparte", o
 *  (como se hacia antes de la casilla) "paga aparte" escrito en las notas. */
function viajePagaAparte(t: any): boolean {
    return t?.pagaAparte === true || /PAGA\s+(APARTE|TAMBIEN)|SE\s+PAGA\s+APARTE/i.test(
        String(t?.observations || '') + ' ' + String(t?.notes || ''));
}

/** Pone bien la plata de los viajes tercerizados de UN chofer en UN dia.
 *
 *  La tarifa del tercerizado es por dia: el primer viaje del dia la cobra y
 *  los demas van en $0, salvo los que tienen "Paga aparte". Se llama cada vez
 *  que se crea, se edita o se borra un viaje, para ese chofer y ese dia:
 *   - si se borra el viaje que tenia la tarifa, la pasa al que queda (antes
 *     quedaba en $0 y la tarifa del dia se perdia);
 *   - si se tilda "Paga aparte" en uno que estaba en $0, le pone la tarifa;
 *   - si se destilda, y no es el primero del dia, vuelve a $0.
 *  Un valor escrito a mano en el primero o en uno que paga aparte se respeta.
 *  Devuelve los cambios hechos: [{ id, antes, despues }]. */
async function recalcularTarifaDelDia(
    req: any, chofer: any, fecha: any,
    opciones: { aplicar?: boolean; pagaAparte?: Map<number, boolean> } = {}
): Promise<{ id: number; antes: number; despues: number }[]> {
    const aplicar = opciones.aplicar !== false;
    const nombre = String(chofer || '').trim().toUpperCase();
    if (!nombre || !fecha) return [];
    const f = new Date(fecha);
    if (isNaN(f.getTime())) return [];
    const ZONA = 'America/Argentina/Buenos_Aires';
    const diaDe = (d: any) => new Date(d).toLocaleDateString('en-CA', { timeZone: ZONA });
    const dia = diaDe(f);
    const viajes = (await prisma.trip.findMany({
        where: {
            date: { gte: new Date(f.getTime() - 36 * 3600000), lte: new Date(f.getTime() + 36 * 3600000) },
            contractType: { equals: 'Tercerizado', mode: 'insensitive' }
        },
        select: {
            id: true, date: true, driver: true, provider: true, value: true, exitTime: true,
            observations: true, notes: true, pagaAparte: true,
            linkedRoute: { select: { actualStartTime: true } }
        }
    }) as any[]).filter((t) => String(t.driver || '').trim().toUpperCase() === nombre && diaDe(t.date) === dia);
    if (!viajes.length) return [];
    // Para simular: la casilla como quedaria
    for (const t of viajes) if (opciones.pagaAparte?.has(t.id)) t.pagaAparte = opciones.pagaAparte.get(t.id);

    const arranqueDe = (t: any) => {
        const v = t.linkedRoute?.actualStartTime || t.exitTime;
        const n = v ? new Date(v).getTime() : NaN;
        return Number.isFinite(n) ? n : Infinity;
    };
    const delDia = viajes.filter((t) => !viajePagaAparte(t))
        .sort((a, b) => arranqueDe(a) - arranqueDe(b) || a.id - b.id);
    const primero = delDia[0]?.id;

    const cambios: { id: number; antes: number; despues: number }[] = [];
    for (const t of viajes) {
        const antes = Number(t.value) || 0;
        let despues = antes;
        if (t.id === primero || viajePagaAparte(t)) {
            if (antes <= 0) {
                const tar = await tarifaDeLaTabla(t.provider, t.date);
                if (tar) despues = tar.valor;
            }
        } else {
            despues = 0;
        }
        if (despues !== antes) {
            if (aplicar) await prisma.trip.update({ where: { id: t.id }, data: { value: despues } });
            cambios.push({ id: t.id, antes, despues });
        }
    }
    if (cambios.length && aplicar) {
        io.emit('trip:updated', { tripIds: cambios.map((c) => c.id) });
        logAction(req, 'UPDATE', 'trip', 0, `tarifa del dia de ${nombre} (${dia})`, null, { chofer: nombre, dia, cambios })
            .catch((e: any) => console.error('logAction tarifa del dia:', e?.message || e));
    }
    return cambios;
}

/** recalcularTarifaDelDia para varios viajes (antes y despues de un cambio),
 *  sin repetir el mismo chofer y dia. Nunca rompe el pedido que la llama. */
async function recalcularTarifasDe(req: any, viajes: any[]) {
    const vistos = new Set<string>();
    for (const t of viajes) {
        if (!t || String(t.contractType || '').trim().toLowerCase() !== 'tercerizado') continue;
        const k = String(t.driver || '').trim().toUpperCase() + '|' + new Date(t.date).toISOString().slice(0, 10);
        if (vistos.has(k)) continue;
        vistos.add(k);
        try { await recalcularTarifaDelDia(req, t.driver, t.date); }
        catch (e: any) { console.error('recalcularTarifaDelDia:', e?.message || e); }
    }
}

/** Arreglo de datos: tilda o destilda "Paga aparte" en algunos viajes y
 *  recalcula la tarifa del dia de los choferes y dias pedidos.
 *  POST /api/admin/tarifa-del-dia
 *       { key, pagaAparte?: { "10136": true }, dias: [{ chofer, fecha: "2026-11-16" }], dryRun? } */
app.post('/api/admin/tarifa-del-dia', async (req: any, res: any) => {
    const { key, dias, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    if (!Array.isArray(dias) || !dias.length) return res.status(400).json({ error: 'Falta "dias": [{ chofer, fecha }]' });
    try {
        const marcas = new Map<number, boolean>();
        for (const [id, v] of Object.entries(req.body?.pagaAparte || {})) {
            if (Number.isFinite(Number(id))) marcas.set(Number(id), v === true);
        }
        const antes: any[] = [];
        if (marcas.size) {
            const viajes = await prisma.trip.findMany({ where: { id: { in: [...marcas.keys()] } }, select: { id: true, pagaAparte: true, driver: true, date: true } });
            for (const t of viajes) antes.push({ id: t.id, pagaAparte: t.pagaAparte, chofer: t.driver, fecha: t.date });
            if (!dryRun) {
                for (const [id, v] of marcas) await prisma.trip.update({ where: { id }, data: { pagaAparte: v } });
                await logAction(req, 'UPDATE', 'trip', 0, `"Paga aparte" en ${marcas.size} viaje(s)`, antes, Object.fromEntries(marcas));
            }
        }
        const resultado: any[] = [];
        for (const d of dias) {
            const fecha = new Date(String(d?.fecha || '') + 'T15:00:00.000Z');
            const cambios = await recalcularTarifaDelDia(req, d?.chofer, fecha, { aplicar: !dryRun, pagaAparte: dryRun ? marcas : undefined });
            resultado.push({ chofer: d?.chofer, fecha: d?.fecha, cambios });
        }
        res.json({ dryRun: !!dryRun, pagaAparte: antes, dias: resultado.filter((r) => r.cambios.length), sinCambios: resultado.filter((r) => !r.cambios.length).length });
    } catch (e: any) {
        console.error('tarifa-del-dia:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Crea viajes, o corrige la plata y el estado de viajes que ya existen, con
 *  la clave de admin. Sirve para cargar lo que Tesoreria pago y no estaba en el
 *  sistema (un evento, una reposicion). Los campos estan acotados. Despues
 *  recalcula la tarifa del dia de cada chofer tocado.
 *  POST /api/admin/viajes-guardar
 *       { key, crear?: [{ date, driver, provider, contractType, reparto, businessUnit, zone, value, pagaAparte, observations, ... }],
 *         editar?: [{ id, value?, pagaAparte?, observations?, status? }], dryRun? } */
app.post('/api/admin/viajes-guardar', async (req: any, res: any) => {
    const { key, dryRun } = req.body || {};
    if (key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const crear: any[] = Array.isArray(req.body?.crear) ? req.body.crear : [];
    const editar: any[] = Array.isArray(req.body?.editar) ? req.body.editar : [];
    if (!crear.length && !editar.length) return res.status(400).json({ error: 'Falta "crear" o "editar"' });
    const PARA_CREAR = ['date', 'driver', 'provider', 'contractType', 'reparto', 'tripType', 'businessUnit', 'zone', 'locality',
        'value', 'pagaAparte', 'observations', 'notes', 'isManual', 'status', 'auxiliar', 'auxiliar2', 'auxiliar3',
        'exitTime', 'returnTime', 'rutas', 'vehicle', 'justificacion'];
    const PARA_EDITAR = ['value', 'pagaAparte', 'observations', 'notes', 'status', 'contractType', 'provider', 'driver', 'rutas', 'businessUnit'];
    const tomar = (o: any, campos: string[]) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => campos.includes(k)));
    try {
        const plan: any[] = [];
        for (const c of crear) {
            const datos: any = tomar(c, PARA_CREAR);
            if (!datos.date || isNaN(new Date(datos.date).getTime()) || !String(datos.driver || '').trim()) {
                return res.status(400).json({ error: 'Cada viaje a crear necesita date y driver', viaje: c });
            }
            datos.date = new Date(datos.date);
            datos.subzona = subzonaDelViaje(datos.reparto, datos.zone || datos.locality, datos.contractType);
            plan.push({ crear: datos });
        }
        for (const e of editar) {
            const id = Number(e?.id);
            const antes = Number.isFinite(id) ? await prisma.trip.findUnique({ where: { id } }) : null;
            if (!antes) return res.status(404).json({ error: `No existe el viaje ${e?.id}` });
            const despues: any = tomar(e, PARA_EDITAR);
            // Cambiar el contrato tambien mueve la subzona (igual que al editar desde la web)
            if ('contractType' in despues) {
                despues.subzona = subzonaDelViaje(antes.reparto, antes.zone || antes.locality, despues.contractType);
            }
            plan.push({ editar: id, antes: tomar(antes, [...PARA_EDITAR, 'subzona']), despues, viaje: antes });
        }
        if (dryRun) return res.json({ dryRun: true, plan: plan.map(({ viaje, ...p }) => p) });

        const tocados: any[] = [];
        const hechos: any[] = [];
        for (const p of plan) {
            if (p.crear) {
                const t = await prisma.trip.create({ data: p.crear });
                hechos.push({ creado: t.id, driver: t.driver, date: t.date, value: Number(t.value) });
                tocados.push(t);
                await logAction(req, 'CREATE', 'trip', t.id, t.driver || String(t.id), null, t);
            } else {
                const t = await prisma.trip.update({ where: { id: p.editar }, data: p.despues });
                hechos.push({ editado: t.id, antes: p.antes, despues: p.despues });
                tocados.push(p.viaje, t);
                await logAction(req, 'UPDATE', 'trip', t.id, t.driver || String(t.id), p.viaje, t);
            }
        }
        await recalcularTarifasDe(req, tocados);
        const ids = hechos.map((h) => h.creado || h.editado);
        const finales = await prisma.trip.findMany({ where: { id: { in: ids } }, select: { id: true, value: true, pagaAparte: true } });
        io.emit('trip:updated', { tripIds: ids });
        res.json({ hechos, valoresFinales: finales.map((f) => ({ id: f.id, value: Number(f.value), pagaAparte: f.pagaAparte })) });
    } catch (e: any) {
        console.error('viajes-guardar:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Aplica las tarifas a los viajes tercerizados ya cargados de esos meses.
 *  pisar = true normaliza tambien los que tengan otro valor. */
async function aplicarTarifasAViajes(meses: string[], pisar: boolean, aplicar: boolean) {
    const cambios: any[] = [];
    const sinTarifa = new Map<string, number>();

    // La tabla de tarifas vive en appSettings. Antes se preguntaba a la base
    // por CADA viaje: con un par de cientos de viajes tercerizados eran miles
    // de consultas, y el modulo las hace dos veces (primero el previo, despues
    // el guardado). Se lee una sola vez.
    const tabla = await tablaDeTarifas();
    const tarifaDe = (proveedor: any, fecha: any) => {
        const deLaTabla = buscarEnLaTablaDeTarifas(tabla, proveedor, fecha);
        return deLaTabla ? { valor: deLaTabla.valor, segun: 'proveedor' } : null;
    };

    for (const mes of meses) {
        if (!/^\d{4}-\d{2}$/.test(mes)) continue;
        const [anio, m] = mes.split('-').map(Number);
        const viajes = await prisma.trip.findMany({
            where: {
                date: { gte: new Date(Date.UTC(anio, m - 1, 1)), lte: new Date(Date.UTC(anio, m, 0, 23, 59, 59)) },
                contractType: { equals: 'Tercerizado', mode: 'insensitive' }
            },
            select: {
                id: true, date: true, reparto: true, driver: true, provider: true, value: true,
                exitTime: true, observations: true, notes: true, pagaAparte: true,
                linkedRoute: { select: { actualStartTime: true } }
            }
        });

        // La tarifa del tercerizado se paga POR DIA TRABAJADO, no por viaje: si
        // el mismo chofer hace dos o mas viajes en el dia, cobra el primero.
        // Sin esto, cada vez que alguien guarda la tabla de tarifas desde el
        // panel se le volvia a poner la tarifa al segundo viaje del dia.
        //
        // La excepcion la deja el operador por escrito en el viaje: si en las
        // observaciones o las notas dice "paga aparte", "se paga aparte" o
        // "paga tambien", ese viaje cobra igual.
        const diaDe = (t: any) => new Date(t.date).toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' });
        const arranqueDe = (t: any) => {
            const v = t.linkedRoute?.actualStartTime || t.exitTime;
            const n = v ? new Date(v).getTime() : NaN;
            return Number.isFinite(n) ? n : Infinity;   // sin hora, al final del dia
        };
        const loAclaroElOperador = (t: any) => viajePagaAparte(t);

        // El primero del dia se elige entre los que NO pagan aparte: un evento
        // tildado "paga aparte" a la madrugada no le saca la tarifa al recorrido.
        const primeroDelDia = new Set<number>();
        const porDiaYChofer = new Map<string, any[]>();
        for (const t of viajes as any[]) {
            if (loAclaroElOperador(t)) continue;
            const chofer = String(t.driver || '').trim().toUpperCase();
            if (!chofer) { primeroDelDia.add(t.id); continue; }   // sin chofer no se puede agrupar
            const k = diaDe(t) + '|' + chofer;
            if (!porDiaYChofer.has(k)) porDiaYChofer.set(k, []);
            porDiaYChofer.get(k)!.push(t);
        }
        for (const lista of porDiaYChofer.values()) {
            lista.sort((a, b) => arranqueDe(a) - arranqueDe(b) || a.id - b.id);
            primeroDelDia.add(lista[0].id);
        }

        for (const t of viajes as any[]) {
            if (!pisar && Number(t.value) > 0) continue;
            // El que paga aparte con un valor escrito (un evento, una reposicion)
            // se cobra a ese valor: no se lo pisa con la tarifa del proveedor.
            if (loAclaroElOperador(t) && Number(t.value) > 0) continue;
            if (!primeroDelDia.has(t.id) && !loAclaroElOperador(t)) {
                // No es el primer viaje del dia de ese chofer: la tarifa del dia
                // ya se cobra en el primero.
                if (Number(t.value) > 0) {
                    cambios.push({
                        tripId: t.id, mes, fecha: new Date(t.date).toISOString().slice(0, 10),
                        reparto: t.reparto, chofer: t.driver, proveedor: t.provider,
                        antes: Number(t.value) || 0, despues: 0,
                        segun: 'no es el primer viaje del dia de ese chofer'
                    });
                    if (aplicar) await prisma.trip.update({ where: { id: t.id }, data: { value: 0 } });
                }
                continue;
            }
            const tar = tarifaDe(t.provider, t.date);
            if (!tar) {
                const k = String(t.provider || '(sin proveedor)');
                sinTarifa.set(k, (sinTarifa.get(k) || 0) + 1);
                continue;
            }
            if (tar.valor === Number(t.value)) continue;
            cambios.push({
                tripId: t.id, mes, fecha: new Date(t.date).toISOString().slice(0, 10),
                reparto: t.reparto, chofer: t.driver, proveedor: t.provider,
                antes: Number(t.value) || 0, despues: tar.valor, segun: tar.segun
            });
            if (aplicar) await prisma.trip.update({ where: { id: t.id }, data: { value: tar.valor } });
        }
    }
    return { cambios, sinTarifa: [...sinTarifa.entries()].map(([proveedor, viajes]) => ({ proveedor, viajes })) };
}

/** La tarifa de un proveedor en ese mes. Sale de la tabla de Tarifas y de
 *  ningun otro lado: antes se deducia de los repartos que el proveedor hacia,
 *  y eso era volver a dejar que el reparto pusiera el precio. */
async function tarifaDelProveedor(proveedor: any, fecha: any): Promise<number | null> {
    if (!String(proveedor || '').trim()) return null;
    return (await tarifaDeLaTabla(proveedor, fecha))?.valor ?? null;
}



/** -- QUIEN DECIDE QUE --------------------------------------------------
 *  Propio o tercerizado lo decide EL CHOFER, por su ficha de personal.
 *  El proveedor sale de esa misma ficha. Y la tarifa la pone el proveedor,
 *  desde la tabla de Tarifas. El reparto no decide nada de esto: lo puede
 *  cubrir cualquiera, y lo que se paga depende de quien lo hizo.
 *  Lo unico que queda del reparto es el aviso de "chofer habitual". */
type FichaDeChofer = { nombre: string; contrato: string | null; proveedor: string | null };
let _fichas: { leidas: number; lista: FichaDeChofer[] } | null = null;

async function fichasDeChoferes(): Promise<FichaDeChofer[]> {
    // Cache corto: cargar 31 viajes no puede ir a buscar las fichas 31 veces,
    // pero si el operador acaba de corregir una ficha tiene que verla casi en
    // el momento.
    if (_fichas && Date.now() - _fichas.leidas < 15000) return _fichas.lista;
    const [gente, proveedores] = await Promise.all([
        prisma.user.findMany({
            where: { active: { not: false } },
            select: { username: true, fullName: true, contractType: true, providerId: true }
        }),
        prisma.provider.findMany({ select: { id: true, name: true } })
    ]);
    const nombreProv = new Map(proveedores.map((p) => [p.id, p.name]));
    const lista: FichaDeChofer[] = gente
        .filter((u: any) => !esCuentaDePrueba(u.username) && !esCuentaDePrueba(u.fullName))
        .map((u: any) => ({
            nombre: String(u.fullName || u.username || '').trim(),
            contrato: u.contractType ? String(u.contractType).trim().toUpperCase() : null,
            proveedor: u.providerId ? (nombreProv.get(u.providerId) || null) : null
        }))
        .filter((f: FichaDeChofer) => !!f.nombre);
    _fichas = { leidas: Date.now(), lista };
    return lista;
}

async function fichaDelChofer(chofer: any): Promise<FichaDeChofer | null> {
    const n = String(chofer || '').trim();
    if (!n) return null;
    // Casi todos los choferes tienen DOS fichas: la del catalogo (CHOFER), que
    // es la que tiene cargado el contrato, y la de la cuenta del celular
    // (DRIVER), que suele estar vacia. Devolver la primera que aparezca era
    // una moneda al aire: si salia la del celular, el viaje quedaba sin
    // contrato. Gana siempre la mas completa.
    let mejor: FichaDeChofer | null = null;
    const puntaje = (f: FichaDeChofer) => (f.contrato ? 2 : 0) + (f.proveedor ? 1 : 0);
    for (const f of await fichasDeChoferes()) {
        if (!mismoNombrePersona(f.nombre, n)) continue;
        if (!mejor || puntaje(f) > puntaje(mejor)) mejor = f;
    }
    return mejor;
}

/** Lo que es el chofer: su ficha de personal, y nada mas.
 *
 *  Antes habia un respaldo en "Choferes sueltos", dentro de Reglas por reparto.
 *  Ese modulo se borro entero: el reparto no decide nada, y el respaldo ya no
 *  cubria a nadie porque todos los choferes tienen ficha. Si alguno no la
 *  tiene, el viaje queda sin contrato y el panel de Choferes y tarifas lo marca
 *  en ambar, que es donde corresponde arreglarlo. */
async function loQueEsElChofer(
    chofer: any,
    _fecha?: any
): Promise<{ tipo: string; proveedor: string | null; segun: string } | null> {
    const f = await fichaDelChofer(chofer);
    if (f && (f.contrato === 'PROPIO' || f.contrato === 'TERCERIZADO')) {
        return {
            tipo: f.contrato === 'PROPIO' ? 'Propio' : 'Tercerizado',
            proveedor: f.contrato === 'PROPIO' ? null : f.proveedor,
            segun: 'ficha'
        };
    }
    return null;
}

// La tabla fija de "contrato habitual de cada reparto" se saco a proposito:
// el reparto ya no decide si un viaje es propio o tercerizado. Lo decide el
// chofer que lo hizo, por su ficha de personal.

/** Busca un viaje ya cargado que sea el mismo: mismo dia, mismo reparto,
 *  mismo chofer y misma vuelta. Es la combinacion que no puede repetirse: la
 *  segunda vuelta del mismo reparto lleva vuelta 2, asi que no choca.
 *  Devuelve el viaje que ya estaba, o null. */
async function viajeYaCargado(datos: any): Promise<any | null> {
    if (!datos?.date) return null;
    const dia = new Date(datos.date);
    if (isNaN(dia.getTime())) return null;

    const norm = (v: any) => String(v || '').trim().toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const reparto = norm(datos.reparto);
    const chofer = norm(datos.driver);
    // Sin reparto ni chofer no hay con que comparar: se deja pasar.
    if (!reparto && !chofer) return null;
    const vuelta = Number(datos.vuelta) || 1;

    const { start, end } = utcDayRange(dia.toISOString().slice(0, 10));
    const delDia = await prisma.trip.findMany({
        where: { date: { gte: start, lte: end } },
        select: { id: true, date: true, reparto: true, driver: true, vuelta: true, businessUnit: true }
    });
    return delDia.find((t: any) =>
        norm(t.reparto) === reparto &&
        norm(t.driver) === chofer &&
        (Number(t.vuelta) || 1) === vuelta) || null;
}

app.post('/api/v1/trips', async (req, res) => {
    try {
        const datos = { ...req.body };
        // Si el viaje llega sin contrato, lo pone EL CHOFER (su ficha de
        // personal). Si viene con uno elegido, se respeta. El reparto ya no
        // decide: el mismo reparto lo puede hacer un chofer propio un dia y
        // uno tercerizado al otro, y lo que se paga depende de eso.
        if (!String(datos.contractType || '').trim()) {
            const suyo = await loQueEsElChofer(datos.driver, datos.date);
            if (suyo) {
                datos.contractType = suyo.tipo;
                if (suyo.proveedor && !String(datos.provider || '').trim()) datos.provider = suyo.proveedor;
            }
        }
        // Un viaje manual no se le manda a ningun celular.
        if (datos.isManual === true) datos.assignedMobileUser = null;

        // No se carga dos veces el mismo viaje. Si de verdad hace falta (por
        // ejemplo una segunda salida sin numero de vuelta), se manda
        // permitirDuplicado: true.
        if (req.body?.permitirDuplicado !== true) {
            const repetido = await viajeYaCargado(datos);
            if (repetido) {
                const cuando = new Date(repetido.date).toISOString().slice(0, 10).split('-').reverse().join('/');
                return res.status(409).json({
                    error: `Ya hay un viaje cargado del ${repetido.reparto || 'reparto'} con ${repetido.driver || 'ese chofer'} el ${cuando}`
                         + (repetido.vuelta && repetido.vuelta > 1 ? ` (vuelta ${repetido.vuelta})` : '') + '.',
                    duplicado: true,
                    viajeExistente: repetido
                });
            }
        }
        delete datos.permitirDuplicado;

        // Un viaje tercerizado sin valor se costea en cero. La tarifa la pone
        // el proveedor del chofer, desde la tabla de Tarifas.
        if (String(datos.contractType || '').toLowerCase() === 'tercerizado' && !(Number(datos.value) > 0)) {
            const tar = await tarifaDelViaje(datos.provider, datos.date);
            if (tar) datos.value = tar.valor;
        }

        // La subzona la pone el sistema, no el operador
        datos.subzona = subzonaDelViaje(datos.reparto, datos.zone || datos.locality, datos.contractType);
        const trip = await prisma.trip.create({ data: datos });
        // La tarifa es por dia: si el chofer ya tenia otro viaje ese dia, este
        // va en $0 (salvo "Paga aparte"). Se acomoda antes de contestar para
        // que la pantalla muestre el valor que queda.
        if (String(trip.contractType || '').trim().toLowerCase() === 'tercerizado') {
            try {
                const cambios = await recalcularTarifaDelDia(req, trip.driver, trip.date);
                const mio = cambios.find((c) => c.id === trip.id);
                if (mio) (trip as any).value = mio.despues;
            } catch (e: any) { console.error('tarifa del dia (crear):', e?.message || e); }
        }
        // Se contesta apenas el viaje esta guardado. La auditoria es otra
        // escritura a la base: esperarla le sumaba una ida y vuelta mas a algo
        // que el operador esta mirando.
        res.json(trip);
        io.emit('trip:created', { trip });
        logAction(req, 'CREATE', 'trip', trip.id, trip.driver || String(trip.id), null, trip)
            .catch((e: any) => console.error('logAction CREATE trip:', e?.message || e));
        // Notificar al chofer asignado (nuevo modelo) > reparto > driver legacy
        const notifyTarget = String(trip.assignedMobileUser || trip.reparto || trip.driver || '').trim();
        if (notifyTarget) notifyDriver(notifyTarget, 'Nuevo viaje asignado', `Tenés un viaje asignado para ${trip.zone || 'hoy'}`, { tripId: trip.id });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error creando viaje' });
    }
});

// ── PLANILLA DE PAGOS vs PLANILLA DE TESORERIA (ver conciliacionPagos.ts) ──
// Tesoreria deja una copia por semana ("PLANIFICACION DIARIA 24 al 29-11.xlsx")
// en Fletes 2026, y cada copia trae la hoja Base entera desde septiembre. Se
// toma, de las 3 mas nuevas, la que llega mas lejos en fechas (alguien puede
// tocar una semana vieja despues). Se relee cada 5 minutos como mucho.
const carpetaPagosTesoreria = () => process.env.SP_CARPETA_PAGOS
    || 'Administración/Tesorería/Pago a Proveedores/Real de Catorce S.a/Fletes 2026';
let _planillaPagos: { leida: number; lectura: LecturaPlanilla; nombre: string; modificado: string; url?: string } | null = null;
async function planillaDePagosTesoreria(refrescar: boolean) {
    if (!refrescar && _planillaPagos && Date.now() - _planillaPagos.leida < 5 * 60_000) return _planillaPagos;
    const carpeta = carpetaPagosTesoreria();
    const l = await listarCarpeta(carpeta);
    if (!l.ok) throw new Error(`No se pudo abrir la carpeta de Tesorería en SharePoint (${carpeta}): ${l.error}`);
    const candidatos = (l.archivos || [])
        .filter((a) => !a.esCarpeta && /\.xlsx$/i.test(a.nombre) && !a.nombre.startsWith('~$') && claveTexto(a.nombre).includes('PLANIFICACION'))
        .sort((a, b) => String(b.modificado).localeCompare(String(a.modificado)))
        .slice(0, 3);
    if (!candidatos.length) throw new Error(`No hay planillas "PLANIFICACION DIARIA" en ${carpeta}`);
    let mejor: { lectura: LecturaPlanilla; nombre: string; modificado: string; url?: string } | null = null;
    const errores: string[] = [];
    for (const a of candidatos) {
        const b = await bajarArchivo(a.ruta);
        if (!b.ok || !b.buffer) { errores.push(`${a.nombre}: ${b.error}`); continue; }
        try {
            const lectura = leerPlanillaPagos(b.buffer);
            if (!mejor || (lectura.ultima || '') > (mejor.lectura.ultima || '')) {
                mejor = { lectura, nombre: a.nombre, modificado: a.modificado, url: a.url };
            }
        } catch (e: any) { errores.push(`${a.nombre}: ${e?.message || e}`); }
    }
    if (!mejor) throw new Error(`No se pudo leer ninguna planilla de Tesorería. ${errores.join(' | ')}`);
    _planillaPagos = { leida: Date.now(), ...mejor };
    return _planillaPagos;
}

/** Lo que paga Tesoreria contra lo que tiene el sistema, viaje por viaje.
 *  Solo lee. GET /api/v1/pagos/control-tesoreria?desde=AAAA-MM-DD&hasta=AAAA-MM-DD[&refrescar=1] */
app.get('/api/v1/pagos/control-tesoreria', sesionOClave, async (req: any, res: any) => {
    try {
        const ymd = (v: any) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null;
        const hoy = buenosAiresYmd();
        const desde = ymd(req.query.desde) || hoy.slice(0, 8) + '01';
        const hasta = ymd(req.query.hasta) || hoy;
        if (desde > hasta) return res.status(400).json({ error: 'La fecha desde es posterior a hasta' });

        const pl = await planillaDePagosTesoreria(String(req.query.refrescar || '') === '1');
        const planilla = {
            nombre: pl.nombre, modificado: pl.modificado, url: pl.url,
            desde: pl.lectura.primera, hasta: pl.lectura.ultima, leida: new Date(pl.leida).toISOString()
        };
        // Despues del ultimo dia cargado en la planilla no hay con que comparar:
        // todo saldria como "falta en la planilla".
        const hastaEf = pl.lectura.ultima && pl.lectura.ultima < hasta ? pl.lectura.ultima : hasta;
        if (hastaEf < desde) {
            return res.json({ planilla, pedido: { desde, hasta }, sinDatos: true, titulos: TITULO_TIPO });
        }
        const ini = new Date(`${desde}T03:00:00.000Z`);
        const fin = new Date(new Date(`${hastaEf}T03:00:00.000Z`).getTime() + 24 * 3600_000);
        const trips = await prisma.trip.findMany({
            where: { date: { gte: ini, lt: fin } },
            select: {
                id: true, date: true, driver: true, provider: true, contractType: true, value: true,
                reparto: true, tripType: true, businessUnit: true, pagaAparte: true, assignedMobileUser: true
            }
        });
        const viajes: ViajeParaConciliar[] = sinViajesDePrueba(trips).map((t: any) => ({
            id: t.id, fecha: buenosAiresYmd(new Date(t.date)),
            chofer: t.driver || '', proveedor: t.provider || '', contrato: t.contractType || '',
            reparto: t.reparto || t.tripType || '', unidad: t.businessUnit || '',
            valor: Number(t.value) || 0, pagaAparte: !!t.pagaAparte
        }));
        const filas = pl.lectura.filas.filter((f) => f.fecha >= desde && f.fecha <= hastaEf);
        const r = conciliarPagos(filas, viajes, desde, hastaEf);
        res.json({ planilla, pedido: { desde, hasta }, titulos: TITULO_TIPO, ...r });
    } catch (e: any) {
        console.error('GET /pagos/control-tesoreria:', e);
        res.status(500).json({ error: e?.message || 'Error comparando con la planilla de Tesorería' });
    }
});

/** Marca viajes como pagados, o los vuelve a pendiente.
 *  POST /api/v1/trips/payment-status { ids: [1,2,3], paid: true }
 *
 *  Hasta ahora el estado de pago vivia solo en el navegador del que lo marcaba,
 *  mientras el campo paymentStatus del viaje -- que es el que sale en la columna
 *  "Estado de pago" del export de la Torre -- no lo escribia nadie. Dos
 *  respuestas distintas a la misma pregunta, y la del reporte siempre vacia. */
app.post('/api/v1/trips/payment-status', async (req: any, res: any) => {
    const { ids, paid } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Faltan ids' });
    const limpios = [...new Set(ids.map((x: any) => Number(x)).filter((n: number) => Number.isFinite(n)))];
    if (!limpios.length) return res.status(400).json({ error: 'Ids invalidos' });
    try {
        const estado = paid ? 'PAID' : null;
        // Se mira el estado de AHORA antes de escribir, todo en una transaccion.
        // Si otra persona ya lo habia marcado, no se vuelve a escribir y se avisa:
        // la pantalla del que hace click puede ser de hace una hora.
        const r = await prisma.$transaction(async (tx) => {
            const antes = await tx.trip.findMany({
                where: { id: { in: limpios } },
                select: { id: true, paymentStatus: true }
            });
            const estaPagado = (t: any) => String(t.paymentStatus || '').toUpperCase() === 'PAID';
            const yaEstaban = antes.filter((t) => estaPagado(t) === !!paid).map((t) => t.id);
            const aCambiar = antes.filter((t) => estaPagado(t) !== !!paid).map((t) => t.id);
            if (aCambiar.length) {
                await tx.trip.updateMany({
                    where: { id: { in: aCambiar } },
                    data: { paymentStatus: estado, paymentDate: paid ? new Date() : null }
                });
            }
            const noExisten = limpios.filter((id) => !antes.some((t) => t.id === id));
            return { aCambiar, yaEstaban, noExisten };
        });

        // Es plata: queda en la auditoria quien lo marco y cuando
        if (r.aCambiar.length) {
            await logAction(req, 'UPDATE', 'Trip', r.aCambiar.join(','),
                `Pago ${paid ? 'marcado' : 'revertido'} en ${r.aCambiar.length} viaje(s)`,
                null, { paymentStatus: estado, ids: r.aCambiar });
        }
        res.json({
            actualizados: r.aCambiar.length,
            cambiados: r.aCambiar,
            yaEstaban: r.yaEstaban,     // alguien se adelanto: no hacia falta tocarlos
            noExisten: r.noExisten,
            paid: !!paid,
            ids: limpios
        });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error al guardar el estado de pago' });
    }
});

app.put('/api/v1/trips/:id', async (req, res) => {
    const { id } = req.params;
    const body = { ...req.body };
    delete body.stops;
    // Un viaje manual no se le manda a ningun celular.
    if (body.isManual === true) body.assignedMobileUser = null;
    try {
        const before = await prisma.trip.findUnique({ where: { id: parseInt(id) } });
        // La subzona sigue al reparto, a la localidad y al contrato. Se
        // recalcula con lo que queda despues de la edicion, no solo con lo que
        // vino en el body: cambiar el contrato tambien la mueve.
        if ('reparto' in body || 'zone' in body || 'locality' in body || 'contractType' in body) {
            const zonaFinal = 'zone' in body ? body.zone : before?.zone;
            const locFinal = 'locality' in body ? body.locality : before?.locality;
            body.subzona = subzonaDelViaje(
                'reparto' in body ? body.reparto : before?.reparto,
                zonaFinal || locFinal,
                'contractType' in body ? body.contractType : before?.contractType
            );
        }
        // Si cambia el Usuario App, la cuenta tiene que existir y la RUTA tiene
        // que seguirlo: el celular recibe las paradas por route.driverId, no
        // por el nombre que dice el viaje. Sin esto el viaje decia una cuenta
        // y las paradas le llegaban a otra ("rutas en otra cuenta").
        let cuentaNueva: any = null;
        if ('assignedMobileUser' in body && body.assignedMobileUser
            && String(body.assignedMobileUser) !== String(before?.assignedMobileUser || '')) {
            cuentaNueva = await findDriverUser(String(body.assignedMobileUser));
            if (!cuentaNueva) {
                return res.status(400).json({ error: `No existe el usuario de app "${body.assignedMobileUser}"` });
            }
            body.assignedMobileUser = cuentaNueva.username;
        }
        const trip = await prisma.trip.update({ where: { id: parseInt(id) }, data: body });
        // La tarifa del dia, para el chofer y dia de antes y los de ahora
        // (cambiar el chofer o la fecha mueve la tarifa de un dia a otro).
        await recalcularTarifasDe(req, [before, trip]);
        if (String(trip.contractType || '').trim().toLowerCase() === 'tercerizado') {
            const v = await prisma.trip.findUnique({ where: { id: trip.id }, select: { value: true } });
            if (v) (trip as any).value = v.value;
        }
        if (cuentaNueva) {
            const route = await prisma.route.findUnique({ where: { tripId: trip.id }, select: { id: true } });
            if (route) {
                await prisma.route.update({ where: { id: route.id }, data: { driverId: cuentaNueva.id } });
                io.to(`driver:${cuentaNueva.id}`).emit('route:updated', { routeId: route.id, tripId: trip.id, type: 'reassigned' });
            }
        }
        res.json(trip);
        io.emit('trip:updated', { trip });
        // Pasado a Finalizado desde el formulario (los LIBRE sin celular): las
        // paradas sin hora se estiman entre la salida y la llegada del viaje.
        if (String(trip.status || '').toUpperCase() === 'COMPLETED') {
            completarHorasDelViaje(prisma, { tripId: trip.id })
                .then((r) => { if (r?.guardado) io.emit('trip:updated', { tripId: trip.id }); })
                .catch((e: any) => console.warn('[horas estimadas] PUT viaje ' + trip.id + ':', e?.message || e));
        }
        logAction(req, 'UPDATE', 'trip', trip.id, trip.driver || id, before, trip)
            .catch((e: any) => console.error('logAction UPDATE trip:', e?.message || e));
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error actualizando viaje' });
    }
});

/**
 * POST /api/v1/costs/calculate-month
 * Calcula y guarda el costo de cada viaje propio del mes seleccionado.
 * Body: { month: "enero", costsParams: { fijo: {...}, variable: {...}, horas_reales: N }, salariesData: [...] }
 * - vehicleHourlyRate = (totalFijo + totalVar) / horas_reales
 * - Para cada auxiliar en el mes: totalHorasAux = suma de duraciones de todos sus viajes
 * - auxCostEnViaje = (bruto / totalHorasAux) * duracionViaje
 * - Actualiza trip.value en DB para cada viaje propio del mes
 */
const MONTH_TO_NUM: Record<string, number> = {
    enero:0, febrero:1, marzo:2, abril:3, mayo:4, junio:5,
    julio:6, agosto:7, septiembre:8, octubre:9, noviembre:10, diciembre:11
};

/** Palabras del nombre de una persona, sin acentos ni signos, para cruzar
 *  "DENIS RODRIGUEZ" con "RODRIGUEZ DENIS". */
function normPersonaCosto(nombre: string): string[] {
    return String(nombre ?? '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9 ]/g, ' ')
        .split(/\s+/).filter((w) => w.length > 1);
}

function parseTripDurationHrs(t: any, fallbackHours = 8): number {
    if (t.routeActualStart && t.routeActualEnd) {
        const diff = (new Date(t.routeActualEnd).getTime() - new Date(t.routeActualStart).getTime()) / 3600000;
        // Tope 72h (antes 24): alineado con el frontend — viajes overnight o
        // interprovinciales legitimos > 24h no deben caer al fallback.
        if (!isNaN(diff) && diff > 0 && diff < 72) return diff;
    }
    if (t.exitTime && t.returnTime) {
        // try as datetime strings
        const s = new Date(t.exitTime), e = new Date(t.returnTime);
        if (!isNaN(s.getTime()) && !isNaN(e.getTime())) {
            const diff = (e.getTime() - s.getTime()) / 3600000;
            if (diff > 0 && diff < 72) return diff;
        }
        // try as HH:mm strings
        const toMin = (v: string) => { const m = v.match(/(\d{1,2}):(\d{2})/); return m ? Number(m[1])*60+Number(m[2]) : NaN; };
        const sm = toMin(t.exitTime), em = toMin(t.returnTime);
        if (!isNaN(sm) && !isNaN(em)) {
            let d = em - sm; if (d < 0) d += 1440;
            if (d > 0 && d < 1440) return d / 60;
        }
    }
    if (Number(t.tripDuration) > 0) return Number(t.tripDuration);
    // Configurable desde el form de Motor de Costos (costsParams.fallback_hours).
    return fallbackHours;
}

/** Suma de horas de viajes PROPIOS del mes — autocompleta "Horas Reales" del
 *  Motor de Costos (antes el usuario las sumaba a mano viaje por viaje).
 *  Devuelve desglose: viajes con horario real vs viajes sin horario (asumidos
 *  al fallback) para que el operador vea de donde sale el numero. */
app.get('/api/v1/costs/month-hours', async (req: any, res: any) => {
    try {
        const monthMap: Record<string, number> = {
            enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5,
            julio: 6, agosto: 7, septiembre: 8, octubre: 9, noviembre: 10, diciembre: 11
        };
        const mKey = String(req.query.month || '').toLowerCase();
        const monthNum = monthMap[mKey];
        if (monthNum === undefined) return res.status(400).json({ error: 'Parametro month invalido (enero..diciembre)' });
        const year = Number(req.query.year) > 0 ? Number(req.query.year) : new Date().getFullYear();
        const fallback = (() => {
            const v = parseFloat(String(req.query.fallback ?? ''));
            return Number.isFinite(v) && v > 0 && v <= 24 ? v : 8;
        })();
        const startDate = new Date(year, monthNum, 1);
        const endDate = new Date(year, monthNum + 1, 0, 23, 59, 59);
        // Case-insensitive: en DB puede haber 'Propio' / 'propio' / 'PROPIO'
        // por cargas manuales o imports viejos. Sin esto, se colaban tercerizados
        // porque cualquier variante que no matchee exacto quedaba afuera (o al reves).
        const trips = await prisma.trip.findMany({
            where: {
                contractType: { equals: 'Propio', mode: 'insensitive' },
                date: { gte: startDate, lte: endDate }
            },
            select: {
                id: true,
                exitTime: true,
                returnTime: true,
                contractType: true,
                // Horas GPS reales de la ruta vinculada (mas precisas que exit/return manual)
                linkedRoute: { select: { actualStartTime: true, actualEndTime: true } }
            }
        });
        let withHours = 0, withHoursSum = 0, withoutHours = 0;
        for (const t of trips) {
            // Adaptar al shape que espera parseTripDurationHrs (route* primero, luego exit/return)
            const shaped = {
                routeActualStart: t.linkedRoute?.actualStartTime ?? null,
                routeActualEnd: t.linkedRoute?.actualEndTime ?? null,
                exitTime: t.exitTime,
                returnTime: t.returnTime
            };
            // fallback 0 = centinela "sin datos" (las duraciones reales siempre son > 0)
            const h = parseTripDurationHrs(shaped, 0);
            if (h > 0) { withHours++; withHoursSum += h; }
            else withoutHours++;
        }
        const hoursAssumed = withoutHours * fallback;
        const round1 = (n: number) => Math.round(n * 10) / 10;
        res.json({
            month: mKey,
            year,
            tripsPropio: trips.length,
            tripsWithHours: withHours,
            hoursFromTrips: round1(withHoursSum),
            tripsWithoutHours: withoutHours,
            fallbackHours: fallback,
            hoursAssumed: round1(hoursAssumed),
            totalHours: round1(withHoursSum + hoursAssumed)
        });
    } catch (e: any) {
        console.error('[month-hours]', e);
        res.status(500).json({ error: e?.message || 'Error calculando horas del mes' });
    }
});

/** Los meses que quedaron guardados sin anio son de 2026: es el unico anio que
 *  se cargo antes de que la clave llevara el anio. */
const ANIO_COSTOS_LEGADO = 2026;

/** La clave con la que se guarda un mes dentro de costs_data.
 *
 *  Antes era solo el nombre del mes, asi que septiembre de 2025 y septiembre de
 *  2026 eran la misma celda y el segundo pisaba al primero sin avisar. */
function claveCostos(mes: string, anio: number): string {
    return `${anio}-${String(mes).toLowerCase()}`;
}

/** Lee un mes de costs_data aceptando tambien la clave vieja sin anio. */
function leerMesDeCostos(todos: Record<string, any>, mes: string, anio: number): any {
    const m = String(mes).toLowerCase();
    return todos[claveCostos(m, anio)] ?? (anio === ANIO_COSTOS_LEGADO ? todos[m] : undefined);
}

// ═══════════════════ TRAMOS DEL VIAJE ═══════════════════
// Un viaje puede hacer dos o tres rutas y despues volver al deposito. Hasta
// ahora todo eso era UN solo par de horarios, asi que no habia forma de saber
// cuanto duro cada ruta. Un tramo cerrado no se mueve mas.

/** Los tramos de un viaje, en el orden en que se recorren, sacados de las
 *  paradas. Un viaje de una sola ruta da un solo tramo, como fue siempre. */
async function tramosDelViaje(tripId: number): Promise<string[]> {
    const route = await prisma.route.findUnique({
        where: { tripId },
        select: { id: true, stops: { orderBy: { sequence: 'asc' }, select: { ruta: true, isReturnToBase: true } } }
    });
    if (!route) return [];
    // Los viajes de siempre no tienen ruta en las paradas: todas son del reparto
    // del viaje. Sin este respaldo, un viaje viejo daria un unico tramo llamado
    // "vuelta al deposito", que no es lo que hizo.
    const trip = await prisma.trip.findUnique({
        where: { id: tripId },
        select: { reparto: true, tripType: true }
    });
    const porDefecto = String(trip?.reparto || trip?.tripType || 'RUTA').trim() || 'RUTA';
    const orden: string[] = [];
    for (const st of route.stops) {
        const nombre = st.isReturnToBase
            ? TRAMO_VUELTA
            : (String((st as any).ruta || '').trim() || porDefecto);
        if (!nombre) continue;
        if (!orden.includes(nombre)) orden.push(nombre);
    }
    return orden;
}

/** Deja la fila del tramo creada si no estaba, sin pisar lo que ya tenga. */
async function asegurarTramo(tripId: number, ruta: string, orden: number) {
    const ya = await (prisma as any).tripLeg.findFirst({ where: { tripId, ruta } });
    if (ya) return ya;
    return (prisma as any).tripLeg.create({ data: { tripId, ruta, orden } });
}

/** Cierra un tramo y abre el siguiente en el MISMO instante, para que la suma
 *  de los tramos de el total del viaje sin huecos. */
async function cerrarTramo(opts: {
    tripId: number; ruta: string; at: Date; motivo?: string | null; cerradoPor?: string | null;
}) {
    const { tripId, ruta, at } = opts;
    const orden = await tramosDelViaje(tripId);
    const i = orden.indexOf(ruta);
    if (i < 0) throw new Error(`El viaje no tiene una ruta llamada "${ruta}"`);

    // El primero arranca cuando arranco el viaje; si no hay hora todavia, se
    // toma la marca mas vieja de sus paradas y, en ultima instancia, el cierre.
    const route = await prisma.route.findUnique({
        where: { tripId },
        select: { actualStartTime: true, stops: { select: { actualArrival: true, actualDeparture: true } } }
    });
    let arranque = route?.actualStartTime ?? null;
    if (!arranque) {
        const ms: number[] = [];
        for (const st of route?.stops || []) {
            if (st.actualArrival) ms.push(new Date(st.actualArrival).getTime());
            if (st.actualDeparture) ms.push(new Date(st.actualDeparture).getTime());
        }
        arranque = ms.length ? new Date(Math.min(...ms)) : at;
    }

    // Se crean todos los tramos de una, asi el informe los muestra aunque el
    // viaje se corte por la mitad.
    for (let k = 0; k < orden.length; k++) await asegurarTramo(tripId, orden[k], k + 1);

    const previo = i > 0
        ? await (prisma as any).tripLeg.findFirst({ where: { tripId, ruta: orden[i - 1] } })
        : null;
    const inicio = i === 0 ? arranque : (previo?.fin ?? arranque);

    // El cierre no puede ser anterior al arranque del tramo. Con poca senal el
    // celular manda la hora en que el chofer apreto, y una hora corrida o un
    // reloj mal puesto dejarian el tramo en negativo y romperian el total.
    if (inicio && at.getTime() < new Date(inicio).getTime()) {
        const e: any = new Error(
            `La hora de cierre (${at.toISOString()}) es anterior al arranque del tramo (${new Date(inicio).toISOString()}).`
        );
        e.codigo = 'CIERRE_ANTERIOR_AL_INICIO';
        throw e;
    }
    // Un tramo de mas de 24 h es casi siempre una fecha equivocada
    if (inicio && (at.getTime() - new Date(inicio).getTime()) > 24 * 3600 * 1000) {
        const e: any = new Error('Ese cierre da mas de 24 h de tramo. Revisa la fecha.');
        e.codigo = 'TRAMO_DEMASIADO_LARGO';
        throw e;
    }

    const cerrado = await (prisma as any).tripLeg.update({
        where: { tripId_orden: { tripId, orden: i + 1 } },
        data: {
            inicio,
            fin: at,
            motivo: opts.motivo ?? null,
            cerradoPor: opts.cerradoPor ?? null
        }
    });

    // El siguiente arranca justo ahora: sin huecos entre tramo y tramo
    if (i + 1 < orden.length) {
        await (prisma as any).tripLeg.update({
            where: { tripId_orden: { tripId, orden: i + 2 } },
            data: { inicio: at }
        }).catch(() => { /* si no existe, se crea al cerrarlo */ });
    }
    return { cerrado, orden, indice: i, esElUltimo: i === orden.length - 1 };
}

/** POST /api/v1/trips/:id/tramos/cerrar  { ruta, motivo?, at?, cerradoPor? }
 *
 *  Cierra UNA ruta sin terminar el viaje. Cerrar la ultima tampoco lo termina:
 *  todavia falta la vuelta al deposito. */
app.post('/api/v1/trips/:id/tramos/cerrar', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID de viaje invalido' });
        const { ruta, motivo, at, cerradoPor } = req.body || {};
        if (!ruta) return res.status(400).json({ error: 'Falta la ruta a cerrar' });

        const orden = await tramosDelViaje(tripId);
        if (!orden.length) return res.status(400).json({ error: 'El viaje no tiene rutas cargadas en sus paradas' });

        // Solo se cierra la primera abierta: saltear dejaria huecos en las horas
        const abiertos = await (prisma as any).tripLeg.findMany({ where: { tripId, fin: null } });
        const cerrados = new Set(
            (await (prisma as any).tripLeg.findMany({ where: { tripId, NOT: { fin: null } } }))
                .map((l: any) => l.ruta)
        );
        const primeraAbierta = orden.find((r) => !cerrados.has(r));
        if (primeraAbierta && primeraAbierta !== String(ruta)) {
            return res.status(400).json({
                error: `Primero hay que cerrar "${primeraAbierta}"`,
                siguiente: primeraAbierta
            });
        }
        if (!primeraAbierta) return res.status(400).json({ error: 'Ya estan todas las rutas cerradas' });

        // La hora la manda el celular: con poca senal el pedido puede llegar
        // mucho despues de que el chofer apreto.
        const cuando = at ? new Date(at) : new Date();
        if (!Number.isFinite(cuando.getTime())) return res.status(400).json({ error: 'Hora invalida' });

        const r = await cerrarTramo({
            tripId, ruta: String(ruta), at: cuando,
            motivo: motivo ? String(motivo).slice(0, 300) : null,
            cerradoPor: cerradoPor ? String(cerradoPor).slice(0, 80) : (req.headers['x-actor-name'] || null)
        });
        await logAction(req, 'UPDATE', 'Trip', tripId, `Ruta "${ruta}" cerrada`, null,
            { ruta, motivo: motivo || null, at: cuando.toISOString() });

        io.emit('trip:updated', { tripId, hint: 'tramo_cerrado' });
        const tramos = await (prisma as any).tripLeg.findMany({ where: { tripId }, orderBy: { orden: 'asc' } });
        res.json({ ok: true, cerrado: r.cerrado, esElUltimo: r.esElUltimo, siguiente: r.orden[r.indice + 1] || null, tramos });
    } catch (e: any) {
        // Una hora imposible es error del que llama, no del servidor
        const esDeLaHora = e?.codigo === 'CIERRE_ANTERIOR_AL_INICIO' || e?.codigo === 'TRAMO_DEMASIADO_LARGO';
        res.status(esDeLaHora ? 400 : 500).json({ error: e?.message || 'No se pudo cerrar la ruta', code: e?.codigo });
    }
});

/** POST /api/v1/trips/:id/finalizar  { motivo?, at? }
 *
 *  Termina el viaje donde sea que este el chofer, sin pasar por el deposito.
 *  Escribe lo mismo que el cierre por la parada base, returnTime incluido, que
 *  es lo que levanta el Motor de Costos. */
app.post('/api/v1/trips/:id/finalizar', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID de viaje invalido' });
        const { motivo, at } = req.body || {};
        const cuando = at ? new Date(at) : new Date();
        if (!Number.isFinite(cuando.getTime())) return res.status(400).json({ error: 'Hora invalida' });

        const route = await prisma.route.findUnique({
            where: { tripId },
            select: { id: true, actualStartTime: true, actualEndTime: true, stops: { select: { id: true, status: true, actualArrival: true, actualDeparture: true } } }
        });
        if (!route) return res.status(404).json({ error: 'El viaje no tiene recorrido' });
        if (route.actualEndTime) return res.status(400).json({ error: 'El viaje ya estaba finalizado' });

        // Cuantas quedaron sin marcar: si hay alguna, el motivo es obligatorio
        const sinMarcar = route.stops.filter((st) => {
            const e = String(st.status || '').toUpperCase();
            return e !== 'COMPLETED' && e !== 'UNDELIVERABLE';
        });
        if (sinMarcar.length > 0 && !String(motivo || '').trim()) {
            return res.status(400).json({
                error: `Quedan ${sinMarcar.length} parada(s) sin marcar. Decí por qué cerrás el viaje así.`,
                code: 'MOTIVO_REQUERIDO',
                paradasSinMarcar: sinMarcar.length
            });
        }

        let arranque = route.actualStartTime;
        if (!arranque) {
            const ms: number[] = [];
            for (const st of route.stops) {
                if (st.actualArrival) ms.push(new Date(st.actualArrival).getTime());
                if (st.actualDeparture) ms.push(new Date(st.actualDeparture).getTime());
            }
            arranque = ms.length ? new Date(Math.min(...ms)) : cuando;
        }

        // Los tramos que quedaron abiertos se cierran ahora, en cadena
        const orden = await tramosDelViaje(tripId);
        const cerrados = new Set(
            (await (prisma as any).tripLeg.findMany({ where: { tripId, NOT: { fin: null } } })).map((l: any) => l.ruta)
        );
        for (const r of orden) {
            if (cerrados.has(r)) continue;
            await cerrarTramo({
                tripId, ruta: r, at: cuando,
                motivo: String(motivo || '').trim() || null,
                cerradoPor: String(req.headers['x-actor-name'] || '').trim() || null
            });
        }

        await prisma.route.update({
            where: { id: route.id },
            data: { actualStartTime: arranque, actualEndTime: cuando, status: 'COMPLETED' }
        });
        await prisma.trip.update({
            where: { id: tripId },
            // returnTime es lo que levanta el Motor de Costos: los tres caminos
            // de cierre tienen que escribirlo.
            data: {
                status: 'COMPLETED', completedAt: cuando, returnTime: cuando,
                ...(String(motivo || '').trim() ? { driverComments: String(motivo).slice(0, 500) } : {})
            }
        });
        await prisma.deviceLocation.updateMany({
            where: { routeId: route.id, isActive: true }, data: { isActive: false }
        });

        // Protocolo de cierre. Las paradas que quedaron sin marcar siguen
        // PENDING (no tienen hora): solo se ordenan y se cierran las que si.
        await normalizarViajeAlCerrar(prisma, route.id).catch((e: any) =>
            console.warn('[cierre] no se pudo normalizar la ruta ' + route.id + ':', e?.message || e));

        await logAction(req, 'UPDATE', 'Trip', tripId,
            `Viaje finalizado${sinMarcar.length ? ` con ${sinMarcar.length} parada(s) sin marcar` : ''}`,
            null, { at: cuando.toISOString(), motivo: motivo || null });

        io.emit('route:updated', { routeId: route.id, tripId, type: 'driver_finished' });
        io.emit('trip:updated', { tripId, hint: 'finalizado' });

        const tramos = await (prisma as any).tripLeg.findMany({ where: { tripId }, orderBy: { orden: 'asc' } });
        res.json({ ok: true, finalizadoA: cuando.toISOString(), paradasSinMarcar: sinMarcar.length, tramos });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'No se pudo finalizar el viaje' });
    }
});

/** GET /api/v1/trips/:id/tramos — las horas de cada ruta del viaje. */
app.get('/api/v1/trips/:id/tramos', async (req: any, res: any) => {
    try {
        const tripId = Number(req.params.id);
        if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID de viaje invalido' });
        const tramos = await (prisma as any).tripLeg.findMany({ where: { tripId }, orderBy: { orden: 'asc' } });
        const conHoras = tramos.map((t: any) => ({
            ...t,
            horas: t.inicio && t.fin
                ? Math.round(((new Date(t.fin).getTime() - new Date(t.inicio).getTime()) / 3600000) * 100) / 100
                : null
        }));
        const total = conHoras.reduce((a: number, t: any) => a + (t.horas || 0), 0);
        res.json({ tripId, tramos: conHoras, totalHoras: Math.round(total * 100) / 100 });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// Guarda los parametros del Motor de Costos de UN mes (sin recalcular viajes).
// Mezcla sobre costs_data para no pisar los otros meses si dos usuarios guardan a la vez.
app.post('/api/v1/costs/params', async (req: any, res: any) => {
    try {
        const { month, costsParams } = req.body || {};
        if (!month || MONTH_TO_NUM[String(month).toLowerCase()] === undefined) return res.status(400).json({ error: 'Mes inválido' });
        if (!costsParams || typeof costsParams !== 'object') return res.status(400).json({ error: 'Faltan costsParams' });
        // Sin anio se asume el del servidor, para no romper una pantalla vieja
        // que todavia no lo mande.
        const anio = Number(req.body.year) > 0 ? Number(req.body.year) : new Date().getFullYear();
        const num = (v: any) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
        const clean: any = { fijo: {}, variable: {}, horas_reales: num(costsParams.horas_reales), fallback_hours: num(costsParams.fallback_hours) || 8 };
        for (const t of ['fijo', 'variable']) {
            for (const [k, v] of Object.entries(costsParams[t] || {})) clean[t][String(k).slice(0, 40)] = num(v);
        }
        clean.savedAt = new Date().toISOString();
        clean.savedBy = String(req.headers['x-actor-name'] || '').trim().slice(0, 80) || null;

        const existing = await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
        let all: Record<string, any> = {};
        if (existing) { try { all = JSON.parse(existing.value) || {}; } catch {} }
        const clave = claveCostos(String(month), anio);
        all[clave] = clean;
        await prisma.appSettings.upsert({
            where: { key: 'costs_data' },
            update: { value: JSON.stringify(all) },
            create: { key: 'costs_data', value: JSON.stringify(all) }
        });
        res.json({ ok: true, key: clave, month: String(month).toLowerCase(), year: anio, data: clean });
    } catch (e: any) {
        res.status(500).json({ error: 'No se pudo guardar: ' + (e?.message || e) });
    }
});

/** Lo que hace el Motor de Costos, sin la ruta alrededor.
 *
 *  Se saco de su endpoint para que el cuadro de costo por unidad pueda
 *  calcular EN VIVO con el mismo criterio. Tener dos copias del calculo es
 *  tener dos respuestas distintas a la misma pregunta, tarde o temprano.
 *
 *  Con `dryRun` no escribe nada: ni los parametros, ni `Trip.value`, ni la
 *  foto por unidad. Solo calcula y devuelve.
 *
 *  Devuelve `{ error }` cuando el pedido no se entiende (mes invalido, horas
 *  en cero); quien lo llama decide que hacer con eso. */
type SalidaDelMotor = any;
function _malPedido(x: any): SalidaDelMotor { return { ...x, _malPedido: true }; }
function _resultado(x: any): SalidaDelMotor { return x; }

/** El costo de los auxiliares de cada viaje de un periodo, propios Y
 *  tercerizados (ver costoAuxiliares.ts). Solo lee.
 *
 *  Como cobra cada uno lo dice su ficha de Personal (FIJO / JORNAL); cuanto,
 *  la planilla de Sueldos del mes de ese anio. `sueldosDelNavegador` es lo que
 *  manda la pantalla vieja del Motor cuando el mes no tiene sueldos en la base. */
async function auxiliaresDelPeriodo(
    desde: Date, hasta: Date, horasPorDefecto: number, sueldosDelNavegador: any[] | null = null
) {
    const crudos = await prisma.trip.findMany({
        where: { date: { gte: desde, lte: hasta } },
        select: {
            id: true, date: true, contractType: true, driver: true, assignedMobileUser: true,
            auxiliar: true, auxiliar2: true, auxiliar3: true,
            exitTime: true, returnTime: true,
            linkedRoute: { select: { actualStartTime: true, actualEndTime: true } }
        }
    });
    const viajes: ViajeConAuxiliares[] = [];
    const propio = new Map<number, boolean>();
    for (const t of sinViajesDePrueba(crudos as any[]) as any[]) {
        const auxiliares = auxiliaresDeTexto(t.auxiliar, t.auxiliar2, t.auxiliar3);
        if (!auxiliares.length) continue;
        const esPropio = String(t.contractType || '').trim().toLowerCase() === 'propio';
        propio.set(t.id, esPropio);
        viajes.push({
            id: t.id,
            // El dia como lo cuenta el Motor (mismo criterio que el jornal de antes)
            dia: new Date(t.date).toISOString().slice(0, 10),
            horas: parseTripDurationHrs({
                ...t,
                routeActualStart: t.linkedRoute?.actualStartTime ?? null,
                routeActualEnd: t.linkedRoute?.actualEndTime ?? null
            }, horasPorDefecto),
            tercerizado: !esPropio,
            auxiliares
        });
    }

    // Sueldos de los meses que aparecen, cada uno con su anio
    type Sueldo = { palabras: string[]; bruto: number; jornal: number };
    const meses = [...new Set(viajes.map((v) => v.dia.slice(0, 7)))];
    const filas = meses.length ? await prisma.employeeSalary.findMany({
        where: { OR: meses.map((m) => ({ year: Number(m.slice(0, 4)), month: MESES_ES[Number(m.slice(5, 7)) - 1] })) }
    }) : [];
    const sueldosPorMes = new Map<string, Sueldo[]>();
    const agregar = (mes: string, apellido: any, nombre: any, bruto: any, jornal: any) => {
        const palabras = normPersonaCosto(`${apellido || ''} ${nombre || ''}`);
        if (!palabras.length) return;
        if (!sueldosPorMes.has(mes)) sueldosPorMes.set(mes, []);
        sueldosPorMes.get(mes)!.push({ palabras, bruto: Number(bruto) || 0, jornal: Number(jornal) || 0 });
    };
    for (const e of filas) {
        const n = MESES_ES.indexOf(String(e.month || '').toLowerCase());
        if (n >= 0) agregar(`${e.year}-${String(n + 1).padStart(2, '0')}`, e.lastName, e.firstName, e.grossSalary, e.dailyWage);
    }
    if (Array.isArray(sueldosDelNavegador)) {
        for (const m of meses) {
            if (sueldosPorMes.has(m)) continue;
            for (const e of sueldosDelNavegador) agregar(m, e?.Apellido, e?.Nombre, e?.Bruto, e?.Jornal);
        }
    }

    // Como cobra cada uno, segun su ficha
    const fichas = (await prisma.user.findMany({
        where: { role: 'AUXILIAR' }, select: { fullName: true, username: true, payType: true }
    })).map((f) => ({
        palabras: normPersonaCosto(f.fullName || f.username || ''),
        modo: (['FIJO', 'JORNAL'].includes(String(f.payType || '').toUpperCase()) ? String(f.payType).toUpperCase() : null) as ModoDePago | null
    })).filter((f) => f.palabras.length);

    /** Palabra por palabra, sin importar el orden: "DENIS RODRIGUEZ" (viaje)
     *  encuentra a "RODRIGUEZ DENIS" (sueldos). El mismo criterio de siempre. */
    const coincide = (buscadas: string[], palabras: string[]) =>
        buscadas.every((b) => palabras.some((p) => p.includes(b) || b.includes(p)));
    const reparto = repartirAuxiliares(viajes, (nombre: string, mes: string): SueldoDelAuxiliar | null => {
        const buscadas = normPersonaCosto(nombre);
        if (!buscadas.length) return null;
        const s = (sueldosPorMes.get(mes) || []).find((e) => coincide(buscadas, e.palabras));
        if (!s) return null;
        const ficha = fichas.find((f) => coincide(buscadas, f.palabras));
        return { bruto: s.bruto, jornal: s.jornal, modo: ficha?.modo ?? null };
    });
    return { ...reparto, viajes, propio };
}

/** Lo de los tercerizados de un mes, con las horas por defecto que tenga
 *  guardadas ese mes en el Motor (8 si no tiene). */
async function auxiliaresTercerizadosDelMes(mes: string, anio: number): Promise<Map<number, number>> {
    const mesNum = MONTH_TO_NUM[mes];
    const salida = new Map<number, number>();
    if (mesNum === undefined) return salida;
    let horasPorDefecto = 8;
    try {
        const guardado = await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
        const p = guardado ? (JSON.parse(guardado.value || '{}') || {})[claveCostos(mes, anio)] : null;
        const fb = parseFloat(p?.fallback_hours);
        if (Number.isFinite(fb) && fb > 0 && fb <= 24) horasPorDefecto = fb;
    } catch { /* se queda con 8 */ }
    const r = await auxiliaresDelPeriodo(new Date(anio, mesNum, 1), new Date(anio, mesNum + 1, 0, 23, 59, 59), horasPorDefecto);
    for (const [id, monto] of r.porViaje) if (!r.propio.get(id)) salida.set(id, monto);
    return salida;
}

async function correrMotorDeCostos(
    month: any, yearArg: any, costsParams: any, salariesData: any, dryRun: boolean,
    quienLoCorre: string | null = null
): Promise<SalidaDelMotor> {

                if (!month || !costsParams) return _malPedido({ error: 'Faltan month o costsParams' });

        const monthNum = MONTH_TO_NUM[month.toLowerCase()];
        if (monthNum === undefined) return _malPedido({ error: 'Mes inválido' });

        // 1. Guardar parámetros en settings (en simulacion no se guarda nada)
        if (dryRun) { /* no persistimos parametros */ }
        const existingSetting = dryRun ? null : await prisma.appSettings.findUnique({ where: { key: 'costs_data' } });
        let allCosts: Record<string, any> = {};
        if (existingSetting) { try { allCosts = JSON.parse(existingSetting.value); } catch {} }
        const anioDelCalculo = Number(yearArg) > 0 ? Number(yearArg) : new Date().getFullYear();
        if (!dryRun) allCosts[claveCostos(month, anioDelCalculo)] = {
            ...costsParams,
            savedAt: new Date().toISOString(),
            savedBy: quienLoCorre,
        };
        if (!dryRun) await prisma.appSettings.upsert({
            where: { key: 'costs_data' },
            update: { value: JSON.stringify(allCosts) },
            create: { key: 'costs_data', value: JSON.stringify(allCosts) }
        });

        // 2. Calcular tasa vehículo por hora
        // Guard: horas_reales <= 0 generaria una tasa horaria infinita/absurda que
        // pisa el value de TODOS los viajes propios del mes. Rechazamos con error claro.
        const horasReales = parseFloat(costsParams.horas_reales);
        if (!Number.isFinite(horasReales) || horasReales <= 0) {
            return _malPedido({ error: 'horas_reales debe ser un numero mayor a 0. Revisa el formulario de costos.' });
        }
        const totalFijo = Object.values(costsParams.fijo || {}).reduce((s: number, v: any) => s + Number(v), 0);
        const totalVar = Object.values(costsParams.variable || {}).reduce((s: number, v: any) => s + Number(v), 0);
        const vehicleHourlyRate = (totalFijo + totalVar) / horasReales;
        // Horas a asumir cuando un viaje no tiene NINGUN horario cargado (configurable
        // desde el form de costos; default historico 8h).
        const fallbackHours = (() => {
            const v = parseFloat(costsParams.fallback_hours);
            return Number.isFinite(v) && v > 0 && v <= 24 ? v : 8;
        })();

        // 3. Traer todos los viajes propios del mes
        // Bug fix: antes el año estaba hardcodeado a new Date().getFullYear() (año actual del server).
        // Eso impedía recalcular meses de años pasados y, peor, sobreescribia trip.value usando
        // el año equivocado. Ahora aceptamos `year` desde el body, con fallback al actual.
        const year = anioDelCalculo;
        const startDate = new Date(year, monthNum, 1);
        const endDate = new Date(year, monthNum + 1, 0, 23, 59, 59);

        // Se pide el recorrido junto con el viaje. Sin esto, el calculo no veia
        // las horas REALES del GPS -- solo el horario cargado a mano -- y a todo
        // viaje sin ese horario le asignaba las 8 horas por defecto.
        //
        // El problema es que el boton "Traer horas del mes" SI mira el GPS. Las
        // dos mitades del mismo motor contaban distinto el mismo viaje: en
        // septiembre el divisor daba 721 h y lo repartido 1200 h, asi que cada
        // viaje propio salia un 66% mas caro de lo que costo.
        const trips = (await prisma.trip.findMany({
            where: {
                contractType: { equals: 'Propio', mode: 'insensitive' },
                date: { gte: startDate, lte: endDate }
            },
            include: {
                linkedRoute: {
                    select: {
                        actualStartTime: true, actualEndTime: true,
                        // Con que ruta y a que hora se cerro cada parada se sabe
                        // cuantas horas del viaje son de cada unidad de negocio.
                        stops: {
                            select: {
                                sequence: true, ruta: true,
                                actualArrival: true, actualDeparture: true, status: true
                            }
                        }
                    }
                },
                tramos: { orderBy: { orden: 'asc' } }
            }
        })).map((t: any) => ({
            ...t,
            // Los nombres que espera parseTripDurationHrs, que mira el GPS primero
            routeActualStart: t.linkedRoute?.actualStartTime ?? null,
            routeActualEnd: t.linkedRoute?.actualEndTime ?? null
        }));

        if (trips.length === 0) return _resultado({ updated: 0, trips: [], message: 'No hay viajes propios en ese mes' });

        // 4 y 5. Los auxiliares (ver costoAuxiliares.ts). Antes se miraban solo
        // los viajes propios: el jornal se cobraba el dia que el auxiliar salia
        // en uno propio y el resto de su sueldo no iba a ningun lado (octubre:
        // entraban $10,9 M de una nomina de $25,1 M). Ahora el sueldo entra
        // entero y se reparte entre TODOS sus viajes, propios y tercerizados,
        // segun las horas; a cada propio le toca su parte. La de los
        // tercerizados se informa aparte: no cambia lo que se le paga al
        // proveedor ni la planilla de viajes.
        const aux = await auxiliaresDelPeriodo(startDate, endDate, fallbackHours, Array.isArray(salariesData) ? salariesData : null);
        const auxTotalHours: Record<string, number> = {};
        for (const p of aux.personas) auxTotalHours[p.nombre] = Math.round((p.horasPropios + p.horasTercerizados) * 100) / 100;

        // 6. Calcular y guardar costo de cada viaje
        // De paso se arma la apertura por unidad de negocio: un viaje que
        // reparte para dos le deja a cada una SUS horas y la parte del costo
        // que les corresponde. Las partes suman el costo del viaje, no lo
        // repiten; por eso el total de la apertura da igual al del mes.
        // Los auxiliares que trabajaron el mes y NO tienen sueldo cargado.
        // Su costo se suma en CERO y el viaje queda barato sin que nadie lo
        // note: paso en septiembre con tres auxiliares y recien se encontro
        // de casualidad. Se devuelve la lista para que la pantalla avise ANTES.
        // Frena solo por los que andan en propios (como siempre); los de
        // tercerizados se informan aparte, porque pueden ser del proveedor.
        const propiosDeCadaUno = new Map<string, { viajes: number; dias: Set<string> }>();
        for (const v of aux.viajes) {
            if (v.tercerizado) continue;
            for (const n of v.auxiliares) {
                const k = n.toLowerCase();
                if (!propiosDeCadaUno.has(k)) propiosDeCadaUno.set(k, { viajes: 0, dias: new Set() });
                propiosDeCadaUno.get(k)!.viajes++;
                propiosDeCadaUno.get(k)!.dias.add(v.dia);
            }
        }

        const mapaU = await unidadesPorRutaCacheado();
        const porUnidad: Record<string, { horas: number; costo: number; viajes: number }> = {};
        const sumarUnidad = (u: string, horas: number, costo: number) => {
            if (!porUnidad[u]) porUnidad[u] = { horas: 0, costo: 0, viajes: 0 };
            porUnidad[u].horas += horas;
            porUnidad[u].costo += costo;
            porUnidad[u].viajes += 1;
        };
        const updates: any[] = [];
        // Cuantos viajes no tienen NI horario cargado ni GPS: a esos el calculo
        // les pone las horas por defecto, y son los que hacen que lo repartido
        // no cierre con las horas del mes.
        let viajesSinHorario = 0;
        // Y CUALES son. El numero solo no sirve: para arreglarlos hay que saber
        // a que viajes les falta el horario, y la pantalla tiene que poder
        // mostrarlos antes de dejar calcular.
        const sinHorarioDetalle: any[] = [];
        for (const t of trips as any[]) {
            const durHrs = parseTripDurationHrs(t, fallbackHours);
            // fallback 0 = centinela: si da 0 es que no habia de donde sacarla
            if (parseTripDurationHrs(t, 0) <= 0) {
                viajesSinHorario++;
                if (sinHorarioDetalle.length < 200) {
                    sinHorarioDetalle.push({
                        id: t.id,
                        fecha: new Date(t.date).toISOString().slice(0, 10),
                        reparto: t.reparto || t.tripType || null,
                        chofer: t.driver || null,
                        estado: t.status || null
                    });
                }
            }
            // El camion (y el chofer) por hora, mas la parte de sus auxiliares
            let tripCost = durHrs * vehicleHourlyRate + (aux.porViaje.get(t.id) || 0);
            // Los nombres, sin repetidos (un auxiliar cargado dos veces se cobra una)
            const auxList = auxiliaresDeTexto(t.auxiliar, t.auxiliar2, t.auxiliar3);

            const value = Math.round(tripCost);
            // La apertura por unidad: el mismo costo, abierto por quien lo gasto
            const reparto = repartirHoras(
                {
                    businessUnit: t.businessUnit,
                    stops: (t.linkedRoute?.stops || []) as any,
                    tramos: (t.tramos || []) as any,
                    inicio: t.routeActualStart || t.exitTime,
                    fin: t.routeActualEnd || t.returnTime,
                    unidadesAMano: t.unidadesAMano
                },
                mapaU,
                durHrs
            );
            const clavesU = [...new Set([
                ...Object.keys(reparto.horas),
                ...Object.keys(reparto.paradas)
            ])];
            if (clavesU.length) {
                for (const u of clavesU) {
                    const h = reparto.horas[u] || 0;
                    sumarUnidad(u, h, durHrs > 0 ? value * (h / durHrs) : value / clavesU.length);
                }
            } else {
                sumarUnidad(SIN_UNIDAD, durHrs, value);
            }
            if (dryRun) {
                updates.push({ id: t.id, value, durHrs: Math.round(durHrs * 100) / 100, auxiliares: auxList, valorActual: Number(t.value) || 0 });
                continue;
            }
            // Bug fix: trip.value es columna Decimal — antes se guardaba como String("123")
            // creando tipos inconsistentes con otros endpoints que insertan number directamente.
            await prisma.trip.update({ where: { id: t.id }, data: { value } });
            updates.push({ id: t.id, value, durHrs: Math.round(durHrs * 100) / 100 });
        }

        // Las horas que el calculo reparte de verdad. Se mandan aparte de `trips`
        // porque esa lista viene cortada en 300 y sumarla del lado del navegador
        // daria de menos justo en los meses mas grandes, que son los que importan.
        const horasRepartidas = Math.round(updates.reduce((a: number, u: any) => a + (Number(u.durHrs) || 0), 0) * 10) / 10;

        // La apertura por unidad, ordenada de mayor a menor
        const unidades = Object.entries(porUnidad)
            .map(([unidad, v]) => ({
                unidad,
                viajes: v.viajes,
                horas: Math.round(v.horas * 100) / 100,
                costo: Math.round(v.costo)
            }))
            .sort((a, b) => b.costo - a.costo);

        // Queda GUARDADA en la base, no solo en la pantalla. Asi la puede leer
        // cualquiera que entre despues, desde otra computadora, sin tener que
        // volver a correr el calculo.
        if (!dryRun) {
            const claveU = `costos_unidades_${claveCostos(String(month), anioDelCalculo)}`;
            await prisma.appSettings.upsert({
                where: { key: claveU },
                update: { value: JSON.stringify({ calculadoEl: new Date().toISOString(), unidades }) },
                create: { key: claveU, value: JSON.stringify({ calculadoEl: new Date().toISOString(), unidades }) }
            });
        }

        const enPropios = (nombre: string) => propiosDeCadaUno.get(nombre.toLowerCase());
        const auxiliaresSinSueldo = aux.sinSueldo
            .filter((x) => enPropios(x.nombre))
            .map((x) => ({ nombre: x.nombre, viajes: enPropios(x.nombre)!.viajes, dias: enPropios(x.nombre)!.dias.size }))
            .sort((a, b) => b.dias - a.dias || b.viajes - a.viajes);
        // Lo de los tercerizados: aparte, para el Panel y el costo por unidad
        const auxTercerizados: Record<number, number> = {};
        for (const [id, monto] of aux.porViaje) if (!aux.propio.get(id)) auxTercerizados[id] = Math.round(monto);
        const suma = (f: (p: any) => number) => Math.round(aux.personas.reduce((a, p) => a + f(p), 0));
        const auxiliares = {
            propios: suma((p) => p.costoPropios),
            tercerizados: suma((p) => p.costoTercerizados),
            viajesTercerizados: Object.keys(auxTercerizados).length,
            sinSueldoEnTercerizados: aux.sinSueldo.filter((x) => !enPropios(x.nombre)),
            personas: aux.personas.map((p) => ({
                nombre: p.nombre, modo: p.modo, viajes: p.viajes, dias: p.dias,
                horasPropios: Math.round(p.horasPropios * 100) / 100,
                horasTercerizados: Math.round(p.horasTercerizados * 100) / 100,
                costoPropios: Math.round(p.costoPropios), costoTercerizados: Math.round(p.costoTercerizados),
                sinSueldo: p.sinSueldo
            }))
        };

        return _resultado({
            unidades,
            auxiliaresSinSueldo,
            dryRun: !!dryRun,
            updated: dryRun ? 0 : updates.length,
            simulados: dryRun ? updates.length : 0,
            trips: updates.slice(0, 300),
            // Lo mismo que `trips` pero SIN cortar y solo con lo que importa
            // para costear: id -> cuanto sale ese viaje. `trips` viene cortado
            // en 300 para no mandar una respuesta enorme a la pantalla, y en
            // un mes grande eso dejaria viajes afuera sin que nadie lo note.
            costoPorViaje: Object.fromEntries(updates.map((u: any) => [u.id, u.value])),
            vehicleHourlyRate: Math.round(vehicleHourlyRate),
            auxTotalHours,
            // El sueldo de los auxiliares: cuanto quedo en propios y cuanto en
            // tercerizados (este no toca Trip.value: va aparte)
            auxiliares,
            auxTercerizados,
            // Para que la pantalla pueda avisar antes de pisar los viajes
            viajes: updates.length,
            horasRepartidas,
            horasReales,
            viajesSinHorario,
            sinHorarioDetalle,
            // Las horas que se INVENTAN y lo que cuestan: el dato que convierte
            // "45 viajes sin horario" en "36% del mes es un supuesto".
            horasInventadas: Math.round(viajesSinHorario * fallbackHours * 10) / 10,
            costoInventado: Math.round(viajesSinHorario * fallbackHours * vehicleHourlyRate),
            fallbackHours
        });
}

app.post('/api/v1/costs/calculate-month', async (req: any, res: any) => {
    try {
        const { month, year: yearArg, costsParams, salariesData, dryRun } = req.body || {};
        if (!month || !costsParams) return res.status(400).json({ error: 'Faltan month o costsParams' });
        const r = await correrMotorDeCostos(
            month, yearArg, costsParams, salariesData, !!dryRun,
            String(req.headers['x-actor-name'] || '').trim().slice(0, 80) || null);
        if (r && r._malPedido) { const { _malPedido, ...e } = r; return res.status(400).json(e); }
        res.json(r);
    } catch (e: any) {
        console.error('[calculate-month]', e);
        res.status(500).json({ error: e?.message || 'Error calculando costos' });
    }
});

/** Paradas de entrega (Route/Stop) vinculadas al viaje semanal, en orden. */
app.get('/api/v1/trips/:tripId/delivery-stops', async (req, res) => {
    try {
        const tripId = parseInt(req.params.tripId, 10);
        if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID inválido' });
        const route = await prisma.route.findUnique({
            where: { tripId },
            include: {
                stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                trip: { select: { businessUnit: true } }
            }
        });
        if (!route) return res.json({ routeId: null, routeStatus: null, routeStarted: false, stops: [] });
        // De que unidad de negocio es cada parada, para mostrar la lista en
        // bloques. Sale de la ruta de la parada: la web no tiene por que saber
        // que plantilla pertenece a que unidad.
        const mapaU = await unidadesPorRutaCacheado();
        const unidadesDelViaje = unidadesDeTexto((route as any).trip?.businessUnit);
        res.json({
            routeId: route.id,
            routeStatus: route.status,
            routeStarted: route.actualStartTime != null,
            actualStartTime: route.actualStartTime?.toISOString() ?? null,
            actualEndTime: route.actualEndTime?.toISOString() ?? null,
            stops: route.stops.map((s) => ({
                id: s.id,
                sequence: s.sequence,
                clientId: s.clientId,
                name: s.client?.name || 'Cliente',
                address: s.client?.address || null,
                // Para la columna Localidad de la hoja de ruta
                localidad: s.client?.localidad || null,
                partido: s.client?.partido || null,
                isReturnToBase: !!(s as any).isReturnToBase,
                latitude: s.client?.latitude ?? null,
                longitude: s.client?.longitude ?? null,
                // Progreso del chofer (campos clave que permiten saber si la parada se tocó)
                status: s.status || 'PENDING',
                ruta: (s as any).ruta ?? null,
                unidad: unidadDeParada(s as any, mapaU, unidadesDelViaje),
                actualArrival: s.actualArrival?.toISOString() ?? null,
                actualDeparture: s.actualDeparture?.toISOString() ?? null,
                // Donde estaba el celular al marcar, y a cuantos metros de la escuela
                llegadaLat: (s as any).llegadaLat ?? null,
                llegadaLng: (s as any).llegadaLng ?? null,
                salidaLat: (s as any).salidaLat ?? null,
                salidaLng: (s as any).salidaLng ?? null,
                ubicacionOrigen: (s as any).ubicacionOrigen ?? null,
                llegadaDistanciaM: distanciaDeMarca((s as any).llegadaLat, (s as any).llegadaLng, s.client),
                salidaDistanciaM: distanciaDeMarca((s as any).salidaLat, (s as any).salidaLng, s.client),
                observations: s.observations ?? null,
                reasonCode: s.reasonCode ?? null,
                proofPhotoUrl: s.proofPhotoUrl ?? null,
                deliveryWithoutIssues: s.deliveryWithoutIssues ?? null,
                signatureUrl: s.signatureUrl ?? null,
                cratesDelivered: s.cratesDelivered ?? null,
                cratesRecovered: s.cratesRecovered ?? null,
                cratesUpdatedAt: (s as any).cratesUpdatedAt?.toISOString() ?? null,
                cratesDeliveredPeco: (s as any).cratesDeliveredPeco ?? null,
                cratesRecoveredPeco: (s as any).cratesRecoveredPeco ?? null,
                cratesDeliveredPlasticos: (s as any).cratesDeliveredPlasticos ?? null,
                cratesRecoveredPlasticos: (s as any).cratesRecoveredPlasticos ?? null,
                cratesDeliveredBurzaco: (s as any).cratesDeliveredBurzaco ?? null,
                cratesRecoveredBurzaco: (s as any).cratesRecoveredBurzaco ?? null,
                cratesDeliveredJaula: (s as any).cratesDeliveredJaula ?? null,
                cratesRecoveredJaula: (s as any).cratesRecoveredJaula ?? null,
                cratesDeliveredDeposito: (s as any).cratesDeliveredDeposito ?? null,
                cratesRecoveredDeposito: (s as any).cratesRecoveredDeposito ?? null
            }))
        });
    } catch (e: any) {
        console.error('GET trips delivery-stops:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** El operador cambia la unidad de negocio de paradas de un viaje, aunque el
 *  viaje ya este finalizado. No reemplaza paradas (eso esta protegido para no
 *  perder lo que marco el chofer): solo les cambia la unidad, y el viaje suma
 *  o pierde unidades segun corresponda (ver reasignarUnidades).
 *
 *  Las horas por unidad, el exportable y el costo por unidad del Motor de
 *  Costos se calculan en el momento a partir de esto, asi que se actualizan
 *  solos. El costo del viaje entero no cambia: no depende de la unidad.
 *
 *  PATCH /api/v1/trips/:tripId/unidades-de-paradas { cambios: [{ stopId, unidad }] } */
const cambiarUnidadesDeParadas = async (req: any, res: any) => {
    try {
        const tripId = parseInt(req.params?.tripId ?? req.body?.tripId, 10);
        if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID inválido' });
        const cambios = (Array.isArray(req.body?.cambios) ? req.body.cambios : [])
            .map((c: any) => ({ stopId: Number(c?.stopId), unidad: c?.unidad == null ? null : String(c.unidad).trim().slice(0, 80) || null }))
            .filter((c: any) => Number.isFinite(c.stopId));
        if (!cambios.length) return res.status(400).json({ error: 'No mandaste ningún cambio' });
        const r = await reasignarUnidadesDelViaje(req, tripId, cambios);
        return res.status(r.status).json(r.body);
    } catch (e: any) {
        console.error('PATCH unidades-de-paradas:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
};

/** Le cambia la unidad a paradas de un viaje (ver cambiarUnidadesDeParadas).
 *  Devuelve { status, body } para poder usarla tambien sin pedido HTTP. */
async function reasignarUnidadesDelViaje(req: any, tripId: number, cambios: Array<{ stopId: number; unidad: string | null }>): Promise<{ status: number; body: any }> {
    {
        const trip = await prisma.trip.findUnique({
            where: { id: tripId },
            select: {
                id: true, businessUnit: true,
                linkedRoute: {
                    select: {
                        id: true,
                        stops: {
                            orderBy: { sequence: 'asc' },
                            select: { id: true, sequence: true, ruta: true, isReturnToBase: true, client: { select: { name: true } } }
                        }
                    }
                }
            }
        });
        if (!trip) return { status: 404, body: { error: 'Viaje no encontrado' } };
        const paradas = (trip.linkedRoute?.stops || []) as any[];
        const ajenas = cambios.filter((c: any) => !paradas.some((s) => s.id === c.stopId));
        if (ajenas.length) return { status: 400, body: { error: 'Hay paradas que no son de este viaje', stopIds: ajenas.map((c: any) => c.stopId) } };

        const mapaU = await unidadesPorRutaCacheado();
        const r = reasignarUnidades(trip.businessUnit, paradas, cambios, mapaU);
        const nuevoBU = r.unidadesDelViaje.join(', ');
        const cambiaViaje = nuevoBU !== unidadesDeTexto(trip.businessUnit).join(', ');
        if (!r.rutas.size && !cambiaViaje) {
            return { status: 200, body: { ok: true, cambiadas: 0, businessUnit: trip.businessUnit } };
        }

        await prisma.$transaction([
            ...[...r.rutas.entries()].map(([id, ruta]) => prisma.stop.update({ where: { id }, data: { ruta } })),
            // La marca va siempre que alguna parada cambio: ver Trip.unidadesAMano
            prisma.trip.update({ where: { id: tripId }, data: { ...(cambiaViaje ? { businessUnit: nuevoBU } : {}), ...(r.rutas.size ? { unidadesAMano: true } : {}) } })
        ]);

        const nombre = (id: number) => paradas.find((s) => s.id === id)?.client?.name || ('parada ' + id);
        await logAction(req, 'UPDATE', 'trip', tripId, `Unidad de negocio de paradas (viaje ${tripId})`,
            {
                businessUnit: trip.businessUnit,
                paradas: [...r.rutas.keys()].map((id) => ({ id, parada: nombre(id), unidad: paradas.find((s) => s.id === id)?.ruta ?? null }))
            },
            {
                businessUnit: nuevoBU,
                paradas: [...r.rutas.entries()].map(([id, ruta]) => ({ id, parada: nombre(id), unidad: ruta }))
            });
        io.emit('trip:updated', { tripId, hint: 'unidades_de_paradas' });
        return { status: 200, body: { ok: true, cambiadas: r.rutas.size, businessUnit: nuevoBU } };
    }
}

/** Las paradas de un viaje que la ruta predefinida dice que son de OTRA unidad
 *  (RouteStopTemplate.businessUnit): el CPII 6 de Lomas dentro del R22 de SAE
 *  BROWN es SAE LOMAS. Solo mira las paradas que todavia dicen la ruta (o nada,
 *  en un viaje de una sola ruta): si el operador ya le puso una unidad a mano,
 *  no se la cambia. Con aplicar=false solo dice que cambiaria. */
async function aplicarUnidadesDeLaPlantilla(req: any, tripId: number, aplicar = true): Promise<{ cambios: any[]; resultado?: any }> {
    const plantillas = await (prisma as any).routeTemplate.findMany({
        where: { stops: { some: { businessUnit: { not: null } } } },
        select: { name: true, stops: { where: { businessUnit: { not: null } }, select: { name: true, businessUnit: true } } }
    });
    if (!plantillas.length) return { cambios: [] };
    const N = (s: any) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
    const porRuta = new Map<string, Map<string, string>>();
    for (const t of plantillas) {
        const m = new Map<string, string>();
        for (const s of t.stops) m.set(normClientNameForMatch(s.name), String(s.businessUnit).trim().toUpperCase());
        porRuta.set(N(t.name), m);
    }
    const trip: any = await prisma.trip.findUnique({
        where: { id: tripId },
        select: { reparto: true, rutas: true, linkedRoute: { select: { stops: { select: { id: true, ruta: true, isReturnToBase: true, client: { select: { name: true } } } } } } }
    });
    if (!trip?.linkedRoute) return { cambios: [] };
    const rutasDelViaje = [trip.reparto, ...(Array.isArray(trip.rutas) ? trip.rutas : [])].map(N).filter((r) => porRuta.has(r));
    const cambios: any[] = [];
    for (const p of trip.linkedRoute.stops) {
        if (p.isReturnToBase) continue;
        const ruta = N(p.ruta);
        const candidatas = ruta ? (porRuta.has(ruta) ? [ruta] : []) : rutasDelViaje;
        for (const r of candidatas) {
            const unidad = porRuta.get(r)!.get(normClientNameForMatch(p.client?.name));
            if (unidad && unidad !== ruta) { cambios.push({ stopId: p.id, unidad, parada: p.client?.name, ruta: p.ruta }); break; }
        }
    }
    if (!cambios.length || !aplicar) return { cambios };
    const resultado = await reasignarUnidadesDelViaje(req, tripId, cambios.map((c) => ({ stopId: c.stopId, unidad: c.unidad })));
    return { cambios, resultado: resultado.body };
}

/** La unidad que la ruta predefinida le pone a cada parada, aplicada a viajes
 *  ya cargados. POST /api/admin/aplicar-unidades-plantilla { key, ids: [..], dryRun? } */
app.post('/api/admin/aplicar-unidades-plantilla', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Number.isFinite);
    if (!ids.length) return res.status(400).json({ error: 'Falta "ids"' });
    try {
        const viajes: any[] = [];
        for (const id of ids) {
            const r = await aplicarUnidadesDeLaPlantilla(req, id, !req.body?.dryRun);
            if (r.cambios.length) viajes.push({ id, ...r });
        }
        res.json({ dryRun: !!req.body?.dryRun, revisados: ids.length, conCambios: viajes.length, viajes });
    } catch (e: any) {
        console.error('aplicar-unidades-plantilla:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** La unidad propia de una parada de una ruta predefinida.
 *  POST /api/admin/rutas-parada-unidad { key, ruta: "R22", parada: "CPII 6", unidad: "SAE LOMAS" | "", dryRun? } */
app.post('/api/admin/rutas-parada-unidad', async (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    try {
        const ruta = String(req.body?.ruta || '').trim().toUpperCase();
        const parada = normClientNameForMatch(req.body?.parada);
        const unidad = String(req.body?.unidad ?? '').trim().toUpperCase() || null;
        const t = (await (prisma as any).routeTemplate.findMany({ include: { stops: true } }))
            .find((x: any) => String(x.name || '').trim().toUpperCase() === ruta);
        if (!t) return res.status(404).json({ error: `No existe la ruta ${ruta}` });
        const suyas = t.stops.filter((s: any) => normClientNameForMatch(s.name) === parada);
        if (!suyas.length) return res.status(404).json({ error: `La ruta ${ruta} no tiene la parada ${req.body?.parada}`, paradas: t.stops.map((s: any) => s.name) });
        const plan = { ruta: t.name, unidadDeLaRuta: t.businessUnit, paradas: suyas.map((s: any) => ({ id: s.id, name: s.name, antes: s.businessUnit, despues: unidad })) };
        if (req.body?.dryRun) return res.json({ dryRun: true, plan });
        await (prisma as any).routeStopTemplate.updateMany({ where: { id: { in: suyas.map((s: any) => s.id) } }, data: { businessUnit: unidad } });
        await logAction(req, 'UPDATE', 'route-template', t.id, `${t.name}: unidad de ${req.body?.parada}`, plan.paradas.map((p: any) => ({ id: p.id, businessUnit: p.antes })), plan);
        res.json({ ok: true, plan });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});
app.patch('/api/v1/trips/:tripId/unidades-de-paradas', cambiarUnidadesDeParadas);

/** Lo mismo con la clave de servicio, para arreglos de datos.
 *  POST /api/admin/unidades-de-paradas { key, tripId, cambios: [{ stopId, unidad }] } */
app.post('/api/admin/unidades-de-paradas', (req: any, res: any) => {
    if (req.body?.key !== 'r14-basestop-2026') return res.status(403).json({ error: 'Forbidden' });
    return cambiarUnidadesDeParadas(req, res);
});

/** Reemplaza el orden de paradas del Route ligado al viaje (crea la ruta si no existe). */
/** El resultado de guardar las paradas de UN viaje. Se devuelve en vez de
 *  contestar HTTP, para que lo puedan usar tanto el PUT de un viaje como la
 *  carga en tanda. */
type ResultadoParadas =
    | { ok: true; tripId: number; routeId: number; stopCount: number }
    | { ok: false; tripId: number; status: number; body: any };

/** Guarda las paradas de un viaje.
 *
 *  Es LA unica implementacion: la de un viaje y la de una tanda llaman aca.
 *  Adentro esta lo que protege el progreso del chofer (horas, fotos, entregas
 *  marcadas), asi que tener dos copias era pedir que se separen con el tiempo.
 *
 *  forzar = el operador ya confirmo que quiere tocar un viaje en curso. */
/** El tramo final del viaje: la vuelta al deposito.
 *
 *  No es una ruta de reparto, pero tiene sus horas igual que las otras y va en
 *  linea aparte en el informe, que es como lo pidio el operador. */
const TRAMO_VUELTA = 'VUELTA AL DEPOSITO';

async function guardarParadasDelViaje(
    tripId: number,
    clientIdsEntrada: string[],
    opts: { forzar: boolean; rutas?: (string | null)[] }
): Promise<ResultadoParadas> {
    try {
        const clientIds: string[] = clientIdsEntrada.map((x: unknown) => String(x)).filter(Boolean);
        // De que ruta es cada parada, en el mismo orden que clientIds. Sin esto
        // no hay forma de cerrar las rutas de a una: la web tenia el dato y lo
        // perdia al guardar.
        const rutasEntrada: (string | null)[] = Array.isArray(opts.rutas)
            ? opts.rutas.map((r) => { const v = String(r ?? '').trim(); return v || null; })
            : [];
        const tenantId = 'default-tenant';

        const trip = await prisma.trip.findUnique({ where: { id: tripId } });
        if (!trip) return { ok: false, tripId, status: 404, body: { error: 'Viaje no encontrado' } };

        if (clientIds.length > 0) {
            // Validar por IDs únicos: el mismo cliente puede repetirse en el orden (dos entregas al mismo lugar).
            const uniqueIds = [...new Set(clientIds)];
            const found = await prisma.client.findMany({
                where: { id: { in: uniqueIds } },
                select: { id: true }
            });
            if (found.length !== uniqueIds.length) {
                const foundSet = new Set(found.map((f) => f.id));
                const missing = uniqueIds.filter((id) => !foundSet.has(id));
                return {
                    ok: false, tripId, status: 400,
                    body: {
                        error: 'Hay clientes inexistentes o dados de baja en la lista',
                        missingClientIds: missing.slice(0, 20)
                    }
                };
            }
        }

        let route = await prisma.route.findUnique({ where: { tripId } });

        // ─── GUARD DURO: si el viaje ya empezó, RECHAZAR el reemplazo ───
        // Esto evita el bug que afectó al R1, R7 y otros: cuando el chofer
        // ya marcó paradas (con foto, hora, etc), un PUT genérico borraba todo.
        // El operador tiene que usar el modal de "Editar viaje" si realmente
        // necesita modificar paradas en curso, que va con un flag explícito.
        if (route) {
            const tripStarted = !!route.actualStartTime;
            // Detectar paradas con progreso del chofer
            const stopsWithProgress = await prisma.stop.count({
                where: {
                    routeId: route.id,
                    OR: [
                        { status: { not: 'PENDING' } },
                        { actualArrival: { not: null } },
                        { actualDeparture: { not: null } },
                        { proofPhotoUrl: { not: null } },
                        { signatureUrl: { not: null } },
                    ]
                }
            });
            const force = opts.forzar;
            if ((tripStarted || stopsWithProgress > 0) && !force) {
                return {
                    ok: false, tripId, status: 409,
                    body: {
                        error: 'El viaje ya empezó o tiene paradas marcadas por el chofer. ' +
                               'No se pueden reemplazar las paradas para no perder el progreso. ' +
                               'Si realmente necesitás modificar, usá el modal de "Editar viaje" o ' +
                               'envía el header X-Force-Replace: true (preserva paradas con progreso de todos modos).',
                        code: 'ROUTE_STARTED_PROTECTED',
                        routeStarted: tripStarted,
                        stopsWithProgress
                    }
                };
            }
        }

        if (!route) {
            const repartoUser = await resolveRepartoUserForTrip(trip, tenantId);
            if (!repartoUser) throw new Error('Asigná un reparto o chofer válido al viaje');
            route = await prisma.route.create({
                data: {
                    tenantId,
                    date: new Date(trip.date),
                    driverId: repartoUser.id,
                    status: 'PLANNED',
                    tripId
                }
            });
        } else {
            try {
                const enCurso = !!route.actualStartTime;
                const conUsuarioApp = !!String(trip.assignedMobileUser || '').trim();
                if (enCurso && !conUsuarioApp) {
                    // En curso y sin Usuario App explicito: se queda en el telefono actual
                    await prisma.route.update({ where: { id: route.id }, data: { date: new Date(trip.date) } });
                } else {
                    const repartoUser = await resolveRepartoUserForTrip(trip, tenantId);
                    if (repartoUser) {
                        await prisma.route.update({
                            where: { id: route.id },
                            data: { driverId: repartoUser.id, date: new Date(trip.date) }
                        });
                    }
                }
            } catch {
                /* mantiene reparto actual en ruta */
            }
        }

        // ─── GARANTIZAR EL RETORNO A BASE COMO ULTIMA PARADA ───────────
        // Antes la parada "Real de Catorce" aparecia solo si la plantilla la
        // traia — a veces si, a veces no. Sin ella el viaje no puede cerrarse
        // solo con la hora real de vuelta al deposito. Ahora se agrega siempre
        // al final (salvo que el operador vacie la lista a proposito).
        let baseClientId: string | null = null;
        if (clientIds.length > 0) {
            const base = await ensureBaseClient(tenantId);
            if (base) {
                baseClientId = base.id;
                if (clientIds[clientIds.length - 1] !== base.id) {
                    clientIds.push(base.id);
                    rutasEntrada.push(TRAMO_VUELTA);
                }
            }
        }

        // ─── PRESERVAR PROGRESO DEL CHOFER ─────────────────────────────
        // BUG HISTORICO: este endpoint borraba TODAS las paradas y las recreaba
        // con status PENDING. Si un chofer ya marcaba paradas como entregadas,
        // sacaba foto, registraba arrival/departure, todo eso se perdia cuando
        // el operador apretaba "Guardar" en el chevron del viaje desde la web.
        //
        // POLITICA NUEVA: para cada clientId en el request, si ya existe una
        // parada para ese cliente en este route, la REUTILIZAMOS conservando
        // su status, arrival, departure, foto, observaciones, etc. Solo
        // actualizamos su `sequence` al nuevo orden.
        // Las paradas que quedan fuera del request:
        //   - Si tenian progreso (status != PENDING o con arrival/foto) → se
        //     conservan al final (no se borran, para no perder evidencia).
        //   - Si estaban en PENDING sin progreso → se borran.
        const existingStops = await prisma.stop.findMany({
            where: { routeId: route.id },
            select: {
                id: true, clientId: true, sequence: true, status: true,
                actualArrival: true, actualDeparture: true, observations: true,
                reasonCode: true, proofPhotoUrl: true, deliveryWithoutIssues: true,
                signatureUrl: true, plannedSequence: true, plannedEta: true,
                isReturnToBase: true, ruta: true
            }
        });

        const hasProgress = (s: any) => {
            const st = String(s.status || '').toUpperCase();
            return (
                (st && st !== 'PENDING') ||
                s.actualArrival != null ||
                s.actualDeparture != null ||
                s.proofPhotoUrl != null ||
                s.signatureUrl != null
            );
        };

        // Index de existentes por clientId. Si hay duplicados, preferimos el que tenga progreso.
        const byClient = new Map<string, any[]>();
        for (const s of existingStops) {
            const arr = byClient.get(s.clientId) || [];
            arr.push(s);
            byClient.set(s.clientId, arr);
        }
        for (const arr of byClient.values()) {
            arr.sort((a, b) => (hasProgress(b) ? 1 : 0) - (hasProgress(a) ? 1 : 0));
        }

        const ops: any[] = [];
        const usedIds = new Set<number>();
        clientIds.forEach((clientId, idx) => {
            // Solo la ULTIMA parada lleva el flag de retorno a base: si el
            // deposito figura tambien al medio (recarga), esa no cierra el viaje.
            const isBase = baseClientId != null && clientId === baseClientId && idx === clientIds.length - 1;
            // La vuelta al deposito es su propio tramo aunque no lo manden
            const ruta = isBase ? TRAMO_VUELTA : (rutasEntrada[idx] ?? null);
            const candidates = byClient.get(clientId) || [];
            const existing = candidates.find((s) => !usedIds.has(s.id));
            if (existing) {
                // REUTILIZAR la parada existente. Solo actualizamos su sequence.
                usedIds.add(existing.id);
                // Si no vino ruta en el request, se conserva la que ya tenia: un
                // guardado viejo no tiene por que borrar el agrupado.
                const rutaFinal = ruta ?? existing.ruta ?? null;
                if (existing.sequence !== idx + 1 || existing.isReturnToBase !== isBase || existing.ruta !== rutaFinal) {
                    ops.push(prisma.stop.update({
                        where: { id: existing.id },
                        data: { sequence: idx + 1, isReturnToBase: isBase, ruta: rutaFinal }
                    }));
                }
            } else {
                // CREAR nueva parada en PENDING
                ops.push(prisma.stop.create({
                    data: {
                        routeId: route!.id,
                        clientId,
                        sequence: idx + 1,
                        status: 'PENDING',
                        isReturnToBase: isBase,
                        ruta
                    }
                }));
            }
        });

        // Paradas que quedaron fuera del nuevo orden
        const toDelete: number[] = [];
        for (const s of existingStops) {
            if (usedIds.has(s.id)) continue;
            if (hasProgress(s)) {
                // Tiene progreso del chofer → no la perdemos. La movemos al final
                // del orden con su sequence actualizado para que el operador la
                // vea pero no estorbe el nuevo plan.
                const newSeq = clientIds.length + 1 + toDelete.length;
                if (s.sequence !== newSeq) {
                    ops.push(prisma.stop.update({
                        where: { id: s.id },
                        data: { sequence: newSeq }
                    }));
                }
            } else {
                // Sin progreso → se puede borrar limpiamente
                toDelete.push(s.id);
            }
        }
        if (toDelete.length > 0) {
            ops.push(prisma.stop.deleteMany({ where: { id: { in: toDelete } } }));
        }

        if (ops.length > 0) {
            await prisma.$transaction(ops);
        }

        // Si el viaje no tiene zona, se completa con la de la mayoria de sus
        // destinos. Sin esto la web mostraba "BS AS", que no es una zona real.
        try {
            const viaje = await prisma.trip.findUnique({ where: { id: tripId }, select: { zone: true } });
            if (!String(viaje?.zone || '').trim()) {
                const paradas = await prisma.stop.findMany({
                    where: { routeId: route.id },
                    select: { sequence: true, client: { select: { localidad: true, zone: true, partido: true } } },
                    orderBy: { sequence: 'asc' }
                });
                const { zona } = zonaMayoritaria(paradas);
                if (zona) await prisma.trip.update({ where: { id: tripId }, data: { zone: zona, locality: zona } });
            }
        } catch (e: any) {
            console.warn('[zona] no se pudo completar la zona del viaje:', e?.message || e);
        }

        // Notificar al chofer asignado y a cualquier listener global que las paradas cambiaron,
        // así la app móvil y el Torre de Control refrescan sin intervención del usuario.
        try {
            if (route.driverId) {
                io.to(`driver:${route.driverId}`).emit('route:updated', {
                    routeId: route.id,
                    tripId,
                    type: 'stops_reordered',
                    stopCount: clientIds.length
                });
            }
            io.emit('route:updated', { routeId: route.id, tripId, type: 'stops_reordered' });
            io.emit('trip:updated', { trip: { id: tripId } });
        } catch (emitErr) {
            console.warn('emit route:updated failed', emitErr);
        }

        // Las paradas que la ruta predefinida dice que son de otra unidad (el
        // CPII 6 de Lomas en el R22) quedan con esa unidad desde que se cargan.
        try {
            await aplicarUnidadesDeLaPlantilla({ headers: { 'x-actor-name': 'Sistema (unidad de la parada en la ruta predefinida)' }, socket: {} }, tripId);
        } catch (e: any) {
            console.warn('unidades de la plantilla (viaje ' + tripId + '):', e?.message || e);
        }

        return { ok: true, tripId, routeId: route.id, stopCount: clientIds.length };
    } catch (e: any) {
        console.error('guardarParadasDelViaje:', e);
        const msg = e?.message || 'Error al guardar paradas';
        const status = (msg.includes('chofer') || msg.includes('Chofer')) ? 400 : 500;
        return { ok: false, tripId, status, body: { error: msg } };
    }
}

/** PUT /api/v1/trips/:tripId/delivery-stops — las paradas de UN viaje.
 *  Es el camino que usa el operador al editar, incluso con el viaje en curso. */
app.put('/api/v1/trips/:tripId/delivery-stops', async (req, res) => {
    const tripId = parseInt(req.params.tripId, 10);
    if (!Number.isFinite(tripId)) return res.status(400).json({ error: 'ID invalido' });
    const clientIds = Array.isArray(req.body?.clientIds) ? req.body.clientIds : [];
    const forzar = String(req.headers['x-force-replace'] || '').toLowerCase() === 'true';
    const r = await guardarParadasDelViaje(tripId, clientIds, { forzar, rutas: req.body?.rutas });
    if (!r.ok) return res.status(r.status).json(r.body);
    res.json({ routeId: r.routeId, stopCount: r.stopCount });
});

/** POST /api/v1/trips/stops-bulk { paradas: [{ tripId, clientIds, rutas? }] }
 *
 *  Las paradas de VARIOS viajes en un solo pedido. Se usa al CREAR: cargar 31
 *  dias mandaba 31 pedidos y tardaba casi 6 segundos, cuando cada ida y vuelta
 *  al servidor cuesta un cuarto de segundo por si sola.
 *
 *  A proposito NO acepta forzar: aca los viajes son recien creados y no hay
 *  progreso de ningun chofer que proteger. Un viaje en curso devuelve su 409
 *  como siempre y el operador lo resuelve de a uno, con su confirmacion. */
/** Camino rapido para viajes RECIEN CREADOS: los que todavia no tienen ruta.
 *
 *  Ahi no hay absolutamente nada que proteger —ni ruta, ni paradas previas, ni
 *  progreso de ningun chofer— asi que repetir el procedimiento completo viaje
 *  por viaje es trabajo al pedo: son unas 8 consultas por viaje, en fila.
 *  Aca se hace todo junto: una consulta para los viajes, una para validar los
 *  destinos, una para el deposito, las rutas de una y las paradas de una.
 *
 *  SOLO se usa con viajes sin ruta. Cualquier otro cae en el camino de
 *  siempre, con su guarda y su confirmacion. */
async function paradasDeViajesNuevos(
    items: { tripId: number; clientIds: string[]; rutas?: (string | null)[] }[],
    tenantId: string
): Promise<{ ok: any[]; fallaron: any[] }> {
    const ok: any[] = [];
    const fallaron: any[] = [];
    if (!items.length) return { ok, fallaron };

    const trips = await prisma.trip.findMany({ where: { id: { in: items.map((i) => i.tripId) } } });
    const porId = new Map(trips.map((t) => [t.id, t]));

    // Todos los destinos de la tanda, validados de una sola vez.
    const todosLosClientes = [...new Set(items.flatMap((i) => i.clientIds))];
    const clientes = await prisma.client.findMany({
        where: { id: { in: todosLosClientes } },
        select: { id: true, localidad: true, zone: true, partido: true }
    });
    const clientePorId = new Map(clientes.map((c) => [c.id, c]));
    const base = await ensureBaseClient(tenantId);
    const baseId = base ? base.id : null;

    // El usuario del celular se resuelve una vez por combinacion: los viajes de
    // una tanda suelen compartir reparto y chofer.
    const usuarios = new Map<string, any>();
    const usuarioDe = async (t: any) => {
        const k = [t.assignedMobileUser, t.reparto, t.driver].map((x) => String(x || '').trim()).join('|');
        if (!usuarios.has(k)) usuarios.set(k, await resolveRepartoUserForTrip(t, tenantId));
        return usuarios.get(k);
    };

    // 1) Se arma todo en memoria
    const rutasACrear: any[] = [];
    const validos: { tripId: number; clientIds: string[]; rutas: (string | null)[] }[] = [];
    for (const it of items) {
        const t = porId.get(it.tripId);
        if (!t) { fallaron.push({ tripId: it.tripId, status: 404, error: 'Viaje no encontrado' }); continue; }

        const faltan = it.clientIds.filter((id) => !clientePorId.has(id));
        if (faltan.length) {
            fallaron.push({
                tripId: it.tripId, status: 400,
                error: 'Hay clientes inexistentes o dados de baja en la lista',
                missingClientIds: faltan.slice(0, 20)
            });
            continue;
        }
        const usuario = await usuarioDe(t);
        if (!usuario) {
            fallaron.push({ tripId: it.tripId, status: 400, error: 'Asigna un reparto o chofer valido al viaje' });
            continue;
        }
        // El deposito va siempre ultimo: sin esa parada el viaje no puede
        // cerrarse solo con la hora real de vuelta.
        const lista = [...it.clientIds];
        // De que ruta es cada parada, en el mismo orden. El deposito que se
        // agrega al final no es de ninguna: el chofer vuelve una sola vez,
        // haya repartido para una ruta o para tres.
        const deQueRuta = Array.isArray(it.rutas) ? [...it.rutas] : [];
        if (lista.length && baseId && lista[lista.length - 1] !== baseId) {
            lista.push(baseId);
            if (deQueRuta.length) deQueRuta.push(null);
        }

        rutasACrear.push({ tenantId, date: new Date(t.date), driverId: usuario.id, status: 'PLANNED', tripId: t.id });
        validos.push({ tripId: it.tripId, clientIds: lista, rutas: deQueRuta });
    }
    if (!validos.length) return { ok, fallaron };

    // 2) Las rutas, de una
    const rutas: any[] = await (prisma.route as any).createManyAndReturn({ data: rutasACrear });
    const rutaPorTrip = new Map(rutas.map((r: any) => [r.tripId, r]));

    // 3) Las paradas, de una
    const paradas: any[] = [];
    for (const v of validos) {
        const ruta = rutaPorTrip.get(v.tripId);
        if (!ruta) continue;
        v.clientIds.forEach((clientId, idx) => {
            const deRuta = String((v as any).rutas?.[idx] ?? '').trim();
            paradas.push({
                routeId: ruta.id,
                clientId,
                sequence: idx + 1,
                status: 'PENDING',
                ruta: deRuta || null,
                isReturnToBase: baseId != null && clientId === baseId && idx === v.clientIds.length - 1
            });
        });
    }
    if (paradas.length) await prisma.stop.createMany({ data: paradas });

    // 4) La zona del viaje, si venia vacia. Se calcula con los clientes que ya
    //    estan en memoria, sin volver a preguntarle a la base.
    for (const v of validos) {
        const t = porId.get(v.tripId);
        if (String(t?.zone || '').trim()) continue;
        const comoParadas = v.clientIds.map((id, i) => ({ sequence: i + 1, client: clientePorId.get(id) }));
        try {
            const { zona } = zonaMayoritaria(comoParadas as any);
            if (zona) await prisma.trip.update({ where: { id: v.tripId }, data: { zone: zona, locality: zona } });
        } catch (_) { /* la zona es un extra, no corta la carga */ }
    }

    // 5) Un aviso por viaje, como cuando iban de a uno: a cada chofer le tiene
    //    que llegar el suyo.
    for (const v of validos) {
        const ruta = rutaPorTrip.get(v.tripId);
        if (!ruta) continue;
        try {
            if (ruta.driverId) {
                io.to(`driver:${ruta.driverId}`).emit('route:updated', {
                    routeId: ruta.id, tripId: v.tripId, type: 'stops_reordered', stopCount: v.clientIds.length
                });
            }
            io.emit('route:updated', { routeId: ruta.id, tripId: v.tripId, type: 'stops_reordered' });
            io.emit('trip:updated', { trip: { id: v.tripId } });
        } catch (_) { /* el aviso no corta la carga */ }
        ok.push({ tripId: v.tripId, routeId: ruta.id, stopCount: v.clientIds.length });
    }
    return { ok, fallaron };
}

app.post('/api/v1/trips/stops-bulk', async (req, res) => {
    const items: any[] = Array.isArray(req.body?.paradas) ? req.body.paradas : [];
    if (!items.length) return res.status(400).json({ error: 'Falta "paradas"' });
    if (items.length > 500) return res.status(400).json({ error: 'Maximo 500 viajes por tanda' });

    try {
        const limpios: { tripId: number; clientIds: string[]; rutas?: (string | null)[] }[] = [];
        const fallaron: any[] = [];
        for (const it of items) {
            const tripId = parseInt(it?.tripId, 10);
            if (!Number.isFinite(tripId)) {
                fallaron.push({ tripId: it?.tripId ?? null, status: 400, error: 'ID invalido' });
                continue;
            }
            limpios.push({
                tripId,
                clientIds: Array.isArray(it?.clientIds) ? it.clientIds.map(String).filter(Boolean) : [],
                // De que ruta es cada parada, en el mismo orden
                rutas: Array.isArray(it?.rutas) ? it.rutas : undefined
            });
        }

        // Quienes ya tienen ruta NO entran al camino rapido: ahi puede haber
        // progreso del chofer y eso lo maneja el procedimiento de siempre.
        const conRuta = await prisma.route.findMany({
            where: { tripId: { in: limpios.map((i) => i.tripId) } },
            select: { tripId: true }
        });
        const yaTienenRuta = new Set(conRuta.map((r) => r.tripId));

        const nuevos = limpios.filter((i) => !yaTienenRuta.has(i.tripId) && i.clientIds.length > 0);
        const resto = limpios.filter((i) => yaTienenRuta.has(i.tripId) || i.clientIds.length === 0);

        const r1 = await paradasDeViajesNuevos(nuevos, 'default-tenant');
        const ok = [...r1.ok];
        fallaron.push(...r1.fallaron);

        for (const it of resto) {
            const r = await guardarParadasDelViaje(it.tripId, it.clientIds, { forzar: false, rutas: it.rutas });
            if (r.ok) ok.push({ tripId: r.tripId, routeId: r.routeId, stopCount: r.stopCount });
            else fallaron.push({ tripId: r.tripId, status: r.status, ...r.body });
        }

        res.json({ total: items.length, guardados: ok.length, ok, fallaron, porCaminoRapido: r1.ok.length });
    } catch (e: any) {
        console.error('POST trips/stops-bulk:', e);
        res.status(500).json({ error: e?.message || 'Error guardando las paradas' });
    }
});

/** Inicio / fin de recorrido desde torre de control (operador), sin validar chofer. */
app.patch('/api/v1/trips/:tripId/recorrido-operador', async (req, res) => {
    try {
        const tripId = parseInt(req.params.tripId, 10);
        const { action } = req.body || {};
        if (!Number.isFinite(tripId) || (action !== 'start' && action !== 'end')) {
            return res.status(400).json({ error: 'Se requiere action: start | end' });
        }
        const route = await prisma.route.findUnique({ where: { tripId } });
        if (!route) {
            return res.status(400).json({
                error: 'No hay ruta vinculada. Guardá las paradas de entrega en el viaje (modal de edición).'
            });
        }
        const stopCount = await prisma.stop.count({ where: { routeId: route.id } });
        if (stopCount === 0) {
            return res.status(400).json({ error: 'Agregá al menos una parada antes de iniciar el viaje.' });
        }

        const now = new Date();
        if (action === 'start') {
            if (route.actualEndTime) {
                return res.status(400).json({ error: 'El recorrido ya fue finalizado' });
            }
            if (route.actualStartTime) {
                return res.status(400).json({ error: 'El recorrido ya fue iniciado' });
            }
            // Un chofer no puede estar en dos viajes a la vez. Por defecto se
            // frena y se avisa (el operador si ve el 409); si confirma, el
            // anterior se cierra con esta hora y este arranca.
            if (req.body?.cerrarAnterior === true) {
                const cierre = await cerrarViajeAnteriorDelChofer(prisma, tripId, now);
                for (const c of [cierre.cerrado, ...cierre.otrosCerrados]) {
                    if (!c) continue;
                    await normalizarViajeCerradoPorArranque(c.tripId);
                    io.emit('trip:updated', { tripId: c.tripId, hint: 'cerrado_por_arranque_siguiente' });
                    await logAction(req, 'UPDATE', 'trip', c.tripId,
                        `Cerrado ${now.toISOString()} por el operador al arrancar el viaje #${tripId}`,
                        { abiertoDesde: c.abiertoDesde }, { actualEndTime: now, status: 'COMPLETED' });
                }
            } else {
                const ocupado = await choferYaEnOtroViaje(tripId);
                if (ocupado) {
                    return res.status(409).json({
                        code: 'CHOFER_EN_OTRO_VIAJE',
                        error: avisoChoferOcupado(ocupado),
                        otroViaje: ocupado,
                        // La web puede reintentar con { action: 'start', cerrarAnterior: true }
                        sePuedeCerrarElAnterior: true
                    });
                }
            }
            const updated = await prisma.route.update({
                where: { id: route.id },
                data: { actualStartTime: now, status: 'IN_PROGRESS' }
            });
            await prisma.trip.update({
                where: { id: tripId },
                data: { status: 'OUT_OF_PLANT', startedAt: now }
            });
            // Propagar en tiempo real (igual que el arranque del chofer): sin esto,
            // el resto de la web y la app del chofer no se enteran hasta refrescar.
            io.emit('route:updated', { routeId: route.id, tripId, type: 'operator_started' });
            io.emit('trip:updated', { tripId });
            return res.json({ route: updated });
        }

        if (route.actualEndTime) {
            return res.status(400).json({ error: 'El recorrido ya fue finalizado' });
        }
        const stopsRows = await prisma.stop.findMany({ where: { routeId: route.id } });
        const allStopsCompleted =
            stopsRows.length > 0 && stopsRows.every((s) => s.status === 'COMPLETED');

        if (!route.actualStartTime) {
            if (!allStopsCompleted) {
                return res.status(400).json({
                    error: 'Iniciá el viaje o completá todas las paradas antes de cerrar'
                });
            }
            // Bug fix: filtramos timestamps fuera de rango razonable para evitar startAt = 1970
            // por una parada con dato corrupto, lo que producía duraciones de millones de minutos.
            const inferStart = (): Date => {
                const refMs = (route.date instanceof Date ? route.date.getTime() : new Date(route.date as any).getTime()) || now.getTime();
                const lowerBound = Math.min(refMs, now.getTime()) - 36 * 3600 * 1000;
                const upperBound = now.getTime() + 1000;
                const ms: number[] = [];
                for (const s of stopsRows) {
                    if (s.actualArrival) {
                        const t = new Date(s.actualArrival).getTime();
                        if (t >= lowerBound && t <= upperBound) ms.push(t);
                    }
                    if (s.actualDeparture) {
                        const t = new Date(s.actualDeparture).getTime();
                        if (t >= lowerBound && t <= upperBound) ms.push(t);
                    }
                }
                return ms.length > 0 ? new Date(Math.min(...ms)) : now;
            };
            const startAt = inferStart();
            const updated = await prisma.route.update({
                where: { id: route.id },
                data: { actualStartTime: startAt, actualEndTime: now, status: 'COMPLETED' }
            });
            await prisma.trip.update({
                where: { id: tripId },
                // returnTime tambien: los otros dos caminos de cierre lo escriben y el Motor de Costos lo usa cuando el viaje no tiene GPS.
                data: { status: 'COMPLETED', completedAt: now, returnTime: now }
            });
            // Protocolo de cierre: paradas en orden de horario, cerradas las que
            // tienen las dos horas, ventana ajustada a las paradas.
            await normalizarViajeAlCerrar(prisma, route.id).catch((e: any) =>
                console.warn('[cierre] no se pudo normalizar la ruta ' + route.id + ':', e?.message || e));
            io.emit('route:updated', { routeId: route.id, tripId, type: 'operator_finished' });
            io.emit('trip:updated', { tripId });
            return res.json({ route: updated });
        }
        const updated = await prisma.route.update({
            where: { id: route.id },
            data: { actualEndTime: now, status: 'COMPLETED' }
        });
        await prisma.trip.update({
            where: { id: tripId },
            // returnTime tambien: los otros dos caminos de cierre lo escriben y el Motor de Costos lo usa cuando el viaje no tiene GPS.
            data: { status: 'COMPLETED', completedAt: now, returnTime: now }
        });
        // El chofer marco la llegada al deposito y el operador cerro el viaje antes
        // de que tocara "Finalizar": la parada quedaba "En la parada" para siempre.
        await cerrarParadaDepositoEnLlegada(route.id, now);
        // Protocolo de cierre. Va DESPUES de cerrar el deposito, para que la
        // ventana se calcule con su hora de salida ya cargada.
        await normalizarViajeAlCerrar(prisma, route.id).catch((e: any) =>
            console.warn('[cierre] no se pudo normalizar la ruta ' + route.id + ':', e?.message || e));
        io.emit('route:updated', { routeId: route.id, tripId, type: 'operator_finished' });
        io.emit('trip:updated', { tripId });
        return res.json({ route: updated });
    } catch (e: any) {
        console.error('PATCH trips recorrido-operador:', e);
        res.status(500).json({ error: e?.message || 'Error al actualizar recorrido' });
    }
});

app.delete('/api/v1/trips/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const before = await prisma.trip.findUnique({ where: { id } });
        await prisma.tripLocation.deleteMany({ where: { tripId: id } });
        await (prisma as any).tripStop.deleteMany({ where: { tripId: id } });
        const linked = await prisma.route.findUnique({ where: { tripId: id } });
        if (linked) {
            // Marcar DeviceLocations del recorrido como inactivas (conservar para historial)
            await prisma.deviceLocation.updateMany({
                where: { routeId: linked.id, isActive: true },
                data: { isActive: false }
            });
            await prisma.stop.deleteMany({ where: { routeId: linked.id } });
            await prisma.route.delete({ where: { id: linked.id } });
        }
        await prisma.trip.delete({ where: { id } });
        res.json({ success: true });
        io.emit('trip:deleted', { id });
        logAction(req, 'DELETE', 'trip', id, before?.driver || String(id), before, null)
            .catch((e: any) => console.error('logAction DELETE trip:', e?.message || e));
        // Si este tenia la tarifa del dia, pasa al otro viaje de ese chofer.
        recalcularTarifasDe(req, [before]).catch(() => {});
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

/** Borra muchos viajes de una sola vez. Borrar de a uno desde el navegador era
 *  un pedido HTTP y unas siete consultas por viaje: con 4000 viajes eso son
 *  miles de idas y vueltas y varios minutos sin que la pantalla diga nada.
 *  Aca se hace por lotes con deleteMany, que es una consulta por tabla.
 *  POST /api/v1/trips/bulk-delete { ids: [1,2,3] } */
app.post('/api/v1/trips/bulk-delete', async (req: any, res: any) => {
    const pedidos: number[] = Array.isArray(req.body?.ids)
        ? req.body.ids.map((x: any) => parseInt(x)).filter((n: number) => Number.isFinite(n))
        : [];
    const ids: number[] = [...new Set<number>(pedidos)];
    if (!ids.length) return res.status(400).json({ error: 'Falta "ids" (lista de numeros)' });

    try {
        const total = { viajes: 0, rutas: 0, paradas: 0, paradasDelViaje: 0, marcasGps: 0, ubicaciones: 0 };
        // Los tercerizados que se van: despues hay que pasar su tarifa del dia
        // al viaje que le quede a ese chofer.
        const tercerizadosQueSeVan = await prisma.trip.findMany({
            where: { id: { in: ids }, contractType: { equals: 'Tercerizado', mode: 'insensitive' } },
            select: { id: true, driver: true, date: true, contractType: true }
        });
        // En lotes, para no armar un IN gigante en una sola consulta.
        const LOTE = 400;
        for (let i = 0; i < ids.length; i += LOTE) {
            const lote = ids.slice(i, i + LOTE);
            const rutas = await prisma.route.findMany({ where: { tripId: { in: lote } }, select: { id: true } });
            const rutaIds = rutas.map((r) => r.id);

            if (rutaIds.length) {
                // Las marcas de GPS se conservan para el historial: solo se
                // desactivan, igual que al borrar un viaje de a uno.
                const gps = await prisma.deviceLocation.updateMany({
                    where: { routeId: { in: rutaIds }, isActive: true }, data: { isActive: false }
                });
                total.marcasGps += gps.count;
                total.paradas += (await prisma.stop.deleteMany({ where: { routeId: { in: rutaIds } } })).count;
                total.rutas += (await prisma.route.deleteMany({ where: { id: { in: rutaIds } } })).count;
            }
            total.ubicaciones += (await prisma.tripLocation.deleteMany({ where: { tripId: { in: lote } } })).count;
            total.paradasDelViaje += (await (prisma as any).tripStop.deleteMany({ where: { tripId: { in: lote } } })).count;
            total.viajes += (await prisma.trip.deleteMany({ where: { id: { in: lote } } })).count;
        }

        res.json({ success: true, pedidos: ids.length, ...total });
        io.emit('trips:bulkDeleted', { ids, total });
        // Una sola entrada de auditoria con el resumen, no una por viaje.
        logAction(req, 'DELETE', 'trip', 0, `${total.viajes} viajes (borrado masivo)`,
            { ids, pedidos: ids.length }, total)
            .catch((e: any) => console.error('logAction bulk-delete:', e?.message || e));
        recalcularTarifasDe(req, tercerizadosQueSeVan).catch(() => {});
    } catch (e: any) {
        console.error('bulk-delete trips:', e);
        res.status(500).json({ error: e?.message || 'Error borrando los viajes' });
    }
});

// Trip Tracking & Stops — Paradas con lat/lng desde Client si no se envían
app.get('/api/v1/trips/:id/stops', async (req, res) => {
    try {
        const tripId = parseInt(req.params.id);
        const stops = await (prisma as any).tripStop.findMany({
            where: { tripId },
            orderBy: { sequence: 'asc' }
        });
        res.json(stops);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/v1/trips/:id/stops', async (req, res) => {
    const tripId = parseInt(req.params.id);
    const { stops } = req.body; // Array of { name, clientId?, latitude?, longitude? }
    
    try {
        await (prisma as any).tripStop.deleteMany({ where: { tripId } });
        const data: any[] = [];
        for (let idx = 0; idx < (stops || []).length; idx++) {
            const s = stops[idx];
            let lat = s.latitude;
            let lng = s.longitude;
            if ((lat == null || lng == null) && s.clientId) {
                const client = await prisma.client.findUnique({ where: { id: s.clientId } });
                if (client) {
                    lat = client.latitude ?? undefined;
                    lng = client.longitude ?? undefined;
                }
            }
            data.push({
                tripId,
                name: s.name || 'Sin nombre',
                sequence: idx + 1,
                clientId: s.clientId || null,
                latitude: lat ?? null,
                longitude: lng ?? null
            });
        }
        if (data.length > 0) {
            await (prisma as any).tripStop.createMany({ data });
        }
        res.json({ success: true, count: data.length });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.patch('/api/v1/trips/:id/stops/:stopId', async (req, res) => {
    try {
        const stop = await (prisma as any).tripStop.update({
            where: { id: parseInt(req.params.stopId) },
            data: req.body
        });
        res.json(stop);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/v1/trips/:id/location', async (req, res) => {
    try {
        const { latitude, longitude } = req.body;
        await (prisma as any).tripLocation.create({
            data: {
                tripId: parseInt(req.params.id),
                latitude,
                longitude
            }
        });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/v1/trips/:id/monitoring', async (req, res) => {
    try {
        const trip = await prisma.trip.findUnique({
            where: { id: parseInt(req.params.id) },
            include: { 
                stops: { orderBy: { sequence: 'asc' } },
                locations: { orderBy: { timestamp: 'desc' }, take: 100 }
            }
        });
        res.json(trip);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Flota: última ubicación por viaje activo (para mapa en tiempo real)
// + última posición por dispositivo desde la app chofer (DeviceLocation → POST /tracking/location)
app.get('/api/v1/fleet/locations', async (req, res) => {
    try {
        const dayNow = new Date();
        const dayStart = new Date(dayNow.getFullYear(), dayNow.getMonth(), dayNow.getDate(), 0, 0, 0, 0);
        const dayEnd = new Date(dayNow.getFullYear(), dayNow.getMonth(), dayNow.getDate(), 23, 59, 59, 999);

        const trips = await prisma.trip.findMany({
            where: {
                status: { in: ['PENDING', 'OUT_OF_PLANT'] },
                date: { gte: dayStart, lte: dayEnd }
            },
            include: {
                locations: { orderBy: { timestamp: 'desc' }, take: 1 }
            },
            orderBy: { date: 'desc' },
            take: 50
        });
        const result: any[] = trips.map((t: any) => ({
            tripId: t.id,
            driver: t.driver,
            vehicle: t.vehicle,
            status: t.status,
            reparto: t.reparto,
            source: 'trip',
            lastLocation: t.locations?.[0]
                ? { latitude: t.locations[0].latitude, longitude: t.locations[0].longitude, timestamp: t.locations[0].timestamp }
                : null
        }));

        const since1h = new Date(Date.now() - 60 * 60000);
        // Solo el ultimo punto de cada celular. Antes traia TODOS los puntos de
        // la ultima hora (miles, cada 8 s y por cada pantalla abierta) para
        // quedarse con uno por celular.
        const recentDev = await prisma.$queryRaw<any[]>`
            SELECT DISTINCT ON ("deviceId") *
            FROM "DeviceLocation"
            WHERE "isActive" = true AND timestamp >= (${since1h}::timestamptz AT TIME ZONE 'UTC')
            ORDER BY "deviceId", timestamp DESC
        `;
        const latestByDevice = new Map<string, any>();
        for (const r of recentDev) {
            if (!latestByDevice.has(r.deviceId)) latestByDevice.set(r.deviceId, r);
        }

        const driversForMap = await prisma.user.findMany({ where: { role: 'DRIVER' } });
        const driverIdByLabel = new Map<string, string>();
        for (const d of driversForMap) {
            driverIdByLabel.set(d.username.toLowerCase(), d.id);
            driverIdByLabel.set(d.fullName.toLowerCase(), d.id);
        }

        // B9 fix: antes este loop hacia 1-2 queries `prisma.route.findFirst` por device.
        // Con 50 choferes activos eran ~100 queries en CADA poll de Torre de Control (cada 10s).
        // Ahora juntamos todos los driverIds y hacemos UNA sola query con `IN`, despues
        // armamos un Map en memoria.
        const inferredDriverIds = new Set<string>();
        const deviceLookup: Array<{ r: typeof recentDev[number]; uidFromLabel: string | null; uidFromR: string | null }> = [];
        for (const r of latestByDevice.values()) {
            const labelKey = (r.deviceLabel || '').trim().toLowerCase();
            const uidFromLabel = labelKey ? driverIdByLabel.get(labelKey) || null : null;
            const uidFromR = r.driverId || null;
            if (uidFromLabel) inferredDriverIds.add(uidFromLabel);
            if (uidFromR) inferredDriverIds.add(uidFromR);
            deviceLookup.push({ r, uidFromLabel, uidFromR });
        }

        const routeByDriverId = new Map<string, number>();
        if (inferredDriverIds.size > 0) {
            const routesToday = await prisma.route.findMany({
                where: {
                    driverId: { in: Array.from(inferredDriverIds) },
                    date: { gte: dayStart, lte: dayEnd },
                    // Solo rutas que NO han finalizado: si la ruta ya cerró (actualEndTime != null)
                    // o está marcada COMPLETED, no la asociamos al GPS — así el mapa deja de
                    // dibujar la polilínea cuando el chofer terminó su recorrido.
                    actualEndTime: null,
                    NOT: { status: 'COMPLETED' }
                },
                orderBy: { id: 'desc' }
            });
            // Tomamos la ruta de mayor id por chofer (equivalente a findFirst desc por id)
            for (const rt of routesToday) {
                if (rt.driverId && !routeByDriverId.has(rt.driverId)) {
                    routeByDriverId.set(rt.driverId, rt.id);
                }
            }
        }

        // Si el dispositivo trae r.routeId fijo (no inferido), verificamos también que
        // esa ruta no esté completada — sino no la usamos como plannedRouteId.
        const explicitRouteIds = [
            ...new Set(
                deviceLookup
                    .map((d) => d.r.routeId)
                    .filter((id): id is number => id != null && Number.isFinite(Number(id)))
            )
        ];
        const completedExplicitRouteIds = new Set<number>();
        if (explicitRouteIds.length > 0) {
            const explicitRoutes = await prisma.route.findMany({
                where: { id: { in: explicitRouteIds } },
                select: { id: true, status: true, actualEndTime: true }
            });
            for (const er of explicitRoutes) {
                if (er.status === 'COMPLETED' || er.actualEndTime != null) {
                    completedExplicitRouteIds.add(er.id);
                }
            }
        }

        for (const { r, uidFromLabel, uidFromR } of deviceLookup) {
            let inferredRouteId: number | null = null;
            if (uidFromLabel) inferredRouteId = routeByDriverId.get(uidFromLabel) ?? null;
            if (inferredRouteId == null && uidFromR) inferredRouteId = routeByDriverId.get(uidFromR) ?? null;
            // Si r.routeId apunta a una ruta completada, lo ignoramos.
            const rawExplicit = r.routeId != null ? Number(r.routeId) : null;
            const explicitRouteId =
                rawExplicit != null && !completedExplicitRouteIds.has(rawExplicit) ? rawExplicit : null;
            const plannedRouteId = explicitRouteId != null ? explicitRouteId : inferredRouteId;
            result.push({
                tripId: `gps-${r.deviceId}`,
                driver: r.deviceLabel || r.deviceId,
                vehicle: 'App seguimiento',
                status: 'OUT_OF_PLANT',
                reparto: 'GPS',
                source: 'device',
                plannedRouteId,
                routeId: plannedRouteId,
                driverId: r.driverId ?? null,
                offRouteMeters: r.offRouteMeters ?? null,
                lastLocation: {
                    latitude: r.latitude,
                    longitude: r.longitude,
                    timestamp: r.timestamp,
                    offRouteMeters: r.offRouteMeters ?? null
                }
            });
        }

        const plannedIds = [...new Set(result.map((row: any) => row.plannedRouteId).filter((id: any) => id != null && Number.isFinite(Number(id))).map((id: any) => Number(id)))];
        let nextByRouteId = new Map<
            number,
            { stopId: number; sequence: number; name: string; lat: number; lng: number }
        >();
        // Con la misma consulta sacamos de que reparto es cada telefono y cuanto
        // lleva hecho. Antes el mapa mostraba todos los chips con la palabra
        // "GPS" porque el nombre del reparto no viajaba hasta la pantalla.
        const metaByRouteId = new Map<
            number,
            { reparto: string | null; driver: string | null; tripId: number | null;
              stopsTotal: number; stopsDone: number; stopsFailed: number }
        >();
        if (plannedIds.length > 0) {
            const routesToday = await prisma.route.findMany({
                where: { id: { in: plannedIds } },
                include: {
                    stops: { orderBy: { sequence: 'asc' }, include: { client: true } },
                    trip: { select: { id: true, reparto: true, driver: true } }
                }
            });
            for (const rt of routesToday) {
                const next = rt.stops.find(
                    (s) =>
                        s.status !== 'COMPLETED' &&
                        s.client?.latitude != null &&
                        s.client?.longitude != null
                );
                if (next) {
                    nextByRouteId.set(rt.id, {
                        stopId: next.id,
                        sequence: next.sequence,
                        name: (next.client?.name || `Parada ${next.sequence}`).toString(),
                        lat: Number(next.client!.latitude),
                        lng: Number(next.client!.longitude)
                    });
                }
                metaByRouteId.set(rt.id, {
                    reparto: rt.trip?.reparto ?? null,
                    driver: rt.trip?.driver ?? null,
                    tripId: rt.trip?.id ?? null,
                    stopsTotal: rt.stops.length,
                    stopsDone: rt.stops.filter((s) => s.status === 'COMPLETED').length,
                    stopsFailed: rt.stops.filter((s) => s.status === 'UNDELIVERABLE').length
                });
            }
        }
        for (const row of result as any[]) {
            if (row.plannedRouteId == null) continue;
            const rid = Number(row.plannedRouteId);
            if (nextByRouteId.has(rid)) row.nextPlannedStop = nextByRouteId.get(rid);
            const meta = metaByRouteId.get(rid);
            if (!meta) continue;
            row.stopsTotal = meta.stopsTotal;
            row.stopsDone = meta.stopsDone;
            row.stopsFailed = meta.stopsFailed;
            // Un telefono se mostraba como reparto "GPS" y chofer "Reparto 6".
            // El nombre de verdad esta en el viaje: R6, y el chofer que lo hace.
            if (row.source === 'device') {
                if (meta.reparto) row.reparto = meta.reparto;
                if (meta.driver) {
                    row.deviceLabel = row.driver;   // "Reparto 6", como lo nombro el celular
                    row.driver = meta.driver;
                }
                if (meta.tripId != null) row.realTripId = meta.tripId;
            }
        }

        res.json(result);
    } catch (e: any) {
        res.status(500).json({ error: (e as Error).message });
    }
});

// Listado de choferes (usuarios con rol DRIVER) para asignar en repartos
app.get('/api/v1/drivers', async (req, res) => {
    try {
        const users = await prisma.user.findMany({
            where: { role: 'DRIVER' },
            select: { id: true, fullName: true, username: true }
        });
        res.json(users);
    } catch (e: any) {
        res.status(500).json({ error: (e as Error).message });
    }
});

// Gestión de usuarios (credenciales) desde planificación
app.get('/api/v1/users', async (req, res) => {
    try {
        const roleRaw = String(req.query.role || '').trim().toUpperCase();
        const q = String(req.query.q || '').trim();
        const where: any = {
            tenantId: 'default-tenant'
        };
        if (roleRaw) where.role = roleRaw;
        // Las personas dadas de baja no se devuelven salvo que se pidan: es lo
        // que hace que dejen de aparecer en los desplegables y en Personal.
        if (req.query.incluirBajas !== '1') where.active = { not: false };
        if (q) {
            where.OR = [
                { username: { contains: q } },
                { fullName: { contains: q } }
            ];
        }
        const users = await (prisma as any).user.findMany({
            where,
            orderBy: [{ role: 'asc' }, { username: 'asc' }],
            select: {
                id: true, username: true, fullName: true, role: true,
                payType: true, contractType: true, tenantId: true, createdAt: true,
                providerId: true, active: true,
                provider: { select: { id: true, name: true } }
            }
        });
        res.json(users);
    } catch (e: any) {
        res.status(500).json({ error: (e as Error).message });
    }
});

// ── PROVIDERS API ────────────────────────────────────────────────────────
/** Lista todos los proveedores tercerizados. */
app.get('/api/v1/providers', async (_req, res) => {
    try {
        const providers = await (prisma as any).provider.findMany({
            where: { tenantId: 'default-tenant' },
            orderBy: { name: 'asc' },
            include: {
                _count: { select: { users: true } }
            }
        });
        res.json(providers);
    } catch (e: any) {
        console.error('GET /providers:', e);
        res.status(500).json({ error: (e as Error).message });
    }
});

app.post('/api/v1/providers', async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim().toUpperCase();
        if (!name) return res.status(400).json({ error: 'name es obligatorio' });
        await prisma.tenant.upsert({
            where: { id: 'default-tenant' },
            update: {},
            create: { id: 'default-tenant', name: 'Real de Catorce' }
        });
        const data: any = {
            tenantId: 'default-tenant',
            name,
            active: true,
        };
        if (req.body?.cuit) data.cuit = String(req.body.cuit).trim();
        if (req.body?.phone) data.phone = String(req.body.phone).trim();
        if (req.body?.email) data.email = String(req.body.email).trim();
        if (req.body?.notes) data.notes = String(req.body.notes).trim();
        const created = await (prisma as any).provider.create({ data });
        await logAction(req, 'CREATE', 'provider', created.id, created.name, null, created);
        res.status(201).json(created);
    } catch (e: any) {
        if (e?.code === 'P2002') return res.status(409).json({ error: 'Ya existe un proveedor con ese nombre' });
        console.error('POST /providers:', e);
        res.status(500).json({ error: (e as Error).message });
    }
});

app.patch('/api/v1/providers/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });
        const data: any = {};
        if (req.body?.name !== undefined) {
            const name = String(req.body.name || '').trim().toUpperCase();
            if (!name) return res.status(400).json({ error: 'name no puede estar vacío' });
            data.name = name;
        }
        if (req.body?.cuit !== undefined) data.cuit = req.body.cuit ? String(req.body.cuit).trim() : null;
        if (req.body?.phone !== undefined) data.phone = req.body.phone ? String(req.body.phone).trim() : null;
        if (req.body?.email !== undefined) data.email = req.body.email ? String(req.body.email).trim() : null;
        if (req.body?.notes !== undefined) data.notes = req.body.notes ? String(req.body.notes).trim() : null;
        if (req.body?.active !== undefined) data.active = Boolean(req.body.active);
        if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Sin cambios' });
        const updated = await (prisma as any).provider.update({ where: { id }, data });
        await logAction(req, 'UPDATE', 'provider', id, updated.name, null, updated);
        res.json(updated);
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Proveedor no encontrado' });
        if (e?.code === 'P2002') return res.status(409).json({ error: 'Ya existe un proveedor con ese nombre' });
        res.status(500).json({ error: (e as Error).message });
    }
});

app.delete('/api/v1/providers/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });
        // Si tiene choferes/auxiliares asignados, primero los desasociamos
        await (prisma as any).user.updateMany({ where: { providerId: id }, data: { providerId: null } });
        const deleted = await (prisma as any).provider.delete({ where: { id } });
        await logAction(req, 'DELETE', 'provider', id, deleted.name, deleted, null);
        res.json({ success: true });
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Proveedor no encontrado' });
        res.status(500).json({ error: (e as Error).message });
    }
});

/** Da de baja a una persona del catalogo: deja de ofrecerse y no se puede
 *  volver a crear con ese nombre, pero no se borra nada. Los viajes donde
 *  estuvo cargada quedan intactos, y si vuelve se la reactiva con lo que ya
 *  tenia identificado.
 *  POST /api/v1/users/:id/baja  y  POST /api/v1/users/:id/alta */
app.post('/api/v1/users/:id/baja', async (req: any, res: any) => {
    try {
        const u = await prisma.user.findUnique({ where: { id: String(req.params.id) } });
        if (!u) return res.status(404).json({ error: 'No existe esa persona' });
        if (!['CHOFER', 'AUXILIAR', 'DRIVER'].includes(String(u.role || '').toUpperCase())) {
            return res.status(400).json({ error: 'Solo se dan de baja fichas de personal' });
        }
        const despues = await prisma.user.update({ where: { id: u.id }, data: { active: false } });
        await logAction(req, 'UPDATE', 'user', 0, `${u.fullName || u.username} (baja)`, u, despues);
        res.json({ ok: true, nombre: u.fullName || u.username, activo: false });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/v1/users/:id/alta', async (req: any, res: any) => {
    try {
        const u = await prisma.user.findUnique({ where: { id: String(req.params.id) } });
        if (!u) return res.status(404).json({ error: 'No existe esa persona' });
        const despues = await prisma.user.update({ where: { id: u.id }, data: { active: true } });
        await logAction(req, 'UPDATE', 'user', 0, `${u.fullName || u.username} (alta)`, u, despues);
        res.json({ ok: true, nombre: u.fullName || u.username, activo: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/v1/users', async (req, res) => {
    try {
        const username = String(req.body?.username || '').trim();
        const password = String(req.body?.password || '').trim();
        const fullName = String(req.body?.fullName || username).trim();
        const role = String(req.body?.role || 'DRIVER').trim().toUpperCase();

        if (!username) return res.status(400).json({ error: 'username es obligatorio' });
        if (!['DRIVER', 'ADMIN', 'CHOFER', 'AUXILIAR'].includes(role)) {
            return res.status(400).json({ error: 'role inválido (usar DRIVER, ADMIN, CHOFER o AUXILIAR)' });
        }
        // Solo DRIVER y ADMIN requieren password real (loguean en el sistema).
        // CHOFER y AUXILIAR son catálogos de personas: sin login.
        const requiresPassword = role === 'DRIVER' || role === 'ADMIN';
        if (requiresPassword && !password) {
            return res.status(400).json({ error: 'password es obligatorio para DRIVER/ADMIN' });
        }

        // Si esa persona esta dada de baja, no se crea de nuevo ni se revive
        // sin querer: se avisa, y quien corresponda la reactiva desde Personal.
        const yaEstaba = await prisma.user.findFirst({
            where: {
                active: false,
                OR: [{ username: { equals: username, mode: 'insensitive' } },
                     { fullName: { equals: fullName, mode: 'insensitive' } }]
            },
            select: { id: true, username: true, fullName: true, role: true }
        });
        if (yaEstaba && req.body?.reactivar !== true) {
            return res.status(409).json({
                error: `${yaEstaba.fullName || yaEstaba.username} está dado de baja. Si volvió, reactivalo desde Personal.`,
                dadoDeBaja: yaEstaba
            });
        }
        if (yaEstaba && req.body?.reactivar === true) {
            const revivido = await prisma.user.update({ where: { id: yaEstaba.id }, data: { active: true } });
            await logAction(req, 'UPDATE', 'user', 0, `${revivido.fullName} (alta)`, yaEstaba, revivido);
            return res.json(revivido);
        }

        await prisma.tenant.upsert({
            where: { id: 'default-tenant' },
            update: {},
            create: { id: 'default-tenant', name: 'Real de Catorce' }
        });

        // payType opcional para CHOFER/AUXILIAR: FIJO | JORNAL
        let payType: string | null = null;
        if (req.body?.payType) {
            const pt = String(req.body.payType).trim().toUpperCase();
            if (['FIJO', 'JORNAL'].includes(pt)) payType = pt;
        }
        // Para las fichas de chofer: PROPIO | TERCERIZADO (null = sin identificar)
        let contractType: string | null = null;
        if (req.body?.contractType) {
            const ct = String(req.body.contractType).trim().toUpperCase();
            if (['PROPIO', 'TERCERIZADO'].includes(ct)) contractType = ct;
        }
        const user = await prisma.user.create({
            data: {
                username,
                password: requiresPassword ? await hashPassword(password) : '-',
                fullName: fullName || username,
                role,
                payType,
                contractType,
                tenantId: 'default-tenant'
            },
            select: { id: true, username: true, fullName: true, role: true, payType: true, contractType: true, tenantId: true, createdAt: true }
        });
        await logAction(req, 'CREATE', 'user', user.id, user.username, null, { username: user.username, role: user.role });
        res.status(201).json(user);
    } catch (e: any) {
        if (e?.code === 'P2002') return res.status(409).json({ error: 'El usuario ya existe' });
        res.status(500).json({ error: (e as Error).message });
    }
});

app.patch('/api/v1/users/:id/password', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const password = String(req.body?.password || '').trim();
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });
        if (!password) return res.status(400).json({ error: 'password es obligatorio' });

        const existing = await prisma.user.findUnique({ where: { id }, select: { id: true } });
        if (!existing) return res.status(404).json({ error: 'Usuario no encontrado' });

        await prisma.user.update({ where: { id }, data: { password: await hashPassword(password) } });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: (e as Error).message });
    }
});

app.patch('/api/v1/users/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        const fullNameRaw = req.body?.fullName;
        const roleRaw = req.body?.role;
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });

        const data: any = {};
        if (fullNameRaw !== undefined) {
            const fullName = String(fullNameRaw || '').trim();
            if (!fullName) return res.status(400).json({ error: 'fullName no puede estar vacío' });
            data.fullName = fullName;
        }
        if (roleRaw !== undefined) {
            const role = String(roleRaw || '').trim().toUpperCase();
            if (!['DRIVER', 'ADMIN', 'BLOCKED', 'CHOFER', 'AUXILIAR'].includes(role)) {
                return res.status(400).json({ error: 'role inválido (usar DRIVER, ADMIN, BLOCKED, CHOFER o AUXILIAR)' });
            }
            data.role = role;
        }
        if (req.body?.payType !== undefined) {
            const raw = req.body.payType;
            if (raw == null || raw === '') {
                data.payType = null;
            } else {
                const pt = String(raw).trim().toUpperCase();
                if (!['FIJO', 'JORNAL'].includes(pt)) {
                    return res.status(400).json({ error: 'payType inválido (FIJO | JORNAL)' });
                }
                data.payType = pt;
            }
        }
        if (req.body?.providerId !== undefined) {
            const raw = req.body.providerId;
            data.providerId = (raw == null || raw === '') ? null : String(raw).trim();
            // Si se le pone proveedor, es tercerizado: no hace falta marcarlo aparte
            if (data.providerId && req.body?.contractType === undefined) data.contractType = 'TERCERIZADO';
        }
        if (req.body?.contractType !== undefined) {
            const raw = req.body.contractType;
            if (raw == null || raw === '') {
                data.contractType = null;
            } else {
                const ct = String(raw).trim().toUpperCase();
                if (!['PROPIO', 'TERCERIZADO'].includes(ct)) {
                    return res.status(400).json({ error: 'contractType invalido (PROPIO | TERCERIZADO)' });
                }
                data.contractType = ct;
                // Propio no lleva proveedor
                if (ct === 'PROPIO' && req.body?.providerId === undefined) data.providerId = null;
            }
        }
        if (Object.keys(data).length === 0) return res.status(400).json({ error: 'Sin cambios para actualizar' });

        const user = await (prisma as any).user.update({
            where: { id },
            data,
            select: {
                id: true, username: true, fullName: true, role: true,
                payType: true, contractType: true, tenantId: true, createdAt: true,
                providerId: true,
                provider: { select: { id: true, name: true } }
            }
        });
        res.json(user);
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Usuario no encontrado' });
        res.status(500).json({ error: (e as Error).message });
    }
});

app.patch('/api/v1/users/:id/block', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });
        const blocked = Boolean(req.body?.blocked);
        let role = blocked ? 'BLOCKED' : String(req.body?.role || 'DRIVER').trim().toUpperCase();
        // Al reactivar se devuelve el rol que tenia. Antes CHOFER y AUXILIAR no
        // estaban en la lista y se convertian en DRIVER, que es otra cosa.
        if (!['DRIVER', 'ADMIN', 'CHOFER', 'AUXILIAR'].includes(role) && !blocked) role = 'DRIVER';

        const user = await prisma.user.update({
            where: { id },
            data: { role },
            select: { id: true, username: true, fullName: true, role: true, tenantId: true, createdAt: true }
        });
        res.json(user);
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Usuario no encontrado' });
        res.status(500).json({ error: (e as Error).message });
    }
});

app.delete('/api/v1/users/:id', async (req, res) => {
    try {
        const id = String(req.params.id || '').trim();
        if (!id) return res.status(400).json({ error: 'id es obligatorio' });
        await prisma.user.delete({ where: { id } });
        res.json({ success: true });
    } catch (e: any) {
        if (e?.code === 'P2025') return res.status(404).json({ error: 'Usuario no encontrado' });
        res.status(500).json({ error: (e as Error).message });
    }
});

// ── CATALOGOS DEL FORMULARIO DE VIAJE ─────────────────────────────────────
// Las listas que ofrece cada desplegable al crear un viaje. Se editan desde
// Ajustes, asi que van con sesion (no con la clave de servicio).

/** Solo estos campos se pueden tocar: el resto son valores de los que depende
 *  el sistema (Propio/Tercerizado, APP/MANUAL) o salen de otro modulo. */
const CAMPOS_DE_CATALOGO: Record<string, string> = {
    businessUnit: 'Unidad de negocio',
    vehicleType: 'Tipo de vehiculo'
};

/** Client.businessUnits es un JSON con [{unidad, reparto}]. Viene de carga a
 *  mano, asi que puede estar vacio, mal formado o no ser una lista: nunca
 *  tiene que tirar abajo el pedido. */
function leerUnidadesDelCliente(valor: any): any[] {
    if (!valor) return [];
    try {
        const v = typeof valor === 'string' ? JSON.parse(valor) : valor;
        return Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : [];
    } catch (_) {
        return [];
    }
}

/** Cuantos viajes usa cada valor. Con desde/hasta se acota al periodo.
 *  GET /api/v1/catalogos/uso?campo=businessUnit */
app.get('/api/v1/catalogos/uso', async (req: any, res: any) => {
    const campo = String(req.query.campo || '');
    if (!CAMPOS_DE_CATALOGO[campo]) return res.status(400).json({ error: 'Campo no editable' });
    try {
        const where: any = {};
        if (req.query.desde && req.query.hasta) {
            where.date = { gte: utcDayRange(String(req.query.desde)).start, lte: utcDayRange(String(req.query.hasta)).end };
        }
        const filas = await prisma.trip.groupBy({
            by: [campo as any],
            where,
            _count: { _all: true }
        });
        // Un viaje puede llevar varias unidades separadas por coma ("DMC, SAE"):
        // cada una suma 1, asi que el total puede superar la cantidad de viajes.
        const porValor = new Map<string, number>();
        for (const f of filas as any[]) {
            const bruto = String(f[campo] || '');
            const partes = campo === 'businessUnit'
                ? bruto.split(',').map((x) => x.trim()).filter(Boolean)
                : [bruto.trim()].filter(Boolean);
            for (const p of partes) porValor.set(p, (porValor.get(p) || 0) + f._count._all);
        }
        // La unidad de negocio tambien vive en la ficha de cada cliente
        // (Client.businessUnits). Si solo se contaran los viajes, borrar una
        // unidad la dejaria viva en los clientes y volveria a aparecer sola en
        // el proximo viaje que se arme desde ahi.
        const porCliente = new Map<string, number>();
        if (campo === 'businessUnit') {
            const clientes = await prisma.client.findMany({
                where: { businessUnits: { not: null } },
                select: { businessUnits: true }
            });
            for (const c of clientes) {
                const vistas = new Set<string>();
                for (const b of leerUnidadesDelCliente(c.businessUnits)) {
                    const u = String(b?.unidad || '').trim();
                    if (u) vistas.add(u.toUpperCase());
                }
                for (const u of vistas) porCliente.set(u, (porCliente.get(u) || 0) + 1);
            }
        }

        const nombres = new Set<string>([...porValor.keys(), ...porCliente.keys()]);
        const uso = [...nombres]
            .map((valor) => ({
                valor,
                viajes: porValor.get(valor) || porValor.get(valor.toUpperCase()) || 0,
                clientes: porCliente.get(valor.toUpperCase()) || 0
            }))
            .sort((a, b) => (b.viajes + b.clientes) - (a.viajes + a.clientes));
        res.json({ campo, uso, total: uso.reduce((n: number, x: any) => n + x.viajes, 0) });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

/** Guarda la lista de opciones de un catalogo.
 *  POST /api/v1/catalogos/guardar { campo: 'businessUnit', opciones: [...] }
 *
 *  Es el UNICO lugar por donde se escribe el catalogo. Vive bajo /catalogos a
 *  proposito: ese prefijo ya pide sesion, y sobre todo el codigo viejo que
 *  anda dando vueltas en las pestanas abiertas no sabe que existe, asi que no
 *  puede devolver una lista vieja y pisar lo que alguien acaba de borrar. */
app.post('/api/v1/catalogos/guardar', async (req: any, res: any) => {
    const campo = String(req.body?.campo || '');
    const clave = ({ businessUnit: 'business_units', vehicleType: 'vehicle_types' } as Record<string, string>)[campo];
    if (!clave) return res.status(400).json({ error: 'Campo no editable' });
    if (!Array.isArray(req.body?.opciones)) return res.status(400).json({ error: 'Falta "opciones"' });

    const limpia = [...new Set(
        req.body.opciones.map((x: any) => String(x || '').trim().toUpperCase()).filter(Boolean)
    )].sort((a: any, b: any) => String(a).localeCompare(String(b), 'es'));

    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: clave } });
        const antes = fila ? JSON.parse(fila.value) : null;
        await prisma.appSettings.upsert({
            where: { key: clave },
            update: { value: JSON.stringify(limpia) },
            create: { key: clave, value: JSON.stringify(limpia) }
        });
        res.json({ campo, clave, opciones: limpia, total: limpia.length });
        logAction(req, 'UPDATE', 'settings', 0, CAMPOS_DE_CATALOGO[campo] || clave, antes, limpia)
            .catch((e: any) => console.error('logAction catalogos/guardar:', e?.message || e));
    } catch (e: any) {
        console.error('POST catalogos/guardar:', e);
        res.status(500).json({ error: e?.message || 'Error guardando el catalogo' });
    }
});

/** Cambia un valor por otro en todos los viajes que lo usan. Sirve tanto para
 *  renombrar (nombre nuevo) como para reasignar antes de borrar.
 *  POST /api/v1/catalogos/reemplazar { campo, de, a } */
app.post('/api/v1/catalogos/reemplazar', async (req: any, res: any) => {
    const campo = String(req.body?.campo || '');
    if (!CAMPOS_DE_CATALOGO[campo]) return res.status(400).json({ error: 'Campo no editable' });
    const de = String(req.body?.de || '').trim();
    const a = String(req.body?.a || '').trim();
    // a vacio = sacarla y dejar el campo sin nada. Hay que pedirlo a proposito
    // con vaciar:true, para que un "a" olvidado no borre media base.
    const vaciar = req.body?.vaciar === true;
    if (!de) return res.status(400).json({ error: 'Falta "de"' });
    if (!a && !vaciar) return res.status(400).json({ error: 'Falta "a"' });
    if (a && de === a) return res.json({ viajes: 0, clientes: 0, sinCambios: true });
    try {
        if (campo !== 'businessUnit') {
            const r = await prisma.trip.updateMany({
                where: { [campo]: { equals: de, mode: 'insensitive' } } as any,
                data: { [campo]: a } as any
            });
            return res.json({ campo, de, a, viajes: r.count });
        }
        const igual = (x: any, y: any) => String(x || '').trim().toUpperCase() === String(y || '').trim().toUpperCase();

        // La unidad puede ser una de varias en el mismo viaje ("DMC, SAE"):
        // hay que cambiar solo esa parte y dejar las otras como estaban.
        const candidatos = await prisma.trip.findMany({
            where: { businessUnit: { contains: de, mode: 'insensitive' } },
            select: { id: true, businessUnit: true }
        });
        let tocados = 0;
        for (const t of candidatos) {
            const partes = String(t.businessUnit || '').split(',').map((x) => x.trim()).filter(Boolean);
            if (!partes.some((p) => igual(p, de))) continue;   // "DMC" no debe pisar "DMC + SAM"
            const nuevas: string[] = [];
            for (const p of partes) {
                if (igual(p, de)) {
                    if (!a) continue;                                   // se saca y no se pone nada
                    if (!nuevas.some((x) => igual(x, a))) nuevas.push(a);
                } else if (!nuevas.some((x) => igual(x, p))) {
                    nuevas.push(p);
                }
            }
            await prisma.trip.update({
                where: { id: t.id },
                data: { businessUnit: nuevas.length ? nuevas.join(', ') : null }
            });
            tocados++;
        }

        // Y lo mismo en la ficha de los clientes, que es de donde se arman los
        // viajes nuevos. Si no, la unidad borrada vuelve sola manana.
        let clientesTocados = 0;
        const clientes = await prisma.client.findMany({
            where: { businessUnits: { not: null } },
            select: { id: true, businessUnits: true }
        });
        for (const c of clientes) {
            const filas = leerUnidadesDelCliente(c.businessUnits);
            if (!filas.some((f: any) => igual(f?.unidad, de))) continue;
            const quedan: any[] = [];
            for (const f of filas) {
                if (!igual(f?.unidad, de)) { quedan.push(f); continue; }
                if (!a) continue;                                        // se saca la fila entera
                const nueva = { ...f, unidad: a };
                // Si ya tenia esa misma unidad con el mismo reparto, no se duplica
                if (quedan.some((x: any) => igual(x?.unidad, a) && String(x?.reparto || '') === String(nueva.reparto || ''))) continue;
                quedan.push(nueva);
            }
            await prisma.client.update({
                where: { id: c.id },
                data: { businessUnits: quedan.length ? JSON.stringify(quedan) : null }
            });
            clientesTocados++;
        }

        res.json({ campo, de, a: a || null, vaciada: !a, viajes: tocados, clientes: clientesTocados });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.post('/api/upload-photo', upload.single('photo'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    res.json({ url: `/uploads/${req.file.filename}` });
});

// --- ROUTE TEMPLATES API ---
app.get('/api/v1/route-templates', async (req, res) => {
    try {
        const templates = await (prisma as any).routeTemplate.findMany({
            include: { stops: { orderBy: { sequence: 'asc' } } }
        });
        templates.sort((a: any, b: any) =>
            String(a?.name || '').localeCompare(String(b?.name || ''), 'es', {
                numeric: true,
                sensitivity: 'base'
            })
        );
        res.json(templates);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

/** La unidad propia de cada parada de una ruta al guardarla. Si la pantalla
 *  la manda, vale esa ('' = la de la ruta). Si no la manda (un guardado viejo
 *  que solo trae nombres), se conserva la que la parada ya tenia: si no,
 *  reordenar la ruta le borraria la unidad al CPII 6 sin que nadie lo pida. */
async function unidadesDeParadasDeLaPlantilla(templateId: string, nombres: string[], pedidas: any[]): Promise<(string | null)[]> {
    const antes = await (prisma as any).routeStopTemplate.findMany({
        where: { routeTemplateId: templateId }, select: { name: true, businessUnit: true }
    });
    const previa = new Map<string, string | null>();
    for (const s of antes) previa.set(normClientNameForMatch(s.name), s.businessUnit || null);
    return nombres.map((n, i) => {
        const p = pedidas[i];
        if (p !== undefined) return String(p ?? '').trim().toUpperCase() || null;
        return previa.get(normClientNameForMatch(n)) ?? null;
    });
}

async function upsertRouteTemplateByName(nameRaw: any, stopsRawInput: any, businessUnitRaw?: any) {
    const name = String(nameRaw || '').trim();
    // undefined = no lo mandaron, no se toca. '' = lo quieren vacio.
    const businessUnit = businessUnitRaw === undefined ? undefined : String(businessUnitRaw || '').trim();
    const stopsRaw = Array.isArray(stopsRawInput) ? stopsRawInput : [];
    if (!name) throw new Error('name es obligatorio');
    if (stopsRaw.length === 0) throw new Error('stops es obligatorio');
    const stops = stopsRaw
        .map((s: any) => (typeof s === 'string' ? s : s?.name))
        .map((s: any) => String(s || '').trim())
        .filter(Boolean);
    if (stops.length === 0) throw new Error('stops vacío');
    const unidadesPedidas = stopsRaw.filter((s: any) => s && String(typeof s === 'string' ? s : s?.name || '').trim())
        .map((s: any) => (typeof s === 'string' ? undefined : s?.businessUnit));

    const all = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true } });
    const existing = all.find((t: any) => String(t.name || '').trim().toUpperCase() === name.toUpperCase());

    let templateId = existing?.id as string | undefined;
    if (!templateId) {
        const created = await (prisma as any).routeTemplate.create({
            data: { name, ...(businessUnit !== undefined ? { businessUnit } : {}) }
        });
        templateId = created.id;
    } else {
        await (prisma as any).routeTemplate.update({
            where: { id: templateId },
            data: { name, ...(businessUnit !== undefined ? { businessUnit } : {}) }
        });
    }

    const unidades = await unidadesDeParadasDeLaPlantilla(templateId as string, stops, unidadesPedidas);
    await (prisma as any).routeStopTemplate.deleteMany({ where: { routeTemplateId: templateId } });
    for (let i = 0; i < stops.length; i++) {
        await (prisma as any).routeStopTemplate.create({
            data: { routeTemplateId: templateId, name: stops[i], sequence: i + 1, businessUnit: unidades[i] }
        });
    }
    return (prisma as any).routeTemplate.findUnique({
        where: { id: templateId },
        include: { stops: { orderBy: { sequence: 'asc' } } }
    });
}

app.post('/api/v1/route-templates', async (req, res) => {
    try {
        const saved = await upsertRouteTemplateByName(req.body?.name, req.body?.stops, req.body?.businessUnit);
        res.json(saved);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error guardando plantilla' });
    }
});

// Alias admin para sincronización remota robusta (evita colisiones en proxies).
app.post('/api/v1/admin/route-templates', async (req, res) => {
    try {
        const saved = await upsertRouteTemplateByName(req.body?.name, req.body?.stops, req.body?.businessUnit);
        res.json(saved);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error guardando plantilla' });
    }
});

/**
 * Convierte una plantilla de reparto (ej. R8) en clientIds ordenados para el viaje.
 * Los nombres de RouteStopTemplate deben coincidir (normalizados) con Client.name.
 */
app.get('/api/v1/route-templates/resolve-for-trip', async (req, res) => {
    try {
        const nameRaw = String(req.query.name || '').trim();
        if (!nameRaw || /^libre$/i.test(nameRaw)) {
            return res.status(400).json({ error: 'Indicá el nombre del reparto (ej. R8)' });
        }
        const want = nameRaw.toUpperCase();
        const candidates = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true } });
        const hit = candidates.find((t: { name: string }) => String(t.name).trim().toUpperCase() === want);
        if (!hit) {
            return res.json({
                templateFound: false,
                stops: [],
                unmatched: [],
                message: `No hay plantilla de reparto "${nameRaw}". Creala en «Rutas predefinidas».`
            });
        }
        const template = await (prisma as any).routeTemplate.findUnique({
            where: { id: hit.id },
            include: { stops: { orderBy: { sequence: 'asc' } } }
        });
        if (!template) {
            return res.json({ templateFound: false, stops: [], unmatched: [], message: 'Plantilla no encontrada' });
        }

        const clients = await prisma.client.findMany({
            select: { id: true, name: true, address: true }
        });
        const byNorm = new Map<string, { id: string; name: string; address: string | null }>();
        for (const c of clients) {
            const n = normClientNameForMatch(c.name);
            if (n && !byNorm.has(n)) byNorm.set(n, c);
        }

        const stops: Array<{ clientId: string; name: string; address: string; templateStopName: string }> = [];
        const unmatched: Array<{ templateStopName: string }> = [];
        for (const st of template.stops as Array<{ name: string }>) {
            const n = normClientNameForMatch(st.name);
            const c = byNorm.get(n);
            if (c) {
                stops.push({
                    clientId: c.id,
                    name: c.name,
                    address: c.address || '',
                    templateStopName: st.name
                });
            } else {
                unmatched.push({ templateStopName: st.name });
            }
        }

        res.json({
            templateFound: true,
            templateName: template.name,
            stops,
            unmatched
        });
    } catch (e: any) {
        console.error('GET route-templates/resolve-for-trip:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

app.put('/api/v1/route-templates/:id', async (req, res) => {
    const { id } = req.params;
    const { stops, name, businessUnit } = req.body; // array de strings o {name}, mas name y businessUnit opcionales

    try {
        // Update name if provided
        if (typeof name === 'string' && name.trim()) {
            await (prisma as any).routeTemplate.update({
                where: { id },
                data: { name: name.trim() }
            });
        }
        // La unidad de negocio de la ruta. Mandar '' la deja sin unidad.
        if (businessUnit !== undefined) {
            await (prisma as any).routeTemplate.update({
                where: { id },
                data: { businessUnit: String(businessUnit || '').trim() || null }
            });
        }

        // Update stops if provided
        if (Array.isArray(stops)) {
            const nombres = stops.map((s: any) => String(typeof s === 'string' ? s : s?.name || ''));
            const unidades = await unidadesDeParadasDeLaPlantilla(id, nombres,
                stops.map((s: any) => (typeof s === 'string' ? undefined : s?.businessUnit)));
            await (prisma as any).routeStopTemplate.deleteMany({
                where: { routeTemplateId: id }
            });

            const stopsToCreate = stops.map((s: any, idx: number) => ({
                routeTemplateId: id,
                name: typeof s === 'string' ? s : s.name,
                sequence: idx + 1,
                businessUnit: unidades[idx]
            }));

            for (const stop of stopsToCreate) {
                 await (prisma as any).routeStopTemplate.create({ data: stop });
            }
        }

        const updated = await (prisma as any).routeTemplate.findUnique({
            where: { id },
            include: { stops: { orderBy: { sequence: 'asc' } } }
        });
        await logAction(req, 'UPDATE', 'route-template', id, updated?.name, null, { name: updated?.name, businessUnit: updated?.businessUnit, stopsCount: updated?.stops?.length });
        res.json(updated);
    } catch (e: any) {
        res.status(500).json({ error: e.message });
    }
});

// Crear una plantilla de ruta vacía (sólo nombre, sin paradas)
app.post('/api/v1/route-templates/empty', async (req, res) => {
    try {
        const name = String(req.body?.name || '').trim();
        if (!name) return res.status(400).json({ error: 'name es obligatorio' });

        const all = await (prisma as any).routeTemplate.findMany({ select: { id: true, name: true } });
        const dup = all.find((t: any) => String(t.name || '').trim().toUpperCase() === name.toUpperCase());
        if (dup) return res.status(409).json({ error: `Ya existe una ruta con el nombre "${name}"` });

        const created = await (prisma as any).routeTemplate.create({ data: { name } });
        const full = await (prisma as any).routeTemplate.findUnique({
            where: { id: created.id },
            include: { stops: { orderBy: { sequence: 'asc' } } }
        });
        await logAction(req, 'CREATE', 'route-template', created.id, name, null, { name });
        res.json(full);
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error creando plantilla' });
    }
});

// Eliminar una plantilla de ruta
app.delete('/api/v1/route-templates/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const before = await (prisma as any).routeTemplate.findUnique({ where: { id }, include: { stops: true } });
        await (prisma as any).routeStopTemplate.deleteMany({ where: { routeTemplateId: id } });
        await (prisma as any).routeTemplate.delete({ where: { id } });
        await logAction(req, 'DELETE', 'route-template', id, before?.name, before, null);
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error eliminando plantilla' });
    }
});

// ── Push Notifications ───────────────────────────────────────────────────────
app.post('/api/v1/users/:id/push-token', async (req, res) => {
    try {
        const { id } = req.params;
        const token = String(req.body?.token || '').trim();
        if (!token) return res.status(400).json({ error: 'token requerido' });
        await prisma.user.update({ where: { id }, data: { pushToken: token } });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

/** Envía notificación push a un usuario a través de la API de Expo. */
async function sendExpoPush(pushToken: string, title: string, body: string, data?: any) {
    try {
        if (!pushToken.startsWith('ExponentPushToken[') && !pushToken.startsWith('ExpoPushToken[')) return;
        // B11: timeout 6s — si Expo no responde, no bloqueamos otras notificaciones
        await fetchWithTimeout('https://exp.host/--/api/v2/push/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-encoding': 'gzip, deflate' },
            body: JSON.stringify({ to: pushToken, title, body, data: data || {}, sound: 'default', priority: 'high' })
        }, 6000);
    } catch (e) { console.warn('[push] Error sending notification:', e); }
}

/** Notifica a un chofer por nombre de usuario si tiene push token. */
async function notifyDriver(driverUsername: string, title: string, body: string, data?: any) {
    try {
        const name = driverUsername.trim().toUpperCase();
        const user = await prisma.user.findFirst({ where: { username: { equals: String(name || '').trim(), mode: 'insensitive' } }, select: { pushToken: true } });
        if (user?.pushToken) await sendExpoPush(user.pushToken, title, body, data);
    } catch (_) {}
}

// ── Incidents ─────────────────────────────────────────────────────────────────
app.get('/api/v1/incidents', async (req, res) => {
    try {
        const status = String(req.query.status || '').trim() || undefined;
        const where: any = {};
        if (status) where.status = status;
        const incidents = await (prisma as any).incident.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: 200,
            include: { driver: { select: { id: true, fullName: true, username: true } } }
        });
        res.json(incidents);
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

app.post('/api/v1/incidents', async (req, res) => {
    try {
        const { driverId, tripId, type, description, photoUrl } = req.body;
        if (!driverId || !type || !description) return res.status(400).json({ error: 'driverId, type y description son obligatorios' });
        const incident = await (prisma as any).incident.create({
            data: { driverId, tripId: tripId || null, type, description, photoUrl: photoUrl || null }
        });
        // Notificar a todos los admins via socket
        io.emit('incident:created', { incident });
        res.status(201).json(incident);
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

app.patch('/api/v1/incidents/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { status, resolution } = req.body;
        const data: any = {};
        if (status) data.status = status;
        if (resolution) data.resolution = resolution;
        if (status === 'CLOSED') data.closedAt = new Date();
        const incident = await (prisma as any).incident.update({ where: { id }, data });
        res.json(incident);
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

app.delete('/api/v1/incidents/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await (prisma as any).incident.delete({ where: { id } });
        res.json({ success: true });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

// bulk delete
app.delete('/api/v1/incidents', async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids requerido' });
        await (prisma as any).incident.deleteMany({ where: { id: { in: ids } } });
        res.json({ success: true, deleted: ids.length });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

// ── Vehicle KM update ─────────────────────────────────────────────────────────
app.patch('/api/v1/vehicles/:plate/km', async (req, res) => {
    try {
        const { plate } = req.params;
        const km = Number(req.body?.km);
        if (!Number.isFinite(km) || km < 0) return res.status(400).json({ error: 'km debe ser un número válido' });
        const vehicle = await prisma.vehicle.upsert({
            where: { plate },
            update: { currentKm: km },
            create: { plate, tenantId: 'default-tenant', currentKm: km, status: 'ACTIVE' }
        });
        res.json({ success: true, currentKm: vehicle.currentKm });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

// ── Vehiculo: papeles y datos de la unidad ───────────────────────────────────
// Estos datos vivian en el navegador del operador. Ahora se guardan en la base,
// asi los ve todo el mundo y entran en el reporte de la Torre.
const CAMPOS_PAPELES_FECHA = ['vtvExpiry', 'insuranceExpiry', 'senasaExpiry'] as const;
const CAMPOS_PAPELES_TEXTO = ['bromatologia', 'driverLicense', 'brand', 'motor', 'chasis', 'model', 'driverName'] as const;

/** "2026-05-05" -> Date. Vacio o texto que no es fecha -> null. */
function fechaPapel(v: any): Date | null {
    const t = String(v ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(t)) return null;
    const d = new Date(t.slice(0, 10) + 'T12:00:00Z');
    return isNaN(d.getTime()) ? null : d;
}

function datosPapeles(body: any): any {
    const data: any = {};
    for (const c of CAMPOS_PAPELES_FECHA) if (c in body) data[c] = fechaPapel(body[c]);
    for (const c of CAMPOS_PAPELES_TEXTO) if (c in body) data[c] = String(body[c] ?? '').trim() || null;
    if ('year' in body) {
        const n = Number(body.year);
        data.year = Number.isFinite(n) && n > 1900 && n < 2100 ? Math.round(n) : null;
    }
    return data;
}

app.patch('/api/v1/vehicles/:plate/papeles', async (req: any, res: any) => {
    try {
        const plate = String(req.params.plate || '').trim().toUpperCase();
        if (!plate) return res.status(400).json({ error: 'Falta la patente' });
        const data = datosPapeles(req.body || {});
        if (!Object.keys(data).length) return res.status(400).json({ error: 'No mandaste ningun campo' });
        const vehicle = await prisma.vehicle.upsert({
            where: { plate },
            update: data,
            create: { plate, tenantId: 'default-tenant', status: 'ACTIVE', ...data }
        });
        res.json({ success: true, plate: vehicle.plate });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

/** Carga de una vez los papeles de varias unidades (migracion desde el navegador).
 *  POST /api/v1/vehicles/papeles-bulk { vehiculos: { PATENTE: {...} } } */
app.post('/api/v1/vehicles/papeles-bulk', async (req: any, res: any) => {
    try {
        const entrada = req.body?.vehiculos || {};
        const hechos: string[] = [];
        const fallados: any[] = [];
        for (const [patente, campos] of Object.entries<any>(entrada)) {
            const plate = String(patente).trim().toUpperCase();
            if (!plate) continue;
            try {
                const data = datosPapeles(campos || {});
                if (!Object.keys(data).length) continue;
                await prisma.vehicle.upsert({
                    where: { plate },
                    update: data,
                    create: { plate, tenantId: 'default-tenant', status: 'ACTIVE', ...data }
                });
                hechos.push(plate);
            } catch (e: any) {
                fallados.push({ plate, error: e?.message });
            }
        }
        res.json({ guardados: hechos.length, patentes: hechos, fallados });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

// ── Client: toggle requiresProofPhoto ────────────────────────────────────────
app.patch('/api/v1/clients/:id/requires-proof', async (req, res) => {
    try {
        const { id } = req.params;
        const requires = Boolean(req.body?.requiresProofPhoto);
        const client = await prisma.client.update({ where: { id }, data: { requiresProofPhoto: requires } });
        res.json({ success: true, requiresProofPhoto: client.requiresProofPhoto });
    } catch (e: any) {
        res.status(500).json({ error: e?.message });
    }
});

// ── Trips bulk import ─────────────────────────────────────────────────────────
/** Crea muchos viajes de una sola vez.
 *
 *  Antes recorria la lista de a uno: por cada viaje preguntaba a la base si ya
 *  estaba cargado y despues lo insertaba. Para 31 dias eran 62 idas y vueltas
 *  a la base, una atras de la otra. Ahora son DOS: una consulta que trae todo
 *  lo que ya hay en ese rango de fechas, y un unico insert.
 *
 *  POST /api/v1/trips/bulk { trips: [...], permitirDuplicado? } */
app.post('/api/v1/trips/bulk', async (req, res) => {
    const rows: any[] = Array.isArray(req.body?.trips) ? req.body.trips : [];
    if (!rows.length) return res.status(400).json({ error: 'El array trips esta vacio' });
    // El importador de Excel puede traer un mes entero de golpe.
    if (rows.length > 2000) return res.status(400).json({ error: 'Maximo 2000 viajes por tanda' });
    const permitirDuplicado = req.body?.permitirDuplicado === true;

    const norm = (v: any) => String(v || '').trim().toUpperCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ');
    const claveDe = (r: any) => {
        const d = new Date(r.date);
        return [isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10),
                norm(r.reparto), norm(r.driver), Number(r.vuelta) || 1].join(' | ');
    };

    try {
        const errors: { row: number; error: string }[] = [];
        const duplicados: any[] = [];

        // ── 1) Una sola consulta: todo lo que ya hay en el rango ───────────
        const fechas = rows.map((r) => new Date(r.date)).filter((d) => !isNaN(d.getTime()));
        if (!fechas.length) return res.status(400).json({ error: 'Ningun viaje trae una fecha valida' });
        const dias = fechas.map((d) => d.toISOString().slice(0, 10)).sort();
        const yaEstan = new Map<string, any>();
        if (!permitirDuplicado) {
            const existentes = await prisma.trip.findMany({
                where: {
                    date: {
                        gte: utcDayRange(dias[0]).start,
                        lte: utcDayRange(dias[dias.length - 1]).end
                    }
                },
                select: { id: true, date: true, reparto: true, driver: true, vuelta: true }
            });
            for (const t of existentes) yaEstan.set(claveDe(t), t);
        }

        // ── 2) Se arma cada viaje en memoria ──────────────────────────────
        // La tarifa se busca una sola vez por proveedor y mes: todos los viajes
        // de una tanda suelen compartirlos, y asi no se repite la consulta.
        const tarifasVistas = new Map<string, number | null>();
        const enEstaTanda = new Set<string>();
        const aCrear: any[] = [];
        const saltadas: number[] = [];

        for (let i = 0; i < rows.length; i++) {
            const row = { ...rows[i] };
            if (!row.date || isNaN(new Date(row.date).getTime())) {
                errors.push({ row: i + 1, error: 'Falta la fecha o es invalida' });
                continue;
            }
            const clave = claveDe(row);
            if (enEstaTanda.has(clave)) {
                duplicados.push({ row: i + 1, viaje: clave, motivo: 'repetido dentro de la misma tanda' });
                saltadas.push(i);
                continue;
            }
            const repetido = yaEstan.get(clave);
            if (repetido) {
                duplicados.push({ row: i + 1, viaje: clave, motivo: 'ya estaba cargado', tripId: repetido.id });
                saltadas.push(i);
                continue;
            }

            if (row.isManual === true) row.assignedMobileUser = null;
            if (String(row.contractType || '').toLowerCase() === 'tercerizado' && !(Number(row.value) > 0)) {
                const k = norm(row.provider) + '|' + mesDeLaFecha(row.date);
                if (!tarifasVistas.has(k)) {
                    const tar = await tarifaDelViaje(row.provider, row.date);
                    tarifasVistas.set(k, tar ? tar.valor : null);
                }
                const valor = tarifasVistas.get(k);
                if (valor) row.value = valor;
            }
            row.subzona = subzonaDelViaje(row.reparto, row.zone || row.locality, row.contractType);
            delete row.createdAt;
            delete row.updatedAt;
            delete row.permitirDuplicado;

            enEstaTanda.add(clave);
            aCrear.push(row);
        }

        // ── 3) Un unico insert, que devuelve los viajes creados ───────────
        let creados: any[] = [];
        if (aCrear.length) {
            creados = await (prisma.trip as any).createManyAndReturn({ data: aCrear });
        }

        res.json({
            created: creados.length,
            trips: creados,
            errors,
            total: rows.length,
            salteadosPorDuplicado: duplicados.length,
            duplicados,
            // Los indices de la lista original que NO se crearon por repetidos:
            // sirven para reintentar solo esos con permitirDuplicado.
            indicesRepetidos: saltadas
        });

        // Despues de contestar: avisos y auditoria no cambian la respuesta.
        for (const t of creados) io.emit('trip:created', { trip: t });
        if (creados.length) {
            logAction(req, 'CREATE', 'trip', 0, `${creados.length} viajes en una tanda`, null,
                      { ids: creados.map((t: any) => t.id) })
                .catch((e: any) => console.error('logAction bulk trips:', e?.message || e));
            // La tarifa del dia de cada chofer tercerizado de la tanda: el que
            // ya tenia otro viaje ese dia no cobra dos veces.
            recalcularTarifasDe(req, creados).catch(() => {});
        }
    } catch (e: any) {
        console.error('POST trips/bulk:', e);
        res.status(500).json({ error: e?.message || 'Error creando los viajes' });
    }
});

// ── WebSocket: rooms por chofer ───────────────────────────────────────────────
io.on('connection', (socket) => {
    console.log(`[ws] Cliente conectado: ${socket.id}`);
    // Las posiciones en vivo van a la sala "torre". Antes iban a TODAS las
    // conexiones, tambien a los celulares de los choferes, que bajaban las
    // posiciones de la flota entera sin usarlas (datos y bateria). Todos entran
    // a la sala; el celular sale apenas dice que es de un chofer. Asi una
    // pantalla de la web abierta desde antes sigue recibiendo sin recargar.
    socket.join('torre');

    // El cliente puede suscribirse a actualizaciones de un chofer específico
    // Uso: socket.emit('join:driver', 'id_del_chofer')
    socket.on('join:driver', (driverId: unknown) => {
        if (typeof driverId === 'string' && driverId.trim()) {
            socket.join(`driver:${driverId.trim()}`);
            socket.leave('torre');
        }
    });

    socket.on('leave:driver', (driverId: unknown) => {
        if (typeof driverId === 'string' && driverId.trim()) {
            socket.leave(`driver:${driverId.trim()}`);
        }
    });

    socket.on('disconnect', () => console.log(`[ws] Cliente desconectado: ${socket.id}`));
});

// ── Estadísticas del día ──────────────────────────────────────────────────────
app.get('/api/v1/stats/today', async (_req, res) => {
    try {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);

        const [routesToday, routesCompleted, stopsTotal, stopsCompleted, stopsPending, activeTrackers, tripsToday, driversTotal] = await Promise.all([
            prisma.route.count({ where: { date: { gte: today, lt: tomorrow } } }),
            prisma.route.count({ where: { date: { gte: today, lt: tomorrow }, actualEndTime: { not: null } } }),
            prisma.stop.count({ where: { route: { date: { gte: today, lt: tomorrow } } } }),
            prisma.stop.count({ where: { status: 'COMPLETED', route: { date: { gte: today, lt: tomorrow } } } }),
            prisma.stop.count({ where: { status: 'PENDING', route: { date: { gte: today, lt: tomorrow } } } }),
            prisma.deviceLocation.findMany({ where: { timestamp: { gte: thirtyMinAgo } }, distinct: ['deviceId'], select: { deviceId: true } }).then(r => r.length),
            prisma.trip.count({ where: { date: { gte: today, lt: tomorrow } } }),
            prisma.user.count({ where: { role: 'DRIVER' } }),
        ]);

        res.json({ routesToday, routesCompleted, stopsTotal, stopsCompleted, stopsPending, activeTrackers, tripsToday, driversTotal });
    } catch (e: any) {
        res.status(500).json({ error: e?.message || 'Error al calcular estadísticas' });
    }
});

app.get('/api/v1/stats/week', async (_req, res) => {
    try {
        const days = [];
        for (let i = 6; i >= 0; i--) {
            const day = new Date();
            day.setHours(0, 0, 0, 0);
            day.setDate(day.getDate() - i);
            const nextDay = new Date(day);
            nextDay.setDate(nextDay.getDate() + 1);
            const [routes, completed, stops, stopsCompleted] = await Promise.all([
                prisma.route.count({ where: { date: { gte: day, lt: nextDay } } }),
                prisma.route.count({ where: { date: { gte: day, lt: nextDay }, actualEndTime: { not: null } } }),
                prisma.stop.count({ where: { route: { date: { gte: day, lt: nextDay } } } }),
                prisma.stop.count({ where: { status: 'COMPLETED', route: { date: { gte: day, lt: nextDay } } } }),
            ]);
            days.push({
                date: day.toISOString().slice(0, 10),
                routes,
                completed,
                stops,
                stopsCompleted
            });
        }
        res.json({ days });
    } catch (e: any) {
        console.error('GET /stats/week:', e);
        res.status(500).json({ error: e?.message || 'Error al obtener estadísticas semanales' });
    }
});

// ── ELIMINADO: endpoint temporal rename-templates-3 (ya ejecutado) ──
if (false) app.post('/api/admin/rename-templates-3', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-rename-2026-b3') return res.status(403).json({ error: 'Forbidden' });

    try {
        const mappings: { template: string; client: string }[] = [
            { template: "ES.74", client: "E.S.B 74 (EX 72)" },
            { template: "ES.76", client: "E.S.B 76" },
            { template: "ES.79", client: "E.S.B 79 (EX SB N°10)" },
            { template: "ES.80", client: "E.S.B 80" },
        ];

        const results: { template: string; client: string; updated: number }[] = [];
        let totalUpdated = 0;
        for (const m of mappings) {
            const updated = await prisma.routeStopTemplate.updateMany({
                where: { name: m.template },
                data: { name: m.client },
            });
            results.push({ template: m.template, client: m.client, updated: updated.count });
            totalUpdated += updated.count;
        }

        res.json({ totalMappings: mappings.length, totalUpdated, details: results });
    } catch (e: any) {
        console.error('rename-templates-3 error:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── ELIMINADO: endpoint temporal add-real14 (ya ejecutado) ──
if (false) app.post('/api/admin/add-real14', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-real14-2026') return res.status(403).json({ error: 'Forbidden' });

    try {
        const tenant = await prisma.tenant.findFirst();
        if (!tenant) return res.status(500).json({ error: 'No tenant' });

        // Crear cliente Real de Catorce
        const existing = await prisma.client.findFirst({ where: { name: 'Real de Catorce', tenantId: tenant.id } });
        let client;
        if (existing) {
            client = existing;
        } else {
            client = await prisma.client.create({
                data: {
                    tenantId: tenant.id,
                    name: 'Real de Catorce',
                    address: 'Ombú 1269, Burzaco, Almirante Brown',
                    latitude: -34.8353338,
                    longitude: -58.4233261,
                    zone: 'Almirante Brown',
                    barrio: 'BURZACO',
                    serviceTime: 15,
                    priority: 0,
                },
            });
        }

        // Renombrar template REAL 14 → Real de Catorce
        const updated = await prisma.routeStopTemplate.updateMany({
            where: { name: 'REAL 14' },
            data: { name: 'Real de Catorce' },
        });

        res.json({ client: { id: client.id, name: client.name, created: !existing }, templateUpdated: updated.count });
    } catch (e: any) {
        console.error('add-real14 error:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── ELIMINADO: endpoint temporal rename-templates-2 (ya ejecutado) ──
if (false) app.post('/api/admin/rename-templates-2', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-rename-2026-b2') return res.status(403).json({ error: 'Forbidden' });

    try {
        const mappings: { template: string; client: string }[] = [
            { template: "J.1", client: "Jardín Rincón Feliz N°1" },
            { template: "J.2", client: "Jardín Rincón Feliz N°2" },
            { template: "J.3", client: "Jardín Rincón Feliz N°3" },
            { template: "J.5", client: "Jardín Rincón Feliz N°5" },
            { template: "J.6", client: "Jardín Rincón Feliz N°6" },
            { template: "J.7", client: "Jardín Rincón Feliz N°7" },
            { template: "J.8", client: "Jardín Rincón Feliz N°8" },
            { template: "J.10", client: "Jardín Rincón Feliz N°10" },
            { template: "J.11", client: "Jardín Rincón Feliz N°11" },
            { template: "J.12", client: "Jardín Rincón Feliz N°12" },
            { template: "J.13", client: "Jardín Rincón Feliz N°13" },
            { template: "J.14", client: "Jardín Rincón Feliz N°14" },
            { template: "J.15", client: "Jardín Rincón Feliz N°15" },
            { template: "J.16", client: "Jardín Rincón Feliz N°16" },
            { template: "J.17", client: "Jardín Rincón Feliz N°17" },
            { template: "J.18", client: "Jardín Rincón Feliz N°18" },
            { template: "J.19", client: "Jardín Rincón Feliz N°19" },
            { template: "JM", client: "Jardin maternal 1" },
            { template: "CE.7", client: "JARDÍN DE INFANTES JUANA MANSO (MUNICIPAL N° 7)" },
        ];

        const results: { template: string; client: string; updated: number }[] = [];
        let totalUpdated = 0;

        for (const m of mappings) {
            const updated = await prisma.routeStopTemplate.updateMany({
                where: { name: m.template },
                data: { name: m.client },
            });
            results.push({ template: m.template, client: m.client, updated: updated.count });
            totalUpdated += updated.count;
        }

        const allTemplates = await prisma.routeStopTemplate.findMany({ select: { name: true } });
        const uniqueNames = [...new Set(allTemplates.map(t => t.name))];
        const clients = await prisma.client.findMany({ select: { name: true } });
        const clientNorms = new Map(clients.map(c => [normClientNameForMatch(c.name), c.name]));

        const matched: string[] = [];
        const unmatched: string[] = [];
        for (const n of uniqueNames) {
            if (clientNorms.has(normClientNameForMatch(n))) matched.push(n);
            else unmatched.push(n);
        }

        res.json({
            totalMappings: mappings.length,
            totalUpdated,
            details: results.filter(r => r.updated > 0),
            notFound: results.filter(r => r.updated === 0).map(r => r.template),
            verification: { totalUniqueTemplateNames: uniqueNames.length, matched: matched.length, unmatched: unmatched.length, unmatchedNames: unmatched },
        });
    } catch (e: any) {
        console.error('rename-templates-2 error:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── ELIMINADO: endpoint temporal renombrar RouteStopTemplate (ya ejecutado) ──
if (false) app.post('/api/admin/rename-templates', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-rename-2026') return res.status(403).json({ error: 'Forbidden' });

    try {
        const mappings: { template: string; client: string }[] = [
            { template: "EP.73", client: "E.P.B 73" },
            { template: "J.932", client: "JARDÍN 932" },
            { template: "ES.47", client: "E.E.S 47 (Ex SB 63)" },
            { template: "EP.75", client: "E.P.B 75" },
            { template: "ES.54", client: "E.E.S 54" },
            { template: "EP.70", client: "E.P.B 70" },
            { template: "J.915", client: "JARDÍN 915" },
            { template: "J.930", client: "JARDIN 930" },
            { template: "ES4", client: "E.E.S 4" },
            { template: "EP.21", client: "E.P.B 21" },
            { template: "EP.26", client: "E.P.B 26" },
            { template: "TEC.1", client: "TEC. 1" },
            { template: "J.903", client: "JARDIN 903" },
            { template: "EP.9", client: "E.P.B 9" },
            { template: "ES.70", client: "E.E.S 70" },
            { template: "EP.79", client: "E.P.B 79" },
            { template: "ES.36", client: "E.E.S 36 (Ex SB 67)" },
            { template: "EP.941", client: "JARDIN 941" },
            { template: "ES.10", client: "E.E.S 10" },
            { template: "ANEXO10", client: "E.E.S 10 (anexo)" },
            { template: "J.943", client: "JARDIN 943" },
            { template: "ES.30", client: "E.E.S 30" },
            { template: "SEC.44", client: "E.E.S 44" },
            { template: "EEE510", client: "E.E.E 510" },
            { template: "EP 31", client: "EP31" },
            { template: "JI 936", client: "J936" },
            { template: "JI 944", client: "J944" },
            { template: "EP 41", client: "E.P.B 41" },
            { template: "ES 44", client: "E.E.S 44" },
            { template: "Ce 18", client: "CE18" },
            { template: "EET 4", client: "TECNICA 4" },
            { template: "JI 932", client: "JARDÍN 932" },
            { template: "EP.42", client: "E.P.B 42" },
            { template: "ES.45", client: "E.E.S 45" },
            { template: "J.908", client: "Jardin de Infantes 908" },
            { template: "ES.17", client: "Secundaria 17" },
            { template: "TEC.3", client: "TEC. 3" },
            { template: "EP.24", client: "Primaria 24" },
            { template: "CEP.801", client: "CEC 801" },
            { template: "ES.5", client: "E.E.S 5" },
            { template: "EP30", client: "E.P.B 30" },
            { template: "J.917", client: "Jardin de Infantes 917" },
            { template: "EP.66", client: "E.P.B 66" },
            { template: "ES.26", client: "Secundaria 26" },
            { template: "EP.14", client: "Primaria 14" },
            { template: "J.912", client: "JARDIN 912" },
            { template: "TEC.8", client: "Técnica 8" },
            { template: "J.910", client: "Jardin de Infantes 910" },
            { template: "EP.38", client: "Primaria 38" },
            { template: "J.931", client: "JARDIN 931" },
            { template: "EP.15", client: "Primaria 15" },
            { template: "SEC.16", client: "Secundaria 16" },
            { template: "CPI3", client: "CPII 3" },
            { template: "CPI5", client: "CPII 5" },
            { template: "CPI 1", client: "CPII 1" },
            { template: "POLO ED", client: "Polo Educativo Malvinas Argentinas" },
            { template: "EP.65", client: "E.P.B 65" },
            { template: "EP.41", client: "E.P.B 41" },
            { template: "J.928", client: "JARDIN 928" },
            { template: "J.929", client: "JARDIN 929" },
            { template: "EP.80", client: "E.P.B 80" },
            { template: "J.942", client: "JARDÍN 942" },
            { template: "ES.14", client: "E.E.S 14" },
            { template: "J.911", client: "JARDÍN 911" },
            { template: "ES.20", client: "E.E.S 20 ( ex 54)" },
            { template: "CPI2", client: "CPII 2" },
            { template: "CPI4", client: "CPII 4" },
            { template: "J.953", client: "JARDIN 953" },
            { template: "EPB.61", client: "E.P.B 61" },
            { template: "EES.33", client: "E.E.S 33" },
            { template: "J.966", client: "JARDIN 966" },
            { template: "J.939", client: "JARDIN 939" },
            { template: "CPI6", client: "CPII 6" },
            { template: "EP.63", client: "E.P.B 63" },
            { template: "ES.66", client: "E.E.S 66" },
            { template: "EP.74", client: "E.P.B 74" },
            { template: "J.927", client: "JARDÍN 927" },
            { template: "J.913", client: "JARDÍN 913" },
            { template: "EP.68", client: "E.P.B 68" },
            { template: "ES.48", client: "E.E.S 48" },
            { template: "J.937", client: "JARDIN 937" },
            { template: "EPB.17", client: "E.P.B 17" },
            { template: "EEE.509", client: "E.E.E 509" },
            { template: "EES.6", client: "E.E.S 6" },
            { template: "EPB.34", client: "E.P.B 34" },
            { template: "J.934", client: "JARDIN 934" },
            { template: "J. GRILLITO", client: "JARDIN GRILLITO" },
            { template: "EP.10", client: "E.P.B 10" },
            { template: "J.956", client: "JARDIN 956" },
            { template: "SEC.8", client: "E.E.S 8" },
            { template: "EP.67", client: "E.P.B 67" },
            { template: "SEC.65", client: "E.E.S 65" },
            { template: "J.957", client: "JARDIN 957" },
            { template: "EP.44", client: "E.P.B 44" },
            { template: "SEC.60", client: "E.E.S 60" },
            { template: "J.2080", client: "JARDIN 2080" },
            { template: "EP.22", client: "E.P.B 22" },
            { template: "EP.40", client: "E.P.B 40" },
            { template: "J.916", client: "JARDIN 916" },
            { template: "ES.29", client: "E.E.S 29" },
            { template: "ES.9", client: "E.E.S 9" },
            { template: "J.922", client: "JARDIN 922" },
            { template: "EP.72", client: "E.P.B 72" },
            { template: "ES.34", client: "E.E.S 34" },
            { template: "J.951", client: "JARDIN 951" },
            { template: "EP.71", client: "E.P.B 71" },
            { template: "ES.71", client: "E.E.S 71" },
            { template: "J.921", client: "JARDIN 921" },
            { template: "EP.46", client: "E.P.B 46" },
            { template: "ES.62", client: "E.E.S 62" },
            { template: "J.955", client: "JARDIN 955" },
            { template: "J. LUCECITAS", client: "JARDIN LUCECITAS DE JESUS" },
            { template: "J. OLA VERDE", client: "JARDIN LA OLA VERDE" },
            { template: "ES.28", client: "E.E.S 28" },
            { template: "EP.25", client: "E.P.B 25" },
            { template: "EP.54", client: "E.P.B 54" },
            { template: "EEE.505", client: "E.E.E 505" },
            { template: "EP.32", client: "E.P.B 32" },
            { template: "ES.61", client: "E.E.S 61" },
            { template: "TEC.5", client: "TEC 5" },
            { template: "J MUNDO FELIZ", client: "JARDIN MUNDO FELIZ" },
            { template: "EP 74", client: "E.P.B 74" },
            { template: "J.925", client: "Jardin de Infantes 925" },
            { template: "ES.46", client: "E.E.S 46" },
            { template: "ES.19", client: "ES 19" },
            { template: "CET.1", client: "CEAT 1" },
            { template: "ES.16", client: "Secundaria 16" },
            { template: "EP.60", client: "E.P.B 60" },
            { template: "ES.64", client: "E.E.S 64" },
            { template: "J.938", client: "JARDIN 938" },
            { template: "EP.33", client: "E.P.B 33" },
            { template: "J.919", client: "JARDIN 919" },
        ];

        const results: { template: string; client: string; updated: number }[] = [];
        let totalUpdated = 0;

        for (const m of mappings) {
            const updated = await prisma.routeStopTemplate.updateMany({
                where: { name: m.template },
                data: { name: m.client },
            });
            results.push({ template: m.template, client: m.client, updated: updated.count });
            totalUpdated += updated.count;
        }

        // Verificar vinculación: cuántos templates ahora matchean un cliente
        const allTemplates = await prisma.routeStopTemplate.findMany({ select: { name: true } });
        const uniqueNames = [...new Set(allTemplates.map(t => t.name))];
        const clients = await prisma.client.findMany({ select: { name: true } });
        const clientNorms = new Map(clients.map(c => [normClientNameForMatch(c.name), c.name]));

        const matched: string[] = [];
        const unmatched: string[] = [];
        for (const n of uniqueNames) {
            if (clientNorms.has(normClientNameForMatch(n))) {
                matched.push(n);
            } else {
                unmatched.push(n);
            }
        }

        res.json({
            totalMappings: mappings.length,
            totalUpdated,
            details: results.filter(r => r.updated > 0),
            notFound: results.filter(r => r.updated === 0).map(r => r.template),
            verification: {
                totalUniqueTemplateNames: uniqueNames.length,
                matched: matched.length,
                unmatched: unmatched.length,
                unmatchedNames: unmatched,
            },
        });
    } catch (e: any) {
        console.error('rename-templates error:', e);
        res.status(500).json({ error: e?.message || 'Error' });
    }
});

// ── ELIMINADO: endpoint de migración SQLite→PostgreSQL (ya ejecutado) ────────
if (false) app.post('/api/admin/migrate-sqlite', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-migrate-2026') return res.status(403).json({ error: 'Forbidden' });

    const sqlitePath = '/data/r14.db';
    if (!fs.existsSync(sqlitePath)) return res.status(404).json({ error: `No se encontró ${sqlitePath}` });

    const BetterSqlite3 = require('better-sqlite3');
    const db = new BetterSqlite3(sqlitePath, { readonly: true });
    const results: Record<string, any> = {};

    const b = (v: any) => v == null ? null : (v === 1 || v === true || v === '1' || v === 'true');
    const d = (v: any) => v ? new Date(v) : null;
    const n = (v: any) => v === undefined ? null : v;

    const migrate = async (name: string, rows: any[], fn: (row: any) => Promise<any>) => {
        let ok = 0, err = 0;
        for (const row of rows) {
            try { await fn(row); ok++; }
            catch (e: any) { err++; if (err <= 5) console.error(`[migrate] ${name}:`, e?.message?.slice(0, 150)); }
        }
        results[name] = { ok, err };
        console.log(`[migrate] ${name}: ${ok} ok, ${err} errores`);
    };

    try {
        await prisma.$executeRawUnsafe('SET session_replication_role = replica');

        const tenants = db.prepare('SELECT * FROM "Tenant"').all() as any[];
        await migrate('Tenant', tenants, r => prisma.tenant.upsert({ where: { id: r.id }, create: { id: r.id, name: r.name, settings: n(r.settings) }, update: { name: r.name, settings: n(r.settings) } }));

        const vehicles = db.prepare('SELECT * FROM "Vehicle"').all() as any[];
        await migrate('Vehicle', vehicles, r => prisma.vehicle.upsert({ where: { id: r.id }, create: { id: r.id, plate: r.plate, tenantId: r.tenantId, model: n(r.model), capacityWeight: n(r.capacityWeight ?? r.capacity), capacityVolume: n(r.capacityVolume), isRefrigerated: b(r.isRefrigerated) ?? false, status: r.status ?? 'ACTIVE', contractType: n(r.contractType), driverName: n(r.driverName), fuelType: n(r.fuelType), insurance: n(r.insurance), usefulLife: n(r.usefulLife), vehicleType: n(r.vehicleType) }, update: { plate: r.plate, model: n(r.model) } }));

        const users = db.prepare('SELECT * FROM "User"').all() as any[];
        await migrate('User', users, r => prisma.user.upsert({ where: { id: r.id }, create: { id: r.id, tenantId: r.tenantId, username: r.username, password: r.password, fullName: r.fullName, role: r.role ?? 'DRIVER', createdAt: d(r.createdAt) ?? new Date() }, update: { username: r.username, password: r.password, fullName: r.fullName } }));

        const clients = db.prepare('SELECT * FROM "Client"').all() as any[];
        await migrate('Client', clients, r => prisma.client.upsert({ where: { id: r.id }, create: { id: r.id, tenantId: r.tenantId, name: r.name, address: n(r.address), latitude: n(r.latitude), longitude: n(r.longitude), timeWindowStart: n(r.timeWindowStart), timeWindowEnd: n(r.timeWindowEnd), serviceTime: r.serviceTime ?? 15, zone: n(r.zone), priority: r.priority ?? 0, barrio: n(r.barrio) }, update: { name: r.name, address: n(r.address) } }));

        const rtemplates = db.prepare('SELECT * FROM "RouteTemplate"').all() as any[];
        await migrate('RouteTemplate', rtemplates, r => prisma.routeTemplate.upsert({ where: { id: r.id }, create: { id: r.id, name: r.name, createdAt: d(r.createdAt) ?? new Date(), updatedAt: d(r.updatedAt) ?? new Date() }, update: { name: r.name } }));

        const rstops = db.prepare('SELECT * FROM "RouteStopTemplate"').all() as any[];
        await migrate('RouteStopTemplate', rstops, r => prisma.routeStopTemplate.upsert({ where: { id: r.id }, create: { id: r.id, routeTemplateId: r.routeTemplateId, name: r.name, sequence: r.sequence }, update: { name: r.name, sequence: r.sequence } }));

        const trips = db.prepare('SELECT * FROM "Trip"').all() as any[];
        await migrate('Trip', trips, r => prisma.trip.upsert({ where: { id: r.id }, create: { id: r.id, date: d(r.date) ?? new Date(), priority: n(r.priority), zone: n(r.zone), vehicle: n(r.vehicle), driver: n(r.driver), provider: n(r.provider), auxiliar: n(r.auxiliar), auxiliar2: n(r.auxiliar2), auxiliar3: n(r.auxiliar3), businessUnit: n(r.businessUnit), distributionType: n(r.distributionType), contractType: n(r.contractType), vehicleType: n(r.vehicleType), tripType: n(r.tripType), entryTime: n(r.entryTime), exitTime: d(r.exitTime), returnTime: d(r.returnTime), value: n(r.value), paymentStatus: n(r.paymentStatus), paymentDate: d(r.paymentDate), observations: n(r.observations), notes: n(r.notes), status: r.status ?? 'PENDING', startedAt: d(r.startedAt), completedAt: d(r.completedAt), driverComments: n(r.driverComments), proofPhotoUrl: n(r.proofPhotoUrl), createdAt: d(r.createdAt) ?? new Date(), updatedAt: d(r.updatedAt) ?? new Date(), arrivalTime: n(r.arrivalTime), departureTime: n(r.departureTime), isRefrigerated: n(b(r.isRefrigerated)), kmArrival: n(r.kmArrival), kmDeparture: n(r.kmDeparture), reason: n(r.reason), temperature: n(r.temperature), reparto: n(r.reparto), locality: n(r.locality), vuelta: n(r.vuelta) }, update: { status: r.status ?? 'PENDING' } }));

        const routes = db.prepare('SELECT * FROM "Route"').all() as any[];
        await migrate('Route', routes, r => prisma.route.upsert({ where: { id: r.id }, create: { id: r.id, tenantId: r.tenantId, date: d(r.date) ?? new Date(), status: r.status ?? 'PLANNED', vehicleId: n(r.vehicleId), driverId: n(r.driverId), tripId: n(r.tripId), totalKm: n(r.totalKm), estimatedTime: n(r.estimatedTime), actualStartTime: d(r.actualStartTime), actualEndTime: d(r.actualEndTime), createdAt: d(r.createdAt) ?? new Date(), updatedAt: d(r.updatedAt) ?? new Date() }, update: { status: r.status ?? 'PLANNED' } }));

        const stops = db.prepare('SELECT * FROM "Stop"').all() as any[];
        await migrate('Stop', stops, r => prisma.stop.upsert({ where: { id: r.id }, create: { id: r.id, routeId: r.routeId, clientId: r.clientId, sequence: r.sequence, plannedEta: d(r.plannedEta), actualArrival: d(r.actualArrival), actualDeparture: d(r.actualDeparture), status: r.status ?? 'PENDING', reasonCode: n(r.reasonCode), observations: n(r.observations), proofPhotoUrl: n(r.proofPhotoUrl), deliveryWithoutIssues: n(b(r.deliveryWithoutIssues)), signatureUrl: n(r.signatureUrl) }, update: { status: r.status ?? 'PENDING' } }));

        const tripStops = db.prepare('SELECT * FROM "TripStop"').all() as any[];
        await migrate('TripStop', tripStops, r => prisma.tripStop.upsert({ where: { id: r.id }, create: { id: r.id, tripId: r.tripId, name: r.name, clientId: n(r.clientId), sequence: r.sequence, actualArrival: d(r.actualArrival), actualDeparture: d(r.actualDeparture), status: r.status ?? 'PENDING', observations: n(r.observations), failedReason: n(r.failedReason), latitude: n(r.latitude), longitude: n(r.longitude) }, update: { status: r.status ?? 'PENDING' } }));

        const salaries = db.prepare('SELECT * FROM "EmployeeSalary"').all() as any[];
        await migrate('EmployeeSalary', salaries, r => prisma.employeeSalary.upsert({ where: { id: r.id }, create: { id: r.id, year: Number(r.year) || 2026, month: r.month, firstName: n(r.firstName), lastName: r.lastName, role: n(r.role), grossSalary: n(r.grossSalary), dailyWage: n(r.dailyWage), seniority: n(r.seniority), baseScale: n(r.baseScale), createdAt: d(r.createdAt) ?? new Date(), updatedAt: d(r.updatedAt) ?? new Date() }, update: { grossSalary: n(r.grossSalary) } }));

        const maintenance = db.prepare('SELECT * FROM "MaintenanceRecord"').all() as any[];
        await migrate('MaintenanceRecord', maintenance, r => prisma.maintenanceRecord.upsert({ where: { id: r.id }, create: { id: r.id, plate: r.plate, category: n(r.category), month: n(r.month), date: n(r.date), mileage: n(r.mileage), workshop: n(r.workshop), workDone: n(r.workDone), cost: n(r.cost), notes: n(r.notes), createdAt: d(r.createdAt) ?? new Date(), updatedAt: d(r.updatedAt) ?? new Date() }, update: { cost: n(r.cost) } }));

        const settings = db.prepare('SELECT * FROM "AppSettings"').all() as any[];
        await migrate('AppSettings', settings, r => prisma.appSettings.upsert({ where: { id: r.id }, create: { id: r.id, key: r.key, value: r.value, updatedAt: d(r.updatedAt) ?? new Date() }, update: { value: r.value } }));

        const alerts = db.prepare('SELECT * FROM "Alert"').all() as any[];
        await migrate('Alert', alerts, r => prisma.alert.upsert({ where: { id: r.id }, create: { id: r.id, tenantId: n(r.tenantId), type: r.type, title: r.title, text: r.text, timeLabel: n(r.timeLabel), createdAt: d(r.createdAt) ?? new Date() }, update: { title: r.title } }));

        const repartos = db.prepare('SELECT * FROM "Reparto"').all() as any[];
        await migrate('Reparto', repartos, r => prisma.reparto.upsert({ where: { id: r.id }, create: { id: r.id, name: r.name, tenantId: r.tenantId ?? 'default-tenant', createdAt: d(r.createdAt) ?? new Date() }, update: { name: r.name } }));

        const repartoEstabs = db.prepare('SELECT * FROM "RepartoEstablishment"').all() as any[];
        await migrate('RepartoEstablishment', repartoEstabs, r => prisma.repartoEstablishment.upsert({ where: { id: r.id }, create: { id: r.id, repartoId: r.repartoId, excelName: r.excelName, sequence: r.sequence ?? 0 }, update: { excelName: r.excelName } }));

        const mappings = db.prepare('SELECT * FROM "EstablishmentMapping"').all() as any[];
        await migrate('EstablishmentMapping', mappings, r => prisma.establishmentMapping.upsert({ where: { id: r.id }, create: { id: r.id, excelName: r.excelName, clientId: r.clientId }, update: { clientId: r.clientId } }));

        // Resetear secuencias de autoincrement en PostgreSQL para evitar conflictos en nuevos registros
        for (const table of ['Route', 'Stop', 'Trip', 'TripStop', 'TripLocation', 'RepartoEstablishment']) {
            try {
                await prisma.$executeRawUnsafe(`SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), COALESCE(MAX(id), 1)) FROM "${table}"`);
            } catch { /* tabla vacía, sin problema */ }
        }

        results['DeviceLocation'] = { ok: 0, note: 'GPS histórico omitido (no crítico)' };

    } finally {
        await prisma.$executeRawUnsafe('SET session_replication_role = DEFAULT');
        db.close();
    }

    res.json({ success: true, results });
});
// ── FIN ──────────────────────────────────────────────────────────────────────

const host = process.env.HOST || '0.0.0.0';

// ── Cleanup automático de datos históricos ────────────────────────────────────
async function cleanupOldData() {
    const now = Date.now();
    const thirtyDaysAgo  = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const ninetyDaysAgo  = new Date(now - 90 * 24 * 60 * 60 * 1000);

    // El GPS ya no se borra: los ultimos 60 dias quedan segundo a segundo y
    // lo mas viejo se ralea a un punto cada 10 s (ver gpsRaleo.ts, 20-nov-2026).
    try {
        const n = await ralearGpsViejo(prisma);
        if (n > 0) console.log(`[cleanup] GPS: ${n} puntos raleados (quedan uno cada ${GPS_SEGUNDOS_RALEO} s)`);
    } catch (e) { console.error('[cleanup] Error GPS:', e); }

    try {
        const r = await (prisma as any).auditLog.deleteMany({ where: { createdAt: { lt: ninetyDaysAgo } } });
        if (r.count > 0) console.log(`[cleanup] AuditLog: ${r.count} registros borrados`);
    } catch { /* tabla puede no existir */ }

    try {
        const r = await prisma.alert.deleteMany({ where: { createdAt: { lt: thirtyDaysAgo } } });
        if (r.count > 0) console.log(`[cleanup] Alerts: ${r.count} registros borrados`);
    } catch (e) { console.error('[cleanup] Error alerts:', e); }

    // Limpiar fotos de entrega > 90 días
    try {
        if (fs.existsSync(uploadsDir)) {
            const cutoff = now - 90 * 24 * 60 * 60 * 1000;
            let deleted = 0;
            for (const file of fs.readdirSync(uploadsDir)) {
                const fp = path.join(uploadsDir, file);
                try {
                    const stat = fs.statSync(fp);
                    if (stat.mtimeMs < cutoff) { fs.unlinkSync(fp); deleted++; }
                } catch { /* skip */ }
            }
            if (deleted > 0) console.log(`[cleanup] Fotos: ${deleted} archivos borrados`);
        }
    } catch (e) { console.error('[cleanup] Error fotos:', e); }
}

function startCleanupJob() {
    cleanupOldData().catch(e => console.error('[cleanup] Error inicial:', e));
    setInterval(() => cleanupOldData().catch(e => console.error('[cleanup] Error periódico:', e)), 24 * 60 * 60 * 1000);
    console.log('[cleanup] Job iniciado — ralea GPS viejo, limpia Audit/Alerts/Fotos cada 24h');
}

async function bootstrapData() {
    try {
        await ensureSchemaReady();
        await initTenant();
        startupReady = true;
        startupError = null;
        console.log('[startup] Data initialization complete.');
        startCleanupJob();
        backfillAddressesFromCoords().catch(() => {});
    } catch (err) {
        console.error('[startup] Fatal startup error:', err);
        startupError = (err as any)?.message || String(err);
        // Dejamos logs visibles unos segundos y reiniciamos el contenedor.
        setTimeout(() => process.exit(1), 2000);
    }
}

if (false) app.post('/api/admin/create-admin-users', async (req: any, res: any) => {
    const { key } = req.body || {};
    if (key !== 'r14-create-admins-2026') return res.status(403).json({ error: 'Forbidden' });

    const admins = [
        { username: 'juanma',  fullName: 'Juanma',   password: 'r14' },
        { username: 'german',  fullName: 'German',   password: 'r14' },
        { username: 'gabriel', fullName: 'Gabriel',  password: 'r14' },
    ];

    await prisma.tenant.upsert({
        where: { id: 'default-tenant' },
        update: {},
        create: { id: 'default-tenant', name: 'Real de Catorce' }
    });

    const results: any[] = [];
    for (const a of admins) {
        try {
            const existing = await prisma.user.findFirst({ where: { username: a.username } });
            if (existing) {
                results.push({ username: a.username, status: 'ya existe', id: existing.id });
                continue;
            }
            const hashed = await hashPassword(a.password);
            const user = await prisma.user.create({
                data: { username: a.username, password: hashed, fullName: a.fullName, role: 'ADMIN', tenantId: 'default-tenant' }
            });
            results.push({ username: a.username, status: 'creado', id: user.id });
        } catch (e: any) {
            results.push({ username: a.username, status: 'error', error: e.message });
        }
    }
    return res.json({ results });
});

httpServer.listen(port, host, () => {
    console.log(`R14 server listening on ${host}:${port}`);
    // No bloquea el healthcheck de Railway.
    bootstrapData().catch((err) => {
        console.error('[startup] Unexpected bootstrap failure:', err);
        startupError = (err as any)?.message || String(err);
        setTimeout(() => process.exit(1), 2000);
    });
});
