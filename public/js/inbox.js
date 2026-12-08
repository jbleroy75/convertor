/* Boîte de réception d'une demande de fichiers : /r/<id>#<clé privée + jeton> */
(function () {
  'use strict';
  const { $, el, setChildren, formatBytes, formatDate, showError, apiJson } = window.UI;
  const C = window.ConvertorCrypto;
  const STORE_KEY = 'convertor.requests';

  const id = location.pathname.split('/')[2] || '';
  const inboxStr = location.hash.slice(1);
  const error = $('#error');
  let box = null;
  let auth = null;
  let info = null;
  const opened = new Map(); // id du dépôt → { secret, meta }

  const fail = (msg) => {
    $('#loading').hidden = true;
    showError(error, msg);
  };

  function remember(r) {
    try {
      const items = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
      const known = items.find((x) => x.id === r.id);
      const next = known ? items.map((x) => (x.id === r.id ? { ...x, ...r } : x)) : [r, ...items];
      localStorage.setItem(STORE_KEY, JSON.stringify(next.slice(0, 50)));
      return known || r;
    } catch {
      return r;
    }
  }

  async function start() {
    try {
      box = await C.openInbox(C.b64urlDecode(inboxStr));
    } catch {
      return fail('Lien de boîte de réception incomplet ou abîmé.');
    }
    const ownerToken = C.b64urlEncode(box.ownerToken);
    auth = { Authorization: `Bearer ${ownerToken}` };
    const data = await load();
    if (!data) return;
    info = await C.decryptMeta(await C.requestInfoKey(box.pub), C.b64urlDecode(data.encInfo));
    document.title = `${info.title} — Boîte de réception`;
    $('#inbox-title').replaceChildren(el('span', {}, info.title));
    $('#inbox-lead').textContent = 'Les fichiers déposés sont déchiffrés ici, dans votre navigateur, avec votre clé privée.';
    const saved = remember({ id, title: info.title, expiresAt: data.expiresAt, pub: C.b64urlEncode(box.pub), inbox: inboxStr, ownerToken });
    $('#deposit-link').value = `${location.origin}/d/${id}#${C.b64urlEncode(box.pub)}`;
    $('#loading').hidden = true;
    $('#share-card').hidden = false;
    $('#files-card').hidden = false;

    const sw = $('#inbox-notify');
    sw.checked = !!saved.notify;
    const hint = $('#inbox-notify-hint');
    sw.addEventListener('change', async () => {
      const on = sw.checked;
      hint.hidden = true;
      try {
        if (on) {
          await window.Notify.askPermission();
          if (!(await window.Notify.enable({ kind: 'request', id, ownerToken, label: info.title, url: location.href }))) throw new Error('Impossible d’activer les notifications.');
        } else await window.Notify.disable({ kind: 'request', id, ownerToken });
        remember({ id, notify: on });
      } catch (e) {
        sw.checked = !on;
        hint.textContent = e.message;
        hint.hidden = false;
      }
    });
    await render(data);
    setInterval(() => load().then((d) => d && render(d)), 30_000);
  }

  async function load() {
    try {
      return await apiJson(`/api/requests/${encodeURIComponent(id)}/deposits`, { headers: auth });
    } catch (e) {
      fail(e.status === 404 ? 'Cette demande n’existe plus (supprimée, ou expirée depuis plus d’un mois).' : e.message);
      return null;
    }
  }

  async function openDeposit(d) {
    if (opened.has(d.id)) return opened.get(d.id);
    const secret = await C.unwrapSecret(box.privateKey, C.b64urlDecode(d.wrappedKey));
    const keys = await C.deriveKeys({ secret, hkdfSalt: C.b64urlDecode(d.hkdfSalt) });
    const o = { secret, meta: await C.decryptMeta(keys.metaKey, C.b64urlDecode(d.encMeta)) };
    opened.set(d.id, o);
    return o;
  }

  async function render(data) {
    const state = $('#inbox-state');
    state.textContent = data.open ? `Ouverte jusqu’au ${formatDate(data.expiresAt)}` : 'Close';
    state.classList.toggle('closed', !data.open);
    $('#inbox-close').hidden = !data.open;
    $('#files-count').textContent = data.deposits.length ? `${data.deposits.length} fichier${data.deposits.length > 1 ? 's' : ''} reçu${data.deposits.length > 1 ? 's' : ''}` : 'Fichiers reçus';
    if (!data.deposits.length)
      return setChildren($('#deposits'), el('li', { class: 'empty' }, el('span', {}, el('b', {}, 'Rien pour l’instant'), 'Partagez le lien de dépôt : les fichiers apparaîtront ici.')));
    const rows = [];
    for (const d of data.deposits) {
      let o;
      try {
        o = await openDeposit(d);
      } catch (e) {
        rows.push(el('li', {}, el('span', { class: 'fmeta' }, el('span', { class: 'name' }, 'Dépôt illisible'), el('span', { class: 'size bad' }, e.message))));
        continue;
      }
      const m = o.meta;
      rows.push(
        el(
          'li',
          {},
          window.FileIcons.node(window.UI.extOf(m.name)),
          el(
            'span',
            { class: 'fmeta' },
            el('span', { class: 'name', title: m.name }, m.name),
            el('span', { class: 'size' }, `${formatBytes(d.size)} · ${formatDate(d.completedAt)}${m.zipped && m.fileCount > 1 ? ` · ${m.fileCount} fichiers` : ''}`),
            m.from ? el('span', { class: 'from' }, `De : ${m.from}`) : null,
            m.message ? el('p', { class: 'note' }, m.message) : null
          ),
          el('a', { class: 'btn primary small', href: `/t/${d.id}#${C.b64urlEncode(o.secret)}`, target: '_blank', rel: 'noopener' }, 'Télécharger')
        )
      );
    }
    setChildren($('#deposits'), ...rows);
  }

  $('#deposit-copy').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    try {
      await navigator.clipboard.writeText($('#deposit-link').value);
    } catch {
      $('#deposit-link').select();
      document.execCommand('copy');
    }
    b.textContent = 'Copié ✓';
    setTimeout(() => (b.textContent = 'Copier'), 2000);
  });
  $('#deposit-link').addEventListener('focus', (e) => e.target.select());
  $('#inbox-refresh').addEventListener('click', () => load().then((d) => d && render(d)));

  $('#inbox-close').addEventListener('click', async () => {
    if (!confirm('Ne plus accepter de nouveaux fichiers ? Les fichiers déjà reçus restent disponibles.')) return;
    await apiJson(`/api/requests/${encodeURIComponent(id)}/close`, { method: 'POST', headers: auth }).catch((e) => showError(error, e.message));
    const d = await load();
    if (d) render(d);
  });

  $('#inbox-delete').addEventListener('click', async () => {
    if (!confirm('Supprimer définitivement la demande et TOUS les fichiers reçus ?')) return;
    try {
      await apiJson(`/api/requests/${encodeURIComponent(id)}`, { method: 'DELETE', headers: auth });
      const items = JSON.parse(localStorage.getItem(STORE_KEY) || '[]').filter((x) => x.id !== id);
      localStorage.setItem(STORE_KEY, JSON.stringify(items));
      location.href = '/#recevoir';
    } catch (e) {
      showError(error, e.message);
    }
  });

  start().catch((e) => fail(e.message));
})();
