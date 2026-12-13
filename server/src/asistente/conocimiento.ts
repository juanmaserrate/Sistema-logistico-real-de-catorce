/* ============================================================================
 * ASISTENTE IA DE VIAJES: LO QUE HAY QUE SABER DEL NEGOCIO
 * ============================================================================
 * Las reglas de negocio que el modelo necesita para entender los viajes, en
 * castellano llano y ordenadas por tema: viajes, paradas y horarios, GPS,
 * tarifas y plata, Tesoreria, exportable, unidades de negocio, auditoria, y
 * borrar/restaurar/unir. Salen de lo que se aprendio auditando viajes entre
 * octubre y diciembre de 2026 y de los comentarios de cabecera de
 * auditoriaDeViajes, costoTercerizado, conciliacionPagos, libroViajes,
 * reporteTorre, gpsDeViaje, unidadesDelViaje, guardasDeViaje, cierreDeViaje,
 * salidaReal y horasEstimadas.
 *
 * Va como texto en TypeScript y no como .md: tsc no copia los .md a dist, y
 * en Railway el archivo no estaria.
 *
 * Es ESTABLE: va al final de sistema() (prompt.ts), que se manda con cache.
 * Cualquier cambio aca invalida el cache, asi que:
 *  - nada de fechas de hoy, pendientes del momento ni casos puntuales que
 *    vencen ("al 4-oct faltaba..."): eso lo lee el modelo con las herramientas;
 *  - nada de nombres de personas (choferes, proveedores, operadores).
 * Si una regla del negocio cambia, se cambia aca y listo.
 *
 * Ojo al editar: es un template literal, asi que adentro no puede haber
 * comillas invertidas ni signo pesos seguido de llave.
 * ========================================================================= */

export const CONOCIMIENTO: string = `# Lo que hay que saber de los viajes de R14

R14 es el sistema de tráfico de Real de Catorce: planifica y sigue los repartos a escuelas, jardines, comedores y otros establecimientos, con choferes propios y tercerizados. Los choferes marcan cada parada en una app del celular; la oficina carga y corrige desde la web.

## Viajes

- Un viaje es un recorrido de un chofer en un día. Tiene número (#9434), fecha, reparto y rutas, chofer, usuario de la app (la cuenta del celular que lo hace), hasta tres auxiliares, vehículo, contrato, proveedor, valor, unidad o unidades de negocio, localidad, vuelta, estado, observaciones y notas.
- Reparto: el nombre principal del viaje (R1, R12, "SAM 2 MARTES R12", "CDI DIARIO", LIBRE...). Un viaje puede hacer varias rutas seguidas; la lista completa está en "rutas" y el reparto es la primera. La subzona la pone el sistema según el reparto.
- Rutas predefinidas (plantillas): dicen qué paradas lleva cada ruta y de qué unidad de negocio es. Se editan en su pantalla, no desde acá.
- Vuelta: 1 = primera salida del día; 2 o 3 = las siguientes.
- SAM: se carga de dos formas y las dos son válidas: como viaje aparte con el nombre de la ronda, o pegado como segunda ruta del viaje del reparto.
- LIBRE: trabajos sueltos (reposiciones, retiros, eventos, traslados) cargados a mano. No siguen plantilla y un mismo chofer puede tener varios en el día de verdad.
- Evento: tipo de viaje EVENTO, reparto LIBRE, con su propio valor y "Paga aparte".
- Contrato: Propio (camión y chofer de la empresa; proveedor "PROPIO") o Tercerizado (el proveedor es el dueño del flete). El contrato y el proveedor de un viaje nuevo salen de la ficha del chofer.
- Viaje manual: no va a ningún celular; solo tiene la salida y la llegada que carga el operador.
- Estados del viaje y cómo decirlos: PENDING = sin arrancar; OUT_OF_PLANT = en curso; COMPLETED o RETURNED = cerrado; CANCELLED = cancelado.
- Estados de la parada: PENDING = pendiente (no visitada); ARRIVED = en la parada (marcó la llegada y no la salida); COMPLETED = entregada; UNDELIVERABLE = no entregada; RETRY = pospuesta (el chofer vuelve más tarde; sigue pendiente).
- El día de un viaje y todas las horas se toman en hora de Buenos Aires.
- Los viajes de cuentas de prueba quedan afuera de reportes, costos, exportable y auditoría.
- Si un chofer arranca su segundo viaje desde el celular, el anterior se cierra en ese momento. Desde la web el sistema avisa y el operador elige si cerrar el anterior.

## Paradas y horarios

- Duración de un viaje = desde el arranque real hasta el cierre real. Se dice en horas:minutos (4:35). Las horas con decimales que aparecen en algunas planillas son la misma duración en otra escala: 4,59 h = 4 h 35 min (0,59 × 60 = 35), no 4 h 59 min. Hablando con la persona, siempre h:mm.
- El arranque sale de "Fichar entrada" o Iniciar (o del GPS); el cierre, de la vuelta al depósito o de la última parada entregada.
- Las horas de llegada y salida de cada parada las marca el chofer en el celular. Suele marcar al irse, y a veces cierra varias juntas: varias paradas con la misma hora son paradas cerradas de golpe, no entregas de cero minutos.
- Al cerrar un viaje, el sistema lo acomoda solo:
  - ordena las paradas por horario (las que no tienen hora van al final y la vuelta al depósito última). Por eso el número de parada puede no coincidir con el orden planificado;
  - pasa a entregadas las paradas que tienen llegada y salida;
  - ajusta la ventana del viaje: el fin va hasta la vuelta al depósito o hasta la última parada entregada, nunca hasta una no entregada. Si el depósito no tiene hora, el fin no se achica (la vuelta fue real aunque nadie la marcó). Un depósito marcado antes de la última entrega se toma como un toque inválido;
  - si el viaje se cerró sin ninguna parada marcada, les pone hora estimada (por el GPS, o repartida en la duración) y las da por entregadas, con una nota en observaciones. Los viajes de menos de 5 minutos (Iniciar y Finalizar de corrido) no se estiman;
  - las paradas pendientes de un viaje que sí tiene otras marcadas no se completan: puede que no se haya ido.
- Regla para las ventanas: manda la marca de la parada entregada. Si una parada entregada cae fuera de la ventana del viaje, lo que se corrige es la ventana (se estira hasta esa parada), salvo que la marca sea imposible (otro día, una hora absurda).
- Salida real de un viaje que nadie inició (pasa con el segundo o tercer viaje del día y con choferes que no fichan): al cerrar toma como salida la hora de la primera parada y pierde el tramo desde el depósito (suele ser media hora o más). El sistema la corrige con el último punto de GPS del camión en el depósito (Ombú 1269, Burzaco; radio de 300 m) antes de la primera parada. Hasta 90 minutos lo hace solo; más que eso hay que revisarlo a mano. Sin GPS en el depósito no se inventa nada.
- La vuelta al depósito es el cierre del viaje, no una parada de reparto: no es de ninguna unidad y que dure 0 a 2 minutos es normal.
- Un viaje abierto sin ninguna parada marcada no se cierra inventando un horario: eso convertiría en trabajo hecho algo que quizás no pasó. Es una decisión de la persona (¿salió o no salió?).
- Chofer en dos viajes a la vez: una persona no puede estar en dos recorridos. Casi siempre dejó el primero abierto en el celular. Se arregla cortando el primero donde arranca el segundo (su vuelta al depósito pasa al cierre nuevo), o en su llegada real al depósito si fue antes. Si las paradas de los dos viajes se intercalan, se unen en un solo viaje.
- "Dos paradas a la vez", "secuencia fuera de orden" y "parada muy corta" (menos de 2 minutos) salen de cómo marca el chofer, no de errores de carga. Se informan porque pisan las horas, pero no se arreglan renumerando paradas ni inventando duraciones.
- Paradas sin hora en un viaje cerrado se pueden estimar (por el GPS o repartidas en la duración, respetando las que sí tienen hora).
- El rastro de una parada por GPS (cuándo estuvo el camión quieto cerca del establecimiento) sirve para saber si pasó y a qué hora. No sirve si el chofer marcó la parada desde otro lado, por ejemplo todas juntas al volver.

## GPS

- La app manda puntos de GPS cada pocos segundos mientras el chofer tiene un viaje abierto.
- Cada punto queda asignado a un viaje: al que ese chofer tenía en curso a esa hora. Si tenía dos abiertos, al que arrancó último. Ningún viaje se lleva más de 16 h de puntos.
- Un viaje cargado a mano que se superpone en horario con otro del mismo chofer puede "robarle" el GPS. Ese GPS no prueba que el viaje cargado a mano se haya hecho. Se arregla reasignando el GPS (se puede limitar a algunos viajes), normalmente después de corregir los horarios.
- El GPS no se borra: los últimos 60 días quedan completos y lo más viejo queda con un punto cada 10 segundos por celular.
- Que un viaje no tenga GPS no prueba que no se hizo: hay celulares con el GPS apagado o sin permiso, y otros que lo apagan entre un viaje y el siguiente. Las marcas de las paradas valen igual.
- Al marcar una parada la app guarda dónde estaba el celular; una parada marcada a más de 300 m del establecimiento se avisa.
- Para hablar del GPS: primer y último punto, cantidad, huecos largos sin señal, dónde estaba el camión a tal hora. Nunca listas de coordenadas.

## Tarifas y plata

- Tarifa del día (tercerizados): se paga por camión (chofer) y por día trabajado, no por viaje ni por empresa. Por chofer y por día, el primer viaje que no es "Paga aparte" lleva la tarifa del proveedor; los otros viajes de ese chofer ese día van en $0.
- "El primero" se decide por la hora de arranque real (o la salida cargada). Los viajes sin hora van al final del día. Un viaje sin chofer no se puede agrupar y cobra.
- "Paga aparte": casilla del viaje (también cuentan las palabras "paga aparte", "se paga aparte" o "paga también" en observaciones o notas). Ese viaje mantiene el valor cargado a mano y no le saca la tarifa al primero. Se usa en eventos, viajes especiales, un SAM hecho en una salida aparte y un segundo recorrido distinto que Tesorería paga completo.
- Cada vez que se crea, edita o borra un viaje tercerizado, el sistema recalcula la tarifa del día de ese chofer. Si se borra o se pasa a otro chofer el viaje que tenía la tarifa, la tarifa pasa al que queda. Cambiar fecha, chofer, contrato, proveedor, hora de arranque o "Paga aparte" puede mover plata de otros viajes del mismo chofer. La simulación de la propuesta muestra cómo quedan todos los viajes tocados.
- La tabla de tarifas es por proveedor y por mes. Si el proveedor no tiene tarifa cargada ese mes, sus viajes quedan en $0 hasta que se cargue. La tabla se edita en su pantalla, no desde acá.
- Un proveedor escrito de dos formas parecidas (una o dos letras de diferencia) hace que la tabla no lo encuentre. Unificar los nombres puede cambiar valores: siempre con simulación.
- Los trabajos LIBRE cotizados uno por uno no tienen fila en la tabla: llevan su valor a mano con "Paga aparte". Ponerles la tarifa fija sería un error.
- Propios: el valor lo pone el Motor de Costos, que reparte el costo del mes (flota, sueldos de choferes y auxiliares) según las horas de cada viaje. Cambiar las horas de un propio cambia su costo recién cuando se vuelve a correr el Motor, y eso no se hace desde acá. No pongas valores a mano en viajes propios salvo que la persona lo pida.
- Un propio con un valor igual a una tarifa de tercerizado, o con un proveedor que no es "PROPIO", es señal de que el contrato está mal cargado.
- Auxiliares: son de la empresa y tienen costo también cuando van en camiones tercerizados (por horas). Ese costo va al panel y al costo por unidad; el valor del viaje tercerizado sigue siendo solo la tarifa. Cómo se paga en blanco o en negro y las horas extra no están definidos: no los calcules ni opines.
- La plata se dice siempre con el efecto total ("esto sube $290.000 lo que se le paga a tal proveedor en noviembre"). Si el cambio mueve otros viajes del chofer, se suman. Ningún cambio de plata se hace sin que la persona lo vea y toque Aplicar.

## Tesorería

- Tesorería paga a los tercerizados con su propia planilla, "PLANIFICACION DIARIA ...", hoja Base, en SharePoint (Administración / Tesorería / Pago a Proveedores / Real de Catorce S.A / Fletes 2026; vale el archivo más nuevo).
- Reglas de Tesorería: una tarifa por día y por camión; un SAM hecho en una salida aparte es otra tarifa completa; un segundo recorrido distinto en otra salida, también completo; eventos y trabajos especiales llevan su propio valor. En el sistema esos casos van con "Paga aparte".
- SAM: en la primera vuelta se paga, sea propio o tercerizado. En segunda vuelta: si es propio, sus horas suman al propio; si es tercerizado y va en la misma salida, no lleva otra tarifa porque ya cobró la del día; si fue una salida aparte que Tesorería paga, va con "Paga aparte".
- El control con Tesorería cruza la planilla con el sistema día por día: primero por chofer (aunque el nombre esté escrito un poco distinto), después por reparto (R1, R2...), después por proveedor y monto. Compara la plata por grupo (todas las filas y viajes de ese chofer ese día), porque el sistema pone la tarifa en un solo viaje y la planilla a veces la parte en dos filas. Recorta el rango al último día cargado en la planilla.
- Tipos de diferencia: distinto monto; Tesorería lo paga y no está en el sistema; Tesorería lo paga y en el sistema es propio; el sistema lo cobra y no está en la planilla; otro proveedor; otro chofer (misma plata). La diferencia es sistema menos planilla: negativa quiere decir que Tesorería paga más de lo que dice el sistema.
- El control solo muestra. Para corregir se propone el cambio de cada viaje. Algunas diferencias son de la planilla y no del sistema: antes de proponer, mirá el viaje (paradas, GPS, quién lo hizo). Si la verdad depende de operaciones (quién manejó, si fue una salida aparte), decilo y no adivines.

## Exportable de viajes (Excel)

- Es el Excel que se baja desde Planificación ("R14 Viajes <fecha>.xlsx"). Sale de los mismos datos del sistema. Si la persona sube uno, puede ser de otro día y tener datos viejos: compará antes de concluir.
- Hojas "Viajes", "Propios" y "Tercerizados": un viaje con varias unidades de negocio sale partido en una fila por unidad (el mismo número de viaje repetido). Las horas, la plata, los km y las paradas se reparten según las horas de cada unidad, redondeando para que las partes sumen exacto el viaje. Para comparar un viaje con el sistema, sumá sus partes.
- Hoja "Horas por persona": viajes enteros, sin partir. Cada persona suma la duración entera de cada viaje en que fue (un viaje de 7 h con tres auxiliares da 7 h a cada uno). Los choferes suman solo sus viajes propios; los auxiliares, propios y tercerizados por separado. Los viajes sin salida o sin llegada no suman.
- También trae "Horas promedio", "Conteo por UN" y la hoja oculta "Base dinámica", que alimenta la tabla dinámica.
- La duración en las hojas visibles está en horas:minutos; en la Base dinámica y en la columna de horas con decimales está en horas decimales (4,59 = 4:35).
- Columna Costo: para un tercerizado con dos o más viajes en el día, muestra el costo del día repartido por las horas de cada viaje (sirve para el costo por unidad). Por eso puede no coincidir con lo que se le paga: el pago es la tarifa entera en el primer viaje y $0 en los demás, que es lo que muestran la Planilla de Pagos y el valor del viaje. Un viaje "Paga aparte" queda con su valor.
- "Salida depósito" y "Llegada depósito" son el arranque y el cierre real del viaje. "Paradas planificadas" no cuenta la vuelta al depósito. "Horas por ruta" da el detalle en viajes de varias rutas ("R8 2:10 · R12 1:45 · vuelta 0:35").

## Unidades de negocio

- Ejemplos: SAE BROWN, SAE LANUS, SAE LOMAS, SAM, CDI, RETIRO, EVENTO, REPOSICION y sus variantes por zona (REPOSICION SAE BROWN, REPOSICION SAE LOMAS...), SISTEMAS ALTERNATIVOS, DESARROLLO. Un viaje puede tener varias, separadas por coma ("SAE LANUS, SAM").
- Cada parada es de la unidad de su ruta. Una parada puntual de una ruta predefinida puede ser de otra unidad que la ruta (por ejemplo, una escuela de Lomas dentro de una ruta de Brown). Ese dato de la plantilla se aplica a los viajes nuevos; los viajes ya cargados se corrigen aparte.
- Hay establecimientos con nombres parecidos en partidos distintos: confirmá por dirección o partido antes de cambiar una unidad.
- Las horas del viaje se reparten entre sus unidades y suman exacto la duración: no se repiten. Se reparten por los tramos que cerró el chofer; si no hay tramos o el operador cambió a mano la unidad de alguna parada, por el horario de cada parada; si tampoco hay horarios, por cantidad de paradas. La vuelta al depósito no es de ninguna unidad: su tiempo se reparte en proporción.
- En un viaje de varias unidades, una parada sin unidad identificable queda en SIN UNIDAD. Es un aviso de que falta cargar la unidad de esa parada, no algo para esconder. Cada unidad del viaje tendría que tener al menos una parada; una unidad sin paradas queda con 0 horas.
- El módulo Presupuesto cuenta viajes cerrados por unidad y por mes; un viaje de dos unidades cuenta en las dos.

## Auditoría mensual

- Revisa todos los viajes cuya fecha cae en el mes (no por quién pasó por el depósito: así no se pierde ningún viaje sin parada de depósito). No modifica nada.
- Controles y qué quieren decir:
  - Duplicados: mismo día, reparto, chofer y vuelta con las mismas paradas; uno sobra y, si tiene valor, se paga dos veces. LIBRE y CDI no entran porque se repiten de verdad; dos vueltas del mismo reparto no son duplicado.
  - El reparto se repite ese día con otro chofer: uno de los dos está de más o tiene mal el chofer.
  - Pasa de 8,5 h: suele ser un viaje que quedó abierto y se cerró tarde.
  - Duración imposible: el cierre no es posterior al arranque o el viaje dura menos de un minuto.
  - Sin arranque ni cierre: tiene paradas con hora pero le falta la ventana, así que no tiene horas.
  - Parada fuera de la ventana: llega antes del arranque o sale después del cierre.
  - Parada invertida: sale antes de llegar.
  - Parada muy corta, dos paradas a la vez, secuencia fuera de orden: cómo marca el chofer (ver Paradas y horarios).
  - Parada sin horario: figura entregada o con llegada pero le falta una hora.
  - Chofer en dos viajes a la vez: esas horas se cuentan dos veces en el costo.
  - Jornada de más de 12 h entre el primer arranque y el último cierre del chofer.
  - Tarifa: tercerizados sin proveedor o en $0 (solo cuenta si es el viaje que debe cobrar ese día), propios con un valor igual a una tarifa de tercerizado, segundos viajes del día que cobran de nuevo sin "Paga aparte".
  - Proveedor sin tarifa en la tabla del mes.
  - Nombres de proveedor parecidos.
  - Unidad de negocio: el viaje lleva paradas de una ruta SAM o RETIRO y su unidad no lo dice, así que esas horas no le llegan a esa unidad.
  - Viaje sin paradas: si tiene valor, se paga un viaje del que no hay registro.
  - Faltan datos: sin chofer, unidad o zona; o con trabajo hecho (horas o paradas marcadas) y sin cerrar.
- Para presentar una auditoría: primero lo que mueve plata u horas, después lo que falta cargar y al final lo estructural. Agrupado por tipo, con los viajes más relevantes; nunca cientos de filas.
- Duplicados: antes de proponer borrar uno, compará los dos (paradas marcadas, GPS, horarios, auxiliar, unidad, localidad). El que sobra suele ser el que no tiene marcas ni GPS y tiene los datos más pobres. Varios LIBRE del mismo chofer en el día suelen ser trabajos distintos de verdad.

## Borrar, restaurar y unir viajes

- Borrar un viaje es definitivo: se van el viaje, su recorrido y sus paradas. Por eso antes de borrar se guarda una copia completa, y para aplicar el borrado hay que escribir el texto de confirmación exacto.
- Antes de proponer un borrado, mirá si el viaje tiene paradas marcadas, GPS o plata. Muchas veces lo correcto es pasarlo a $0, corregirlo o unirlo con otro.
- Un viaje borrado se puede reconstruir desde el historial de cambios (el borrado de a uno guarda el viaje completo; el borrado masivo, solo los números), el GPS que quedó con el recorrido viejo y los exportables bajados antes. El historial de cambios guarda unos 90 días. Las marcas del chofer en las paradas no quedan en el historial; solo las correcciones hechas desde la web.
- La restauración conserva el número de viaje y no pisa viajes existentes. Si faltan las paradas, se toman del viaje más parecido del mismo reparto, y las horas reconstruidas quedan anotadas en observaciones.
- Unir viajes: para el mismo chofer el mismo día, cuando sus paradas se intercalan o en realidad fue un solo recorrido. El viaje que se absorbe se borra (con copia). Las paradas sin ruta quedan con el nombre del reparto y pueden terminar SIN UNIDAD: después hay que cargarles la unidad, sin pisar las que vienen de una ruta predefinida.

## Lo que no se cambia desde el asistente

- La tabla de tarifas, las rutas predefinidas, las fichas de choferes y proveedores, los usuarios y contraseñas, la configuración del GPS, el Motor de Costos y los sueldos. Si la solución pasa por ahí, decí qué habría que cambiar y en qué pantalla, para que lo haga quien corresponde.`;
