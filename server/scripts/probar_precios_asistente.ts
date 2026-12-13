/**
 * Prueba el costo en dolares de cada respuesta de la IA (src/asistente/precios.ts).
 *
 *   cd server && npx ts-node scripts/probar_precios_asistente.ts
 */
import { costoDeRespuesta, precioDe } from '../src/asistente/precios';

let todo = true;
const esperar = (que: string, ok: boolean, detalle?: any) => {
    console.log('  %s %s%s', ok ? 'OK  ' : 'MAL ', que, ok ? '' : '   <- ' + JSON.stringify(detalle));
    if (!ok) todo = false;
};
const cerca = (a: number, b: number) => Math.abs(a - b) < 1e-9;

console.log('\n1. Precios por modelo');
esperar('Opus 5.5: 4 / 20 / 0,20 por millon', precioDe('claude-opus-5-5').entrada === 4 && precioDe('claude-opus-5-5').salida === 20 && precioDe('claude-opus-5-5').lecturaCache === 0.2);
esperar('"claude-opus-5" no se confunde con 5.5', precioDe('claude-opus-5').entrada === 5);
esperar('un modelo desconocido se cobra como Opus 5.5', precioDe('algo-raro').entrada === 4);

console.log('\n2. Una respuesta comun');
{
    // 10.000 de entrada, 2.000 de salida, 50.000 del cache, 3.000 escritos en el cache
    const r = costoDeRespuesta({
        model: 'claude-opus-5-5',
        usage: { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 3_000 },
    });
    const esperado = (10_000 * 4 + 2_000 * 20 + 50_000 * 0.2 + 3_000 * 5) / 1e6;   // 0,04 + 0,04 + 0,01 + 0,015
    esperar('USD 0,105', cerca(r.usd, esperado) && cerca(r.usd, 0.105), r);
}

console.log('\n3. Cache de 1 hora: se cobra el doble de la entrada');
{
    const r = costoDeRespuesta({
        model: 'claude-opus-5-5',
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000_000 } },
    });
    esperar('1 millon escrito por 1 hora = USD 8', cerca(r.usd, 8), r);
}

console.log('\n4. Con fallback: cada intento con su modelo');
{
    const r = costoDeRespuesta({
        model: 'claude-opus-5',
        usage: {
            input_tokens: 1_000, output_tokens: 100,
            iterations: [
                { type: 'message', model: 'claude-opus-5-5', input_tokens: 1_000, output_tokens: 0 },
                { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 1_000, output_tokens: 100 },
            ],
        },
    });
    const esperado = (1_000 * 4) / 1e6 + (1_000 * 5 + 100 * 25) / 1e6;
    esperar('suma el intento rechazado (Opus 5.5) y el que contesto (Opus 5)', cerca(r.usd, esperado) && r.modelo === 'claude-opus-5', r);
}

console.log('\n5. Sin uso: cero');
esperar('respuesta sin usage = 0', costoDeRespuesta({ model: 'claude-opus-5-5' }).usd === 0);

console.log(todo ? '\nTODO OK\n' : '\nHAY ERRORES\n');
process.exit(todo ? 0 : 1);
