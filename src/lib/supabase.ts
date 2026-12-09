import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Supabase connection — Papeterie Production (paper factory).
 *
 * The credentials come from the `.env` file (VITE_SUPABASE_URL /
 * VITE_SUPABASE_ANON_KEY). The literals below are only a fallback so the
 * application also works when it is built without a `.env` (Vercel preview,
 * `lancer-cement-store.bat`, …). The anon key is a public key: it is safe in
 * the bundle, every table is protected by Row Level Security.
 */
const FALLBACK_URL = 'https://epgbdllbtycnmexorgly.supabase.co';
const FALLBACK_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVwZ2JkbGxidHljbm1leG9yZ2x5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTEzMDMxNTEsImV4cCI6MjEwNjg3OTE1MX0.wqUzLokj9fm000y2H50MNthOPU7MYsHhUK6zC1VrIm0';

export const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || FALLBACK_URL;
export const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || FALLBACK_ANON_KEY;

/* ------------------------------------------------------------------------
 * Heure du serveur Supabase.
 *
 * « Il y a combien de temps » (ex. pointeuse en ligne = vue il y a moins de
 * 3 min) doit se calculer avec l'heure du SERVEUR : l'horloge de ce PC peut
 * être décalée (fuseau horaire Windows, pile du BIOS, réglage manuel…) et un
 * décalage de quelques minutes suffisait à afficher la pointeuse hors ligne.
 * Le décalage est mesuré sur chaque réponse POST (jamais mise en cache) grâce
 * à l'en-tête HTTP « Date », et précisément par la RPC pointeuse_status().
 * ---------------------------------------------------------------------- */
let clockOffsetMs = 0;
let clockKnown = false;

/** Mémorise l'heure du serveur `serverMs`, lue entre `sentAt` et `receivedAt` (horloge locale). */
export function setServerClock(serverMs: number, sentAt: number, receivedAt: number, resolutionMs = 0): void {
  if (!Number.isFinite(serverMs) || receivedAt < sentAt || receivedAt - sentAt > 10_000) return;
  clockOffsetMs = serverMs + resolutionMs / 2 - (sentAt + receivedAt) / 2;
  clockKnown = true;
}
/** Heure actuelle du serveur (ms) — l'heure locale tant qu'elle n'est pas connue. */
export const serverNow = (): number => Date.now() + clockOffsetMs;
/** true dès qu'une réponse du serveur a donné son heure. */
export const serverClockKnown = (): boolean => clockKnown;
/** Avance (+) ou retard (−) du serveur sur l'horloge de ce PC, en ms. */
export const serverClockOffsetMs = (): number => clockOffsetMs;

const clockAwareFetch: typeof fetch = async (input, init) => {
  const sentAt = Date.now();
  const res = await fetch(input, init);
  try {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const date = method === 'POST' ? res.headers.get('date') : null;
    if (date) setServerClock(Date.parse(date), sentAt, Date.now(), 1000); // en-tête à la seconde près
  } catch {
    /* mesure facultative */
  }
  return res;
};

export const supabase: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
    storageKey: 'altech-production-auth',
  },
  global: { fetch: clockAwareFetch },
});

/** Row of `public.profiles` — the application identity of a logged-in user. */
export interface ProfileRow {
  id: string;
  full_name: string;
  username: string | null;
  email: string;
  role: 'admin' | 'worker';
  permissions: Record<string, Record<string, boolean>>;
  worker_id: string | null;
  language: string;
  is_active: boolean;
}

/**
 * Turns the identifier typed on the login page into an e-mail address.
 * Workers and admins can therefore sign in with their username *or* e-mail.
 * Falls back to the raw input when the RPC is unreachable.
 */
export async function resolveLoginEmail(identifier: string): Promise<string> {
  const id = identifier.trim();
  if (id.includes('@')) return id.toLowerCase();

  const { data, error } = await supabase.rpc('resolve_login_email', { p_identifier: id });
  if (error || !data) return id.toLowerCase();
  return String(data).toLowerCase();
}

/** Loads the profile (role + permission matrix) of a given auth user. */
export async function fetchProfile(userId: string): Promise<ProfileRow | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, username, email, role, permissions, worker_id, language, is_active')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    console.warn('[supabase] profile load failed:', error.message);
    return null;
  }
  return (data as ProfileRow) ?? null;
}

/** True when the browser could actually reach the Supabase REST endpoint. */
export async function isSupabaseReachable(): Promise<boolean> {
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/health`, {
      headers: { apikey: SUPABASE_ANON_KEY },
    });
    return res.ok;
  } catch {
    return false;
  }
}
