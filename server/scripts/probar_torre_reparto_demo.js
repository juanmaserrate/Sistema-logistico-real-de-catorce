/**
 * Prueba las funciones puras y los datos inventados de la vista de un reparto
 * (server/public/js/r14-torre-reparto.js). Node puro: sin base, sin red.
 *
 *   node server/scripts/probar_torre_reparto_demo.js   -> termina en "TODO OK"
 */
'use strict';

const path = require('path');
require(path.join(__dirname, '../public/js/r14-torre-reparto.js'));
const { puras: P, crearDemo } = globalThis.R14TorreReparto;

let todo = true;
const esperar = (que, ok, detalle) => {
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};

const T0 = Date.parse('2031-03-12T11:00:00.000Z');       // 08:00 de Buenos Aires
const MIN = 60000, iso = t => new Date(t).toISOString();
const LAT = -34.8, LNG = -58.4, M_LAT = 1 / 111195;      // grados de latitud por metro
const p = (min, m, kmh) => [LAT + m * M_LAT, LNG, T0 + min * MIN, kmh == null ? null : kmh];
const base = extra => Object.assign({ esHoy: false, estado: 'terminado', viajes: [], paradas: [], recorrido: [], enVivo: null }, extra);
const forma = l => l && l.tramos.map(x => x.tipo + ' ' + (x.desde - T0) / MIN + '-' + (x.hasta - T0) / MIN).join(', ');

console.log('\nTextos y horas');
esperar('hora de Buenos Aires', P.hora(T0) === '08:00' && P.hora(T0, true) === '08:00:00', P.hora(T0));
esperar('hace 8 s / 3 min / 1 h 05 min', P.hace(8.9) === 'hace 8 s' && P.hace(185) === 'hace 3 min' && P.hace(3900) === 'hace 1 h 05 min', [P.hace(8.9), P.hace(185), P.hace(3900)]);
esperar('frescura en los bordes', [120, 121, 300, 301, null].map(P.frescuraDe).join() === 'al_dia,atrasado,atrasado,sin_datos,sin_datos', null);
const vivo = (causa, late, nivel) => ({ salud: { causa, late }, senal: { nivel } });
esperar('GPS cortado con el celular vivo: no es «al día»', P.frescuraVisible(vivo('gps_cortado', true, 'sin_senal'), 30) === 'atrasado' && P.frescuraVisible(vivo('ok', true, 'buena'), 30) === 'al_dia', null);
esperar('parado y sin latido 7 min: al día; sin señal: sin datos', P.frescuraVisible(vivo('ok', false, 'buena'), 420) === 'al_dia' && P.frescuraVisible(vivo('no_responde', false, 'sin_senal'), 420) === 'sin_datos', null);
esperar('dia siguiente a fin de mes y de anio', P.sumarDias('2026-12-31', 1) === '2027-01-01' && P.sumarDias('2026-03-01', -1) === '2026-02-28', null);
esperar('a las 22 de Buenos Aires sigue siendo el mismo dia', P.diaDe(Date.parse('2031-03-13T01:00:00Z')) === '2031-03-12', null);

console.log('\nLinea de tiempo');
// anda 2 min, quieto 5 min, hueco de 10 min, anda 1 min
const rec = [
    { tipo: 'gps', puntos: [p(0, 0, 30), p(1, 500, 30), p(2, 1000, 0), p(4, 1005, 0), p(7, 998, 0)] },
    { tipo: 'hueco', texto: 'Sin GPS 10 min', puntos: [p(7, 998, 0), p(17, 5000, 30)] },
    { tipo: 'gps', puntos: [p(17, 5000, 30), p(18, 5500, 30)] },
];
const pts = P.aplanar(rec);
esperar('aplanar no repite los extremos', pts.length === 7 && pts.filter(x => x.hueco).length === 1 && pts[5].hueco, pts);
let l = P.armarLinea(base({ recorrido: rec }), pts, null);
esperar('andando / detenido / sin GPS / andando', forma(l) === 'andando 0-2, detenido 2-7, sin_gps 7-17, andando 17-18', forma(l));
l = P.armarLinea(base({ recorrido: [{ tipo: 'gps', puntos: [p(0, 0), p(1, 500), p(2, 505), p(3, 1000)] }] }), null, null);
esperar('un semaforo de 1 min no cuenta como detenido', forma(l) === 'andando 0-3', forma(l));
l = P.armarLinea(base({ recorrido: [{ tipo: 'gps', puntos: [p(0, 0), p(20, 100), p(21, 600)] }] }), null, null);
esperar('20 min callado y corrido 100 m = detenido', forma(l) === 'detenido 0-20, andando 20-21', forma(l));
l = P.armarLinea(base({ viajes: [{ inicio: iso(T0), fin: iso(T0 + 60 * MIN) }] }), null, null);
esperar('viaje sin ningun punto = todo sin GPS', forma(l) === 'sin_gps 0-60', forma(l));
l = P.armarLinea(base({ viajes: [{ inicio: iso(T0 - 5 * MIN), fin: iso(T0 + 30 * MIN) }], recorrido: rec }), null, null);
esperar('antes del primer punto y despues del ultimo', /^sin_gps -5-0, /.test(forma(l)) && /sin_gps 18-30$/.test(forma(l)), forma(l));
esperar('sin nada: null', P.armarLinea(base({}), null, null) === null, null);
const hoy = salud => base({ esHoy: true, estado: 'en_viaje', recorrido: rec, enVivo: { salud } });
l = P.armarLinea(hoy({ frescura: 'al_dia', causa: 'ok' }), null, T0 + 28 * MIN);
esperar('hoy, quieto pero vivo (late): detenido, no sin GPS', /detenido 18-28$/.test(forma(l)), forma(l));
l = P.armarLinea(hoy({ frescura: 'al_dia', causa: 'gps_cortado' }), null, T0 + 28 * MIN);
esperar('hoy, late pero el GPS se corto: sin GPS', /sin_gps 18-28$/.test(forma(l)), forma(l));
l = P.armarLinea(hoy({ frescura: 'sin_datos', causa: 'no_responde' }), null, T0 + 28 * MIN);
esperar('hoy, no responde: sin GPS', /sin_gps 18-28$/.test(forma(l)), forma(l));
l = P.armarLinea(hoy({ frescura: 'al_dia', causa: 'ok' }), null, T0 + 18 * MIN + 8000);
esperar('hoy, dato de hace 8 s: sigue como venia', l.tramos.length === 4 && l.tramos[3].tipo === 'andando', forma(l));
esperar('marcas de hora: pocas y redondas', (() => { const m = P.marcasDeHora(T0 + 7 * MIN, T0 + 8 * 60 * MIN); return m.length <= 12 && m.every(t => t % (15 * MIN) === 0); })(), null);

console.log('\nDonde estaba a tal hora');
const en = min => P.dondeEstaba(pts, T0 + min * MIN);
const m = d => Math.round((d.lat - LAT) / M_LAT);
esperar('entre dos puntos', m(en(0.5)) === 250 && !en(0.5).aprox && Math.round(en(0.5).rumbo) === 0, en(0.5));
esperar('justo en un punto', m(en(1)) === 500 && en(1).i === 1 && en(1).kmh === 30, en(1));
esperar('en medio del hueco: aproximado y sin velocidad', m(en(12)) === 2999 && en(12).aprox && en(12).kmh === null, en(12));
esperar('antes del primero y despues del ultimo', m(en(-5)) === 0 && en(-5).aprox && m(en(99)) === 5500 && en(99).aprox, [en(-5), en(99)]);
esperar('detenido conserva el rumbo con que venia', Math.round(en(6).rumbo) === 0, en(6));
esperar('sin puntos: null; con uno solo: ese', P.dondeEstaba([], T0) === null && P.dondeEstaba([pts[0]], T0 + MIN).i === 0, null);
esperar('rumbo al este = 90', Math.round(P.rumboEntre({ lat: LAT, lng: LNG }, { lat: LAT, lng: LNG + .01 })) === 90, null);

console.log('\nParadas');
const par = (id, orden, ordenPlan, estado, x) => Object.assign({ id, routeId: 1, orden, ordenPlan, estado, esDeposito: false, llegada: null, salida: null }, x);
esperar('mover UNA parada marca solo esa', Array.from(P.fueraDeOrden([par(1, 1, 1, 'entregada'), par(6, 2, 6, 'entregada'), par(2, 3, 2, 'entregada'), par(3, 4, 3, 'entregada'), par(4, 5, 4, 'pendiente')])).join() === '6', null);
esperar('en orden: ninguna; dos viajes no se mezclan', P.fueraDeOrden([par(1, 5, 5, 'entregada'), par(2, 1, 1, 'entregada', { routeId: 2 })]).size === 0, null);
const e1 = par(1, 1, 1, 'entregada', { llegada: iso(T0 + 10 * MIN), salida: iso(T0 + 20 * MIN) });
esperar('la parada a lo largo del dia', [5, 10, 19, 20].map(x => P.estadoParadaEn(e1, T0 + x * MIN, [])).join() === 'pendiente,en_parada,en_parada,entregada' && P.estadoParadaEn(e1, null, []) === 'entregada', null);
const e2 = par(2, 2, 2, 'no_entregada');
esperar('sin horas: usa el evento', P.estadoParadaEn(e2, T0, [{ paradaId: 2, tipo: 'no_entrega', t: iso(T0 + 5 * MIN) }]) === 'pendiente' && P.estadoParadaEn(e2, T0 + 6 * MIN, [{ paradaId: 2, tipo: 'no_entrega', t: iso(T0 + 5 * MIN) }]) === 'no_entregada', null);

console.log('\nDatos inventados');
for (const [caso, cerrado] of [['bueno', false], ['bueno', true], ['rafagas', false], ['rafagas', true], ['vacio', true]]) {
    const r = crearDemo(caso, '2031-03-12', cerrado), pl = P.aplanar(r.recorrido);
    const li = P.armarLinea(r, pl, r.esHoy ? Date.parse(r.servidorAhora) : null);
    const seguidos = li.tramos.every((x, i) => x.hasta > x.desde && (!i || x.desde === li.tramos[i - 1].hasta)) && li.tramos[0].desde === li.desde && li.tramos[li.tramos.length - 1].hasta === li.hasta;
    console.log('  %s%s: %j', caso, cerrado ? ' (cerrado)' : '', r.resumen);
    esperar('la barra no tiene agujeros ni se pisa', seguidos, forma(li));
    esperar('ningun punto ni parada en el futuro', pl.every(x => x.t <= Date.parse(r.servidorAhora)) && r.paradas.every(x => !x.salida || x.salida <= r.servidorAhora), null);
    esperar('en vivo solo si es hoy', !!r.enVivo === r.esHoy, null);
}
const b = crearDemo('bueno', '2031-03-12', true).resumen, f = crearDemo('rafagas', '2031-03-12', true).resumen, v = crearDemo('vacio', '2031-03-12', true).resumen;
esperar('bueno sin huecos, rafagas con muchos, vacio con 3 puntos', b.cortes === 0 && f.cortes >= 6 && v.puntos === 3 && b.pctConGps > 95 && f.pctConGps < 70, [b, f, v]);
esperar('fuera de orden en la demo: solo la movida', P.fueraDeOrden(crearDemo('bueno', '2031-03-12', true).paradas).size === 1, null);

console.log(todo ? '\nTODO OK' : '\nHAY FALLAS');
process.exit(todo ? 0 : 1);
