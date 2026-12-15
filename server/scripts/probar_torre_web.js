/**
 * Prueba el nucleo de la Torre de Control 3D (server/public/js/r14-torre.js).
 * Node puro, sin dependencias, sin base, sin red.
 *
 *   node server/scripts/probar_torre_web.js        -> termina en "TODO OK"
 *
 * 1. Las funciones puras (R14Torre.puras).
 * 2. El nucleo andando con un document de mentira, una fuente de mentira y un
 *    panel y un mapa de mentira: contadores, orden, eventos, teclado, cerrar,
 *    destruir (relojes y escuchas en cero).
 * 3. Si ya existe server/public/js/r14-torre-demo.js (paquete E): los numeros de
 *    las secciones 8.3, 8.4 y 8.5 del plan pasando su escenario por el nucleo.
 *    Si no existe, avisa y sigue.
 */
'use strict';

const path = require('path');
const fs = require('fs');

let todo = true;
const esperar = (que, ok, detalle) => {
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Si queda un reloj vivo, el proceso no termina: esto lo delata.
const guardia = setTimeout(() => { console.log('\nMAL: quedó un reloj vivo (el proceso no terminó solo)'); process.exit(1); }, 30000);
if (guardia.unref) guardia.unref();

require(path.join(__dirname, '../public/js/r14-torre.js'));
const R = globalThis.R14Torre;
const P = R && R.puras;
if (!P) { console.log('MAL: no se cargó R14Torre.puras'); process.exit(1); }

// ─────────────────────────────── El escenario chico (8.3) ───────────────────────────────

const BASE = Date.parse('2031-03-12T13:05:20.000Z');           // 10:05:20 de Buenos Aires
const iso = (segAntes, desde) => new Date((desde == null ? BASE : desde) - segAntes * 1000).toISOString();
const NOMBRE = g => (g % 3 === 1 ? 'ESCUELA DEMO ' : g % 3 === 2 ? 'JARDIN DEMO ' : 'CENTRO DEMO ') + g;

function conteoDe(paradas) {
    const c = { total: 0, entregadas: 0, noEntregadas: 0, pospuestas: 0, enParada: 0, hechas: 0, faltan: 0, sinUbicar: 0 };
    for (const p of paradas) {
        if (p.esDeposito) continue;
        c.total++;
        if (p.estado === 'entregada') c.entregadas++;
        if (p.estado === 'no_entregada') c.noEntregadas++;
        if (p.estado === 'pospuesta') c.pospuestas++;
        if (p.estado === 'en_parada') c.enParada++;
        if (p.lat == null) c.sinUbicar++;
    }
    c.hechas = c.entregadas + c.noEntregadas;
    c.faltan = c.total - c.hechas;
    return c;
}

/** estados: lista de estados por parada, en orden. */
function viaje(routeId, reparto, g0, estados, extra) {
    const paradas = estados.map((e, i) => ({
        id: routeId * 100 + i + 1, orden: i + 1, ordenPlan: i + 1, nombre: NOMBRE(g0 + i), direccion: 'Calle Demo ' + (g0 + i),
        lat: -34.83 - i * 0.004, lng: -58.40 + (routeId % 10) * 0.004, estado: e,
        llegada: (e === 'entregada' || e === 'no_entregada' || e === 'en_parada') ? iso(3600 - i * 300) : null,
        salida: (e === 'entregada' || e === 'no_entregada') ? iso(3400 - i * 300) : null,
        esDeposito: false, ruta: reparto, marcadaAM: null, marcadaLejos: false, intentos: 0, motivo: null,
    }));
    const v = Object.assign({
        routeId, tripId: routeId + 1000, reparto, unidad: 'SAE DEMO', vuelta: null, rutas: [reparto],
        estado: 'en_curso', sinFichar: false, reordenado: false, inicio: iso(4 * 3600), fin: null, paradas,
    }, extra || {});
    if (v.deposito) {
        v.paradas.push({ id: routeId * 100 + 99, orden: v.paradas.length + 1, ordenPlan: v.paradas.length + 1, nombre: 'Depósito', direccion: null,
            lat: -34.8353338, lng: -58.4233261, estado: 'pendiente', llegada: null, salida: null, esDeposito: true, ruta: reparto,
            marcadaAM: null, marcadaLejos: false, intentos: 0, motivo: null });
        delete v.deposito;
    }
    if (v.ajustar) { v.ajustar(v.paradas); delete v.ajustar; }
    v.conteo = conteoDe(v.paradas);
    const act = v.paradas.find(p => p.estado === 'en_parada');
    const sig = v.paradas.find(p => p.estado === 'pendiente' && !p.esDeposito);
    v.actualId = act ? act.id : null;
    v.siguienteId = sig ? sig.id : null;
    return v;
}
const rep = (n, e) => Array.from({ length: n }, () => e);

function senal(nivel, causa, sinDatosSeg, extra) {
    return Object.assign({
        nivel, causa, texto: { excelente: 'Excelente', buena: 'Buena', debil: 'Débil', sin_senal: 'Sin señal', no_aplica: '—' }[nivel],
        detalle: 'detalle', sinDatosSeg, ritmoSeg: 2, puntosUltMin: 30, esperadosUltMin: 30, precisionM: 8, demoraSeg: 1, cortes: 0, delDia: null,
    }, extra || {});
}
function pos(lat, lng, edadSeg, extra) {
    return Object.assign({ lat, lng, precisionM: 8, velocidadKmh: 30, rumbo: 90, hora: iso(edadSeg), recibido: iso(edadSeg), edadSeg, routeId: null }, extra || {});
}
function unidad(id, reparto, chofer, o) {
    const u = Object.assign({
        clave: 'u-demo-' + id, driverId: 'demo-' + id, reparto, chofer, usuarioApp: 'demo.' + id,
        vehiculo: 'DEMO 0' + reparto.length, unidad: 'SAE DEMO', auxiliares: [], dePrueba: false, estado: 'en_viaje',
        celular: { deviceId: 'dev-' + id, etiqueta: reparto, appConectada: true, celularesHoy: 1, seguimientoCerrado: false },
        posicion: null, movimiento: { estado: 'en_movimiento', venia: 'andando', desde: null },
        situacion: { codigo: 'en_camino', texto: 'En camino', paradaId: null, desde: null },
        senal: senal('excelente', 'ok', 2), viajeActual: null, proxima: null, viajes: [], rastro: [],
    }, o);
    if (u.viajeActual == null && u.viajes.length) {
        const v = u.viajes.find(x => x.estado === 'en_curso') || u.viajes[0];
        u.viajeActual = v.routeId;
    }
    return u;
}

function escenario0() {
    const R3 = unidad('alfa', 'R3', 'DEMO ALFA', {
        posicion: pos(-34.84, -58.39, 2), viajes: [viaje(9001, 'R3', 1, rep(4, 'entregada').concat(rep(8, 'pendiente')))],
        situacion: { codigo: 'en_camino', texto: 'En camino a JARDIN DEMO 5 · 595 m · unos 2 min', paradaId: 900105, desde: null },
        rastro: [{ lat: -34.839, lng: -58.391, t: BASE - 60000 }, { lat: -34.8395, lng: -58.3905, t: BASE - 30000 }],
    });
    const R7 = unidad('bravo', 'R7', 'DEMO BRAVO', {
        posicion: pos(-34.85, -58.41, 3, { precisionM: 18, velocidadKmh: 0 }), senal: senal('buena', 'detenido', 25),
        movimiento: { estado: 'detenido', venia: 'quieto', desde: iso(360) },
        viajes: [viaje(9002, 'R7', 13, rep(3, 'entregada').concat(['en_parada']).concat(rep(6, 'pendiente')), { deposito: true })],
        situacion: { codigo: 'en_parada', texto: 'En ESCUELA DEMO 16 hace 6 min', paradaId: 900204, desde: iso(360) },
    });
    const R12 = unidad('charlie', 'R12', 'DEMO CHARLIE', {
        posicion: pos(-34.80, -58.38, 9, { precisionM: 42 }), senal: senal('debil', 'impreciso', 9, { precisionM: 42 }),
        viajes: [viaje(9003, 'R12', 23, rep(2, 'entregada').concat(rep(7, 'pendiente')))],
        situacion: { codigo: 'en_camino', texto: 'En camino a ESCUELA DEMO 25', paradaId: 900303, desde: null },
    });
    const R15 = unidad('delta', 'R15', 'DEMO DELTA', {
        posicion: pos(-34.79, -58.42, 720), senal: senal('sin_senal', 'cortado', 720),
        celular: { deviceId: 'dev-delta', etiqueta: 'R15', appConectada: false, celularesHoy: 1, seguimientoCerrado: false },
        viajes: [viaje(9004, 'R15', 32, rep(4, 'entregada').concat(rep(6, 'pendiente')))],
        situacion: { codigo: 'en_camino', texto: 'En camino a ESCUELA DEMO 37', paradaId: 900405, desde: null },
    });
    const R9 = unidad('eco', 'R9', 'DEMO ECO', {
        posicion: pos(-34.81, -58.44, 1500), senal: senal('sin_senal', 'sin_gps', 1500),
        viajes: [viaje(9005, 'R9', 42, rep(3, 'entregada').concat(rep(5, 'pendiente')))],
        situacion: { codigo: 'en_camino', texto: 'En camino a CENTRO DEMO 45', paradaId: 900504, desde: null },
    });
    const R5 = unidad('foxtrot', 'R5', 'DEMO FOXTROT', {
        posicion: pos(-34.82, -58.36, 4, { precisionM: 22, velocidadKmh: 0 }), senal: senal('buena', 'detenido', 30),
        movimiento: { estado: 'detenido', venia: 'quieto', desde: iso(240) },
        viajes: [viaje(9006, 'R5', 50, ['entregada', 'no_entregada', 'entregada', 'pendiente', 'pendiente', 'pendiente', 'pendiente', 'pospuesta'], {
            reordenado: true,
            ajustar(ps) {
                ps[1].motivo = 'Local cerrado';
                ps[2].marcadaLejos = true; ps[2].marcadaAM = 408;
                ps[4].lat = null; ps[4].lng = null;
                ps[5].ordenPlan = 7; ps[6].ordenPlan = 6;
                ps[7].motivo = 'No había nadie'; ps[7].intentos = 1;
            },
        })],
        situacion: { codigo: 'en_parada_sin_marcar', texto: 'Parece estar en JARDIN DEMO 53 (sin marcar)', paradaId: 900604, desde: iso(240) },
    });
    const R18 = unidad('golf', 'R18', 'DEMO GOLF', {
        estado: 'sin_iniciar', posicion: pos(-34.8353, -58.4233, 40, { velocidadKmh: 0 }), senal: senal('buena', 'detenido', 40),
        movimiento: { estado: 'detenido', venia: 'quieto', desde: iso(3000) },
        viajes: [viaje(9007, 'R18', 58, rep(11, 'pendiente'), { estado: 'sin_iniciar', inicio: null })],
        situacion: { codigo: 'en_deposito', texto: 'En el depósito', paradaId: null, desde: null },
    });
    const R22 = unidad('hotel', 'R22', 'DEMO HOTEL', {
        estado: 'terminado', posicion: pos(-34.8353, -58.4233, 1500), senal: senal('no_aplica', 'terminado', 1500),
        viajes: [viaje(9008, 'R22', 69, rep(6, 'entregada'), { estado: 'terminado', fin: '2031-03-12T12:40:00.000Z' })],
        situacion: { codigo: 'terminado', texto: 'Terminó a las 09:40', paradaId: null, desde: null },
    });
    const CDI = unidad('india', 'CDI', 'DEMO INDIA', {
        posicion: pos(-34.86, -58.37, 2, { precisionM: 6 }),
        viajes: [
            viaje(9009, 'R20', 75, rep(4, 'entregada'), { estado: 'terminado', inicio: '2031-03-12T10:10:00.000Z', fin: '2031-03-12T12:15:00.000Z' }),
            viaje(9010, 'CDI', 79, ['entregada'].concat(rep(4, 'pendiente')), { sinFichar: true }),
        ],
        situacion: { codigo: 'en_camino', texto: 'En camino a JARDIN DEMO 80', paradaId: 901002, desde: null },
    });
    const R14 = unidad('juliet', 'R14', 'DEMO JULIET', {
        posicion: null, senal: senal('sin_senal', 'sin_gps', null),
        movimiento: { estado: 'sin_datos', venia: null, desde: null },
        viajes: [viaje(9011, 'R14', 84, ['entregada'].concat(rep(6, 'pendiente')))],
        situacion: { codigo: 'sin_posicion', texto: 'Sin ubicación hoy', paradaId: null, desde: null },
    });
    const repartos = [R3, R5, R7, R9, R12, R14, R15, R18, R22, CDI];
    return {
        version: 1, servidorAhora: new Date(BASE).toISOString(), dia: '2031-03-12',
        gps: { intervaloSeg: 2, distanciaM: 5 }, deposito: { lat: -34.8353338, lng: -58.4233261, radioM: 150 },
        reglas: { radioParadaM: 150, vivoSeg: 20, demoradoSeg: 90, quietoM: 15, saltoM: 300, rastroMin: 6, rastroEspacioM: 30, rastroMax: 50 },
        resumen: { repartos: 10, enViaje: 8, sinIniciar: 1, terminados: 1, senal: { excelente: 2, buena: 3, debil: 1, sin_senal: 3, no_aplica: 1 }, paradas: { total: 90, hechas: 31, faltan: 59 } },
        repartos,
        celularesSinViaje: [{
            clave: 'd-demo-31', deviceId: 'demo-31', driverId: null, etiqueta: 'Reparto 31', usuarioApp: null, dePrueba: false,
            posicion: pos(-34.8353, -58.4233, 5), situacion: { codigo: 'en_deposito', texto: 'En el depósito', paradaId: null, desde: null },
        }],
        viajesSinCelular: [{ tripId: 7777, reparto: 'LIBRE', chofer: 'DEMO KILO', vehiculo: null, unidad: 'SAE DEMO', estadoViaje: 'PLANNED', motivo: 'manual' }],
    };
}
const clon = o => JSON.parse(JSON.stringify(o));
const ORDEN_83 = ['u-demo-juliet', 'u-demo-eco', 'u-demo-delta', 'u-demo-foxtrot', 'u-demo-charlie', 'u-demo-alfa', 'u-demo-bravo', 'u-demo-india', 'u-demo-golf'];
const CONT_83 = { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 31, paradasTotal: 90 };

// ─────────────────────────────── 1. Funciones puras ───────────────────────────────

console.log('\n1. Color y nombre corto');
{
    esperar('"R6" -> 6', P.indiceDeColor('R6') === 6, P.indiceDeColor('R6'));
    esperar('"R 14" -> 6', P.indiceDeColor('R 14') === 6, P.indiceDeColor('R 14'));
    esperar('"R22" -> 6', P.indiceDeColor('R22') === 6, P.indiceDeColor('R22'));
    esperar('"R7" -> 7', P.indiceDeColor('R7') === 7);
    const c1 = P.indiceDeColor('CDI'), c2 = P.indiceDeColor('CDI');
    esperar('"CDI" estable y entre 0 y 7', c1 === c2 && c1 >= 0 && c1 <= 7, c1);
    esperar('8 colores', P.COLORES.length === 8 && P.COLORES[0] === '#2563eb' && P.COLORES[7] === '#0f172a');
    esperar('"R 06" -> "R6"', P.nombreCorto('R 06') === 'R6', P.nombreCorto('R 06'));
    esperar('"Ruta #9123" -> "#9123"', P.nombreCorto('Ruta #9123') === '#9123', P.nombreCorto('Ruta #9123'));
    esperar('"CDI NORTE" -> "CDI"', P.nombreCorto('CDI NORTE') === 'CDI', P.nombreCorto('CDI NORTE'));
    esperar('"Reparto 31" -> "R31"', P.nombreCorto('Reparto 31') === 'R31', P.nombreCorto('Reparto 31'));
    esperar('vacío -> "?"', P.nombreCorto('') === '?');
}

console.log('\n2. Textos: hace, hora, distancia, minutos, tamaño, motivo');
{
    const casos = [[0, 'ahora'], [4, 'ahora'], [5, 'hace 5 s'], [59, 'hace 59 s'], [60, 'hace 1 min'], [3599, 'hace 59 min'], [3600, 'hace 1 h 00 min'], [7500, 'hace 2 h 05 min']];
    for (const [s, t] of casos) esperar('hace(' + s + ') = "' + t + '"', P.hace(s) === t, P.hace(s));
    esperar('hace(-3) = "ahora" (nunca negativo)', P.hace(-3) === 'ahora');
    esperar('horaCorta 13:31Z -> "10:31"', P.horaCorta('2031-03-12T13:31:00.000Z') === '10:31', P.horaCorta('2031-03-12T13:31:00.000Z'));
    esperar('horaCorta 02:05Z -> "23:05" (día anterior)', P.horaCorta('2031-03-12T02:05:00.000Z') === '23:05');
    esperar('horaCorta inválida -> ""', P.horaCorta('nada') === '' && P.horaCorta(null) === '');
    esperar('595 m', P.textoDistancia(595.4) === '595 m', P.textoDistancia(595.4));
    esperar('1,2 km', P.textoDistancia(1234) === '1,2 km', P.textoDistancia(1234));
    esperar('999,6 m -> "1,0 km"', P.textoDistancia(999.6) === '1,0 km', P.textoDistancia(999.6));
    esperar('minutos: 59 s -> "0 min", 65 min -> "1 h 05 min"', P.minutosTexto(59) === '0 min' && P.minutosTexto(65 * 60) === '1 h 05 min');
    esperar('tamaño 1440 g · 1320 g · 1319 m · 1024 m · 1023 c · 375 c',
        ['g', 'g', 'm', 'm', 'c', 'c'].join() === [1440, 1320, 1319, 1024, 1023, 375].map(P.tamanoPorAncho).join(), [1440, 1320, 1319, 1024, 1023, 375].map(P.tamanoPorAncho));
    esperar('estadoDeStop', igual(['PENDING', 'ARRIVED', 'COMPLETED', 'UNDELIVERABLE', 'RETRY', 'RARO', null].map(P.estadoDeStop),
        ['pendiente', 'en_parada', 'entregada', 'no_entregada', 'pospuesta', 'pendiente', 'pendiente']));
    esperar('textoDeMotivo', P.textoDeMotivo('local_cerrado') === 'Local cerrado' && P.textoDeMotivo('') === 'Sin motivo cargado'
        && P.textoDeMotivo('rueda_pinchada') === 'Rueda pinchada', P.textoDeMotivo('rueda_pinchada'));
    const d = P.distanciaM({ lat: -34.8, lng: -58.4 }, { lat: -34.8001, lng: -58.4 });
    esperar('distancia 0.0001 grados ~ 11 m', d > 10.5 && d < 11.5, d);
}

console.log('\n3. estadoVisible: las 11 salidas');
{
    const base = (o) => Object.assign({ estado: 'en_viaje', posicion: { lat: 1, lng: 1 }, senal: { nivel: 'buena', causa: 'ok' }, situacion: { codigo: 'en_camino', texto: 'En camino a X' }, movimiento: { estado: 'en_movimiento' } }, o);
    const ev = (o, e, m) => P.estadoVisible(base(o), e == null ? null : e, m || 0);
    let r;
    r = ev({ estado: 'terminado', situacion: { codigo: 'terminado', texto: 'Terminó a las 12:20' } });
    esperar('terminó', r.codigo === 'termino' && r.tono === 'neutro' && r.texto === 'Terminó a las 12:20', r);
    r = ev({ posicion: null, senal: { nivel: 'sin_senal', causa: 'sin_gps' } });
    esperar('sin señal sin posición -> "Sin señal" (frase única)', r.codigo === 'sin_senal' && r.tono === 'mal' && r.texto === 'Sin señal', r);
    r = ev({ senal: { nivel: 'sin_senal', causa: 'sin_gps' } }, 1500);
    esperar('GPS apagado -> "Sin señal hace 25 min" (frase única)', r.codigo === 'sin_senal' && r.texto === 'Sin señal hace 25 min', r);
    r = ev({ senal: { nivel: 'sin_senal', causa: 'cortado' } }, 720);
    esperar('Sin señal hace 12 min', r.codigo === 'sin_senal' && r.tono === 'mal' && r.texto === 'Sin señal hace 12 min', r);
    r = ev({ estado: 'sin_iniciar', situacion: { codigo: 'en_deposito', texto: 'En el depósito' } });
    esperar('Todavía no salió', r.codigo === 'sin_salir' && r.texto === 'Todavía no salió', r);
    r = ev({ posicion: null, senal: { nivel: 'buena', causa: 'ok' } });
    esperar('sin posición (sin ser sin señal) -> sin_senal', r.codigo === 'sin_senal' && r.tono === 'mal' && r.texto === 'Sin señal', r);
    r = ev({ situacion: { codigo: 'en_parada', texto: 'En EP 24 hace 6 min' }, movimiento: { estado: 'detenido' } }, 25, 6);
    esperar('CLAVE: en una parada hace 6 min con señal buena -> tono ok, nunca mal', r.codigo === 'en_parada' && r.tono === 'ok' && r.texto === 'En EP 24 hace 6 min', r);
    r = ev({ situacion: { codigo: 'en_parada_sin_marcar', texto: 'Parece estar en EP 24 (sin marcar)' } });
    esperar('parece estar en una parada', r.codigo === 'parece_parada' && r.tono === 'aviso', r);
    r = ev({ situacion: { codigo: 'en_deposito', texto: 'En el depósito' } });
    esperar('en el depósito', r.codigo === 'en_deposito' && r.tono === 'neutro', r);
    r = ev({ situacion: { codigo: 'detenido', texto: 'Detenido hace 4 min' } }, 30, 4);
    const r2 = ev({ situacion: { codigo: 'detenido', texto: 'Detenido hace 14 min' } }, 30, 14);
    esperar('detenido 4 min neutro / 14 min aviso', r.codigo === 'detenido' && r.tono === 'neutro' && r2.tono === 'aviso', [r, r2]);
    r = ev({});
    esperar('andando', r.codigo === 'andando' && r.tono === 'ok' && r.texto === 'En camino a X', r);
    r = ev({ movimiento: { estado: 'sin_datos' }, situacion: { codigo: 'en_camino', texto: '' } });
    esperar('quieto (sin frase -> "En camino")', r.codigo === 'quieto' && r.texto === 'En camino', r);
}

console.log('\n4. avisosDe: los 12 y una unidad con 6 a la vez');
{
    const v = (o) => Object.assign({ routeId: 1, estado: 'en_curso', reordenado: false, sinFichar: false, paradas: [], conteo: { noEntregadas: 0, pospuestas: 0, sinUbicar: 0 } }, o);
    const base = (o) => Object.assign({ estado: 'en_viaje', viajeActual: 1, posicion: { lat: 1, lng: 1 }, senal: { nivel: 'buena', causa: 'ok', sinDatosSeg: 3 }, situacion: { codigo: 'en_camino' }, celular: { celularesHoy: 1 }, viajes: [v()] }, o);
    const uno = (o, m, e) => P.avisosDe(base(o), m || 0, e);
    let a;
    a = uno({ senal: { nivel: 'sin_senal', causa: 'cortado', sinDatosSeg: 720 } });
    esperar('1 sin señal hace 12 min (signal-zero, mal)', a.length === 1 && a[0].n === 1 && a[0].tono === 'mal' && a[0].icono === 'signal-zero' && a[0].texto === 'Sin señal hace 12 min', a);
    a = uno({ senal: { nivel: 'sin_senal', causa: 'sin_gps', sinDatosSeg: 1500 } });
    esperar('1 GPS apagado -> "Sin señal hace 25 min" (signal-zero)', a[0].texto === 'Sin señal hace 25 min' && a[0].icono === 'signal-zero', a);
    a = uno({ posicion: null, senal: { nivel: 'sin_senal', causa: 'sin_gps', sinDatosSeg: null } });
    esperar('1 sin ubicación hoy -> "Sin señal"', a[0].texto === 'Sin señal' && a[0].icono === 'signal-zero', a);
    a = uno({ estado: 'sin_iniciar', senal: { nivel: 'sin_senal', causa: 'cortado' } });
    esperar('1 no aplica si no salió', !a.some(x => x.n === 1), a);
    a = uno({ situacion: { codigo: 'en_parada_sin_marcar' } });
    esperar('2 parece estar en una parada', a.length === 1 && a[0].n === 2 && a[0].tono === 'aviso' && a[0].icono === 'circle-help' && a[0].texto === 'Parece estar en una parada y no marcó', a);
    a = uno({ situacion: { codigo: 'detenido' } }, 14);
    esperar('3 detenido hace 14 min', a.length === 1 && a[0].n === 3 && a[0].icono === 'pause' && a[0].texto === 'Detenido hace 14 min', a);
    esperar('3 no sale con 9 min', uno({ situacion: { codigo: 'detenido' } }, 9).length === 0);
    a = uno({ senal: { nivel: 'debil', causa: 'impreciso' } });
    esperar('4 señal débil', a.length === 1 && a[0].n === 4 && a[0].icono === 'signal-low' && a[0].texto === 'Señal débil', a);
    a = uno({ viajes: [v({ conteo: { noEntregadas: 2, pospuestas: 0, sinUbicar: 0 } })] });
    esperar('5 "2 sin entregar" (mal, x)', a.length === 1 && a[0].n === 5 && a[0].tono === 'mal' && a[0].icono === 'x' && a[0].texto === '2 sin entregar', a);
    a = uno({ viajes: [v({ conteo: { noEntregadas: 0, pospuestas: 1, sinUbicar: 0 } })] });
    esperar('6 "1 para volver más tarde"', a.length === 1 && a[0].n === 6 && a[0].icono === 'rotate-ccw' && a[0].texto === '1 para volver más tarde', a);
    a = uno({ viajes: [v({ paradas: [{ id: 1, marcadaLejos: true }] })] });
    esperar('7 marcó lejos', a.length === 1 && a[0].n === 7 && a[0].icono === 'triangle-alert' && a[0].texto === 'Marcó lejos de la escuela', a);
    a = uno({ viajes: [v({ reordenado: true })] });
    esperar('8 cambió el orden (neutro)', a.length === 1 && a[0].n === 8 && a[0].tono === 'neutro' && a[0].icono === 'arrow-up-down', a);
    a = uno({ viajes: [v({ sinFichar: true })] });
    esperar('9 no fichó la salida', a.length === 1 && a[0].n === 9 && a[0].icono === 'clock' && a[0].texto === 'No fichó la salida', a);
    a = uno({ viajes: [v({ conteo: { noEntregadas: 0, pospuestas: 0, sinUbicar: 1 } })] });
    const a2 = uno({ viajes: [v({ conteo: { noEntregadas: 0, pospuestas: 0, sinUbicar: 3 } })] });
    esperar('10 "1 parada sin ubicación…" / "3 paradas sin ubicación…"', a[0].n === 10 && a[0].texto === '1 parada sin ubicación en el mapa' && a2[0].texto === '3 paradas sin ubicación en el mapa', [a, a2]);
    a = uno({ celular: { celularesHoy: 2 } });
    esperar('11 usa 2 celulares', a.length === 1 && a[0].n === 11 && a[0].icono === 'smartphone' && a[0].texto === 'Usa 2 celulares', a);
    a = uno({ celular: { celularesHoy: 1, seguimientoCerrado: true } });
    esperar('12 dejó de seguir (fichó la salida), neutro', a.length === 1 && a[0].n === 12 && a[0].tono === 'neutro' && a[0].texto === 'El celular dejó de seguir (fichó la salida)', a);
    esperar('12 no sale si no está en viaje', uno({ estado: 'sin_iniciar', celular: { celularesHoy: 1, seguimientoCerrado: true } }).length === 0);
    // R5 de la demo: 6 a la vez
    const r5 = escenario0().repartos.find(u => u.clave === 'u-demo-foxtrot');
    a = P.avisosDe(r5, 0);
    esperar('R5 tiene 6 avisos, del más grave al menos grave: 5, 2, 6, 7, 8, 10', igual(a.map(x => x.n), [5, 2, 6, 7, 8, 10]), a.map(x => x.n));
    esperar('el primero es "1 sin entregar" (mal)', a[0].tono === 'mal' && a[0].texto === '1 sin entregar', a[0]);
}

console.log('\n5. contar y ordenar con el escenario de 8.3 (armado a mano)');
{
    const r = escenario0();
    const c = P.contar(r.repartos);
    esperar('10 / 8 / 5 / 3 / 1 / 1 · 31 de 90', igual(c, CONT_83), c);
    const o = P.ordenar(r.repartos.filter(u => u.estado !== 'terminado'), 'atencion', BASE).map(u => u.reparto);
    esperar('Atención primero: R14, R9, R15, R5, R12, R3, R7, CDI, R18', igual(o, ['R14', 'R9', 'R15', 'R5', 'R12', 'R3', 'R7', 'CDI', 'R18']), o);
    const conTodos = P.ordenar(r.repartos, 'atencion', BASE).map(u => u.reparto);
    esperar('los que terminaron van al final', conTodos[conTodos.length - 1] === 'R22', conTodos);
    const oculto = clon(r.repartos); oculto[0]._oculta = true;
    esperar('contar ignora las _oculta', P.contar(oculto).todos === 9);
    esperar('ordenar no cambia la lista original', r.repartos[0].reparto === 'R3');
}

console.log('\n6. ordenar por número, por atraso y por señal');
{
    const u = (reparto, o) => Object.assign({ clave: 'u-' + reparto, reparto, estado: 'en_viaje', senal: { nivel: 'buena' }, viajes: [] }, o);
    const n = P.ordenar([u('CDI'), u('R10'), u('R2'), u('R1'), u('ALFA')], 'numero').map(x => x.reparto);
    esperar('por número: R1, R2, R10, ALFA, CDI', igual(n, ['R1', 'R2', 'R10', 'ALFA', 'CDI']), n);
    const via = (llegada, faltan) => [{ routeId: 1, estado: 'en_curso', inicio: '2031-03-12T10:00:00.000Z', conteo: { faltan }, paradas: [{ id: 1, llegada, salida: null }] }];
    const at = P.ordenar([
        u('R1', { viajeActual: 1, viajes: via('2031-03-12T13:00:00.000Z', 3) }),     // hace 5 min
        u('R2', { viajeActual: 1, viajes: via('2031-03-12T12:20:00.000Z', 3) }),     // hace 45 min
        u('R3', { viajeActual: 1, viajes: via('2031-03-12T12:20:00.000Z', 0) }),     // no le falta nada -> al final
        u('R4', { estado: 'sin_iniciar' }),
        u('R5', { viajeActual: 1, viajes: via(null, 2) }),                           // sin marcas: desde el inicio (10:00Z)
    ], 'atraso', BASE).map(x => x.reparto);
    esperar('por atraso: R5, R2, R1 y después R3, R4', igual(at, ['R5', 'R2', 'R1', 'R3', 'R4']), at);
    const s = P.ordenar([u('R1', { senal: { nivel: 'excelente' } }), u('R2', { senal: { nivel: 'no_aplica' } }), u('R3', { senal: { nivel: 'sin_senal' } }),
        u('R4', { senal: { nivel: 'buena' } }), u('R5', { senal: { nivel: 'debil' } })], 'senal').map(x => x.reparto);
    esperar('por señal: R3, R5, R4, R1, R2', igual(s, ['R3', 'R5', 'R4', 'R1', 'R2']), s);
}

console.log('\n7. coincide y filtrar');
{
    const r = escenario0();
    const r7 = r.repartos.find(u => u.reparto === 'R7');
    esperar('sin acentos ni mayúsculas: "démo bravo" encuentra a R7', igual(P.coincide(r7, 'démo BRAVO'), { por: 'unidad' }), P.coincide(r7, 'démo BRAVO'));
    const c = P.coincide(r7, 'escuela demo 16');
    esperar('por parada devuelve la parada', c && c.por === 'parada' && c.parada.nombre === 'ESCUELA DEMO 16', c && c.parada);
    esperar('"7" con R7 = exacto', igual(P.coincide(r7, '7'), { por: 'unidad', exacto: true }), P.coincide(r7, '7'));
    esperar('"zzz" = null', P.coincide(r7, 'zzz') === null);
    const pasan = P.filtrar(r.repartos, { contador: 'sin_senal', unidad: '', texto: '' });
    esperar('filtro "Sin señal" deja 3 y atenúa 7', pasan.length === 3 && r.repartos.filter(u => u._atenuada).length === 7, pasan.map(u => u.reparto));
    P.filtrar(r.repartos, { contador: 'todos', unidad: 'OTRA', texto: '' });
    esperar('filtro por unidad de negocio', r.repartos.every(u => u._atenuada));
    const t = P.filtrar(r.repartos, { contador: 'todos', unidad: '', texto: 'jardin demo 80' });
    esperar('texto "jardin demo 80" -> CDI, con la parada', t.length === 1 && t[0].reparto === 'CDI' && t[0]._coincide.por === 'parada', t.map(u => u.reparto));
}

console.log('\n8. paradaEnFoco y aplicarStop');
{
    esperar('paradaEnFoco: actual, si no siguiente, si no null',
        P.paradaEnFoco({ actualId: 4, siguienteId: 5 }) === 4 && P.paradaEnFoco({ actualId: null, siguienteId: 5 }) === 5 && P.paradaEnFoco({ actualId: null, siguienteId: null }) === null && P.paradaEnFoco(null) === null);
    const r = escenario0();
    const r3 = r.repartos.find(u => u.reparto === 'R3');
    const v = r3.viajes[0];
    let x = P.aplicarStop(r.repartos, { id: 900105, routeId: 9001, status: 'ARRIVED', actualArrival: '2031-03-12T13:05:32.000Z' });
    esperar('ARRIVED pone actualId y la situación "En … recién"', x && x.antes === 'pendiente' && x.ahora === 'en_parada' && v.actualId === 900105 && r3.situacion.codigo === 'en_parada' && r3.situacion.texto === 'En JARDIN DEMO 5 recién', [x && x.ahora, v.actualId, r3.situacion]);
    x = P.aplicarStop(r.repartos, { id: 900105, routeId: 9001, status: 'COMPLETED', actualArrival: '2031-03-12T13:05:32.000Z', actualDeparture: '2031-03-12T13:05:40.000Z' });
    esperar('COMPLETED sube hechas (5) y mueve siguienteId a la 6', x && v.conteo.hechas === 5 && v.conteo.faltan === 7 && v.actualId === null && v.siguienteId === 900106, v.conteo);
    esperar('… y la situación pasa a "En camino a CENTRO DEMO 6"', r3.situacion.codigo === 'en_camino' && r3.situacion.texto === 'En camino a CENTRO DEMO 6' && r3.proxima && r3.proxima.paradaId === 900106, r3.situacion);
    esperar('la parada guarda llegada y salida', v.paradas[4].llegada === '2031-03-12T13:05:32.000Z' && v.paradas[4].salida === '2031-03-12T13:05:40.000Z');
    x = P.aplicarStop(r.repartos, { id: 900106, routeId: 9001, status: 'RETRY', reasonCode: 'no_habia_nadie' });
    esperar('RETRY = pospuesta, con motivo e intento', x && x.ahora === 'pospuesta' && v.paradas[5].motivo === 'No había nadie' && v.paradas[5].intentos === 1 && v.conteo.pospuestas === 1 && v.siguienteId === 900107, [v.paradas[5], v.conteo]);
    x = P.aplicarStop(r.repartos, { id: 900107, routeId: 9001, status: 'UNDELIVERABLE', reasonCode: 'local_cerrado' });
    esperar('UNDELIVERABLE = no entregada, cuenta en hechas', x && x.ahora === 'no_entregada' && v.conteo.noEntregadas === 1 && v.conteo.hechas === 6 && v.paradas[6].motivo === 'Local cerrado', v.conteo);
    esperar('un stop de una ruta que no está -> null', P.aplicarStop(r.repartos, { id: 900105, routeId: 1234, status: 'COMPLETED' }) === null);
    esperar('un stop sin id -> null', P.aplicarStop(r.repartos, { routeId: 9001, status: 'COMPLETED' }) === null);
    const r7 = r.repartos.find(u => u.reparto === 'R7');
    P.aplicarStop(r.repartos, { id: 900204, routeId: 9002, status: 'COMPLETED' });
    esperar('el depósito no cuenta en el avance (R7: 4 de 10)', r7.viajes[0].conteo.hechas === 4 && r7.viajes[0].conteo.total === 10, r7.viajes[0].conteo);
}

console.log('\n9. decidirMovimiento');
{
    const reglas = { quietoM: 15, saltoM: 300 };
    const T0 = BASE;
    const u = (o) => Object.assign({ posicion: { lat: -34.8, lng: -58.4, hora: iso(0), precisionM: 8 }, _pos: { lat: -34.8, lng: -58.4 }, _tAviso: T0 - 2000,
        movimiento: { estado: 'en_movimiento' }, situacion: { codigo: 'en_camino' }, senal: { nivel: 'excelente' } }, o);
    const av = (segDespues, norte, o) => Object.assign({ lat: -34.8 + norte * 0.0001, lng: -58.4, hora: new Date(T0 + segDespues * 1000).toISOString(), mostrable: true, precisionM: 8, edadSeg: 1 }, o);
    let d = P.decidirMovimiento(u(), av(-5, 1), T0, reglas);
    esperar('aviso más viejo -> ignorar', d.ignorar === true, d);
    d = P.decidirMovimiento(u(), av(0, 1), T0, reglas);
    esperar('aviso con la misma hora -> ignorar', d.ignorar === true, d);
    d = P.decidirMovimiento(u(), av(2, 3, { mostrable: false }), T0, reglas);
    esperar('mostrable: false -> "no"', !d.ignorar && d.mover === 'no', d);
    d = P.decidirMovimiento(u({ movimiento: { estado: 'detenido' } }), av(2, 1), T0, reglas);
    esperar('detenido y a 11 m (< 15) -> "no"', d.mover === 'no', d);
    d = P.decidirMovimiento(u({ movimiento: { estado: 'detenido' } }), av(2, 3, { precisionM: 40 }), T0, reglas);
    esperar('detenido, a 33 m pero precisión 40 -> "no"', d.mover === 'no', d);
    d = P.decidirMovimiento(u(), av(2, 3), T0, reglas);
    esperar('normal -> "deslizar" con 2000 ms', d.mover === 'deslizar' && d.durMs === 2000, d);
    d = P.decidirMovimiento(u({ _tAviso: T0 - 200 }), av(2, 3), T0, reglas);
    esperar('muy seguido -> deslizar 800 ms (mínimo)', d.mover === 'deslizar' && d.durMs === 800, d);
    d = P.decidirMovimiento(u({ _tAviso: T0 - 9000 }), av(2, 3), T0, reglas);
    esperar('9 s después -> deslizar 3000 ms (máximo)', d.mover === 'deslizar' && d.durMs === 3000, d);
    d = P.decidirMovimiento(u({ _tAviso: null, _tPos: null }), av(2, 3), T0, reglas);
    esperar('el primero -> 1000 ms', d.mover === 'deslizar' && d.durMs === 1000, d);
    d = P.decidirMovimiento(u({ _tAviso: T0 - 25000 }), av(2, 3), T0, reglas);
    esperar('más de 20 s desde el anterior -> "saltar"', d.mover === 'saltar', d);
    d = P.decidirMovimiento(u(), av(2, 40), T0, reglas);
    esperar('más de 300 m -> "saltar"', d.mover === 'saltar', d);
    d = P.decidirMovimiento(u({ senal: { nivel: 'sin_senal' } }), av(2, 3), T0, reglas);
    esperar('estaba en sin señal -> pedirFresco', d.pedirFresco === true, d);
    d = P.decidirMovimiento(u({ senal: { nivel: 'debil' } }), av(2, 3, { mostrable: false }), T0, reglas);
    esperar('débil y no mostrable -> "no" pero pedirFresco', d.mover === 'no' && d.pedirFresco === true, d);
    d = P.decidirMovimiento(u({ posicion: null, _pos: null }), av(2, 3), T0, reglas);
    esperar('sin posición previa -> "saltar" (aparece)', d.mover === 'saltar', d);
}

console.log('\n10. hechosIniciales y hechosEntre');
{
    const r0 = escenario0();
    const ini = P.hechosIniciales(r0);
    esperar('iniciales: hay hechos, el más nuevo primero', ini.length > 20 && ini.every((h, i) => i === 0 || h.t <= ini[i - 1].t), ini.length);
    esperar('iniciales: "R22 terminó el reparto"', ini.some(h => h.texto === 'R22 terminó el reparto'));
    esperar('iniciales: "R5 no pudo entregar en CENTRO DEMO 51 (Local cerrado)"', ini.some(h => h.texto === 'R5 no pudo entregar en CENTRO DEMO 51 (Local cerrado)'), ini.filter(h => h.clave === 'u-demo-foxtrot').map(h => h.texto));
    esperar('iniciales: ningún texto con undefined/null/NaN', ini.every(h => !/undefined|null|NaN/.test(h.texto)));
    esperar('dos respuestas iguales -> ningún hecho', P.hechosEntre(escenario0(), escenario0()).length === 0, P.hechosEntre(escenario0(), escenario0()));

    const antes = escenario0();
    const despues = escenario0();
    despues.servidorAhora = new Date(BASE + 30000).toISOString();
    const D = k => despues.repartos.find(u => u.clave === k);
    const parada = (k, id) => { for (const v of D(k).viajes) for (const p of v.paradas) if (p.id === id) return p; return null; };
    parada('u-demo-alfa', 900105).estado = 'entregada';                       // entregó
    const p52 = parada('u-demo-charlie', 900303); p52.estado = 'no_entregada'; p52.motivo = 'Calle cortada';   // no entregó
    parada('u-demo-india', 901002).estado = 'en_parada';                      // llegó
    const p9 = parada('u-demo-eco', 900504); p9.estado = 'pospuesta'; p9.motivo = 'No había nadie';           // pospuso
    D('u-demo-golf').estado = 'en_viaje'; D('u-demo-golf').viajes[0].estado = 'en_curso';                    // salió
    D('u-demo-bravo').estado = 'terminado'; D('u-demo-bravo').senal = senal('no_aplica', 'terminado', 5);     // terminó
    D('u-demo-alfa').senal = senal('sin_senal', 'cortado', 95);                                               // sin señal
    D('u-demo-delta').senal = senal('excelente', 'ok', 1);                                                    // volvió
    D('u-demo-india').senal = senal('debil', 'atrasado', 2);                                                  // débil
    D('u-demo-juliet').viajes[0].reordenado = true;                                                           // cambió el orden
    const h = P.hechosEntre(antes, despues);
    const textos = h.map(x => x.texto);
    const hay = (t) => textos.indexOf(t) >= 0;
    esperar('entregó', hay('R3 entregó en JARDIN DEMO 5'), textos);
    esperar('no entregó (con el motivo)', hay('R12 no pudo entregar en ESCUELA DEMO 25 (Calle cortada)'), textos);
    esperar('llegó', hay('CDI llegó a JARDIN DEMO 80'), textos);
    esperar('pospuso', hay('R9 deja CENTRO DEMO 45 para más tarde (No había nadie)'), textos);
    esperar('salió', hay('R18 salió a repartir'), textos);
    esperar('terminó', hay('R7 terminó el reparto'), textos);
    esperar('sin señal', hay('R3 se quedó sin señal'), textos);
    esperar('volvió', hay('R15 volvió a mandar ubicación'), textos);
    esperar('débil', hay('CDI tiene señal débil'), textos);
    esperar('cambió el orden', hay('R14 cambió el orden de las paradas'), textos);
    const tono = t => (h.find(x => x.texto === t) || {}).tono;
    esperar('tonos: entregó ok, no entregó mal, pospuso aviso, sin señal mal, volvió ok, llegó neutro',
        tono('R3 entregó en JARDIN DEMO 5') === 'ok' && tono('R12 no pudo entregar en ESCUELA DEMO 25 (Calle cortada)') === 'mal'
        && tono('R9 deja CENTRO DEMO 45 para más tarde (No había nadie)') === 'aviso' && tono('R3 se quedó sin señal') === 'mal'
        && tono('R15 volvió a mandar ubicación') === 'ok' && tono('CDI llegó a JARDIN DEMO 80') === 'neutro');
    esperar('emergentes: entregó sí, llegó no, débil no', h.find(x => x.tipo === 'entrego').emergente && !h.find(x => x.tipo === 'llego').emergente && !h.find(x => x.tipo === 'debil').emergente);
    // GPS apagado
    const a2 = escenario0(), b2 = escenario0();
    b2.repartos.find(u => u.clave === 'u-demo-alfa').senal = senal('sin_senal', 'sin_gps', 700);
    esperar('GPS apagado -> "R3 se quedó sin señal"', P.hechosEntre(a2, b2).some(x => x.texto === 'R3 se quedó sin señal'));
    // detenido 10 min y sin marcar
    const a3 = escenario0(), b3 = escenario0();
    const r3a = a3.repartos.find(u => u.clave === 'u-demo-alfa'), r3b = b3.repartos.find(u => u.clave === 'u-demo-alfa');
    r3a.situacion = { codigo: 'detenido', texto: 'Detenido hace 9 min', paradaId: null, desde: iso(540) };
    b3.servidorAhora = new Date(BASE + 60000).toISOString();
    r3b.situacion = { codigo: 'detenido', texto: 'Detenido hace 10 min', paradaId: null, desde: iso(540) };
    const r12b = b3.repartos.find(u => u.clave === 'u-demo-charlie');
    r12b.situacion = { codigo: 'en_parada_sin_marcar', texto: 'Parece estar en ESCUELA DEMO 25 (sin marcar)', paradaId: 900303, desde: iso(60) };
    const h3 = P.hechosEntre(a3, b3).map(x => x.texto);
    esperar('"R3 lleva 10 min detenido"', h3.indexOf('R3 lleva 10 min detenido') >= 0, h3);
    esperar('"R12 parece estar en ESCUELA DEMO 25 y no marcó"', h3.indexOf('R12 parece estar en ESCUELA DEMO 25 y no marcó') >= 0, h3);
}

console.log('\n11. agregarAlRastro');
{
    const reglas = { rastroMin: 6, rastroEspacioM: 30 };
    let r = P.agregarAlRastro([], { lat: -34.8, lng: -58.4, t: BASE }, BASE, reglas);
    esperar('agrega el primero', r.length === 1);
    r = P.agregarAlRastro(r, { lat: -34.8002, lng: -58.4, t: BASE + 1000 }, BASE + 1000, reglas);
    esperar('no agrega a menos de 30 m (22 m)', r.length === 1, r);
    r = P.agregarAlRastro(r, { lat: -34.8004, lng: -58.4, t: BASE + 2000 }, BASE + 2000, reglas);
    esperar('agrega a 44 m', r.length === 2, r);
    r = P.agregarAlRastro(r, null, BASE + 361000, reglas);
    esperar('saca los de más de 360 s', r.length === 1 && r[0].t === BASE + 2000, r);
    let muchos = [];
    for (let i = 0; i < 80; i++) muchos = P.agregarAlRastro(muchos, { lat: -34.8 - i * 0.001, lng: -58.4, t: BASE + i * 1000 }, BASE + i * 1000, reglas);
    esperar('tope 60 (quedan los más nuevos)', muchos.length === 60 && muchos[59].t === BASE + 79000, muchos.length);
    esperar('no cambia la lista original', r !== muchos && Array.isArray(r));
}

// ─────────────────────────────── 2. El núcleo andando (document de mentira) ───────────────────────────────

/** Un DOM mínimo: lo justo que usa el núcleo y lo que usan el panel y el mapa de mentira. */
class Clases {
    constructor() { this.s = new Set(); }
    add(c) { this.s.add(c); } remove(c) { this.s.delete(c); } contains(c) { return this.s.has(c); }
    toggle(c, si) { if (si === undefined ? !this.s.has(c) : si) this.s.add(c); else this.s.delete(c); }
}
let escuchasDom = 0;
class Nodo {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null; this.classList = new Clases(); this.atributos = {}; this.manejadores = {}; this._texto = ''; this.style = { props: {}, setProperty(k, v) { this.props[k] = v; } }; }
    setAttribute(k, v) { this.atributos[k] = String(v); } getAttribute(k) { return this.atributos[k] != null ? this.atributos[k] : null; }
    appendChild(n) { n.parentNode = this; this.children.push(n); return n; }
    removeChild(n) { this.children = this.children.filter(x => x !== n); n.parentNode = null; return n; }
    set textContent(t) { this.children = []; this._texto = String(t); } get textContent() { return this._texto + this.children.map(c => c.textContent).join(''); }
    addEventListener(ev, fn) { (this.manejadores[ev] = this.manejadores[ev] || []).push(fn); escuchasDom++; }
    removeEventListener(ev, fn) { const l = this.manejadores[ev] || []; const i = l.indexOf(fn); if (i >= 0) { l.splice(i, 1); escuchasDom--; } }
    disparar(ev, e) { for (const fn of (this.manejadores[ev] || []).slice()) fn(e); }
    getBoundingClientRect() { return { width: 1440, height: 800, top: 0, left: 0 }; }
}
const documento = new Nodo('#document');
documento.documentElement = new Nodo('html');
documento.createElement = t => new Nodo(t);
documento.getElementById = () => null;
documento.hidden = false;
documento.fullscreenElement = null;
globalThis.document = documento;

const tecla = (raiz, key, target) => { const e = { key, target: target || raiz, defaultPrevented: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault() { this.defaultPrevented = true; } }; raiz.disparar('keydown', e); return e; };

/** Fuente de mentira: entrega lo que se le da y cuenta los pedidos. */
function fuenteDeMentira(respuesta, segundo) {
    const f = {
        nombre: 'demo', cb: null, activa: false, iniciadas: 0, pedidos: [], t: segundo || 0, base: ms(respuesta.servidorAhora),
        iniciar(cb) { this.cb = cb; this.activa = true; this.iniciadas++; cb.alDatos(clon(respuesta)); cb.alConexion('ok'); },
        pedirYa(e) { this.pedidos.push(e); },
        detener() { this.activa = false; },
        reloj() { return this.base + this.t * 1000; },
        demo: { estado: () => ({ t: 0, velocidad: 1, enPausa: true, hora: '10:05:20' }), velocidad() {}, pausar() {}, reiniciar() {}, ir() {} },
    };
    return f;
}
function ms(isoTxt) { return Date.parse(isoTxt); }

/** Panel y mapa de mentira: se suscriben como lo harían los de verdad. */
function vistasDeMentira() {
    const reg = { panel: 0, mapa: 0, eventos: [] };
    globalThis.R14TorrePanel = {
        __version: 1,
        montar(el, T) {
            reg.panel++;
            const elMapa = documento.createElement('div'); elMapa.classList.add('r14t-mapa');
            el.appendChild(elMapa);
            const qs = ['datos', 'tic', 'seleccion', 'novedad', 'aviso', 'parada', 'posicion', 'conexion', 'filtro', 'capas', 'pared', 'ayuda', 'buscador']
                .map(ev => T.en(ev, d => reg.eventos.push([ev, d])));
            return { elMapa, desmontar() { qs.forEach(q => q()); } };
        },
    };
    globalThis.R14TorreMapa = {
        __version: 1,
        montar(elMapa, T) {
            reg.mapa++;
            const qs = ['posicion', 'seleccion', 'camara', 'seguir', 'rastro', 'tamano'].map(ev => T.en(ev, () => {}));
            return { desmontar() { qs.forEach(q => q()); }, ajustar() {}, diagnostico() { return { cargado: false, estilo: 'sin_token', marcadores: 0, capas: [], fuentes: 0, lineas: 0, pitch: 0, zoom: 0, animando: false }; } };
        },
    };
    return reg;
}

console.log('\n12. El núcleo: abrir con la fuente de mentira (8.3)');
{
    const reg = vistasDeMentira();
    const raiz = documento.createElement('div');
    const resp = escenario0();
    const f = fuenteDeMentira(resp);
    R.abrir({ raiz, fuente: f, demo: true });
    R.abrir({ raiz, fuente: f, demo: true });                     // segunda llamada: no duplica
    const el = raiz.children[0];
    let d = R.__diagnostico();
    esperar('una sola raíz .r14t, panel y mapa montados una vez', raiz.children.length === 1 && el.classList.contains('r14t') && reg.panel === 1 && reg.mapa === 1 && f.iniciadas === 1, [raiz.children.length, reg.panel, reg.mapa, f.iniciadas]);
    esperar('clases: r14t-g, r14t-demo', el.classList.contains('r14t-g') && el.classList.contains('r14t-demo') && !el.classList.contains('r14t-m'));
    esperar('diagnóstico: abierta, fuente demo, conexión ok, tamaño g', d.version === 1 && d.abierta && d.fuente === 'demo' && d.conexion === 'ok' && d.tamano === 'g', d);
    esperar('contadores 10 / 8 / 5 / 3 / 1 / 1 · 31 de 90', igual(d.contadores, CONT_83), d.contadores);
    esperar('orden R14, R9, R15, R5, R12, R3, R7, CDI, R18', igual(d.orden, ORDEN_83), d.orden);
    esperar('unidades 10, visibles 10', d.unidades === 10 && d.visibles === 10, d);
    esperar('relojes prendidos y escuchas vivas', d.relojes.tic && d.relojes.sondeo && d.escuchas > 0, d.relojes);
    esperar('mapa: lo que devuelve su diagnostico()', d.mapa && d.mapa.lineas === 0);
    esperar('evento "datos" con primera = true', reg.eventos.some(([e, x]) => e === 'datos' && x.primera === true));
}

// Para los pasos siguientes hace falta T: se lo pide al panel de mentira.
let TT = null;
{
    R.destruir();
    const reg = vistasDeMentira();
    const montarViejo = globalThis.R14TorrePanel.montar;
    globalThis.R14TorrePanel.montar = function (el, T) { TT = T; return montarViejo.call(this, el, T); };
    const raiz = documento.createElement('div');
    const f = fuenteDeMentira(escenario0());
    R.abrir({ raiz, fuente: f, demo: true, alVolverAnterior: () => {} });
    const el = raiz.children[0];
    const T = TT;

    console.log('\n13. T: lo que leen las vistas');
    const r5 = T.unidad('u-demo-foxtrot');
    esperar('campos propios: _ci, _corto, _ev, _avisos, _pos, _enMapa', r5._ci === 5 && r5._corto === 'R5' && r5._ev.codigo === 'parece_parada' && r5._avisos.length === 6 && r5._pos && r5._enMapa === true, [r5._ci, r5._corto, r5._ev, r5._avisos.length]);
    const golf = T.unidad('u-demo-golf'), hotel = T.unidad('u-demo-hotel'), juliet = T.unidad('u-demo-juliet'), cel31 = T.unidad('d-demo-31');
    esperar('R18 en el depósito: _enDeposito, sin alfiler propio', golf._enDeposito && !golf._enMapa);
    esperar('R22 terminó: fuera del mapa (capa apagada)', hotel._pos && !hotel._enMapa);
    esperar('R14 sin posición: _pos null, no va en el mapa', juliet._pos === null && !juliet._enMapa);
    esperar('celular sin viaje en el depósito', cel31 && cel31._enDeposito && cel31._ev.texto === 'Sin viaje · En el depósito', cel31 && cel31._ev);
    const enMapa = T.estado.unidades.concat(T.estado.sinViaje).filter(u => u._enMapa).map(u => u._corto).sort();
    esperar('alfileres sueltos: 7 (R3, R7, R12, R15, R9, R5, CDI)', igual(enMapa, ['CDI', 'R12', 'R15', 'R3', 'R5', 'R7', 'R9']), enMapa);
    esperar('en el depósito: 2 (R18 y "Reparto 31")', T.estado.unidades.concat(T.estado.sinViaje).filter(u => u._enDeposito).length === 2);
    const l = T.lista();
    esperar('lista: 9 filas, Terminaron (1), Celulares sin viaje (1), Viajes sin celular (1)', l.filas.length === 9 && l.terminaron.length === 1 && l.sinViaje.length === 1 && l.sinCelular.length === 1, [l.filas.length, l.terminaron.length, l.sinViaje.length, l.sinCelular.length]);
    esperar('edadPos y edadSenal con el reloj de la fuente', Math.round(T.edadPos(T.unidad('u-demo-alfa'))) === 2 && Math.round(T.edadSenal(T.unidad('u-demo-eco'))) === 1500 && T.edadPos(juliet) === null, [T.edadPos(T.unidad('u-demo-alfa')), T.edadSenal(T.unidad('u-demo-eco'))]);
    esperar('estado visible con el reloj: R9 "Sin señal hace 25 min", R15 "Sin señal hace 12 min"', T.unidad('u-demo-eco')._ev.texto === 'Sin señal hace 25 min' && T.unidad('u-demo-delta')._ev.texto === 'Sin señal hace 12 min', [T.unidad('u-demo-eco')._ev, T.unidad('u-demo-delta')._ev]);
    esperar('unidades de negocio', igual(T.unidadesDeNegocio(), ['SAE DEMO']));
    esperar('color e icono', T.color(6) === '#4c1d95' && /^<svg[^>]*viewBox="0 0 24 24"/.test(T.icono('warehouse', 16)) && /width="20"/.test(T.icono('scan', 20)));
    esperar('barritas de señal', /viewBox="0 0 16 12"/.test(T.icono('senal-excelente', 16)) && (T.icono('senal-buena', 16).match(/fill-opacity/g) || []).length === 1 && /M1 11 15 1/.test(T.icono('senal-sin_senal', 16)));
    const avisoOriginal = console.warn; let warns = 0; console.warn = () => { warns++; };
    const desconocido = T.icono('no-existe', 16); T.icono('no-existe', 16);
    console.warn = avisoOriginal;
    esperar('icono desconocido: un círculo y un solo aviso', /<circle cx="12" cy="12" r="10"\/>/.test(desconocido) && warns === 1, warns);
    const todosLosIconos = ['scan', 'box', 'layers', 'circle-help', 'maximize', 'minimize', 'search', 'x', 'locate-fixed', 'navigation', 'external-link', 'chevron-left', 'chevron-down',
        'arrow-up-down', 'warehouse', 'smartphone', 'map-pin-off', 'pause', 'rotate-ccw', 'check', 'triangle-alert', 'clock', 'play', 'signal-zero', 'signal-low'];
    warns = 0; console.warn = () => { warns++; };
    todosLosIconos.forEach(n => T.icono(n, 16));
    console.warn = avisoOriginal;
    esperar('están todos los iconos del Doc 02 (§3.3, §4.4, §6.5)', warns === 0, warns);
    esperar('textos', T.texto.hace(65) === 'hace 1 min' && T.texto.hora('2031-03-12T13:05:20.000Z') === '10:05' && T.texto.reloj(BASE) === '10:05:20' && T.texto.distancia(1234) === '1,2 km');
    esperar('T.demo = los mandos de la fuente; volverAnterior es función', T.demo && typeof T.demo.estado === 'function' && typeof T.volverAnterior === 'function');

    console.log('\n14. T: elegir, foco, parada, seguir, filtro, capas');
    const vistos = [];
    const quitarV = ['seleccion', 'foco', 'paradaAbierta', 'seguir', 'camara', 'filtro', 'capas', 'aviso', 'novedad', 'parada', 'posicion', 'app', 'rastro', 'pared', 'ayuda', 'buscador', 'orden', 'leyenda']
        .map(ev => T.en(ev, x => vistos.push([ev, x])));
    const ultimo = ev => { for (let i = vistos.length - 1; i >= 0; i--) if (vistos[i][0] === ev) return vistos[i][1]; return undefined; };
    T.elegir('u-demo-foxtrot', 'lista');
    let d = R.__diagnostico();
    esperar('elegir: evento seleccion y diagnóstico', d.elegido === 'u-demo-foxtrot' && d.viajeEnFoco === 9006 && igual(ultimo('seleccion'), { clave: 'u-demo-foxtrot', antes: null, origen: 'lista' }), [d.elegido, d.viajeEnFoco, ultimo('seleccion')]);
    T.elegir('u-demo-golf', 'mapa');
    esperar('elegido sale del depósito (va como alfiler propio)', !T.unidad('u-demo-golf')._enDeposito && T.unidad('u-demo-golf')._enMapa);
    T.elegir('u-demo-india', 'lista');
    esperar('el anterior vuelve al depósito', T.unidad('u-demo-golf')._enDeposito);
    T.enfocarViaje(9009);
    esperar('enfocarViaje: foco en el viaje 1', T.viajeEnFoco(T.unidad('u-demo-india')).routeId === 9009 && igual(ultimo('foco'), { routeId: 9009 }));
    T.enfocarViaje(1234);
    esperar('enfocarViaje de otro reparto: no hace nada', T.estado.viajeEnFoco === 9009);
    T.abrirParada(900605, 'lista');
    esperar('parada sin ubicación: no abre y avisa', T.estado.paradaAbierta === null && ultimo('aviso').texto === 'Esta parada no tiene ubicación cargada.', ultimo('aviso'));
    T.abrirParada(900604, 'mapa');
    d = R.__diagnostico();
    esperar('abrir una parada de otro reparto: elige ese reparto, enfoca su viaje y abre', d.elegido === 'u-demo-foxtrot' && d.paradaAbierta === 900604 && d.viajeEnFoco === 9006, d);
    const x = T.parada(900604);
    esperar('T.parada', x && x.parada.nombre === 'JARDIN DEMO 53' && x.viaje.routeId === 9006 && x.unidad.clave === 'u-demo-foxtrot');
    T.seguir(true, 'boton');
    esperar('seguir', T.estado.siguiendo === true && igual(ultimo('seguir'), { si: true, motivo: 'boton' }));
    T.seguir(false, 'arrastre');
    esperar('dejar de seguir por arrastre avisa "Dejaste de seguir a R5"', !T.estado.siguiendo && ultimo('aviso').texto === 'Dejaste de seguir a R5', ultimo('aviso'));
    T.elegir('u-demo-juliet', 'lista'); T.seguir(true, 'boton');
    esperar('no se puede seguir a uno sin posición', T.estado.siguiendo === false);
    T.camara('centrar');
    esperar('centrar sin posición: no hace nada', ultimo('camara') === undefined);
    T.elegir('u-demo-alfa', 'lista'); T.camara('centrar');
    esperar('centrar', igual(ultimo('camara'), { orden: 'centrar', dato: 'u-demo-alfa' }));
    T.camara('vista3d');
    esperar('2D / 3D', T.estado.vista3d === false && igual(ultimo('camara'), { orden: 'vista3d', dato: false }));
    T.camara('vista3d');
    T.fijarFiltro({ contador: 'sin_senal' });
    esperar('filtro Sin señal: 3 filas y 7 atenuadas', T.lista().filas.length === 3 && T.estado.unidades.filter(u => u._atenuada).length === 7 && ultimo('filtro').contador === 'sin_senal');
    T.fijarFiltro({ contador: 'todos', texto: '7' });
    esperar('buscar "7": R7 primero', T.lista().filas[0].clave === 'u-demo-bravo', T.lista().filas.map(u => u._corto));
    T.fijarFiltro({ texto: 'escuela demo 16' });
    const fila = T.lista().filas[0];
    esperar('buscar una parada: R7 con la coincidencia', T.lista().filas.length === 1 && fila.clave === 'u-demo-bravo' && fila._coincide.por === 'parada' && fila._coincide.parada.nombre === 'ESCUELA DEMO 16');
    T.fijarFiltro({ texto: '' });
    T.fijarCapa('terminados', true);
    esperar('capa "Repartos que terminaron": R22 entra al mapa', T.unidad('u-demo-hotel')._enMapa && igual(ultimo('capas'), { nombre: 'terminados', valor: true }));
    T.fijarCapa('terminados', false);
    T.fijarOrden('numero');
    esperar('orden por número', T.lista().filas.map(u => u._corto).join() === 'R3,R5,R7,R9,R12,R14,R15,R18,CDI', T.lista().filas.map(u => u._corto));
    T.fijarOrden('atencion');

    console.log('\n15. Lo que llega de la fuente: parada, punto, app, conexión');
    T.elegir('u-demo-alfa', 'lista');
    const pedidosAntes = f.pedidos.length;
    f.cb.alParada({ id: 900105, routeId: 9001, status: 'COMPLETED', actualArrival: '2031-03-12T13:05:32.000Z', actualDeparture: '2031-03-12T13:05:40.000Z' });
    d = R.__diagnostico();
    esperar('stop:updated: Paradas 32 de 90, evento parada, novedad y aviso', d.contadores.paradasHechas === 32 && igual(ultimo('parada'), { clave: 'u-demo-alfa', routeId: 9001, id: 900105 })
        && ultimo('novedad').texto === 'R3 entregó en JARDIN DEMO 5' && ultimo('aviso').texto === 'R3 entregó en JARDIN DEMO 5', [d.contadores.paradasHechas, ultimo('novedad'), ultimo('aviso')]);
    esperar('… y pide fresco con 500 ms', f.pedidos.length === pedidosAntes + 1 && f.pedidos[f.pedidos.length - 1] === 500, f.pedidos);
    esperar('la novedad entra arriba de la lista', T.estado.novedades[0].texto === 'R3 entregó en JARDIN DEMO 5');
    const nov = T.estado.novedades.length;
    f.cb.alParada({ id: 900105, routeId: 9001, status: 'COMPLETED' });
    esperar('el mismo stop otra vez: nada nuevo', T.estado.novedades.length === nov);
    f.cb.alParada({ id: 1, routeId: 1, status: 'COMPLETED' });
    esperar('un stop que no está: nada', T.estado.novedades.length === nov);
    // un punto nuevo de R3 (elegido): se desliza y suma al rastro
    f.t = 2;
    const rastroAntes = T.estado.rastro.length;
    f.cb.alPosicion({ driverId: 'demo-alfa', deviceId: 'dev-alfa', routeId: 9001, lat: -34.8405, lng: -58.39, precisionM: 7, velocidadKmh: 31, rumbo: null, hora: new Date(BASE + 2000).toISOString(), recibido: new Date(BASE + 2000).toISOString(), edadSeg: 0, mostrable: true });
    const p = ultimo('posicion');
    esperar('punto nuevo: evento posicion "deslizar" (4 s desde el anterior -> 3000 ms, el máximo)', p && p.clave === 'u-demo-alfa' && p.mover === 'deslizar' && p.durMs === 3000, p);
    const alfa = T.unidad('u-demo-alfa');
    esperar('la unidad toma el punto (rumbo null conserva el último) y "hace" vuelve a 0', alfa.posicion.lat === -34.8405 && alfa.posicion.rumbo === 90 && Math.round(T.edadPos(alfa)) === 0 && Math.round(T.edadSenal(alfa)) === 0);
    esperar('el rastro del elegido suma un puntito', T.estado.rastro.length === rastroAntes + 1, [rastroAntes, T.estado.rastro.length]);
    f.cb.alPosicion({ driverId: 'demo-alfa', deviceId: 'dev-alfa', lat: -34.85, lng: -58.39, hora: new Date(BASE + 1000).toISOString(), edadSeg: 1, mostrable: true });
    esperar('un punto más viejo se ignora', ultimo('posicion') === p && alfa.posicion.lat === -34.8405);
    const pedidos2 = f.pedidos.length;
    f.cb.alPosicion({ driverId: 'nadie', deviceId: 'otro', lat: -34.85, lng: -58.39, hora: new Date(BASE + 3000).toISOString(), edadSeg: 0, mostrable: true });
    esperar('de un celular que no se conoce: pide en-vivo con 600 ms', f.pedidos.length === pedidos2 + 1 && f.pedidos[f.pedidos.length - 1] === 600);
    f.cb.alPosicion({ driverId: null, deviceId: 'dev-delta', lat: -34.79, lng: -58.42, hora: new Date(BASE + 2000).toISOString(), edadSeg: 0, mostrable: true, precisionM: 5 });
    esperar('por deviceId: R15 (estaba sin señal) pide fresco con 600 ms', ultimo('posicion').clave === 'u-demo-delta' && f.pedidos[f.pedidos.length - 1] === 600);
    f.cb.alPosicion({ deviceId: 'demo-31', lat: -34.8353, lng: -58.4233, hora: new Date(BASE + 2000).toISOString(), edadSeg: 0, mostrable: true });
    esperar('celular sin viaje: "d-" + deviceId', ultimo('posicion').clave === 'd-demo-31');
    f.cb.alApp({ driverId: 'demo-delta', conectada: true, en: new Date(BASE).toISOString() });
    esperar('torre:app cambia appConectada y avisa', T.unidad('u-demo-delta').celular.appConectada === true && igual(ultimo('app'), { clave: 'u-demo-delta' }));
    f.cb.alConexion('sin_conexion');
    f.cb.alConexion('ok');
    esperar('vuelve la conexión: aviso "Volvió la conexión."', ultimo('aviso').texto === 'Volvió la conexión.' && R.__diagnostico().conexion === 'ok');

    console.log('\n16. Una respuesta nueva: novedades, y reinicio');
    const r2 = escenario0();
    r2.servidorAhora = new Date(BASE + 30000).toISOString();
    f.t = 30;
    const r15 = r2.repartos.find(u => u.clave === 'u-demo-delta'); r15.senal = senal('excelente', 'ok', 1); r15.posicion = pos(-34.78, -58.42, 1);
    r15.posicion.hora = new Date(BASE + 29000).toISOString();
    r2.repartos.find(u => u.clave === 'u-demo-alfa').viajes[0].paradas[4].estado = 'entregada';
    f.cb.alDatos(r2);
    d = R.__diagnostico();
    esperar('R15 volvió: novedad y aviso, Sin señal 2', T.estado.novedades.some(n => n.texto === 'R15 volvió a mandar ubicación') && d.contadores.sinSenal === 2 && ultimo('aviso').texto === 'R15 volvió a mandar ubicación', d.contadores);
    esperar('"R3 entregó…" no se repite', T.estado.novedades.filter(n => n.texto === 'R3 entregó en JARDIN DEMO 5').length === 1);
    esperar('lo elegido sigue', d.elegido === 'u-demo-alfa');
    const r3 = escenario0();
    r3.servidorAhora = new Date(BASE - 150000).toISOString();     // el servidor "volvió atrás" (demo que reinicia)
    r3.repartos = r3.repartos.filter(u => u.clave !== 'u-demo-alfa');
    f.t = -150;
    f.cb.alDatos(r3);
    esperar('reinicio: se vacía la lista de novedades', T.estado.novedades.length === 0, T.estado.novedades.length);
    esperar('el elegido ya no está: se deselecciona', R.__diagnostico().elegido === null && ultimo('seleccion').clave === null);
    f.t = 0;
    f.cb.alDatos(escenario0());

    console.log('\n17. Teclado');
    T.fijarFiltro({ texto: '' });
    tecla(el, 'ArrowDown');
    esperar('↓ elige el primero de la lista (R14)', T.estado.elegido === 'u-demo-juliet', T.estado.elegido);
    tecla(el, 'ArrowDown');
    esperar('↓ otra vez: R9', T.estado.elegido === 'u-demo-eco');
    tecla(el, 'ArrowUp');
    esperar('↑ vuelve a R14', T.estado.elegido === 'u-demo-juliet');
    T.elegir('u-demo-foxtrot', 'lista');
    tecla(el, 'ArrowRight');
    esperar('→ abre la parada en foco (la que sigue: 53)', T.estado.paradaAbierta === 900604, T.estado.paradaAbierta);
    tecla(el, 'ArrowRight');
    esperar('→ salta la que no tiene ubicación (54) y abre la 55', T.estado.paradaAbierta === 900606, T.estado.paradaAbierta);
    tecla(el, 'ArrowLeft');
    esperar('← vuelve a la 53', T.estado.paradaAbierta === 900604);
    tecla(el, 's');
    esperar('S sigue', T.estado.siguiendo === true);
    T.fijarFiltro({ texto: 'demo' });
    const input = documento.createElement('input');
    const eTexto = tecla(el, 's', input);
    esperar('con el foco en un campo de texto, las letras no hacen nada', T.estado.siguiendo === true && !eTexto.defaultPrevented);
    const e1 = tecla(el, 'Escape');
    esperar('Esc 1: cierra la tarjeta de la parada', T.estado.paradaAbierta === null && T.estado.siguiendo && e1.defaultPrevented);
    tecla(el, 'Escape');
    esperar('Esc 2: borra el texto del buscador', T.estado.filtro.texto === '' && T.estado.siguiendo);
    tecla(el, 'Escape');
    esperar('Esc 3: deja de seguir', !T.estado.siguiendo && T.estado.elegido === 'u-demo-foxtrot');
    tecla(el, 'Escape');
    esperar('Esc 4: deselecciona', T.estado.elegido === null);
    tecla(el, 'P');
    esperar('P: modo pared (clase r14t-pared)', T.estado.pared === true && el.classList.contains('r14t-pared'));
    tecla(el, 'Escape');
    esperar('Esc 5: sale del modo pared', T.estado.pared === false && !el.classList.contains('r14t-pared'));
    const eNada = tecla(el, 'Escape');
    esperar('Esc sin nada que deshacer: no hace nada', !eNada.defaultPrevented);
    tecla(el, 'd');
    esperar('D: 2D / 3D', T.estado.vista3d === false);
    tecla(el, 'D');
    tecla(el, '/');
    esperar('/: evento buscador', vistos.some(([e]) => e === 'buscador'));
    tecla(el, '?');
    esperar('?: ayuda', T.estado.ayuda === true);
    tecla(el, 'Escape');
    esperar('Esc cierra la ayuda primero', T.estado.ayuda === false);
    T.elegir('u-demo-alfa', 'lista');
    tecla(el, 'F');
    esperar('F: toda la flota (deselecciona)', T.estado.elegido === null && ultimo('seleccion').origen === 'flota');
    tecla(el, 'f');
    esperar('F sin elegido: orden de cámara "flota"', igual(ultimo('camara'), { orden: 'flota', dato: null }));
    const eCtrl = { key: 'f', target: el, defaultPrevented: false, ctrlKey: true, preventDefault() { this.defaultPrevented = true; } };
    el.disparar('keydown', eCtrl);
    esperar('Ctrl+F no se toca', !eCtrl.defaultPrevented);

    console.log('\n18. cerrar, volver a abrir, destruir');
    quitarV.forEach(q => q());
    const escuchasConVistas = R.__diagnostico().escuchas;
    R.cerrar();
    d = R.__diagnostico();
    esperar('cerrar: relojes en false, fuente detenida, el HTML queda', !d.abierta && !d.relojes.tic && !d.relojes.sondeo && !f.activa && raiz.children.length === 1, d.relojes);
    esperar('cerrar: no quedan escuchas en la raíz', escuchasDom === 0, escuchasDom);
    esperar('cerrar no desmonta panel ni mapa', d.escuchas === escuchasConVistas, d.escuchas);
    R.abrir();
    d = R.__diagnostico();
    esperar('abrir de nuevo: reanuda sin duplicar (misma raíz, fuente iniciada otra vez)', d.abierta && d.relojes.tic && raiz.children.length === 1 && f.iniciadas === 2 && raiz.children[0] === el, [raiz.children.length, f.iniciadas]);
    esperar('… y los datos siguen', igual(d.contadores, CONT_83), d.contadores);
    R.destruir();
    d = R.__diagnostico();
    esperar('destruir: escuchas 0, raíz vacía, relojes apagados', d.escuchas === 0 && raiz.children.length === 0 && !d.relojes.tic && !d.relojes.sondeo && !d.abierta, d);
    esperar('destruir: no quedan escuchas del DOM', escuchasDom === 0, escuchasDom);
}

console.log('\n19. Sin panel, sin mapa, solo una mitad');
{
    delete globalThis.R14TorrePanel; delete globalThis.R14TorreMapa;
    let raiz = documento.createElement('div');
    R.abrir({ raiz, fuente: fuenteDeMentira(escenario0()) });
    esperar('sin panel ni mapa: el cartel de error', raiz.children[0].textContent === 'No se pudo cargar la pantalla. Recargá la página.', raiz.children[0].textContent);
    R.destruir();
    vistasDeMentira();
    delete globalThis.R14TorrePanel;
    raiz = documento.createElement('div');
    R.abrir({ raiz, fuente: fuenteDeMentira(escenario0()) });
    const el = raiz.children[0];
    const cuerpo = el.children[0], escena = cuerpo && cuerpo.children[0], mapa = escena && escena.children[0];
    esperar('sin panel: armazón mínimo r14t-cuerpo > r14t-escena > r14t-mapa', cuerpo && cuerpo.classList.contains('r14t-cuerpo') && escena.classList.contains('r14t-escena') && mapa.classList.contains('r14t-mapa'));
    esperar('… y los contadores salen igual', igual(R.__diagnostico().contadores, CONT_83));
    R.destruir();
    const reg = vistasDeMentira();
    raiz = documento.createElement('div');
    R.abrir({ raiz, fuente: fuenteDeMentira(escenario0()), solo: 'panel' });
    esperar('solo=panel: no monta el mapa', reg.panel === 1 && reg.mapa === 0 && R.__diagnostico().mapa === null);
    R.destruir();
    raiz = documento.createElement('div');
    R.abrir({ raiz, fuente: fuenteDeMentira(escenario0()), solo: 'mapa' });
    esperar('solo=mapa: no monta el panel, sí el mapa', reg.panel === 1 && reg.mapa === 1 && raiz.children[0].children[0].classList.contains('r14t-cuerpo'));
    R.destruir();
    delete globalThis.R14TorreMapa;
    vistasDeMentira(); delete globalThis.R14TorreMapa;
    raiz = documento.createElement('div');
    R.abrir({ raiz, fuente: fuenteDeMentira(escenario0()) });
    esperar('sin mapa: el área del mapa lo dice', /No se pudo cargar el mapa/.test(raiz.children[0].textContent), raiz.children[0].textContent);
    R.destruir();
}

console.log('\n20. La fuente real (con fetch, localStorage y socket de mentira)');
{
    const guardado = {};
    globalThis.localStorage = { getItem: k => (k in guardado ? guardado[k] : null), setItem: (k, v) => { guardado[k] = String(v); }, removeItem: k => { delete guardado[k]; } };
    globalThis.location = { origin: 'http://prueba.local' };
    const pedidos = [];
    let contestar = () => ({ status: 200, ok: true, json: () => Promise.resolve(escenario0()) });
    globalThis.fetch = (url, op) => { pedidos.push({ url, op }); return Promise.resolve(contestar()); };
    const emitidos = [];
    const manejadores = {};
    const sock = { connected: true, on(ev, fn) { (manejadores[ev] = manejadores[ev] || []).push(fn); }, off(ev, fn) { manejadores[ev] = (manejadores[ev] || []).filter(x => x !== fn); }, emit(ev, d) { emitidos.push([ev, d]); }, disconnect() { this.cerrado = true; } };
    globalThis.io = () => sock;
    const espera = (n) => new Promise(r => setTimeout(r, n));

    (async () => {
        // sin token
        vistasDeMentira();
        let raiz = documento.createElement('div');
        R.abrir({ raiz });
        await espera(20);
        esperar('sin token: "sin_sesion" sin pedir nada', R.__diagnostico().conexion === 'sin_sesion' && pedidos.length === 0, [R.__diagnostico().conexion, pedidos.length]);
        R.destruir();

        guardado['r14.authToken'] = 'token-de-prueba';
        raiz = documento.createElement('div');
        R.abrir({ raiz });
        await espera(30);
        let d = R.__diagnostico();
        esperar('con token: pide /api/v1/torre/en-vivo con Bearer', pedidos.length === 1 && pedidos[0].url === 'http://prueba.local/api/v1/torre/en-vivo' && pedidos[0].op.headers.Authorization === 'Bearer token-de-prueba' && pedidos[0].op.cache === 'no-store', pedidos[0] && pedidos[0].url);
        esperar('fuente real: datos y conexión ok', d.fuente === 'real' && d.conexion === 'ok' && igual(d.contadores, CONT_83), [d.conexion, d.contadores]);
        esperar('socket propio: manda torre:mirar con el token y escucha los avisos', emitidos.some(([e, x]) => e === 'torre:mirar' && x.ver === true && x.token === 'token-de-prueba')
            && ['torre:posicion', 'torre:app', 'stop:updated', 'route:updated', 'trip:updated', 'trip:created', 'trip:deleted', 'trips:bulkDeleted', 'torre:rechazo', 'connect', 'disconnect'].every(ev => (manejadores[ev] || []).length === 1));
        // stop:updated por socket
        manejadores['stop:updated'][0]({ stop: { id: 900105, routeId: 9001, status: 'COMPLETED' } });
        esperar('stop:updated por socket llega al núcleo', R.__diagnostico().contadores.paradasHechas === 32);
        // route:updated: pide fresco a los 500 ms (y junta)
        manejadores['route:updated'][0]({}); manejadores['trip:updated'][0]({});
        await espera(650);
        esperar('route:updated + trip:updated = un solo pedido ?fresco=1', pedidos.length === 2 && /\?fresco=1$/.test(pedidos[1].url), pedidos.map(p => p.url));
        // entre dos frescos pasan al menos 2 s
        manejadores['trip:created'][0]({});
        await espera(700);
        esperar('otro fresco enseguida espera (2 s entre frescos)', pedidos.length === 2, pedidos.length);
        await espera(1500);
        esperar('… y sale después', pedidos.length === 3 && /\?fresco=1$/.test(pedidos[2].url), pedidos.length);
        // 500: error y reintento
        contestar = () => ({ status: 500, ok: false, json: () => Promise.resolve({ error: 'x' }) });
        R.__diagnostico();
        manejadores['trip:deleted'][0]({});
        await espera(2600);
        esperar('500 -> conexión "error"', R.__diagnostico().conexion === 'error', R.__diagnostico().conexion);
        // 401: sin sesión y deja de pedir
        contestar = () => ({ status: 401, ok: false, json: () => Promise.resolve({ error: 'x' }) });
        const n401 = pedidos.length;
        manejadores['trips:bulkDeleted'][0]({});
        await espera(2600);
        esperar('401 -> "sin_sesion"', R.__diagnostico().conexion === 'sin_sesion' && pedidos.length === n401 + 1, [R.__diagnostico().conexion, pedidos.length - n401]);
        manejadores['route:updated'][0]({});
        await espera(2600);
        esperar('… y deja de pedir', pedidos.length === n401 + 1, pedidos.length - n401);
        // torre:rechazo
        R.destruir();
        esperar('destruir: torre:mirar { ver: false }, saca los manejadores y cierra el socket propio',
            emitidos.some(([e, x]) => e === 'torre:mirar' && x.ver === false) && Object.keys(manejadores).every(k => manejadores[k].length === 0) && sock.cerrado === true);
        delete globalThis.io; delete globalThis.fetch;

        await probarDemo();
        terminar();
    })().catch(e => { console.log('MAL: excepción', e); process.exit(1); });
}

// ─────────────────────────────── 3. Contra la demo (paquete E) ───────────────────────────────

async function probarDemo() {
    console.log('\n21. Contra r14-torre-demo.js (paquete E)');
    const ruta = path.join(__dirname, '../public/js/r14-torre-demo.js');
    if (!fs.existsSync(ruta)) { console.log('  AVISO todavía no existe r14-torre-demo.js: no se comprobó contra la demo'); return; }
    try { require(ruta); } catch (e) { console.log('  AVISO r14-torre-demo.js no se pudo cargar (' + e.message + '): no se comprobó contra la demo'); return; }
    const Demo = globalThis.R14TorreDemo;
    if (!Demo || typeof Demo.escenarioEn !== 'function') { console.log('  AVISO r14-torre-demo.js no expone escenarioEn: no se comprobó contra la demo'); return; }

    const filas = [
        [0, { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 31, paradasTotal: 90 }],
        [30, { todos: 10, enViaje: 8, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 32, paradasTotal: 90 }],
        [75, { todos: 10, enViaje: 8, conAviso: 4, sinSenal: 2, sinSalir: 1, terminaron: 1, paradasHechas: 33, paradasTotal: 90 }],
        [130, { todos: 10, enViaje: 9, conAviso: 4, sinSenal: 2, sinSalir: 0, terminaron: 1, paradasHechas: 34, paradasTotal: 90 }],
        [175, { todos: 10, enViaje: 9, conAviso: 5, sinSenal: 2, sinSalir: 0, terminaron: 1, paradasHechas: 34, paradasTotal: 90 }],
    ];
    const conDemo = (t, op) => {
        vistasDeMentira();
        let r;
        try { r = Demo.escenarioEn(t, op || {}); } catch (e) { return { error: e.message }; }
        const raiz = documento.createElement('div');
        R.abrir({ raiz, fuente: fuenteDeMentira(r), demo: true });
        const d = R.__diagnostico();
        R.destruir();
        return d;
    };
    for (const [t, esperado] of filas) {
        const d = conDemo(t);
        esperar('t=' + t + ': ' + [esperado.todos, esperado.enViaje, esperado.conAviso, esperado.sinSenal, esperado.sinSalir, esperado.terminaron].join(' / ') + ' · ' + esperado.paradasHechas + ' de 90',
            !d.error && igual(d.contadores, esperado), d.error || d.contadores);
        if (t === 0) esperar('t=0: orden R14, R9, R15, R5, R12, R3, R7, CDI, R18', igual(d.orden, ORDEN_83), d.orden);
    }
    const d25 = conDemo(0, { flota: 25 });
    esperar('flota=25: 25 / 23 / 5 / 3 / 1 / 1 · 166 de 450', !d25.error && igual(d25.contadores, { todos: 25, enViaje: 23, conAviso: 5, sinSenal: 3, sinSalir: 1, terminaron: 1, paradasHechas: 166, paradasTotal: 450 }), d25.error || d25.contadores);
}

function terminar() {
    console.log(todo ? '\nTODO OK' : '\nHAY FALLAS');
    if (!todo) process.exitCode = 1;
}
