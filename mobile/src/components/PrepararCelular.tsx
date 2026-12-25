import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Modal, View, Text, ScrollView, StyleSheet, Linking, Platform, AppState,
} from 'react-native';
import * as Location from 'expo-location';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BotonToque } from './motion';
import { STORAGE_KEYS } from '../config';
import { leerEstadoCelular, marcarPreparado, queFalta, type PuntoPreparar } from '../saludGps';
import { colors, spacing, radius, font, shadow } from '../theme';

/**
 * «Preparar el celular»: los 3 ajustes para que el GPS no se corte con el
 * telefono guardado. Cada punto lleva a su ajuste y se tilda solo cuando la
 * app comprueba que quedo bien (menos la bateria, que la declara el chofer).
 */
interface Props {
  visible: boolean;
  /** Se abrio al tocar «Fichar entrada»: al cerrarla, el fichaje sigue igual. */
  paraFichar?: boolean;
  /** Para «Llamar a la oficina». null = no se muestra el boton. */
  telefonoOficina: string | null;
  onCerrar: () => void;
  /** La ubicacion y el permiso quedaron bien (una vez por apertura). */
  onListo: () => void;
}

/** Abre la lista de «ahorro de bateria» del celular y anota que se abrio. */
export function abrirAjusteBateria(): void {
  AsyncStorage.setItem(STORAGE_KEYS.bateriaPedida, JSON.stringify({ cuando: Date.now(), abrio: true })).catch(() => {});
  Linking.sendIntent('android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS')
    .catch(() => Linking.openSettings().catch(() => {}));
}

async function prenderUbicacion(): Promise<void> {
  if (Platform.OS === 'android') {
    await Location.enableNetworkProviderAsync().catch(() => {});
    if (await Location.hasServicesEnabledAsync().catch(() => false)) return;
    await Linking.sendIntent('android.settings.LOCATION_SOURCE_SETTINGS')
      .catch(() => Linking.openSettings().catch(() => {}));
    return;
  }
  await Linking.openSettings().catch(() => {});
}

async function pedirPermisoSiempre(): Promise<void> {
  // Android exige tener primero «mientras se usa» para poder pedir «siempre»
  const frente = await Location.requestForegroundPermissionsAsync();
  if (frente.status === 'granted') {
    const antes = Date.now();
    const fondo = await Location.requestBackgroundPermissionsAsync();
    if (fondo.status === 'granted') return;
    // Si tardo, el chofer vio la pantalla y volvio sin elegirlo: no se lo
    // manda de nuevo. Si volvio al toque, Android ni la mostro.
    if (fondo.canAskAgain && Date.now() - antes > 1000) return;
  }
  await Linking.openSettings();
}

export default function PrepararCelular({ visible, paraFichar, telefonoOficina, onCerrar, onListo }: Props) {
  const insets = useSafeAreaInsets();
  const [falta, setFalta] = useState<PuntoPreparar[] | null>(null);
  const avisado = useRef(false);
  const onListoRef = useRef(onListo);
  onListoRef.current = onListo;

  const comprobar = useCallback(async () => {
    try {
      const f = queFalta(await leerEstadoCelular({ fresco: true }));
      setFalta(f);
      if (!avisado.current && !f.includes('ubicacion') && !f.includes('permiso')) {
        avisado.current = true;
        onListoRef.current();
      }
    } catch { /* se vuelve a mirar en un rato */ }
  }, []);

  useEffect(() => {
    if (!visible) return;
    avisado.current = false;
    setFalta(null);
    void comprobar();
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') void comprobar(); });
    // La ubicacion se puede prender bajando la barra de arriba, sin salir de la app
    const id = setInterval(() => { if (AppState.currentState === 'active') void comprobar(); }, 2000);
    return () => { sub.remove(); clearInterval(id); };
  }, [visible, comprobar]);

  const hacer = (accion: () => Promise<void> | void) => {
    void (async () => {
      try { await accion(); } catch { Linking.openSettings().catch(() => {}); }
      await comprobar();
    })();
  };

  const todoListo = falta != null && falta.length === 0;
  const gpsListo = falta != null && !falta.includes('ubicacion') && !falta.includes('permiso');

  const punto = (clave: PuntoPreparar, n: number, titulo: string, ayuda: string, botones: React.ReactNode) => {
    const bien = falta != null && !falta.includes(clave);
    return (
      <View style={[styles.punto, bien && styles.puntoBien]}>
        <View style={styles.puntoCabeza}>
          <View style={[styles.numero, bien && styles.numeroBien]}>
            <Text style={[styles.numeroTxt, bien && styles.numeroTxtBien]}>{bien ? '✓' : n}</Text>
          </View>
          <Text style={styles.puntoTitulo}>{titulo}</Text>
        </View>
        {bien ? <Text style={styles.listo}>Listo</Text> : (
          <>
            <Text style={styles.ayuda}>{ayuda}</Text>
            {botones}
          </>
        )}
      </View>
    );
  };

  const boton = (texto: string, onPress: () => void, suave = false) => (
    <BotonToque style={[styles.boton, suave && styles.botonSuave]} onPress={onPress}>
      <Text style={[styles.botonTxt, suave && styles.botonSuaveTxt]}>{texto}</Text>
    </BotonToque>
  );

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onCerrar}>
      <ScrollView
        style={styles.fondo}
        contentContainerStyle={{
          padding: spacing.xl,
          paddingTop: Math.max(insets.top, 12) + spacing.lg,
          paddingBottom: Math.max(insets.bottom, 12) + spacing.xl,
        }}
      >
        <Text style={styles.titulo}>Preparar el celular</Text>
        <Text style={styles.para}>
          Son 3 pasos, una sola vez. Sirven para que la oficina te vea en el mapa aunque guardes el celular.
        </Text>

        {paraFichar && !gpsListo ? (
          <Text style={styles.aviso}>
            Podés fichar igual, pero sin los pasos 1 y 2 la oficina te puede perder del mapa.
          </Text>
        ) : null}

        {punto('ubicacion', 1, 'Ubicación prendida',
          'El celular tiene que tener la ubicación (GPS) prendida.',
          boton('Prender la ubicación', () => hacer(prenderUbicacion)))}

        {punto('permiso', 2, 'Permiso «Permitir todo el tiempo»',
          'En la pantalla que se abre elegí «Permitir todo el tiempo» y volvé. Si no aparece, entrá en Permisos y después en Ubicación.',
          boton('Dar el permiso', () => hacer(pedirPermisoSiempre)))}

        {punto('bateria', 3, 'Batería «Sin restricciones»',
          'En la pantalla que se abre buscá «R14» y elegí «Sin restricciones» o «No optimizar». Si no aparece, tocá arriba donde dice «No optimizadas» y elegí «Todas las apps». Después volvé y tocá «Ya lo hice».',
          <>
            {boton('Abrir el ajuste', () => hacer(abrirAjusteBateria))}
            {boton('Ya lo hice', () => hacer(marcarPreparado), true)}
          </>)}

        <BotonToque style={[styles.cerrar, gpsListo && styles.cerrarBien]} onPress={onCerrar}>
          <Text style={[styles.cerrarTxt, gpsListo && styles.cerrarBienTxt]}>
            {todoListo ? 'Listo, seguir' : gpsListo ? 'Seguir y dejar la batería para después' : paraFichar ? 'Fichar igual' : 'Ahora no'}
          </Text>
        </BotonToque>

        {telefonoOficina ? (
          <>
            <Text style={styles.oficinaTxt}>¿No te sale? La oficina te ayuda por teléfono.</Text>
            {boton('Llamar a la oficina', () => {
              Linking.openURL(`tel:${telefonoOficina.replace(/[^\d+*]/g, '')}`).catch(() => {});
            }, true)}
          </>
        ) : <Text style={styles.oficinaTxt}>¿No te sale? Llamá a la oficina.</Text>}
      </ScrollView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fondo: { flex: 1, backgroundColor: colors.bg },
  titulo: { fontSize: font['3xl'], fontWeight: font.black, color: colors.textPrimary },
  para: { fontSize: font.lg, color: colors.textSecondary, marginTop: spacing.sm, marginBottom: spacing.xl, lineHeight: 23 },
  aviso: { fontSize: font.lg, fontWeight: font.bold, color: colors.textPrimary, marginBottom: spacing.lg, lineHeight: 23 },
  punto: {
    backgroundColor: colors.card, borderRadius: radius.lg, padding: spacing.lg, marginBottom: spacing.md, ...shadow.sm,
  },
  puntoBien: { backgroundColor: colors.successBg },
  puntoCabeza: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  numero: {
    width: 36, height: 36, borderRadius: radius.full, alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.primaryLight,
  },
  numeroBien: { backgroundColor: colors.success },
  numeroTxt: { fontSize: font.xl, fontWeight: font.black, color: colors.primary },
  numeroTxtBien: { color: colors.textInverse },
  puntoTitulo: { flex: 1, fontSize: font.xl, fontWeight: font.bold, color: colors.textPrimary },
  listo: { marginTop: spacing.sm, fontSize: font.lg, fontWeight: font.bold, color: colors.success },
  ayuda: { marginTop: spacing.md, fontSize: font.lg, lineHeight: 22, color: colors.textSecondary },
  boton: {
    marginTop: spacing.md, minHeight: 56, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center',
    paddingHorizontal: spacing.lg, backgroundColor: colors.primary,
  },
  botonTxt: { fontSize: font.xl, fontWeight: font.bold, color: colors.textInverse },
  botonSuave: { backgroundColor: colors.primaryLight },
  botonSuaveTxt: { color: colors.primary },
  cerrar: {
    marginTop: spacing.sm, minHeight: 56, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center',
    paddingHorizontal: spacing.lg, backgroundColor: colors.surfaceContainer,
  },
  cerrarTxt: { fontSize: font.lg, fontWeight: font.bold, color: colors.textSecondary, textAlign: 'center' },
  cerrarBien: { backgroundColor: colors.success },
  cerrarBienTxt: { color: colors.textInverse },
  oficinaTxt: { marginTop: spacing.xl, fontSize: font.md, color: colors.textSecondary, textAlign: 'center' },
});
