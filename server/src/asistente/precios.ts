/* ============================================================================
 * CUANTO CUESTA CADA CONSULTA, EN DOLARES
 * ============================================================================
 * Precios de lista de Anthropic (API directa), en dolares por millon de
 * tokens. Revisados el 13-dic-2026. Si Anthropic los cambia, se actualizan
 * aca y listo: lo que ya se guardo queda con el precio de su momento.
 *
 * Cada llamada a la IA devuelve cuantos tokens uso:
 *   - input_tokens: lo que leyo y no estaba guardado en el cache
 *   - cache_creation_input_tokens: lo que leyo y dejo guardado (cuesta mas:
 *     x1,25 si dura 5 minutos, x2 si dura 1 hora)
 *   - cache_read_input_tokens: lo que leyo del cache (mucho mas barato)
 *   - output_tokens: lo que escribio, incluido lo que penso antes de contestar
 *
 * Con "fallbacks" el pedido puede pasar por mas de un modelo (si uno no lo
 * quiere contestar, lo toma otro). Ahi `usage.iterations` trae cada intento
 * con su modelo, y se cobra cada uno con su precio.
 * ========================================================================= */

export interface PrecioModelo {
    /** USD por millon de tokens */
    entrada: number;
    salida: number;
    lecturaCache: number;
    /** Escribir en el cache: 5 minutos y 1 hora */
    escrituraCache5m: number;
    escrituraCache1h: number;
}

const p = (entrada: number, salida: number, lecturaCache: number): PrecioModelo => ({
    entrada, salida, lecturaCache, escrituraCache5m: entrada * 1.25, escrituraCache1h: entrada * 2,
});

/** Por prefijo del nombre del modelo, el mas largo primero (p. ej.
 *  "claude-opus-5-5" antes que "claude-opus-5"). */
const PRECIOS: Array<[string, PrecioModelo]> = [
    ['claude-fable-5-2', p(8, 40, 0.2)],
    ['claude-mythos-5-2', p(8, 40, 0.2)],
    ['claude-fable-5-1', p(10, 50, 0.25)],
    ['claude-mythos-5-1', p(10, 50, 0.25)],
    ['claude-fable-5', p(10, 50, 1)],
    ['claude-mythos-5', p(10, 50, 1)],
    ['claude-opus-5-5', p(4, 20, 0.2)],
    ['claude-opus-5', p(5, 25, 0.5)],
    ['claude-opus-4', p(5, 25, 0.5)],
    ['claude-sonnet-5-5', p(2, 10, 0.1)],
    ['claude-sonnet-5', p(2, 10, 0.2)],
    ['claude-sonnet-4', p(3, 15, 0.3)],
    ['claude-haiku-5-5', p(0.1, 0.5, 0.01)],
    ['claude-haiku-4', p(1, 5, 0.1)],
];

/** El modelo que usa el asistente si no se sabe cual contesto. */
const POR_DEFECTO = 'claude-opus-5-5';

export function precioDe(modelo: string | null | undefined): PrecioModelo {
    const m = String(modelo || '').toLowerCase().replace(/^(anthropic\.|global\.anthropic\.|us\.anthropic\.)/, '');
    const fila = PRECIOS.find(([prefijo]) => m.startsWith(prefijo));
    return fila ? fila[1] : (PRECIOS.find(([prefijo]) => prefijo === POR_DEFECTO) as [string, PrecioModelo])[1];
}

const n = (v: any): number => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Lo que cuesta un bloque de `usage` con el precio de un modelo. */
function costoDeUso(u: any, modelo: string | null | undefined): number {
    if (!u || typeof u !== 'object') return 0;
    const pr = precioDe(modelo);
    // El cache escrito viene separado por duracion cuando la API lo informa
    const det = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : null;
    const de5m = det ? n(det.ephemeral_5m_input_tokens) : 0;
    const de1h = det ? n(det.ephemeral_1h_input_tokens) : 0;
    const escrito = n(u.cache_creation_input_tokens);
    const sinDetalle = Math.max(0, escrito - de5m - de1h);   // sin detalle: se cobra como 5 minutos
    const usd = n(u.input_tokens) * pr.entrada
        + n(u.output_tokens) * pr.salida
        + n(u.cache_read_input_tokens) * pr.lecturaCache
        + (de5m + sinDetalle) * pr.escrituraCache5m
        + de1h * pr.escrituraCache1h;
    return usd / 1_000_000;
}

export interface CostoDeRespuesta {
    usd: number;
    /** El modelo que termino contestando */
    modelo: string | null;
    entrada: number;
    salida: number;
    cacheLeido: number;
    cacheEscrito: number;
}

/** Lo que costo una respuesta de la API (Message), con todos sus intentos. */
export function costoDeRespuesta(respuesta: any, modeloPedido?: string | null): CostoDeRespuesta {
    const u = respuesta && respuesta.usage;
    const modelo = (respuesta && typeof respuesta.model === 'string' && respuesta.model) || modeloPedido || null;
    const salida: CostoDeRespuesta = {
        usd: 0, modelo,
        entrada: n(u && u.input_tokens), salida: n(u && u.output_tokens),
        cacheLeido: n(u && u.cache_read_input_tokens), cacheEscrito: n(u && u.cache_creation_input_tokens),
    };
    if (!u) return salida;
    const intentos = Array.isArray(u.iterations) ? u.iterations.filter((x: any) => x && typeof x === 'object') : [];
    // Cada intento con su modelo. Sirve solo si los intentos traen sus tokens;
    // si no, vale el usage de arriba (que es el del intento que contesto).
    const conTokens = intentos.filter((x: any) => ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].some((k) => k in x));
    if (conTokens.length) {
        salida.usd = conTokens.reduce((a: number, x: any) => a + costoDeUso(x, x.model || modelo), 0);
        salida.entrada = conTokens.reduce((a: number, x: any) => a + n(x.input_tokens), 0);
        salida.salida = conTokens.reduce((a: number, x: any) => a + n(x.output_tokens), 0);
        salida.cacheLeido = conTokens.reduce((a: number, x: any) => a + n(x.cache_read_input_tokens), 0);
        salida.cacheEscrito = conTokens.reduce((a: number, x: any) => a + n(x.cache_creation_input_tokens), 0);
    } else {
        salida.usd = costoDeUso(u, modelo);
    }
    return salida;
}
