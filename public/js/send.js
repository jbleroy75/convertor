/* Onglet « Transfert sécurisé » : chiffrement dans le navigateur puis envoi par blocs. */
(function () {
  'use strict';
  const { $, el, setChildren, formatBytes, formatDate, setupDrop, showError, apiJson, setProgress, speedometer } = window.UI;
  const C = window.ConvertorCrypto;

  const STORE_KEY = 'convertor.transfers';

  let files = [];
  let running = null;

  const drop = $('#send-drop');
  const list = $('#send-files');
  const options = $('#send-options');
  const pw = $('#send-password');
  const zipBox = $('#send-zip');
  const aiBox = $('#send-ai');
  const notifyBox = $('#send-notify');
  const go = $('#send-go');
  const progress = $('#send-progress');
  const error = $('#send-error');
  const card = $('#send-card');
  const result = $('#send-result');

  const addFiles = (added) => {
    showError(error, '');
    files = files.concat(added);
    render();
  };
  setupDrop(drop, $('#send-input'), addFiles);
  const folderInput = $('#send-folder-input');
  $('#send-folder').addEventListener('click', () => folderInput.click());
  folderInput.addEventListener('change', () => {
    addFiles([...folderInput.files]);
    folderInput.value = '';
  });
  $('#send-clear').addEventListener('click', () => {
    files = [];
    render();
  });

  const pathOf = (f) => f.webkitRelativePath || f.name;
  const totalSize = () => files.reduce((s, f) => s + f.size, 0);

  function render() {
    const shown = files.slice(0, 200);
    setChildren(
      list,
      ...shown.map((f, i) =>
        el(
          'li',
          {},
          window.FileIcons.node(window.UI.extOf(f.name)),
          el('span', { class: 'fmeta' }, el('span', { class: 'name', title: pathOf(f) }, pathOf(f)), el('span', { class: 'size' }, formatBytes(f.size))),
          el('button', { class: 'rm', type: 'button', 'aria-label': `Retirer ${f.name}`, onclick: () => (files.splice(i, 1), render()) }, '×')
        )
      ),
      files.length > shown.length ? el('li', { class: 'note' }, `… et ${files.length - shown.length} autres fichiers`) : null,
      files.length > 1 ? el('li', { class: 'note' }, `${files.length} fichiers · ${formatBytes(totalSize())} au total · seront regroupés dans un ZIP chiffré`) : null
    );
    options.hidden = !files.length;
    zipBox.disabled = files.length > 1;
    if (files.length > 1) zipBox.checked = true;
  }

  // --- Mot de passe --------------------------------------------------------

  $('#send-pw-show').addEventListener('click', (e) => {
    const show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    e.currentTarget.textContent = show ? 'Masquer' : 'Afficher';
    e.currentTarget.setAttribute('aria-pressed', String(show));
  });

  $('#send-pw-gen').addEventListener('click', () => {
    const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = C.randomBytes(64);
    let out = '';
    // Tirage sans biais (rejet des octets >= 232 pour un alphabet de 58).
    for (const b of bytes) {
      if (b >= 232) continue;
      out += alphabet[b % alphabet.length];
      if (out.length === 20) break;
    }
    pw.value = out.replace(/(.{5})(?!$)/g, '$1-');
    pw.type = 'text';
    $('#send-pw-show').textContent = 'Masquer';
    updateMeter();
  });

  function passwordBits(p) {
    if (!p) return 0;
    let pool = 0;
    if (/[a-z]/.test(p)) pool += 26;
    if (/[A-Z]/.test(p)) pool += 26;
    if (/[0-9]/.test(p)) pool += 10;
    if (/[^A-Za-z0-9]/.test(p)) pool += 33;
    const unique = new Set(p).size;
    return Math.round(Math.min(p.length, unique * 1.5) * Math.log2(pool || 1));
  }

  function updateMeter() {
    const meter = $('#send-pw-meter');
    const bits = passwordBits(pw.value);
    meter.hidden = !pw.value;
    const [label, color] =
      bits < 40 ? ['Faible', 'var(--danger)'] : bits < 60 ? ['Correct', '#e8a33d'] : bits < 80 ? ['Fort', 'var(--ok)'] : ['Excellent', 'var(--ok)'];
    $('span', meter).style.setProperty('--w', `${Math.min(100, (bits / 100) * 100)}%`);
    $('span', meter).style.setProperty('--c', color);
    $('em', meter).textContent = label;
  }
  pw.addEventListener('input', updateMeter);

  // Lien lisible par une IA : ni mot de passe, ni limite de téléchargements.
  function updateAi() {
    const on = aiBox.checked;
    $('#send-ai-box').hidden = !on;
    for (const node of [pw, $('#send-pw-gen'), $('#send-pw-show'), $('#send-downloads')]) node.disabled = on;
    if (on) {
      pw.value = '';
      updateMeter();
    }
  }
  document.querySelectorAll('input[name="send-mode"]').forEach((r) => r.addEventListener('change', updateAi));
  window.Notify.bindSwitch(notifyBox, $('#send-notify-hint'));

  // --- Sources de données -----------------------------------------------------

  // Envoi chiffré : voir js/upload.js.

  async function send() {
    showError(error, '');
    const zipped = files.length > 1 || zipBox.checked;
    const aiAccess = aiBox.checked;
    const password = aiAccess ? '' : pw.value;
    if (password && password.length < 8) return showError(error, 'Mot de passe trop court (8 caractères minimum).');
    const prompt = aiAccess ? $('#send-prompt').value.trim().slice(0, 4000) : '';
    const wantNotify = notifyBox.checked;

    const abort = new AbortController();
    running = { abort, id: null, ownerToken: null };
    go.disabled = true;
    options.hidden = true;
    setProgress(progress, null, password ? 'Dérivation de la clé depuis le mot de passe…' : 'Génération des clés…');
    const speed = speedometer();

    try {
      const r = await window.TransferUpload.encryptAndUpload({
        files,
        zipped,
        password,
        create: { expiresIn: Number($('#send-expiry').value), maxDownloads: Number($('#send-downloads').value), aiAccess },
        extraMeta: prompt ? { prompt } : {},
        signal: abort.signal,
        onCreated: (c) => Object.assign(running, { id: c.id, ownerToken: c.ownerToken }),
        onProgress: (done, total) => setProgress(progress, done / Math.max(total, 1), done ? `Chiffrement et envoi : ${speed(done, total)}` : 'Chiffrement et envoi…'),
      });
      setProgress(progress, 1, 'Finalisation…');

      // Lien IA : clé dans le chemin (les IA ne reçoivent pas le fragment et n'exécutent pas de JavaScript).
      const link = aiAccess ? `${location.origin}/ia/${r.id}/${C.b64urlEncode(r.secret)}` : `${location.origin}/t/${r.id}#${C.b64urlEncode(r.secret)}`;
      // Préparation anticipée de la page lue par l'IA (extraction du texte, OCR) : non comptée.
      if (aiAccess) fetch(link, { headers: { 'X-Warmup': '1' }, credentials: 'omit' }).catch(() => {});
      let notify = false;
      if (wantNotify) notify = await window.Notify.enable({ kind: 'transfer', id: r.id, ownerToken: r.ownerToken, label: r.name }).catch(() => false);
      const info = { name: r.name, size: r.size, expiresAt: r.expiresAt, maxDownloads: r.maxDownloads, password: !!password, ai: aiAccess, notify };
      remember({ id: r.id, ownerToken: r.ownerToken, ...info });
      showResult(link, { ...info, prompt });
    } catch (e) {
      if (running?.id) cleanupRemote(running.id, running.ownerToken);
      progress.hidden = true;
      options.hidden = false;
      showError(error, e.name === 'AbortError' ? 'Envoi annulé.' : `Échec de l’envoi : ${e.message}`);
    } finally {
      running = null;
      go.disabled = false;
    }
  }

  function cleanupRemote(id, ownerToken) {
    fetch(`/api/transfers/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${ownerToken}` }, credentials: 'omit' }).catch(() => {});
  }

  go.addEventListener('click', send);
  $('#send-cancel').addEventListener('click', () => running?.abort.abort());
  window.addEventListener('beforeunload', (e) => {
    if (running) e.preventDefault();
  });

  // --- Résultat ---------------------------------------------------------------

  function showResult(link, info) {
    card.hidden = true;
    result.hidden = false;
    $('#send-link').value = link;
    $('#send-result-pw').textContent = info.password ? 'ET le mot de passe peut télécharger le fichier — envoyez le mot de passe par un autre canal' : 'peut télécharger le fichier';
    $('#send-result-info').textContent =
      `${info.name} · ${formatBytes(info.size)} · expire le ${formatDate(info.expiresAt)} · ` +
      `${info.maxDownloads === 0 ? 'téléchargements illimités' : info.maxDownloads === 1 ? 'un seul téléchargement' : `${info.maxDownloads} téléchargements max.`}`;
    $('#send-result-ai').hidden = !info.ai;
    $('#send-result-notify').hidden = !info.notify;
    if (info.ai) {
      const text = `${info.prompt || 'Analyse ce fichier et fais-m’en une synthèse claire.'}\n\n${link}`;
      $('#open-chatgpt').href = `https://chatgpt.com/?q=${encodeURIComponent(text)}`;
      $('#open-claude').href = `https://claude.ai/new?q=${encodeURIComponent(text)}`;
      $('#copy-ai').onclick = (e) => copyText(text, e.currentTarget);
    }
    renderMine();
  }

  async function copyText(text, button) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = el('textarea', { class: 'offscreen' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    const label = button.textContent;
    button.textContent = 'Copié ✓';
    setTimeout(() => (button.textContent = label), 2000);
  }
  window.UI.copyText = copyText;
  $('#send-copy').addEventListener('click', (e) => copyText($('#send-link').value, e.currentTarget));
  $('#send-link').addEventListener('focus', (e) => e.target.select());

  $('#send-again').addEventListener('click', () => {
    files = [];
    pw.value = '';
    document.querySelector('input[name="send-mode"][value="e2e"]').checked = true;
    $('#send-prompt').value = '';
    updateAi();
    $('#send-link').value = '';
    result.hidden = true;
    card.hidden = false;
    progress.hidden = true;
    render();
  });

  // --- « Mes envois » (localStorage : id + jeton propriétaire, jamais la clé) --

  function loadMine() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY) || '[]').filter((t) => t.expiresAt > Date.now());
    } catch {
      return [];
    }
  }
  function saveMine(items) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(items));
    } catch {
      /* stockage indisponible */
    }
  }
  function remember(item) {
    saveMine([item, ...loadMine()].slice(0, 50));
  }

  /** Cloche « M'avertir » d'un envoi (active / inactive). */
  function bell(t) {
    const b = el('button', { class: `btn ghost small bell${t.notify ? ' on' : ''}`, type: 'button', title: t.notify ? 'Ne plus m’avertir' : 'M’avertir à chaque téléchargement', 'aria-pressed': String(!!t.notify) }, t.notify ? '🔔' : '🔕');
    b.addEventListener('click', async () => {
      try {
        if (t.notify) await window.Notify.disable({ kind: 'transfer', id: t.id, ownerToken: t.ownerToken });
        else {
          await window.Notify.askPermission();
          if (!(await window.Notify.enable({ kind: 'transfer', id: t.id, ownerToken: t.ownerToken, label: t.name }))) throw new Error('Impossible d’activer les notifications pour cet envoi.');
        }
        saveMine(loadMine().map((x) => (x.id === t.id ? { ...x, notify: !t.notify } : x)));
        renderMine();
      } catch (e) {
        alert(e.message);
      }
    });
    return b;
  }

  async function renderMine() {
    const items = loadMine();
    saveMine(items);
    const box = $('#my-transfers');
    box.hidden = !items.length;
    const ul = $('#my-transfers-list');
    ul.replaceChildren(
      ...items.map((t) => {
        const status = el('span', { class: 'muted small' }, '…');
        const li = el(
          'li',
          {},
          el('div', { class: 'info' }, el('strong', {}, t.name), el('span', { class: 'muted small' }, `${formatBytes(t.size)} · expire le ${formatDate(t.expiresAt)}${t.password ? ' · 🔑' : ''}${t.ai ? ' · 🤖 lisible par une IA' : ''}`)),
          status,
          bell(t),
          t.ai
            ? el(
                'button',
                {
                  class: 'btn ghost small',
                  onclick: async () => {
                    if (!confirm(`Couper l'accès IA pour « ${t.name} » ? Le lien /ia/… ne fonctionnera plus (définitif). Le fichier reste disponible chiffré, dans un navigateur, jusqu'à son expiration.`)) return;
                    const r = await fetch(`/api/transfers/${t.id}/ai`, { method: 'DELETE', headers: { Authorization: `Bearer ${t.ownerToken}` }, credentials: 'omit' }).catch(() => null);
                    if (!r?.ok) return alert('Impossible de couper l’accès IA (envoi expiré ou supprimé ?).');
                    saveMine(loadMine().map((x) => (x.id === t.id ? { ...x, ai: false } : x)));
                    renderMine();
                  },
                },
                'Couper l’accès IA'
              )
            : null,
          el(
            'button',
            {
              class: 'btn ghost small danger',
              onclick: async () => {
                if (!confirm(`Supprimer définitivement « ${t.name} » ? Le lien ne fonctionnera plus.`)) return;
                await fetch(`/api/transfers/${t.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${t.ownerToken}` }, credentials: 'omit' }).catch(() => {});
                saveMine(loadMine().filter((x) => x.id !== t.id));
                renderMine();
              },
            },
            'Supprimer'
          )
        );
        apiJson(`/api/transfers/${t.id}/status`, { headers: { Authorization: `Bearer ${t.ownerToken}` } })
          .then((s) => (status.textContent = s.maxDownloads ? `${s.downloads} / ${s.maxDownloads} téléchargement(s)` : `${s.downloads} ouverture(s)`))
          .catch(() => {
            status.textContent = 'expiré ou supprimé';
            li.classList.add('gone');
          });
        return li;
      })
    );
  }

  renderMine();
})();
