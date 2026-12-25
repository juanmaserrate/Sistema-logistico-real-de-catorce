/* ============================================================================
 * AVISOS DEL GPS DE LOS CELULARES
 * ============================================================================
 *   - Alertas en vivo para la Torre (cada 60 s): celular sin datos, GPS cortado,
 *     y camion detenido fuera de una parada. Opcional: pedirle solo que reinicie el GPS.
 *   - A la hora configurada: guarda la calidad del dia y, si esta prendido,
 *     manda el mail "Celulares del dia" con los que quedaron por debajo del umbral.
 *   - Pasada la medianoche: deja cerrado el dia anterior.
 *   - Los sabados: sube el Excel de la semana a SharePoint, si esta prendido.
 *
 * Configuracion en AppSettings, clave 'gps_avisos'. Por defecto solo andan las
 * alertas: el mail, el Excel y el reinicio automatico arrancan apagados.
 *
 * Importar este archivo no hace nada: los relojes arrancan en iniciarAvisosGps.
 * Ningun error de aca puede tirar el servidor.
 * ========================================================================= */
import {
    AlertaTorre, ConfigAvisosGps, EVENTO_ALERTAS, EVENTO_REINICIAR_GPS,
    LeerTorre, OrdenReiniciarGps, PrioridadAlerta, RespuestaAlertas, RespuestaTorreR1, UnidadTorreR1,
} from './contratosTorre';
import {
    CLAVE_CONFIG, FilaCalidad, armarCalidad, armarExcelCalidad, calcularDia, diaBA, diaDeSemana, esDia,
    guardarFilas, leerConfigAvisosGps, minutosBA, soloOficina, sumarDias, unidadesPorChofer, validarConfigAvisos,
} from './calidadGps';
import { enviarMail, mailConfigurado, plantillaMail } from './mailer';
import { sharepointConfigurado, subirArchivo } from './sharepoint';
import { textoMinutos } from './torreEnVivo';

const CLAVE_SERVICIO = 'r14-basestop-2026';     // la misma de las demas rutas /api/admin
const ALERTAS_CADA_MS = 60 * 1000;
const PRIMERA_REVISION_MS = 3000;
const REVISAR_DIA_CADA_MS = 5 * 60 * 1000;
export const REINICIO_CADA_MS = 10 * 60 * 1000;
const EXCEL_DESDE_HORA = 3;                     // el sabado de madrugada, como el reporte de la Torre
const EXCEL_REINTENTO_MS = 60 * 60 * 1000;
const DIAS_PARA_CERRAR = 7;                     // si el servidor estuvo caido, completa lo que falte de la semana

// Marcas en AppSettings: el ultimo dia en que se hizo cada cosa
const MARCA_CIERRE = 'gps_calidad_cierre_ultimo';
const MARCA_PARCIAL = 'gps_calidad_parcial_ultimo';
const MARCA_MAIL = 'gps_mail_ultimo';
const MARCA_EXCEL = 'gps_excel_ultimo';

// ─────────────────────────── Alertas (puro) ───────────────────────────

const ORDEN_PRIORIDAD: Record<PrioridadAlerta, number> = { alta: 0, media: 1, baja: 2 };

/** La lista de alertas de este momento.
 *  `previas`: la lista anterior, para que la hora de inicio no baile unos segundos.
 *  `reinicios`: a que hora se le pidio a cada chofer que reinicie el GPS. */
export function armarAlertas(torre: RespuestaTorreR1, cfg: ConfigAvisosGps, ahora: Date,
    previas: AlertaTorre[] = [], reinicios: Map<string, number> = new Map()): AlertaTorre[] {
    const res: AlertaTorre[] = [];
    const ms = ahora.getTime();
    for (const u of torre.repartos) {
        if (u.estado !== 'en_viaje' || u.dePrueba || !u.salud) continue;
        const s = u.salud;
        const base = { driverId: u.driverId, reparto: u.reparto, chofer: u.chofer, usuarioApp: u.usuarioApp };
        const agregar = (tipo: AlertaTorre['tipo'], prioridad: PrioridadAlerta, desdeMs: number, titulo: string, resto: Pick<AlertaTorre, 'detalle' | 'accion' | 'causa'>) => {
            const id = tipo + ':' + u.driverId;
            const antes = previas.filter((a) => a.id === id)[0];
            const desde = antes && Math.abs(Date.parse(antes.desde) - desdeMs) < 30000 ? Date.parse(antes.desde) : desdeMs;
            const minutos = Math.max(0, Math.floor((ms - desde) / 60000));
            const pedido = reinicios.get(u.driverId);
            res.push({
                id, tipo, prioridad, ...base, titulo: `${u.reparto} · ${titulo} ${textoMinutos(minutos)}`, ...resto,
                desde: new Date(desde).toISOString(), minutos,
                reinicioPedido: pedido != null && ms - pedido < REINICIO_CADA_MS,
            });
        };

        if (s.frescura === 'sin_datos') {
            // Si hoy no mando nunca nada, se cuenta desde que arranco el viaje
            const viaje = u.viajes.filter((v) => v.routeId === u.viajeActual)[0];
            const inicio = viaje && viaje.inicio ? Date.parse(viaje.inicio) : NaN;
            const desde = s.datoHaceSeg != null ? ms - s.datoHaceSeg * 1000 : inicio;
            if (isFinite(desde) && ms - desde > cfg.minutosAlerta * 60000) {
                agregar('sin_datos', 'alta', desde, s.datoHaceSeg != null ? 'sin datos hace' : 'no mandó ningún dato en', {
                    detalle: s.detalle, causa: s.causa, accion: s.accion || 'Llamalo y pedile que abra la app R14.',
                });
            }
            continue;       // sin datos no se sabe si sigue detenido
        }
        if (s.causa === 'gps_cortado') {
            // El celular late (por eso figura al dia), pero el camion anda sin GPS
            const viaje = u.viajes.filter((v) => v.routeId === u.viajeActual)[0];
            const desde = s.puntoHaceSeg != null ? ms - s.puntoHaceSeg * 1000 : viaje && viaje.inicio ? Date.parse(viaje.inicio) : NaN;
            if (isFinite(desde) && ms - desde > cfg.minutosAlerta * 60000) {
                agregar('sin_datos', 'alta', desde, 'sin GPS hace', {
                    detalle: s.detalle, causa: s.causa, accion: s.accion || 'Llamalo y pedile que abra la app R14.',
                });
            }
            continue;       // tampoco se sabe donde esta parado
        }
        const quieto = u.situacion.codigo === 'detenido' && u.situacion.desde ? Date.parse(u.situacion.desde) : NaN;
        if (isFinite(quieto) && ms - quieto > cfg.minutosDetenido * 60000) {
            agregar('detenido_fuera_de_parada', 'baja', quieto, 'detenido hace', {
                detalle: 'El celular reporta bien, pero el camión está parado fuera de una parada y del depósito.', causa: null,
                accion: 'Llamalo para saber si tuvo un problema.',
            });
        }
    }
    return res.sort((a, b) => ORDEN_PRIORIDAD[a.prioridad] - ORDEN_PRIORIDAD[b.prioridad] || Date.parse(a.desde) - Date.parse(b.desde));
}

/** Si cambio algo que importe. Que pase un minuto no es un cambio: la pantalla
 *  tiene `desde` para seguir contando sola. */
export function firmaDeAlertas(xs: AlertaTorre[]): string {
    return JSON.stringify(xs.map((a) => [a.id, a.causa, a.detalle, a.accion, a.desde, a.reinicioPedido]));
}

/** Los choferes a los que hay que pedirles que reinicien el GPS. El celular esta
 *  vivo, asi que casi nunca figuran como "sin datos": se miran todos los que estan en viaje. */
export function paraReiniciar(torre: RespuestaTorreR1, cfg: ConfigAvisosGps, ahora: Date, reinicios: Map<string, number>): UnidadTorreR1[] {
    if (!cfg.autoReinicio) return [];
    return torre.repartos.filter((u) => u.estado === 'en_viaje' && !u.dePrueba && u.salud && u.salud.causa === 'gps_cortado'
        && ahora.getTime() - (reinicios.get(u.driverId) ?? -Infinity) >= REINICIO_CADA_MS);
}

// ─────────────────────────── Mail del dia (puro) ───────────────────────────

/** Un viaje mas corto que esto, sin puntos, todavia no dice nada del celular. */
const MINUTOS_SIN_NADA = 30;

/** Los que no mandaron ni un punto en todo el viaje. */
export function sinNingunPunto<T extends { puntos: number; minEnViaje: number }>(filas: T[]): T[] {
    return filas.filter((f) => f.puntos === 0 && f.minEnViaje >= MINUTOS_SIN_NADA);
}

/** Los que quedaron por debajo del umbral, peores primero. */
export function bajoElUmbral<T extends { pctConGps: number | null; minSinGps: number }>(filas: T[], umbral: number): T[] {
    return filas.filter((f) => f.pctConGps != null && f.pctConGps < umbral)
        .sort((a, b) => (a.pctConGps as number) - (b.pctConGps as number) || b.minSinGps - a.minSinGps);
}

export function pasoLaHora(ahora: Date, hora: string): boolean {
    const [hh, mm] = hora.split(':').map(Number);
    return minutosBA(ahora) >= hh * 60 + mm;
}

/** ¿Toca mandar el mail AHORA? Es la unica puerta: ante cualquier duda, no. */
export function tocaMandarMail(e: {
    cfg: ConfigAvisosGps; ahora: Date; ultimoEnvio: string | null; bajos: number; destinatarios: string[]; mailListo: boolean;
}): { mandar: boolean; motivo: string } {
    const no = (motivo: string) => ({ mandar: false, motivo });
    if (e.cfg.mail !== true) return no('apagado');
    if (!e.mailListo) return no('mail sin configurar');
    if (!pasoLaHora(e.ahora, e.cfg.hora)) return no('todavía no es la hora');
    if (e.ultimoEnvio === diaBA(e.ahora)) return no('ya se hizo hoy');
    if (!e.destinatarios.length) return no('sin destinatarios');
    if (!(e.bajos > 0)) return no('nadie por debajo del umbral');
    return { mandar: true, motivo: 'toca' };
}

const escapar = (v: any) => String(v ?? '—').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function armarMail(filas: FilaCalidad[], dia: string, umbral: number): { asunto: string; html: string; cantidad: number } {
    const bajos = bajoElUmbral(filas, umbral);
    const fecha = dia.split('-').reverse().join('/');
    const mudos = sinNingunPunto(filas);
    const n = bajos.length, total = n + mudos.length;
    const asunto = `R14 · Celulares del día: ${total} con el GPS flojo — ${fecha}`;
    const celda = (v: string, extra = '') => `<td style="border:1px solid #d9dfec;padding:6px 8px;font-size:13px;${extra}">${v}</td>`;
    const cuerpo = bajos.map((f) => `<tr>
            ${celda(`<b>${escapar(f.reparto || f.usuarioApp)}</b>`)}
            ${celda(escapar(f.chofer))}
            ${celda(`${(f.pctConGps as number).toFixed(1).replace('.', ',')} %`, `text-align:right;font-weight:bold;color:${(f.pctConGps as number) < 70 ? '#b91c1c' : '#b45309'}`)}
            ${celda(String(f.minSinGps), 'text-align:right')}
            ${celda(escapar(f.causaPrincipal || 'No se pudo saber la causa.'))}
        </tr>`).join('');
    const sinNada = mudos.map((f) => escapar(f.reparto || f.usuarioApp));
    const html = plantillaMail('Celulares del día',
        n ? `El ${fecha}, <b>${n}</b> ${n === 1 ? 'celular mandó' : 'celulares mandaron'} el GPS menos del ${umbral} % de lo que anduvo el camión.`
            : mudos.length ? `El ${fecha}, <b>${mudos.length}</b> ${mudos.length === 1 ? 'celular no mandó' : 'celulares no mandaron'} ningún dato de GPS.`
                : `El ${fecha} no hubo ningún celular por debajo del ${umbral} %.`,
        (n ? `<table style="border-collapse:collapse;width:100%">
        <thead><tr style="background:#141F46;color:#fff">
            ${['Reparto', 'Chofer', 'Con GPS', 'Minutos sin GPS', 'Causa'].map((h) => `<th style="border:1px solid #d9dfec;padding:6px 8px;font-size:12px;text-align:left">${h}</th>`).join('')}
        </tr></thead>
        <tbody>${cuerpo}</tbody>
    </table>
    <p style="margin:14px 0 0;font-size:12px;color:#555">Pedile a cada chofer que abra la app R14 y toque «Preparar el celular».</p>` : '')
        + (sinNada.length ? `<p style="margin:10px 0 0;font-size:12px;color:#555">No mandaron ni un punto en todo el viaje: ${sinNada.join(', ')}.</p>` : ''));
    return { asunto, html, cantidad: total };
}

// ─────────────────────────── Excel semanal y cierre (puro) ───────────────────────────

export function tocaSubirExcel(e: { cfg: ConfigAvisosGps; ahora: Date; ultimo: string | null; sharepointListo: boolean }): boolean {
    const hoy = diaBA(e.ahora);
    return e.cfg.excel === true && e.sharepointListo && diaDeSemana(hoy) === 6
        && minutosBA(e.ahora) >= EXCEL_DESDE_HORA * 60 && e.ultimo !== hoy;
}

/** Los dias de la ultima semana que todavia no tienen el numero definitivo. */
export function diasPorCerrar(hoy: string, filas: { dia: string; cerrado: boolean }[]): string[] {
    const res: string[] = [];
    for (let i = DIAS_PARA_CERRAR; i >= 1; i--) {
        const dia = sumarDias(hoy, -i);
        const suyas = filas.filter((f) => f.dia === dia);
        if (!suyas.length || suyas.some((f) => !f.cerrado)) res.push(dia);
    }
    return res;
}

// ─────────────────────────── Ayudas con base ───────────────────────────

/** Los del mail de viajes sin cerrar (mail_avisos), o MAIL_TO: igual que leerConfigAvisos en index.ts. */
async function destinatariosDe(prisma: any, cfg: ConfigAvisosGps): Promise<string[]> {
    if (cfg.destinatarios.length) return cfg.destinatarios;
    const limpiar = (xs: any[]) => xs.map((x) => String(x).trim()).filter(Boolean);
    try {
        const fila = await prisma.appSettings.findUnique({ where: { key: 'mail_avisos' } });
        const to = fila ? (JSON.parse(fila.value) || {}).to : null;
        if (Array.isArray(to) && to.length) return limpiar(to);
    } catch { /* quedan los de MAIL_TO */ }
    return limpiar(String(process.env.MAIL_TO || '').split(','));
}

async function leerMarca(prisma: any, clave: string): Promise<string | null> {
    const fila = await prisma.appSettings.findUnique({ where: { key: clave } });
    if (!fila) return null;
    try { return String(JSON.parse(fila.value)); } catch { return null; }
}

async function ponerMarca(prisma: any, clave: string, dia: string): Promise<void> {
    const value = JSON.stringify(dia);
    await prisma.appSettings.upsert({ where: { key: clave }, update: { value }, create: { key: clave, value } });
}

/** Se queda con el dia ANTES de mandar. Devuelve true a uno solo: durante un
 *  deploy hay dos servidores a la vez, y el mail no puede salir repetido. */
export async function reservarDia(prisma: any, clave: string, dia: string): Promise<boolean> {
    const value = JSON.stringify(dia);
    const r = await prisma.appSettings.updateMany({ where: { key: clave, value: { not: value } }, data: { value } });
    if (r.count > 0) return true;
    if (await prisma.appSettings.findUnique({ where: { key: clave } })) return false;
    try {
        await prisma.appSettings.create({ data: { key: clave, value } });
        return true;
    } catch (e: any) {
        if (e && e.code === 'P2002') return false;      // la creo el otro servidor
        throw e;
    }
}

// ─────────────────────────── Arranque ───────────────────────────

export function iniciarAvisosGps(app: any, deps: {
    prisma: any;
    requireAuth: (req: any, res: any, next: any) => any;
    io: any;
    leerTorre: LeerTorre | null;
    logAction: (req: any, action: any, entity: string, entityId?: any, entityName?: any, before?: any, after?: any) => Promise<any>;
}): { revisarAlertas: (ahora?: Date) => Promise<void>; revisarDia: (ahora?: Date) => Promise<void>; detener: () => void } {
    const { prisma, io, leerTorre } = deps;
    let alertas: AlertaTorre[] = [];
    const reinicios = new Map<string, number>();
    let ocupadoAlertas = false, ocupadoDia = false;
    // Hasta que la lista no se arme bien no se contesta: una lista vacia se lee «Todo en orden»
    let listaDeAlertas: 'sin_revisar' | 'ok' | 'apagadas' = 'sin_revisar';
    let excelFallo = 0;
    // Segunda traba, por si la base no guarda la marca: en este proceso, un mail por dia
    let mailDelDia: string | null = null;

    const respuesta = (ahora: Date): RespuestaAlertas => ({ servidorAhora: ahora.toISOString(), alertas });
    const publicar = (nuevas: AlertaTorre[], ahora: Date) => {
        const cambio = firmaDeAlertas(nuevas) !== firmaDeAlertas(alertas);
        alertas = nuevas;
        // Solo a 'torre3d', que pide sesion de oficina (torre:mirar en torreEnVivo.ts). A la
        // sala 'torre' entra cualquier conexion sin sesion, y esto lleva nombres de choferes.
        if (cambio && io) io.to('torre3d').emit(EVENTO_ALERTAS, respuesta(ahora));
    };

    /** Guarda la hora y recien despues manda la orden. La marca en la base evita
     *  repetirla aunque el servidor se reinicie. */
    const pedirReinicio = async (u: UnidadTorreR1, ahora: Date) => {
        reinicios.set(u.driverId, ahora.getTime());
        const r = await prisma.estadoCelular.updateMany({
            where: {
                driverId: u.driverId,
                OR: [{ reinicioPedidoEn: null }, { reinicioPedidoEn: { lte: new Date(ahora.getTime() - REINICIO_CADA_MS) } }],
            },
            data: { reinicioPedidoEn: ahora },
        });
        if (!r.count || !io) return;
        const orden: OrdenReiniciarGps = { driverId: u.driverId, at: ahora.toISOString() };
        io.to('driver:' + u.driverId).emit(EVENTO_REINICIAR_GPS, orden);
        console.log(`[avisos-gps] se le pidió a ${u.usuarioApp} que reinicie el GPS`);
    };

    const revisarAlertas = async (ahora: Date = new Date()): Promise<void> => {
        if (ocupadoAlertas || !leerTorre) return;
        ocupadoAlertas = true;
        try {
            const cfg = await leerConfigAvisosGps(prisma);
            if (!cfg.alertas) { publicar([], ahora); listaDeAlertas = 'apagadas'; return; }
            const torre = await leerTorre();
            for (const u of paraReiniciar(torre, cfg, ahora, reinicios)) {
                try { await pedirReinicio(u, ahora); } catch (e: any) { console.warn('[avisos-gps] reinicio:', e?.message || e); }
            }
            publicar(armarAlertas(torre, cfg, ahora, alertas, reinicios), ahora);
            listaDeAlertas = 'ok';
        } catch (e: any) {
            listaDeAlertas = 'sin_revisar';
            console.warn('[avisos-gps] alertas:', e?.message || e);
        } finally {
            ocupadoAlertas = false;
        }
    };

    const cerrarDias = async (hoy: string, ahora: Date) => {
        if (await leerMarca(prisma, MARCA_CIERRE) === hoy) return;
        const guardadas = await prisma.calidadGpsDia.findMany({
            where: { dia: { gte: sumarDias(hoy, -DIAS_PARA_CERRAR), lt: hoy } }, select: { dia: true, cerrado: true },
        });
        for (const dia of diasPorCerrar(hoy, guardadas)) {
            await guardarFilas(prisma, await calcularDia(prisma, dia, ahora, new Map()));
        }
        await ponerMarca(prisma, MARCA_CIERRE, hoy);
    };

    const mailDelDiaSiToca = async (hoy: string, ahora: Date, cfg: ConfigAvisosGps) => {
        if (!pasoLaHora(ahora, cfg.hora)) return;
        const guardado = await leerMarca(prisma, MARCA_PARCIAL) === hoy;
        const quiereMail = cfg.mail && mailConfigurado() && mailDelDia !== hoy && await leerMarca(prisma, MARCA_MAIL) !== hoy;
        if (guardado && !quiereMail) return;

        const filas = await calcularDia(prisma, hoy, ahora, await unidadesPorChofer(leerTorre));
        if (!guardado) {
            await guardarFilas(prisma, filas);
            await ponerMarca(prisma, MARCA_PARCIAL, hoy);
        }
        if (!quiereMail) return;
        const destinatarios = await destinatariosDe(prisma, cfg);
        const mail = armarMail(filas, hoy, cfg.umbralDiario);
        const d = tocaMandarMail({ cfg, ahora, ultimoEnvio: await leerMarca(prisma, MARCA_MAIL), bajos: mail.cantidad, destinatarios, mailListo: true });
        // El dia se marca aunque no haya nadie: el control ya se hizo. Y se marca
        // antes de mandar: si algo falla en el medio, se pierde un mail, no sale dos veces.
        if (!await reservarDia(prisma, MARCA_MAIL, hoy)) return;
        mailDelDia = hoy;
        if (!d.mandar) { console.log('[avisos-gps] mail del día: no se manda (' + d.motivo + ')'); return; }
        const r = await enviarMail(mail.asunto, mail.html, destinatarios);
        console.log(`[avisos-gps] mail del día: ${mail.cantidad} celulares (enviado: ${r.ok})`);
    };

    const excelSiToca = async (hoy: string, ahora: Date, cfg: ConfigAvisosGps) => {
        if (ahora.getTime() - excelFallo < EXCEL_REINTENTO_MS) return;
        if (!tocaSubirExcel({ cfg, ahora, ultimo: null, sharepointListo: sharepointConfigurado() })) return;
        if (!tocaSubirExcel({ cfg, ahora, ultimo: await leerMarca(prisma, MARCA_EXCEL), sharepointListo: true })) return;
        const desde = sumarDias(hoy, -7), hasta = sumarDias(hoy, -1);
        const filas = await prisma.calidadGpsDia.findMany({ where: { dia: { gte: desde, lte: hasta } } });
        if (filas.length) {
            const libro = await armarExcelCalidad(armarCalidad(filas, new Map(), { desde, hasta, umbral: cfg.umbralDiario, ahora }));
            const r = await subirArchivo(`Calidad GPS semanal ${hasta}.xlsx`, libro);
            if (!r.ok) {
                excelFallo = ahora.getTime();       // se vuelve a probar en una hora
                console.warn('[avisos-gps] Excel semanal:', r.error);
                return;
            }
            console.log('[avisos-gps] Excel semanal subido:', r.nombre);
        }
        await ponerMarca(prisma, MARCA_EXCEL, hoy);
    };

    const revisarDia = async (ahora: Date = new Date()): Promise<void> => {
        if (ocupadoDia) return;
        ocupadoDia = true;
        // Cada paso por separado: que falle uno no frena a los otros
        const paso = async (que: string, f: () => Promise<void>) => {
            try { await f(); } catch (e: any) { console.warn(`[avisos-gps] ${que}:`, e?.message || e); }
        };
        try {
            const hoy = diaBA(ahora);
            const cfg = await leerConfigAvisosGps(prisma);
            await paso('cierre de días', () => cerrarDias(hoy, ahora));
            await paso('mail del día', () => mailDelDiaSiToca(hoy, ahora, cfg));
            await paso('Excel semanal', () => excelSiToca(hoy, ahora, cfg));
        } catch (e: any) {
            console.warn('[avisos-gps] revisión del día:', e?.message || e);
        } finally {
            ocupadoDia = false;
        }
    };

    // ── Rutas ──
    app.get('/api/v1/torre/alertas', deps.requireAuth, soloOficina, (_req: any, res: any) => {
        res.set('Cache-Control', 'no-store');
        if (!leerTorre || listaDeAlertas === 'apagadas') return res.status(404).json({ error: 'Las alertas no están prendidas.' });
        if (listaDeAlertas === 'sin_revisar') return res.status(503).json({ error: 'Todavía no se pudieron armar las alertas.' });
        res.json(respuesta(new Date()));
    });

    const estado = async () => {
        const config = await leerConfigAvisosGps(prisma);
        return {
            config,
            destinatariosDelMail: await destinatariosDe(prisma, config),
            mailConfigurado: mailConfigurado(), sharepointConfigurado: sharepointConfigurado(),
            ultimoMail: await leerMarca(prisma, MARCA_MAIL), ultimoExcel: await leerMarca(prisma, MARCA_EXCEL),
        };
    };

    /** Ver la configuracion. GET /api/admin/gps-avisos?key=... */
    app.get('/api/admin/gps-avisos', async (req: any, res: any) => {
        if (req.query.key !== CLAVE_SERVICIO) return res.status(403).json({ error: 'Forbidden' });
        try { res.json(await estado()); } catch (e: any) { res.status(500).json({ error: e?.message || 'Error' }); }
    });

    /** Cambiarla. POST /api/admin/gps-avisos { key, ...lo que cambia de ConfigAvisosGps } */
    app.post('/api/admin/gps-avisos', async (req: any, res: any) => {
        const { key, ...pedido } = req.body || {};
        if (key !== CLAVE_SERVICIO) return res.status(403).json({ error: 'Forbidden' });
        try {
            const { cambios, errores } = validarConfigAvisos(pedido);
            if (errores.length) return res.status(400).json({ error: errores.join('. ') });
            const antes = await leerConfigAvisosGps(prisma);
            const value = JSON.stringify({ ...antes, ...cambios });
            await prisma.appSettings.upsert({ where: { key: CLAVE_CONFIG }, create: { key: CLAVE_CONFIG, value }, update: { value } });
            await deps.logAction(req, 'UPDATE', 'settings', 0, 'gps_avisos (admin)', antes, JSON.parse(value));
            res.json({ antes, ahora: await estado() });
        } catch (e: any) {
            res.status(500).json({ error: e?.message || 'Error' });
        }
    });

    /** El mail de un dia, para mirarlo. NO lo manda ni guarda nada.
     *  GET /api/admin/gps-avisos/vista-previa-mail?key=...&fecha=AAAA-MM-DD */
    app.get('/api/admin/gps-avisos/vista-previa-mail', async (req: any, res: any) => {
        if (req.query.key !== CLAVE_SERVICIO) return res.status(403).json({ error: 'Forbidden' });
        const ahora = new Date();
        const dia = req.query.fecha ? String(req.query.fecha) : diaBA(ahora);
        if (!esDia(dia) || dia > diaBA(ahora)) return res.status(400).json({ error: 'fecha tiene que ser AAAA-MM-DD, de hoy o de antes' });
        try {
            const cfg = await leerConfigAvisosGps(prisma);
            const unidades = dia === diaBA(ahora) ? await unidadesPorChofer(leerTorre) : new Map<string, UnidadTorreR1>();
            const filas = await calcularDia(prisma, dia, ahora, unidades);
            res.set('Content-Type', 'text/html; charset=utf-8');
            res.send(armarMail(filas, dia, cfg.umbralDiario).html);
        } catch (e: any) {
            res.status(500).json({ error: e?.message || 'Error' });
        }
    });

    // ── Relojes ──
    const relojes = [
        setInterval(() => { void revisarAlertas(); }, ALERTAS_CADA_MS),
        setInterval(() => { void revisarDia(); }, REVISAR_DIA_CADA_MS),
    ];
    // La primera lista, apenas termina de arrancar el servidor (sin esperar el minuto)
    const primera = setTimeout(() => { void revisarAlertas(); }, PRIMERA_REVISION_MS);
    return { revisarAlertas, revisarDia, detener: () => { clearTimeout(primera); relojes.forEach((r) => clearInterval(r)); } };
}
