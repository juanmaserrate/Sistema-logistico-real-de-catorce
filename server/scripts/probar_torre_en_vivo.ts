process.env.DATABASE_URL = 'postgresql://prueba:prueba@127.0.0.1:1/no_usar_la_base';
/**
 * Prueba la Torre de Control 3D del lado del servidor (src/torreEnVivo.ts):
 * reglas puras, señal, frases, armado, sockets y el endpoint con una base de
 * mentira. No abre la base ni sale a la red (solo un servidor en 127.0.0.1).
 *
 *   cd server && npx ts-node scripts/probar_torre_en_vivo.ts
 *
 * Casos: Doc 01 §5 (1-61, el 59 cambiado por C11) + los agregados de PLAN 9.A.
 * 58 (tsc) y 59 (las otras pruebas) se corren aparte: ver PLAN 9.0.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
    edadDelPunto, puntoMostrable, estadoDeMovimiento, contarCortes, ralearRastro,
    estadoDeParada, resumenDeParadas, elegirViajeActual, distanciaYEta, situacionDe,
    calidadDeSenal, avisoDePosicion, armarEnVivo, crearPresenciaApp, registrarRutasTorre,
    textoDeMotivo, viajeDeRuta, textoDistancia, textoEta, textoMinutos,
    PuntoVivo, EntradaCalidad, ParadaTorre, ViajeTorre, RespuestaTorre, Movimiento,
} from '../src/torreEnVivo';
import { distanciaMetros } from '../src/gpsLotes';
import { DEPOSITO } from '../src/salidaReal';

let todo = true;
let cuantos = 0;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    cuantos++;
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const titulo = (t: string) => console.log('\n' + t);

const ahora = new Date('2026-12-14T13:05:20.412Z');
const ms = ahora.getTime();
const hace = (seg: number) => new Date(ms - seg * 1000);
const isoHace = (seg: number) => hace(seg).toISOString();

/** Un punto: seg = cuantos segundos atras (hora del GPS); llego `demora` s despues. */
function P(seg: number, lat: number, lng: number, extra: Partial<PuntoVivo> = {}, demora = 1): PuntoVivo {
    const t = hace(seg);
    return {
        deviceId: 'cel1', deviceLabel: null, driverId: 'd1', routeId: 1,
        lat, lng, acc: 8, spd: null, hdg: null,
        t, recibido: new Date(t.getTime() + demora * 1000), activo: true,
        ...extra,
    };
}
/** Fila de DeviceLocation como la devuelve $queryRaw. */
function F(seg: number, lat: number, lng: number, extra: any = {}, demora = 1): any {
    const t = hace(seg);
    return {
        deviceId: 'cel1', deviceLabel: null, driverId: 'd1', routeId: 1,
        latitude: lat, longitude: lng, accuracy: 8, speed: null, heading: null,
        timestamp: t, createdAt: new Date(t.getTime() + demora * 1000), isActive: true,
        ...extra,
    };
}
/** ~metros hacia el norte, en grados de latitud. */
const N = (m: number) => m / 111320;
const BASE = { lat: -34.8, lng: -58.4 };

/** Una tanda andando: `cuantos` puntos cada `cada` s a `mps`, el ultimo hace `ultimoSeg`. */
function andando(cuantos: number, cada: number, mps: number, ultimoSeg: number, extra: Partial<PuntoVivo> = {}, conVel = true): PuntoVivo[] {
    const out: PuntoVivo[] = [];
    for (let i = 0; i < cuantos; i++) {
        const atras = cuantos - 1 - i;
        out.push(P(ultimoSeg + atras * cada, BASE.lat - N(atras * cada * mps), BASE.lng, { spd: conVel ? mps : null, ...extra }));
    }
    return out;
}

// ═══════════════════════════ Antigüedad y filtros ═══════════════════════════
titulo('1-4. Antigüedad y filtros');
esperar('1. GPS 25 s atrás, llegó hace 1 s -> 1', edadDelPunto(ahora, hace(25), hace(1)) === 1, edadDelPunto(ahora, hace(25), hace(1)));
esperar('2. punto de hace 5 min llegado recién -> 300', edadDelPunto(ahora, hace(300), hace(0)) === 300, edadDelPunto(ahora, hace(300), hace(0)));
esperar('3. GPS 20 s en el futuro -> nunca negativo', edadDelPunto(ahora, hace(-20), hace(-19)) === 0, edadDelPunto(ahora, hace(-20), hace(-19)));
esperar('4. mostrable: 8 sí, 50 sí, 51 no, null sí, (0,0) no, lat 95 no',
    puntoMostrable({ lat: -34.8, lng: -58.4, acc: 8 }) && puntoMostrable({ lat: -34.8, lng: -58.4, acc: 50 })
    && !puntoMostrable({ lat: -34.8, lng: -58.4, acc: 51 }) && puntoMostrable({ lat: -34.8, lng: -58.4, acc: null })
    && !puntoMostrable({ lat: 0, lng: 0, acc: 5 }) && !puntoMostrable({ lat: 95, lng: -58.4, acc: 5 }));

// ═══════════════════════════ Movimiento ═══════════════════════════
titulo('5-10. Movimiento');
{
    const m5 = estadoDeMovimiento(andando(30, 2, 30 / 3.6, 2), null, ahora);
    esperar('5. cada 2 s a 30 km/h, último hace 2 s -> en_movimiento, andando', m5.estado === 'en_movimiento' && m5.venia === 'andando' && m5.desde === null, m5);
    // Anda y frena: ultimos 4 puntos a 0,5 m/s dentro de 10 m, y 4 min de silencio
    const fr = andando(20, 2, 10, 240 + 8 + 2).concat([
        P(246, BASE.lat + N(3), BASE.lng, { spd: 0.5 }), P(244, BASE.lat + N(4), BASE.lng, { spd: 0.5 }),
        P(242, BASE.lat + N(5), BASE.lng, { spd: 0.5 }), P(240, BASE.lat + N(6), BASE.lng, { spd: 0.5 }),
    ]);
    const m6 = estadoDeMovimiento(fr, null, ahora);
    const desde6 = m6.desde ? m6.desde.getTime() : 0;
    esperar('6. frena y 4 min callado -> detenido, quieto, desde ≈ el tramo quieto',
        m6.estado === 'detenido' && m6.venia === 'quieto' && desde6 >= hace(252).getTime() && desde6 <= hace(240).getTime(), m6);
    const m7 = estadoDeMovimiento(andando(20, 2, 40 / 3.6, 45), null, ahora);
    esperar('7. a 40 km/h y 45 s callado -> sin_datos, andando', m7.estado === 'sin_datos' && m7.venia === 'andando', m7);
    const m8a = estadoDeMovimiento(andando(30, 2, 30 / 3.6, 2, {}, false), null, ahora);
    const fr8 = fr.map((p) => ({ ...p, spd: null }));
    const m8b = estadoDeMovimiento(fr8, null, ahora);
    esperar('8. sin velocidad (spd null): da lo mismo que 5 y 6', m8a.estado === 'en_movimiento' && m8a.venia === 'andando'
        && m8b.estado === 'detenido' && m8b.venia === 'quieto', { m8a, m8b });
    const ult9 = P(1800, BASE.lat, BASE.lng, { spd: 0 });
    const m9 = estadoDeMovimiento([], ult9, ahora);
    esperar('9. sin recientes, último hace 30 min a 0 m/s -> detenido desde ese punto',
        m9.estado === 'detenido' && !!m9.desde && m9.desde.getTime() === ult9.t.getTime(), m9);
    const m10 = estadoDeMovimiento([], null, ahora);
    esperar('10. sin ningún punto -> sin_datos, venia null', m10.estado === 'sin_datos' && m10.venia === null, m10);
    const mSem = estadoDeMovimiento(andando(10, 2, 10, 4).concat([P(2, BASE.lat + N(1), BASE.lng, { spd: 0.3 })]), null, ahora);
    esperar('   semáforo: en vivo y lento -> detenido', mSem.estado === 'detenido', mSem);
}

// ═══════════════════════════ Calidad de señal ═══════════════════════════
const mov = (estado: any, venia: any, desdeSeg: number | null) => ({ estado, venia, desde: desdeSeg === null ? null : isoHace(desdeSeg) });
function E(x: Partial<EntradaCalidad>): EntradaCalidad {
    return {
        estadoUnidad: 'en_viaje', ahora, hayPuntosHoy: true, sinDatosSeg: 2,
        movimiento: mov('en_movimiento', 'andando', null), appConectada: true,
        ultimaMarca: null, ultimaSenal: hace(2),
        precisionM: 8, ritmoSeg: 2, demoraSeg: 1, puntosUltMin: 29, cortes: 0, intervaloSeg: 2,
        finDelDia: null, delDia: null,
        ...x,
    };
}
titulo('11-24. Calidad de señal (Doc 01 §5)');
{
    const s11 = calidadDeSenal(E({ estadoUnidad: 'terminado', finDelDia: new Date('2026-12-14T15:20:00.000Z') }));
    esperar('11. terminado -> no_aplica "Terminó a las 12:20"', s11.nivel === 'no_aplica' && s11.causa === 'terminado' && s11.detalle === 'Terminó a las 12:20' && s11.texto === '—', s11);
    const s12 = calidadDeSenal(E({ hayPuntosHoy: false, sinDatosSeg: null, ultimaSenal: null, movimiento: mov('sin_datos', null, null) }));
    esperar('12. en curso y nunca mandó -> sin_senal/nunca', s12.nivel === 'sin_senal' && s12.causa === 'nunca' && s12.detalle === 'Hoy no mandó ubicación', s12);
    const s13 = calidadDeSenal(E({ sinDatosSeg: 25 * 60, ultimaSenal: hace(25 * 60), ultimaMarca: hace(3 * 60), movimiento: mov('detenido', 'quieto', 25 * 60) }));
    esperar('13. marcó 22 min después de la última señal -> sin_senal/sin_gps', s13.nivel === 'sin_senal' && s13.causa === 'sin_gps'
        && s13.detalle === 'Marcó una parada hace 3 min pero no manda ubicación desde hace 25 min: GPS apagado, permiso quitado o ahorro de batería', s13);
    const s14a = calidadDeSenal(E({ sinDatosSeg: 240, ultimaSenal: hace(240), movimiento: mov('sin_datos', 'andando', null) }));
    const s14b = calidadDeSenal(E({ sinDatosSeg: 240, ultimaSenal: hace(240), movimiento: mov('sin_datos', 'andando', null), appConectada: false }));
    esperar('14. venía andando, 4 min callado: app -> sin_gps; sin app -> cortado',
        s14a.nivel === 'sin_senal' && s14a.causa === 'sin_gps' && s14a.detalle === 'Venía andando y hace 4 min que no llega nada · la app sigue conectada'
        && s14b.nivel === 'sin_senal' && s14b.causa === 'cortado' && s14b.detalle === 'Venía andando y hace 4 min que no llega nada', { s14a, s14b });
    const s15 = calidadDeSenal(E({ sinDatosSeg: 45, ultimaSenal: hace(45), movimiento: mov('sin_datos', 'andando', null) }));
    esperar('15. venía andando, 45 s -> debil/demorado', s15.nivel === 'debil' && s15.causa === 'demorado' && s15.detalle === 'Hace 45 s que no llega un punto', s15);
    const s16 = calidadDeSenal(E({ sinDatosSeg: 420, ultimaSenal: hace(420), movimiento: mov('detenido', 'quieto', 420), precisionM: 12, ritmoSeg: null, puntosUltMin: 0 }));
    esperar('16. detenido 7 min, app, precisión 12 -> buena o excelente, detenido (no el gris)',
        (s16.nivel === 'buena' || s16.nivel === 'excelente') && s16.causa === 'detenido'
        && s16.detalle === 'Detenido hace 7 min · la app está conectada · precisión 12 m', s16);
    const s17 = calidadDeSenal(E({ sinDatosSeg: 420, ultimaSenal: hace(420), movimiento: mov('detenido', 'quieto', 420), precisionM: 8, ritmoSeg: null, appConectada: false }));
    esperar('17. detenido 7 min sin app -> como mucho buena', s17.nivel === 'buena' && s17.causa === 'detenido' && s17.detalle === 'Detenido hace 7 min · precisión 8 m', s17);
    const s18a = calidadDeSenal(E({ sinDatosSeg: 22 * 60, movimiento: mov('detenido', 'quieto', 22 * 60), appConectada: false }));
    const s18b = calidadDeSenal(E({ sinDatosSeg: 22 * 60, movimiento: mov('detenido', 'quieto', 22 * 60) }));
    esperar('18. detenido 22 min: sin app debil, con app buena', s18a.nivel === 'debil' && s18b.nivel === 'buena'
        && s18b.causa === 'detenido_largo' && s18b.detalle === 'Detenido hace 22 min', { s18a, s18b });
    const s19a = calidadDeSenal(E({ sinDatosSeg: 52 * 60, movimiento: mov('detenido', 'quieto', 52 * 60), appConectada: false }));
    const s19b = calidadDeSenal(E({ sinDatosSeg: 52 * 60, movimiento: mov('detenido', 'quieto', 52 * 60) }));
    esperar('19. detenido 52 min: sin app sin_senal, con app debil', s19a.nivel === 'sin_senal' && s19b.nivel === 'debil'
        && s19b.detalle === 'Detenido hace 52 min, sin novedades', { s19a, s19b });
    const s20 = calidadDeSenal(E({}));
    esperar('20. en vivo, 8 m, 1 s, sin cortes, ritmo 2 -> excelente', s20.nivel === 'excelente' && s20.causa === 'ok'
        && s20.detalle === 'Llega un punto cada 2 s · precisión 8 m' && s20.texto === 'Excelente' && s20.esperadosUltMin === 30, s20);
    const s21 = calidadDeSenal(E({ precisionM: 28 }));
    esperar('21. en vivo, 28 m -> buena', s21.nivel === 'buena' && s21.causa === 'impreciso' && s21.detalle === 'Precisión 28 m', s21);
    const s22 = calidadDeSenal(E({ precisionM: 45 }));
    esperar('22. en vivo, 45 m -> debil/impreciso', s22.nivel === 'debil' && s22.causa === 'impreciso', s22);
    const s23 = calidadDeSenal(E({ demoraSeg: 40 }));
    esperar('23. 40 s de atraso -> debil/atrasado', s23.nivel === 'debil' && s23.causa === 'atrasado' && s23.detalle === 'Los puntos llegan con 40 s de atraso', s23);
    const s24 = calidadDeSenal(E({ cortes: 2 }));
    esperar('24. 2 cortes en 6 min -> debil/cortes', s24.nivel === 'debil' && s24.causa === 'cortes', s24);
}
titulo('25. contarCortes');
{
    const conHueco = [P(100, BASE.lat, BASE.lng), P(98, BASE.lat + N(10), BASE.lng), P(58, BASE.lat + N(410), BASE.lng), P(56, BASE.lat + N(420), BASE.lng)];
    const quieto = [P(400, BASE.lat, BASE.lng), P(100, BASE.lat + N(5), BASE.lng)];
    esperar('25. hueco de 40 s con 400 m cuenta 1; 5 min quieto cuenta 0', contarCortes(conHueco) === 1 && contarCortes(quieto) === 0,
        [contarCortes(conHueco), contarCortes(quieto)]);
}

titulo('5.4 fila por fila (PLAN)');
{
    const f1 = calidadDeSenal(E({ estadoUnidad: 'terminado', finDelDia: new Date('2026-12-14T15:20:00.000Z') }));
    esperar('fila 1: terminado', f1.nivel === 'no_aplica' && f1.causa === 'terminado', f1);
    const f2a = calidadDeSenal(E({ estadoUnidad: 'sin_iniciar', precisionM: 28 }));
    esperar('fila 2a: sin_iniciar en vivo -> nivel en vivo (buena/impreciso)', f2a.nivel === 'buena' && f2a.causa === 'impreciso', f2a);
    const f2b = calidadDeSenal(E({ estadoUnidad: 'sin_iniciar', sinDatosSeg: 52 * 60, movimiento: mov('detenido', 'quieto', 52 * 60) }));
    esperar('fila 2b: sin_iniciar, quieto, app -> buena/detenido', f2b.nivel === 'buena' && f2b.causa === 'detenido'
        && f2b.detalle === 'Detenido hace 52 min · la app está conectada', f2b);
    const f2c1 = calidadDeSenal(E({ estadoUnidad: 'sin_iniciar', sinDatosSeg: 52 * 60, movimiento: mov('detenido', 'quieto', 52 * 60), appConectada: false }));
    const f2c2 = calidadDeSenal(E({ estadoUnidad: 'sin_iniciar', hayPuntosHoy: false, sinDatosSeg: null, ultimaSenal: null, movimiento: mov('sin_datos', null, null) }));
    const f2c3 = calidadDeSenal(E({ estadoUnidad: 'sin_iniciar', sinDatosSeg: 300, movimiento: mov('sin_datos', 'andando', null) }));
    esperar('fila 2c: sin_iniciar en otro caso -> no_aplica "Todavía no arrancó" (nunca sin_senal ni debil)',
        [f2c1, f2c2, f2c3].every((s) => s.nivel === 'no_aplica' && s.causa === 'sin_arrancar' && s.detalle === 'Todavía no arrancó'), [f2c1, f2c2, f2c3]);
    const f3a = calidadDeSenal(E({ hayPuntosHoy: false, sinDatosSeg: null, ultimaSenal: null, ultimaMarca: hace(12 * 60), movimiento: mov('sin_datos', null, null) }));
    esperar('fila 3: sin puntos y con marca -> sin_gps', f3a.nivel === 'sin_senal' && f3a.causa === 'sin_gps'
        && f3a.detalle === 'Marcó una parada hace 12 min pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería', f3a);
    const f4 = calidadDeSenal(E({ sinDatosSeg: 15 * 60, ultimaSenal: hace(15 * 60), ultimaMarca: hace(4 * 60), movimiento: mov('detenido', 'quieto', 15 * 60) }));
    esperar('fila 4: marca 11 min después de la señal -> sin_gps', f4.causa === 'sin_gps' && f4.nivel === 'sin_senal', f4);
    const f4no = calidadDeSenal(E({ sinDatosSeg: 15 * 60, ultimaSenal: hace(15 * 60), ultimaMarca: hace(6 * 60), movimiento: mov('detenido', 'quieto', 15 * 60) }));
    esperar('fila 4: marca 9 min después -> no aplica la fila 4', f4no.causa !== 'sin_gps', f4no);
    const f5 = calidadDeSenal(E({ sinDatosSeg: 91, movimiento: mov('sin_datos', 'andando', null) }));
    const f6 = calidadDeSenal(E({ sinDatosSeg: 21, movimiento: mov('sin_datos', 'andando', null) }));
    const f6b = calidadDeSenal(E({ sinDatosSeg: 90, movimiento: mov('sin_datos', 'andando', null) }));
    esperar('fila 5 (91 s) y fila 6 (21 s y 90 s)', f5.nivel === 'sin_senal' && f6.nivel === 'debil' && f6.causa === 'demorado' && f6b.causa === 'demorado', [f5, f6, f6b]);
    const f7 = calidadDeSenal(E({ sinDatosSeg: 41 * 60, movimiento: mov('detenido', 'quieto', 41 * 60) }));
    const f8 = calidadDeSenal(E({ sinDatosSeg: 16 * 60, movimiento: mov('detenido', 'quieto', 16 * 60) }));
    const f9 = calidadDeSenal(E({ sinDatosSeg: 14 * 60, movimiento: mov('detenido', 'quieto', 14 * 60), ritmoSeg: null }));
    esperar('filas 7, 8 y 9 con app (41, 16 y 14 min)', f7.nivel === 'debil' && f7.causa === 'detenido_largo'
        && f8.nivel === 'buena' && f8.causa === 'detenido_largo' && f9.causa === 'detenido' && f9.nivel === 'excelente', [f7, f8, f9]);
    const f9b = calidadDeSenal(E({ sinDatosSeg: 300, movimiento: mov('detenido', 'quieto', 300), precisionM: 45, ritmoSeg: null }));
    esperar('fila 9 con precisión 45: no baja de Buena (C2: parado hasta 15 min nunca débil)', f9b.nivel === 'buena' && f9b.causa === 'detenido', f9b);
    const f9c = calidadDeSenal(E({ sinDatosSeg: 300, movimiento: mov('detenido', 'quieto', 300), precisionM: 45, ritmoSeg: null, appConectada: false }));
    esperar('fila 9 sin app y precisión 45: Buena', f9c.nivel === 'buena' && f9c.causa === 'detenido', f9c);
    const vivoParado = calidadDeSenal(E({ sinDatosSeg: 3, movimiento: mov('detenido', 'quieto', 600), ritmoSeg: null }));
    esperar('parado con puntos que siguen llegando = en vivo (filas 10-12, no "detenido")', vivoParado.nivel === 'excelente' && vivoParado.causa === 'ok', vivoParado);
    const f10r = calidadDeSenal(E({ ritmoSeg: 7 }));
    esperar('fila 11: ritmo lento (7 s > 3 × 2) -> buena/ritmo_bajo', f10r.nivel === 'buena' && f10r.causa === 'ritmo_bajo', f10r);
    const f11c = calidadDeSenal(E({ cortes: 1 }));
    esperar('fila 11: 1 corte -> buena/ok', f11c.nivel === 'buena' && f11c.causa === 'ok', f11c);
    const textos = [calidadDeSenal(E({})).texto, calidadDeSenal(E({ precisionM: 28 })).texto, calidadDeSenal(E({ precisionM: 45 })).texto, s(f5), s(f1)];
    function s(x: any) { return x.texto; }
    esperar('senal.texto: Excelente, Buena, Débil, Sin señal, —', textos.join('|') === 'Excelente|Buena|Débil|Sin señal|—', textos);
}

// ═══════════════════════════ Paradas ═══════════════════════════
function stop(id: number, seq: number, status: string, extra: any = {}): any {
    return {
        id, sequence: seq, plannedSequence: extra.plannedSequence !== undefined ? extra.plannedSequence : seq, status,
        actualArrival: extra.actualArrival || null, actualDeparture: extra.actualDeparture || null,
        isReturnToBase: !!extra.isReturnToBase, ruta: null,
        reasonCode: extra.reasonCode || null, retryCount: extra.retryCount || 0, retryLog: extra.retryLog || null,
        llegadaLat: extra.llegadaLat === undefined ? null : extra.llegadaLat, llegadaLng: extra.llegadaLng === undefined ? null : extra.llegadaLng,
        client: { name: extra.name || 'P' + id, address: extra.address || null,
            latitude: extra.lat === undefined ? -34.8 - id / 100000 : extra.lat, longitude: extra.lng === undefined ? -58.4 : extra.lng },
    };
}
const DEP = { name: 'REAL DE CATORCE', lat: DEPOSITO.lat, lng: DEPOSITO.lng, isReturnToBase: true };
const paradasR6 = () => [
    stop(55014, 1, 'COMPLETED', { name: 'JI 912', lat: -34.8265, lng: -58.4011, actualArrival: '2026-12-14T10:31:05.000Z', actualDeparture: '2026-12-14T10:38:40.000Z', llegadaLat: -34.8265, llegadaLng: -58.4007 }),
    stop(55015, 2, 'COMPLETED', { name: 'EP 24', lat: -34.82105, lng: -58.3976, actualArrival: '2026-12-14T10:52:10.000Z', actualDeparture: '2026-12-14T11:03:30.000Z', llegadaLat: -34.8174, llegadaLng: -58.3976 }),
    stop(55016, 3, 'UNDELIVERABLE', { name: 'ES 5', lat: -34.8152, lng: -58.3941, actualArrival: '2026-12-14T11:20:00.000Z', actualDeparture: '2026-12-14T11:22:15.000Z', reasonCode: 'local_cerrado' }),
    stop(55017, 4, 'PENDING', { name: 'EP 61', lat: -34.8071, lng: -58.3899, plannedSequence: 5 }),
    stop(55018, 5, 'PENDING', { name: 'CEC 801', lat: null, lng: null, plannedSequence: 6 }),
    stop(55019, 6, 'RETRY', { name: 'JI 905', lat: -34.8102, lng: -58.3925, plannedSequence: 4, retryCount: 1, retryLog: [{ at: '2026-12-14T11:40:00Z', reason: 'pidio_mas_tarde' }] }),
    stop(55020, 7, 'PENDING', DEP),
];
const par = (lista: any[]): ParadaTorre[] => viajeDeRuta({ id: 1, stops: lista, trip: {} }).paradas;

titulo('26-32. Paradas');
{
    const e = ['PENDING', 'ARRIVED', 'COMPLETED', 'UNDELIVERABLE', 'RETRY', 'completed', 'retry', 'RARO', null].map(estadoDeParada);
    esperar('26. los 5 estados, minúsculas y desconocido', e.join(',') === 'pendiente,en_parada,entregada,no_entregada,pospuesta,entregada,pospuesta,pendiente,pendiente', e);
    const r27 = resumenDeParadas(par(paradasR6()));
    const c = r27.conteo;
    esperar('27. R6: 6/2/1/1, hechas 3, faltan 3, sinUbicar 1, siguiente 55017',
        c.total === 6 && c.entregadas === 2 && c.noEntregadas === 1 && c.pospuestas === 1 && c.hechas === 3 && c.faltan === 3
        && c.sinUbicar === 1 && r27.siguienteId === 55017 && r27.actualId === null, r27);
    const r28 = resumenDeParadas(par([stop(1, 1, 'COMPLETED'), stop(2, 2, 'UNDELIVERABLE'), stop(3, 3, 'PENDING')]));
    esperar('28. la siguiente no es una no_entregada', r28.siguienteId === 3, r28);
    const r29 = resumenDeParadas(par([stop(1, 1, 'COMPLETED'), stop(2, 2, 'PENDING', { lat: null, lng: null }), stop(3, 3, 'PENDING')]));
    esperar('29. la siguiente puede no tener coordenadas', r29.siguienteId === 2 && r29.conteo.sinUbicar === 1, r29);
    const r30 = resumenDeParadas(par([stop(1, 1, 'COMPLETED'), stop(2, 2, 'ARRIVED', { actualArrival: isoHace(100) }), stop(3, 3, 'PENDING'), stop(4, 4, 'PENDING')]));
    esperar('30. con una en_parada: actual esa, siguiente la primera pendiente', r30.actualId === 2 && r30.siguienteId === 3 && r30.conteo.enParada === 1, r30);
    const r31a = resumenDeParadas(par([stop(1, 1, 'COMPLETED'), stop(2, 2, 'UNDELIVERABLE'), stop(9, 3, 'PENDING', DEP)]));
    const r31b = resumenDeParadas(par([stop(1, 1, 'COMPLETED'), stop(2, 2, 'UNDELIVERABLE'), stop(9, 3, 'COMPLETED', DEP)]));
    esperar('31. solo queda el depósito -> siguiente el depósito; resuelto -> null', r31a.siguienteId === 9 && r31b.siguienteId === null, [r31a, r31b]);
    esperar('32. el depósito no suma en total, hechas ni faltan', r31a.conteo.total === 2 && r31a.conteo.hechas === 2 && r31a.conteo.faltan === 0
        && r31b.conteo.total === 2 && r31b.conteo.hechas === 2, [r31a.conteo, r31b.conteo]);
    const ps = par(paradasR6());
    esperar('   el depósito va al final de la lista', ps[ps.length - 1].esDeposito === true);
    const p16 = ps.filter((p) => p.id === 55016)[0], p19 = ps.filter((p) => p.id === 55019)[0], p15 = ps.filter((p) => p.id === 55015)[0];
    esperar('   motivo en castellano (no_entregada y pospuesta), ordenPlan, marcadaLejos',
        p16.motivo === 'Local cerrado' && p19.motivo === 'Pidieron volver más tarde' && p19.ordenPlan === 4 && p19.intentos === 1
        && p15.marcadaLejos === true && (p15.marcadaAM as number) > 300 && ps[0].marcadaLejos === false && ps[3].motivo === null, [p16, p19, p15]);
}

// ═══════════════════════════ Viajes ═══════════════════════════
function ruta(id: number, extra: any = {}): any {
    return {
        id, tripId: extra.tripId === undefined ? id + 1000 : extra.tripId, status: extra.status || 'PLANNED', driverId: extra.driverId || 'd1',
        actualStartTime: extra.actualStartTime || null, actualEndTime: extra.actualEndTime || null, reorderedAt: extra.reorderedAt || null,
        driver: extra.driver || { id: extra.driverId || 'd1', username: 'chofer1', fullName: 'CHOFER UNO', role: 'DRIVER' },
        vehicle: extra.vehicle === undefined ? { plate: 'AA111AA' } : extra.vehicle,
        trip: extra.trip === undefined ? { id: id + 1000, reparto: 'R' + (id % 30), businessUnit: 'SAE', driver: 'CHOFER UNO', vehicle: null,
            auxiliar: null, auxiliar2: null, auxiliar3: null, status: 'PENDING', vuelta: extra.vuelta === undefined ? 1 : extra.vuelta, rutas: null, isManual: false } : extra.trip,
        stops: extra.stops || [stop(id * 10 + 1, 1, 'PENDING'), stop(id * 10 + 2, 2, 'PENDING')],
    };
}
titulo('33-36. Viajes');
{
    const v33 = [
        viajeDeRuta(ruta(1, { actualStartTime: isoHace(9000), actualEndTime: isoHace(5000), vuelta: 1 })),
        viajeDeRuta(ruta(2, { vuelta: 2, stops: [stop(21, 1, 'COMPLETED', { actualArrival: isoHace(600) }), stop(22, 2, 'PENDING')] })),
        viajeDeRuta(ruta(3, { vuelta: 3 })),
    ];
    esperar('33. [terminado, sin iniciar con marcadas, sin iniciar] -> el del medio, sinFichar',
        elegirViajeActual(v33) === 2 && v33[1].estado === 'en_curso' && v33[1].sinFichar === true && v33[0].estado === 'terminado' && v33[2].estado === 'sin_iniciar', v33.map((v) => [v.routeId, v.estado, v.sinFichar]));
    const v34 = [
        viajeDeRuta(ruta(4, { actualStartTime: isoHace(3000), stops: [stop(41, 1, 'COMPLETED', { actualArrival: isoHace(2000) })] })),
        viajeDeRuta(ruta(5, { actualStartTime: isoHace(4000), stops: [stop(51, 1, 'COMPLETED', { actualArrival: isoHace(100) })] })),
    ];
    esperar('34. dos en curso -> el de actividad más nueva', elegirViajeActual(v34) === 5, elegirViajeActual(v34));
    const v35 = [viajeDeRuta(ruta(7, { vuelta: 2 })), viajeDeRuta(ruta(6, { vuelta: 1 })), viajeDeRuta(ruta(8, { vuelta: null }))];
    esperar('35. ninguno arrancó -> el de menor vuelta', elegirViajeActual(v35) === 6, elegirViajeActual(v35));
    const r36 = [
        ruta(10, { actualStartTime: isoHace(20000), actualEndTime: isoHace(9000), stops: [stop(101, 1, 'COMPLETED', { actualArrival: isoHace(15000) })] }),
        ruta(11, { actualStartTime: isoHace(8000), actualEndTime: isoHace(2000), vuelta: 2, stops: [stop(111, 1, 'COMPLETED', { actualArrival: isoHace(5000) })] }),
    ];
    esperar('36a. todos terminados -> el que cerró último', elegirViajeActual(r36.map(viajeDeRuta)) === 11);
    const a36 = armarEnVivo({ rutas: r36, ultimos: [], recientes: [], sueltos: [], usuariosExtra: [], conectados: [], cortesDelDia: null, gps: { intervaloMs: 2000, distanciaM: 5 } }, ahora);
    const u36 = a36.repartos[0];
    esperar('36b. la unidad queda terminado, situación y señal "Terminó a las …"', u36.estado === 'terminado' && u36.viajeActual === 11
        && u36.situacion.codigo === 'terminado' && u36.situacion.texto === 'Terminó a las ' + horaBA(hace(2000)) && u36.senal.nivel === 'no_aplica'
        && u36.viajes[0].routeId === 10, u36);
    const r37 = ruta(12, { trip: { id: 1012, reparto: 'R12', businessUnit: 'SAE', driver: 'X', vehicle: null, auxiliar: ' PEREZ  LUIS ', auxiliar2: '', auxiliar3: null, status: 'PENDING', vuelta: 1, rutas: ['R12', 'CIC 1'], isManual: false } });
    const v37 = viajeDeRuta(r37);
    esperar('   rutas del viaje desde Trip.rutas', v37.rutas.join('|') === 'R12|CIC 1');
    const a37 = armarEnVivo({ rutas: [r37], ultimos: [], recientes: [], sueltos: [], usuariosExtra: [], conectados: [], cortesDelDia: null, gps: { intervaloMs: 2000, distanciaM: 5 } }, ahora);
    esperar('   auxiliares no vacíos y sin espacios de más', a37.repartos[0].auxiliares.join('|') === 'PEREZ LUIS', a37.repartos[0].auxiliares);
}
function horaBA(d: Date): string {
    const b = new Date(d.getTime() - 3 * 3600000);
    const h = b.getUTCHours(), m = b.getUTCMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}

// ═══════════════════════════ Distancia, situación y rastro ═══════════════════════════
titulo('37-42. Distancia, situación y rastro');
{
    const d37 = distanciaYEta({ lat: -34.81234, lng: -58.39121 }, { lat: -34.8071, lng: -58.3899 });
    esperar('37. 595 m (±2) y 2 min', d37.distanciaM !== null && Math.abs(d37.distanciaM - 595) <= 2 && d37.etaMin === 2, d37);
    const d38 = distanciaYEta({ lat: -34.81, lng: -58.39 }, { lat: null, lng: null });
    esperar('38. destino sin coordenadas -> null', d38.distanciaM === null && d38.etaMin === null, d38);
    const viaje = viajeDeRuta(ruta(20, { actualStartTime: isoHace(5000), stops: [
        stop(201, 1, 'COMPLETED', { lat: -34.80, lng: -58.40, actualArrival: isoHace(3000) }),
        stop(202, 2, 'PENDING', { name: 'EP 24', lat: -34.79, lng: -58.40 }),
        stop(203, 3, 'PENDING', { name: 'EP 30', lat: -34.70, lng: -58.40 }),
    ] }));
    const mDet = (seg: number): Movimiento => ({ estado: 'detenido', venia: 'quieto', desde: hace(seg) });
    const mAnd: Movimiento = { estado: 'en_movimiento', venia: 'andando', desde: null };
    const enDep = situacionDe({ estado: 'en_viaje', posicion: { lat: DEPOSITO.lat + N(100), lng: DEPOSITO.lng }, movimiento: mDet(300), viaje }, ahora);
    const viajeMarcado = viajeDeRuta(ruta(21, { actualStartTime: isoHace(5000), stops: [stop(211, 1, 'ARRIVED', { name: 'JI 9', actualArrival: isoHace(6 * 60 + 10) }), stop(212, 2, 'PENDING')] }));
    const enPar = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.6, lng: -58.3 }, movimiento: mAnd, viaje: viajeMarcado }, ahora);
    const sinMarcar = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.79 + N(80), lng: -58.40 }, movimiento: mDet(120), viaje }, ahora);
    const camino = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.80, lng: -58.40 }, movimiento: mAnd, viaje }, ahora);
    const det = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.75, lng: -58.30 }, movimiento: mDet(4 * 60 + 30), viaje }, ahora);
    esperar('39. depósito / parada marcada / sin marcar / en camino / detenido',
        enDep.codigo === 'en_deposito' && enDep.texto === 'En el depósito'
        && enPar.codigo === 'en_parada' && enPar.texto === 'En JI 9 hace 6 min' && enPar.paradaId === 211
        && sinMarcar.codigo === 'en_parada_sin_marcar' && sinMarcar.texto === 'Parece estar en EP 24 (sin marcar)' && sinMarcar.paradaId === 202
        && camino.codigo === 'en_camino' && camino.paradaId === 202 && /^En camino a EP 24 · 1,1 km · unos 4 min$/.test(camino.texto)
        && det.codigo === 'detenido' && det.texto === 'Detenido hace 4 min', [enDep, enPar, sinMarcar, camino, det]);
    esperar('   C6: desde de en_parada = llegada; sin_marcar y detenido = movimiento.desde; el resto null',
        enPar.desde === viajeMarcado.paradas[0].llegada && sinMarcar.desde === hace(120).toISOString() && det.desde === hace(270).toISOString()
        && enDep.desde === null && camino.desde === null, [enPar.desde, sinMarcar.desde, det.desde]);
    const sinPos = situacionDe({ estado: 'en_viaje', posicion: null, movimiento: { estado: 'sin_datos', venia: null, desde: null }, viaje: viajeMarcado }, ahora);
    esperar('   sin posición -> "Sin ubicación hoy"', sinPos.codigo === 'sin_posicion' && sinPos.texto === 'Sin ubicación hoy' && sinPos.desde === null, sinPos);
    const sinCoord = viajeDeRuta(ruta(22, { actualStartTime: isoHace(5000), stops: [stop(221, 1, 'PENDING', { name: 'CEC 801', lat: null, lng: null })] }));
    const sc = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.6, lng: -58.3 }, movimiento: mAnd, viaje: sinCoord }, ahora);
    esperar('   en camino a una parada sin coordenadas -> "En camino a CEC 801"', sc.texto === 'En camino a CEC 801', sc);

    const r40 = ralearRastro(andando(180, 2, 30 / 3.6, 1));
    let sep = true, orden = true;
    for (let i = 1; i < r40.length; i++) {
        if (distanciaMetros(r40[i - 1], r40[i]) < 30 - 0.01) sep = false;
        if (r40[i].t <= r40[i - 1].t) orden = false;
    }
    esperar('40. 180 puntos a 30 km/h -> ≤ 50, ≥ 30 m, en orden, el último el más nuevo',
        r40.length > 0 && r40.length <= 50 && sep && orden && r40[r40.length - 1].t === hace(1).getTime(), { n: r40.length, sep, orden });
    const temblor: PuntoVivo[] = [];
    for (let i = 0; i < 60; i++) temblor.push(P(120 - i * 2, BASE.lat + N((i % 5) * 2 - 4), BASE.lng, { spd: 0 }));
    esperar('41. 60 puntos temblando en 8 m -> 1 puntito', ralearRastro(temblor).length === 1, ralearRastro(temblor).length);
    const malos = [P(10, BASE.lat + N(500), BASE.lng, { acc: 80 }), P(5, BASE.lat, BASE.lng, { acc: 10 })];
    const r42 = ralearRastro(malos);
    esperar('42. ignora los de precisión 80 m', r42.length === 1 && r42[0].lat === BASE.lat, r42);
}

titulo('Frases (PLAN 5.5) y motivos');
{
    esperar('"1 min" · "unos 3 min"', textoEta(1) === '1 min' && textoEta(3) === 'unos 3 min', [textoEta(1), textoEta(3)]);
    esperar('"595 m" · "1,2 km" · "999 m" · "1,0 km"', textoDistancia(595) === '595 m' && textoDistancia(1234) === '1,2 km'
        && textoDistancia(999) === '999 m' && textoDistancia(1000) === '1,0 km', [textoDistancia(1234), textoDistancia(1000)]);
    esperar('"7 min" · "1 h 05 min" · "2 h 40 min"', textoMinutos(7.9) === '7 min' && textoMinutos(65) === '1 h 05 min' && textoMinutos(160) === '2 h 40 min',
        [textoMinutos(7.9), textoMinutos(65), textoMinutos(160)]);
    const v = viajeDeRuta(ruta(30, { actualStartTime: isoHace(5000), stops: [stop(301, 1, 'ARRIVED', { name: 'EP 7', actualArrival: isoHace(20) })] }));
    const recien = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.6, lng: -58.3 }, movimiento: { estado: 'detenido', venia: 'quieto', desde: hace(20) }, viaje: v }, ahora);
    esperar('"En EP 7 recién"', recien.texto === 'En EP 7 recién', recien.texto);
    const v2 = viajeDeRuta(ruta(31, { actualStartTime: isoHace(9000), stops: [stop(311, 1, 'ARRIVED', { name: 'EP 8', actualArrival: isoHace(65 * 60 + 5) })] }));
    const larga = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.6, lng: -58.3 }, movimiento: { estado: 'detenido', venia: 'quieto', desde: hace(3900) }, viaje: v2 }, ahora);
    esperar('"En EP 8 hace 1 h 05 min"', larga.texto === 'En EP 8 hace 1 h 05 min', larga.texto);
    const v3 = viajeDeRuta(ruta(32, { actualStartTime: isoHace(5000), stops: [stop(321, 1, 'PENDING', { name: 'EP 9', lat: -34.6, lng: -58.3 + 0.0001 })] }));
    const cerca = situacionDe({ estado: 'en_viaje', posicion: { lat: -34.6, lng: -58.3 }, movimiento: { estado: 'en_movimiento', venia: 'andando', desde: null }, viaje: v3 }, ahora);
    esperar('"En camino a EP 9 · 9 m · 1 min"', cerca.texto === 'En camino a EP 9 · 9 m · 1 min', cerca.texto);
    const codigos: Array<[any, string]> = [
        ['no_habia_nadie', 'No había nadie'], ['local_cerrado', 'Local cerrado'], ['direccion_incorrecta', 'Dirección incorrecta'],
        ['rechaza_recepcion', 'Rechazó la recepción'], ['sin_lugar_descarga', 'No pudo estacionar o descargar'], ['calle_cortada', 'Calle cortada'],
        ['pidio_mas_tarde', 'Pidieron volver más tarde'], ['otro', 'Otro motivo'], ['sin_motivo', 'Sin motivo cargado'],
        ['', 'Sin motivo cargado'], [null, 'Sin motivo cargado'], ['sin_personal', 'Sin personal'], ['CERRADO', 'CERRADO'],
    ];
    const malos = codigos.filter(([c, t]) => textoDeMotivo(c) !== t).map(([c]) => [c, textoDeMotivo(c)]);
    esperar('textoDeMotivo: los 9 códigos, vacío y desconocidos', malos.length === 0, malos);
}

// ═══════════════════════════ Armado completo ═══════════════════════════
// El ejemplo del Doc 01 §2.2: R6 andando, CDI parado en una escuela, R14 sin GPS
const A = '0b6f6a52-3c1e-4d0a-9a51-2f1d7c3e8a10', B = '7d2c9e11-88aa-4b7f-b0c3-51e6a9f4d2c7', C = 'c41a7b90-5f3d-4e21-8d6a-0a9b3c2d1e4f';
const X = 'e9f0a1b2-0000-4c3d-9e8f-777766665555';
function ejemplo(): any {
    const usr = (id: string, username: string, fullName: string) => ({ id, username, fullName, role: 'DRIVER' });
    const tr = (id: number, reparto: string, bu: string, driver: string, extra: any = {}) => ({
        id, reparto, businessUnit: bu, driver, vehicle: null, auxiliar: null, auxiliar2: null, auxiliar3: null,
        status: 'OUT_OF_PLANT', vuelta: 1, rutas: [reparto], isManual: false, ...extra });
    const rutas = [
        { id: 9123, tripId: 15234, status: 'IN_PROGRESS', driverId: A, actualStartTime: new Date('2026-12-14T09:40:12.000Z'), actualEndTime: null,
          reorderedAt: new Date('2026-12-14T11:30:00.000Z'), driver: usr(A, 'reparto6', 'Gomez Carlos'), vehicle: { plate: 'AB123CD' },
          trip: tr(15234, 'R6', 'SAE BROWN', 'GOMEZ CARLOS', { auxiliar: 'PEREZ LUIS' }), stops: paradasR6() },
        { id: 9125, tripId: 15236, status: 'COMPLETED', driverId: B, actualStartTime: new Date('2026-12-14T09:10:00.000Z'), actualEndTime: new Date('2026-12-14T12:20:30.000Z'),
          reorderedAt: null, driver: usr(B, 'martin_lopez', 'Lopez Martin'), vehicle: { plate: 'AE456FG' },
          trip: tr(15236, 'R22', 'SAE BROWN', 'LOPEZ MARTIN', { status: 'COMPLETED' }),
          stops: [stop(55060, 1, 'COMPLETED', { name: 'EP 12', actualArrival: '2026-12-14T10:02:00.000Z' }), stop(55061, 2, 'COMPLETED', { name: 'JI 930', actualArrival: '2026-12-14T10:40:00.000Z' }),
                  stop(55062, 3, 'COMPLETED', { ...DEP, actualArrival: '2026-12-14T12:20:30.000Z' })] },
        { id: 9131, tripId: 15242, status: 'IN_PROGRESS', driverId: C, actualStartTime: new Date('2026-12-14T09:55:00.000Z'), actualEndTime: null,
          reorderedAt: null, driver: usr(C, 'reparto14', 'Diaz Raul'), vehicle: { plate: 'AD789HI' },
          trip: tr(15242, 'R14', 'SAE LOMAS', 'DIAZ RAUL'),
          stops: [stop(55201, 1, 'ARRIVED', { name: 'JI 915', lat: -34.7702, lng: -58.4051, actualArrival: '2026-12-14T12:53:00.000Z' }),
                  stop(55202, 2, 'PENDING', { name: 'EP 40', lat: -34.7655, lng: -58.4012 })] },
        { id: 9140, tripId: 15251, status: 'PLANNED', driverId: B, actualStartTime: null, actualEndTime: null,
          reorderedAt: null, driver: usr(B, 'martin_lopez', 'Lopez Martin'), vehicle: { plate: 'AE456FG' },
          trip: tr(15251, 'CDI', 'CDI', 'LOPEZ MARTIN', { vuelta: 2, status: 'PENDING' }),
          stops: [stop(55101, 1, 'ARRIVED', { name: 'CDI ARCO IRIS', lat: -34.7932, lng: -58.3748, actualArrival: '2026-12-14T12:59:10.000Z' }),
                  stop(55102, 2, 'PENDING', { name: 'CDI SOL NACIENTE', lat: -34.7881, lng: -58.3702 })] },
        // Un viaje manual con usuario: no va a repartos
        { id: 9150, tripId: 15260, status: 'PLANNED', driverId: 'manual-1', actualStartTime: null, actualEndTime: null, reorderedAt: null,
          driver: usr('manual-1', 'ruiz', 'Ruiz Pedro'), vehicle: null, trip: tr(15260, 'LIBRE', 'DESARROLLO', 'RUIZ PEDRO', { isManual: true, status: 'PENDING' }), stops: [] },
    ];
    // R6: 6 min de puntos cada 2 s a 8,9 m/s, el ultimo en (-34.81234, -58.39121) a las 13:05:18
    const recientes: any[] = [];
    const finR6 = new Date('2026-12-14T13:05:18.000Z');
    for (let i = 0; i < 180; i++) {
        const atras = i * 2;
        const t = new Date(finR6.getTime() - atras * 1000);
        if (t.getTime() < ms - 6 * 60000) break;
        recientes.push({ deviceId: 'r14_k3j9x0q2ab', deviceLabel: 'GOMEZ CARLOS', driverId: A, routeId: 9123,
            latitude: -34.81234 - N(atras * 8.9), longitude: -58.39121, accuracy: 8, speed: 8.9, heading: 147,
            timestamp: t, createdAt: new Date(t.getTime() + 1120), isActive: true });
    }
    // Celular sin viaje, parado en el deposito
    for (let i = 0; i < 3; i++) {
        const t = new Date(new Date('2026-12-14T13:04:50.000Z').getTime() - i * 60000);
        recientes.push({ deviceId: 'r14_zz91kq00aa', deviceLabel: 'Reparto 31', driverId: X, routeId: null,
            latitude: -34.83541, longitude: -58.42301, accuracy: 14, speed: 0, heading: 0, timestamp: t, createdAt: new Date(t.getTime() + 1000), isActive: true });
    }
    recientes.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
    const ultR6 = recientes.filter((r) => r.deviceId === 'r14_k3j9x0q2ab')[0];
    const ultimos = [
        { driverId: A, deviceId: ultR6.deviceId, deviceLabel: ultR6.deviceLabel, routeId: 9123, latitude: ultR6.latitude, longitude: ultR6.longitude,
          accuracy: 8, speed: 8.9, heading: 147, timestamp: ultR6.timestamp, createdAt: ultR6.createdAt, isActive: true,
          ultimaSenal: ultR6.timestamp, ultimaLlegada: ultR6.createdAt, ultimaPrecision: 8 },
        { driverId: B, deviceId: 'r14_p0m2n8v5cd', deviceLabel: 'LOPEZ MARTIN', routeId: 9140, latitude: -34.79336, longitude: -58.37495,
          accuracy: 12, speed: 0, heading: 0, timestamp: new Date('2026-12-14T12:58:40.000Z'), createdAt: new Date('2026-12-14T12:58:41.300Z'), isActive: true,
          ultimaSenal: new Date('2026-12-14T12:58:40.000Z'), ultimaLlegada: new Date('2026-12-14T12:58:41.300Z'), ultimaPrecision: 12 },
        { driverId: C, deviceId: null, deviceLabel: null, routeId: null, latitude: null, longitude: null, accuracy: null, speed: null, heading: null,
          timestamp: null, createdAt: null, isActive: null, ultimaSenal: null, ultimaLlegada: null, ultimaPrecision: null },
    ];
    const sueltos = [
        { id: 15260, reparto: 'LIBRE', driver: 'RUIZ PEDRO', vehicle: 'AC555XY', businessUnit: 'DESARROLLO', status: 'PENDING', isManual: true, linkedRoute: { id: 9150, driverId: 'manual-1' } },
        { id: 15270, reparto: 'R40', driver: null, vehicle: null, businessUnit: 'SAE', status: 'PENDING', isManual: false, linkedRoute: null },
        { id: 15271, reparto: 'R41', driver: 'ALGUIEN', vehicle: null, businessUnit: 'SAE', status: 'PENDING', isManual: false, linkedRoute: { id: 9160, driverId: null } },
    ];
    return {
        rutas, ultimos, recientes, sueltos,
        usuariosExtra: [{ id: X, username: 'reparto31', fullName: 'Reparto 31' }],
        conectados: [A, B],
        cortesDelDia: { 9123: { puntos: 5120, cortes: 1, seg: 240 }, 9125: { puntos: 3000, cortes: 1, seg: 90 }, 9131: { puntos: 0, cortes: 0, seg: 0 } },
        gps: { intervaloMs: 2000, distanciaM: 5 },
    };
}

titulo('43-51. Armado completo (armarEnVivo)');
let respEjemplo: RespuestaTorre;
{
    const r = armarEnVivo(ejemplo(), ahora);
    respEjemplo = r;
    const rs = r.resumen;
    const sumaSenal = rs.senal.excelente + rs.senal.buena + rs.senal.debil + rs.senal.sin_senal + rs.senal.no_aplica;
    esperar('43. 3 unidades y el resumen cierra', r.repartos.length === 3 && rs.enViaje + rs.sinIniciar + rs.terminados === rs.repartos
        && sumaSenal === rs.repartos && rs.paradas.hechas + rs.paradas.faltan === rs.paradas.total
        && rs.paradas.total === 12 && rs.paradas.hechas === 5 && rs.paradas.faltan === 7, rs);
    esperar('   orden R6, R14, CDI (número y después alfabético)', r.repartos.map((u) => u.reparto).join(',') === 'R6,R14,CDI', r.repartos.map((u) => u.reparto));
    const r6 = r.repartos[0], cdi = r.repartos[2], r14 = r.repartos[1];
    esperar('   R6: en camino a EP 61 · 595 m · unos 2 min, excelente, 29 puntos por minuto',
        r6.situacion.codigo === 'en_camino' && r6.situacion.texto === 'En camino a EP 61 · 595 m · unos 2 min' && r6.situacion.paradaId === 55017
        && r6.senal.nivel === 'excelente' && r6.senal.detalle === 'Llega un punto cada 2 s · precisión 8 m' && r6.senal.puntosUltMin === 29
        && r6.senal.esperadosUltMin === 30 && r6.posicion !== null && r6.posicion.edadSeg === 1 && r6.posicion.velocidadKmh === 32 && r6.posicion.rumbo === 147
        && r6.proxima !== null && r6.proxima.distanciaM === 595 && r6.proxima.etaMin === 2 && r6.viajes[0].reordenado === true
        && r6.chofer === 'GOMEZ CARLOS' && r6.usuarioApp === 'reparto6' && r6.vehiculo === 'AB123CD' && r6.auxiliares[0] === 'PEREZ LUIS'
        && r6.celular.appConectada === true && r6.celular.etiqueta === 'GOMEZ CARLOS' && r6.rastro.length > 0 && r6.rastro.length <= 50,
        { sit: r6.situacion, senal: r6.senal, pos: r6.posicion, prox: r6.proxima });
    esperar('   CDI: 2 viajes (R22 terminado primero), en parada "En CDI ARCO IRIS hace 6 min", detenido con buena señal',
        cdi.viajes.length === 2 && cdi.viajes[0].routeId === 9125 && cdi.viajeActual === 9140 && cdi.estado === 'en_viaje' && cdi.viajes[1].sinFichar === true
        && cdi.situacion.codigo === 'en_parada' && cdi.situacion.texto === 'En CDI ARCO IRIS hace 6 min' && cdi.situacion.desde === '2026-12-14T12:59:10.000Z'
        && cdi.senal.causa === 'detenido' && (cdi.senal.nivel === 'excelente' || cdi.senal.nivel === 'buena') && cdi.reparto === 'CDI'
        && cdi.proxima !== null && cdi.proxima.paradaId === 55102 && cdi.movimiento.estado === 'detenido' && cdi.movimiento.desde === '2026-12-14T12:58:40.000Z'
        && cdi.posicion !== null && cdi.posicion.edadSeg === 399 && cdi.rastro.length === 0,
        { sit: cdi.situacion, senal: cdi.senal, mov: cdi.movimiento });
    esperar('   R14: sin posición, sin_senal/sin_gps, celularesHoy 0',
        r14.posicion === null && r14.situacion.texto === 'Sin ubicación hoy' && r14.senal.nivel === 'sin_senal' && r14.senal.causa === 'sin_gps'
        && r14.senal.detalle === 'Marcó una parada hace 12 min pero hoy no mandó ubicación: GPS apagado, permiso quitado o ahorro de batería'
        && r14.celular.celularesHoy === 0 && r14.celular.deviceId === null && r14.proxima !== null && r14.proxima.distanciaM === null, { sit: r14.situacion, senal: r14.senal });
    esperar('   delDia suma dos rutas iniciadas (CDI: solo R22; 9140 sin iniciar no cuenta)',
        cdi.senal.delDia !== null && cdi.senal.delDia.puntos === 3000 && cdi.senal.delDia.cortes === 1 && cdi.senal.delDia.minSinDatos === 2
        && r6.senal.delDia !== null && r6.senal.delDia.minSinDatos === 4, [cdi.senal.delDia, r6.senal.delDia]);
    const e2 = ejemplo();
    e2.rutas[3].actualStartTime = new Date('2026-12-14T12:40:00.000Z');
    e2.cortesDelDia[9140] = { puntos: 480, cortes: 1, seg: 200 };
    const cdi2 = armarEnVivo(e2, ahora).repartos[2];
    esperar('   delDia con las dos rutas iniciadas: 3480 puntos, 2 cortes, 5 min', cdi2.senal.delDia !== null && cdi2.senal.delDia.puntos === 3480
        && cdi2.senal.delDia.cortes === 2 && cdi2.senal.delDia.minSinDatos === 5, cdi2.senal.delDia);
    const e3 = ejemplo(); e3.cortesDelDia = null;
    esperar('   delDia en null si no hay cortes del día', armarEnVivo(e3, ahora).repartos.every((u) => u.senal.delDia === null));
    esperar('   deposito y reglas en la respuesta', r.deposito.lat === DEPOSITO.lat && r.deposito.lng === DEPOSITO.lng && r.deposito.radioM === 300
        && r.reglas.radioParadaM === 150 && r.reglas.vivoSeg === 20 && r.reglas.demoradoSeg === 90 && r.reglas.quietoM === 15 && r.reglas.saltoM === 300
        && r.reglas.rastroMin === 6 && r.reglas.rastroEspacioM === 30 && r.reglas.rastroMax === 50 && r.reglas.alDiaSeg === 120 && r.reglas.atrasadoSeg === 300 && r.version === 1
        && r.gps.intervaloSeg === 2 && r.gps.distanciaM === 5 && r.servidorAhora === ahora.toISOString(), { deposito: r.deposito, reglas: r.reglas });
    esperar('   celular sin viaje en el depósito', r.celularesSinViaje.length === 1 && r.celularesSinViaje[0].clave === 'd-r14_zz91kq00aa'
        && r.celularesSinViaje[0].situacion.codigo === 'en_deposito' && r.celularesSinViaje[0].usuarioApp === 'reparto31'
        && r.celularesSinViaje[0].posicion.edadSeg === 29, r.celularesSinViaje);
    const vsc = r.viajesSinCelular.map((v) => v.tripId + ':' + v.motivo).sort().join(',');
    esperar('48. viajes sin celular: manual, sin_paradas, sin_usuario (el manual no está en repartos)', vsc === '15260:manual,15270:sin_paradas,15271:sin_usuario'
        && r.repartos.every((u) => u.driverId !== 'manual-1'), vsc);

    esperar('44. 22:30 del 14 en Buenos Aires -> dia 2026-12-14', armarEnVivo(ejemplo(), new Date('2026-12-15T01:30:00Z')).dia === '2026-12-14'
        && r.dia === '2026-12-14');

    // 45. Dos celulares del mismo chofer
    const e45 = ejemplo();
    for (let i = 0; i < 5; i++) {
        const t = new Date(ms - 200000 - i * 2000);
        e45.recientes.push({ deviceId: 'r14_viejo', deviceLabel: 'GOMEZ CARLOS', driverId: A, routeId: 9123, latitude: -34.70, longitude: -58.30,
            accuracy: 5, speed: 0, heading: null, timestamp: t, createdAt: new Date(t.getTime() + 500), isActive: true });
    }
    const u45 = armarEnVivo(e45, ahora).repartos[0];
    esperar('45. dos celulares, un chofer -> una unidad, celularesHoy 2, posición del más nuevo', u45.celular.celularesHoy === 2
        && u45.celular.deviceId === 'r14_k3j9x0q2ab' && u45.posicion !== null && u45.posicion.lat === -34.81234
        && armarEnVivo(e45, ahora).repartos.length === 3, u45.celular);
    esperar('46. celular con driverId sin ruta -> celularesSinViaje, no repartos',
        r.repartos.every((u) => u.driverId !== X) && r.celularesSinViaje[0].driverId === X);
    // 47. Punto sin driverId con la etiqueta = username de un chofer con ruta
    const e47 = ejemplo();
    e47.ultimos[2] = { ...e47.ultimos[2] };
    for (let i = 0; i < 4; i++) {
        const t = new Date(ms - 3000 - i * 2000);
        e47.recientes.push({ deviceId: 'r14_sin_id', deviceLabel: 'REPARTO14', driverId: null, routeId: null, latitude: -34.7705 - N(i * 18), longitude: -58.4051,
            accuracy: 9, speed: 9, heading: 0, timestamp: t, createdAt: new Date(t.getTime() + 800), isActive: true });
    }
    const a47 = armarEnVivo(e47, ahora);
    const u47 = a47.repartos.filter((u) => u.driverId === C)[0];
    esperar('47. punto sin driverId con etiqueta = username -> se le asigna', u47.celular.deviceId === 'r14_sin_id' && u47.posicion !== null
        && a47.celularesSinViaje.every((c) => c.deviceId !== 'r14_sin_id'), u47.celular);
    // 49. Cuenta de prueba
    const e49 = ejemplo();
    e49.rutas[0].driver = { ...e49.rutas[0].driver, username: 'juan' };
    esperar('49. cuenta "juan" -> dePrueba', armarEnVivo(e49, ahora).repartos[0].dePrueba === true && r.repartos[0].dePrueba === false);
    // 50. JSON limpio
    const malos: string[] = [];
    const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    const camposFecha = ['servidorAhora', 'hora', 'recibido', 'desde', 'llegada', 'salida', 'inicio', 'fin'];
    const recorrer = (v: any, ruta: string) => {
        if (v === undefined) { malos.push(ruta + ' undefined'); return; }
        if (typeof v === 'number' && !isFinite(v)) { malos.push(ruta + ' ' + v); return; }
        if (Array.isArray(v)) { v.forEach((x, i) => recorrer(x, ruta + '[' + i + ']')); return; }
        if (v && typeof v === 'object') {
            if (v instanceof Date) { malos.push(ruta + ' Date'); return; }
            for (const k of Object.keys(v)) {
                if (camposFecha.indexOf(k) >= 0 && v[k] !== null && !(typeof v[k] === 'string' && isoRe.test(v[k]))) malos.push(ruta + '.' + k + ' fecha ' + v[k]);
                recorrer(v[k], ruta + '.' + k);
            }
        }
    };
    for (const caso of [r, a47, armarEnVivo(e45, ahora)]) recorrer(caso, '$');
    esperar('50. sin NaN ni undefined, fechas ISO o null', malos.length === 0 && JSON.stringify(r).indexOf('NaN') < 0, malos.slice(0, 5));
    const json = JSON.stringify(r);
    const prohibidas = ['password', 'token', 'phone', 'telefono', 'photo', 'signature', 'observations'];
    const halladas = prohibidas.filter((k) => json.toLowerCase().indexOf('"' + k.toLowerCase()) >= 0);
    esperar('   la respuesta no tiene password, token, phone, telefono, photo, signature ni observations', halladas.length === 0, halladas);
}

titulo('51. Rendimiento');
{
    const rutas: any[] = [], recientes: any[] = [], ultimos: any[] = [];
    for (let u = 0; u < 25; u++) {
        const did = 'chofer-' + u;
        const stops: any[] = [];
        for (let s = 0; s < 25; s++) stops.push(stop(u * 100 + s + 1, s + 1, s < 10 ? 'COMPLETED' : 'PENDING', { name: 'Escuela ' + s, lat: -34.8 + s * 0.002, lng: -58.4 + u * 0.002, actualArrival: s < 10 ? isoHace(5000 - s * 300) : null }));
        stops.push(stop(u * 100 + 99, 26, 'PENDING', DEP));
        rutas.push(ruta(u + 1, { driverId: did, actualStartTime: isoHace(9000), driver: { id: did, username: 'reparto' + u, fullName: 'Chofer ' + u, role: 'DRIVER' }, stops }));
        for (let i = 0; i < 180; i++) {
            const t = hace(2 + i * 2);
            recientes.push({ deviceId: 'cel-' + u, deviceLabel: 'Chofer ' + u, driverId: did, routeId: u + 1, latitude: -34.8 - N(i * 18), longitude: -58.4 + u * 0.002,
                accuracy: 8, speed: 9, heading: 10, timestamp: t, createdAt: new Date(t.getTime() + 900), isActive: true });
        }
        ultimos.push({ ...recientes[recientes.length - 180], ultimaSenal: hace(2), ultimaLlegada: hace(1.1), ultimaPrecision: 8 });
    }
    const entrada = { rutas, ultimos, recientes, sueltos: [], usuariosExtra: [], conectados: [], cortesDelDia: {}, gps: { intervaloMs: 2000, distanciaM: 5 } };
    armarEnVivo(entrada, ahora);   // calentar
    const t0 = process.hrtime();
    let resp: RespuestaTorre | null = null;
    for (let i = 0; i < 20; i++) resp = armarEnVivo(entrada, ahora);
    const d = process.hrtime(t0);
    const prom = (d[0] * 1000 + d[1] / 1e6) / 20;
    const kb = JSON.stringify(resp).length / 1024;
    esperar('51. 25 × 25 paradas + 4.500 puntos: armarEnVivo < 50 ms (promedio ' + prom.toFixed(1) + ' ms), JSON < 300 KB (R4: ' + kb.toFixed(0) + ' KB)',
        prom < 50 && kb < 300 &&resp !== null && resp.repartos.length === 25, { prom, kb });
}

// ═══════════════════════════ Socket: un punto nuevo ═══════════════════════════
titulo('52-54. avisoDePosicion');
{
    const rec = (x: any) => ({ id: 'x', deviceId: 'cel9', deviceLabel: 'R9', driverId: 'd9', routeId: 77, latitude: -34.8, longitude: -58.4,
        accuracy: 8, speed: 8.9, heading: 147, timestamp: hace(2), createdAt: hace(1), capturedAt: hace(2), isActive: true, offRouteMeters: null, ...x });
    const a52 = avisoDePosicion(rec({}), ahora);
    esperar('52. speed 8,9 -> 32 km/h; heading 147 -> rumbo 147', a52.velocidadKmh === 32 && a52.rumbo === 147 && a52.mostrable === true
        && a52.edadSeg === 1 && a52.routeId === 77 && a52.driverId === 'd9' && a52.deviceId === 'cel9' && a52.hora === hace(2).toISOString(), a52);
    const a53 = avisoDePosicion(rec({ speed: 0.4, heading: 0 }), ahora);
    esperar('53. speed 0,4, heading 0 -> rumbo null', a53.rumbo === null && a53.velocidadKmh === 1, a53);
    const a54 = avisoDePosicion(rec({ accuracy: 80 }), ahora);
    esperar('54. accuracy 80 -> mostrable false', a54.mostrable === false && a54.precisionM === 80, a54);
    const claves = Object.keys(a52).sort().join(',');
    esperar('   el aviso tiene solo las claves del contrato', claves === 'deviceId,driverId,edadSeg,hora,lat,lng,mostrable,precisionM,recibido,routeId,rumbo,velocidadKmh', claves);
}

// ═══════════════════════════ Presencia de la app ═══════════════════════════
titulo('crearPresenciaApp');
{
    const pr = crearPresenciaApp();
    const e1 = pr.entrar('d1', 's1');
    const e2 = pr.entrar('d1', 's2');
    const s1 = pr.salir('d1', 's1');
    const sigue = pr.conectados().join(',');
    const s2 = pr.salirDeTodo('s2');
    esperar('dos sockets del mismo chofer: sale uno (sigue), sale el otro (se va)', e1 === true && e2 === false && s1 === false && sigue === 'd1'
        && s2.join(',') === 'd1' && pr.conectados().length === 0, { e1, e2, s1, sigue, s2 });
    pr.entrar('d2', 's3'); pr.entrar('d3', 's3');
    esperar('salirDeTodo de un socket con dos choferes', pr.salirDeTodo('s3').sort().join(',') === 'd2,d3' && pr.salirDeTodo('s3').length === 0);
    esperar('salir de un socket que no estaba -> false', pr.salir('nadie', 'zz') === false);
}

// ═══════════════════════════ Sockets y endpoint ═══════════════════════════
function ioFalso() {
    const emitidos: Array<{ sala: string; evento: string; datos: any }> = [];
    let alConectar: ((s: any) => void) | null = null;
    return {
        emitidos,
        on(ev: string, fn: any) { if (ev === 'connection') alConectar = fn; },
        to(sala: string) { return { emit(evento: string, datos: any) { emitidos.push({ sala, evento, datos }); } }; },
        conectar(id: string) {
            const h: Record<string, any> = {};
            const s: any = {
                id, salas: new Set<string>(['torre']), recibidos: [] as Array<{ evento: string; datos: any }>,
                on(ev: string, fn: any) { h[ev] = fn; },
                emit(evento: string, datos: any) { s.recibidos.push({ evento, datos }); },
                join(x: string) { s.salas.add(x); }, leave(x: string) { s.salas.delete(x); },
                disparar(ev: string, d?: any) { return Promise.resolve(h[ev] ? h[ev](d) : undefined); },
            };
            if (alConectar) alConectar(s);
            return s;
        },
    };
}
const esperarMs = (n: number) => new Promise((ok) => setTimeout(ok, n));

async function probarSockets() {
    titulo('torre:mirar y torre:app (io de mentira)');
    const io = ioFalso();
    const TOKENS: Record<string, { userId: string; role: string }> = { ofi: { userId: 'u1', role: 'TRAFICO' }, chofer: { userId: 'u2', role: 'driver' } };
    registrarRutasTorre({ get() { /* sin rutas en esta parte */ } }, {
        prisma: {}, requireAuth: (_q: any, _r: any, n: any) => n(), io,
        leerConfigGps: async () => ({ intervaloMs: 2000, distanciaM: 5 }), cortesDeGps: async () => ({}),
        verificarToken: async (t: string) => TOKENS[t] || null,
    });
    const s = io.conectar('s1');
    await s.disparar('torre:mirar', { ver: true });
    await s.disparar('torre:mirar', { ver: true, token: 'invalido' });
    const r1 = s.recibidos.map((x: any) => x.evento + ':' + (x.datos && x.datos.motivo)).join(',');
    esperar('sin token y token inválido -> torre:rechazo sin_sesion, no entra', r1 === 'torre:rechazo:sin_sesion,torre:rechazo:sin_sesion' && !s.salas.has('torre3d'), r1);
    s.recibidos.length = 0;
    await s.disparar('torre:mirar', { ver: true, token: 'chofer' });
    esperar('rol DRIVER -> torre:rechazo sin_permiso', s.recibidos.length === 1 && s.recibidos[0].datos.motivo === 'sin_permiso' && !s.salas.has('torre3d'), s.recibidos);
    s.recibidos.length = 0;
    await s.disparar('torre:mirar', { ver: true, token: 'ofi' });
    esperar('rol de oficina -> torre3d, sale de torre, torre:ok { en }', s.salas.has('torre3d') && !s.salas.has('torre')
        && s.recibidos.length === 1 && s.recibidos[0].evento === 'torre:ok' && /^\d{4}-/.test(s.recibidos[0].datos.en), { salas: Array.from(s.salas), r: s.recibidos });
    s.recibidos.length = 0;
    for (const basura of [true, null, 'ver', 1, [], { ver: 'si', token: 'ofi' }, undefined]) await s.disparar('torre:mirar', basura);
    esperar('basura (true, null, texto, número, lista) -> se ignora', s.recibidos.length === 0 && s.salas.has('torre3d'), s.recibidos);
    await s.disparar('torre:mirar', { ver: false });
    esperar('ver: false -> sale de torre3d y vuelve a torre', !s.salas.has('torre3d') && s.salas.has('torre') && s.recibidos.length === 0, Array.from(s.salas));
    const tiraError = ioFalso();
    registrarRutasTorre({ get() { /* nada */ } }, {
        prisma: {}, requireAuth: (_q: any, _r: any, n: any) => n(), io: tiraError,
        leerConfigGps: async () => ({ intervaloMs: 2000, distanciaM: 5 }), cortesDeGps: async () => ({}),
        verificarToken: async () => { throw new Error('falla'); },
    });
    const s9 = tiraError.conectar('s9');
    await s9.disparar('torre:mirar', { ver: true, token: 'x' });
    esperar('si verificarToken tira error -> sin_sesion', s9.recibidos.length === 1 && s9.recibidos[0].datos.motivo === 'sin_sesion', s9.recibidos);

    const a = io.conectar('app1'), b = io.conectar('app2');
    await a.disparar('join:driver', 'd7');
    await b.disparar('join:driver', 'd7');
    await a.disparar('disconnect');
    const apps1 = io.emitidos.filter((x) => x.evento === 'torre:app').map((x) => x.sala + ':' + x.datos.driverId + ':' + x.datos.conectada);
    await b.disparar('leave:driver', 'd7');
    await b.disparar('join:driver', 12);
    const apps2 = io.emitidos.filter((x) => x.evento === 'torre:app').map((x) => x.sala + ':' + x.datos.driverId + ':' + x.datos.conectada);
    esperar('torre:app: conecta el primero, sale uno (nada), sale el último (false), solo a torre3d',
        apps1.join(',') === 'torre3d:d7:true' && apps2.join(',') === 'torre3d:d7:true,torre3d:d7:false'
        && io.emitidos.every((x) => x.sala === 'torre3d' && typeof x.datos.en === 'string'), { apps1, apps2 });
}

async function probarEndpoint() {
    titulo('55-57. El endpoint con un Express y una base de mentira');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require('express');
    const ej = ejemplo();
    let corridas = 0, fallar = false, demora = 60;
    const llamadas: string[] = [];
    const prisma = {
        route: { findMany: async (q: any) => { corridas++; llamadas.push('route'); await esperarMs(demora); if (fallar) throw Object.assign(new Error('base caida: datos de Juan Perez'), { code: 'P1001' }); return ej.rutas; } },
        trip: { findMany: async (q: any) => { llamadas.push('trip:' + JSON.stringify(q.where.OR)); return ej.sueltos; } },
        user: { findMany: async (q: any) => { llamadas.push('user:' + q.where.id.in.join('|')); return ej.usuariosExtra; } },
        $queryRaw: async (partes: TemplateStringsArray, ...valores: any[]) => {
            const sql = partes.join('?');
            llamadas.push(sql.indexOf('LATERAL') >= 0 ? 'C2' : 'C3');
            if (/NOW\(\)/i.test(sql)) throw new Error('usa NOW()');
            if (!valores.every((v) => v instanceof Date)) throw new Error('parametro que no es fecha');
            return sql.indexOf('LATERAL') >= 0 ? ej.ultimos : ej.recientes;
        },
        // Lo que no se tiene que llamar nunca
        $executeRaw: async () => { llamadas.push('ESCRITURA'); }, $queryRawUnsafe: async () => { llamadas.push('UNSAFE'); },
    };
    let cortesLlamadas = 0, cortesIds: number[] = [];
    const PERSONAS: Record<string, any> = { ofi: { userId: 'u1', role: 'TRAFICO' }, chofer: { userId: 'u2', role: 'CHOFER' } };
    const requireAuth = (req: any, res: any, next: any): any => {
        const t = String(req.headers['authorization'] || '').replace(/^Bearer /, '');
        if (!PERSONAS[t]) return res.status(401).json({ error: 'Autenticación requerida. Iniciá sesión.' });
        req.user = PERSONAS[t];
        next();
    };
    const app = express();
    const io = ioFalso();
    registrarRutasTorre(app, {
        prisma, requireAuth, io,
        leerConfigGps: async () => ({ intervaloMs: 2000, distanciaM: 5 }),
        cortesDeGps: async (ids: number[]) => { cortesLlamadas++; cortesIds = ids.slice(); return ej.cortesDelDia; },
        verificarToken: async () => null,
    });
    // La app de choferes conectada (presencia real del modulo)
    io.conectar('appA').disparar('join:driver', A);
    const servidor: any = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const URL = 'http://127.0.0.1:' + servidor.address().port + '/api/v1/torre/en-vivo';
    const pedir = async (quien: string | null, q = ''): Promise<{ status: number; d: any; cache: string | null }> => {
        const h: Record<string, string> = {};
        if (quien) h.Authorization = 'Bearer ' + quien;
        const r = await fetch(URL + q, { headers: h });
        let d: any = null;
        try { d = await r.json(); } catch (e) { d = null; }
        return { status: r.status, d, cache: r.headers.get('cache-control') };
    };
    const errorOriginal = console.error;
    const logs: string[] = [];
    try {
        const r401 = await pedir(null);
        const r403 = await pedir('chofer');
        esperar('55a. sin token -> 401', r401.status === 401 && corridas === 0, r401);
        esperar('55b. rol CHOFER -> 403 con el texto', r403.status === 403 && r403.d && r403.d.error === 'Tu usuario no puede ver la Torre de Control.' && corridas === 0, r403);
        const [x, y] = await Promise.all([pedir('ofi'), pedir('ofi')]);
        esperar('55c. oficina -> 200, version 1, Cache-Control no-store', x.status === 200 && x.d.version === 1 && x.cache === 'no-store' && y.status === 200, { s: x.status, c: x.cache });
        const forma = ['version', 'servidorAhora', 'dia', 'gps', 'deposito', 'reglas', 'resumen', 'frescura', 'repartos', 'celularesSinViaje', 'viajesSinCelular'];
        esperar('   forma completa: las 11 claves de la raíz y 3 repartos', Object.keys(x.d).sort().join(',') === forma.slice().sort().join(',')
            && x.d.repartos.length === 3 && x.d.celularesSinViaje.length === 1 && x.d.viajesSinCelular.length === 3, Object.keys(x.d));
        const r6 = x.d.repartos[0];
        esperar('   la presencia del módulo llega a la respuesta (appConectada del R6)', r6.celular.appConectada === true && x.d.repartos[2].celular.appConectada === false);
        esperar('56a. dos pedidos juntos = un solo armado', corridas === 1 && JSON.stringify(x.d) === JSON.stringify(y.d), corridas);
        esperar('   cortesDeGps una sola vez, con las rutas iniciadas', cortesLlamadas === 1 && cortesIds.sort().join(',') === '9123,9125,9131', cortesIds);
        esperar('   la consulta de usuarios extra pide solo los choferes sin ruta', llamadas.filter((l) => l.indexOf('user:') === 0).join() === 'user:' + X, llamadas);
        esperar('   nunca escribe ni usa SQL armado a mano', llamadas.indexOf('ESCRITURA') < 0 && llamadas.indexOf('UNSAFE') < 0);
        await pedir('ofi');
        esperar('   un pedido al rato (menos de 2 s) usa lo guardado', corridas === 1, corridas);
        await pedir('ofi', '?fresco=1');
        esperar('   ?fresco=1 enseguida (menos de 500 ms) usa lo guardado', corridas === 1, corridas);
        await esperarMs(600);
        const f = await pedir('ofi', '?fresco=1');
        esperar('56b. ?fresco=1 después de 500 ms vuelve a armar', corridas === 2 && f.status === 200, corridas);
        await pedir('ofi');
        esperar('   y el siguiente normal usa ese armado nuevo', corridas === 2, corridas);
        const prohibidas = ['password', 'token', 'phone', 'telefono', 'photo', 'signature', 'observations'];
        const crudo = JSON.stringify(f.d).toLowerCase();
        esperar('   el JSON del endpoint no tiene claves prohibidas', prohibidas.every((k) => crudo.indexOf('"' + k) < 0));
        // 57. Falla la base
        console.error = (...a: any[]) => { logs.push(a.join(' ')); };
        await esperarMs(600);
        fallar = true;
        const [m1, m2] = await Promise.all([pedir('ofi', '?fresco=1'), pedir('ofi', '?fresco=1')]);
        fallar = false;
        console.error = errorOriginal;
        esperar('57a. si una consulta falla -> 500 { error } (los dos pedidos que esperaban)', m1.status === 500 && m2.status === 500
            && m1.d && m1.d.error === 'No se pudo armar la flota.' && corridas === 3, { m1, m2, corridas });
        esperar('   se anota en la consola sin datos personales', logs.length >= 1 && logs.join(' ').indexOf('Juan') < 0 && logs.join(' ').indexOf('P1001') >= 0, logs);
        const ok2 = await pedir('ofi', '?fresco=1');
        esperar('57b. el pedido siguiente funciona (no se guardó el error)', ok2.status === 200 && ok2.d.version === 1 && corridas === 4, { s: ok2.status, corridas });
        // cortesDeGps que falla: delDia en null y la respuesta sale igual
        await esperarMs(600);
        const app2 = express();
        registrarRutasTorre(app2, {
            prisma, requireAuth, io: ioFalso(),
            leerConfigGps: async () => ({ intervaloMs: 2000, distanciaM: 5 }),
            cortesDeGps: async () => { throw new Error('cortes caidos'); },
            verificarToken: async () => null,
        });
        const serv2: any = await new Promise((ok) => { const s = app2.listen(0, '127.0.0.1', () => ok(s)); });
        try {
            const r = await fetch('http://127.0.0.1:' + serv2.address().port + '/api/v1/torre/en-vivo', { headers: { Authorization: 'Bearer ofi' } });
            const d: any = await r.json();
            esperar('   si cortesDeGps falla: 200 y delDia en null', r.status === 200 && d.repartos.every((u: any) => u.senal.delDia === null), r.status);
        } finally { serv2.close(); }
    } finally {
        console.error = errorOriginal;
        servidor.close();
    }
}

function probarTextos() {
    titulo('60-61. Búsquedas de texto');
    const raiz = path.join(__dirname, '..');
    const idx = fs.readFileSync(path.join(raiz, 'src', 'index.ts'), 'utf8');
    const plan = fs.readFileSync(path.join(raiz, 'public', 'planificacion.html'), 'utf8');
    const modulo = fs.readFileSync(path.join(raiz, 'src', 'torreEnVivo.ts'), 'utf8');
    const siguen = ['/api/v1/fleet/locations', '/api/v1/control/active-routes', '/api/v1/control/driver-status', '/api/v1/tracking/recorrido-vivo/:id',
        '/api/v1/history/routes/:id', "emit('location:update'"];
    const faltan = siguen.filter((s) => idx.indexOf(s) < 0);
    esperar('60a. index.ts sigue teniendo los endpoints viejos y location:update', faltan.length === 0, faltan);
    esperar('60b. planificacion.html sigue definiendo getMapboxToken y ensureMapboxLoaded',
        /function getMapboxToken\s*\(/.test(plan) && /function ensureMapboxLoaded\s*\(/.test(plan));
    esperar('   index.ts: los 3 toques (import, registro, aviso a torre3d)',
        idx.indexOf("import { registrarRutasTorre, avisoDePosicion } from './torreEnVivo';") >= 0
        && idx.indexOf('registrarRutasTorre(app, {') >= 0
        && idx.indexOf("io.to('torre3d').emit('torre:posicion', avisoDePosicion(record, new Date()));") >= 0);
    const prohibido = ['snap-to-roads', 'map-matching-batch', 'recorrido-vivo'];
    const web = ['r14-torre.js', 'r14-torre-mapa.js', 'r14-torre-panel.js', 'r14-torre-demo.js'].map((f) => path.join(raiz, 'public', 'js', f)).filter((f) => fs.existsSync(f));
    const usa = prohibido.filter((p) => modulo.indexOf(p) >= 0);
    for (const f of web) { const t = fs.readFileSync(f, 'utf8'); for (const p of prohibido) if (t.indexOf(p) >= 0) usa.push(path.basename(f) + ':' + p); }
    esperar('61a. el código nuevo no llama a snap-to-roads, map-matching-batch ni recorrido-vivo (' + (web.length + 1) + ' archivos)', usa.length === 0, usa);
    const lineas: string[] = [];
    for (const f of web) if (/type\s*:\s*['"]line['"]/.test(fs.readFileSync(f, 'utf8'))) lineas.push(path.basename(f));
    esperar('61b. ninguna capa de tipo line', lineas.length === 0, lineas);
    // Sin comentarios (el encabezado nombra lo prohibido)
    const codigo = modulo.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const escrituras = /prisma\.\w+\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(|\$executeRaw|\$queryRawUnsafe|\$transaction/.exec(codigo);
    esperar('   el módulo no escribe en la base ni arma SQL a mano', !escrituras, escrituras && escrituras[0]);
    const prohibidasTs = /Object\.(entries|values|fromEntries)|\.padStart\(|\.padEnd\(|\.flatMap\(|\.flat\(|\.at\(|\.replaceAll\(/.exec(codigo);
    esperar('   el módulo respeta es2016 (sin entries/values/padStart/flat/at/replaceAll)', !prohibidasTs, prohibidasTs && prohibidasTs[0]);
    esperar("   el módulo no importa @prisma/client ni ./index", !/from ['"]@prisma\/client['"]|from ['"]\.\/index['"]/.test(modulo));
}

(async () => {
    try {
        await probarSockets();
        await probarEndpoint();
        probarTextos();
    } catch (e: any) {
        esperar('sin excepciones', false, String(e && e.stack || e));
    }
    console.log('\n58 (tsc) y 59 (probar_gps_lotes, probar_recorrido_real, probar_asistente) se corren aparte (PLAN 9.0, C11).');
    console.log('%d comprobaciones', cuantos);
    console.log(todo ? '\nTODO OK\n' : '\nHAY ERRORES\n');
    process.exit(todo ? 0 : 1);
})();
