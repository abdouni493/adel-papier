-- =============================================================================
--  16 — POINTEUSE : ÉTAT DE LA CONNEXION (« En ligne » / « Hors ligne »)
-- -----------------------------------------------------------------------------
--  À exécuter APRÈS la partie 10 (ré-exécutable sans risque).
--
--  Avant : l'écran Pointage comparait l'heure du DERNIER CONTACT (heure du
--  serveur Supabase) à l'heure du PC qui affiche l'application. Un PC dont
--  l'horloge ou le fuseau horaire est décalé de plus de 3 minutes affichait la
--  pointeuse « hors ligne » alors que tout fonctionnait.
--
--  1. pointeuse_status()      : heure du serveur + état de la passerelle, pour
--                               un calcul « il y a combien de temps » exact.
--  2. pointeuse_bridge_ping() : la passerelle (pointeuse/bridge.mjs) signale
--                               toutes les minutes qu'elle tourne, avec son
--                               diagnostic (IP du PC, pointeuse joignable…).
--     → l'application indique précisément QUEL maillon est coupé :
--       pointeuse ↔ PC, ou PC / passerelle ↔ internet.
-- =============================================================================

alter table public.attendance_bridge add column if not exists last_seen timestamptz;
alter table public.attendance_bridge add column if not exists info jsonb;

-- -----------------------------------------------------------------------------
--  1. PASSERELLE → « je fonctionne » (appelée avec le jeton secret)
-- -----------------------------------------------------------------------------
create or replace function public.pointeuse_bridge_ping(p_token text, p_info jsonb default null)
returns timestamptz language plpgsql security definer set search_path = public as $$
begin
  perform public.pointeuse_check(p_token);
  update public.attendance_bridge
     set last_seen = now(),
         info = coalesce(p_info, info)
   where id = 1;
  return now();
end $$;
grant execute on function public.pointeuse_bridge_ping(text, jsonb) to anon, authenticated;

-- -----------------------------------------------------------------------------
--  2. APPLICATION → état de la connexion (jamais le jeton)
-- -----------------------------------------------------------------------------
create or replace function public.pointeuse_status()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v jsonb;
begin
  if not public.can_view_any('{workers,caisse,dashboard,reports}'::text[]) then
    raise exception 'permission denied (workers:view)' using errcode = '42501';
  end if;
  select jsonb_build_object(
           'server_now', now(),
           'bridge_last_seen', b.last_seen,
           'bridge_info', b.info)
    into v
    from public.attendance_bridge b
   where b.id = 1;
  return coalesce(v, jsonb_build_object('server_now', now()));
end $$;
grant execute on function public.pointeuse_status() to authenticated;

notify pgrst, 'reload schema';
