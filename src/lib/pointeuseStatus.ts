import type { AttendanceBridge, AttendanceDevice } from '@/types';
import { serverClockKnown, serverNow } from '@/lib/supabase';

/**
 * État de la connexion de la pointeuse.
 *
 * Une pointeuse est « en ligne » quand elle a contacté la passerelle il y a
 * moins de 3 minutes (la passerelle met à jour ce dernier contact au plus une
 * fois par minute). L'âge est calculé à l'heure du SERVEUR, jamais avec la
 * seule horloge de ce PC, et un « dernier contact » qui change entre deux
 * actualisations prouve à lui seul que la pointeuse est en ligne.
 */
export const ONLINE_MS = 3 * 60 * 1000;
/** clé de `changedAt` pour la passerelle elle-même */
export const BRIDGE_KEY = '__bridge__';

/** « 2026-12-09T15:31:00.123456+00:00 » → ms (microsecondes tronquées pour tous les navigateurs). */
export function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(String(value).trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'));
  return Number.isNaN(t) ? null : t;
}

/** Âge (ms) d'un horodatage du serveur, à l'heure du serveur. */
export function ageMs(value: string | null | undefined): number | null {
  const t = parseTimestamp(value);
  return t === null ? null : serverNow() - t;
}

/** Vu il y a moins de 3 min ? `changedAt` : instant local où la valeur a changé sous nos yeux. */
export function isRecent(value: string | null | undefined, changedAt?: number): boolean {
  if (changedAt !== undefined && Date.now() - changedAt < ONLINE_MS) return true;
  const age = ageMs(value);
  if (age === null) return false;
  // heure du serveur connue : calcul exact ; sinon on tolère un PC en avance comme en retard
  return serverClockKnown() ? age < ONLINE_MS : Math.abs(age) < ONLINE_MS;
}

/** « 45 s », « 12 min », « 3 h », « 2 j » */
export function formatAge(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} j`;
}

/**
 * online  : au moins une pointeuse en ligne
 * device  : la passerelle (PC) fonctionne mais la pointeuse ne l'appelle plus
 * bridge  : la passerelle ne donne plus signe de vie (PC éteint, arrêtée, sans internet, jeton…)
 * offline : hors ligne, sans détail (passerelle ancienne ou SQL 16 non exécuté)
 * never   : aucune pointeuse n'a jamais contacté la passerelle
 */
export type PointeuseLinkState = 'online' | 'device' | 'bridge' | 'offline' | 'never';

export interface PointeuseLink {
  state: PointeuseLinkState;
  /** âge du contact le plus récent d'une pointeuse (null : inconnu) */
  deviceAgeMs: number | null;
  bridgeOnline: boolean;
  bridgeAgeMs: number | null;
}

export function pointeuseLink(
  devices: AttendanceDevice[],
  bridge: AttendanceBridge | null,
  changedAt: Record<string, number>,
): PointeuseLink {
  const ages = devices.map((d) => ageMs(d.lastSeen)).filter((a): a is number => a !== null);
  const deviceAgeMs = ages.length ? Math.min(...ages) : null;
  const bridgeOnline = !!bridge?.lastSeen && isRecent(bridge.lastSeen, changedAt[BRIDGE_KEY]);
  const bridgeAgeMs = ageMs(bridge?.lastSeen);

  // la passerelle voit la pointeuse elle-même (sa propre horloge, sans décalage possible)
  const seenByBridge = bridgeOnline && bridge?.info?.lastDeviceRequestS != null
    && bridge.info.lastDeviceRequestS * 1000 < ONLINE_MS;
  const online = seenByBridge || devices.some((d) => isRecent(d.lastSeen, changedAt[d.sn]));

  let state: PointeuseLinkState;
  if (online) state = 'online';
  else if (bridgeOnline) state = 'device';
  else if (bridge?.lastSeen) state = 'bridge';
  else if (devices.length === 0) state = 'never';
  else state = 'offline';
  return { state, deviceAgeMs, bridgeOnline, bridgeAgeMs };
}
