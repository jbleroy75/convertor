/* Onglet Transfert → « Recevoir des fichiers » : création d'une demande de fichiers. */
(function () {
  'use strict';
  const { $, el, formatDate, showError, apiJson } = window.UI;
  const C = window.ConvertorCrypto;
  const STORE_KEY = 'convertor.requests';

  // --- Bascule Envoyer / Recevoir (contrôle segmenté) ------------------------------------
  const segs = [...document.querySelectorAll('.segmented [data-sub]')];
  function selectSub(sub) {
    segs.forEach((b) => b.setAttribute('aria-selected', String(b.dataset.sub === sub)));
    $('.segmented').dataset.active = sub;
    $('#sub-send').hidden = sub !== 'send';
    $('#sub-request').hidden = sub !== 'request';
  }
  segs.forEach((b) =>
    b.addEventListener('click', () => {
      selectSub(b.dataset.sub);
      history.replaceState(null, '', b.dataset.sub === 'request' ? '#recevoir' : '#transfert');
    })
  );
  const fromHash = () => location.hash === '#recevoir' && selectSub('request');
  window.addEventListener('hashchange', fromHash);
  fromHash();

  // --- Mes demandes (localStorage : contient la clé privée de chaque boîte) ---------------
  function loadMine() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    } catch {
      return [];
    }
  }
  function saveMine(items) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(items.slice(0, 50)));
    } catch {
      /* stockage indisponible */
    }
  }

  const links = (r) => ({
    deposit: `${location.origin}/d/${r.id}#${r.pub}`,
    inbox: `${location.origin}/r/${r.id}#${r.inbox}`,
  });

  function renderMine() {
    const items = loadMine();
    $('#my-requests').hidden = !items.length;
    $('#my-requests-list').replaceChildren(
      ...items.map((r) => {
        const status = el('span', { class: 'muted small' }, '…');
        apiJson(`/api/requests/${r.id}/deposits`, { headers: { Authorization: `Bearer ${r.ownerToken}` } })
          .then((d) => (status.textContent = `${d.deposits.length} fichier(s) reçu(s)${d.open ? '' : ' · close'}`))
          .catch(() => (status.textContent = 'supprimée ou expirée'));
        return el(
          'li',
          {},
          el('div', { class: 'info' }, el('strong', {}, r.title), el('span', { class: 'muted small' }, `ouverte jusqu’au ${formatDate(r.expiresAt)}${r.notify ? ' · 🔔' : ''}`)),
          status,
          el('button', { class: 'btn ghost small', type: 'button', onclick: (e) => window.UI.copyText(links(r).deposit, e.currentTarget) }, 'Copier le lien de dépôt'),
          el('a', { class: 'btn primary small', href: links(r).inbox }, 'Ouvrir')
        );
      })
    );
  }

  // --- Création ------------------------------------------------------------------------------
  window.Notify.bindSwitch($('#req-notify'), $('#req-notify-hint'));
  const error = $('#req-error');

  $('#req-go').addEventListener('click', async () => {
    showError(error, '');
    const title = $('#req-title').value.trim();
    const message = $('#req-message').value.trim();
    if (!title) {
      $('#req-title').focus();
      return showError(error, 'Indiquez ce que vous demandez (ex. « Pièces pour le dossier de location »).');
    }
    const btn = $('#req-go');
    btn.disabled = true;
    try {
      const ownerToken = C.randomBytes(32);
      const { pub, inbox } = await C.generateRequestKeys(ownerToken);
      const encInfo = C.b64urlEncode(await C.encryptMeta(await C.requestInfoKey(pub), { title, message }));
      const created = await apiJson('/api/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: 1, openFor: Number($('#req-open').value), encInfo, ownerHash: C.b64urlEncode(await C.sha256(ownerToken)) }),
      });
      const r = { id: created.id, title, expiresAt: created.expiresAt, pub: C.b64urlEncode(pub), inbox: C.b64urlEncode(inbox), ownerToken: C.b64urlEncode(ownerToken) };
      if ($('#req-notify').checked)
        r.notify = await window.Notify.enable({ kind: 'request', id: r.id, ownerToken: r.ownerToken, label: title, url: links(r).inbox }).catch(() => false);
      saveMine([r, ...loadMine()]);
      $('#req-link').value = links(r).deposit;
      $('#req-inbox').href = links(r).inbox;
      $('#req-inbox-copy').onclick = (e) => window.UI.copyText(links(r).inbox, e.currentTarget);
      $('#req-card').hidden = true;
      $('#req-result').hidden = false;
      renderMine();
    } catch (e) {
      showError(error, `Impossible de créer la demande : ${e.message}`);
    } finally {
      btn.disabled = false;
    }
  });

  $('#req-copy').addEventListener('click', (e) => window.UI.copyText($('#req-link').value, e.currentTarget));
  $('#req-link').addEventListener('focus', (e) => e.target.select());
  $('#req-again').addEventListener('click', () => {
    $('#req-title').value = '';
    $('#req-message').value = '';
    $('#req-result').hidden = true;
    $('#req-card').hidden = false;
  });

  renderMine();
  window.RequestStore = { loadMine, saveMine, STORE_KEY };
})();
