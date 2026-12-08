/*
 * Notifications Web Push : « votre fichier a été téléchargé », « nouveau dépôt »…
 * Le nom affiché dans la notification est gardé ici, dans le navigateur (IndexedDB), jamais
 * envoyé au serveur.
 */
(function () {
  'use strict';

  const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const supported = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  let keyPromise = null;
  const serverKey = () =>
    (keyPromise ??= fetch('/api/push/key', { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j?.publicKey || null)
      .catch(() => null));

  /** Message à afficher si les notifications ne peuvent pas marcher ici (sinon null). */
  async function obstacle() {
    if (IS_IOS && !STANDALONE)
      return 'Sur iPhone et iPad, ajoutez d’abord Convertor à l’écran d’accueil (bouton Partager → « Sur l’écran d’accueil »), puis ouvrez-le depuis l’icône.';
    if (!supported()) return 'Ce navigateur ne gère pas les notifications.';
    if (!(await serverKey())) return 'Les notifications ne sont pas activées sur ce serveur.';
    if (Notification.permission === 'denied') return 'Les notifications sont bloquées pour ce site dans les réglages du navigateur.';
    return null;
  }

  /** À appeler pendant un geste de l'utilisateur (clic) : demande l'autorisation. */
  async function askPermission() {
    const why = await obstacle();
    if (why) throw new Error(why);
    if (Notification.permission === 'granted') return true;
    if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications refusées.');
    return true;
  }

  function b64ToBytes(s) {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  async function subscription() {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    const reg = await navigator.serviceWorker.ready;
    return (await reg.pushManager.getSubscription()) || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(await serverKey()) });
  }

  function db() {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('convertor', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('labels');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }
  async function setLabel(key, value) {
    const d = await db();
    await new Promise((resolve, reject) => {
      const tx = d.transaction('labels', 'readwrite');
      if (value) tx.objectStore('labels').put(value, key);
      else tx.objectStore('labels').delete(key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  const endpoint = (kind, id) => `/api/${kind === 'request' ? 'requests' : 'transfers'}/${encodeURIComponent(id)}/push`;

  /** Active les notifications pour un envoi ou une demande. L'autorisation doit déjà être accordée. */
  async function enable({ kind, id, ownerToken, label, url }) {
    if ((await obstacle()) || Notification.permission !== 'granted') return false;
    const sub = await subscription();
    const res = await fetch(endpoint(kind, id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ subscription: sub.toJSON() }),
      credentials: 'omit',
    });
    if (!res.ok) return false;
    await setLabel(`${kind}:${id}`, { label, url });
    return true;
  }

  async function disable({ kind, id, ownerToken }) {
    const reg = supported() ? await navigator.serviceWorker.getRegistration('/') : null;
    const sub = await reg?.pushManager.getSubscription();
    if (sub)
      await fetch(endpoint(kind, id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ endpoint: sub.endpoint }),
        credentials: 'omit',
      });
    await setLabel(`${kind}:${id}`, null).catch(() => {});
  }

  /**
   * Branche un interrupteur « M'avertir » : demande l'autorisation au moment du clic
   * et affiche la raison si c'est impossible.
   */
  function bindSwitch(input, hintEl) {
    input.addEventListener('change', async () => {
      if (!input.checked) return void (hintEl.hidden = true);
      try {
        await askPermission();
        hintEl.hidden = true;
      } catch (e) {
        input.checked = false;
        hintEl.textContent = e.message;
        hintEl.hidden = false;
      }
    });
  }

  window.Notify = { obstacle, askPermission, enable, disable, bindSwitch };
})();
