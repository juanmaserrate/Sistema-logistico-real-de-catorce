/* ============================================================================
 * R14 — TORRE DE CONTROL 3D: EL NUCLEO
 * ============================================================================
 * Paquete B del plan (docs/torre-3d/PLAN.md, secciones 5, 6 y 9.B).
 * JavaScript de navegador, sin build ni librerias. Expone window.R14Torre.
 *
 * Que hace:
 *  - Lleva el estado de la pantalla (repartos, elegido, filtros, capas,
 *    novedades, rastro) y las reglas (orden, avisos, estado visible,
 *    movimiento de un punto nuevo, parada marcada).
 *  - La fuente real de datos: GET /api/v1/torre/en-vivo cada 15 s + socket
 *    (torre:posicion, torre:app, stop:updated, route:updated, trip:*).
 *  - El reloj unico: servidorAhora + tiempo transcurrido. Nunca Date.now()
 *    para una antiguedad.
 *  - El teclado, el tamano de la raiz, el tema, el modo pared.
 *  - DECIDE; NO DIBUJA. El panel (R14TorrePanel) arma el HTML y el mapa
 *    (R14TorreMapa) dibuja dentro de .r14t-mapa. Los dos leen el objeto T.
 *
 * Al cargarse no toca document: se puede cargar con require() en Node para
 * probar las funciones puras (server/scripts/probar_torre_web.js).
 *
 * Camara (acuerdo con el mapa):
 *  - El evento `seleccion` trae { clave, antes, origen }. Con clave = null,
 *    el mapa vuelve a encuadrar la flota. Con una clave, encuadra ese reparto
 *    (desde el mapa solo si hace falta; desde el teclado, esperando 250 ms).
 *  - El evento `camara` es una orden explicita: 'flota' (solo cuando no habia
 *    nadie elegido; si habia, se deselecciona y vale lo de arriba),
 *    'centrar' (dato = clave), 'parada' (dato = id), 'vista3d' (dato = bool).
 * ========================================================================= */
(function () {
    'use strict';

    const G = (typeof window !== 'undefined') ? window : globalThis;
    if (G.R14Torre && G.R14Torre.__version) return;   // ya cargado

    // ─────────────────────────────── Constantes ───────────────────────────────

    const API_EN_VIVO = '/api/v1/torre/en-vivo';
    const API_ALERTAS = '/api/v1/torre/alertas';
    const API_CALIDAD = '/api/v1/torre/calidad-gps';
    // La escala de la Torre (server/src/contratosTorre.ts): hasta 2 min al dia, hasta 5 atrasado, mas es sin datos
    const AL_DIA_SEG = 120;
    const ATRASADO_SEG = 300;
    const DETENIDO_DESDE_MIN = 3;
    const CALIDAD_CADA_TICS = 60;
    // Las causas que hacen que la ubicacion del mapa no sea confiable, aunque el celular este vivo
    const CAUSAS_GRAVES = { sin_permiso: 'Sin permiso de ubicación', ubicacion_apagada: 'Ubicación apagada', gps_cortado: 'GPS cortado' };
    const NO_RESPONDE = { causa: 'no_responde', detalle: 'El celular no responde: puede estar apagado, sin datos o con la app cerrada.', accion: 'Llamalo y pedile que abra la app R14.' };
    const COLORES = ['#2563eb', '#164e63', '#c026d3', '#1e3a8a', '#7c3aed', '#0369a1', '#4c1d95', '#0f172a'];
    const SONDEO_MS = 15000;
    const TOPE_PEDIDO_MS = 12000;
    const ENTRE_FRESCOS_MS = 2000;
    const REINTENTOS_MS = [5000, 10000, 20000, 30000];
    const MAX_NOVEDADES = 200;
    const RASTRO_MAX_LOCAL = 60;
    const BA_MS = 3 * 3600 * 1000;               // Buenos Aires = UTC-3 fijo
    const LS = {
        orden: 'r14.torre.orden',
        capas: 'r14.torre.capas',
        leyenda: 'r14.torre.leyenda',
        vista3d: 'r14.torre.vista3d',
        elegido: 'r14.torre.elegido',             // sessionStorage
        token: 'r14.authToken',
    };
    const ORDENES = ['atencion', 'numero', 'atraso', 'senal'];
    const CONTADORES = ['todos', 'en_viaje', 'con_aviso', 'sin_senal', 'sin_salir', 'terminaron'];
    const CAPAS_DEF = { paradasDeTodos: false, rastro: true, precision: true, edificios: true, sinViaje: true, terminados: false, dePrueba: false };
    const REGLAS_DEF = { radioParadaM: 150, vivoSeg: 20, demoradoSeg: 90, quietoM: 15, saltoM: 300, rastroMin: 6, rastroEspacioM: 30, rastroMax: 50 };

    // ─────────────────────────────── Utilidades ───────────────────────────────

    function num(v, def) { const n = Number(v); return (v === null || v === undefined || v === '' || !isFinite(n)) ? def : n; }
    function ms(iso) { if (iso == null || iso === '') return NaN; if (typeof iso === 'number') return iso; const t = Date.parse(iso); return isFinite(t) ? t : NaN; }
    function dos(n) { return (n < 10 ? '0' : '') + n; }
    function sinAcentos(s) { return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }
    function numeroDe(reparto) { const m = /(\d+)/.exec(String(reparto || '')); return m ? Number(m[1]) : null; }
    function arr(v) { return Array.isArray(v) ? v : []; }

    // ─────────────────────────────── Funciones puras ───────────────────────────────

    /** Doc 02 §10.4: el numero del nombre, modulo 8. Sin numero: suma de letras. */
    function indiceDeColor(reparto) {
        const s = String(reparto || '');
        const m = /(\d+)/.exec(s);
        if (m) return Number(m[1]) % 8;
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 9973;
        return h % 8;
    }

    /** Doc 02 §10.4 (+ "Reparto 31" -> "R31", para los celulares sin viaje). */
    function nombreCorto(reparto) {
        const s = String(reparto || '').trim().toUpperCase();
        let m = /^R\s*0*(\d{1,3})$/.exec(s);              // "R6", "R 06"
        if (m) return 'R' + m[1];
        m = /^REPARTO\s*0*(\d{1,3})$/.exec(s);            // "Reparto 31"
        if (m) return 'R' + m[1];
        m = /#\s*(\d+)\s*$/.exec(s);                      // "Ruta #9123"
        if (m) return '#' + m[1].slice(-4);
        return s.split(/\s+/)[0].slice(0, 5) || '?';      // "CDI", "LIBRE"
    }

    /** "ahora", "hace 12 s", "hace 12 min", "hace 2 h 05 min". */
    function hace(seg) {
        const s = Math.max(0, Math.floor(num(seg, 0)));
        if (s < 5) return 'ahora';
        if (s < 60) return 'hace ' + s + ' s';
        if (s < 3600) return 'hace ' + Math.floor(s / 60) + ' min';
        const m = Math.floor((s % 3600) / 60);
        return 'hace ' + Math.floor(s / 3600) + ' h ' + dos(m) + ' min';
    }

    /** {N} min de 5.5: minutos enteros hacia abajo; desde 60, "{H} h {MM} min". */
    function minutosTexto(seg) {
        const min = Math.max(0, Math.floor(num(seg, 0) / 60));
        if (min < 60) return min + ' min';
        return Math.floor(min / 60) + ' h ' + dos(min % 60) + ' min';
    }

    /** '10:31' (Buenos Aires, UTC-3 fijo). Acepta ISO o milisegundos. */
    function horaCorta(iso) {
        const t = ms(iso);
        if (!isFinite(t)) return '';
        const d = new Date(t - BA_MS);
        return dos(d.getUTCHours()) + ':' + dos(d.getUTCMinutes());
    }

    /** '10:31:05' (Buenos Aires). Para el reloj de la barra. */
    function horaLarga(iso) {
        const t = ms(iso);
        if (!isFinite(t)) return '';
        const d = new Date(t - BA_MS);
        return dos(d.getUTCHours()) + ':' + dos(d.getUTCMinutes()) + ':' + dos(d.getUTCSeconds());
    }

    /** '595 m' | '1,2 km'. */
    function textoDistancia(m) {
        const v = num(m, NaN);
        if (!isFinite(v)) return '';
        const r = Math.round(Math.max(0, v));
        if (r < 1000) return r + ' m';
        return (Math.round(v / 100) / 10).toFixed(1).replace('.', ',') + ' km';
    }

    function tamanoPorAncho(px) {
        const w = num(px, 0);
        if (w >= 1320) return 'g';
        if (w >= 1024) return 'm';
        return 'c';
    }

    function estadoDeStop(status) {
        switch (String(status || '').toUpperCase()) {
            case 'PENDING': return 'pendiente';
            case 'ARRIVED': return 'en_parada';
            case 'COMPLETED': return 'entregada';
            case 'UNDELIVERABLE': return 'no_entregada';
            case 'RETRY': return 'pospuesta';
            default: return 'pendiente';
        }
    }

    /** Igual que el servidor (5.5). */
    function textoDeMotivo(codigo) {
        const c = String(codigo == null ? '' : codigo).trim();
        const tabla = {
            no_habia_nadie: 'No había nadie', local_cerrado: 'Local cerrado', direccion_incorrecta: 'Dirección incorrecta',
            rechaza_recepcion: 'Rechazó la recepción', sin_lugar_descarga: 'No pudo estacionar o descargar',
            calle_cortada: 'Calle cortada', pidio_mas_tarde: 'Pidieron volver más tarde', otro: 'Otro motivo',
            sin_motivo: 'Sin motivo cargado',
        };
        if (!c) return 'Sin motivo cargado';
        if (Object.prototype.hasOwnProperty.call(tabla, c)) return tabla[c];
        const t = c.replace(/_/g, ' ').toLowerCase();
        return t.charAt(0).toUpperCase() + t.slice(1);
    }

    function distanciaM(a, b) {
        if (!a || !b) return NaN;
        const la1 = num(a.lat, NaN), lo1 = num(a.lng, NaN), la2 = num(b.lat, NaN), lo2 = num(b.lng, NaN);
        if (!isFinite(la1) || !isFinite(lo1) || !isFinite(la2) || !isFinite(lo2)) return NaN;
        const R = 6371000, rad = Math.PI / 180;
        const dLa = (la2 - la1) * rad, dLo = (lo2 - lo1) * rad;
        const h = Math.sin(dLa / 2) * Math.sin(dLa / 2) + Math.cos(la1 * rad) * Math.cos(la2 * rad) * Math.sin(dLo / 2) * Math.sin(dLo / 2);
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    function frescuraDe(seg) {
        if (seg == null) return 'sin_datos';
        return seg <= AL_DIA_SEG ? 'al_dia' : (seg <= ATRASADO_SEG ? 'atrasado' : 'sin_datos');
    }

    /** Un celular que no late y esta parado no manda nada (el GPS informa recien a los 5 m).
     *  Mientras la señal de siempre no diga «sin señal», no se lo da por callado.
     *  Mismo criterio que ajustarSinLatido en server/src/saludCelular.ts. */
    function frescuraDeUnidad(u, seg) {
        const f = frescuraDe(seg), s = (u && u.salud) || {}, n = u && u.senal && u.senal.nivel;
        if (f === 'al_dia' || seg == null || s.late !== false || u.estado !== 'en_viaje' || !n || n === 'sin_senal' || n === 'no_aplica') return f;
        return n === 'debil' ? 'atrasado' : 'al_dia';
    }

    /** Lo que se muestra del celular (contrato §2), con la edad corriendo sola entre dos respuestas.
     *  → null si el servidor todavia no manda `salud` (ahi vale todo lo de siempre). */
    function saludVisible(u, datoSeg, minDetenido) {
        const s = u && u.salud;
        if (!s) return null;
        const frescura = frescuraDeUnidad(u, datoSeg);
        const sit = u.situacion || {};
        const anda = !!u._puntoNuevo || (u.movimiento && u.movimiento.estado === 'en_movimiento');
        const detenido = (sit.codigo === 'detenido' && num(minDetenido, 0) >= DETENIDO_DESDE_MIN) || (!anda && /^Detenido/.test(s.texto || ''));
        let texto;
        if (frescura === 'al_dia') texto = detenido ? 'Detenido · al día' : 'Al día';
        else if (frescura === 'atrasado') texto = 'Atrasado ' + minutosTexto(datoSeg);
        else texto = datoSeg == null ? 'Sin datos hoy' : 'Sin datos hace ' + minutosTexto(datoSeg);
        let d = { causa: s.causa || 'ok', detalle: s.detalle || '', accion: s.accion || null };
        // lo que cambio despues de la ultima respuesta
        if (u._puntoNuevo && (d.causa === 'no_responde' || d.causa === 'gps_cortado')) d = { causa: 'ok', detalle: '', accion: null };
        if (frescura === 'sin_datos' && (d.causa === 'ok' || d.causa === 'sin_informar' || !d.detalle)) d = NO_RESPONDE;
        const grave = Object.prototype.hasOwnProperty.call(CAUSAS_GRAVES, d.causa);
        const preventivo = grave || d.causa === 'sin_permiso_siempre';
        const contar = u.estado === 'en_viaje' ? (d.causa !== 'ok' && (frescura !== 'al_dia' || preventivo)) : (u.estado === 'sin_iniciar' && preventivo);
        return { frescura, texto, causa: d.causa, detalle: contar ? d.detalle : '', accion: contar ? d.accion : null, grave, preventivo, enViaje: u.estado === 'en_viaje' };
    }

    /** ¿Esta sin datos? Con `salud` manda la escala nueva; si no, la señal de siempre. */
    function sinDatosDe(u) {
        if (u && u.salud) return u.estado === 'en_viaje' && (u._fr ? u._fr.frescura : u.salud.frescura) === 'sin_datos';
        return !!(u && u.senal && u.senal.nivel === 'sin_senal');
    }

    /** Las barritas tienen que decir lo mismo que la frescura. */
    function nivelVisible(u) {
        const s = (u && u.senal) || {}, n = s.nivel || 'no_aplica';
        const f = u && u._fr;
        if (!f || !f.enViaje) return n;
        if (f.frescura === 'sin_datos') return 'sin_senal';
        if (f.frescura === 'atrasado') return 'debil';
        if (n === 'sin_senal') return 'buena';
        return (n === 'debil' && (s.causa === 'demorado' || s.causa === 'detenido_largo' || s.causa === 'atrasado')) ? 'buena' : n;
    }

    /** La frase y el tono que se muestran (Doc 02 §10.4). Gana la primera que se cumple. */
    function estadoVisible(u, edadSenalSeg, minDetenido) {
        const s = u.senal || {}, sit = u.situacion || {};
        const cuanto = (edadSenalSeg == null) ? '' : ' ' + hace(edadSenalSeg);
        if (u.estado === 'terminado')   return { codigo: 'termino',     tono: 'neutro', texto: sit.texto || 'Terminó' };
        const f = u._fr;
        if (f && f.enViaje) {
            if (f.frescura === 'sin_datos') return { codigo: 'sin_senal', tono: 'mal', texto: f.texto };
            const r = estadoSegunSituacion(u, minDetenido);
            if (sit.codigo === 'detenido') r.texto = 'Detenido · al día' + (minDetenido >= 1 ? ' (' + minutosTexto(minDetenido * 60) + ')' : '');
            if (!u.posicion || !r.texto) r.texto = f.texto;
            const antes = f.frescura === 'atrasado' ? f.texto : (f.grave ? CAUSAS_GRAVES[f.causa] : '');
            if (antes) { r.tono = 'aviso'; r.texto = (r.texto === f.texto || sit.codigo === 'detenido') ? antes : antes + ' · ' + r.texto; }
            return r;
        }
        // Una sola frase para todo lo que es "sin señal" (cortado, GPS apagado o sin ubicación hoy)
        if (s.nivel === 'sin_senal')    return { codigo: 'sin_senal',   tono: 'mal',    texto: 'Sin señal' + cuanto };
        if (u.estado === 'sin_iniciar') return { codigo: 'sin_salir',   tono: 'neutro', texto: 'Todavía no salió' };
        if (!u.posicion)                return { codigo: 'sin_senal',   tono: 'mal',    texto: 'Sin señal' + cuanto };
        return estadoSegunSituacion(u, minDetenido);
    }

    function estadoSegunSituacion(u, minDetenido) {
        const sit = u.situacion || {};
        if (sit.codigo === 'en_parada')            return { codigo: 'en_parada',     tono: 'ok',     texto: sit.texto };
        if (sit.codigo === 'en_parada_sin_marcar') return { codigo: 'parece_parada', tono: 'aviso',  texto: sit.texto };
        if (sit.codigo === 'en_deposito')          return { codigo: 'en_deposito',   tono: 'neutro', texto: sit.texto };
        if (sit.codigo === 'detenido')             return { codigo: 'detenido',      tono: minDetenido >= 10 ? 'aviso' : 'neutro', texto: sit.texto };
        const anda = u.movimiento && u.movimiento.estado === 'en_movimiento';
        return { codigo: anda ? 'andando' : 'quieto', tono: 'ok', texto: sit.texto || 'En camino' };
    }

    function viajeActualDe(u) {
        const vs = arr(u && u.viajes);
        if (!vs.length) return null;
        if (u.viajeActual != null) {
            for (const v of vs) if (v.routeId === u.viajeActual) return v;
        }
        for (const v of vs) if (v.estado === 'en_curso') return v;
        for (const v of vs) if (v.estado === 'sin_iniciar') return v;
        return vs[vs.length - 1];
    }

    const RANGO_TONO = { mal: 0, aviso: 1, neutro: 2, ok: 3 };

    /** Tabla del Doc 02 §4.4 + el 12 (C20). Ordenados del mas grave al menos
     *  grave (mal, aviso, neutro) y, dentro del tono, por numero de aviso.
     *  edadSenalSeg (opcional) es para "Sin señal hace 12 min". */
    function avisosDe(u, minDetenido, edadSenalSeg) {
        const out = [];
        if (!u) return out;
        const s = u.senal || {}, sit = u.situacion || {}, cel = u.celular || {};
        const v = viajeActualDe(u);
        const c = (v && v.conteo) || {};
        const plural = (n, uno, varios) => n + ' ' + (n === 1 ? uno : varios);
        const f = u._fr && u._fr.enViaje ? u._fr : null;
        // celular: true = la ficha ya lo dice en su recuadro del celular (no se repite en la lista de avisos)
        if (f && f.frescura === 'sin_datos') out.push({ n: 1, tono: 'mal', icono: 'signal-zero', texto: f.texto, celular: true });
        else if (f && f.frescura === 'atrasado') out.push({ n: 4, tono: 'aviso', icono: 'clock', texto: f.texto, celular: true });
        if (u._fr && u._fr.preventivo && u._fr.detalle && !(f && f.frescura === 'sin_datos')) out.push({ n: 13, tono: u._fr.grave ? 'aviso' : 'neutro', icono: 'smartphone', texto: u._fr.detalle, celular: true });
        if (!f && s.nivel === 'sin_senal' && u.estado === 'en_viaje') {
            const e = edadSenalSeg != null ? edadSenalSeg : s.sinDatosSeg;
            out.push({ n: 1, tono: 'mal', icono: 'signal-zero', texto: e != null ? 'Sin señal ' + hace(e) : 'Sin señal' });
        }
        if (sit.codigo === 'en_parada_sin_marcar') out.push({ n: 2, tono: 'aviso', icono: 'circle-help', texto: 'Parece estar en una parada y no marcó' });
        if (sit.codigo === 'detenido' && num(minDetenido, 0) >= 10) out.push({ n: 3, tono: 'aviso', icono: 'pause', texto: 'Detenido hace ' + minutosTexto(num(minDetenido, 0) * 60) });
        if (f ? (f.frescura === 'al_dia' && nivelVisible(u) === 'debil') : s.nivel === 'debil') out.push({ n: 4, tono: 'aviso', icono: 'signal-low', texto: 'Señal débil' });
        if (num(c.noEntregadas, 0) > 0) out.push({ n: 5, tono: 'mal', icono: 'x', texto: c.noEntregadas + ' sin entregar' });
        if (num(c.pospuestas, 0) > 0) out.push({ n: 6, tono: 'aviso', icono: 'rotate-ccw', texto: c.pospuestas + ' para volver más tarde' });
        if (v && arr(v.paradas).some(p => p && p.marcadaLejos)) out.push({ n: 7, tono: 'aviso', icono: 'triangle-alert', texto: 'Marcó lejos de la escuela' });
        if (v && v.reordenado) out.push({ n: 8, tono: 'neutro', icono: 'arrow-up-down', texto: 'Cambió el orden de las paradas' });
        if (v && v.sinFichar) out.push({ n: 9, tono: 'neutro', icono: 'clock', texto: 'No fichó la salida' });
        if (num(c.sinUbicar, 0) > 0) out.push({ n: 10, tono: 'neutro', icono: 'map-pin-off', texto: plural(c.sinUbicar, 'parada sin ubicación en el mapa', 'paradas sin ubicación en el mapa') });
        if (num(cel.celularesHoy, 0) > 1) out.push({ n: 11, tono: 'neutro', icono: 'smartphone', texto: 'Usa ' + cel.celularesHoy + ' celulares' });
        if (cel.seguimientoCerrado && u.estado === 'en_viaje') out.push({ n: 12, tono: 'neutro', icono: 'smartphone', texto: 'El celular dejó de seguir (fichó la salida)' });
        out.sort((a, b) => (RANGO_TONO[a.tono] - RANGO_TONO[b.tono]) || (a.n - b.n));
        return out;
    }

    function avisosDeU(u) { return Array.isArray(u._avisos) ? u._avisos : avisosDe(u, 0); }
    function tieneAviso(u, tono) { return avisosDeU(u).some(a => (tono ? a.tono === tono : (a.tono === 'mal' || a.tono === 'aviso'))); }

    /** Contadores de 6.4 sobre lo que se muestra (ignora las _oculta). */
    function contar(unidades) {
        const c = { todos: 0, enViaje: 0, conAviso: 0, sinSenal: 0, sinSalir: 0, terminaron: 0, paradasHechas: 0, paradasTotal: 0 };
        for (const u of arr(unidades)) {
            if (!u || u._oculta) continue;
            c.todos++;
            if (u.estado === 'en_viaje') c.enViaje++;
            else if (u.estado === 'sin_iniciar') c.sinSalir++;
            else if (u.estado === 'terminado') c.terminaron++;
            if (tieneAviso(u)) c.conAviso++;
            if (sinDatosDe(u)) c.sinSenal++;
            for (const v of arr(u.viajes)) {
                c.paradasHechas += num(v.conteo && v.conteo.hechas, 0);
                c.paradasTotal += num(v.conteo && v.conteo.total, 0);
            }
        }
        return c;
    }

    function compararNumero(a, b) {
        const na = numeroDe(a.reparto != null ? a.reparto : a.etiqueta), nb = numeroDe(b.reparto != null ? b.reparto : b.etiqueta);
        if (na != null && nb != null && na !== nb) return na - nb;
        if (na != null && nb == null) return -1;
        if (na == null && nb != null) return 1;
        const sa = sinAcentos(a.reparto || a.etiqueta || ''), sb = sinAcentos(b.reparto || b.etiqueta || '');
        if (sa !== sb) return sa < sb ? -1 : 1;
        const ca = String(a.clave || ''), cb = String(b.clave || '');
        return ca < cb ? -1 : (ca > cb ? 1 : 0);
    }

    /** Segundos sin señal (para "mas tiempo sin señal primero"). Nunca = Infinity. */
    function segSinSenal(u, ahoraMs) {
        if (u.salud) return (u._tDato != null && isFinite(ahoraMs)) ? Math.max(0, (ahoraMs - u._tDato) / 1000) : Infinity;
        if (u._tSenal != null && isFinite(ahoraMs)) return Math.max(0, (ahoraMs - u._tSenal) / 1000);
        const s = u.senal || {};
        if (s.sinDatosSeg != null) return num(s.sinDatosSeg, 0);
        if (u.posicion && u.posicion.edadSeg != null) return num(u.posicion.edadSeg, 0);
        return Infinity;
    }

    /** Milisegundos (reloj del servidor) de la ultima novedad del viaje actual. */
    function ultimaNovedad(u) {
        const v = viajeActualDe(u);
        if (!v) return NaN;
        let t = NaN;
        for (const p of arr(v.paradas)) {
            const a = ms(p.llegada), b = ms(p.salida);
            if (isFinite(a) && !(t >= a)) t = a;
            if (isFinite(b) && !(t >= b)) t = b;
        }
        if (!isFinite(t)) t = ms(v.inicio);
        return t;
    }

    function grupoAtencion(u) {
        if (u.estado === 'en_viaje') {
            if (tieneAviso(u, 'mal')) return 1;
            if (tieneAviso(u, 'aviso')) return 2;
            return 3;
        }
        if (u.estado === 'sin_iniciar') return 4;
        return 5;
    }

    const RANGO_SENAL = { sin_senal: 0, debil: 1, buena: 2, excelente: 3, no_aplica: 4 };

    /** Copia ordenada (Doc 02 §4.3). */
    function ordenar(unidades, criterio, ahoraMs) {
        const lista = arr(unidades).slice();
        const c = ORDENES.indexOf(criterio) >= 0 ? criterio : 'atencion';
        if (c === 'numero') return lista.sort(compararNumero);
        if (c === 'senal') {
            return lista.sort((a, b) => {
                const ra = RANGO_SENAL[nivelVisible(a)], rb = RANGO_SENAL[nivelVisible(b)];
                return ((ra == null ? 4 : ra) - (rb == null ? 4 : rb)) || compararNumero(a, b);
            });
        }
        if (c === 'atraso') {
            const clave = u => {
                const v = viajeActualDe(u);
                if (u.estado !== 'en_viaje' || !v || num(v.conteo && v.conteo.faltan, 0) <= 0) return null;
                const t = ultimaNovedad(u);
                if (!isFinite(t)) return Infinity;
                return isFinite(ahoraMs) ? ahoraMs - t : -t;
            };
            const k = new Map(lista.map(u => [u, clave(u)]));
            return lista.sort((a, b) => {
                const ka = k.get(a), kb = k.get(b);
                if (ka == null && kb == null) return compararNumero(a, b);
                if (ka == null) return 1;
                if (kb == null) return -1;
                if (ka !== kb) return kb > ka ? 1 : -1;
                return compararNumero(a, b);
            });
        }
        // atencion
        return lista.sort((a, b) => {
            const ga = grupoAtencion(a), gb = grupoAtencion(b);
            if (ga !== gb) return ga - gb;
            if (ga === 1) {
                const sa = segSinSenal(a, ahoraMs), sb = segSinSenal(b, ahoraMs);
                if (sa !== sb) return sb > sa ? 1 : -1;
            }
            return compararNumero(a, b);
        });
    }

    /** null | { por: 'unidad', exacto? } | { por: 'parada', parada, viaje } */
    function coincide(u, texto) {
        const q = sinAcentos(texto);
        if (!q) return { por: 'unidad' };
        if (/^\d+$/.test(q)) {
            const n = numeroDe(u.reparto != null ? u.reparto : u.etiqueta);
            if (n != null && n === Number(q)) return { por: 'unidad', exacto: true };
        }
        const campos = [u.reparto, u.chofer, u.usuarioApp, u.vehiculo, u.unidad, u.etiqueta].concat(arr(u.auxiliares));
        for (const c of campos) if (c != null && sinAcentos(c).indexOf(q) >= 0) return { por: 'unidad' };
        for (const v of arr(u.viajes)) {
            for (const p of arr(v.paradas)) {
                if (p && !p.esDeposito && p.nombre && sinAcentos(p.nombre).indexOf(q) >= 0) return { por: 'parada', parada: p, viaje: v };
            }
        }
        return null;
    }

    function pasaContador(u, contador) {
        switch (contador) {
            case 'en_viaje': return u.estado === 'en_viaje';
            case 'con_aviso': return tieneAviso(u);
            case 'sin_senal': return sinDatosDe(u);
            case 'sin_salir': return u.estado === 'sin_iniciar';
            case 'terminaron': return u.estado === 'terminado';
            default: return true;
        }
    }

    function pasaUnidad(u, unidad) {
        if (!unidad) return true;
        if (u.unidad === unidad) return true;
        return arr(u.viajes).some(v => v.unidad === unidad);
    }

    /** Marca _atenuada (y _coincide) y devuelve las que pasan. */
    function filtrar(unidades, filtro) {
        const f = filtro || {};
        const out = [];
        for (const u of arr(unidades)) {
            if (!u) continue;
            const co = coincide(u, f.texto || '');
            const pasa = !u._oculta && pasaContador(u, f.contador || 'todos') && pasaUnidad(u, f.unidad || '') && !!co;
            u._atenuada = !pasa;
            u._coincide = (pasa && f.texto) ? co : null;
            if (pasa) out.push(u);
        }
        return out;
    }

    function paradaEnFoco(viaje) {
        if (!viaje) return null;
        if (viaje.actualId != null) return viaje.actualId;
        if (viaje.siguienteId != null) return viaje.siguienteId;
        return null;
    }

    function isoDe(v) { const t = ms(v); return isFinite(t) ? new Date(t).toISOString() : null; }

    /** Recalcula conteo, actualId y siguienteId de un viaje (provisorio, lo confirma el servidor). */
    function recontar(v) {
        const c = { total: 0, entregadas: 0, noEntregadas: 0, pospuestas: 0, enParada: 0, hechas: 0, faltan: 0, sinUbicar: 0 };
        let actual = null, siguiente = null, pospuesta = null, deposito = null;
        for (const p of arr(v.paradas)) {
            if (p.esDeposito) { if (p.estado === 'pendiente' && deposito == null) deposito = p.id; continue; }
            c.total++;
            if (p.estado === 'entregada') c.entregadas++;
            else if (p.estado === 'no_entregada') c.noEntregadas++;
            else if (p.estado === 'pospuesta') { c.pospuestas++; if (pospuesta == null) pospuesta = p.id; }
            else if (p.estado === 'en_parada') { c.enParada++; if (actual == null) actual = p.id; }
            else if (p.estado === 'pendiente' && siguiente == null) siguiente = p.id;
            if (p.lat == null || p.lng == null) c.sinUbicar++;
        }
        c.hechas = c.entregadas + c.noEntregadas;
        c.faltan = c.total - c.hechas;
        v.conteo = c;
        v.actualId = actual;
        v.siguienteId = siguiente != null ? siguiente : (pospuesta != null ? pospuesta : deposito);
    }

    /** Aplica un stop:updated. → null | { unidad, viaje, parada, antes, ahora } */
    function aplicarStop(unidades, stop) {
        if (!stop || stop.id == null) return null;
        const id = Number(stop.id), rid = stop.routeId != null ? Number(stop.routeId) : null;
        for (const u of arr(unidades)) {
            for (const v of arr(u && u.viajes)) {
                if (rid != null && v.routeId !== rid) continue;
                for (const p of arr(v.paradas)) {
                    if (p.id !== id) continue;
                    const antes = p.estado;
                    const ahora = estadoDeStop(stop.status);
                    p.estado = ahora;
                    if (stop.actualArrival !== undefined) p.llegada = isoDe(stop.actualArrival);
                    if (stop.actualDeparture !== undefined) p.salida = isoDe(stop.actualDeparture);
                    if (ahora === 'no_entregada' || ahora === 'pospuesta') {
                        if (stop.reasonCode) p.motivo = textoDeMotivo(stop.reasonCode);
                        if (ahora === 'pospuesta' && antes !== 'pospuesta') p.intentos = num(p.intentos, 0) + 1;
                    } else if (ahora === 'entregada' || ahora === 'pendiente' || ahora === 'en_parada') {
                        if (antes === 'no_entregada') p.motivo = null;
                    }
                    recontar(v);
                    // situacion provisoria, para que la frase no quede vieja hasta que conteste el servidor
                    if (antes !== ahora && u.viajeActual === v.routeId && u.situacion) {
                        if (ahora === 'en_parada') {
                            u.situacion = { codigo: 'en_parada', texto: 'En ' + p.nombre + ' recién', paradaId: p.id, desde: p.llegada };
                        } else if (u.situacion.paradaId === p.id && (ahora === 'entregada' || ahora === 'no_entregada' || ahora === 'pospuesta')) {
                            const sig = arr(v.paradas).find(x => x.id === v.siguienteId);
                            u.situacion = sig
                                ? { codigo: 'en_camino', texto: 'En camino a ' + sig.nombre, paradaId: sig.id, desde: null }
                                : { codigo: 'detenido', texto: 'Detenido recién', paradaId: null, desde: p.salida };
                            if (sig) u.proxima = { paradaId: sig.id, routeId: v.routeId, orden: sig.orden, nombre: sig.nombre, lat: sig.lat, lng: sig.lng, distanciaM: null, etaMin: null };
                            else u.proxima = null;
                        }
                    }
                    return { unidad: u, viaje: v, parada: p, antes, ahora };
                }
            }
        }
        return null;
    }

    const CODIGOS_QUIETO = { en_parada: 1, en_parada_sin_marcar: 1, detenido: 1, en_deposito: 1 };

    /** Doc 02 §5.4. → { ignorar, mover: 'no' | 'deslizar' | 'saltar', durMs, pedirFresco } */
    function decidirMovimiento(u, aviso, ahoraMs, reglas) {
        const r = reglas || {};
        const quietoM = num(r.quietoM, 15), saltoM = num(r.saltoM, 300);
        const res = { ignorar: false, mover: 'no', durMs: 0, pedirFresco: false };
        const hNueva = ms(aviso && aviso.hora);
        const hVieja = (u && u._ultHora != null) ? u._ultHora : ms(u && u.posicion && u.posicion.hora);
        if (!u || !isFinite(hNueva) || (isFinite(hVieja) && hNueva <= hVieja)) { res.ignorar = true; return res; }
        const nivel = u.senal && u.senal.nivel;
        res.pedirFresco = u._fr ? (u._fr.enViaje && u._fr.frescura !== 'al_dia') : (nivel === 'sin_senal' || nivel === 'debil');
        if (!aviso.mostrable) return res;
        const desde = u._pos || (u.posicion ? { lat: u.posicion.lat, lng: u.posicion.lng } : null);
        if (!desde) { res.mover = 'saltar'; return res; }
        const d = distanciaM(desde, aviso);
        const quieto = (u.movimiento && u.movimiento.estado === 'detenido') || !!(u.situacion && CODIGOS_QUIETO[u.situacion.codigo]);
        if (quieto && isFinite(d) && d < Math.max(num(aviso.precisionM, 0), quietoM)) return res;
        const tPrev = (u._tAviso != null) ? u._tAviso : u._tPos;
        const dt = (tPrev != null && isFinite(ahoraMs)) ? ahoraMs - tPrev : null;
        if (!isFinite(d) || d > saltoM || (dt != null && dt > 20000)) { res.mover = 'saltar'; return res; }
        res.mover = 'deslizar';
        res.durMs = dt == null ? 1000 : Math.max(800, Math.min(3000, Math.round(dt)));
        return res;
    }

    function minDetenidoEn(u, ahoraMs) {
        const sit = u && u.situacion;
        if (!sit || sit.codigo !== 'detenido') return 0;
        const d = ms(sit.desde != null ? sit.desde : (u.movimiento && u.movimiento.desde));
        if (!isFinite(d) || !isFinite(ahoraMs)) return 0;
        return Math.max(0, (ahoraMs - d) / 60000);
    }

    function novedad(tipo, u, t, tono, icono, texto, paradaId, emergente) {
        return {
            // los hechos de una parada pasan una vez: su id no lleva la hora (asi no se repiten
            // entre el stop:updated y la respuesta siguiente)
            id: paradaId != null && tipo !== 'termino_viaje' ? [u.clave, tipo, paradaId].join('|') : [u.clave, tipo, paradaId == null ? '' : paradaId, isFinite(t) ? t : ''].join('|'),
            t: isFinite(t) ? t : null, tono, icono, texto, clave: u.clave, paradaId: paradaId == null ? null : paradaId,
            tipo, emergente: !!emergente,
        };
    }

    function corto(u) { return nombreCorto(u.reparto != null ? u.reparto : u.etiqueta); }

    function hechoDeParada(u, p, ahora, t) {
        const n = corto(u);
        if (ahora === 'entregada') return novedad('entrego', u, t, 'ok', 'check', n + ' entregó en ' + p.nombre, p.id, true);
        if (ahora === 'no_entregada') return novedad('no_entrego', u, t, 'mal', 'x', n + ' no pudo entregar en ' + p.nombre + (p.motivo ? ' (' + p.motivo + ')' : ''), p.id, true);
        if (ahora === 'en_parada') return novedad('llego', u, t, 'neutro', 'map-pin', n + ' llegó a ' + p.nombre, p.id, false);
        if (ahora === 'pospuesta') return novedad('pospuso', u, t, 'aviso', 'rotate-ccw', n + ' deja ' + p.nombre + ' para más tarde' + (p.motivo ? ' (' + p.motivo + ')' : ''), p.id, true);
        return null;
    }

    function porNovedad(a, b) { return (num(b.t, 0) - num(a.t, 0)) || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)); }

    /** Hechos de hoy que ya se conocen por los datos (Doc 02 §4.7). */
    function hechosIniciales(respuesta) {
        const out = [];
        for (const u of arr(respuesta && respuesta.repartos)) {
            const n = corto(u);
            const vs = arr(u.viajes);
            vs.forEach((v, i) => {
                const ti = ms(v.inicio);
                if (isFinite(ti)) out.push(novedad('salio', u, ti, 'neutro', 'navigation', n + ' salió a repartir', null, false));
                for (const p of arr(v.paradas)) {
                    if (p.esDeposito) continue;
                    const tl = ms(p.llegada), ts = ms(p.salida);
                    if (isFinite(tl) && p.estado !== 'pendiente') out.push(hechoDeParada(u, p, 'en_parada', tl));
                    if (p.estado === 'entregada' || p.estado === 'no_entregada' || p.estado === 'pospuesta') {
                        const t = isFinite(ts) ? ts : tl;
                        if (isFinite(t)) out.push(hechoDeParada(u, p, p.estado, t));
                    }
                }
                const tf = ms(v.fin);
                if (isFinite(tf) && v.estado === 'terminado') {
                    const ultimo = (u.estado === 'terminado') && (i === vs.length - 1);
                    out.push(ultimo
                        ? novedad('termino', u, tf, 'ok', 'flag', n + ' terminó el reparto', null, true)
                        : novedad('termino_viaje', u, tf, 'ok', 'flag', n + ' terminó el viaje ' + (v.reparto || (i + 1)), v.routeId, false));
                }
            });
        }
        return out.filter(Boolean).sort(porNovedad).slice(0, MAX_NOVEDADES);
    }

    function paradasPorId(u) {
        const m = new Map();
        for (const v of arr(u && u.viajes)) for (const p of arr(v.paradas)) m.set(p.id, p);
        return m;
    }

    /** Hechos nuevos comparando dos RespuestaTorre (Doc 02 §4.7). */
    function hechosEntre(antes, ahora) {
        const out = [];
        if (!antes || !ahora) return out;
        const tA = ms(antes.servidorAhora), tB = ms(ahora.servidorAhora);
        const previos = new Map();
        for (const u of arr(antes.repartos)) previos.set(u.clave, u);
        for (const u of arr(ahora.repartos)) {
            const a = previos.get(u.clave);
            const n = corto(u);
            const t = isFinite(tB) ? tB : null;
            // paradas
            const pa = paradasPorId(a);
            for (const v of arr(u.viajes)) {
                for (const p of arr(v.paradas)) {
                    if (p.esDeposito) continue;
                    const q = pa.get(p.id);
                    if (!q || q.estado === p.estado) continue;
                    const h = hechoDeParada(u, p, p.estado, t);
                    if (h) out.push(h);
                }
            }
            // salio (viaje pasa a en_curso)
            const va = new Map();
            for (const v of arr(a && a.viajes)) va.set(v.routeId, v);
            for (const v of arr(u.viajes)) {
                const x = va.get(v.routeId);
                if (v.estado === 'en_curso' && (!x || x.estado !== 'en_curso')) out.push(novedad('salio', u, t, 'neutro', 'navigation', n + ' salió a repartir', null, false));
                if (v.reordenado && x && !x.reordenado) out.push(novedad('orden', u, t, 'neutro', 'arrow-up-down', n + ' cambió el orden de las paradas', null, false));
            }
            if (!a) continue;
            // termino
            if (u.estado === 'terminado' && a.estado !== 'terminado') out.push(novedad('termino', u, t, 'ok', 'flag', n + ' terminó el reparto', null, true));
            // señal
            const na = a.senal && a.senal.nivel, nb = u.senal && u.senal.nivel;
            if (u.salud && a.salud) {
                const sa = sinDatosDe(a), sb = sinDatosDe(u);
                if (sb && !sa) out.push(novedad('sin_senal', u, t, 'mal', 'signal-zero', n + ' dejó de mandar datos', null, true));
                else if (sa && !sb && u.estado === 'en_viaje') out.push(novedad('volvio', u, t, 'ok', 'signal', n + ' volvió a mandar ubicación', null, true));
            } else if (nb === 'sin_senal' && na !== 'sin_senal') {
                out.push(novedad('sin_senal', u, t, 'mal', 'signal-zero', n + ' se quedó sin señal', null, true));
            } else if (na === 'sin_senal' && nb && nb !== 'sin_senal' && nb !== 'no_aplica') {
                out.push(novedad('volvio', u, t, 'ok', 'signal', n + ' volvió a mandar ubicación', null, true));
            } else if (nb === 'debil' && na !== 'debil') {
                out.push(novedad('debil', u, t, 'aviso', 'signal-low', n + ' tiene señal débil', null, false));
            }
            // detenido (aparece el aviso 3)
            const mA = minDetenidoEn(a, tA), mB = minDetenidoEn(u, tB);
            const avA = avisosDe(a, mA).some(x => x.n === 3), avB = avisosDe(u, mB).some(x => x.n === 3);
            if (avB && !avA) out.push(novedad('detenido', u, t, 'aviso', 'pause', n + ' lleva ' + minutosTexto(mB * 60) + ' detenido', null, true));
            // sin marcar (aparece el aviso 2)
            const sa = a.situacion || {}, sb = u.situacion || {};
            if (sb.codigo === 'en_parada_sin_marcar' && (sa.codigo !== 'en_parada_sin_marcar' || sa.paradaId !== sb.paradaId)) {
                const p = paradasPorId(u).get(sb.paradaId);
                const nombre = p ? p.nombre : 'una parada';
                out.push(novedad('sin_marcar', u, t, 'aviso', 'circle-help', n + ' parece estar en ' + nombre + ' y no marcó', sb.paradaId, true));
            }
        }
        return out;
    }

    /** Doc 02 §3.8: puntitos, nunca linea. No agrega a menos de 30 m; saca los de mas de 6 min; tope 60. */
    function agregarAlRastro(rastro, punto, ahoraMs, reglas) {
        const r = reglas || {};
        const vida = num(r.rastroMin, 6) * 60 * 1000;
        const espacio = num(r.rastroEspacioM, 30);
        let out = arr(rastro).filter(p => p && isFinite(num(p.t, NaN)) && (!isFinite(ahoraMs) || ahoraMs - p.t <= vida));
        if (punto && isFinite(num(punto.lat, NaN)) && isFinite(num(punto.lng, NaN))) {
            const ult = out[out.length - 1];
            const d = ult ? distanciaM(ult, punto) : Infinity;
            if (!ult || !(d < espacio)) out = out.concat([{ lat: Number(punto.lat), lng: Number(punto.lng), t: isFinite(num(punto.t, NaN)) ? Number(punto.t) : ahoraMs }]);
        }
        if (out.length > RASTRO_MAX_LOCAL) out = out.slice(out.length - RASTRO_MAX_LOCAL);
        return out;
    }

    // ─────────────────────────────── Iconos ───────────────────────────────

    const DIBUJOS = {
        'scan': '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>',
        'box': '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
        'layers': '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
        'circle-help': '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
        'maximize': '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
        'minimize': '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
        'search': '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        'x': '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
        'locate-fixed': '<path d="M2 12h3"/><path d="M19 12h3"/><path d="M12 2v3"/><path d="M12 19v3"/><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="3"/>',
        'navigation': '<path d="M3 11 22 2l-9 19-2-8-8-2z"/>',
        'external-link': '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
        'chevron-left': '<path d="m15 18-6-6 6-6"/>',
        'chevron-right': '<path d="m9 18 6-6-6-6"/>',
        'chevron-down': '<path d="m6 9 6 6 6-6"/>',
        'chevron-up': '<path d="m18 15-6-6-6 6"/>',
        'arrow-up-down': '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>',
        'warehouse': '<path d="M22 8.35V20a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8.35A2 2 0 0 1 3.26 6.5l8-3.2a2 2 0 0 1 1.48 0l8 3.2A2 2 0 0 1 22 8.35Z"/><path d="M6 18h12"/><path d="M6 14h12"/><rect width="12" height="12" x="6" y="10"/>',
        'smartphone': '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
        'map-pin': '<path d="M20 10c0 4.99-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
        'map-pin-off': '<path d="M12.75 7.09a3 3 0 0 1 2.16 2.16"/><path d="M17.07 17.07c-1.63 2.17-3.53 3.91-4.47 4.73a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 1.43-4.57"/><path d="m2 2 20 20"/><path d="M8.48 2.82A8 8 0 0 1 20 10c0 1.18-.31 2.38-.81 3.53"/><path d="M9.13 9.13a3 3 0 0 0 3.74 3.74"/>',
        'map': '<path d="M14.11 5.55a2 2 0 0 0 1.79 0l3.66-1.83A1 1 0 0 1 21 4.62v12.76a1 1 0 0 1-.55.9l-4.55 2.27a2 2 0 0 1-1.79 0l-4.21-2.1a2 2 0 0 0-1.79 0l-3.66 1.83A1 1 0 0 1 3 19.38V6.62a1 1 0 0 1 .55-.9l4.55-2.27a2 2 0 0 1 1.79 0z"/><path d="M15 5.76v15"/><path d="M9 3.24v15"/>',
        'list': '<path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/>',
        'bell': '<path d="M10.27 21a2 2 0 0 0 3.46 0"/><path d="M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33"/>',
        'pause': '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
        'play': '<path d="M6 3 20 12 6 21z"/>',
        'rotate-ccw': '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
        'check': '<path d="M20 6 9 17l-5-5"/>',
        'triangle-alert': '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
        'clock': '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
        'flag': '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
        'signal': '<path d="M2 20h.01"/><path d="M7 20v-4"/><path d="M12 20v-8"/><path d="M17 20V8"/><path d="M22 4v16"/>',
        'signal-high': '<path d="M2 20h.01"/><path d="M7 20v-4"/><path d="M12 20v-8"/><path d="M17 20V8"/>',
        'signal-medium': '<path d="M2 20h.01"/><path d="M7 20v-4"/><path d="M12 20v-8"/>',
        'signal-low': '<path d="M2 20h.01"/><path d="M7 20v-4"/>',
        'signal-zero': '<path d="M2 20h.01"/>',
        'wifi-off': '<path d="M12 20h.01"/><path d="M8.5 16.43a5 5 0 0 1 7 0"/><path d="M5 12.86a10 10 0 0 1 5.17-2.69"/><path d="M19 12.86a10 10 0 0 0-2.01-1.52"/><path d="M2 8.82a15 15 0 0 1 4.18-2.65"/><path d="M22 8.82a15 15 0 0 0-11.29-3.76"/><path d="m2 2 20 20"/>',
        'plus': '<path d="M5 12h14"/><path d="M12 5v14"/>',
        'minus': '<path d="M5 12h14"/>',
        'eye': '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
        'eye-off': '<path d="M10.73 5.08A10.74 10.74 0 0 1 21.94 11.65a1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49"/><path d="M14.08 14.16a3 3 0 0 1-4.24-4.24"/><path d="M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14"/><path d="m2 2 20 20"/>',
        'circle': '<circle cx="12" cy="12" r="10"/>',
    };
    const BARRITAS = { excelente: 4, buena: 3, debil: 1, sin_senal: 0 };
    const avisadosIcono = new Set();

    /** Texto con un <svg> (trazo currentColor). Ademas de los de lucide:
     *  'senal-excelente' | 'senal-buena' | 'senal-debil' | 'senal-sin_senal' | 'senal-no_aplica'
     *  (las barritas de 6.5, viewBox 0 0 16 12). */
    function icono(nombre, px) {
        const t = Math.max(8, Math.round(num(px, 16)));
        const n = String(nombre || '');
        if (n.indexOf('senal-') === 0) {
            const nivel = n.slice(6);
            const alto = Math.round(t * 12 / 16);
            let dentro = '';
            if (nivel === 'no_aplica' || BARRITAS[nivel] == null) {
                dentro = '<rect x="4" y="5" width="8" height="2" rx="1" fill="currentColor"/>';
            } else {
                const llenas = BARRITAS[nivel];
                [0, 4.5, 9, 13.5].forEach((x, i) => {
                    const h = 3 * (i + 1);
                    dentro += '<rect x="' + x + '" y="' + (12 - h) + '" width="2.5" height="' + h + '" rx="1" fill="currentColor"' + (i < llenas ? '' : ' fill-opacity="0.25"') + '/>';
                });
                if (nivel === 'sin_senal') dentro += '<path d="M1 11 15 1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>';
            }
            return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 12" width="' + t + '" height="' + alto + '" aria-hidden="true" focusable="false">' + dentro + '</svg>';
        }
        let d = DIBUJOS[n];
        if (!d) {
            if (!avisadosIcono.has(n)) {
                avisadosIcono.add(n);
                try { console.warn('[R14Torre] icono desconocido: ' + n); } catch (_) { /* nada */ }
            }
            d = DIBUJOS.circle;
        }
        return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="' + t + '" height="' + t + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + d + '</svg>';
    }

    // ─────────────────────────────── Guardado ───────────────────────────────

    function lsLeer(clave) { try { return G.localStorage ? G.localStorage.getItem(clave) : null; } catch (_) { return null; } }
    function lsPoner(clave, v) { try { if (G.localStorage) G.localStorage.setItem(clave, v); } catch (_) { /* nada */ } }
    function ssLeer(clave) { try { return G.sessionStorage ? G.sessionStorage.getItem(clave) : null; } catch (_) { return null; } }
    function ssPoner(clave, v) { try { if (!G.sessionStorage) return; if (v == null) G.sessionStorage.removeItem(clave); else G.sessionStorage.setItem(clave, v); } catch (_) { /* nada */ } }

    function origenServidor() {
        try {
            if (typeof getServerOrigin === 'function') { const o = String(getServerOrigin() || '').replace(/\/$/, ''); if (o) return o; }  // eslint-disable-line no-undef
        } catch (_) { /* sigue */ }
        try { return G.location.origin; } catch (_) { return ''; }
    }

    function cabeceras() {
        let h = {};
        try { if (typeof getActorHeaders === 'function') h = Object.assign({}, getActorHeaders()); } catch (_) { h = {}; }  // eslint-disable-line no-undef
        if (!h.Authorization && !h.authorization) {
            const token = lsLeer(LS.token) || '';
            if (token) h.Authorization = 'Bearer ' + token;
        }
        return h;
    }

    // ─────────────────────────────── La fuente real ───────────────────────────────

    function crearFuenteReal() {
        let cb = null, activo = false, frenado = false;
        let enVuelo = false, pendiente = null;          // null | 'normal' | 'fresco'
        let ctrl = null, tTope = null;
        let tSig = null, tYa = null, tBloqueo = null, bloqueado = false, yaPedido = false;
        let fallos = 0, estadoConexion = null;
        let socket = null, propio = false, tEspera = null, esperas = 0, alVis = null;
        let alertasEnVuelo = false, sinAlertas = false;   // sinAlertas: el servidor no tiene la ruta (404)
        const H = {};

        function conexion(e, info) {
            if (!activo || !cb) return;
            if (e === estadoConexion && e === 'ok') return;
            estadoConexion = e;
            try { cb.alConexion(e, info); } catch (err) { console.error('[R14Torre] alConexion', err); }
        }
        function token() { return lsLeer(LS.token) || ''; }
        function oculta() { try { return !!(G.document && G.document.hidden); } catch (_) { return false; } }

        function programar(msDespues) {
            clearTimeout(tSig);
            tSig = null;
            if (!activo || frenado) return;
            tSig = setTimeout(() => { tSig = null; if (oculta()) { programar(SONDEO_MS); return; } pedir(false); }, msDespues);
        }

        function pedir(fresco) {
            if (!activo || frenado) return;
            if (!token()) { frenado = true; conexion('sin_sesion'); return; }
            if (enVuelo) { pendiente = (fresco || pendiente === 'fresco') ? 'fresco' : 'normal'; return; }
            enVuelo = true;
            if (fresco) {
                bloqueado = true;
                clearTimeout(tBloqueo);
                tBloqueo = setTimeout(() => { tBloqueo = null; bloqueado = false; if (yaPedido && activo) { yaPedido = false; pedir(true); } }, ENTRE_FRESCOS_MS);
            }
            ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
            tTope = setTimeout(() => { try { ctrl && ctrl.abort(); } catch (_) { /* nada */ } }, TOPE_PEDIDO_MS);
            const url = origenServidor() + API_EN_VIVO + (fresco ? '?fresco=1' : '');
            let resultado = 'error';
            G.fetch(url, { headers: cabeceras(), cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
                .then(res => {
                    if (res.status === 401) { resultado = 'sin_sesion'; return null; }
                    if (res.status === 403) { resultado = 'sin_permiso'; return null; }
                    if (!res.ok) { resultado = 'error'; return null; }
                    return res.json().then(j => { resultado = 'ok'; return j; });
                })
                .catch(() => { resultado = 'sin_conexion'; return null; })
                .then(datos => {
                    clearTimeout(tTope); tTope = null; ctrl = null; enVuelo = false;
                    if (!activo) return;
                    if (resultado === 'ok' && datos) {
                        fallos = 0;
                        try { cb.alDatos(datos); } catch (err) { console.error('[R14Torre] alDatos', err); }
                        conexion('ok');
                        pedirAlertas(datos);
                    } else if (resultado === 'sin_sesion' || resultado === 'sin_permiso') {
                        frenado = true;
                        conexion(resultado);
                        return;
                    } else {
                        conexion(resultado === 'ok' ? 'error' : resultado);
                    }
                    if (pendiente) { const f = pendiente === 'fresco'; pendiente = null; if (f) pedirYa(0); else pedir(false); }
                    if (resultado === 'ok') programar(SONDEO_MS);
                    else { programar(REINTENTOS_MS[Math.min(fallos, REINTENTOS_MS.length - 1)]); fallos++; }
                });
        }

        /** Las alertas van aparte: si la ruta no esta o falla, el resto de la Torre sigue igual. */
        function pedirAlertas(datos) {
            if (!activo || alertasEnVuelo || sinAlertas) return;
            if (!datos.frescura) { cb.alAlertas && cb.alAlertas(null); return; }     // servidor viejo: ni se pregunta
            alertasEnVuelo = true;
            G.fetch(origenServidor() + API_ALERTAS, { headers: cabeceras(), cache: 'no-store' })
                .then(res => { if (res.status === 404) sinAlertas = true; return res.ok ? res.json() : null; })
                .catch(() => null)
                .then(r => { alertasEnVuelo = false; if (activo && cb.alAlertas) cb.alAlertas(r, !r && !sinAlertas); })
                .catch(e => console.error('[R14Torre] alAlertas', e));
        }

        function pedirYa(esperaMs) {
            if (!activo || frenado) return;
            if (tYa) return;                              // ya hay uno esperando: se junta
            tYa = setTimeout(() => {
                tYa = null;
                if (!activo) return;
                if (bloqueado) { yaPedido = true; return; }
                pedir(true);
            }, Math.max(0, num(esperaMs, 0)));
        }

        // ---- socket ----
        H.connect = function () { mirar(true); if (estadoConexion && estadoConexion !== 'ok') pedirYa(300); };
        H.disconnect = function () { conexion('reconectando'); };
        H.posicion = function (a) { if (a && cb) try { cb.alPosicion(a); } catch (e) { console.error('[R14Torre] alPosicion', e); } };
        H.app = function (a) { if (a && cb) try { cb.alApp(a); } catch (e) { console.error('[R14Torre] alApp', e); } };
        H.stop = function (d) { const s = d && (d.stop || d); if (s && s.id != null && cb) try { cb.alParada(s); } catch (e) { console.error('[R14Torre] alParada', e); } };
        H.cambio = function () { pedirYa(500); };
        H.alertas = function (r) { if (r && Array.isArray(r.alertas) && cb && cb.alAlertas) try { sinAlertas = false; cb.alAlertas(r); } catch (e) { console.error('[R14Torre] alAlertas', e); } };
        H.rechazo = function (d) { const m = d && d.motivo === 'sin_permiso' ? 'sin_permiso' : 'sin_sesion'; frenado = true; clearTimeout(tSig); conexion(m); };
        const EVENTOS = [
            ['connect', 'connect'], ['disconnect', 'disconnect'], ['torre:posicion', 'posicion'], ['torre:app', 'app'],
            ['stop:updated', 'stop'], ['route:updated', 'cambio'], ['trip:updated', 'cambio'], ['trip:created', 'cambio'],
            ['trip:deleted', 'cambio'], ['trips:bulkDeleted', 'cambio'], ['torre:rechazo', 'rechazo'],
            ['torre:alertas', 'alertas'],
        ];

        function mirar(ver) {
            if (!socket) return;
            try {
                if (ver) { const t = token(); if (t && socket.connected) socket.emit('torre:mirar', { ver: true, token: t }); }
                else if (socket.connected) socket.emit('torre:mirar', { ver: false });
            } catch (_) { /* nada */ }
        }

        function socketDeLaPagina() {
            try { if (typeof _socket !== 'undefined' && _socket) return _socket; } catch (_) { /* no existe */ }  // eslint-disable-line no-undef
            return null;
        }

        function enganchar(s, esPropio) {
            socket = s; propio = esPropio;
            for (const [ev, h] of EVENTOS) { try { socket.on(ev, H[h]); } catch (_) { /* nada */ } }
            if (socket.connected) mirar(true);
        }

        function buscarSocket() {
            if (!activo || socket) return;
            const s = socketDeLaPagina();
            if (s) { enganchar(s, false); return; }
            let paginaLoCrea = false;
            try { paginaLoCrea = typeof initSocketIO === 'function'; } catch (_) { paginaLoCrea = false; }  // eslint-disable-line no-undef
            if (paginaLoCrea && esperas < 20) {                     // 20 x 250 ms = 5 s
                esperas++;
                tEspera = setTimeout(() => { tEspera = null; buscarSocket(); }, 250);
                return;
            }
            if (typeof G.io === 'function') {
                try { enganchar(G.io(origenServidor(), { transports: ['websocket', 'polling'] }), true); } catch (e) { console.warn('[R14Torre] sin socket', e); }
            }
        }

        function soltarSocket() {
            clearTimeout(tEspera); tEspera = null; esperas = 0;
            if (!socket) return;
            mirar(false);
            for (const [ev, h] of EVENTOS) { try { socket.off(ev, H[h]); } catch (_) { /* nada */ } }
            if (propio) { try { socket.disconnect(); } catch (_) { /* nada */ } }
            socket = null; propio = false;
        }

        return {
            nombre: 'real',
            iniciar(callbacks) {
                if (activo) return;
                cb = callbacks || {};
                activo = true; frenado = false; fallos = 0; estadoConexion = null; pendiente = null; sinAlertas = false;
                if (!token()) { frenado = true; conexion('sin_sesion'); return; }
                pedir(false);
                buscarSocket();
                alVis = function () { if (!activo || frenado) return; if (!oculta()) { clearTimeout(tSig); tSig = null; pedir(false); } };
                try { if (G.document) G.document.addEventListener('visibilitychange', alVis); } catch (_) { /* nada */ }
            },
            pedirYa,
            detener() {
                activo = false;
                clearTimeout(tSig); clearTimeout(tYa); clearTimeout(tBloqueo); clearTimeout(tTope);
                tSig = tYa = tBloqueo = tTope = null; bloqueado = false; yaPedido = false; pendiente = null;
                try { ctrl && ctrl.abort(); } catch (_) { /* nada */ }
                ctrl = null; enVuelo = false;
                soltarSocket();
                try { if (alVis && G.document) G.document.removeEventListener('visibilitychange', alVis); } catch (_) { /* nada */ }
                alVis = null;
            },
            reintentar() {
                if (!activo) return;
                if (frenado) { frenado = false; estadoConexion = null; }
                if (!token()) { frenado = true; conexion('sin_sesion'); return; }
                if (!socket) buscarSocket();
                clearTimeout(tSig); tSig = null;
                sinAlertas = false;
                pedir(false);
            },
            /** → { estado: 'ok' | 'no_disponible' | 'error', datos } */
            pedirCalidad() {
                return G.fetch(origenServidor() + API_CALIDAD, { headers: cabeceras(), cache: 'no-store' })
                    .then(res => res.ok ? res.json().then(datos => ({ estado: 'ok', datos })) : { estado: res.status === 404 ? 'no_disponible' : 'error', datos: null })
                    .catch(() => ({ estado: 'error', datos: null }));
            },
            /** Baja el Excel (la sesion va en la cabecera: un enlace comun no alcanza). → true si bajo */
            bajarCalidad() {
                return G.fetch(origenServidor() + API_CALIDAD + '.xlsx', { headers: cabeceras(), cache: 'no-store' })
                    .then(res => {
                        if (!res.ok) return false;
                        const m = /filename="?([^";]+)"?/i.exec((res.headers && res.headers.get('Content-Disposition')) || '');
                        return res.blob().then(b => {
                            const url = G.URL.createObjectURL(b), a = G.document.createElement('a');
                            a.href = url; a.download = m ? m[1] : 'calidad-gps.xlsx';
                            G.document.body.appendChild(a); a.click(); a.remove();
                            setTimeout(() => G.URL.revokeObjectURL(url), 10000);
                            return true;
                        });
                    })
                    .catch(() => false);
            },
        };
    }

    // ─────────────────────────────── El estado y T ───────────────────────────────

    const S = {
        montado: false, abierta: false, opciones: null,
        raiz: null, el: null, elMapa: null, panel: null, mapa: null, minimo: false,
        fuente: null, fuenteActiva: false,
        tic: null, tics: 0, quietoTics: 0,
        base: null,                // { servidorMs, perf } para el reloj
        servidorPrevio: null,      // ms del servidorAhora anterior
        escuchas: new Map(),       // evento -> Set(fn)
        quitar: [],                // funciones que sacan escuchas de document / window / observadores
        wakeLock: null, pantallaCompleta: false,
        idsNovedad: new Set(),
    };
    let estado = null;

    function estadoInicial(op) {
        let capas = Object.assign({}, CAPAS_DEF);
        try {
            const g = JSON.parse(lsLeer(LS.capas) || 'null');
            if (g && typeof g === 'object') for (const k of Object.keys(CAPAS_DEF)) if (typeof g[k] === 'boolean') capas[k] = g[k];
        } catch (_) { capas = Object.assign({}, CAPAS_DEF); }
        const orden = lsLeer(LS.orden);
        const ley = lsLeer(LS.leyenda);
        return {
            respuesta: null,
            unidades: [], sinViaje: [], sinCelular: [],
            deposito: null, reglas: Object.assign({}, REGLAS_DEF),
            elegido: null, viajeEnFoco: null,
            paradaAbierta: null, resaltada: null, previa: null,
            siguiendo: false,
            filtro: { contador: 'todos', unidad: '', texto: '' },
            orden: ORDENES.indexOf(orden) >= 0 ? orden : 'atencion',
            capas,
            vista3d: lsLeer(LS.vista3d) !== '0',
            pestana: 'repartos',
            conexion: { estado: 'cargando', desde: 0 },
            novedades: [],
            alertas: { estado: 'cargando', lista: [] },         // 'cargando' | 'ok' | 'no_disponible' | 'error'
            calidad: { estado: 'cargando', datos: null },       // + 'error'
            rastro: [],
            pared: !!(op && op.pared), ayuda: false, leyenda: ley === '1',   // arranca cerrada: tapaba el mapa
            tamano: 'g',
            oscuro: false, demo: !!(op && op.demo), menosMovimiento: false,
            datosDe: null,         // ms (reloj del servidor) de la ultima respuesta
        };
    }

    function perfAhora() {
        try { if (G.performance && typeof G.performance.now === 'function') return G.performance.now(); } catch (_) { /* sigue */ }
        return Date.now();
    }

    /** El reloj unico (6.3). */
    function ahora() {
        const f = S.fuente;
        if (f && typeof f.reloj === 'function') {
            const r = num(f.reloj(), NaN);
            if (isFinite(r)) return r;
        }
        if (S.base) return S.base.servidorMs + (perfAhora() - S.base.perf);
        return Date.now();   // antes de la primera respuesta no hay nada que envejecer
    }

    function emitir(ev, dato) {
        const set = S.escuchas.get(ev);
        if (!set || !set.size) return;
        for (const fn of Array.from(set)) {
            try { fn(dato); } catch (e) { console.error('[R14Torre] escucha de "' + ev + '"', e); }
        }
    }

    function todas() { return estado ? estado.unidades.concat(estado.sinViaje) : []; }
    function buscarUnidad(clave) {
        if (!estado || clave == null) return null;
        for (const u of estado.unidades) if (u.clave === clave) return u;
        for (const u of estado.sinViaje) if (u.clave === clave) return u;
        return null;
    }

    function edadPos(u) { return (u && u._tPos != null) ? Math.max(0, (ahora() - u._tPos) / 1000) : null; }
    function edadSenal(u) { return (u && u._tSenal != null) ? Math.max(0, (ahora() - u._tSenal) / 1000) : null; }
    /** Edad del ultimo dato: punto o latido, lo mas nuevo. Sin `salud`, la del ultimo punto. */
    function edadDato(u) {
        if (!u || !u.salud) return edadPos(u);
        return u._tDato != null ? Math.max(0, (ahora() - u._tDato) / 1000) : null;
    }

    function prepararUnidad(u, esSinViaje, ahoraMs) {
        u._ci = indiceDeColor(esSinViaje ? (u.etiqueta || u.clave) : u.reparto);
        u._corto = nombreCorto(esSinViaje ? (u.etiqueta || '') : u.reparto);
        u._pos = (u.posicion && isFinite(num(u.posicion.lat, NaN)) && isFinite(num(u.posicion.lng, NaN))) ? (u._pos && u._posHora === u.posicion.hora ? u._pos : { lat: Number(u.posicion.lat), lng: Number(u.posicion.lng) }) : null;
        u._posHora = u.posicion ? u.posicion.hora : null;
        recalcularUnidad(u, esSinViaje, ahoraMs);
    }

    function recalcularUnidad(u, esSinViaje, ahoraMs) {
        const t = ahoraMs != null ? ahoraMs : ahora();
        if (esSinViaje || u._sinViaje) {
            u._sinViaje = true;
            u._fr = null;
            u._nivel = 'no_aplica';
            const sit = u.situacion || {};
            u._ev = { codigo: 'sin_viaje', tono: 'neutro', texto: 'Sin viaje · ' + (sit.texto || 'sin ubicación') };
            u._avisos = [];
        } else {
            let eS = (u._tSenal != null) ? Math.max(0, (t - u._tSenal) / 1000) : null;
            // Sin ningun punto hoy: "Sin señal hace X" cuenta desde que salio el viaje
            if (eS == null && !u._pos && u.estado === 'en_viaje') {
                const vi = viajeActualDe(u), ti = vi ? ms(vi.inicio) : NaN;
                if (isFinite(ti) && isFinite(t)) eS = Math.max(0, (t - ti) / 1000);
            }
            const md = minDetenidoEn(u, t);
            // Si se corto la conexion con el servidor no se culpa a los celulares: la escala queda en lo ultimo que se supo
            const tF = (estado.conexion.estado !== 'ok' && estado.datosDe != null) ? Math.min(t, estado.datosDe) : t;
            u._fr = saludVisible(u, u._tDato != null ? Math.max(0, (tF - u._tDato) / 1000) : null, md);
            u._nivel = nivelVisible(u);
            u._ev = estadoVisible(u, eS, md);
            u._avisos = avisosDe(u, md, eS);
        }
        u._oculta = !!u.dePrueba && !estado.capas.dePrueba;
        u._enDeposito = !!(u.situacion && u.situacion.codigo === 'en_deposito') && u.clave !== estado.elegido;
        u._enMapa = !!u._pos && !u._oculta && !u._enDeposito
            && (u.estado !== 'terminado' || estado.capas.terminados || u.clave === estado.elegido)
            && (!u._sinViaje || estado.capas.sinViaje || u.clave === estado.elegido);
    }

    function recalcularTodo() {
        const t = ahora();
        for (const u of estado.unidades) recalcularUnidad(u, false, t);
        for (const u of estado.sinViaje) recalcularUnidad(u, true, t);
        filtrar(estado.unidades, estado.filtro);
    }

    function agregarNovedades(lista, emergentes) {
        let hubo = false;
        const nuevas = [];
        for (const n of lista) {
            if (!n || S.idsNovedad.has(n.id)) continue;
            S.idsNovedad.add(n.id);
            nuevas.push(n);
        }
        if (!nuevas.length) return;
        estado.novedades = nuevas.concat(estado.novedades).sort(porNovedad);
        if (estado.novedades.length > MAX_NOVEDADES) {
            for (const n of estado.novedades.slice(MAX_NOVEDADES)) S.idsNovedad.delete(n.id);
            estado.novedades = estado.novedades.slice(0, MAX_NOVEDADES);
        }
        for (const n of nuevas) {
            hubo = true;
            emitir('novedad', n);
            if (emergentes && n.emergente) emitir('aviso', { tono: n.tono, texto: n.texto, clave: n.clave });
        }
        return hubo;
    }

    // ---- lo que llega de la fuente ----

    function alDatos(r) {
        if (!estado || !r || typeof r !== 'object') return;
        const servidorMs = ms(r.servidorAhora);
        const primera = !estado.respuesta;
        const reinicio = !primera && isFinite(servidorMs) && S.servidorPrevio != null && servidorMs < S.servidorPrevio - 5000;
        if (isFinite(servidorMs)) {
            S.base = { servidorMs, perf: perfAhora() };
            S.servidorPrevio = servidorMs;
        }
        const t = ahora();
        const previas = new Map();
        if (!reinicio) for (const u of todas()) previas.set(u.clave, u);

        const unidades = arr(r.repartos).filter(u => u && u.clave);
        const sinViaje = arr(r.celularesSinViaje).filter(u => u && u.clave);
        for (const lista of [unidades, sinViaje]) {
            for (const u of lista) {
                const p = previas.get(u.clave);
                // si por socket ya llego un punto mas nuevo que el de la respuesta, se conserva
                if (p && p.posicion && (!u.posicion || ms(p.posicion.hora) > ms(u.posicion.hora))) {
                    u.posicion = p.posicion; u._tPos = p._tPos; u._pos = p._pos; u._posHora = p._posHora;
                } else if (u.posicion) {
                    u._tPos = t - num(u.posicion.edadSeg, 0) * 1000;
                    if (p && p._pos && p._posHora === u.posicion.hora) { u._pos = p._pos; u._posHora = p._posHora; }
                } else u._tPos = null;
                const sd = u.senal ? u.senal.sinDatosSeg : null;
                let tS = (sd != null) ? t - num(sd, 0) * 1000 : (u.posicion ? u._tPos : null);
                if (p && p._tSenal != null && (tS == null || p._tSenal > tS)) tS = p._tSenal;
                u._tSenal = tS;
                if (u.salud) {
                    const dh = u.salud.datoHaceSeg;
                    let tD = dh != null ? t - num(dh, 0) * 1000 : null;
                    if (p && p._tDato != null && (tD == null || p._tDato > tD)) tD = p._tDato;
                    u._tDato = tD;
                }
                if (p) { u._tAviso = p._tAviso; u._ultHora = p._ultHora; }
            }
        }
        const respuestaAntes = estado.respuesta;
        estado.respuesta = r;
        estado.unidades = unidades;
        estado.sinViaje = sinViaje;
        estado.sinCelular = arr(r.viajesSinCelular);
        estado.deposito = r.deposito || null;
        estado.reglas = Object.assign({}, REGLAS_DEF, r.reglas || {});
        estado.datosDe = isFinite(servidorMs) ? servidorMs : t;
        for (const u of unidades) prepararUnidad(u, false, t);
        for (const u of sinViaje) prepararUnidad(u, true, t);

        // lo elegido
        if (primera && estado.elegido == null) {
            const g = ssLeer(LS.elegido);
            if (g && buscarUnidad(g)) { estado.elegido = g; }
        }
        if (estado.elegido != null && !buscarUnidad(estado.elegido)) {
            const antes = estado.elegido;
            limpiarEleccion();
            emitir('seleccion', { clave: null, antes, origen: 'datos' });
        } else if (estado.elegido != null) {
            const u = buscarUnidad(estado.elegido);
            if (estado.viajeEnFoco != null && !arr(u.viajes).some(v => v.routeId === estado.viajeEnFoco)) { estado.viajeEnFoco = null; emitir('foco', { routeId: null }); }
            if (estado.paradaAbierta != null && !T.parada(estado.paradaAbierta)) { estado.paradaAbierta = null; emitir('paradaAbierta', { id: null, origen: 'datos' }); }
            if (primera || reinicio || !estado.rastro.length) { estado.rastro = rastroDe(u); emitir('rastro'); }
        }
        recalcularTodo();

        // novedades
        if (reinicio) {
            estado.novedades = [];
            S.idsNovedad.clear();
            if (estado.elegido) { const u = buscarUnidad(estado.elegido); estado.rastro = u ? rastroDe(u) : []; emitir('rastro'); }
        } else if (primera) {
            agregarNovedades(hechosIniciales(r), false);
        } else {
            agregarNovedades(hechosEntre(respuestaAntes, r), true);
        }
        if (primera && estado.elegido) emitir('seleccion', { clave: estado.elegido, antes: null, origen: 'datos' });
        emitir('datos', { primera, reinicio });
    }

    function rastroDe(u) {
        if (!u) return [];
        return arr(u.rastro).filter(p => p && isFinite(num(p.lat, NaN)) && isFinite(num(p.lng, NaN)))
            .map(p => ({ lat: Number(p.lat), lng: Number(p.lng), t: num(p.t, ahora()) }));
    }

    function unidadDeAviso(a) {
        if (!estado || !a) return null;
        if (a.driverId != null) { const u = buscarUnidad('u-' + a.driverId); if (u) return u; }
        if (a.deviceId != null) {
            for (const u of estado.unidades) if (u.celular && u.celular.deviceId === a.deviceId) return u;
            const d = buscarUnidad('d-' + a.deviceId);
            if (d) return d;
        }
        return null;
    }

    function alPosicion(a) {
        if (!estado || !a) return;
        const u = unidadDeAviso(a);
        if (!u) { if (S.fuente) S.fuente.pedirYa(600); return; }
        const t = ahora();
        const dec = decidirMovimiento(u, a, t, estado.reglas);
        if (dec.ignorar) return;
        let mover = dec.mover, durMs = dec.durMs;
        if (estado.menosMovimiento && mover === 'deslizar') { mover = 'saltar'; durMs = 0; }
        const edad = num(a.edadSeg, 0);
        u._ultHora = ms(a.hora);
        u._tSenal = t - edad * 1000;
        if (u.senal) u.senal.sinDatosSeg = edad;
        if (u.salud) { u._tDato = Math.max(u._tDato || 0, u._tSenal); u._puntoNuevo = edad <= AL_DIA_SEG; }
        if (a.mostrable) {
            const p = u.posicion || {};
            u.posicion = {
                lat: Number(a.lat), lng: Number(a.lng),
                precisionM: a.precisionM != null ? a.precisionM : null,
                velocidadKmh: a.velocidadKmh != null ? a.velocidadKmh : null,
                rumbo: a.rumbo != null ? a.rumbo : (p.rumbo != null ? p.rumbo : null),
                hora: a.hora, recibido: a.recibido, edadSeg: edad,
                routeId: a.routeId != null ? a.routeId : (p.routeId != null ? p.routeId : null),
            };
            u._posHora = u.posicion.hora;
            u._tPos = t - edad * 1000;
            if (mover !== 'no') u._pos = { lat: Number(a.lat), lng: Number(a.lng) };
            else if (!u._pos) u._pos = { lat: Number(a.lat), lng: Number(a.lng) };
            if (u.clave === estado.elegido) {
                const nuevo = agregarAlRastro(estado.rastro, { lat: a.lat, lng: a.lng, t: ms(a.hora) || t }, t, estado.reglas);
                if (nuevo.length !== estado.rastro.length || nuevo[nuevo.length - 1] !== estado.rastro[estado.rastro.length - 1]) { estado.rastro = nuevo; emitir('rastro'); }
            }
        }
        u._tAviso = t;
        recalcularUnidad(u, !!u._sinViaje, t);
        emitir('posicion', { clave: u.clave, mover, durMs });
        if (dec.pedirFresco && S.fuente) S.fuente.pedirYa(600);
    }

    function alApp(a) {
        if (!estado || !a || a.driverId == null) return;
        const u = buscarUnidad('u-' + a.driverId);
        if (!u || !u.celular) return;
        const c = !!a.conectada;
        if (u.celular.appConectada === c) return;
        u.celular.appConectada = c;
        recalcularUnidad(u, false);
        emitir('app', { clave: u.clave });
    }

    function alParada(stop) {
        if (!estado) return;
        const r = aplicarStop(estado.unidades, stop);
        if (!r) return;
        if (r.antes === r.ahora) return;
        recalcularUnidad(r.unidad, false);
        filtrar(estado.unidades, estado.filtro);
        emitir('parada', { clave: r.unidad.clave, routeId: r.viaje.routeId, id: r.parada.id });
        const h = hechoDeParada(r.unidad, r.parada, r.ahora, ahora());
        if (h) agregarNovedades([h], true);
        if (S.fuente) S.fuente.pedirYa(500);
    }

    const RANGO_PRIORIDAD = { alta: 0, media: 1, baja: 2 };
    /** Alta primero; dentro, la mas vieja primero. */
    function ordenarAlertas(lista) {
        const rango = a => (RANGO_PRIORIDAD[a.prioridad] == null ? 1 : RANGO_PRIORIDAD[a.prioridad]);
        return arr(lista).filter(a => a && a.id).sort((a, b) => (rango(a) - rango(b)) || (num(ms(a.desde), 0) - num(ms(b.desde), 0)));
    }
    /** null = este servidor no tiene alertas. fallo = no se pudieron pedir: queda la lista que habia, con el aviso. */
    function alAlertas(r, fallo) {
        if (!estado) return;
        const antes = estado.alertas.estado;
        if (fallo) { if (antes === 'error') return; estado.alertas = { estado: 'error', lista: estado.alertas.lista }; emitir('alertas'); return; }
        if (!r) { if (antes === 'no_disponible') return; estado.alertas = { estado: 'no_disponible', lista: [] }; }
        else estado.alertas = { estado: 'ok', lista: ordenarAlertas(r.alertas) };
        emitir('alertas');
    }

    function traerCalidad() {
        const f = S.fuente, e = estado;
        const poner = r => {
            if (!estado || estado !== e) return;
            // si falla un refresco, queda lo ultimo que se vio
            if (r.estado === 'error' && e.calidad.datos) return;
            e.calidad = { estado: r.estado, datos: r.datos || null };
            emitir('calidad');
        };
        if (!f || typeof f.pedirCalidad !== 'function') { poner({ estado: 'no_disponible' }); return; }
        f.pedirCalidad().then(r => poner(r && r.datos && Array.isArray(r.datos.celulares) ? r : { estado: (r && r.estado !== 'ok' && r.estado) || 'error' }));
    }

    function alConexion(e, info) {
        if (!estado) return;
        const antes = estado.conexion.estado;
        if (antes === e) return;
        estado.conexion = { estado: e, desde: ahora(), info: info || null };
        emitir('conexion', { estado: e, antes });
        if (e === 'ok' && (antes === 'sin_conexion' || antes === 'error' || antes === 'reconectando')) T.avisar({ tono: 'ok', texto: 'Volvió la conexión.' });
    }

    // ---- elegir y demas ----

    function limpiarEleccion() {
        const u = buscarUnidad(estado.elegido);
        estado.elegido = null;
        estado.viajeEnFoco = null;
        estado.paradaAbierta = null;
        estado.resaltada = null;
        estado.rastro = [];
        if (estado.siguiendo) { estado.siguiendo = false; emitir('seguir', { si: false, motivo: 'cambio' }); }
        ssPoner(LS.elegido, null);
        if (u) recalcularUnidad(u, !!u._sinViaje);
    }

    function viajeEnFocoDe(u) {
        if (!u || !Array.isArray(u.viajes) || !u.viajes.length) return null;
        if (estado && u.clave === estado.elegido && estado.viajeEnFoco != null) {
            for (const v of u.viajes) if (v.routeId === estado.viajeEnFoco) return v;
        }
        return viajeActualDe(u);
    }

    function buscarParada(id) {
        if (!estado || id == null) return null;
        for (const u of estado.unidades) for (const v of arr(u.viajes)) for (const p of arr(v.paradas)) if (p.id === id) return { parada: p, viaje: v, unidad: u };
        return null;
    }

    function guardarCapas() { lsPoner(LS.capas, JSON.stringify(estado.capas)); }

    function campoDeTexto(el) {
        if (!el) return false;
        const tag = String(el.tagName || '').toUpperCase();
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
    }

    function pasoParada(delta) {
        const u = buscarUnidad(estado.elegido);
        const v = viajeEnFocoDe(u);
        if (!v) return;
        const ps = arr(v.paradas).filter(p => p.lat != null && p.lng != null);
        if (!ps.length) return;
        const actual = estado.paradaAbierta != null ? estado.paradaAbierta : paradaEnFoco(v);
        let i = ps.findIndex(p => p.id === actual);
        if (i < 0) i = delta > 0 ? -1 : ps.length;
        else if (estado.paradaAbierta == null) i -= delta > 0 ? 1 : -1;   // la primera vez abre la de foco
        const j = Math.max(0, Math.min(ps.length - 1, i + delta));
        T.abrirParada(ps[j].id, 'teclado');
    }

    function pasoReparto(delta) {
        const filas = T.lista().filas;
        if (!filas.length) return;
        let i = filas.findIndex(u => u.clave === estado.elegido);
        if (i < 0) i = delta > 0 ? -1 : filas.length;
        const j = Math.max(0, Math.min(filas.length - 1, i + delta));
        T.elegir(filas[j].clave, 'teclado');
    }

    function alTeclado(e) {
        if (!estado || !S.abierta) return;
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
        const tgt = e.target;
        if (campoDeTexto(tgt)) {
            if (e.key === 'Escape' && estado.filtro.texto) { T.fijarFiltro({ texto: '' }); e.preventDefault(); }
            return;
        }
        const tag = String((tgt && tgt.tagName) || '').toUpperCase();
        const esBoton = tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY';
        const k = e.key;
        let hecho = true;
        switch (k) {
            case 'ArrowUp': pasoReparto(-1); break;
            case 'ArrowDown': pasoReparto(1); break;
            case 'ArrowLeft': if (estado.elegido) pasoParada(-1); else hecho = false; break;
            case 'ArrowRight': if (estado.elegido) pasoParada(1); else hecho = false; break;
            case 'Enter': if (!esBoton && estado.elegido) T.camara('centrar'); else hecho = false; break;
            case 's': case 'S': if (estado.elegido) T.seguir(!estado.siguiendo, 'tecla'); else hecho = false; break;
            case 'f': case 'F': T.camara('flota'); break;
            case 'd': case 'D': T.camara('vista3d'); break;
            case 'p': case 'P': if (estado.tamano !== 'c') T.fijarPared(!estado.pared); else hecho = false; break;
            case '/': emitir('buscador'); break;
            case '?': T.fijarAyuda(!estado.ayuda); break;
            case 'Escape': hecho = unPasoAtras(); break;
            default: hecho = false;
        }
        if (hecho) e.preventDefault();
    }

    /** Esc: deshace un paso (ayuda → tarjeta de parada → buscador → seguir → elegido → pared). */
    function unPasoAtras() {
        if (estado.ayuda) { T.fijarAyuda(false); return true; }
        if (estado.pestana === 'celulares') { T.fijarPestana('repartos'); return true; }
        if (estado.paradaAbierta != null) { T.cerrarParada(); return true; }
        if (estado.filtro.texto) { T.fijarFiltro({ texto: '' }); return true; }
        if (estado.siguiendo) { T.seguir(false, 'tecla'); return true; }
        if (estado.elegido) { T.deseleccionar(); return true; }
        if (estado.pared) { T.fijarPared(false); return true; }
        return false;
    }

    function menosMovimientoAhora() {
        try {
            const d = G.document && G.document.documentElement;
            if (d && d.getAttribute && d.getAttribute('data-r14-motion') === 'off') return true;
        } catch (_) { /* nada */ }
        try { return !!(G.matchMedia && G.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) { return false; }
    }
    function oscuroAhora() {
        try { const d = G.document && G.document.documentElement; return !!(d && d.getAttribute && d.getAttribute('data-theme') === 'dark'); } catch (_) { return false; }
    }

    function ponerClase(nombre, si) { if (S.el && S.el.classList) { if (si) S.el.classList.add(nombre); else S.el.classList.remove(nombre); } }

    function ponerClasesDeEstado() {
        if (!S.el) return;
        for (const t of ['g', 'm', 'c']) ponerClase('r14t-' + t, estado.tamano === t);
        ponerClase('r14t-oscuro', estado.oscuro);
        ponerClase('r14t-pared', estado.pared);
        ponerClase('r14t-demo', estado.demo);
        ponerClase('r14t-menos-mov', estado.menosMovimiento);
    }

    function medirAlto() {
        if (!S.el || !S.el.style || typeof S.el.style.setProperty !== 'function') return;
        try {
            const top = S.el.getBoundingClientRect ? S.el.getBoundingClientRect().top : 0;
            const alto = Math.max(520, Math.round(num(G.innerHeight, 900) - num(top, 0) - 12));
            S.el.style.setProperty('--r14t-alto', alto + 'px');
        } catch (_) { /* nada */ }
    }

    function fijarTamano(ancho) {
        const t = tamanoPorAncho(ancho);
        if (t === estado.tamano) return;
        estado.tamano = t;
        ponerClasesDeEstado();
        if (t === 'c' && estado.pared) T.fijarPared(false);
        if (t !== 'c' && estado.pestana === 'mapa') { estado.pestana = 'repartos'; emitir('pestana', { pestana: 'repartos' }); }
        emitir('tamano', { tamano: t });
        if (S.mapa && typeof S.mapa.ajustar === 'function') { try { S.mapa.ajustar(); } catch (_) { /* nada */ } }
    }

    function escuchar(obj, ev, fn, op) {
        if (!obj || typeof obj.addEventListener !== 'function') return;
        obj.addEventListener(ev, fn, op);
        S.quitar.push(() => { try { obj.removeEventListener(ev, fn, op); } catch (_) { /* nada */ } });
    }

    function pedirWakeLock() {
        if (!estado || !estado.pared || S.wakeLock) return;
        try {
            const nav = G.navigator;
            if (!nav || !nav.wakeLock || typeof nav.wakeLock.request !== 'function') return;
            nav.wakeLock.request('screen').then(w => {
                if (!S.abierta || !estado || !estado.pared) { try { w.release(); } catch (_) { /* nada */ } return; }
                S.wakeLock = w;
                try { w.addEventListener('release', () => { if (S.wakeLock === w) S.wakeLock = null; }); } catch (_) { /* nada */ }
            }).catch(() => { /* sin wakeLock */ });
        } catch (_) { /* nada */ }
    }
    function soltarWakeLock() {
        const w = S.wakeLock;
        S.wakeLock = null;
        if (w) { try { w.release(); } catch (_) { /* nada */ } }
    }

    function alTic() {
        if (!estado) return;
        S.tics++;
        const t = ahora();
        for (const u of estado.unidades) recalcularUnidad(u, false, t);
        for (const u of estado.sinViaje) recalcularUnidad(u, true, t);
        if (S.tics % 5 === 0 && estado.rastro.length) {
            const r = agregarAlRastro(estado.rastro, null, t, estado.reglas);
            if (r.length !== estado.rastro.length) { estado.rastro = r; emitir('rastro'); }
        }
        if (estado.pestana === 'celulares' && S.tics % CALIDAD_CADA_TICS === 0) traerCalidad();
        if (estado.pared) {                       // modo pared: solo, a los 60 s vuelve a la flota
            S.quietoTics++;
            if (S.quietoTics >= 60) {
                S.quietoTics = 0;
                if (estado.elegido) T.deseleccionar('pared'); else emitir('camara', { orden: 'flota', dato: null });
            }
        }
        emitir('tic');
    }

    function arrancar() {
        estado.oscuro = oscuroAhora();
        estado.menosMovimiento = menosMovimientoAhora();
        ponerClasesDeEstado();
        medirAlto();
        // teclado: un solo keydown en div.r14t
        escuchar(S.el, 'keydown', alTeclado);
        const tocar = () => { S.quietoTics = 0; };
        escuchar(S.el, 'pointerdown', tocar);
        escuchar(S.el, 'wheel', tocar, { passive: true });
        escuchar(S.el, 'keydown', tocar);
        escuchar(G, 'resize', medirAlto);
        // tamano de la raiz
        if (typeof G.ResizeObserver === 'function') {
            const ro = new G.ResizeObserver(ent => {
                const e = ent && ent[0];
                const w = e && e.contentRect ? e.contentRect.width : (S.el.getBoundingClientRect ? S.el.getBoundingClientRect().width : 0);
                if (w > 0) fijarTamano(w);
            });
            ro.observe(S.el);
            S.quitar.push(() => { try { ro.disconnect(); } catch (_) { /* nada */ } });
        }
        try { const w = S.el.getBoundingClientRect ? S.el.getBoundingClientRect().width : 0; if (w > 0) fijarTamano(w); } catch (_) { /* nada */ }
        // tema y menos movimiento
        const alTema = () => {
            const osc = oscuroAhora(), mm = menosMovimientoAhora();
            if (osc !== estado.oscuro) { estado.oscuro = osc; ponerClasesDeEstado(); emitir('tema', { oscuro: osc }); }
            if (mm !== estado.menosMovimiento) { estado.menosMovimiento = mm; ponerClasesDeEstado(); emitir('tema', { menosMovimiento: mm }); }
        };
        if (typeof G.MutationObserver === 'function' && G.document && G.document.documentElement) {
            const mo = new G.MutationObserver(alTema);
            mo.observe(G.document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-r14-motion'] });
            S.quitar.push(() => { try { mo.disconnect(); } catch (_) { /* nada */ } });
        }
        try {
            const mq = G.matchMedia && G.matchMedia('(prefers-reduced-motion: reduce)');
            if (mq && typeof mq.addEventListener === 'function') escuchar(mq, 'change', alTema);
        } catch (_) { /* nada */ }
        // pantalla completa y wakeLock (modo pared)
        if (G.document) {
            escuchar(G.document, 'fullscreenchange', () => {
                if (!G.document.fullscreenElement && estado.pared && S.pantallaCompleta) { S.pantallaCompleta = false; T.fijarPared(false); }
            });
            escuchar(G.document, 'visibilitychange', () => { if (!G.document.hidden) pedirWakeLock(); });
        }
        if (estado.pared) pedirWakeLock();
        // reloj de 1 s
        S.tic = setInterval(alTic, 1000);
        // fuente
        S.abierta = true;
        if (S.fuente) {
            S.fuenteActiva = true;
            try {
                S.fuente.iniciar({ alDatos, alPosicion, alApp, alParada, alConexion, alAlertas });
            } catch (e) {
                console.error('[R14Torre] la fuente no arranco', e);
                alConexion('error');
            }
        }
        if (S.mapa && typeof S.mapa.ajustar === 'function') { try { S.mapa.ajustar(); } catch (_) { /* nada */ } }
    }

    function frenar() {
        S.abierta = false;
        if (S.fuente && S.fuenteActiva) { try { S.fuente.detener(); } catch (e) { console.error('[R14Torre] detener', e); } }
        S.fuenteActiva = false;
        clearInterval(S.tic); S.tic = null;
        for (const q of S.quitar.splice(0)) q();
        soltarWakeLock();
        if (S.pantallaCompleta) {
            S.pantallaCompleta = false;
            try { if (G.document && G.document.fullscreenElement && G.document.exitFullscreen) G.document.exitFullscreen(); } catch (_) { /* nada */ }
        }
    }

    function crearDiv(clase) {
        const d = G.document.createElement('div');
        for (const c of String(clase).split(' ')) if (c) d.classList.add(c);
        return d;
    }

    function armazonMinimo() {
        const cuerpo = crearDiv('r14t-cuerpo');
        const escena = crearDiv('r14t-escena');
        const mapa = crearDiv('r14t-mapa');
        escena.appendChild(mapa);
        cuerpo.appendChild(escena);
        S.el.appendChild(cuerpo);
        S.minimo = true;
        return mapa;
    }

    function cartel(dentro, texto) {
        if (!dentro) return;
        const d = crearDiv('r14t-vacio');
        d.textContent = texto;
        dentro.appendChild(d);
    }

    const T = {
        get estado() { return estado; },
        ahora,
        edadPos,
        edadSenal,
        edadDato,
        unidad: buscarUnidad,
        viajeEnFoco: viajeEnFocoDe,
        parada: buscarParada,
        lista() {
            if (!estado) return { filas: [], terminaron: [], sinViaje: [], sinCelular: [] };
            const pasan = filtrar(estado.unidades, estado.filtro);
            let filas = ordenar(pasan.filter(u => u.estado !== 'terminado'), estado.orden, ahora());
            const q = sinAcentos(estado.filtro.texto);
            if (/^\d+$/.test(q)) {
                const exactos = filas.filter(u => u._coincide && u._coincide.exacto);
                if (exactos.length) filas = exactos.concat(filas.filter(u => !(u._coincide && u._coincide.exacto)));
            }
            const terminaron = pasan.filter(u => u.estado === 'terminado').sort(compararNumero);
            const contador = estado.filtro.contador || 'todos';
            const extra = contador === 'todos' && !estado.filtro.unidad;
            const sinViaje = extra ? estado.sinViaje.filter(u => !u._oculta && !!coincide(u, estado.filtro.texto)).sort(compararNumero) : [];
            const sinCelular = extra ? estado.sinCelular.filter(v => !!coincide(v, estado.filtro.texto)).sort(compararNumero) : [];
            return { filas, terminaron, sinViaje, sinCelular };
        },
        contadores() { return contar(estado ? estado.unidades : []); },
        unidadesDeNegocio() {
            if (!estado) return [];
            const s = new Set();
            for (const u of estado.unidades) {
                if (u._oculta) continue;
                if (u.unidad) s.add(u.unidad);
                for (const v of arr(u.viajes)) if (v.unidad) s.add(v.unidad);
            }
            return Array.from(s).sort((a, b) => sinAcentos(a) < sinAcentos(b) ? -1 : 1);
        },
        color(ci) { return COLORES[((Number(ci) % 8) + 8) % 8] || COLORES[0]; },
        icono,
        texto: { hace, hora: horaCorta, reloj: horaLarga, distancia: textoDistancia, minutos: minutosTexto },
        demo: null,
        en(ev, fn) {
            if (typeof fn !== 'function') return () => {};
            let set = S.escuchas.get(ev);
            if (!set) { set = new Set(); S.escuchas.set(ev, set); }
            const envoltura = (d) => fn(d);      // la misma fn dos veces = dos suscripciones
            set.add(envoltura);
            let viva = true;
            return function () { if (!viva) return; viva = false; const s = S.escuchas.get(ev); if (s) s.delete(envoltura); };
        },

        // ---- hacer ----
        elegir(clave, origen) {
            if (!estado) return;
            const u = buscarUnidad(clave);
            if (!u || u._oculta) return;
            if (estado.elegido === clave) return;
            const antes = estado.elegido;
            const uAntes = buscarUnidad(antes);
            if (estado.siguiendo) { estado.siguiendo = false; emitir('seguir', { si: false, motivo: 'cambio' }); }
            const habiaParada = estado.paradaAbierta != null;
            estado.elegido = clave;
            estado.viajeEnFoco = null;
            estado.paradaAbierta = null;
            estado.resaltada = null;
            estado.rastro = rastroDe(u);
            ssPoner(LS.elegido, clave);
            if (uAntes) recalcularUnidad(uAntes, !!uAntes._sinViaje);
            recalcularUnidad(u, !!u._sinViaje);
            if (habiaParada) emitir('paradaAbierta', { id: null, origen: origen || 'lista' });
            emitir('seleccion', { clave, antes, origen: origen || 'lista' });
            emitir('rastro');
        },
        deseleccionar(origen) {
            if (!estado || estado.elegido == null) return;
            const antes = estado.elegido;
            const habiaParada = estado.paradaAbierta != null;
            limpiarEleccion();
            if (habiaParada) emitir('paradaAbierta', { id: null, origen: origen || 'boton' });
            emitir('seleccion', { clave: null, antes, origen: origen || 'boton' });
            emitir('rastro');
        },
        enfocarViaje(routeId) {
            if (!estado) return;
            const u = buscarUnidad(estado.elegido);
            const rid = routeId == null ? null : Number(routeId);
            if (rid != null && (!u || !arr(u.viajes).some(v => v.routeId === rid))) return;
            if (estado.viajeEnFoco === rid) return;
            estado.viajeEnFoco = rid;
            if (estado.paradaAbierta != null) { estado.paradaAbierta = null; emitir('paradaAbierta', { id: null, origen: 'foco' }); }
            emitir('foco', { routeId: rid });
        },
        abrirParada(id, origen) {
            if (!estado) return;
            const x = buscarParada(id == null ? null : Number(id));
            if (!x) return;
            if (x.parada.lat == null || x.parada.lng == null) { T.avisar({ tono: 'neutro', texto: 'Esta parada no tiene ubicación cargada.', clave: x.unidad.clave }); return; }
            if (estado.elegido !== x.unidad.clave) T.elegir(x.unidad.clave, origen || 'lista');
            if (estado.elegido !== x.unidad.clave) return;
            const foco = viajeEnFocoDe(x.unidad);
            if (!foco || foco.routeId !== x.viaje.routeId) { estado.viajeEnFoco = x.viaje.routeId; emitir('foco', { routeId: x.viaje.routeId }); }
            estado.paradaAbierta = x.parada.id;
            emitir('paradaAbierta', { id: x.parada.id, origen: origen || 'lista' });
        },
        cerrarParada() {
            if (!estado || estado.paradaAbierta == null) return;
            estado.paradaAbierta = null;
            emitir('paradaAbierta', { id: null, origen: 'cerrar' });
        },
        resaltarParada(id) {
            if (!estado) return;
            const v = id == null ? null : Number(id);
            if (estado.resaltada === v) return;
            estado.resaltada = v;
            emitir('resalte', { id: v });
        },
        previsualizar(clave) {
            if (!estado) return;
            const c = clave == null ? null : clave;
            if (estado.previa === c) return;
            estado.previa = c;
            emitir('previa', { clave: c });
        },
        seguir(si, motivo) {
            if (!estado) return;
            const quiere = !!si;
            if (quiere && !estado.elegido) return;
            if (quiere && !(buscarUnidad(estado.elegido) || {})._pos) return;
            if (estado.siguiendo === quiere) return;
            estado.siguiendo = quiere;
            emitir('seguir', { si: quiere, motivo: motivo || 'boton' });
            if (!quiere && motivo === 'arrastre') {
                const u = buscarUnidad(estado.elegido);
                T.avisar({ tono: 'neutro', texto: 'Dejaste de seguir a ' + (u ? u._corto : 'ese reparto'), clave: estado.elegido });
            }
        },
        camara(orden, dato) {
            if (!estado) return;
            if (orden === 'flota') {
                if (estado.siguiendo) T.seguir(false, 'cambio');
                if (estado.elegido) { T.deseleccionar('flota'); return; }
                emitir('camara', { orden: 'flota', dato: null });
                return;
            }
            if (orden === 'vista3d') {
                estado.vista3d = (typeof dato === 'boolean') ? dato : !estado.vista3d;
                lsPoner(LS.vista3d, estado.vista3d ? '1' : '0');
                emitir('camara', { orden: 'vista3d', dato: estado.vista3d });
                return;
            }
            if (orden === 'centrar') {
                const clave = dato != null ? dato : estado.elegido;
                const u = buscarUnidad(clave);
                if (!u || !u._pos) return;
                emitir('camara', { orden: 'centrar', dato: clave });
                return;
            }
            if (orden === 'parada') { emitir('camara', { orden: 'parada', dato: dato != null ? dato : estado.paradaAbierta }); return; }
            emitir('camara', { orden, dato: dato == null ? null : dato });
        },
        fijarFiltro(cambios) {
            if (!estado || !cambios) return;
            const f = estado.filtro;
            const nuevo = {
                contador: cambios.contador !== undefined ? (CONTADORES.indexOf(cambios.contador) >= 0 ? cambios.contador : 'todos') : f.contador,
                unidad: cambios.unidad !== undefined ? String(cambios.unidad || '') : f.unidad,
                texto: cambios.texto !== undefined ? String(cambios.texto || '') : f.texto,
            };
            if (nuevo.contador === f.contador && nuevo.unidad === f.unidad && nuevo.texto === f.texto) return;
            estado.filtro = nuevo;
            filtrar(estado.unidades, estado.filtro);
            emitir('filtro', Object.assign({}, nuevo));
        },
        fijarOrden(o) {
            if (!estado || ORDENES.indexOf(o) < 0 || estado.orden === o) return;
            estado.orden = o;
            lsPoner(LS.orden, o);
            emitir('orden', { orden: o });
        },
        fijarCapa(nombre, valor) {
            if (!estado || !Object.prototype.hasOwnProperty.call(CAPAS_DEF, nombre)) return;
            const v = !!valor;
            if (estado.capas[nombre] === v) return;
            estado.capas[nombre] = v;
            guardarCapas();
            if (nombre === 'dePrueba' && !v) {
                const u = buscarUnidad(estado.elegido);
                if (u && u.dePrueba) T.deseleccionar('capas');
            }
            recalcularTodo();
            emitir('capas', { nombre, valor: v });
        },
        fijarPestana(nombre) {
            if (!estado || ['repartos', 'novedades', 'celulares', 'mapa'].indexOf(nombre) < 0 || estado.pestana === nombre) return;
            estado.pestana = nombre;
            emitir('pestana', { pestana: nombre });
            if (nombre === 'celulares') traerCalidad();
        },
        /** El Excel de la pestaña Celulares. */
        bajarCalidad() {
            const f = S.fuente;
            if (estado && estado.demo) { T.avisar({ tono: 'neutro', texto: 'En la demostración no se baja el Excel.' }); return Promise.resolve(false); }
            const p = f && typeof f.bajarCalidad === 'function' ? f.bajarCalidad() : Promise.resolve(false);
            return p.then(si => { if (!si) T.avisar({ tono: 'aviso', texto: 'No se pudo bajar el Excel. Probá de nuevo en un rato.' }); return si; });
        },
        /** El recorrido completo de un reparto, en una pestaña nueva. */
        abrirSuMapa(clave) {
            const u = buscarUnidad(clave);
            if (!u || !u.driverId) return;
            try { G.open('/torre-reparto.html?chofer=' + encodeURIComponent(u.driverId) + (estado.demo ? '&demo=1' : ''), '_blank', 'noopener'); } catch (_) { /* nada */ }
        },
        fijarPared(si) {
            if (!estado) return;
            const v = !!si && estado.tamano !== 'c';
            if (estado.pared === v) return;
            estado.pared = v;
            S.quietoTics = 0;
            ponerClasesDeEstado();
            const doc = G.document;
            if (v) {
                try {
                    if (S.el && typeof S.el.requestFullscreen === 'function' && doc && !doc.fullscreenElement) {
                        const p = S.el.requestFullscreen();
                        S.pantallaCompleta = true;
                        if (p && typeof p.catch === 'function') p.catch(() => { S.pantallaCompleta = false; });
                    }
                } catch (_) { S.pantallaCompleta = false; }
                pedirWakeLock();
                if (estado.orden !== 'atencion') { /* en pared la lista va siempre en "Atención primero" (lo arma el panel) */ }
            } else {
                soltarWakeLock();
                if (S.pantallaCompleta) {
                    S.pantallaCompleta = false;
                    try { if (doc && doc.fullscreenElement && doc.exitFullscreen) doc.exitFullscreen(); } catch (_) { /* nada */ }
                }
            }
            emitir('pared', { si: v });
            if (S.mapa && typeof S.mapa.ajustar === 'function') { try { S.mapa.ajustar(); } catch (_) { /* nada */ } }
        },
        fijarAyuda(si) {
            if (!estado || estado.ayuda === !!si) return;
            estado.ayuda = !!si;
            emitir('ayuda', { si: estado.ayuda });
            if (estado.ayuda && !estado.leyenda) T.fijarLeyenda(true);
        },
        fijarLeyenda(si) {
            if (!estado || estado.leyenda === !!si) return;
            estado.leyenda = !!si;
            lsPoner(LS.leyenda, estado.leyenda ? '1' : '0');
            emitir('leyenda', { si: estado.leyenda });
        },
        /** P2: abre el formulario del viaje (solo en la pagina grande). */
        abrirViaje(tripId) {
            const n = Number(tripId);
            if (!Number.isInteger(n) || n <= 0) return Promise.resolve(false);
            if (typeof openEditTripModal !== 'function' || (estado && (estado.pared || estado.tamano === 'c'))) {  // eslint-disable-line no-undef
                T.avisar({ tono: 'aviso', texto: 'No pude abrir el viaje. Buscalo en la planilla.' });
                return Promise.resolve(false);
            }
            return traerViajeFresco(n).then(() => {
                try { return Promise.resolve(openEditTripModal(n)); } catch (e) { return Promise.reject(e); }  // eslint-disable-line no-undef
            }).then(() => {
                const abierto = G.document && G.document.getElementById('new-trip-id');
                if (!abierto || String(abierto.value || '') !== String(n)) { T.avisar({ tono: 'aviso', texto: 'No pude abrir el viaje. Buscalo en la planilla.' }); return false; }
                return true;
            }).catch(() => { T.avisar({ tono: 'aviso', texto: 'No pude abrir el viaje. Buscalo en la planilla.' }); return false; });
        },
        avisar(aviso) {
            if (!aviso || !aviso.texto) return;
            emitir('aviso', { tono: aviso.tono || 'neutro', texto: String(aviso.texto), clave: aviso.clave == null ? null : aviso.clave });
        },
        reintentar() {
            const f = S.fuente;
            if (!f || !S.abierta) return;
            if (typeof f.reintentar === 'function') { f.reintentar(); return; }
            if (typeof f.pedirYa === 'function') f.pedirYa(0);
        },
        volverAnterior: null,
    };

    /** Trae el viaje fresco y lo deja en la planilla de la pagina (igual que el Asistente). */
    function traerViajeFresco(id) {
        if (typeof G.fetch !== 'function') return Promise.resolve(false);
        return G.fetch(origenServidor() + '/api/v1/trips?id=' + encodeURIComponent(id), { headers: cabeceras(), cache: 'no-store' })
            .then(res => res.ok ? res.json() : null)
            .then(data => {
                const t = (Array.isArray(data) ? data : []).find(x => x && Number(x.id) === id);
                if (!t) return false;
                try {
                    if (typeof __weeklyTripsById !== 'undefined' && __weeklyTripsById && typeof __weeklyTripsById.set === 'function') {  // eslint-disable-line no-undef
                        __weeklyTripsById.set(t.id, t);  // eslint-disable-line no-undef
                        if (typeof _weeklyRebuildPlanningData === 'function') _weeklyRebuildPlanningData();  // eslint-disable-line no-undef
                        return true;
                    }
                } catch (_) { /* sigue */ }
                try {
                    if (typeof planningData !== 'undefined' && Array.isArray(planningData)) {  // eslint-disable-line no-undef
                        const i = planningData.findIndex(x => x && x.id === t.id);  // eslint-disable-line no-undef
                        if (i >= 0) planningData[i] = t; else planningData.push(t);  // eslint-disable-line no-undef
                        return true;
                    }
                } catch (_) { /* nada */ }
                return false;
            })
            .catch(() => false);
    }

    // ─────────────────────────────── abrir / cerrar / destruir ───────────────────────────────

    function abrir(opciones) {
        if (S.abierta) {                                    // segunda llamada: no duplica nada
            if (S.mapa && typeof S.mapa.ajustar === 'function') { try { S.mapa.ajustar(); } catch (_) { /* nada */ } }
            return;
        }
        if (S.montado) {                                    // estaba cerrada: solo reanuda
            arrancar();
            return;
        }
        const op = Object.assign({}, opciones || {});
        if (!G.document) { console.warn('[R14Torre] sin document'); return; }
        const raiz = op.raiz || G.document.getElementById('torre-root');
        if (!raiz) { console.warn('[R14Torre] no esta #torre-root'); return; }
        S.opciones = op;
        S.raiz = raiz;
        estado = estadoInicial(op);
        S.fuente = op.fuente || crearFuenteReal();
        if (S.fuente && S.fuente.nombre === 'demo') estado.demo = true;
        T.demo = (S.fuente && S.fuente.demo) || null;
        T.volverAnterior = typeof op.alVolverAnterior === 'function' ? op.alVolverAnterior : null;
        S.base = null; S.servidorPrevio = null; S.idsNovedad.clear(); S.tics = 0; S.quietoTics = 0;

        S.el = crearDiv('r14t');
        S.el.setAttribute('tabindex', '-1');
        try { const w = raiz.getBoundingClientRect ? raiz.getBoundingClientRect().width : 0; if (w > 0) estado.tamano = tamanoPorAncho(w); } catch (_) { /* nada */ }
        estado.oscuro = oscuroAhora();
        estado.menosMovimiento = menosMovimientoAhora();
        ponerClasesDeEstado();
        raiz.appendChild(S.el);

        const Panel = G.R14TorrePanel, Mapa = G.R14TorreMapa;
        const quierePanel = op.solo !== 'mapa', quiereMapa = op.solo !== 'panel';
        const hayPanel = !!(Panel && typeof Panel.montar === 'function');
        const hayMapa = !!(Mapa && typeof Mapa.montar === 'function');
        if ((!hayPanel || !quierePanel) && (!hayMapa || !quiereMapa)) {
            // sin vistas: el cartel, pero el estado anda igual (lo lee __diagnostico)
            S.el.textContent = 'No se pudo cargar la pantalla. Recargá la página.';
            S.montado = true;
            arrancar();
            return;
        }
        S.elMapa = null;
        if (hayPanel && quierePanel) {
            try {
                const r = Panel.montar(S.el, T) || {};
                S.panel = r;
                S.elMapa = r.elMapa || null;
            } catch (e) {
                console.error('[R14Torre] el panel no se pudo montar', e);
                S.panel = null;
            }
        }
        if (!S.panel) S.elMapa = armazonMinimo();
        if (quiereMapa) {
            if (hayMapa && S.elMapa) {
                try { S.mapa = Mapa.montar(S.elMapa, T) || null; } catch (e) { console.error('[R14Torre] el mapa no se pudo montar', e); S.mapa = null; cartel(S.elMapa, 'No se pudo cargar el mapa.'); }
            } else if (S.elMapa) {
                cartel(S.elMapa, 'No se pudo cargar el mapa.');
            }
        }
        S.montado = true;
        arrancar();
    }

    function cerrar() {
        if (!S.abierta) return;
        frenar();
    }

    function destruir() {
        frenar();
        if (S.panel && typeof S.panel.desmontar === 'function') { try { S.panel.desmontar(); } catch (e) { console.error('[R14Torre] desmontar panel', e); } }
        if (S.mapa && typeof S.mapa.desmontar === 'function') { try { S.mapa.desmontar(); } catch (e) { console.error('[R14Torre] desmontar mapa', e); } }
        S.escuchas.clear();
        if (S.el && S.el.parentNode) { try { S.el.parentNode.removeChild(S.el); } catch (_) { /* nada */ } }
        if (S.raiz) { try { S.raiz.textContent = ''; } catch (_) { /* nada */ } }
        S.panel = S.mapa = S.el = S.elMapa = S.raiz = S.fuente = S.opciones = null;
        S.montado = false; S.minimo = false; S.base = null; S.servidorPrevio = null;
        S.idsNovedad.clear();
        T.demo = null; T.volverAnterior = null;
        estado = null;
    }

    function diagnostico() {
        let escuchas = 0;
        S.escuchas.forEach(s => { escuchas += s.size; });
        let mapa = null;
        if (S.mapa && typeof S.mapa.diagnostico === 'function') { try { mapa = S.mapa.diagnostico(); } catch (_) { mapa = null; } }
        const e = estado;
        return {
            version: 1,
            abierta: S.abierta,
            fuente: S.fuente ? (S.fuente.nombre || 'real') : null,
            conexion: e ? e.conexion.estado : null,
            elegido: e ? e.elegido : null,
            viajeEnFoco: e ? (e.viajeEnFoco != null ? e.viajeEnFoco : ((viajeEnFocoDe(buscarUnidad(e.elegido)) || {}).routeId || null)) : null,
            paradaAbierta: e ? e.paradaAbierta : null,
            siguiendo: e ? e.siguiendo : false,
            pared: e ? e.pared : false,
            tamano: e ? e.tamano : null,
            oscuro: e ? e.oscuro : false,
            unidades: e ? e.unidades.length : 0,
            visibles: e ? e.unidades.filter(u => !u._oculta).length : 0,
            contadores: T.contadores(),
            orden: e ? T.lista().filas.map(u => u.clave) : [],
            relojes: { tic: !!S.tic, sondeo: !!(S.fuente && S.fuenteActiva) },
            escuchas,
            mapa,
        };
    }

    G.R14Torre = {
        __version: 1,
        abrir,
        cerrar,
        destruir,
        __diagnostico: diagnostico,
        puras: {
            COLORES,
            indiceDeColor, nombreCorto, hace, horaCorta, horaLarga, textoDistancia, tamanoPorAncho, estadoDeStop,
            estadoVisible, avisosDe, contar, ordenar, coincide, filtrar, paradaEnFoco, aplicarStop,
            decidirMovimiento, hechosIniciales, hechosEntre, agregarAlRastro, distanciaM,
            textoDeMotivo, minutosTexto, viajeActualDe,
            frescuraDe, saludVisible, nivelVisible, ordenarAlertas,
        },
    };
})();
