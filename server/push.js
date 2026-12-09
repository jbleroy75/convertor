'use strict';

/*
 * Notifications Web Push (« Votre fichier a été téléchargé », « Nouveau dépôt »…).
 *
 * - Clés VAPID générées au premier démarrage et gardées dans <dataDir>/vapid.json
 *   (ou fournies par VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).
 * - Le contenu de la notification est chiffré pour le navigateur (RFC 8291) et ne contient
 *   que l'identifiant de l'envoi : c'est le navigateur qui retrouve le nom du fichier, gardé
 *   chez lui. Le serveur ne connaît toujours pas les noms de fichiers.
 * - Seuls les services de push des navigateurs sont acceptés comme destination (pas de SSRF).
 */

const fsp = require('fs/promises');
const path = require('path');
const webpush = require('web-push');
const config = require('./config');

// Envoi effectif, remplaçable par les tests : web-push ≥ 4 est un module ESM, et `require('web-push')` renvoie un
// espace de noms en lecture seule (ses fonctions ne peuvent plus être remplacées directement).
const transport = { sendNotification: (...args) => webpush.sendNotification(...args) };

const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

function cleanSubscription(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const { endpoint, keys } = sub;
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname)) return null;
  const ok = (v, max) => typeof v === 'string' && /^[A-Za-z0-9_=-]+$/.test(v) && v.length <= max;
  if (!keys || !ok(keys.p256dh, 200) || !ok(keys.auth, 50)) return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

class Push {
  constructor(dataDir = config.dataDir) {
    this.file = path.join(dataDir, 'vapid.json');
    this.enabled = config.push.enabled;
    this.publicKey = null;
    this.last = new Map();
  }

  async init() {
    if (!this.enabled) return;
    let keys;
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      keys = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY };
    } else {
      try {
        keys = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      } catch {
        keys = webpush.generateVAPIDKeys();
        await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await fsp.writeFile(this.file, JSON.stringify(keys), { mode: 0o600 });
      }
    }
    webpush.setVapidDetails(config.push.subject, keys.publicKey, keys.privateKey);
    this.publicKey = keys.publicKey;
  }

  /** Ajoute un abonnement à un enregistrement (envoi ou demande). Renvoie false s'il est invalide. */
  subscribe(record, sub) {
    const clean = cleanSubscription(sub);
    if (!clean) return false;
    record.push = (record.push || []).filter((s) => s.endpoint !== clean.endpoint);
    record.push.push(clean);
    record.push = record.push.slice(-config.push.maxSubscriptions);
    return true;
  }

  unsubscribe(record, endpoint) {
    record.push = (record.push || []).filter((s) => s.endpoint !== endpoint);
  }

  /**
   * Envoie une notification à tous les abonnés d'un enregistrement, sans bloquer l'appelant.
   * throttleMs : au plus une notification de ce type par enregistrement pendant ce délai.
   */
  notify(record, payload, save, { throttleMs = 0 } = {}) {
    if (!this.publicKey || !record.push?.length) return;
    const key = `${record.id}:${payload.type}`;
    const now = Date.now();
    if (throttleMs && now - (this.last.get(key) || 0) < throttleMs) return;
    this.last.set(key, now);
    if (this.last.size > 10_000) this.last.clear();
    const body = JSON.stringify(payload);
    Promise.all(
      record.push.map((sub) =>
        transport.sendNotification(sub, body, { TTL: 24 * 3600, urgency: 'normal', timeout: 10_000 }).then(
          () => null,
          (err) => {
            if (err.statusCode === 404 || err.statusCode === 410) return sub.endpoint; // abonnement mort
            console.warn('[push]', err.statusCode || err.code || err.message);
            return null;
          }
        )
      )
    )
      .then((dead) => {
        const gone = dead.filter(Boolean);
        if (!gone.length) return;
        record.push = record.push.filter((s) => !gone.includes(s.endpoint));
        return save(record);
      })
      .catch((e) => console.warn('[push]', e.message));
  }
}

module.exports = { Push, cleanSubscription, transport };
