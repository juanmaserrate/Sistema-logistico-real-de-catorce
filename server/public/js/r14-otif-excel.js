/* ============================================================================
 * EXCEL DE OTIF, CON DISEÑO
 * ============================================================================
 * Arma el libro que baja el boton "Bajar detalle" del panel OTIF:
 *   - Resumen: portada con las tarjetas, la tabla por unidad, los motivos,
 *     las incidencias y como se calcula.
 *   - Evolución: el OTIF dia por dia (y mes por mes si es el año).
 *   - Detalle: cada pedido, con filtros, para ver de donde sale el numero.
 *   - Incidencias sin cruzar: solo si hay alguna.
 *
 * Solo dibuja: los numeros llegan calculados del servidor (GET /kpi/otif con
 * detalle=1). No pide nada ni toca la pagina, asi que tambien corre en Node
 * para probarlo. Usa ExcelJS (vendor/exceljs-4.4.0.min.js), que se le pasa.
 * ========================================================================= */
(function (raiz, fabrica) {
    if (typeof module === 'object' && module.exports) module.exports = fabrica();
    else raiz.R14OtifExcel = fabrica();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ── Colores (los de la pantalla del sistema) ────────────────────────────
    const K = {
        azul: 'FF1B2559',      // texto principal y bandas
        indigo: 'FF4318FF',    // acento de la marca
        gris: 'FF707EAE',      // texto secundario
        grisClaro: 'FFA3AED0',
        fondo: 'FFF4F7FE',     // tarjetas
        cebra: 'FFF8FAFF',
        borde: 'FFE0E5F2',
        pelo: 'FFEDF0F8',
        blanco: 'FFFFFFFF',
        bandaSub: 'FFC5CCEA',
        bandaMeta: 'FF8F9BD0',
        verde: 'FF01B574', verdeTexto: 'FF05845A', verdeFondo: 'FFDDF7EC', verdeBarra: 'FFAEEBD8',
        celeste: 'FF39B8FF', celesteBarra: 'FFBFE6FF',
        rojo: 'FFE5484D', rojoTexto: 'FFC62A2F', rojoFondo: 'FFFFE4E1',
        ambar: 'FFFFB547', ambarTexto: 'FFA85F00', ambarFondo: 'FFFFF7E8', ambarBarra: 'FFFFDFA8',
        indigoBarra: 'FFCDC3FF', indigoFuerte: 'FF7B61FF',
        grisBarra: 'FFE3E8F4',
    };
    const FUENTE = 'Segoe UI';
    const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const ESTADOS = {
        COMPLETED: 'Entregada', UNDELIVERABLE: 'No entregada', PENDING: 'Sin marcar',
        ARRIVED: 'Llegó, sin cerrar', RETRY: 'Vuelve más tarde', SKIPPED: 'Salteada', IN_PROGRESS: 'En curso'
    };

    // ── Ayudas ──────────────────────────────────────────────────────────────
    const nro = (n) => Number(n || 0).toLocaleString('es-AR');
    const mayus = (s) => String(s || '').charAt(0).toUpperCase() + String(s || '').slice(1);
    const dos = (n) => (n < 10 ? '0' : '') + n;
    const letra = (c) => { let s = ''; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
    const fechaDe = (aaaammdd) => { const p = String(aaaammdd).split('-').map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2])); };
    const horaDe = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '')); return m ? (Number(m[1]) * 60 + Number(m[2])) / 1440 : null; };
    const ddmmaaaa = (aaaammdd) => String(aaaammdd).split('-').reverse().join('/');
    const div = (a, b) => (b ? a / b : 0);

    const relleno = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
    const letraDe = (tam, color, extra) => Object.assign({ name: FUENTE, size: tam, color: { argb: color || K.azul } }, extra || {});
    const linea = (argb, estilo) => ({ style: estilo || 'thin', color: { argb } });

    /** Pone valor y estilo en una celda. est: { f, fill, al, b, nf } */
    function pon(ws, fila, col, valor, est) {
        const c = ws.getCell(fila, col);
        if (valor !== undefined) c.value = valor;
        if (est) {
            if (est.f) c.font = est.f;
            if (est.fill) c.fill = est.fill;
            if (est.al) c.alignment = est.al;
            if (est.b) c.border = est.b;
            if (est.nf) c.numFmt = est.nf;
        }
        return c;
    }
    /** Pinta un bloque de celdas. */
    function bloque(ws, f1, c1, f2, c2, est) {
        for (let f = f1; f <= f2; f++) for (let c = c1; c <= c2; c++) pon(ws, f, c, undefined, est);
    }
    function barra(ws, ref, argb, max) {
        ws.addConditionalFormatting({
            ref, rules: [{
                type: 'dataBar', priority: 1, gradient: false, minLength: 0, maxLength: 100,
                cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: max == null ? 1 : max }], color: { argb }
            }]
        });
    }

    /** La banda azul de arriba de cada hoja. Devuelve la primera fila libre. */
    function banda(wb, ws, ultimaCol, titulo, sub, meta, logo) {
        const altos = [8, 36, 18, 16, 8];
        for (let i = 0; i < altos.length; i++) {
            ws.getRow(i + 1).height = altos[i];
            bloque(ws, i + 1, 1, i + 1, ultimaCol, { fill: relleno(K.azul) });
        }
        ws.getRow(6).height = 4;
        bloque(ws, 6, 1, 6, ultimaCol, { fill: relleno(K.indigo) });
        const hasta = Math.max(3, ultimaCol - 3);
        ws.mergeCells(2, 2, 2, hasta);
        pon(ws, 2, 2, titulo, { f: letraDe(22, K.blanco, { bold: true }), al: { vertical: 'middle', horizontal: 'left' } });
        ws.mergeCells(3, 2, 3, hasta);
        pon(ws, 3, 2, sub, { f: letraDe(10, K.bandaSub), al: { vertical: 'middle', horizontal: 'left' } });
        ws.mergeCells(4, 2, 4, hasta);
        pon(ws, 4, 2, meta, { f: letraDe(9, K.bandaMeta), al: { vertical: 'middle', horizontal: 'left' } });
        if (logo && logo.id != null) {
            // Alto fijo; se apoya contra el borde derecho de la ultima columna con datos
            const alto = 46, ancho = Math.round(alto * logo.ancho / logo.alto);
            const pxCol = (c) => Math.round((ws.getColumn(c).width || 9) * 7 + 5);
            let resto = ancho + 6, col = ultimaCol - 1, corrido = 0;
            while (col > 1) {
                const px = pxCol(col);
                if (resto <= px) { corrido = px - resto; break; }
                resto -= px; col--;
            }
            const EMU = 9525;   // por pixel
            ws.addImage(logo.id, {
                tl: { nativeCol: col - 1, nativeColOff: Math.round(corrido * EMU), nativeRow: 1, nativeRowOff: 7 * EMU },
                ext: { width: ancho, height: alto }, editAs: 'oneCell'
            });
        } else {
            ws.mergeCells(2, ultimaCol - 2, 2, ultimaCol - 1);
            pon(ws, 2, ultimaCol - 2, 'REAL DE CATORCE', { f: letraDe(11, K.blanco, { bold: true }), al: { vertical: 'middle', horizontal: 'right' } });
        }
        ws.getRow(7).height = 16;
        return 8;
    }

    function tituloSeccion(ws, fila, c1, c2, texto) {
        ws.getRow(fila).height = 24;
        for (let c = c1; c <= c2; c++) pon(ws, fila, c, undefined, { b: { bottom: linea(K.borde) } });
        pon(ws, fila, c1, texto.toUpperCase(), { f: letraDe(10, K.azul, { bold: true }), al: { vertical: 'middle', horizontal: 'left' }, b: { bottom: linea(K.borde) } });
    }

    function textoPeriodo(d, p, ahora) {
        const gen = 'Generado el ' + dos(ahora.getDate()) + '/' + dos(ahora.getMonth() + 1) + '/' + ahora.getFullYear() + ' a las ' + dos(ahora.getHours()) + ':' + dos(ahora.getMinutes());
        if (d.hastaDia) return 'Datos hasta el ' + ddmmaaaa(d.hastaDia) + ' (hoy y los días que vienen todavía no cuentan)  ·  ' + gen;
        return gen;
    }

    // ── HOJA RESUMEN ────────────────────────────────────────────────────────
    function hojaResumen(wb, d, p, ctx) {
        const ws = wb.addWorksheet('Resumen', { properties: { tabColor: { argb: K.indigo } }, views: [{ showGridLines: false, zoomScale: 100 }] });
        // A margen · B C | D | E F | G | H I | J | K L | M | N O · P margen
        const anchos = [3, 28, 10, 2, 12.5, 12.5, 2, 12.5, 12.5, 2, 12.5, 12.5, 2, 12.5, 12.5, 3];
        anchos.forEach((a, i) => { ws.getColumn(i + 1).width = a; });
        const U = 16, C1 = 2, C2 = 15;
        const f = d.formula || {};
        const noCumplen = Math.max(0, (f.evaluados || 0) - (f.aTiempoYCompletos || 0));

        let r = banda(wb, ws, U, 'OTIF · ' + ctx.titulo, 'Entregas a tiempo y completas (On Time In Full)  ·  Logística Real de Catorce', textoPeriodo(d, p, ctx.ahora), ctx.logo);

        // ── Tarjetas ──
        const tarjetas = [
            { c: 2, etiqueta: 'OTIF', valor: div(f.aTiempoYCompletos, f.evaluados), nf: '0.0%', sub: nro(f.aTiempoYCompletos) + ' de ' + nro(f.evaluados) + ' pedidos a tiempo y completos', heroe: true },
            { c: 5, etiqueta: 'A tiempo', valor: (d.aTiempo || 0) / 100, nf: '0.0%', sub: 'llegaron antes del límite', acento: K.celeste },
            { c: 8, etiqueta: 'Completos', valor: (d.completas || 0) / 100, nf: '0.0%', sub: 'entregados y sin incidencia', acento: K.verde },
            { c: 11, etiqueta: 'Pedidos evaluados', valor: f.evaluados || 0, nf: '#,##0', sub: 'una parada = un pedido', acento: K.azul },
            { c: 14, etiqueta: 'No cumplieron', valor: noCumplen, nf: '#,##0', sub: 'ver los motivos más abajo', acento: K.ambar },
        ];
        [22, 27, 27, 20, 8].forEach((h, i) => { ws.getRow(r + i).height = h; });
        for (const t of tarjetas) {
            const fondo = relleno(t.heroe ? K.indigo : K.fondo);
            const colorTxt = t.heroe ? K.blanco : K.azul;
            const colorSub = t.heroe ? 'FFD9D1FF' : K.gris;
            bloque(ws, r, t.c, r + 4, t.c + 1, { fill: fondo });
            if (!t.heroe) for (let c = t.c; c <= t.c + 1; c++) pon(ws, r, c, undefined, { b: { top: linea(t.acento, 'medium') } });
            ws.mergeCells(r, t.c, r, t.c + 1);
            pon(ws, r, t.c, t.etiqueta.toUpperCase(), { f: letraDe(8.5, colorSub, { bold: true }), al: { vertical: 'bottom', horizontal: 'left', indent: 1 } });
            ws.mergeCells(r + 1, t.c, r + 2, t.c + 1);
            pon(ws, r + 1, t.c, t.valor, { f: letraDe(t.heroe ? 34 : 26, colorTxt, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 }, nf: t.nf });
            ws.mergeCells(r + 3, t.c, r + 3, t.c + 1);
            pon(ws, r + 3, t.c, t.sub, { f: letraDe(8.5, colorSub), al: { vertical: 'top', horizontal: 'left', indent: 1, shrinkToFit: true } });
        }
        r += 5;
        ws.getRow(r).height = 12; r++;

        // ── La fórmula ──
        ws.getRow(r).height = 26;
        bloque(ws, r, C1, r, C2, { fill: relleno(K.blanco), b: { top: linea(K.borde), bottom: linea(K.borde) } });
        ws.mergeCells(r, C1, r, C2);
        pon(ws, r, C1, {
            richText: [
                { font: letraDe(10, K.gris), text: 'OTIF (%)  =  pedidos a tiempo y completos  ÷  pedidos evaluados  × 100      →      ' },
                { font: letraDe(10, K.azul, { bold: true }), text: nro(f.aTiempoYCompletos) + '  ÷  ' + nro(f.evaluados) + '  × 100  =  ' + Number(f.otif || 0).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + '%' },
            ]
        }, { al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
        r++;
        if (d.fuera) {
            ws.getRow(r).height = 18;
            ws.mergeCells(r, C1, r, C2);
            pon(ws, r, C1, (d.fuera === 1 ? '1 parada de retiro o reposición no entra' : nro(d.fuera) + ' paradas de retiro o reposición no entran') + ' en el cálculo.',
                { f: letraDe(9, K.grisClaro, { italic: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
            r++;
        }
        ws.getRow(r).height = 10; r++;

        // ── Por unidad de negocio ──
        tituloSeccion(ws, r, C1, C2, 'Por unidad de negocio'); r++;
        ws.getRow(r).height = 6; r++;
        const cab = { f: letraDe(9, K.blanco, { bold: true }), fill: relleno(K.azul), al: { vertical: 'middle', horizontal: 'center', wrapText: true } };
        const cabIzq = Object.assign({}, cab, { al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
        const cabSub = { f: letraDe(8, K.bandaSub, { bold: true }), fill: relleno(K.azul), al: { vertical: 'middle', horizontal: 'right', indent: 1 } };
        ws.getRow(r).height = 20; ws.getRow(r + 1).height = 16;
        bloque(ws, r, C1, r + 1, C2, { fill: relleno(K.azul) });
        ws.mergeCells(r, 2, r + 1, 2); pon(ws, r, 2, 'Unidad', cabIzq);
        ws.mergeCells(r, 3, r + 1, 3); pon(ws, r, 3, 'Límite', cab);
        ws.mergeCells(r, 5, r, 6); pon(ws, r, 5, 'Pedidos', cab);
        ws.mergeCells(r, 8, r, 9); pon(ws, r, 8, 'A tiempo', cab);
        ws.mergeCells(r, 11, r, 12); pon(ws, r, 11, 'Completos', cab);
        ws.mergeCells(r, 14, r, 15); pon(ws, r, 14, 'A tiempo y completos · OTIF', cab);
        pon(ws, r + 1, 5, 'Cantidad', cabSub); pon(ws, r + 1, 6, '% del total', cabSub);
        pon(ws, r + 1, 8, 'Cantidad', cabSub); pon(ws, r + 1, 9, '%', cabSub);
        pon(ws, r + 1, 11, 'Cantidad', cabSub); pon(ws, r + 1, 12, '%', cabSub);
        pon(ws, r + 1, 14, 'Cantidad', cabSub); pon(ws, r + 1, 15, 'OTIF', cabSub);
        r += 2;
        const unidades = d.porUnidad || [];
        const totalPed = unidades.reduce((a, u) => a + (u.pedidos || 0), 0);
        const filaU1 = r;
        const der = { vertical: 'middle', horizontal: 'right', indent: 1 };
        unidades.forEach((u, i) => {
            ws.getRow(r).height = 21;
            const fondo = relleno(i % 2 ? K.cebra : K.blanco);
            bloque(ws, r, C1, r, C2, { fill: fondo, b: { bottom: linea(K.pelo) } });
            pon(ws, r, 2, u.unidad, { f: letraDe(10, K.azul, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
            pon(ws, r, 3, u.limite ? u.limite + ' h' : 'sin límite', { f: letraDe(9, u.limite ? K.azul : K.grisClaro, { italic: !u.limite }), al: { vertical: 'middle', horizontal: 'center' } });
            pon(ws, r, 5, u.pedidos, { f: letraDe(10), al: der, nf: '#,##0' });
            pon(ws, r, 6, div(u.pedidos, totalPed), { f: letraDe(9, K.gris), al: der, nf: '0.0%' });
            pon(ws, r, 8, u.aTiempo, { f: letraDe(10), al: der, nf: '#,##0' });
            pon(ws, r, 9, div(u.aTiempo, u.pedidos), { f: letraDe(10), al: der, nf: '0.0%' });
            pon(ws, r, 11, u.completas, { f: letraDe(10), al: der, nf: '#,##0' });
            pon(ws, r, 12, div(u.completas, u.pedidos), { f: letraDe(10), al: der, nf: '0.0%' });
            pon(ws, r, 14, u.otif, { f: letraDe(10), al: der, nf: '#,##0' });
            pon(ws, r, 15, div(u.otif, u.pedidos), { f: letraDe(10.5, K.azul, { bold: true }), al: der, nf: '0.0%' });
            r++;
        });
        if (unidades.length) {
            const a = filaU1, b = r - 1;
            barra(ws, 'F' + a + ':F' + b, K.grisBarra);
            barra(ws, 'I' + a + ':I' + b, K.celesteBarra);
            barra(ws, 'L' + a + ':L' + b, K.verdeBarra);
            barra(ws, 'O' + a + ':O' + b, K.indigoBarra);
        }
        // Total
        ws.getRow(r).height = 24;
        const tot = { f: letraDe(10, K.azul, { bold: true }), al: der, b: { top: linea(K.azul, 'medium') }, fill: relleno(K.fondo) };
        bloque(ws, r, C1, r, C2, { fill: relleno(K.fondo), b: { top: linea(K.azul, 'medium') } });
        pon(ws, r, 2, 'TOTAL', Object.assign({}, tot, { al: { vertical: 'middle', horizontal: 'left', indent: 1 } }));
        pon(ws, r, 5, f.evaluados || 0, Object.assign({ nf: '#,##0' }, tot));
        pon(ws, r, 6, 1, Object.assign({ nf: '0%' }, tot, { f: letraDe(9, K.gris, { bold: true }) }));
        pon(ws, r, 8, unidades.reduce((a, u) => a + (u.aTiempo || 0), 0), Object.assign({ nf: '#,##0' }, tot));
        pon(ws, r, 9, (d.aTiempo || 0) / 100, Object.assign({ nf: '0.0%' }, tot));
        pon(ws, r, 11, unidades.reduce((a, u) => a + (u.completas || 0), 0), Object.assign({ nf: '#,##0' }, tot));
        pon(ws, r, 12, (d.completas || 0) / 100, Object.assign({ nf: '0.0%' }, tot));
        pon(ws, r, 14, f.aTiempoYCompletos || 0, Object.assign({ nf: '#,##0' }, tot));
        pon(ws, r, 15, div(f.aTiempoYCompletos, f.evaluados), Object.assign({ nf: '0.0%' }, tot, { f: letraDe(11, K.indigo, { bold: true }) }));
        r++;
        ws.getRow(r).height = 20; r++;

        // ── Motivos (izquierda) e incidencias (derecha) ──
        const filaBloques = r;
        tituloSeccion(ws, r, 2, 6, 'Por qué no cumplieron');
        tituloSeccion(ws, r, 8, C2, 'Incidencias de Atención al Cliente');
        r++;
        ws.getRow(r).height = 6; r++;

        // Motivos
        let rm = r;
        const motivos = Object.keys(d.motivos || {}).map((m) => [m, d.motivos[m]]).sort((a, b) => b[1] - a[1]);
        const totalMot = motivos.reduce((a, m) => a + m[1], 0);
        if (motivos.length) {
            ws.getRow(rm).height = 20;
            bloque(ws, rm, 2, rm, 6, { fill: relleno(K.azul) });
            ws.mergeCells(rm, 2, rm, 3); pon(ws, rm, 2, 'Motivo', cabIzq);
            pon(ws, rm, 5, 'Pedidos', Object.assign({}, cab, { al: der }));
            pon(ws, rm, 6, '%', Object.assign({}, cab, { al: der }));
            rm++;
            const m1 = rm;
            motivos.forEach((m, i) => {
                ws.getRow(rm).height = 21;
                bloque(ws, rm, 2, rm, 6, { fill: relleno(i % 2 ? K.cebra : K.blanco), b: { bottom: linea(K.pelo) } });
                ws.mergeCells(rm, 2, rm, 3);
                pon(ws, rm, 2, m[0], { f: letraDe(10, K.azul, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
                pon(ws, rm, 5, m[1], { f: letraDe(10), al: der, nf: '#,##0' });
                pon(ws, rm, 6, div(m[1], totalMot), { f: letraDe(10), al: der, nf: '0.0%' });
                rm++;
            });
            barra(ws, 'F' + m1 + ':F' + (rm - 1), K.ambarBarra);
            ws.getRow(rm).height = 24;
            bloque(ws, rm, 2, rm, 6, { fill: relleno(K.fondo), b: { top: linea(K.azul, 'medium') } });
            ws.mergeCells(rm, 2, rm, 3);
            pon(ws, rm, 2, 'TOTAL', Object.assign({}, tot, { al: { vertical: 'middle', horizontal: 'left', indent: 1 } }));
            pon(ws, rm, 5, totalMot, Object.assign({ nf: '#,##0' }, tot));
            pon(ws, rm, 6, 1, Object.assign({ nf: '0%' }, tot));
            rm++;
        } else {
            ws.mergeCells(rm, 2, rm, 6);
            pon(ws, rm, 2, 'Todos los pedidos evaluados cumplieron.', { f: letraDe(10, K.verdeTexto, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
            rm++;
        }

        // Incidencias
        let ri = r;
        const inc = d.incidencias || {};
        const sinCruzar = ((inc.generales || []).length) + ((inc.sinAsignar || []).length);
        const renglon = (numero, texto, color) => {
            if (!ws.getRow(ri).height || ws.getRow(ri).height < 21) ws.getRow(ri).height = 21;
            bloque(ws, ri, 8, ri, C2, { fill: relleno(K.fondo) });
            pon(ws, ri, 8, numero, { f: letraDe(13, color || K.azul, { bold: true }), fill: relleno(K.fondo), al: { vertical: 'middle', horizontal: 'right', indent: 1 }, nf: '#,##0' });
            ws.mergeCells(ri, 9, ri, C2);
            pon(ws, ri, 9, texto, { f: letraDe(10, K.azul), fill: relleno(K.fondo), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
            ri++;
        };
        if (!inc.delPeriodo) {
            if (!ws.getRow(ri).height || ws.getRow(ri).height < 21) ws.getRow(ri).height = 21;
            if (!ws.getRow(ri + 1).height || ws.getRow(ri + 1).height < 21) ws.getRow(ri + 1).height = 21;
            bloque(ws, ri, 8, ri + 1, C2, { fill: relleno(K.ambarFondo) });
            ws.mergeCells(ri, 8, ri + 1, C2);
            pon(ws, ri, 8, 'No hay incidencias cargadas para ' + ctx.titulo.toLowerCase() + '. Mientras tanto, todo pedido entregado cuenta como completo.',
                { f: letraDe(10, K.ambarTexto, { bold: true }), fill: relleno(K.ambarFondo), al: { vertical: 'middle', horizontal: 'left', indent: 1, wrapText: true } });
            ri += 2;
        } else {
            renglon(inc.delPeriodo, inc.delPeriodo === 1 ? 'incidencia en el período' : 'incidencias en el período');
            renglon(inc.asignadas || 0, (inc.asignadas === 1 ? 'cruzada' : 'cruzadas') + ' con su pedido', K.verdeTexto);
            if (sinCruzar) renglon(sinCruzar, 'sin cruzar (están en la hoja «Incidencias sin cruzar»)', K.ambarTexto);
        }
        const carga = d.ultimaCarga;
        if (carga) {
            let cuando = '';
            const fc = new Date(carga.cuando);
            if (!isNaN(fc.getTime())) cuando = dos(fc.getDate()) + '/' + dos(fc.getMonth() + 1) + '/' + fc.getFullYear() + ' ' + dos(fc.getHours()) + ':' + dos(fc.getMinutes());
            if (!ws.getRow(ri).height || ws.getRow(ri).height < 21) ws.getRow(ri).height = 21;
            ws.mergeCells(ri, 8, ri, C2);
            pon(ws, ri, 8, 'Última carga: ' + (carga.archivo || 'planilla') + (cuando ? '  ·  ' + cuando : '') + (carga.subidoPor ? '  ·  ' + carga.subidoPor : ''),
                { f: letraDe(8.5, K.grisClaro, { italic: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
            ri++;
        }
        r = Math.max(rm, ri);
        ws.getRow(r).height = 20; r++;

        // ── Cómo se calcula ──
        tituloSeccion(ws, r, C1, C2, 'Cómo se calcula'); r++;
        ws.getRow(r).height = 6; r++;
        const lim = (d.reglas && d.reglas.limites) || {};
        const porHora = {};
        Object.keys(lim).forEach((u) => { (porHora[lim[u]] = porHora[lim[u]] || []).push(u); });
        const txtLim = Object.keys(porHora).sort().map((h) => porHora[h].join(', ') + ': ' + h + ' h').join('  ·  ');
        const reglas = [
            ['Pedido', 'Cada parada de un viaje es un pedido. La vuelta al depósito no cuenta.'],
            ['A tiempo', 'La hora de llegada que marcó el chofer no pasa el límite de su unidad' + (txtLim ? ' (' + txtLim + ')' : '') + '. Las unidades sin límite están a tiempo si se entregó.'],
            ['Completo', 'Quedó entregado y no tiene ninguna incidencia de Atención al Cliente (se cruzan por fecha y escuela).'],
            ['No cuentan', 'Los retiros y las reposiciones: no son entregas a una escuela.'],
        ];
        reglas.forEach((x) => {
            ws.getRow(r).height = x[1].length > 125 ? 32 : 20;
            pon(ws, r, 2, x[0], { f: letraDe(9.5, K.indigo, { bold: true }), al: { vertical: 'top', horizontal: 'left', indent: 1 } });
            ws.mergeCells(r, 3, r, C2);
            pon(ws, r, 3, x[1], { f: letraDe(9.5, K.gris), al: { vertical: 'top', horizontal: 'left', wrapText: true } });
            r++;
        });
        ws.getRow(r).height = 14; r++;
        for (let c = C1; c <= C2; c++) pon(ws, r, c, undefined, { b: { top: linea(K.borde) } });
        ws.mergeCells(r, C1, r, C2);
        pon(ws, r, C1, 'Real de Catorce  ·  Sistema de Tráfico R14  ·  El detalle pedido por pedido está en la hoja «Detalle».',
            { f: letraDe(8, K.grisClaro), al: { vertical: 'middle', horizontal: 'left', indent: 1 }, b: { top: linea(K.borde) } });
        ws.getRow(r).height = 20;

        ws.pageSetup = {
            orientation: 'portrait', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 1, horizontalCentered: true,
            margins: { left: 0.3, right: 0.3, top: 0.35, bottom: 0.45, header: 0.2, footer: 0.25 }, printArea: 'A1:' + letra(U) + r
        };
        ws.headerFooter.oddFooter = '&L&8&K707EAEOTIF · ' + ctx.titulo + '&R&8&K707EAEPágina &P de &N';
        void filaBloques;
        return ws;
    }

    // ── HOJA EVOLUCIÓN ──────────────────────────────────────────────────────
    function agrupar(detalle, clave) {
        const mapa = new Map();
        for (const e of detalle) {
            if (e.otif === 'Fuera') continue;
            const k = clave(e);
            let g = mapa.get(k);
            if (!g) { g = { k, pedidos: 0, aTiempo: 0, completas: 0, otif: 0 }; mapa.set(k, g); }
            g.pedidos++;
            if (e.aTiempo) g.aTiempo++;
            if (e.completa) g.completas++;
            if (e.otif === 'Si' || e.otif === 'Sí') g.otif++;
        }
        return Array.from(mapa.values()).sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
    }

    function hojaEvolucion(wb, d, p, ctx) {
        const ws = wb.addWorksheet('Evolución', { properties: { tabColor: { argb: K.indigoFuerte } }, views: [{ showGridLines: false, zoomScale: 100 }] });
        // A margen · B período · C día · D pedidos · E a tiempo · F % · G completos · H % · I OTIF cant · J OTIF % · K barra · L margen
        const anchos = [3, 15, 13, 11, 11, 10, 11, 10, 13, 11, 46, 3];
        anchos.forEach((a, i) => { ws.getColumn(i + 1).width = a; });
        const U = 12, C1 = 2, C2 = 11;
        let r = banda(wb, ws, U, 'Evolución del OTIF · ' + ctx.titulo, 'Cada barra es el porcentaje de pedidos a tiempo y completos del día', textoPeriodo(d, p, ctx.ahora), ctx.logo);
        const der = { vertical: 'middle', horizontal: 'right', indent: 1 };
        const cab = { f: letraDe(9, K.blanco, { bold: true }), fill: relleno(K.azul), al: { vertical: 'middle', horizontal: 'right', indent: 1, wrapText: true } };
        const cabIzq = Object.assign({}, cab, { al: { vertical: 'middle', horizontal: 'left', indent: 1 } });

        const tabla = (titulo, grupos, etiquetas, conDia) => {
            tituloSeccion(ws, r, C1, C2, titulo); r++;
            ws.getRow(r).height = 6; r++;
            ws.getRow(r).height = 30;
            bloque(ws, r, C1, r, C2, { fill: relleno(K.azul) });
            pon(ws, r, 2, etiquetas[0], cabIzq);
            pon(ws, r, 3, etiquetas[1], cabIzq);
            pon(ws, r, 4, 'Pedidos', cab);
            pon(ws, r, 5, 'A tiempo', cab); pon(ws, r, 6, '%', cab);
            pon(ws, r, 7, 'Completos', cab); pon(ws, r, 8, '%', cab);
            pon(ws, r, 9, 'A tiempo y completos', cab); pon(ws, r, 10, 'OTIF', cab);
            pon(ws, r, 11, 'OTIF, de 0% a 100%', Object.assign({}, cab, { f: letraDe(8, K.bandaSub, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } }));
            r++;
            const a = r;
            grupos.forEach((g, i) => {
                ws.getRow(r).height = 20;
                bloque(ws, r, C1, r, C2, { fill: relleno(i % 2 ? K.cebra : K.blanco), b: { bottom: linea(K.pelo) } });
                if (conDia) {
                    const f = fechaDe(g.k);
                    pon(ws, r, 2, f, { f: letraDe(10, K.azul, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 }, nf: 'dd/mm/yyyy' });
                    pon(ws, r, 3, DIAS[f.getUTCDay()], { f: letraDe(9.5, K.gris), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
                } else {
                    const m = Number(String(g.k).split('-')[1]) - 1;
                    pon(ws, r, 2, mayus(MESES[m]), { f: letraDe(10, K.azul, { bold: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
                    pon(ws, r, 3, String(g.k).split('-')[0], { f: letraDe(9.5, K.gris), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
                }
                pon(ws, r, 4, g.pedidos, { f: letraDe(10), al: der, nf: '#,##0' });
                pon(ws, r, 5, g.aTiempo, { f: letraDe(10), al: der, nf: '#,##0' });
                pon(ws, r, 6, div(g.aTiempo, g.pedidos), { f: letraDe(9.5, K.gris), al: der, nf: '0.0%' });
                pon(ws, r, 7, g.completas, { f: letraDe(10), al: der, nf: '#,##0' });
                pon(ws, r, 8, div(g.completas, g.pedidos), { f: letraDe(9.5, K.gris), al: der, nf: '0.0%' });
                pon(ws, r, 9, g.otif, { f: letraDe(10), al: der, nf: '#,##0' });
                pon(ws, r, 10, div(g.otif, g.pedidos), { f: letraDe(10.5, K.azul, { bold: true }), al: der, nf: '0.0%' });
                // Solo la barra: el formato ;;; esconde el numero
                pon(ws, r, 11, div(g.otif, g.pedidos), { nf: ';;;' });
                r++;
            });
            // Un dia con 1 pedido da 100% y no es el mejor dia: su barra va clara
            const tope = grupos.reduce((m, g) => Math.max(m, g.pedidos), 0);
            const pocos = (g) => g.pedidos < tope * 0.15;
            let desde = 0, hayPocos = false;
            for (let i = 1; i <= grupos.length; i++) {
                if (i === grupos.length || pocos(grupos[i]) !== pocos(grupos[desde])) {
                    const claro = pocos(grupos[desde]);
                    if (claro) hayPocos = true;
                    barra(ws, 'K' + (a + desde) + ':K' + (a + i - 1), claro ? K.indigoBarra : K.indigo);
                    desde = i;
                }
            }
            if (hayPocos) {
                ws.getRow(r).height = 18;
                ws.mergeCells(r, C1, r, C2);
                pon(ws, r, C1, 'Las barras claras son ' + (conDia ? 'días' : 'meses') + ' con muy pocos pedidos: su porcentaje pesa poco en el total.',
                    { f: letraDe(8.5, K.grisClaro, { italic: true }), al: { vertical: 'middle', horizontal: 'left', indent: 1 } });
                r++;
            }
            ws.getRow(r).height = 20; r++;
        };

        const detalle = d.detalle || [];
        if (!p.mes) tabla('Mes por mes', agrupar(detalle, (e) => String(e.fecha).slice(0, 7)), ['Mes', 'Año'], false);
        const filaDias = r;
        tabla('Día por día', agrupar(detalle, (e) => e.fecha), ['Fecha', 'Día'], true);
        void filaDias;

        ws.pageSetup = {
            orientation: 'portrait', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, horizontalCentered: true,
            margins: { left: 0.3, right: 0.3, top: 0.35, bottom: 0.45, header: 0.2, footer: 0.25 }
        };
        ws.headerFooter.oddFooter = '&L&8&K707EAEEvolución del OTIF · ' + ctx.titulo + '&R&8&K707EAEPágina &P de &N';
        return ws;
    }

    // ── HOJA DETALLE ────────────────────────────────────────────────────────
    function hojaDetalle(wb, d, p, ctx) {
        const ws = wb.addWorksheet('Detalle', { properties: { tabColor: { argb: K.azul } }, views: [{ state: 'frozen', xSplit: 3, ySplit: 1, showGridLines: false, zoomScale: 100 }] });
        const centro = { vertical: 'middle', horizontal: 'center' };
        const izq = { vertical: 'middle', horizontal: 'left', indent: 1 };
        const cols = [
            { t: 'Fecha', w: 12.5, al: centro, nf: 'dd/mm/yyyy' },
            { t: 'Viaje', w: 9, al: centro, nf: '"#"0' },
            { t: 'Reparto', w: 15, al: izq, negrita: true },
            { t: 'Chofer', w: 28, al: izq },
            { t: 'Contrato', w: 13, al: izq },
            { t: 'Unidad', w: 24, al: izq },
            { t: 'Escuela', w: 46, al: izq },
            { t: 'Estado', w: 17, al: izq },
            { t: 'Hora llegada', w: 10, al: centro, nf: 'hh:mm' },
            { t: 'Límite', w: 9, al: centro, nf: 'hh:mm' },
            { t: 'A tiempo', w: 10, al: centro },
            { t: 'Incidencias', w: 28, al: izq },
            { t: 'Completo', w: 10.5, al: centro },
            { t: 'OTIF', w: 9, al: centro, negrita: true },
            { t: 'Motivo', w: 24, al: izq },
        ];
        // El estilo va en la columna: las celdas lo heredan y el archivo no pesa
        cols.forEach((c, i) => {
            const col = ws.getColumn(i + 1);
            col.width = c.w;
            col.font = letraDe(9.5, K.azul, c.negrita ? { bold: true } : undefined);
            col.alignment = c.al;
            col.border = { bottom: linea(K.pelo) };
            if (c.nf) col.numFmt = c.nf;
        });
        const cab = ws.getRow(1);
        cab.height = 30;
        cols.forEach((c, i) => {
            pon(ws, 1, i + 1, c.t, {
                f: letraDe(9.5, K.blanco, { bold: true }), fill: relleno(K.azul),
                al: { vertical: 'middle', horizontal: c.al.horizontal, indent: c.al.indent || 0, wrapText: true },
                b: { bottom: linea(K.indigo, 'medium') }, nf: '@'
            });
        });
        const si = (v) => (v == null ? '' : (v ? 'Sí' : 'No'));
        // Por fecha, viaje y hora: asi cada reparto se lee de corrido
        const detalle = (d.detalle || []).slice().sort((a, b) =>
            (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0)
            || ((a.viaje || 0) - (b.viaje || 0))
            || (String(a.hora || '99:99') < String(b.hora || '99:99') ? -1 : String(a.hora || '99:99') > String(b.hora || '99:99') ? 1 : 0));
        for (const e of detalle) {
            const fila = ws.addRow([
                fechaDe(e.fecha), e.viaje, e.reparto || '', e.chofer || '', e.contrato || '', e.unidad || '', e.escuela || '',
                ESTADOS[String(e.estado || '').toUpperCase()] || e.estado || '', horaDe(e.hora), horaDe(e.limite),
                si(e.aTiempo), e.incidencias || '', si(e.completa),
                e.otif === 'Si' ? 'Sí' : (e.otif || ''), e.motivo || ''
            ]);
            fila.height = 18;
        }
        const n = Math.max(2, detalle.length + 1);
        ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
        const regla = (ref, texto, fuente, fondo, prioridad) => ({
            ref, rules: [{
                type: 'cellIs', operator: 'equal', formulae: ['"' + texto + '"'], priority: prioridad,
                style: Object.assign({ font: fuente }, fondo ? { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: fondo } } } : {})
            }]
        });
        const rango = (c) => c + '2:' + c + n;
        let pr = 1;
        ['K', 'M', 'N'].forEach((c) => {
            ws.addConditionalFormatting(regla(rango(c), 'Sí', { color: { argb: K.verdeTexto }, bold: true }, K.verdeFondo, pr++));
            ws.addConditionalFormatting(regla(rango(c), 'No', { color: { argb: K.rojoTexto }, bold: true }, K.rojoFondo, pr++));
            ws.addConditionalFormatting(regla(rango(c), 'Fuera', { color: { argb: K.grisClaro }, italic: true }, null, pr++));
        });
        ws.addConditionalFormatting(regla(rango('H'), 'No entregada', { color: { argb: K.rojoTexto }, bold: true }, null, pr++));
        ws.addConditionalFormatting(regla(rango('H'), 'Sin marcar', { color: { argb: K.ambarTexto }, bold: true }, null, pr++));
        ws.addConditionalFormatting(regla(rango('H'), 'Llegó, sin cerrar', { color: { argb: K.ambarTexto }, bold: true }, null, pr++));
        ws.addConditionalFormatting({
            ref: rango('O'), rules: [{ type: 'expression', formulae: ['LEN(O2)>0'], priority: pr++, style: { font: { color: { argb: K.ambarTexto }, bold: true } } }]
        });
        ws.addConditionalFormatting({
            ref: rango('L'), rules: [{ type: 'expression', formulae: ['LEN(L2)>0'], priority: pr++, style: { font: { color: { argb: K.rojoTexto } } } }]
        });
        ws.addConditionalFormatting({
            ref: 'A2:O' + n, rules: [{ type: 'expression', formulae: ['MOD(ROW(),2)=1'], priority: pr++, style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: K.cebra } } } }]
        });
        ws.pageSetup = {
            orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1',
            margins: { left: 0.3, right: 0.3, top: 0.35, bottom: 0.45, header: 0.2, footer: 0.25 }
        };
        ws.headerFooter.oddFooter = '&L&8&K707EAEOTIF · ' + ctx.titulo + ' · Detalle&R&8&K707EAEPágina &P de &N';
        return ws;
    }

    // ── HOJA INCIDENCIAS SIN CRUZAR ─────────────────────────────────────────
    function hojaSinCruzar(wb, d, p, ctx) {
        const inc = d.incidencias || {};
        const filas = []
            .concat((inc.generales || []).map((i) => [i, 'No dice qué escuela']))
            .concat((inc.sinAsignar || []).map((i) => [i, 'No hay una entrega a esa escuela ese día']));
        if (!filas.length) return null;
        filas.sort((a, b) => (a[0].fecha < b[0].fecha ? -1 : a[0].fecha > b[0].fecha ? 1 : 0));
        const ws = wb.addWorksheet('Incidencias sin cruzar', { properties: { tabColor: { argb: K.ambar } }, views: [{ showGridLines: false, zoomScale: 100 }] });
        const anchos = [3, 14, 26, 44, 34, 44, 3];
        anchos.forEach((a, i) => { ws.getColumn(i + 1).width = a; });
        const U = 7, C1 = 2, C2 = 6;
        let r = banda(wb, ws, U, 'Incidencias sin cruzar · ' + ctx.titulo, 'Reclamos de Atención al Cliente que no se pudieron unir a un pedido: no bajan el OTIF', textoPeriodo(d, p, ctx.ahora), ctx.logo);
        const izq = { vertical: 'middle', horizontal: 'left', indent: 1 };
        ws.getRow(r).height = 24;
        ['Fecha', 'Unidad', 'Establecimiento', 'Tipo', 'Por qué no se cruzó'].forEach((t, i) => {
            pon(ws, r, C1 + i, t, { f: letraDe(9.5, K.blanco, { bold: true }), fill: relleno(K.azul), al: izq });
        });
        r++;
        filas.forEach((x, i) => {
            ws.getRow(r).height = 20;
            bloque(ws, r, C1, r, C2, { fill: relleno(i % 2 ? K.cebra : K.blanco), b: { bottom: linea(K.pelo) } });
            pon(ws, r, 2, fechaDe(x[0].fecha), { f: letraDe(9.5, K.azul, { bold: true }), al: izq, nf: 'dd/mm/yyyy' });
            pon(ws, r, 3, x[0].unidad || '—', { f: letraDe(9.5), al: izq });
            pon(ws, r, 4, x[0].establecimiento || '', { f: letraDe(9.5), al: izq });
            pon(ws, r, 5, x[0].tipo || '', { f: letraDe(9.5), al: izq });
            pon(ws, r, 6, x[1], { f: letraDe(9.5, K.ambarTexto), al: izq });
            r++;
        });
        ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.3, right: 0.3, top: 0.35, bottom: 0.45, header: 0.2, footer: 0.25 } };
        return ws;
    }

    /** Lee ancho y alto de un PNG (base64, con o sin el encabezado data:). */
    function medidasPng(base64) {
        try {
            const limpio = String(base64).slice(String(base64).indexOf(',') + 1).slice(0, 44);
            const bin = typeof atob === 'function' ? atob(limpio) : Buffer.from(limpio, 'base64').toString('binary');
            const n = (i) => ((bin.charCodeAt(i) << 24) | (bin.charCodeAt(i + 1) << 16) | (bin.charCodeAt(i + 2) << 8) | bin.charCodeAt(i + 3)) >>> 0;
            const ancho = n(16), alto = n(20);
            return ancho && alto ? { ancho, alto } : null;
        } catch (_) { return null; }
    }

    /**
     * Arma el libro.
     *   ExcelJS   la libreria
     *   d         la respuesta de GET /kpi/otif?detalle=1
     *   p         { anio, mes ('' = el año), nombre }
     *   opciones  { logoBase64?: png blanco para la banda, ahora?: Date }
     * Devuelve el Workbook (despues: wb.xlsx.writeBuffer()).
     */
    function armarLibro(ExcelJS, d, p, opciones) {
        opciones = opciones || {};
        d = d || {};
        const ahora = opciones.ahora || new Date();
        const wb = new ExcelJS.Workbook();
        wb.creator = 'Sistema de Tráfico R14';
        wb.company = 'Real de Catorce';
        wb.title = 'OTIF ' + (p && p.nombre ? p.nombre : '');
        wb.created = ahora;
        wb.modified = ahora;
        const titulo = p && p.mes ? mayus(p.mes) + ' ' + p.anio : 'Año ' + (p ? p.anio : '');
        let logo = null;
        if (opciones.logoBase64) {
            const m = medidasPng(opciones.logoBase64);
            if (m) {
                try { logo = { id: wb.addImage({ base64: opciones.logoBase64, extension: 'png' }), ancho: m.ancho, alto: m.alto }; } catch (_) { logo = null; }
            }
        }
        const ctx = { titulo, ahora, logo };
        hojaResumen(wb, d, p || {}, ctx);
        hojaEvolucion(wb, d, p || {}, ctx);
        hojaDetalle(wb, d, p || {}, ctx);
        hojaSinCruzar(wb, d, p || {}, ctx);
        wb.views = [{ x: 0, y: 0, width: 24000, height: 14000, firstSheet: 0, activeTab: 0, visibility: 'visible' }];
        return wb;
    }

    return { armarLibro, version: '1' };
});
