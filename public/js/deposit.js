/* Page de dépôt : /d/<id>#<clé publique du demandeur> */
(function () {
  'use strict';
  const { $, el, setChildren, formatBytes, formatDate, setupDrop, showError, apiJson, setProgress, speedometer } = window.UI;
  const C = window.ConvertorCrypto;
  const T = window.TransferUpload;

  const id = location.pathname.split('/')[2] || '';
  const error = $('#error');
  let pub = null;
  let info = null;
  let files = [];
  let running = null;

  function fail(msg) {
    $('#loading').hidden = true;
    showError(error, msg);
  }

  async function start() {
    try {
      pub = C.b64urlDecode(location.hash.slice(1));
      if (pub.length !== C.PUB_BYTES) throw new Error();
    } catch {
      return fail('Lien incomplet : la fin du lien (après le #) est manquante. Vérifiez que vous avez copié le lien en entier.');
    }
    let req;
    try {
      req = await apiJson(`/api/requests/${encodeURIComponent(id)}`);
      info = await C.decryptMeta(await C.requestInfoKey(pub), C.b64urlDecode(req.encInfo));
    } catch (e) {
      return fail(e.status === 404 ? 'Cette demande de fichiers n’existe plus.' : 'Lien invalide ou abîmé.');
    }
    document.title = `${info.title} — Convertor`;
    $('#req-title').replaceChildren('Envoyez vos fichiers : ', el('span', {}, info.title));
    if (info.message) {
      $('#req-message').textContent = info.message;
      $('#req-message').hidden = false;
    }
    $('#loading').hidden = true;
    if (!req.open) return showError(error, `Cette demande n’accepte plus de fichiers (close ou expirée le ${formatDate(req.expiresAt)}).`);
    $('#dep-limit').textContent = `Chiffrés avant l'envoi · jusqu'à ${formatBytes(req.maxBytes)} · dépôts acceptés jusqu'au ${formatDate(req.expiresAt)}`;
    $('#deposit-card').hidden = false;
  }

  function render() {
    setChildren(
      $('#dep-files'),
      ...files.map((f, i) =>
        el(
          'li',
          {},
          window.FileIcons.node(window.UI.extOf(f.name)),
          el('span', { class: 'fmeta' }, el('span', { class: 'name' }, f.name), el('span', { class: 'size' }, formatBytes(f.size))),
          el('button', { class: 'rm', type: 'button', 'aria-label': `Retirer ${f.name}`, onclick: () => (files.splice(i, 1), render()) }, '×')
        )
      ),
      files.length > 1 ? el('li', { class: 'note' }, `${files.length} fichiers · ${formatBytes(files.reduce((s, f) => s + f.size, 0))} · envoyés ensemble dans un ZIP chiffré`) : null
    );
    $('#dep-options').hidden = !files.length;
  }

  setupDrop($('#dep-drop'), $('#dep-input'), (added) => {
    showError(error, '');
    files = files.concat(added);
    render();
  });
  $('#dep-clear').addEventListener('click', () => ((files = []), render()));

  $('#dep-go').addEventListener('click', async () => {
    showError(error, '');
    const abort = new AbortController();
    running = { abort, id: null, ownerToken: null };
    $('#dep-options').hidden = true;
    $('#dep-drop').hidden = true;
    const prog = $('#dep-progress');
    const speed = speedometer();
    setProgress(prog, null, 'Chiffrement…');
    const from = $('#dep-from').value.trim().slice(0, 120);
    const note = $('#dep-note').value.trim().slice(0, 2000);
    try {
      const r = await T.encryptAndUpload({
        files,
        zipped: files.length > 1,
        create: { expiresIn: 2592000, maxDownloads: 1, requestId: id },
        extraMeta: { ...(from && { from }), ...(note && { message: note }) },
        // La clé du dépôt, emballée pour le demandeur seul.
        completeExtra: async (secret) => ({ wrappedKey: C.b64urlEncode(await C.wrapSecret(pub, secret)) }),
        signal: abort.signal,
        onCreated: (c) => Object.assign(running, { id: c.id, ownerToken: c.ownerToken }),
        onProgress: (done, total) => setProgress(prog, done / Math.max(total, 1), done ? `Chiffrement et envoi : ${speed(done, total)}` : 'Chiffrement et envoi…'),
      });
      prog.hidden = true;
      $('#deposit-card').hidden = true;
      $('#done-info').textContent = `${files.length > 1 ? `${files.length} fichiers` : `« ${r.name} »`} (${formatBytes(r.size)}) bien reçu${files.length > 1 ? 's' : ''}, chiffré${files.length > 1 ? 's' : ''} pour « ${info.title} ».`;
      $('#done-card').hidden = false;
    } catch (e) {
      if (running?.id) T.deleteTransfer(running.id, running.ownerToken);
      prog.hidden = true;
      $('#dep-options').hidden = false;
      $('#dep-drop').hidden = false;
      showError(error, e.name === 'AbortError' ? 'Envoi annulé.' : `Échec de l’envoi : ${e.message}`);
    } finally {
      running = null;
    }
  });
  $('#dep-cancel').addEventListener('click', () => running?.abort.abort());
  window.addEventListener('beforeunload', (e) => running && e.preventDefault());

  $('#dep-again').addEventListener('click', () => {
    files = [];
    render();
    $('#done-card').hidden = true;
    $('#dep-drop').hidden = false;
    $('#deposit-card').hidden = false;
  });

  start().catch((e) => fail(e.message));
})();
