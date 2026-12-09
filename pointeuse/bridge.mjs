#!/usr/bin/env node
/**
 * Passerelle POINTEUSE ZKTeco (K50 Pro…) → Supabase.
 *
 * Protocole « Attendance PUSH » (ADMS) fourni avec le SDK ZKTeco : la pointeuse
 * appelle elle-même ce serveur HTTP (Menu › COMM › Serveur Cloud / ADMS) :
 *   GET  /iclock/cdata?SN=…&options=all   → initialisation (on renvoie la config)
 *   POST /iclock/cdata?SN=…&table=ATTLOG  → pointages  « PIN \t AAAA-MM-JJ HH:MM:SS \t état \t mode … »
 *   GET  /iclock/getrequest?SN=…          → la pointeuse demande nos commandes
 *   POST /iclock/devicecmd?SN=…           → résultat des commandes
 *   GET  /iclock/ping?SN=…                → « je suis là » (pendant les envois)
 *   (certains firmwares ajoutent « .aspx » : /iclock/cdata.aspx…)
 *
 * Les pointages sont enregistrés dans Supabase via les RPC pointeuse_* (jeton
 * secret). En cas d'erreur réseau on répond une erreur à la pointeuse : elle
 * garde les pointages en mémoire et les renvoie plus tard — rien n'est perdu.
 *
 * « En ligne » dans l'application = la pointeuse a contacté la passerelle il y
 * a moins de 3 minutes. Chaque requête de la pointeuse (quelle qu'elle soit)
 * met à jour ce « dernier contact » (au plus une fois par minute), et la
 * passerelle signale aussi toutes les minutes qu'elle fonctionne, avec son
 * diagnostic (supabase/parts/16_pointeuse_connexion.sql).
 *
 * Page d'état et diagnostic : http://localhost:8090 (on peut y coller le jeton).
 *
 * Lancement : node pointeuse/bridge.mjs   (ou lancer-pointeuse.bat)
 * Aucune dépendance : Node 18+ suffit.
 */
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const VERSION = '2026-12-09';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CONFIG_FILE = path.join(HERE, 'config.json');
const LOG_FILE = path.join(HERE, 'bridge.log');

const BEAT_MS = 60_000;          // dernier contact envoyé à Supabase au plus 1×/min par pointeuse
const ONLINE_MS = 3 * 60_000;    // même seuil que l'application
const RPC_TIMEOUT_MS = 15_000;   // une requête Supabase bloquée ne doit jamais figer la pointeuse

/** horloge monotone (ms) : insensible aux changements d'heure du PC */
const mono = () => performance.now();

// ------------------------------------------------------------------- log --
const recent = [];
function log(...args) {
  const line = `[${new Date().toLocaleString('fr-FR')}] ${args.join(' ')}`;
  console.log(line);
  recent.push(line);
  if (recent.length > 200) recent.shift();
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
    if (fs.statSync(LOG_FILE).size > 5_000_000) fs.renameSync(LOG_FILE, LOG_FILE + '.old');
  } catch { /* ignore */ }
}
/** même message répété : écrit au plus une fois toutes les `everyMs` */
const lastLogged = new Map();
function logOnce(key, msg, everyMs = 10 * 60_000) {
  const t = lastLogged.get(key);
  if (t !== undefined && mono() - t < everyMs) return;
  lastLogged.set(key, mono());
  log(msg);
}

process.on('uncaughtException', (e) => log('Erreur inattendue :', e?.stack ?? e));
process.on('unhandledRejection', (e) => log('Erreur inattendue (promesse) :', e?.stack ?? e));

// ---------------------------------------------------------------- config --
const stripBom = (s) => s.replace(/^﻿/, '');

function readEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of stripBom(fs.readFileSync(file, 'utf8')).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  }
  return out;
}

/** Même URL / clé publique que l'application (src/lib/supabase.ts) quand .env manque. */
function appFallback() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'supabase.ts'), 'utf8');
    return {
      url: src.match(/FALLBACK_URL\s*=\s*'([^']+)'/)?.[1] ?? '',
      key: src.match(/FALLBACK_ANON_KEY\s*=\s*'([^']+)'/)?.[1] ?? '',
    };
  } catch {
    return { url: '', key: '' };
  }
}

const DEFAULTS = {
  port: 8090,
  token: '',
  timezone: 1,
  /** adresse du PC saisie sur la pointeuse (Serveur Cloud / ADMS) */
  serverIp: '192.168.1.50',
  /** adresse de la pointeuse (test de joignabilité) */
  deviceIp: '192.168.1.201',
  supabaseUrl: '',
  supabaseAnonKey: '',
};

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2)); } catch { /* ignore */ }
    return { ...DEFAULTS };
  }
  let raw = '';
  try {
    raw = stripBom(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const c = { ...DEFAULTS, ...JSON.parse(raw) };
    c.token = String(c.token ?? '').trim();
    c.port = Number(c.port) || DEFAULTS.port;
    c.serverIp = String(c.serverIp ?? '').trim();
    c.deviceIp = String(c.deviceIp ?? '').trim();
    return c;
  } catch (e) {
    // fichier abîmé (ex. jeton collé sans guillemets) : on garde ce qu'on peut lire
    logOnce('config', `ERREUR : pointeuse/config.json illisible (${e.message}). ` +
      `Collez le jeton sur http://localhost:${DEFAULTS.port} ou corrigez le fichier.`, 60_000);
    const token = raw.match(/"token"\s*:\s*"([^"]*)"/)?.[1]?.trim() ?? '';
    return { ...DEFAULTS, token };
  }
}

let config = loadConfig();
const env = readEnv(path.join(ROOT, '.env'));
const fallback = appFallback();

function supabaseCreds() {
  const url = config.supabaseUrl || env.VITE_SUPABASE_URL || fallback.url;
  const key = config.supabaseAnonKey || env.VITE_SUPABASE_ANON_KEY || fallback.key;
  const from = config.supabaseUrl ? 'config.json' : env.VITE_SUPABASE_URL ? '.env' : 'src/lib/supabase.ts';
  return { url: url.trim().replace(/\/+$/, ''), key: key.trim(), from };
}

// ---------------------------------------------------------- état supabase --
const supa = { ok: null, okAt: 0, error: '', hint: '' };

function explain(msg) {
  if (/Jeton de la pointeuse invalide|28000/i.test(msg)) {
    return "Jeton invalide : dans l'application, Pointage › onglet Pointeuse › Copier le jeton, " +
      'puis collez-le sur cette page (http://localhost:' + config.port + ') ou dans pointeuse/config.json.';
  }
  if (/PGRST202|Could not find the function/i.test(msg)) {
    return 'Fonction absente de la base : exécutez supabase/parts/10_pointeuse.sql dans Supabase › SQL Editor.';
  }
  if (/Invalid API key|No API key|JWT/i.test(msg)) {
    return 'Clé Supabase refusée : vérifiez VITE_SUPABASE_ANON_KEY dans le fichier .env.';
  }
  if (/délai dépassé|fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|UND_ERR|network|socket/i.test(msg)) {
    return "Supabase injoignable depuis ce PC : vérifiez la connexion internet de ce PC.";
  }
  return '';
}

function noteFailure(msg) {
  const was = supa.ok;
  supa.ok = false;
  supa.error = msg;
  supa.hint = explain(msg);
  if (was !== false) log(`Supabase : ERREUR — ${msg}${supa.hint ? ` → ${supa.hint}` : ''}`);
  else logOnce(`supa:${supa.hint || msg}`, `Supabase : toujours en erreur — ${msg}${supa.hint ? ` → ${supa.hint}` : ''}`);
}
function noteSuccess() {
  if (supa.ok === false) log('Supabase : connexion rétablie ✔');
  supa.ok = true;
  supa.okAt = mono();
  supa.error = '';
  supa.hint = '';
}

/**
 * Appel RPC Supabase. `optional` : une fonction absente (SQL pas encore exécuté)
 * n'est pas une panne — l'erreur porte alors `missing = true`.
 */
async function rpc(fn, args, { optional = false } = {}) {
  const { url, key } = supabaseCreds();
  if (!url || !key) {
    const err = new Error('VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY introuvables (.env)');
    noteFailure(err.message);
    throw err;
  }
  let res;
  let text;
  try {
    res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    const why = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      ? `délai dépassé (${RPC_TIMEOUT_MS / 1000} s)`
      : `${e?.message ?? e}${e?.cause ? ` (${e.cause.code ?? e.cause.message ?? e.cause})` : ''}`;
    const err = new Error(`${fn} → ${why}`);
    noteFailure(err.message);
    throw err;
  }
  if (!res.ok) {
    const err = new Error(`${fn} → ${res.status} ${text}`);
    err.status = res.status;
    err.missing = res.status === 404 && /PGRST202|Could not find the function/i.test(text);
    if ((err.missing && optional) || res.status === 400) {
      // Supabase répond (et le jeton est bon) : seule la fonction manque, ou une donnée est refusée
      noteSuccess();
    } else {
      noteFailure(err.message);
    }
    throw err;
  }
  noteSuccess();
  return text ? JSON.parse(text) : null;
}

// --------------------------------------------------------------- devices --
const stats = { punches: 0, lastPunch: '', devices: new Map(), lastDeviceMono: 0 };

const lastBeat = new Map(); // sn → mono ms
/** « Dernier contact » de la pointeuse : jamais bloquant pour la réponse à la pointeuse. */
function heartbeat(sn, ip, extra = {}) {
  if (!sn || !config.token) return;
  const now = mono();
  if (!extra.force && now - (lastBeat.get(sn) ?? -Infinity) < BEAT_MS) return;
  lastBeat.set(sn, now);
  rpc('pointeuse_heartbeat', {
    p_token: config.token, p_sn: sn, p_ip: ip ?? null,
    p_info: extra.info ?? null, p_push_version: extra.pushver ?? null,
  }).catch(() => {
    // nouvel essai 15 s plus tard (l'erreur est déjà dans le journal)
    lastBeat.set(sn, mono() - BEAT_MS + 15_000);
  });
}

// ------------------------------------------------------------ diagnostic --
function localIps() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal) out.push({ name, ip: a.address });
    }
  }
  return out;
}

/** La pointeuse répond-elle sur le réseau ? (un refus de connexion = elle répond) */
function probe(host, port = 4370, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let finished = false;
    const s = net.connect({ host, port });
    const done = (ok, why) => {
      if (finished) return;
      finished = true;
      s.destroy();
      resolve({ ok, why });
    };
    s.setTimeout(timeoutMs, () => done(false, 'pas de réponse'));
    s.once('connect', () => done(true, 'ok'));
    s.once('error', (e) => done(e.code === 'ECONNREFUSED', e.code ?? e.message));
  });
}

const lastProbe = { ok: null, why: '', at: 0 };
const deviceAgoS = () => (stats.lastDeviceMono ? Math.round((mono() - stats.lastDeviceMono) / 1000) : null);

async function diagnose() {
  const ips = localIps();
  const ago = deviceAgoS();
  // on ne sonde la pointeuse que si elle ne nous contacte plus
  if (config.deviceIp && (ago === null || ago > 120)) {
    const r = await probe(config.deviceIp);
    Object.assign(lastProbe, r, { at: mono() });
  } else {
    Object.assign(lastProbe, { ok: null, why: '', at: 0 });
  }
  return {
    version: VERSION,
    port: config.port,
    node: process.version,
    ips: ips.map((i) => i.ip),
    serverIp: config.serverIp,
    serverIpOk: !config.serverIp || ips.some((i) => i.ip === config.serverIp),
    deviceIp: config.deviceIp,
    deviceReachable: lastProbe.ok,
    lastDeviceRequestS: ago,
    uptimeS: Math.round(process.uptime()),
    devices: [...stats.devices].map(([sn, d]) => ({ sn, ip: d.ip, agoS: Math.round((mono() - d.mono) / 1000) })),
    punches: stats.punches,
  };
}

let pingBusy = false;
let pingRetryAt = 0;
/** Toutes les minutes : « la passerelle fonctionne » + diagnostic, visibles dans l'application. */
async function bridgePing() {
  if (pingBusy) return;
  pingBusy = true;
  try {
    const info = await diagnose().catch(() => null);
    if (info && !info.serverIpOk) {
      logOnce('serverIp', `ATTENTION : l'adresse ${config.serverIp} (saisie sur la pointeuse) n'est pas celle de ce PC ` +
        `(${info.ips.join(', ') || 'aucune adresse réseau'}). Relancez connecter-pointeuse.bat ou saisissez la bonne adresse sur la pointeuse.`);
    }
    if (!config.token) {
      logOnce('notoken', "ATTENTION : aucun jeton — copiez-le depuis l'application (Pointage › Pointeuse) " +
        `et collez-le sur http://localhost:${config.port}`);
      return;
    }
    if (mono() >= pingRetryAt) {
      try {
        await rpc('pointeuse_bridge_ping', { p_token: config.token, p_info: info }, { optional: true });
        return;
      } catch (e) {
        if (!e.missing) return;
        pingRetryAt = mono() + 30 * 60_000;
        logOnce('noping', 'Info : exécutez supabase/parts/16_pointeuse_connexion.sql dans Supabase pour que ' +
          "l'application affiche l'état de la passerelle et le diagnostic de connexion.", 6 * 3600_000);
      }
    }
    // base sans la partie 16 : on vérifie quand même le jeton et l'accès à Supabase
    // (commande n° 0 inexistante : aucune donnée modifiée)
    await rpc('pointeuse_command_result', { p_token: config.token, p_id: 0, p_return: 0 }).catch(() => undefined);
  } finally {
    pingBusy = false;
  }
}

// ------------------------------------------------------------ pointages --
function validStamp(t) {
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  if (y < 2000 || y > 2099 || mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  return d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

/** « 1\t2026-10-11 08:02:11\t0\t1\t0… » → objets */
function parseAttlog(body) {
  const rows = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const f = line.split('\t');
    const pin = (f[0] ?? '').trim();
    const t = (f[1] ?? '').trim();
    if (!pin || !validStamp(t)) {
      if (pin || t) logOnce(`badrow:${line}`, `Pointage ignoré (date invalide) : ${line.replace(/\t/g, ' ')}`);
      continue;
    }
    rows.push({ pin, t, status: Number(f[2]) || 0, verify: Number(f[3]) || 0 });
  }
  return rows;
}

/** Envoie les pointages ; une ligne refusée par la base ne bloque jamais les autres. */
async function pushLogs(sn, rows) {
  try {
    return await rpc('pointeuse_push_logs', { p_token: config.token, p_sn: sn, p_rows: rows });
  } catch (e) {
    if (e.status !== 400 || rows.length < 2) {
      if (e.status === 400) {
        log(`Pointage refusé par la base et ignoré : PIN ${rows[0]?.pin} ${rows[0]?.t} — ${e.message}`);
        return 0;
      }
      throw e;
    }
    let n = 0;
    for (const r of rows) n += await pushLogs(sn, [r]);
    return n;
  }
}

// ------------------------------------------------------------------ http --
function reply(res, body, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'text/plain',
    'Content-Length': Buffer.byteLength(body),
    Pragma: 'no-cache',
    'Cache-Control': 'no-store',
    Connection: 'close',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function optionsFor(sn) {
  return [
    `GET OPTION FROM: ${sn}`,
    'ATTLOGStamp=None',
    'OPERLOGStamp=9999',
    'ATTPHOTOStamp=None',
    'ErrorDelay=30',
    'Delay=10',
    'TransTimes=00:00;14:05',
    'TransInterval=1',
    'TransFlag=TransData AttLog OpLog EnrollUser ChgUser EnrollFP ChgFP',
    `TimeZone=${config.timezone}`,
    'Realtime=1',
    'Encrypt=None',
    'ServerVer=2.2.14',
    'PushProtVer=2.2.14',
  ].join('\n') + '\n';
}

const isLoopback = (ip) => ip === '::1' || ip.startsWith('127.');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = (s) => (s === null || s === undefined ? '—' : s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
const FORM_NONCE = crypto.randomBytes(16).toString('hex');

function saveToken(token) {
  let current = {};
  try { current = JSON.parse(stripBom(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch { current = { ...config }; }
  const next = { ...DEFAULTS, ...current, token };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2));
  applyConfig(loadConfig());
}

function statusPage(local, msg) {
  const ips = localIps();
  const serverIpOk = !config.serverIp || ips.some((i) => i.ip === config.serverIp);
  const devAgo = deviceAgoS();
  const deviceOnline = devAgo !== null && devAgo * 1000 < ONLINE_MS;
  const creds = supabaseCreds();
  const ok = (b) => (b ? '<span class="ok">✔</span>' : '<span class="ko">✘</span>');

  const devs = [...stats.devices.entries()]
    .map(([sn, d]) => {
      const s = Math.round((mono() - d.mono) / 1000);
      return `<li>${ok(s * 1000 < ONLINE_MS)} <b>${esc(sn)}</b> — ${esc(d.ip)} — dernier contact il y a ${ago(s)}</li>`;
    })
    .join('') || '<li><span class="ko">✘</span> Aucune pointeuse ne s\'est connectée depuis le démarrage de la passerelle</li>';

  const hints = [];
  if (!config.token) hints.push("Aucun jeton : collez-le ci-dessous (application › Pointage › onglet Pointeuse › Copier).");
  if (supa.ok === false) hints.push(`Supabase : ${esc(supa.error)}${supa.hint ? `<br><b>→ ${esc(supa.hint)}</b>` : ''}`);
  if (!serverIpOk) {
    hints.push(`L'adresse <b>${esc(config.serverIp)}</b> saisie sur la pointeuse (Serveur Cloud / ADMS) n'est PAS une adresse de ce PC. ` +
      `Relancez <b>connecter-pointeuse.bat</b> (en administrateur) ou saisissez sur la pointeuse l'une des adresses ci-dessous.`);
  }
  if (!deviceOnline) {
    if (lastProbe.ok === true) {
      hints.push(`La pointeuse ${esc(config.deviceIp)} répond sur le réseau mais n'appelle pas la passerelle : ` +
        `sur la pointeuse, Menu › COMM. › Serveur Cloud (ADMS) : adresse ${esc(config.serverIp)}, port ${config.port}, ` +
        'HTTPS / proxy / nom de domaine désactivés, puis redémarrez-la. Vérifiez aussi le pare-feu (connecter-pointeuse.bat).');
    } else if (lastProbe.ok === false) {
      hints.push(`La pointeuse ${esc(config.deviceIp)} ne répond pas (${esc(lastProbe.why)}) : vérifiez qu'elle est allumée, ` +
        'le câble réseau, et son adresse IP (Menu › COMM. › Ethernet).');
    }
  }

  const form = local ? `
<form method="post" action="/token">
  <input type="hidden" name="nonce" value="${FORM_NONCE}">
  <label>Jeton de la passerelle : <input name="token" size="70" placeholder="collez ici le jeton copié dans l'application" autocomplete="off"></label>
  <button>Enregistrer</button>
</form>` : '';

  return `<!doctype html><meta charset="utf-8"><title>Passerelle pointeuse</title>
<style>
body{font-family:system-ui;margin:24px;background:#111;color:#eee;max-width:1100px}
pre{background:#000;padding:12px;font-size:12px;white-space:pre-wrap}
.ok{color:#5d5}.ko{color:#f55;font-weight:bold}.box{border:1px solid #444;border-radius:8px;padding:10px 14px;margin:12px 0}
.warn{border-color:#f55;background:#2a1111}input{background:#000;color:#eee;border:1px solid #555;padding:6px}
button{padding:6px 14px;margin-left:6px}li{margin:3px 0}
</style>
<h2>Passerelle pointeuse ZKTeco → Adel Papier <small style="color:#888">v${VERSION}</small></h2>
${msg ? `<div class="box">${esc(msg)}</div>` : ''}
${hints.length ? `<div class="box warn"><b>À corriger :</b><ul>${hints.map((h) => `<li>${h}</li>`).join('')}</ul></div>` : ''}
<div class="box"><ul>
<li>${ok(supa.ok !== false)} Supabase (${esc(creds.url || 'adresse manquante')}, clé : ${esc(creds.from)}) :
  ${supa.ok === null ? 'pas encore contacté' : supa.ok ? `OK (il y a ${ago(Math.round((mono() - supa.okAt) / 1000))})` : '<span class="ko">ERREUR</span>'}</li>
<li>${ok(!!config.token)} Jeton : ${config.token ? `configuré (…${esc(config.token.slice(-6))})` : '<span class="ko">MANQUANT</span>'}</li>
<li>${ok(serverIpOk)} Adresses de ce PC : ${ips.map((i) => `<b>${esc(i.ip)}</b> (${esc(i.name)})`).join(', ') || 'aucune'} —
  adresse attendue par la pointeuse : <b>${esc(config.serverIp || '—')}</b>, port <b>${config.port}</b></li>
<li>${ok(deviceOnline)} Dernière requête d'une pointeuse : ${devAgo === null ? 'aucune' : `il y a ${ago(devAgo)}`}
  ${lastProbe.ok === null ? '' : `· test de ${esc(config.deviceIp)} : ${lastProbe.ok ? 'répond' : `<span class="ko">ne répond pas</span> (${esc(lastProbe.why)})`}`}</li>
<li>${stats.punches} pointage(s) reçu(s) depuis le démarrage ${stats.lastPunch ? '· dernier : ' + esc(stats.lastPunch) : ''}</li>
</ul></div>
${form}
<h3>Pointeuses</h3><ul>${devs}</ul>
<h3>Journal</h3><pre>${esc(recent.slice(-60).reverse().join('\n'))}</pre>
<script>setTimeout(()=>{ if(!document.activeElement||document.activeElement.tagName!=='INPUT') location.replace('/') },5000)</script>`;
}

const seenIps = new Set();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname.toLowerCase().replace(/\/+$/, '').replace(/\.aspx$/, '') || '/';
  const sn = (url.searchParams.get('SN') ?? url.searchParams.get('sn') ?? '').trim();
  const ip = (req.socket.remoteAddress ?? '').replace('::ffff:', '');
  const fromDevice = p.startsWith('/iclock/');

  if (fromDevice) {
    stats.lastDeviceMono = mono();
    if (sn) {
      stats.devices.set(sn, { ip, at: Date.now(), mono: mono() });
      // toute requête de la pointeuse (ping, envoi, commandes…) prouve qu'elle est en ligne
      const info = p === '/iclock/getrequest' ? url.searchParams.get('INFO') : null;
      if (p === '/iclock/cdata' && req.method === 'GET') {
        heartbeat(sn, ip, { force: true, pushver: url.searchParams.get('pushver') });
      } else if (info) {
        heartbeat(sn, ip, { force: true, info });
      } else {
        heartbeat(sn, ip);
      }
    }
  }
  if (!seenIps.has(ip) && !isLoopback(ip)) {
    seenIps.add(ip);
    log(`Première requête de ${ip} : ${req.method} ${req.url}`);
  }

  try {
    // ---- initialisation
    if (p === '/iclock/cdata' && req.method === 'GET') {
      log(`Pointeuse ${sn} (${ip}) connectée — pushver=${url.searchParams.get('pushver') ?? '?'}`);
      return reply(res, optionsFor(sn));
    }

    // ---- données envoyées par la pointeuse
    if (p === '/iclock/cdata' && req.method === 'POST') {
      const table = (url.searchParams.get('table') ?? '').toUpperCase();
      const body = await readBody(req);
      if (table === 'ATTLOG') {
        const rows = parseAttlog(body);
        if (rows.length) {
          const inserted = await pushLogs(sn, rows);
          stats.punches += rows.length;
          const last = rows[rows.length - 1];
          stats.lastPunch = `PIN ${last.pin} à ${last.t}`;
          log(`${rows.length} pointage(s) reçu(s) de ${sn} (${inserted} nouveau(x)) — dernier : PIN ${last.pin} ${last.t}`);
        }
        return reply(res, `OK: ${rows.length}\n`);
      }
      // OPERLOG / USERINFO / BIODATA / ATTPHOTO… : accusé de réception
      const n = body.split(/\r?\n/).filter((l) => l.trim()).length;
      if (table === 'OPERLOG' && /USER PIN=/.test(body)) log(`Pointeuse ${sn} : employé(s) modifié(s) sur l'appareil`);
      return reply(res, `OK: ${n}\n`);
    }

    // ---- la pointeuse demande des commandes
    if (p === '/iclock/getrequest') {
      if (!config.token) return reply(res, 'OK');
      let cmds = [];
      try {
        cmds = (await rpc('pointeuse_take_commands', { p_token: config.token, p_sn: sn })) ?? [];
      } catch {
        /* déjà noté dans le journal (Supabase : ERREUR …) */
      }
      if (!cmds.length) return reply(res, 'OK');
      for (const c of cmds) log(`→ commande #${c.id} envoyée : ${c.command.replace(/\t/g, ' ')}`);
      return reply(res, cmds.map((c) => `C:${c.id}:${c.command}`).join('\n') + '\n');
    }

    // ---- résultat des commandes
    if (p === '/iclock/devicecmd') {
      const body = await readBody(req);
      for (const line of body.split(/\r?\n/)) {
        const q = new URLSearchParams(line.trim());
        const id = Number(q.get('ID'));
        if (!id) continue;
        const ret = Number(q.get('Return') ?? 0);
        log(`← commande #${id} ${q.get('CMD') ?? ''} : ${ret >= 0 ? 'OK' : 'erreur ' + ret}`);
        try {
          await rpc('pointeuse_command_result', { p_token: config.token, p_id: id, p_return: ret });
        } catch (e) {
          log('Résultat de commande non enregistré :', e.message);
        }
      }
      return reply(res, 'OK');
    }

    if (fromDevice) return reply(res, 'OK'); // /iclock/ping, /iclock/fdata…

    // ---- jeton collé sur la page d'état (depuis ce PC uniquement)
    if (p === '/token' && req.method === 'POST') {
      if (!isLoopback(ip)) return reply(res, 'Interdit', 403);
      const form = new URLSearchParams(await readBody(req));
      const token = (form.get('token') ?? '').trim();
      let msg;
      if (form.get('nonce') !== FORM_NONCE) msg = 'Page expirée : rechargez-la et recommencez.';
      else if (!/^[A-Za-z0-9]{16,200}$/.test(token)) msg = "Jeton refusé : copiez-le à nouveau depuis l'application (lettres et chiffres uniquement).";
      else {
        saveToken(token);
        msg = 'Jeton enregistré ✔ — vérification en cours…';
      }
      const html = statusPage(true, msg);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    // ---- diagnostic lisible par un programme (tester-pointeuse.bat)
    if (p === '/status.json') {
      const body = JSON.stringify({ ...(await diagnose()), supabase: { ok: supa.ok, error: supa.error, hint: supa.hint }, token: !!config.token }, null, 2);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(body);
    }

    // ---- page d'état (http://localhost:8090)
    if (p === '/' || p === '/status') {
      const html = statusPage(isLoopback(ip));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    reply(res, 'Not found', 404);
  } catch (e) {
    log(`Erreur ${req.method} ${req.url} :`, e.message);
    // la pointeuse réessaiera plus tard — les pointages restent dans l'appareil
    reply(res, 'ERROR', 500);
  }
});

// ------------------------------------------------- rechargement du jeton --
function applyConfig(next) {
  const prev = config;
  config = next;
  if (next.token !== prev.token) {
    log(next.token ? 'Jeton mis à jour ✔' : 'ATTENTION : jeton retiré de config.json');
    lastBeat.clear();
    supa.ok = null;
    void bridgePing();
  }
  if (next.port !== prev.port) log(`Port modifié (${prev.port} → ${next.port}) : redémarrez la passerelle pour l'appliquer.`);
}
fs.watchFile(CONFIG_FILE, { interval: 3000 }, () => applyConfig(loadConfig()));

// ----------------------------------------------------------- démarrage --
server.listen(config.port, '0.0.0.0', () => {
  const { url, from } = supabaseCreds();
  log(`Passerelle pointeuse v${VERSION} démarrée sur le port ${config.port} — page d'état : http://localhost:${config.port}`);
  log(`Supabase : ${url || 'ADRESSE MANQUANTE'} (paramètres lus dans ${from}) · adresses de ce PC : ${localIps().map((i) => i.ip).join(', ') || 'aucune'}`);
  void bridgePing();
  setInterval(() => void bridgePing(), BEAT_MS);
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`Impossible de démarrer : le port ${config.port} est déjà utilisé — une autre passerelle tourne déjà ` +
      '(fermez son ancienne fenêtre) ou un autre programme occupe ce port.');
  } else {
    log('Impossible de démarrer :', e.message);
  }
  process.exit(1);
});
