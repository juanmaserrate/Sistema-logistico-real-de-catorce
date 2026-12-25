/* Pruebas de la demostración de la Torre 3D (paquete E, PLAN.md 9.E).
 * Node puro, sin dependencias, sin base, sin red:
 *     node server/scripts/probar_torre_demo.js      → termina en "TODO OK"
 * Carga server/public/js/r14-torre-demo.js y usa globalThis.R14TorreDemo.
 */
'use strict';

require('../public/js/r14-torre-demo.js');
const D = globalThis.R14TorreDemo;

let fallas = 0, oks = 0;
function esperar(cond, que) {
    if (cond) { oks++; return; }
    fallas++;
    console.log('FALLA: ' + que);
}
function igual(a, b, que) { esperar(a === b, que + ' (dio ' + JSON.stringify(a) + ', se esperaba ' + JSON.stringify(b) + ')'); }
function dormir(ms) { return new Promise(r => setTimeout(r, ms)); }

// ───────────────────────── Validador de la forma (5.2) ─────────────────────────

function validar(r, donde, conSalud) {
    const errores = [];
    const err = (camino, que) => errores.push(donde + ' ' + camino + ': ' + que);
    const num = (v, c) => { if (typeof v !== 'number' || !isFinite(v)) err(c, 'no es número: ' + JSON.stringify(v)); };
    const numN = (v, c) => { if (v !== null) num(v, c); };
    const str = (v, c) => { if (typeof v !== 'string') err(c, 'no es texto: ' + JSON.stringify(v)); };
    const strN = (v, c) => { if (v !== null) str(v, c); };
    const bool = (v, c) => { if (typeof v !== 'boolean') err(c, 'no es sí/no: ' + JSON.stringify(v)); };
    const isoF = (v, c) => { str(v, c); if (typeof v === 'string' && (isNaN(Date.parse(v)) || !/T.*Z$/.test(v))) err(c, 'no es ISO: ' + v); };
    const isoN = (v, c) => { if (v !== null) isoF(v, c); };
    const una = (v, ops, c) => { if (ops.indexOf(v) < 0) err(c, 'valor fuera de la unión: ' + JSON.stringify(v)); };
    const obj = (v, c) => { if (!v || typeof v !== 'object' || Array.isArray(v)) { err(c, 'no es objeto'); return false; } return true; };
    const arr = (v, c) => { if (!Array.isArray(v)) { err(c, 'no es lista'); return false; } return true; };
    const claves = (o, lista, c) => {
        for (const k of lista) if (!(k in o)) err(c, 'falta el campo ' + k);
        for (const k of Object.keys(o)) if (lista.indexOf(k) < 0) err(c, 'campo de más: ' + k);
    };

    const NIVEL = ['excelente', 'buena', 'debil', 'sin_senal', 'no_aplica'];
    const CAUSA = ['ok', 'ritmo_bajo', 'impreciso', 'atrasado', 'cortes', 'detenido', 'detenido_largo',
        'demorado', 'cortado', 'sin_gps', 'nunca', 'terminado', 'sin_arrancar'];
    const EST_U = ['en_viaje', 'sin_iniciar', 'terminado'];
    const EST_V = ['en_curso', 'sin_iniciar', 'terminado'];
    const EST_P = ['pendiente', 'en_parada', 'entregada', 'no_entregada', 'pospuesta'];
    const SIT = ['sin_posicion', 'en_parada', 'en_parada_sin_marcar', 'en_deposito', 'en_camino', 'detenido', 'terminado'];
    const TEXTO_NIVEL = { excelente: 'Excelente', buena: 'Buena', debil: 'Débil', sin_senal: 'Sin señal', no_aplica: '—' };

    function posicion(p, c) {
        if (!obj(p, c)) return;
        claves(p, ['lat', 'lng', 'precisionM', 'velocidadKmh', 'rumbo', 'hora', 'recibido', 'edadSeg', 'routeId'], c);
        num(p.lat, c + '.lat'); num(p.lng, c + '.lng');
        numN(p.precisionM, c + '.precisionM'); numN(p.velocidadKmh, c + '.velocidadKmh'); numN(p.rumbo, c + '.rumbo');
        if (p.rumbo !== null && (p.rumbo < 0 || p.rumbo > 359)) err(c + '.rumbo', 'fuera de 0-359');
        isoF(p.hora, c + '.hora'); isoF(p.recibido, c + '.recibido');
        num(p.edadSeg, c + '.edadSeg'); if (p.edadSeg < 0) err(c + '.edadSeg', 'negativa');
        numN(p.routeId, c + '.routeId');
    }
    function situacion(s, c, codigos) {
        if (!obj(s, c)) return;
        claves(s, ['codigo', 'texto', 'paradaId', 'desde'], c);
        una(s.codigo, codigos || SIT, c + '.codigo'); str(s.texto, c + '.texto');
        numN(s.paradaId, c + '.paradaId'); isoN(s.desde, c + '.desde');
    }
    function parada(p, c) {
        if (!obj(p, c)) return;
        claves(p, ['id', 'orden', 'ordenPlan', 'nombre', 'direccion', 'lat', 'lng', 'estado', 'llegada', 'salida',
            'esDeposito', 'ruta', 'marcadaAM', 'marcadaLejos', 'intentos', 'motivo'], c);
        num(p.id, c + '.id'); num(p.orden, c + '.orden'); num(p.ordenPlan, c + '.ordenPlan');
        str(p.nombre, c + '.nombre'); strN(p.direccion, c + '.direccion');
        numN(p.lat, c + '.lat'); numN(p.lng, c + '.lng');
        if ((p.lat === null) !== (p.lng === null)) err(c, 'lat y lng tienen que faltar juntas');
        una(p.estado, EST_P, c + '.estado');
        isoN(p.llegada, c + '.llegada'); isoN(p.salida, c + '.salida');
        bool(p.esDeposito, c + '.esDeposito'); strN(p.ruta, c + '.ruta');
        numN(p.marcadaAM, c + '.marcadaAM'); bool(p.marcadaLejos, c + '.marcadaLejos');
        num(p.intentos, c + '.intentos'); strN(p.motivo, c + '.motivo');
        if (p.marcadaLejos !== (p.marcadaAM !== null && p.marcadaAM > 300)) err(c, 'marcadaLejos no coincide con marcadaAM');
    }
    function viaje(v, c) {
        if (!obj(v, c)) return;
        claves(v, ['routeId', 'tripId', 'reparto', 'unidad', 'vuelta', 'rutas', 'estado', 'sinFichar', 'reordenado',
            'inicio', 'fin', 'conteo', 'actualId', 'siguienteId', 'paradas'], c);
        num(v.routeId, c + '.routeId'); numN(v.tripId, c + '.tripId'); str(v.reparto, c + '.reparto');
        strN(v.unidad, c + '.unidad'); numN(v.vuelta, c + '.vuelta');
        if (arr(v.rutas, c + '.rutas')) v.rutas.forEach((x, i) => str(x, c + '.rutas[' + i + ']'));
        una(v.estado, EST_V, c + '.estado'); bool(v.sinFichar, c + '.sinFichar'); bool(v.reordenado, c + '.reordenado');
        isoN(v.inicio, c + '.inicio'); isoN(v.fin, c + '.fin');
        if (obj(v.conteo, c + '.conteo')) {
            const k = ['total', 'entregadas', 'noEntregadas', 'pospuestas', 'enParada', 'hechas', 'faltan', 'sinUbicar'];
            claves(v.conteo, k, c + '.conteo'); k.forEach(x => num(v.conteo[x], c + '.conteo.' + x));
            if (v.conteo.hechas !== v.conteo.entregadas + v.conteo.noEntregadas) err(c + '.conteo', 'hechas ≠ entregadas + noEntregadas');
            if (v.conteo.faltan !== v.conteo.total - v.conteo.hechas) err(c + '.conteo', 'faltan ≠ total − hechas');
        }
        numN(v.actualId, c + '.actualId'); numN(v.siguienteId, c + '.siguienteId');
        if (arr(v.paradas, c + '.paradas')) {
            v.paradas.forEach((p, i) => parada(p, c + '.paradas[' + i + ']'));
            for (let i = 1; i < v.paradas.length; i++) if (v.paradas[i].orden <= v.paradas[i - 1].orden) err(c + '.paradas', 'no van en orden');
            const dep = v.paradas.findIndex(p => p.esDeposito);
            if (dep >= 0 && dep !== v.paradas.length - 1) err(c + '.paradas', 'el depósito no va al final');
        }
        if (v.sinFichar && (v.estado !== 'en_curso' || v.inicio !== null)) err(c, 'sinFichar mal');
    }
    function senal(s, c) {
        if (!obj(s, c)) return;
        claves(s, ['nivel', 'causa', 'texto', 'detalle', 'sinDatosSeg', 'ritmoSeg', 'puntosUltMin', 'esperadosUltMin',
            'precisionM', 'demoraSeg', 'cortes', 'delDia'], c);
        una(s.nivel, NIVEL, c + '.nivel'); una(s.causa, CAUSA, c + '.causa');
        igual(s.texto, TEXTO_NIVEL[s.nivel], donde + ' ' + c + '.texto');
        str(s.detalle, c + '.detalle');
        numN(s.sinDatosSeg, c + '.sinDatosSeg'); numN(s.ritmoSeg, c + '.ritmoSeg');
        num(s.puntosUltMin, c + '.puntosUltMin'); num(s.esperadosUltMin, c + '.esperadosUltMin');
        numN(s.precisionM, c + '.precisionM'); numN(s.demoraSeg, c + '.demoraSeg'); num(s.cortes, c + '.cortes');
        if (s.delDia !== null && obj(s.delDia, c + '.delDia')) {
            claves(s.delDia, ['puntos', 'cortes', 'minSinDatos'], c + '.delDia');
            num(s.delDia.puntos, c + '.delDia.puntos'); num(s.delDia.cortes, c + '.delDia.cortes'); num(s.delDia.minSinDatos, c + '.delDia.minSinDatos');
        }
    }
    function salud(s, c) {
        if (!obj(s, c)) return;
        claves(s, ['causa', 'detalle', 'accion', 'frescura', 'texto', 'datoHaceSeg', 'puntoHaceSeg', 'latidoHaceSeg', 'late', 'informado',
            'permiso', 'ubicacionPrendida', 'gpsCorriendo', 'enPantalla', 'appVersion', 'bateria', 'cargando'], c);
        una(s.causa, ['ok', 'sin_informar', 'sin_permiso', 'ubicacion_apagada', 'sin_permiso_siempre', 'gps_cortado', 'no_responde'], c + '.causa');
        una(s.frescura, ['al_dia', 'atrasado', 'sin_datos'], c + '.frescura');
        str(s.detalle, c + '.detalle'); strN(s.accion, c + '.accion'); strN(s.appVersion, c + '.appVersion');
        if (!/^(Al día|Detenido · al día|Atrasado .+|Sin datos (hoy|hace .+))$/.test(s.texto)) err(c + '.texto', s.texto);
        numN(s.datoHaceSeg, c + '.datoHaceSeg'); numN(s.puntoHaceSeg, c + '.puntoHaceSeg'); numN(s.latidoHaceSeg, c + '.latidoHaceSeg');
        bool(s.late, c + '.late'); bool(s.informado, c + '.informado');
    }
    function unidad(u, c) {
        if (!obj(u, c)) return;
        claves(u, ['clave', 'driverId', 'reparto', 'chofer', 'usuarioApp', 'vehiculo', 'unidad', 'auxiliares', 'dePrueba',
            'estado', 'celular', 'posicion', 'movimiento', 'situacion', 'senal', 'viajeActual', 'proxima', 'viajes', 'rastro'].concat(conSalud ? ['salud'] : []), c);
        if (conSalud) salud(u.salud, c + '.salud');
        str(u.clave, c + '.clave'); str(u.driverId, c + '.driverId');
        if (u.clave !== 'u-' + u.driverId) err(c + '.clave', "no es 'u-' + driverId");
        str(u.reparto, c + '.reparto'); str(u.chofer, c + '.chofer'); str(u.usuarioApp, c + '.usuarioApp');
        strN(u.vehiculo, c + '.vehiculo'); strN(u.unidad, c + '.unidad');
        if (arr(u.auxiliares, c + '.auxiliares')) u.auxiliares.forEach((x, i) => str(x, c + '.auxiliares[' + i + ']'));
        bool(u.dePrueba, c + '.dePrueba'); una(u.estado, EST_U, c + '.estado');
        if (obj(u.celular, c + '.celular')) {
            claves(u.celular, ['deviceId', 'etiqueta', 'appConectada', 'celularesHoy', 'seguimientoCerrado'], c + '.celular');
            strN(u.celular.deviceId, c + '.celular.deviceId'); strN(u.celular.etiqueta, c + '.celular.etiqueta');
            bool(u.celular.appConectada, c + '.celular.appConectada'); num(u.celular.celularesHoy, c + '.celular.celularesHoy');
            bool(u.celular.seguimientoCerrado, c + '.celular.seguimientoCerrado');
        }
        if (u.posicion !== null) posicion(u.posicion, c + '.posicion');
        if (obj(u.movimiento, c + '.movimiento')) {
            claves(u.movimiento, ['estado', 'venia', 'desde'], c + '.movimiento');
            una(u.movimiento.estado, ['en_movimiento', 'detenido', 'sin_datos'], c + '.movimiento.estado');
            una(u.movimiento.venia, ['andando', 'quieto', null], c + '.movimiento.venia');
            isoN(u.movimiento.desde, c + '.movimiento.desde');
        }
        situacion(u.situacion, c + '.situacion');
        senal(u.senal, c + '.senal');
        numN(u.viajeActual, c + '.viajeActual');
        if (u.proxima !== null && obj(u.proxima, c + '.proxima')) {
            claves(u.proxima, ['paradaId', 'routeId', 'orden', 'nombre', 'lat', 'lng', 'distanciaM', 'etaMin'], c + '.proxima');
            num(u.proxima.paradaId, c + '.proxima.paradaId'); num(u.proxima.routeId, c + '.proxima.routeId');
            num(u.proxima.orden, c + '.proxima.orden'); str(u.proxima.nombre, c + '.proxima.nombre');
            numN(u.proxima.lat, c + '.proxima.lat'); numN(u.proxima.lng, c + '.proxima.lng');
            numN(u.proxima.distanciaM, c + '.proxima.distanciaM'); numN(u.proxima.etaMin, c + '.proxima.etaMin');
        }
        if (arr(u.viajes, c + '.viajes')) {
            u.viajes.forEach((v, i) => viaje(v, c + '.viajes[' + i + ']'));
            if (u.viajeActual !== null && !u.viajes.some(v => v.routeId === u.viajeActual)) err(c + '.viajeActual', 'no está en viajes');
        }
        if (arr(u.rastro, c + '.rastro')) {
            if (u.rastro.length > 50) err(c + '.rastro', 'más de 50');
            u.rastro.forEach((p, i) => { num(p.lat, c + '.rastro[' + i + '].lat'); num(p.lng, c + '.rastro[' + i + '].lng'); num(p.t, c + '.rastro[' + i + '].t'); });
            for (let i = 1; i < u.rastro.length; i++) if (u.rastro[i].t <= u.rastro[i - 1].t) err(c + '.rastro', 'no va del más viejo al más nuevo');
        }
    }

    if (!obj(r, 'respuesta')) return errores;
    claves(r, ['version', 'servidorAhora', 'dia', 'gps', 'deposito', 'reglas', 'resumen', 'repartos', 'celularesSinViaje', 'viajesSinCelular'].concat(conSalud ? ['frescura'] : []), 'raíz');
    if (conSalud) claves(r.frescura, ['al_dia', 'atrasado', 'sin_datos', 'pctAlDia'], 'frescura');
    igual(r.version, 1, donde + ' version');
    isoF(r.servidorAhora, 'servidorAhora');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.dia)) err('dia', 'no es AAAA-MM-DD');
    if (obj(r.gps, 'gps')) { claves(r.gps, ['intervaloSeg', 'distanciaM'], 'gps'); num(r.gps.intervaloSeg, 'gps.intervaloSeg'); num(r.gps.distanciaM, 'gps.distanciaM'); }
    if (obj(r.deposito, 'deposito')) { claves(r.deposito, ['lat', 'lng', 'radioM'], 'deposito'); num(r.deposito.lat, 'deposito.lat'); num(r.deposito.lng, 'deposito.lng'); num(r.deposito.radioM, 'deposito.radioM'); }
    if (obj(r.reglas, 'reglas')) {
        const k = ['radioParadaM', 'vivoSeg', 'demoradoSeg', 'quietoM', 'saltoM', 'rastroMin', 'rastroEspacioM', 'rastroMax'].concat(conSalud ? ['alDiaSeg', 'atrasadoSeg'] : []);
        claves(r.reglas, k, 'reglas'); k.forEach(x => num(r.reglas[x], 'reglas.' + x));
    }
    if (obj(r.resumen, 'resumen')) {
        claves(r.resumen, ['repartos', 'enViaje', 'sinIniciar', 'terminados', 'senal', 'paradas'], 'resumen');
        if (r.resumen.enViaje + r.resumen.sinIniciar + r.resumen.terminados !== r.resumen.repartos) err('resumen', 'enViaje + sinIniciar + terminados ≠ repartos');
        if (obj(r.resumen.senal, 'resumen.senal')) claves(r.resumen.senal, NIVEL, 'resumen.senal');
        if (obj(r.resumen.paradas, 'resumen.paradas')) claves(r.resumen.paradas, ['total', 'hechas', 'faltan'], 'resumen.paradas');
    }
    if (arr(r.repartos, 'repartos')) r.repartos.forEach((u, i) => unidad(u, 'repartos[' + i + ']'));
    if (arr(r.celularesSinViaje, 'celularesSinViaje')) r.celularesSinViaje.forEach((s, i) => {
        const c = 'celularesSinViaje[' + i + ']';
        if (!obj(s, c)) return;
        claves(s, ['clave', 'deviceId', 'driverId', 'etiqueta', 'usuarioApp', 'dePrueba', 'posicion', 'situacion'], c);
        str(s.clave, c + '.clave'); if (s.clave !== 'd-' + s.deviceId) err(c + '.clave', "no es 'd-' + deviceId");
        str(s.deviceId, c + '.deviceId'); strN(s.driverId, c + '.driverId'); strN(s.etiqueta, c + '.etiqueta');
        strN(s.usuarioApp, c + '.usuarioApp'); bool(s.dePrueba, c + '.dePrueba');
        posicion(s.posicion, c + '.posicion');
        situacion(s.situacion, c + '.situacion', ['en_deposito', 'detenido', 'en_camino']);
    });
    if (arr(r.viajesSinCelular, 'viajesSinCelular')) r.viajesSinCelular.forEach((v, i) => {
        const c = 'viajesSinCelular[' + i + ']';
        if (!obj(v, c)) return;
        claves(v, ['tripId', 'reparto', 'chofer', 'vehiculo', 'unidad', 'estadoViaje', 'motivo'], c);
        num(v.tripId, c + '.tripId'); str(v.reparto, c + '.reparto'); strN(v.chofer, c + '.chofer');
        strN(v.vehiculo, c + '.vehiculo'); strN(v.unidad, c + '.unidad'); str(v.estadoViaje, c + '.estadoViaje');
        una(v.motivo, ['manual', 'sin_paradas', 'sin_usuario'], c + '.motivo');
    });
    return errores;
}

// ───────────────────────── Lo que cuenta la pantalla (Doc 02 §4.1, §4.3, §4.4) ─────────────────────────
// Versión mínima, solo para comprobar que los datos dan los números de 8.3 / 8.5 / 11.3.

function viajeActual(u) { return u.viajes.find(v => v.routeId === u.viajeActual) || null; }
function tonosDe(u) {
    const t = [], v = viajeActual(u), sit = u.situacion;
    if (u.senal.nivel === 'sin_senal' && u.estado === 'en_viaje') t.push('mal');
    if (sit.codigo === 'en_parada_sin_marcar') t.push('aviso');
    if (sit.codigo === 'detenido' && sit.desde && (Date.parse(u._ahora) - Date.parse(sit.desde)) >= 600000) t.push('aviso');
    if (u.senal.nivel === 'debil') t.push('aviso');
    if (v && v.conteo.noEntregadas > 0) t.push('mal');
    if (v && v.conteo.pospuestas > 0) t.push('aviso');
    if (v && v.paradas.some(p => p.marcadaLejos)) t.push('aviso');
    return t;
}
function numero(rep) { const m = /(\d+)/.exec(rep); return m ? Number(m[1]) : Infinity; }
function contadores(r) {
    const us = r.repartos.map(u => Object.assign({ _ahora: r.servidorAhora }, u));
    const c = { todos: us.length, enViaje: 0, conAviso: 0, sinSenal: 0, sinSalir: 0, terminaron: 0, hechas: 0, total: 0 };
    for (const u of us) {
        if (u.estado === 'en_viaje') c.enViaje++;
        if (u.estado === 'sin_iniciar') c.sinSalir++;
        if (u.estado === 'terminado') c.terminaron++;
        if (u.senal.nivel === 'sin_senal') c.sinSenal++;
        if (tonosDe(u).length) c.conAviso++;
        for (const v of u.viajes) { c.hechas += v.conteo.hechas; c.total += v.conteo.total; }
    }
    return c;
}
function ordenAtencion(r) {
    const us = r.repartos.map(u => Object.assign({ _ahora: r.servidorAhora }, u)).filter(u => u.estado !== 'terminado');
    const grupo = u => {
        if (u.estado !== 'en_viaje') return 4;
        const t = tonosDe(u);
        return t.indexOf('mal') >= 0 ? 1 : t.length ? 2 : 3;
    };
    const sinSenal = u => u.senal.sinDatosSeg == null ? Infinity : u.senal.sinDatosSeg;
    us.sort((a, b) => grupo(a) - grupo(b) ||
        (grupo(a) === 1 ? sinSenal(b) - sinSenal(a) : 0) ||
        (numero(a.reparto) - numero(b.reparto)) || (a.reparto < b.reparto ? -1 : 1));
    return us.map(u => u.reparto);
}

function textos(x, camino, malos) {
    if (typeof x === 'string') {
        if (/undefined|null|NaN/.test(x)) malos.push(camino + ' = ' + x);
    } else if (Array.isArray(x)) x.forEach((y, i) => textos(y, camino + '[' + i + ']', malos));
    else if (x && typeof x === 'object') for (const k of Object.keys(x)) textos(x[k], camino + '.' + k, malos);
    return malos;
}

function porReparto(r, rep) { return r.repartos.find(u => u.reparto === rep); }
function distM(a, b) {
    const rad = x => x * Math.PI / 180, dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(s));
}

// ───────────────────────── Pruebas puras ─────────────────────────

function pruebasPuras() {
    esperar(D && D.__version === 1, 'R14TorreDemo.__version = 1');
    igual(D.DURACION_SEG, 180, 'DURACION_SEG');
    esperar(typeof D.escenarioEn === 'function' && typeof D.crearFuente === 'function', 'expone escenarioEn y crearFuente');

    // Forma, en muchos segundos y con las dos flotas
    let erroresForma = [];
    for (const flota of [undefined, 25]) {
        for (let t = 0; t <= 180; t += 2.5) {
            erroresForma = erroresForma.concat(validar(D.escenarioEn(t, { flota }), 't=' + t + (flota ? ' flota=25' : '')));
        }
    }
    esperar(erroresForma.length === 0, 'forma de la respuesta (5.2) sin errores' + (erroresForma.length ? ':\n  ' + erroresForma.slice(0, 15).join('\n  ') : ''));

    // Mismo segundo = mismo JSON
    const a = JSON.stringify(D.escenarioEn(42.5)), b = JSON.stringify(D.escenarioEn(42.5));
    esperar(a === b, 'escenarioEn(42.5) dos veces da el mismo JSON');
    D.escenarioEn(100, { flota: 25 });
    esperar(JSON.stringify(D.escenarioEn(42.5)) === a, 'escenarioEn(42.5) da igual después de otras llamadas');

    // Hora base y día
    const r0 = D.escenarioEn(0);
    igual(r0.servidorAhora, '2031-03-12T13:05:20.000Z', 'servidorAhora en t=0');
    igual(D.escenarioEn(75).servidorAhora, '2031-03-12T13:06:35.000Z', 'servidorAhora en t=75');
    igual(r0.dia, '2031-03-12', 'dia');
    igual(r0.gps.intervaloSeg, 2, 'gps.intervaloSeg'); igual(r0.deposito.radioM, 300, 'deposito.radioM');
    igual(r0.reglas.radioParadaM, 150, 'reglas.radioParadaM'); igual(r0.reglas.saltoM, 300, 'reglas.saltoM');

    // ── 8.3: cada fila ──
    const filas = [
        // reparto, clave, chofer, estado, nivel, causa, hechas, total, faltan, frase de situación (empieza con), proxima, extra
        ['R3', 'u-demo-alfa', 'DEMO ALFA', 'en_viaje', 'excelente', 'ok', 4, 12, 8, 'En camino a JARDIN DEMO 5 · ', 'JARDIN DEMO 5'],
        ['R7', 'u-demo-bravo', 'DEMO BRAVO', 'en_viaje', 'buena', 'detenido', 3, 10, 7, 'En ESCUELA DEMO 16 hace 6 min', 'JARDIN DEMO 17'],
        ['R12', 'u-demo-charlie', 'DEMO CHARLIE', 'en_viaje', 'debil', 'impreciso', 2, 9, 7, 'En camino a ESCUELA DEMO 25 · ', 'ESCUELA DEMO 25'],
        ['R15', 'u-demo-delta', 'DEMO DELTA', 'en_viaje', 'sin_senal', 'cortado', 4, 10, 6, 'En camino a CENTRO DEMO 36', 'CENTRO DEMO 36'],
        ['R9', 'u-demo-eco', 'DEMO ECO', 'en_viaje', 'sin_senal', 'sin_gps', 3, 8, 5, 'En camino a CENTRO DEMO 45', 'CENTRO DEMO 45'],
        ['R5', 'u-demo-foxtrot', 'DEMO FOXTROT', 'en_viaje', 'buena', 'detenido', 3, 8, 5, 'Parece estar en JARDIN DEMO 53 (sin marcar)', 'JARDIN DEMO 53'],
        ['R18', 'u-demo-golf', 'DEMO GOLF', 'sin_iniciar', 'buena', 'detenido', 0, 11, 11, 'En el depósito', 'ESCUELA DEMO 58'],
        ['R22', 'u-demo-hotel', 'DEMO HOTEL', 'terminado', 'no_aplica', 'terminado', 6, 6, 0, 'Terminó a las 09:40', null],
        ['CDI', 'u-demo-india', 'DEMO INDIA', 'en_viaje', 'excelente', 'ok', 1, 5, 4, 'En camino a JARDIN DEMO 80 · ', 'JARDIN DEMO 80'],
        ['R14', 'u-demo-juliet', 'DEMO JULIET', 'en_viaje', 'sin_senal', 'sin_gps', 1, 7, 6, 'Sin ubicación hoy', 'ESCUELA DEMO 85']
    ];
    igual(r0.repartos.length, 10, 't=0: 10 repartos');
    for (const f of filas) {
        const u = porReparto(r0, f[0]);
        if (!u) { esperar(false, f[0] + ' existe'); continue; }
        const v = viajeActual(u);
        igual(u.clave, f[1], f[0] + ' clave');
        igual(u.chofer, f[2], f[0] + ' chofer');
        igual(u.estado, f[3], f[0] + ' estado');
        igual(u.senal.nivel, f[4], f[0] + ' señal nivel');
        igual(u.senal.causa, f[5], f[0] + ' señal causa');
        igual(v.conteo.hechas, f[6], f[0] + ' hechas');
        igual(v.conteo.total, f[7], f[0] + ' total');
        igual(v.conteo.faltan, f[8], f[0] + ' faltan');
        esperar(u.situacion.texto.indexOf(f[9]) === 0, f[0] + ' frase "' + f[9] + '…" (dio "' + u.situacion.texto + '")');
        igual(u.proxima ? u.proxima.nombre : null, f[10], f[0] + ' próxima');
        if (u.proxima) igual(u.proxima.paradaId, v.siguienteId, f[0] + ' próxima = siguienteId');
        esperar(/^DEMO /.test(u.chofer) && /^DEMO \d\d$/.test(u.vehiculo), f[0] + ' nombres inventados (chofer y patente DEMO)');
    }

    const R3 = porReparto(r0, 'R3'), R7 = porReparto(r0, 'R7'), R12 = porReparto(r0, 'R12'), R15 = porReparto(r0, 'R15');
    const R9 = porReparto(r0, 'R9'), R5 = porReparto(r0, 'R5'), R18 = porReparto(r0, 'R18'), R22 = porReparto(r0, 'R22');
    const CDI = porReparto(r0, 'CDI'), R14 = porReparto(r0, 'R14');

    // R3: andando a 30 km/h, excelente, ± 8 m, hace 2 s, frase completa con distancia y tiempo
    igual(R3.posicion.precisionM, 8, 'R3 precisión 8 m');
    igual(R3.posicion.edadSeg, 2, 'R3 último punto hace 2 s');
    igual(R3.posicion.velocidadKmh, 30, 'R3 a 30 km/h');
    igual(R3.movimiento.estado, 'en_movimiento', 'R3 en movimiento');
    esperar(/^En camino a JARDIN DEMO 5 · \d+ m · 1 min$/.test(R3.situacion.texto), 'R3 frase "En camino a JARDIN DEMO 5 · N m · 1 min" (dio "' + R3.situacion.texto + '")');
    esperar(R3.proxima.distanciaM > 50 && R3.proxima.distanciaM < 200, 'R3 a menos de 200 m de JARDIN DEMO 5');
    esperar(R3.posicion.rumbo !== null, 'R3 tiene rumbo (anda)');
    esperar(R3.rastro.length >= 5, 'R3 tiene rastro de puntitos');
    igual(R3.senal.detalle, 'Llega un punto cada 2 s · precisión 8 m', 'R3 detalle de señal');

    // R7: en una parada hace 6 min, buena ± 18 m, app conectada; la vuelta al depósito no cuenta
    const vR7 = viajeActual(R7);
    igual(R7.posicion.precisionM, 18, 'R7 precisión 18 m');
    igual(R7.celular.appConectada, true, 'R7 app conectada');
    igual(R7.situacion.codigo, 'en_parada', 'R7 situación en_parada');
    igual(R7.situacion.paradaId, vR7.actualId, 'R7 situación.paradaId = actualId');
    igual(R7.situacion.desde, vR7.paradas.find(p => p.id === vR7.actualId).llegada, 'R7 situación.desde = llegada (C6)');
    igual(vR7.paradas[3].nombre, 'ESCUELA DEMO 16', 'R7 parada 4 = ESCUELA DEMO 16');
    igual(vR7.paradas[3].estado, 'en_parada', 'R7 ESCUELA DEMO 16 en_parada');
    const depR7 = vR7.paradas[vR7.paradas.length - 1];
    esperar(depR7.esDeposito && vR7.paradas.length === 11 && vR7.conteo.total === 10, 'R7 tiene la vuelta al depósito al final, fuera del conteo');
    igual(R7.senal.detalle, 'Detenido hace 6 min · la app está conectada · precisión 18 m', 'R7 detalle de señal');
    esperar(vR7.conteo.noEntregadas === 0 && vR7.conteo.pospuestas === 0 && !vR7.paradas.some(p => p.marcadaLejos), 'R7 sin avisos');

    // R12: débil, ± 42 m, un punto cada 8 a 10 s, 12 km/h
    igual(R12.posicion.precisionM, 42, 'R12 precisión 42 m');
    igual(R12.posicion.velocidadKmh, 12, 'R12 a 12 km/h');
    esperar(R12.senal.ritmoSeg >= 8 && R12.senal.ritmoSeg <= 10, 'R12 un punto cada 8 a 10 s (dio ' + R12.senal.ritmoSeg + ')');

    // R15: sin señal hace 12 min, venía andando, app sin conexión
    igual(R15.senal.sinDatosSeg, 720, 'R15 sin datos hace 720 s');
    igual(R15.celular.appConectada, false, 'R15 app sin conexión');
    igual(R15.movimiento.venia, 'andando', 'R15 venía andando');
    igual(R15.senal.detalle, 'Venía andando y hace 12 min que no llega nada', 'R15 detalle');

    // R9: GPS apagado, último punto hace 25 min, marcó una parada hace 3 min, app conectada
    igual(R9.senal.sinDatosSeg, 1500, 'R9 último punto hace 25 min');
    igual(R9.celular.appConectada, true, 'R9 app conectada');
    const ultMarcaR9 = Math.max(...viajeActual(R9).paradas.filter(p => p.salida).map(p => Date.parse(p.salida)));
    igual(Date.parse(r0.servidorAhora) - ultMarcaR9, 180000, 'R9 marcó una parada hace 3 min');
    igual(R9.senal.detalle, 'Marcó una parada hace 3 min pero no manda ubicación desde hace 25 min: GPS apagado, permiso quitado o ahorro de batería', 'R9 detalle');

    // R5: quieto hace 4 min junto a JARDIN DEMO 53, buena ± 22 m
    igual(R5.posicion.precisionM, 22, 'R5 precisión 22 m');
    igual(R5.movimiento.estado, 'detenido', 'R5 detenido');
    igual(Date.parse(r0.servidorAhora) - Date.parse(R5.movimiento.desde), 240000, 'R5 quieto hace 4 min');
    igual(R5.situacion.desde, R5.movimiento.desde, 'R5 situación.desde = movimiento.desde (C6)');
    const vR5 = viajeActual(R5);
    const p53 = vR5.paradas.find(p => p.nombre === 'JARDIN DEMO 53');
    esperar(distM(R5.posicion, p53) < 150, 'R5 a menos de 150 m de JARDIN DEMO 53');
    igual(R5.situacion.paradaId, p53.id, 'R5 situación.paradaId = JARDIN DEMO 53');

    // R18: sin salir, en el depósito, app conectada, "Detenido hace 52 min"
    igual(R18.situacion.codigo, 'en_deposito', 'R18 en el depósito');
    igual(R18.celular.appConectada, true, 'R18 app conectada');
    igual(R18.senal.detalle, 'Detenido hace 52 min · la app está conectada', 'R18 detalle');
    igual(viajeActual(R18).estado, 'sin_iniciar', 'R18 viaje sin iniciar');

    // R22: terminó a las 09:40
    igual(R22.senal.detalle, 'Terminó a las 09:40', 'R22 detalle');
    igual(R22.situacion.texto, 'Terminó a las 09:40', 'R22 frase');
    igual(viajeActual(R22).fin, '2031-03-12T12:40:00.000Z', 'R22 fin 09:40 de Buenos Aires');

    // CDI: dos viajes
    igual(CDI.viajes.length, 2, 'CDI tiene dos viajes');
    const [c1, c2] = CDI.viajes;
    igual(c1.reparto, 'R20', 'CDI viaje 1 es "R20"'); igual(c1.estado, 'terminado', 'CDI viaje 1 terminado');
    igual(c1.inicio, '2031-03-12T10:10:00.000Z', 'CDI viaje 1 empezó 07:10'); igual(c1.fin, '2031-03-12T12:15:00.000Z', 'CDI viaje 1 terminó 09:15');
    igual(c1.conteo.hechas + '/' + c1.conteo.total, '4/4', 'CDI viaje 1 4 de 4');
    igual(c2.reparto, 'CDI', 'CDI viaje 2 es "CDI"'); igual(c2.estado, 'en_curso', 'CDI viaje 2 en curso');
    igual(c2.sinFichar, true, 'CDI viaje 2 sin fichar'); igual(c2.inicio, null, 'CDI viaje 2 sin inicio');
    igual(CDI.viajeActual, c2.routeId, 'CDI viaje actual = el 2');
    igual(CDI.posicion.precisionM, 6, 'CDI precisión 6 m'); igual(CDI.posicion.velocidadKmh, 25, 'CDI a 25 km/h');

    // R14: sin posición, marcó hace 40 min
    igual(R14.posicion, null, 'R14 sin posición');
    igual(R14.rastro.length, 0, 'R14 sin rastro');
    igual(R14.senal.detalle, 'Marcó una parada hace 40 min pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería', 'R14 detalle');

    // Celular sin viaje y viaje sin celular
    igual(r0.celularesSinViaje.length, 1, 'un celular sin viaje');
    const s31 = r0.celularesSinViaje[0];
    igual(s31.clave, 'd-demo-31', 'celular sin viaje d-demo-31'); igual(s31.etiqueta, 'Reparto 31', 'etiqueta "Reparto 31"');
    igual(s31.situacion.codigo, 'en_deposito', '"Reparto 31" en el depósito');
    igual(r0.viajesSinCelular.length, 1, 'un viaje sin celular');
    const vsc = r0.viajesSinCelular[0];
    esperar(vsc.reparto === 'LIBRE' && vsc.chofer === 'DEMO KILO' && vsc.motivo === 'manual', 'viaje sin celular LIBRE · DEMO KILO · manual');

    // ── Las paradas de R5, una por una ──
    igual(vR5.reordenado, true, 'R5 reordenado');
    igual(JSON.stringify(vR5.conteo), JSON.stringify({ total: 8, entregadas: 2, noEntregadas: 1, pospuestas: 1, enParada: 0, hechas: 3, faltan: 5, sinUbicar: 1 }), 'R5 conteo');
    const esperadas = [
        [1, 'JARDIN DEMO 50', 'entregada', '08:52', '08:59', null, false],
        [2, 'CENTRO DEMO 51', 'no_entregada', '09:10', null, 'Local cerrado', false],
        [3, 'ESCUELA DEMO 52', 'entregada', '09:31', '09:40', null, true],
        [4, 'JARDIN DEMO 53', 'pendiente', null, null, null, false],
        [5, 'CENTRO DEMO 54', 'pendiente', null, null, null, false],
        [6, 'ESCUELA DEMO 55', 'pendiente', null, null, null, false],
        [7, 'JARDIN DEMO 56', 'pendiente', null, null, null, false],
        [8, 'CENTRO DEMO 57', 'pospuesta', null, null, 'No había nadie', false]
    ];
    const horaBA = iso => { const d = new Date(Date.parse(iso) - 3 * 3600000); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
    igual(vR5.paradas.length, 8, 'R5 tiene 8 paradas');
    esperadas.forEach((e, i) => {
        const p = vR5.paradas[i];
        igual(p.orden, e[0], 'R5 parada ' + e[0] + ' orden');
        igual(p.nombre, e[1], 'R5 parada ' + e[0] + ' nombre');
        igual(p.estado, e[2], 'R5 parada ' + e[0] + ' estado');
        if (e[3]) igual(horaBA(p.llegada), e[3], 'R5 parada ' + e[0] + ' llegada');
        if (e[4]) igual(horaBA(p.salida), e[4], 'R5 parada ' + e[0] + ' salida');
        igual(p.motivo, e[5], 'R5 parada ' + e[0] + ' motivo');
        igual(p.marcadaLejos, e[6], 'R5 parada ' + e[0] + ' marcadaLejos');
    });
    igual(vR5.paradas[2].marcadaAM, 408, 'R5 parada 3 marcó a 408 m');
    igual(vR5.paradas[7].intentos, 1, 'R5 parada 8 un intento');
    esperar(vR5.paradas[4].lat === null && vR5.paradas[4].lng === null, 'R5 parada 5 sin ubicación');
    igual(vR5.paradas[5].ordenPlan, 7, 'R5 parada 6 antes era la 7.ª');
    igual(vR5.paradas[6].ordenPlan, 6, 'R5 parada 7 antes era la 6.ª');
    igual(vR5.siguienteId, vR5.paradas[3].id, 'R5 la que sigue es la 4');
    igual(vR5.actualId, null, 'R5 sin parada actual');
    igual(vR5.paradas.filter(p => p.lat !== null).length, 7, 'R5: 7 paradas con alfiler (la 5 no tiene ubicación)');

    // ── Lo que tiene que dar la pantalla en el segundo 0 ──
    const c0 = contadores(r0);
    igual([c0.todos, c0.enViaje, c0.conAviso, c0.sinSenal, c0.sinSalir, c0.terminaron].join('/'), '10/8/5/3/1/1', 't=0 contadores');
    igual(c0.hechas + ' de ' + c0.total, '31 de 90', 't=0 paradas');
    igual(JSON.stringify(r0.resumen.senal), JSON.stringify({ excelente: 2, buena: 3, debil: 1, sin_senal: 3, no_aplica: 1 }), 't=0 resumen.senal');
    const conAviso = r0.repartos.filter(u => tonosDe(Object.assign({ _ahora: r0.servidorAhora }, u)).length).map(u => u.reparto).sort();
    igual(conAviso.join(','), ['R14', 'R9', 'R15', 'R5', 'R12'].sort().join(','), 't=0 con aviso');
    igual(ordenAtencion(r0).join(','), 'R14,R9,R15,R5,R12,R3,R7,CDI,R18', 't=0 orden "Atención primero"');
    const enDep = r0.repartos.filter(u => u.situacion.codigo === 'en_deposito').map(u => u.reparto)
        .concat(r0.celularesSinViaje.filter(s => s.situacion.codigo === 'en_deposito').map(s => s.etiqueta));
    igual(enDep.join(','), 'R18,Reparto 31', 't=0 en el depósito: R18 y "Reparto 31"');
    const sueltos = r0.repartos.filter(u => u.posicion && u.estado !== 'terminado' && u.situacion.codigo !== 'en_deposito').map(u => u.reparto).sort();
    igual(sueltos.join(','), ['R3', 'R7', 'R12', 'R15', 'R9', 'R5', 'CDI'].sort().join(','), 't=0 alfileres de celular sueltos (7)');

    // ── Tabla de 8.5 ──
    const tabla = [[0, '10/8/5/3/1/1', '31 de 90'], [30, '10/8/5/3/1/1', '32 de 90'], [75, '10/8/4/2/1/1', '33 de 90'],
        [130, '10/9/4/2/0/1', '34 de 90'], [175, '10/9/5/2/0/1', '34 de 90']];
    for (const [t, cont, par] of tabla) {
        const r = D.escenarioEn(t), c = contadores(r);
        igual([c.todos, c.enViaje, c.conAviso, c.sinSenal, c.sinSalir, c.terminaron].join('/'), cont, 't=' + t + ' contadores');
        igual(c.hechas + ' de ' + c.total, par, 't=' + t + ' paradas');
        igual(r.resumen.paradas.hechas + ' de ' + r.resumen.paradas.total, par, 't=' + t + ' resumen.paradas');
        igual(r.resumen.repartos + '/' + r.resumen.enViaje + '/' + r.resumen.sinIniciar + '/' + r.resumen.terminados,
            cont.split('/')[0] + '/' + cont.split('/')[1] + '/' + cont.split('/')[4] + '/' + cont.split('/')[5], 't=' + t + ' resumen');
    }

    // ── El guion, momento por momento ──
    let r = D.escenarioEn(12);
    igual(porReparto(r, 'R3').situacion.texto, 'En JARDIN DEMO 5 recién', 't=12 R3 llegó');
    r = D.escenarioEn(11.9);
    esperar(porReparto(r, 'R3').situacion.codigo === 'en_camino', 't=11,9 R3 todavía en camino');
    r = D.escenarioEn(20);
    igual(viajeActual(porReparto(r, 'R3')).conteo.hechas, 5, 't=20 R3 5 de 12');
    igual(viajeActual(porReparto(r, 'R3')).paradas[4].estado, 'entregada', 't=20 JARDIN DEMO 5 entregada');
    esperar(porReparto(D.escenarioEn(25), 'R3').situacion.texto.indexOf('En camino a CENTRO DEMO 6') === 0, 't=25 R3 hacia CENTRO DEMO 6');
    r = D.escenarioEn(45);
    igual(viajeActual(porReparto(r, 'R7')).conteo.hechas, 4, 't=45 R7 4 de 10');
    esperar(porReparto(D.escenarioEn(60), 'R7').situacion.texto.indexOf('En camino a JARDIN DEMO 17') === 0, 't=60 R7 hacia JARDIN DEMO 17');
    igual(porReparto(D.escenarioEn(60), 'R7').movimiento.estado, 'en_movimiento', 't=60 R7 se mueve');
    // R15 a los 70 s: vuelve, excelente, 900 m más adelante
    const a69 = porReparto(D.escenarioEn(69.9), 'R15'), a70 = porReparto(D.escenarioEn(70), 'R15');
    igual(a69.senal.nivel, 'sin_senal', 't=69,9 R15 sin señal');
    igual(a70.senal.nivel, 'excelente', 't=70 R15 excelente');
    igual(a70.celular.appConectada, true, 't=70 R15 app conectada');
    const salto = distM(a69.posicion, a70.posicion);
    esperar(salto > 850 && salto < 950, 't=70 R15 salta unos 900 m (dio ' + Math.round(salto) + ')');
    // R9 a los 100 s: entrega sin moverse
    const e99 = porReparto(D.escenarioEn(99.9), 'R9'), e100 = porReparto(D.escenarioEn(100), 'R9');
    igual(viajeActual(e100).conteo.hechas, 4, 't=100 R9 4 de 8');
    igual(viajeActual(e100).paradas[3].nombre + ' ' + viajeActual(e100).paradas[3].estado, 'CENTRO DEMO 45 entregada', 't=100 R9 entregó CENTRO DEMO 45');
    esperar(e99.posicion.lat === e100.posicion.lat && e99.posicion.lng === e100.posicion.lng, 't=100 R9 no se mueve en el mapa');
    igual(e100.senal.causa, 'sin_gps', 't=100 R9 sigue GPS apagado');
    // R18 a los 120 s: sale
    const g119 = porReparto(D.escenarioEn(119.9), 'R18'), g120 = porReparto(D.escenarioEn(120), 'R18');
    igual(g119.estado, 'sin_iniciar', 't=119,9 R18 sin salir');
    igual(g120.estado, 'en_viaje', 't=120 R18 en viaje');
    esperar(g120.senal.nivel !== 'debil' && g120.senal.nivel !== 'sin_senal', 't=120 R18 sin aviso de señal al salir (dio ' + g120.senal.nivel + ')');
    igual(viajeActual(g120).inicio, '2031-03-12T13:07:20.000Z', 't=120 R18 inicio');
    r = D.escenarioEn(130);
    igual(r.repartos.filter(u => u.situacion.codigo === 'en_deposito').length + r.celularesSinViaje.filter(s => s.situacion.codigo === 'en_deposito').length, 1, 't=130 depósito 1');
    // R15 a los 150 s deja de mandar; débil desde el 171
    igual(porReparto(D.escenarioEn(170), 'R15').senal.nivel, 'excelente', 't=170 R15 todavía excelente');
    const d171 = porReparto(D.escenarioEn(171), 'R15');
    igual(d171.senal.nivel, 'debil', 't=171 R15 débil');
    igual(d171.senal.detalle, 'Hace 21 s que no llega un punto', 't=171 R15 detalle');

    // ── Nadie marca una parada fuera del guion (0 a 180) ──
    const momentos = D.GUION.filter(e => e.tipo === 'parada').map(e => e.t);
    let antes = null, fuera = [];
    const llegadas = [];
    for (let t = 0; t <= 180; t += 0.5) {
        const rr = D.escenarioEn(t, { flota: 25 }), m = {};
        for (const u of rr.repartos) for (const v of u.viajes) for (const p of v.paradas) m[p.id] = p.estado + '|' + p.llegada + '|' + p.salida;
        if (antes) for (const id of Object.keys(m)) {
            if (m[id] !== antes.m[id] && !momentos.some(x => x > antes.t && x <= t)) fuera.push('t=' + t + ' parada ' + id);
        }
        for (const u of rr.repartos) {
            if (u.situacion.codigo === 'en_parada' && !(u.reparto === 'R3' && t >= 12 && t < 20) && !(u.reparto === 'R7' && t < 45)) llegadas.push('t=' + t + ' ' + u.reparto + ' en_parada');
            if (u.situacion.codigo === 'en_parada_sin_marcar' && u.reparto !== 'R5') llegadas.push('t=' + t + ' ' + u.reparto + ' parece en parada');
            if (u.proxima && u.proxima.distanciaM !== null && u.proxima.distanciaM < 150 && u.reparto !== 'R5' && !(u.reparto === 'R3' && t < 12)) llegadas.push('t=' + t + ' ' + u.reparto + ' a ' + u.proxima.distanciaM + ' m de la próxima');
        }
        antes = { t, m };
    }
    esperar(fuera.length === 0, 'ninguna parada cambia fuera del guion' + (fuera.length ? ': ' + fuera.slice(0, 5).join(', ') : ''));
    esperar(llegadas.length === 0, 'nadie llega a otra parada fuera del guion' + (llegadas.length ? ': ' + llegadas.slice(0, 5).join(', ') : ''));

    // ── Ningún texto con "undefined", "null" ni "NaN" ──
    let malos = [];
    for (const flota of [undefined, 25]) for (let t = 0; t <= 180; t += 5) malos = textos(D.escenarioEn(t, { flota }), 't=' + t, malos);
    esperar(malos.length === 0, 'ningún texto con undefined/null/NaN' + (malos.length ? ': ' + malos.slice(0, 5).join(' | ') : ''));

    // ── 8.4: con flota=25 ──
    const f0 = D.escenarioEn(0, { flota: 25 }), cf = contadores(f0);
    igual([cf.todos, cf.enViaje, cf.conAviso, cf.sinSenal, cf.sinSalir, cf.terminaron].join('/'), '25/23/5/3/1/1', 'flota=25 contadores');
    igual(cf.hechas + ' de ' + cf.total, '166 de 450', 'flota=25 paradas');
    igual(f0.resumen.paradas.hechas + ' de ' + f0.resumen.paradas.total, '166 de 450', 'flota=25 resumen.paradas');
    const extras = f0.repartos.filter(u => /^DEMO EXTRA /.test(u.chofer));
    igual(extras.map(u => u.reparto).join(','), 'R1,R2,R4,R6,R8,R10,R11,R13,R16,R17,R19,R21,R23,R24,R25', 'flota=25: los 15 de más');
    esperar(extras.every(u => u.senal.nivel === 'excelente' && u.estado === 'en_viaje'), 'flota=25: los de más andan con señal excelente');
    esperar(extras.every(u => { const v = viajeActual(u); return v.conteo.total === 24 && v.conteo.hechas === (numero(u.reparto) % 10) + 5; }), 'flota=25: 24 paradas, hechas = (número % 10) + 5');
    esperar(extras.every(u => u.situacion.codigo !== 'en_deposito'), 'flota=25: ninguno de más en el depósito');
    igual(f0.repartos.map(u => u.reparto).join(','), 'R1,R2,R3,R4,R5,R6,R7,R8,R9,R10,R11,R12,R13,R14,R15,R16,R17,R18,R19,R21,R22,R23,R24,R25,CDI', 'flota=25: orden por número');
    const ids = new Set();
    let repetidos = 0;
    for (const u of f0.repartos) for (const v of u.viajes) for (const p of v.paradas) { if (ids.has(p.id)) repetidos++; ids.add(p.id); }
    igual(repetidos, 0, 'ids de parada únicos');
}

// ───────────────────────── Ronda 1: salud, frescura, alertas y calidad ─────────────────────────

function pruebasSalud() {
    // sin pedirla, la respuesta es la de siempre (sirve de servidor viejo)
    esperar(!('frescura' in D.escenarioEn(0)) && !('salud' in D.escenarioEn(0).repartos[0]), 'sin { salud } no trae nada nuevo');
    let errores = [], malos = [];
    const vistos = new Set(), causas = new Set();
    for (const flota of [undefined, 25]) for (let t = 0; t <= 180; t += 5) {
        const r = D.escenarioEn(t, { flota, salud: true });
        errores = errores.concat(validar(r, 'salud t=' + t, true));
        malos = textos([r, D.alertasEn(t, { flota })], 't=' + t, malos);
        const viaje = r.repartos.filter(u => u.estado === 'en_viaje');
        viaje.forEach(u => { vistos.add(u.salud.texto.replace(/ (hace )?\d.*$/, '')); causas.add(u.salud.causa); });
        if (r.frescura.al_dia + r.frescura.atrasado + r.frescura.sin_datos !== viaje.length) errores.push('t=' + t + ': frescura no suma los repartos en viaje');
        if (r.frescura.pctAlDia !== Math.round(100 * r.frescura.al_dia / viaje.length)) errores.push('t=' + t + ': pctAlDia');
    }
    esperar(errores.length === 0, 'salud: forma del contrato' + (errores.length ? ':\n  ' + errores.slice(0, 10).join('\n  ') : ''));
    esperar(malos.length === 0, 'salud: ningún texto con undefined/null/NaN ' + malos.slice(0, 5).join(' | '));
    igual(Array.from(vistos).sort().join(' / '), 'Al día / Atrasado / Detenido · al día / Sin datos / Sin datos hoy', 'salud: están los cuatro estados');
    igual(causas.size, 7, 'salud: están las siete causas');

    const r0 = D.escenarioEn(0, { salud: true }), s = rep => porReparto(r0, rep).salud;
    igual(s('R26').texto, 'Detenido · al día', 'R26 estacionado con el celular vivo');
    igual(s('R27').frescura, 'atrasado', 'R27 atrasado');
    igual(s('R28').causa, 'gps_cortado', 'R28 vivo, con el GPS cortado');
    igual(s('R15').causa + ' ' + s('R15').texto, 'no_responde Sin datos hace 12 min', 'R15 no responde');
    igual(s('R9').causa, 'ubicacion_apagada', 'R9 ubicación apagada');
    igual(s('R14').causa, 'sin_permiso', 'R14 sin permiso');
    igual(s('R12').causa + ' ' + s('R12').frescura, 'sin_permiso_siempre al_dia', 'R12 aviso preventivo con datos al día');
    igual(s('CDI').causa, 'sin_informar', 'CDI app vieja');
    igual(porReparto(D.escenarioEn(75, { salud: true }), 'R15').salud.frescura, 'al_dia', 't=75 R15 volvió');

    // los textos son los del contrato, letra por letra
    const fs = require('fs'), path = require('path');
    const contrato = fs.readFileSync(path.join(__dirname, '../src/contratosTorre.ts'), 'utf8');
    const desde = contrato.indexOf('export function diagnosticoCelular'), cuerpo = contrato.slice(desde, contrato.indexOf('/** Lo que la Torre muestra', desde));
    const demo = D.diagnosticoCelular.toString(), frases = cuerpo.match(/'[^'\n]{12,}'/g) || [];
    esperar(frases.length >= 12 && frases.every(f => demo.indexOf(f) >= 0), 'diagnosticoCelular: mismos textos que el contrato (' + frases.length + ')');

    const A = D.alertasEn(0).alertas;
    igual(A.map(a => a.reparto + ' ' + a.prioridad).join(', '), 'R14 alta, R9 alta, R15 alta, R28 alta, R29 baja', 'alertas: alta primero y la más vieja primero');
    esperar(A.every(a => a.titulo && a.detalle && a.accion && a.id === a.tipo + ':' + a.driverId), 'alertas: todas con título, causa y qué hacer');
    const Q = D.calidadEn(0);
    igual(Q.celulares.length, r0.repartos.length, 'calidad: una fila por celular');
    esperar(Q.celulares.every((c, i) => !i || c.ult7.pctConGps >= Q.celulares[i - 1].ult7.pctConGps), 'calidad: los peores primero');
    esperar(Q.celulares.every(c => c.dias.length === 7 && c.hoy === c.dias[0]), 'calidad: 7 días, el primero es hoy');
}

/** La cuenta que hace la pantalla con esos datos (funciones puras del núcleo). */
function pruebasNucleo() {
    require('../public/js/r14-torre.js');
    const P = globalThis.R14Torre.puras;
    igual([null, 0, 120, 121, 300, 301].map(P.frescuraDe).join(), 'sin_datos,al_dia,al_dia,atrasado,atrasado,sin_datos', 'escala de frescura');
    const r = D.escenarioEn(0, { salud: true });
    const ver = (rep, seg, cambios) => {
        const u = Object.assign({}, porReparto(r, rep), cambios), md = u.situacion.desde ? (Date.parse(r.servidorAhora) - Date.parse(u.situacion.desde)) / 60000 : 0;
        u._fr = P.saludVisible(u, seg === undefined ? u.salud.datoHaceSeg : seg, md);
        return { f: u._fr, ev: P.estadoVisible(u, null, md), av: P.avisosDe(u, md), u };
    };
    igual(ver('R26').ev.texto, 'Detenido · al día (6 min)', 'R26 en la lista');
    igual(ver('R26').ev.tono, 'neutro', 'R26 sin color');
    const callado = (seg, nivel) => {
        const b = porReparto(r, 'R26');
        return ver('R26', seg, { salud: Object.assign({}, b.salud, { late: false, latidoHaceSeg: null }), senal: Object.assign({}, b.senal, { nivel }) });
    };
    igual(callado(420, 'buena').f.frescura + ' ' + callado(420, 'buena').ev.tono, 'al_dia neutro', 'parado y sin latido 7 min: al día, sin rojo');
    igual(callado(1200, 'debil').f.frescura, 'atrasado', 'parado y sin latido 20 min con señal débil: atrasado');
    igual(callado(3000, 'sin_senal').f.frescura, 'sin_datos', 'sin latido y sin señal: sin datos');
    igual(ver('R26', 420).f.frescura, 'sin_datos', 'el que late y calló 7 min: sin datos');
    igual(ver('R3', 400).ev.texto, 'Sin datos hace 6 min', 'la edad corre sola entre dos respuestas');
    igual(ver('R3', 400).f.causa, 'no_responde', '… y la causa acompaña');
    igual(ver('R15', 3, { _puntoNuevo: true }).f.texto + ver('R15', 3, { _puntoNuevo: true }).f.detalle, 'Al día', 'un punto nuevo borra «no responde»');
    esperar(/^Atrasado 2 min/.test(ver('R27').ev.texto) && ver('R27').ev.tono === 'aviso', 'R27 en ámbar');
    esperar(/^GPS cortado/.test(ver('R28').ev.texto) && ver('R28').ev.tono === 'aviso', 'R28: vivo pero sin GPS, en ámbar');
    esperar(ver('R12').f.detalle && ver('R12').f.accion && ver('R12').ev.tono !== 'mal', 'R12: aviso preventivo en la ficha');
    igual(ver('CDI').f.detalle, '', 'CDI: app vieja al día no molesta');
    igual(ver('R26').f.detalle, '', 'R26: todo bien, sin recuadro');
    igual(P.saludVisible(porReparto(D.escenarioEn(0), 'R3'), 3, 0), null, 'servidor viejo: vale lo de siempre');
    igual(P.ordenarAlertas([{ id: 'a', prioridad: 'baja', desde: '2031-01-01T00:00:00Z' }, { id: 'b', prioridad: 'alta', desde: '2031-01-02T00:00:00Z' }, { id: 'c', prioridad: 'alta', desde: '2031-01-01T00:00:00Z' }]).map(a => a.id).join(), 'c,b,a', 'orden de las alertas');
}

// ───────────────────────── La fuente (tiempo real) ─────────────────────────

function contador() {
    const c = { alDatos: [], alPosicion: [], alApp: [], alParada: [], alConexion: [], total: 0 };
    const cb = {};
    for (const k of ['alDatos', 'alPosicion', 'alApp', 'alParada', 'alConexion']) cb[k] = x => { c[k].push(x); c.total++; };
    return { c, cb };
}

async function pruebasFuente() {
    // En pausa: el reloj no corre; datos al iniciar y al pedirYa
    const f1 = D.crearFuente({ pausa: true });
    igual(f1.nombre, 'demo', 'fuente.nombre = demo');
    esperar(typeof f1.reloj === 'function' && f1.demo && typeof f1.demo.estado === 'function', 'fuente con reloj y mandos');
    const k1 = contador();
    f1.iniciar(k1.cb);
    const r1 = f1.reloj();
    igual(r1, D.BASE_MS, 'en pausa en t=0, reloj = hora base');
    await dormir(320);
    igual(f1.reloj(), r1, 'en pausa reloj() no avanza');
    igual(k1.c.alConexion[0], 'ok', 'alConexion("ok") al iniciar');
    igual(k1.c.alDatos.length, 1, 'una respuesta al iniciar');
    igual(k1.c.alPosicion.length, 0, 'en pausa no manda posiciones');
    const est = f1.demo.estado();
    esperar(est.t === 0 && est.velocidad === 1 && est.enPausa === true && est.hora === '10:05:20', 'estado() en pausa: ' + JSON.stringify(est));
    f1.pedirYa(10); f1.pedirYa(10); f1.pedirYa(10);
    await dormir(80);
    igual(k1.c.alDatos.length, 2, 'pedirYa junta los pedidos de la espera (1 respuesta)');
    f1.demo.ir(75);
    igual(k1.c.alDatos.length, 3, 'ir(75) entrega la respuesta');
    igual(k1.c.alDatos[2].servidorAhora, '2031-03-12T13:06:35.000Z', 'ir(75) servidorAhora');
    igual(f1.demo.estado().hora, '10:06:35', 'ir(75) hora simulada');
    f1.demo.reiniciar();
    igual(k1.c.alDatos[3].servidorAhora, '2031-03-12T13:05:20.000Z', 'reiniciar vuelve a t=0');
    f1.detener();

    // Arranque en t=N, velocidad y flota
    const f2 = D.crearFuente({ t: 75, pausa: true, flota: 25, velocidad: 5 });
    const k2 = contador();
    f2.iniciar(k2.cb);
    await dormir(30);
    igual(k2.c.alDatos[0] && k2.c.alDatos[0].servidorAhora, '2031-03-12T13:06:35.000Z', 't=75 al iniciar');
    igual(k2.c.alDatos[0] && k2.c.alDatos[0].repartos.length, 25, 'flota=25 en la fuente');
    igual(f2.demo.estado().velocidad, 5, 'velocidad inicial 5');
    f2.detener();

    // A ×20: entrega las marcas del guion, el aviso de la app y las posiciones
    const f3 = D.crearFuente({ velocidad: 20 });
    const k3 = contador();
    f3.iniciar(k3.cb);
    await dormir(5800);                       // 5,8 s reales = 116 s simulados
    const marcas = k3.c.alParada.map(s => s.id + ' ' + s.status).join(', ');
    igual(marcas, '50005 ARRIVED, 50005 COMPLETED, 50016 COMPLETED, 50045 COMPLETED', 'a ×20 entrega los alParada del guion');
    esperar(k3.c.alParada.every(s => s.routeId && 'actualArrival' in s && 'actualDeparture' in s && 'reasonCode' in s), 'alParada con id, routeId, status, actualArrival, actualDeparture y reasonCode');
    igual(k3.c.alApp.map(a => a.driverId + ' ' + a.conectada).join(','), 'demo-delta true', 'a ×20 entrega el alApp de R15');
    esperar(k3.c.alPosicion.length > 20, 'a ×20 manda posiciones (' + k3.c.alPosicion.length + ')');
    esperar(k3.c.alPosicion.every(p => p.mostrable === true && typeof p.edadSeg === 'number' && p.deviceId), 'avisos de posición con la forma de AvisoPosicion');
    const porClave = {};
    let retrocede = 0;
    for (const p of k3.c.alPosicion) { const h = Date.parse(p.hora); if (porClave[p.driverId] != null && h <= porClave[p.driverId]) retrocede++; porClave[p.driverId] = h; }
    igual(retrocede, 0, 'nunca manda un punto más viejo que el anterior del mismo celular');
    esperar(!k3.c.alPosicion.some(p => p.driverId === 'demo-juliet' || p.driverId === 'demo-hotel'), 'no manda posiciones de quien no anda');
    esperar(k3.c.alDatos.length >= 2, 'manda la respuesta completa cada 5 s');
    f3.demo.pausar(true);
    const tp = f3.reloj();
    await dormir(300);
    igual(f3.reloj(), tp, 'pausar(true) frena el reloj');
    f3.demo.pausar(false);
    await dormir(100);
    esperar(f3.reloj() > tp, 'pausar(false) lo vuelve a andar');
    f3.detener();
    const antes = k3.c.total;
    await dormir(300);
    igual(k3.c.total - antes, 0, 'después de detener() no llama a nada más');

    // La vuelta: a los 180 s vuelve a 0 y servidorAhora retrocede
    const f4 = D.crearFuente({ t: 176, velocidad: 20 });
    const k4 = contador();
    f4.iniciar(k4.cb);
    await dormir(900);
    const horas = k4.c.alDatos.map(r => Date.parse(r.servidorAhora));
    esperar(horas.length >= 2 && horas[horas.length - 1] < horas[0], 'a los 180 s vuelve a empezar (servidorAhora retrocede)');
    f4.detener();
    const antes4 = k4.c.total;
    await dormir(300);
    igual(k4.c.total - antes4, 0, 'después de detener() no llama a nada más (2)');
}

(async () => {
    try {
        pruebasPuras();
        pruebasSalud();
        pruebasNucleo();
        await pruebasFuente();
    } catch (e) {
        fallas++;
        console.log('FALLA: excepción ' + (e && e.stack || e));
    }
    console.log(oks + ' OK, ' + fallas + ' FALLA');
    if (fallas) { console.log('HAY FALLAS'); process.exit(1); }
    console.log('TODO OK');
})();
