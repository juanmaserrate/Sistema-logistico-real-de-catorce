/**
 * Prueba el control de la Planilla de Pagos contra la planilla de Tesoreria.
 *
 *   cd server && npx ts-node scripts/probar_conciliacion_pagos.ts
 *   (con datos reales: ... probar_conciliacion_pagos.ts planilla.xlsx paradas.json 2026-11-24 2026-11-29)
 *   paradas.json = respuesta de /api/admin/paradas-de-viajes (campo viajes)
 */
import fs from 'fs';
import { conciliarPagos, leerPlanillaPagos, mismoNombre, claveReparto, FilaPlanilla, ViajeParaConciliar } from '../src/conciliacionPagos';

let todo = true;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};

console.log('\n1. Nombres parecidos');
esperar('DA ROSA = DAROSA', mismoNombre('DANIEL DA ROSA', 'DANIEL DAROSA'));
esperar('SALINAS = SALINA', mismoNombre('CLAUDIO SALINAS', 'CLAUDIO SALINA'));
esperar('ALAM.AMO = ALAN AMO', mismoNombre('ALAM.AMO', 'ALAN AMO'));
esperar('segundo nombre de mas', mismoNombre('JONATHAN TERPILOUSCI', 'JONATHAN EZEQUIEL TERPILOUSCI'));
esperar('GEREMAN = GERMAN', mismoNombre('GEREMAN MUÑOZ', 'GERMAN MUNOZ'));
esperar('FEDERICO != FACUNDO MAIDANA', !mismoNombre('FEDERICO MAIDANA', 'FACUNDO MAIDANA'));
esperar('ALEXIS RON != AXEL DOMINGUEZ', !mismoNombre('ALEXIS RON', 'AXEL DOMINGUEZ'));
esperar('JOSUE != JOSUE RAFAEL (una palabra no alcanza)', !mismoNombre('JOSUE', 'JOSUE RAFAEL'));
esperar('reparto R05 = R5', claveReparto('R05') === 'R5');
esperar('reparto "SAM 2 LUNES R12" = R12', claveReparto('SAM 2 LUNES R12') === 'R12');
esperar('reparto "R12 LANUS" = R12', claveReparto('R12 LANUS') === 'R12');

console.log('\n2. Casos armados');
{
    const f = (fila: number, x: Partial<FilaPlanilla>): FilaPlanilla => ({
        fila, fecha: '2026-11-24', chofer: '', proveedor: '', auxiliar: '', unidad: 'DMC', reparto: '', contratacion: 'TERCERIZADO', observaciones: '', valor: 290000, pago: 'NO', ...x
    });
    const v = (id: number, x: Partial<ViajeParaConciliar>): ViajeParaConciliar => ({
        id, fecha: '2026-11-24', chofer: '', proveedor: '', contrato: 'Tercerizado', reparto: '', unidad: '', valor: 290000, pagaAparte: false, ...x
    });
    const filas = [
        f(1, { chofer: 'DANIEL DA ROSA', proveedor: 'JAVIER GAREIS', reparto: 'R01' }),                       // igual
        f(2, { chofer: 'ALEXIS RON', proveedor: 'MARIANO ANTICH', reparto: 'R03' }),                        // otro chofer
        f(3, { chofer: 'GERMAN MUNOZ', proveedor: 'JOSUE RAFAEL', reparto: 'R08' }),                        // otro proveedor
        f(4, { chofer: 'AGUSTIN NOA', proveedor: 'PABLO LOSSI', reparto: 'R19' }),                          // propio en sistema
        f(5, { chofer: 'ANGEL INSAURRALDE', proveedor: 'ANGEL INSAURRALDE', reparto: 'R12' }),
        f(6, { chofer: 'ANGEL INSAURRALDE', proveedor: 'ANGEL INSAURRALDE', unidad: 'EVENTO', reparto: 'EVENTO', valor: 150000 }), // falta un viaje
        f(7, { chofer: 'ALAN AMO', proveedor: 'ALAN AMO', unidad: 'CONVENIO MARCO', reparto: 'CONVENIO MARCO', valor: 390000 }),   // distinto valor
        f(8, { chofer: 'EMANUEL BOLLARDO', proveedor: 'JOSUE RAFAEL', unidad: 'CONVENIO MARCO', reparto: 'CONVENIO MARCO', valor: 550000 }), // chofer mal escrito
        f(9, { chofer: 'PEPE NADIE', proveedor: 'LUIS RAMIREZ', reparto: 'LIBRE', valor: 480000 })        // falta en sistema
    ];
    const viajes = [
        v(1, { chofer: 'DANIEL DAROSA', proveedor: 'JAVIER GAREIS', reparto: 'R1' }),
        v(2, { chofer: 'AXEL DOMINGUEZ', proveedor: 'MARIANO ANTICH', reparto: 'R3' }),
        v(3, { chofer: 'HERNAN VELAZQUEZ', proveedor: 'MARIANO ANTICH', reparto: 'R8' }),
        v(4, { chofer: 'HERNAN MONSERRAT', proveedor: 'PROPIO', contrato: 'Propio', reparto: 'R19', valor: 0 }),
        v(5, { chofer: 'ANGEL INSAURRALDE', proveedor: 'ANGEL INSAURRALDE', reparto: 'R12 LANUS' }),
        v(6, { chofer: 'ALAM.AMO', proveedor: 'ALAM AMO', reparto: 'LIBRE', valor: 290000 }),
        v(7, { chofer: 'EMANUEL BORDALLLO', proveedor: 'JOSUE RAFAEL', reparto: 'LIBRE', valor: 550000 }),
        v(8, { chofer: 'SOLO SISTEMA', proveedor: 'EMILIANO BARRIOS', reparto: 'LIBRE', valor: 170000 }),
        v(9, { chofer: 'ANGEL INSAURRALDE', proveedor: 'ANGEL INSAURRALDE', reparto: 'SAM 2 LUNES R12', valor: 0 })
    ];
    const r = conciliarPagos(filas, viajes, '2026-11-24', '2026-11-24');
    const de = (tipo: string) => r.diferencias.filter((d) => d.tipo === tipo);
    esperar('R1 Da Rosa no aparece', !r.diferencias.some((d) => d.reparto === 'R1'), r.diferencias.filter((d) => d.reparto === 'R1'));
    esperar('R3 otro chofer', de('otro_chofer').some((d) => d.reparto === 'R3'), r.diferencias);
    esperar('R8 otro proveedor', de('otro_proveedor').some((d) => d.reparto === 'R8' && d.sistema?.viajes[0].id === 3), de('otro_proveedor'));
    esperar('R19 propio en sistema (#4)', de('propio_en_sistema').some((d) => d.sistema?.viajes[0].id === 4 && d.diferencia === -290000), de('propio_en_sistema'));
    esperar('Angel: planilla 440.000 vs sistema 290.000', de('distinto_valor').some((d) => d.planilla?.chofer === 'ANGEL INSAURRALDE' && d.diferencia === -150000), de('distinto_valor'));
    esperar('Alan Amo: 390.000 vs 290.000', de('distinto_valor').some((d) => d.planilla?.chofer === 'ALAN AMO' && d.diferencia === -100000), de('distinto_valor'));
    esperar('Bollardo/Bordalllo: otro chofer, misma plata', de('otro_chofer').some((d) => d.sistema?.viajes[0].id === 7 && d.diferencia === 0), de('otro_chofer'));
    esperar('Luis Ramirez falta en sistema', de('falta_en_sistema').some((d) => d.planilla?.proveedor === 'LUIS RAMIREZ'), de('falta_en_sistema'));
    esperar('#8 falta en planilla', de('falta_en_planilla').some((d) => d.sistema?.viajes[0].id === 8), de('falta_en_planilla'));
    esperar('total sistema - planilla', r.totales.diferencia === (290000 * 4 + 290000 + 550000 + 170000) - (290000 * 5 + 150000 + 390000 + 550000 + 480000), r.totales);
    const gAmo = r.porProveedor.find((p) => p.proveedor === 'ALAM AMO');
    esperar('ALAM AMO y ALAN AMO van juntos', !!gAmo && gAmo.planilla === 390000 && gAmo.sistema === 290000, r.porProveedor);
}

const [, , planilla, paradas, desde, hasta] = process.argv;
if (planilla && paradas) {
    console.log('\n3. Datos reales');
    const lec = leerPlanillaPagos(fs.readFileSync(planilla));
    console.log('  planilla: %d filas de tercerizados, del %s al %s', lec.filas.length, lec.primera, lec.ultima);
    const viajes: ViajeParaConciliar[] = JSON.parse(fs.readFileSync(paradas, 'utf8')).map((v: any) => ({
        id: v.id, fecha: String(v.fecha).slice(0, 10), chofer: v.chofer || '', proveedor: v.proveedor || '', contrato: v.contrato || '',
        reparto: v.reparto || '', unidad: v.unidad || '', valor: Number(v.valor) || 0, pagaAparte: false
    })).filter((v: any) => v.fecha >= desde && v.fecha <= hasta);
    const r = conciliarPagos(lec.filas.filter((f) => f.fecha >= desde && f.fecha <= hasta), viajes, desde, hasta);
    console.log('  totales', r.totales);
    console.log('  conteo', r.conteo);
    for (const d of r.diferencias) {
        console.log('  [%s] %s %s | planilla: %s | sistema: %s | dif %s',
            d.tipo, d.fecha.slice(5), d.reparto,
            d.planilla ? `${d.planilla.chofer} (${d.planilla.proveedor}) ${d.planilla.valor}` : '-',
            d.sistema ? d.sistema.viajes.map((x) => `#${x.id} ${x.chofer} (${x.proveedor}) ${x.valor}`).join(', ') : '-',
            d.diferencia);
    }
}
console.log(todo ? '\nTODO OK' : '\nHAY ERRORES');
process.exit(todo ? 0 : 1);
