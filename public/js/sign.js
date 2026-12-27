/* Onglet « Remplir et signer » : éditeur de PDF dans le navigateur (signature manuscrite, paraphe,
   texte, date, coches, champs de formulaire), puis application et signature électronique sur le serveur.
   Les positions sont tenues en points PDF, origine en haut à gauche de la page affichée. */
(function () {
  'use strict';
  const { $, el, formatBytes, setupDrop, showError, saveBlob, setProgress } = window.UI;

  const MAX_BYTES = 100 * 1024 * 1024;
  const INK = { black: '#111418', blue: '#0f339e', red: '#bf1414' };
  const STORE = (kind) => `convertor.sign.${kind}`;

  const state = {
    file: null,
    doc: null,
    items: [],
    fields: {},
    initialFields: {},
    selected: null,
    tool: null,
    color: 'blue',
    sigs: { signature: readStored('signature'), initials: readStored('initials') },
  };

  const drop = $('#sign-drop');
  const editor = $('#sign-editor');
  const pagesEl = $('#sign-pages');
  const hint = $('#sign-hint');
  const loadBar = $('#sign-load');
  const loadError = $('#sign-load-error');
  const go = $('#sign-go');
  const progress = $('#sign-progress');
  const error = $('#sign-error');
  const esignOn = $('#esign-on');
  const esignProof = $('#esign-proof');
  if (!drop) return;

  function readStored(kind) {
    try {
      const v = JSON.parse(localStorage.getItem(STORE(kind)) || 'null');
      return v && typeof v.src === 'string' && v.src.startsWith('data:image/png;base64,') && v.ratio > 0 ? v : null;
    } catch {
      return null;
    }
  }

  // --- Envoi ------------------------------------------------------------------

  function post(url, form, onUpload) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.responseType = 'blob';
      xhr.upload.onprogress = (e) => e.lengthComputable && onUpload?.(e.loaded / e.total, e.loaded, e.total);
      xhr.upload.onload = () => onUpload?.(1);
      xhr.onerror = () => reject(new Error('Erreur réseau, réessayez.'));
      xhr.onload = async () => {
        if (xhr.status === 200) return resolve(xhr);
        let msg = `Erreur ${xhr.status}`;
        try {
          msg = JSON.parse(await xhr.response.text()).error || msg;
        } catch {
          /* réponse non JSON */
        }
        reject(new Error(msg));
      };
      xhr.send(form);
    });
  }

  // --- Chargement du PDF -------------------------------------------------------

  setupDrop(drop, $('#sign-input'), (files) => load(files[0]));
  $('#sign-change').addEventListener('click', () => {
    if (state.items.length && !confirmDiscard()) return;
    reset();
  });

  function confirmDiscard() {
    // Pas de boîte de dialogue bloquante : un second clic confirme.
    const b = $('#sign-change');
    if (b.dataset.armed) return true;
    b.dataset.armed = '1';
    b.textContent = 'Cliquez encore pour abandonner les ajouts';
    setTimeout(() => {
      delete b.dataset.armed;
      b.textContent = 'Changer de PDF';
    }, 4000);
    return false;
  }

  function reset() {
    Object.assign(state, { file: null, doc: null, items: [], fields: {}, initialFields: {}, selected: null, tool: null });
    editor.hidden = true;
    drop.hidden = false;
    $('#sign-intro').hidden = false;
    pagesEl.replaceChildren();
    showError(error, '');
    progress.hidden = true;
  }

  async function load(file) {
    showError(loadError, '');
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return showError(loadError, 'Choisissez un fichier PDF (convertissez d’abord un document Word ou une image avec l’onglet « Convertir »).');
    if (file.size > MAX_BYTES) return showError(loadError, `PDF trop volumineux (${formatBytes(file.size)}, 100 Mo au plus).`);
    const form = new FormData();
    form.append('file', file, file.name);
    setProgress(loadBar, 0, 'Envoi du PDF…');
    try {
      const xhr = await post('/api/sign/preview', form, (r, done, total) => setProgress(loadBar, r === 1 ? null : r, r === 1 ? 'Préparation des pages…' : `Envoi : ${formatBytes(done)} / ${formatBytes(total)}`));
      const doc = JSON.parse(await xhr.response.text());
      loadBar.hidden = true;
      open(file, doc);
    } catch (e) {
      loadBar.hidden = true;
      showError(loadError, e.message);
    }
  }

  function open(file, doc) {
    state.file = file;
    state.doc = doc;
    state.items = [];
    state.selected = null;
    state.fields = {};
    for (const f of doc.fields) if (f.type !== 'signature' && !(f.name in state.fields)) state.fields[f.name] = f.value;
    state.initialFields = { ...state.fields };
    drop.hidden = true;
    $('#sign-intro').hidden = true;
    editor.hidden = false;
    $('#sign-file').textContent = `${file.name} · ${doc.pages.length} page${doc.pages.length > 1 ? 's' : ''}${doc.fields.length ? ` · ${new Set(doc.fields.map((f) => f.name)).size} champ(s) à remplir` : ''}`;
    showError(error, '');
    progress.hidden = true;

    const prior = $('#sign-prior');
    esignProof.disabled = !!doc.signatures;
    if (doc.locked) {
      prior.hidden = false;
      prior.textContent = '⛔ Ce PDF est certifié par son auteur sans aucune modification permise : il ne peut être ni rempli ni signé.';
    } else if (doc.signatures) {
      prior.hidden = false;
      prior.textContent = `Ce PDF porte déjà ${doc.signatures} signature${doc.signatures > 1 ? 's' : ''} électronique${doc.signatures > 1 ? 's' : ''} : elle${doc.signatures > 1 ? 's' : ''} reste${doc.signatures > 1 ? 'nt' : ''} valide${doc.signatures > 1 ? 's' : ''} (votre ajout est enregistré à la suite). Pour qu’aucun logiciel de vérification n’émette de réserve, ajoutez seulement votre signature et remplissez les champs vides ; le certificat de preuve n’est pas ajouté à un document déjà signé.`;
    } else prior.hidden = true;
    go.disabled = !!doc.locked;
    renderPages();
    setTool(null);
    updateGo();
    editor.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }

  // --- Pages -------------------------------------------------------------------

  const pageEls = [];
  const resize = new ResizeObserver((entries) => {
    for (const e of entries) {
      const i = Number(e.target.dataset.page);
      const w = state.doc?.pages[i]?.width;
      if (w) e.target.style.setProperty('--k', String(e.contentRect.width / w));
    }
  });

  function renderPages() {
    resize.disconnect();
    pageEls.length = 0;
    pagesEl.replaceChildren(
      ...state.doc.pages.map((p, i) => {
        const page = el('div', { class: 'sign-page', 'data-page': String(i), role: 'group', 'aria-label': `Page ${i + 1}` });
        page.style.aspectRatio = `${p.width} / ${p.height}`;
        const img = el('img', { src: state.doc.images[i], alt: '', draggable: 'false' });
        page.append(img, el('span', { class: 'sign-page-num', 'aria-hidden': 'true' }, `${i + 1} / ${state.doc.pages.length}`));
        page.addEventListener('pointerdown', (e) => onPagePointer(e, i));
        pageEls.push(page);
        resize.observe(page);
        return page;
      })
    );
    renderFields();
    renderItems();
  }

  const pct = (v, total) => `${(v / total) * 100}%`;

  function place(node, page, r) {
    const p = state.doc.pages[page];
    node.style.left = pct(r.x, p.width);
    node.style.top = pct(r.y, p.height);
    if (r.w !== undefined) node.style.width = pct(r.w, p.width);
    if (r.h !== undefined) node.style.height = pct(r.h, p.height);
  }

  function renderFields() {
    for (const f of state.doc.fields) {
      const page = pageEls[f.page];
      let node;
      const label = `Champ « ${f.name} »`;
      if (f.type === 'text') {
        node = f.multiline ? el('textarea', { 'aria-label': label }) : el('input', { type: 'text', 'aria-label': label, ...(f.maxLength ? { maxlength: String(f.maxLength) } : {}) });
        node.value = state.fields[f.name] ?? '';
        node.addEventListener('input', () => {
          state.fields[f.name] = node.value;
          syncField(f.name, node);
        });
        node.style.fontSize = `calc(var(--k) * ${Math.max(6, Math.min(f.multiline ? 11 : f.rect.h * 0.62, 13))}px)`;
      } else if (f.type === 'checkbox') {
        node = el('input', { type: 'checkbox', 'aria-label': label });
        node.checked = !!state.fields[f.name];
        node.addEventListener('change', () => {
          state.fields[f.name] = node.checked;
          syncField(f.name, node);
        });
      } else if (f.type === 'radio') {
        node = el('input', { type: 'radio', name: `sign-radio-${f.name}`, value: f.option ?? '', 'aria-label': `${label} : ${f.option ?? ''}` });
        node.checked = state.fields[f.name] === f.option;
        node.addEventListener('change', () => {
          if (node.checked) state.fields[f.name] = f.option;
          updateGo();
        });
      } else if (f.type === 'select') {
        node = el('select', { 'aria-label': label }, el('option', { value: '' }, ''), ...f.options.map((o) => el('option', { value: o }, o)));
        node.value = state.fields[f.name] ?? '';
        node.addEventListener('change', () => {
          state.fields[f.name] = node.value;
          syncField(f.name, node);
        });
      } else if (f.type === 'signature') {
        node = el('button', { type: 'button', class: 'sign-slot', onclick: () => fillSlot(f) }, 'Signer ici');
      } else continue;
      node.classList.add('sign-field');
      node.dataset.field = f.name;
      place(node, f.page, f.rect);
      node.addEventListener('pointerdown', (e) => e.stopPropagation());
      page.append(node);
    }
  }

  /** Un même champ peut avoir plusieurs widgets (sur plusieurs pages) : on les tient à jour ensemble. */
  function syncField(name, source) {
    for (const n of pagesEl.querySelectorAll('.sign-field')) {
      if (n === source || n.dataset.field !== name) continue;
      if (n.type === 'checkbox') n.checked = !!state.fields[name];
      else if (n.type !== 'radio') n.value = state.fields[name] ?? '';
    }
    updateGo();
  }

  async function fillSlot(f) {
    const sig = state.sigs.signature || (await drawDialog('signature'));
    if (!sig) return;
    let w = f.rect.w;
    let h = w / sig.ratio;
    if (h > f.rect.h) {
      h = f.rect.h;
      w = h * sig.ratio;
    }
    addItem({ type: 'image', role: 'signature', src: sig.src, ratio: sig.ratio, page: f.page, x: f.rect.x + (f.rect.w - w) / 2, y: f.rect.y + (f.rect.h - h) / 2, w, h });
  }

  // --- Éléments ajoutés ---------------------------------------------------------

  let seq = 0;

  function addItem(item) {
    item.id = ++seq;
    state.items.push(item);
    renderItems();
    select(item);
    updateGo();
    return item;
  }

  function removeItem(item) {
    state.items = state.items.filter((i) => i !== item);
    if (state.selected === item) state.selected = null;
    renderItems();
    updateToolbar();
    updateGo();
  }

  function select(item) {
    state.selected = item;
    for (const n of pagesEl.querySelectorAll('.sign-item')) n.classList.toggle('selected', Number(n.dataset.id) === item?.id);
    updateToolbar();
  }

  const SYMBOL = {
    check: '<path d="M3.4 13.2l6.2 6.4L20.6 4.4"/>',
    cross: '<path d="M4.3 4.3l15.4 15.4M19.7 4.3L4.3 19.7"/>',
    dot: '<circle cx="12" cy="12" r="7.2" fill="currentColor" stroke="none"/>',
  };

  function symbol(type) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = SYMBOL[type];
    return svg;
  }

  function renderItems() {
    pagesEl.querySelectorAll('.sign-item').forEach((n) => n.remove());
    for (const it of state.items) {
      const node = el('div', { class: `sign-item sign-${it.type}${state.selected === it ? ' selected' : ''}`, 'data-id': String(it.id) });
      if (it.type === 'image') {
        node.append(el('img', { src: it.src, alt: it.role === 'initials' ? 'Paraphe' : 'Signature', draggable: 'false' }));
        node.append(el('span', { class: 'sign-handle', 'aria-hidden': 'true' }));
      } else if (it.type === 'text') {
        const t = el('div', { class: 'sign-text', contenteditable: 'true', spellcheck: 'false', role: 'textbox', 'aria-multiline': 'true', 'aria-label': 'Texte ajouté' });
        t.textContent = it.text;
        t.style.fontSize = `calc(var(--k) * ${it.size}px)`;
        t.style.color = INK[it.color];
        t.addEventListener('input', () => (it.text = t.innerText.replace(/\n$/, '')));
        t.addEventListener('paste', (e) => {
          e.preventDefault();
          document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
        });
        t.addEventListener('blur', () => {
          if (!it.text.trim()) removeItem(it);
          else updateGo();
        });
        node.append(t);
      } else {
        node.append(symbol(it.type));
        node.style.color = INK[it.color];
        node.append(el('span', { class: 'sign-handle', 'aria-hidden': 'true' }));
      }
      node.append(el('button', { type: 'button', class: 'sign-remove', 'aria-label': 'Retirer', onclick: (e) => (e.stopPropagation(), removeItem(it)) }, '×'));
      place(node, it.page, it);
      node.addEventListener('pointerdown', (e) => onItemPointer(e, it, node));
      pageEls[it.page].append(node);
    }
  }

  /** Point (en points PDF) d'un événement sur une page. */
  function pointIn(e, page) {
    const r = pageEls[page].getBoundingClientRect();
    const p = state.doc.pages[page];
    return { x: ((e.clientX - r.left) / r.width) * p.width, y: ((e.clientY - r.top) / r.height) * p.height };
  }

  const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

  function fit(item) {
    const p = state.doc.pages[item.page];
    const w = item.w ?? 0;
    const h = item.h ?? item.size * 1.2;
    item.x = clamp(item.x, 0, Math.max(0, p.width - Math.min(w, p.width)));
    item.y = clamp(item.y, 0, Math.max(0, p.height - Math.min(h, p.height)));
  }

  const today = () => new Date().toLocaleDateString('fr-FR');

  async function onPagePointer(e, page) {
    if (!state.tool || e.button > 0) {
      if (!e.target.closest('.sign-item')) select(null);
      return;
    }
    e.preventDefault();
    const at = pointIn(e, page);
    const tool = state.tool;
    if (tool === 'signature' || tool === 'initials') {
      const sig = state.sigs[tool] || (await drawDialog(tool));
      if (!sig) return;
      const w = tool === 'initials' ? 56 : 150;
      const h = w / sig.ratio;
      const it = { type: 'image', role: tool, src: sig.src, ratio: sig.ratio, page, x: at.x - w / 2, y: at.y - h / 2, w, h };
      fit(it);
      addItem(it);
      setTool(null);
    } else if (tool === 'text' || tool === 'date') {
      const size = 12;
      const it = { type: 'text', page, x: at.x, y: at.y - size * 0.6, size, text: tool === 'date' ? today() : '', color: state.color };
      fit(it);
      addItem(it);
      setTool(null);
      if (tool === 'text') focusText(it);
    } else {
      const s = 13;
      const it = { type: tool, page, x: at.x - s / 2, y: at.y - s / 2, w: s, h: s, color: state.color };
      fit(it);
      addItem(it);
      // Coches, croix et points : l'outil reste actif (cases d'un questionnaire).
    }
  }

  function focusText(it) {
    const t = pagesEl.querySelector(`.sign-item[data-id="${it.id}"] .sign-text`);
    if (!t) return;
    t.focus();
    const range = document.createRange();
    range.selectNodeContents(t);
    range.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function onItemPointer(e, it, node) {
    if (e.button > 0 || e.target.closest('.sign-remove')) return;
    e.stopPropagation();
    const editing = it.type === 'text' && document.activeElement === node.querySelector('.sign-text');
    if (editing) return;
    e.preventDefault();
    select(it);
    const handle = e.target.closest('.sign-handle');
    const start = pointIn(e, it.page);
    const orig = { x: it.x, y: it.y, w: it.w, h: it.h };
    let moved = false;
    node.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const p = pointIn(ev, it.page);
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;
      const page = state.doc.pages[it.page];
      if (handle) {
        const min = it.type === 'image' ? 12 : 5;
        let w = clamp(orig.w + dx, min, page.width - it.x);
        let h = it.type === 'image' ? w / it.ratio : w;
        if (it.y + h > page.height) {
          h = page.height - it.y;
          w = it.type === 'image' ? h * it.ratio : h;
        }
        it.w = w;
        it.h = h;
      } else {
        it.x = orig.x + dx;
        it.y = orig.y + dy;
        fit(it);
      }
      place(node, it.page, it);
    };
    const up = () => {
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', up);
      if (!moved && it.type === 'text') focusText(it);
    };
    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', up);
  }

  document.addEventListener('keydown', (e) => {
    if (editor.hidden || $('#sig-dialog').open) return;
    if (e.key === 'Escape') {
      setTool(null);
      select(null);
      return;
    }
    const it = state.selected;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
    if (!it || typing) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeItem(it);
    } else if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') it.x -= step;
      if (e.key === 'ArrowRight') it.x += step;
      if (e.key === 'ArrowUp') it.y -= step;
      if (e.key === 'ArrowDown') it.y += step;
      fit(it);
      const node = pagesEl.querySelector(`.sign-item[data-id="${it.id}"]`);
      if (node) place(node, it.page, it);
    }
  });

  // --- Barre d'outils -------------------------------------------------------------

  const HINTS = {
    signature: 'Cliquez sur le document à l’endroit où placer votre signature.',
    initials: 'Cliquez sur le document à l’endroit où placer votre paraphe.',
    text: 'Cliquez sur le document là où écrire, puis tapez votre texte.',
    date: 'Cliquez sur le document pour y inscrire la date du jour.',
    check: 'Cliquez sur chaque case à cocher. Échap pour terminer.',
    cross: 'Cliquez à chaque endroit où mettre une croix. Échap pour terminer.',
    dot: 'Cliquez à chaque endroit où mettre un point. Échap pour terminer.',
  };

  function setTool(tool) {
    state.tool = tool;
    document.querySelectorAll('.sign-toolbar [data-tool]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
    pagesEl.classList.toggle('placing', !!tool);
    renderHint();
  }

  function renderHint() {
    const parts = [];
    if (state.tool) parts.push(HINTS[state.tool]);
    else parts.push(state.doc?.fields.length ? 'Remplissez les champs directement sur le document, ou choisissez un élément ci-dessus puis cliquez sur la page.' : 'Choisissez un élément ci-dessus, puis cliquez sur la page. Déplacez-le en le faisant glisser.');
    const redo = [];
    if (state.sigs.signature) redo.push(el('button', { type: 'button', class: 'link-btn', onclick: () => drawDialog('signature', true) }, 'refaire ma signature'));
    if (state.sigs.initials) redo.push(el('button', { type: 'button', class: 'link-btn', onclick: () => drawDialog('initials', true) }, 'refaire mon paraphe'));
    hint.replaceChildren(parts.join(' '), ...(redo.length ? [' — ', ...redo.flatMap((b, i) => (i ? [' · ', b] : [b]))] : []));
  }

  document.querySelectorAll('.sign-toolbar [data-tool]').forEach((b) =>
    b.addEventListener('click', async () => {
      const tool = b.dataset.tool;
      if (state.tool === tool) return setTool(null);
      if ((tool === 'signature' || tool === 'initials') && !state.sigs[tool] && !(await drawDialog(tool))) return;
      setTool(tool);
    })
  );

  document.querySelectorAll('.sign-toolbar [data-color]').forEach((b) =>
    b.addEventListener('click', () => {
      state.color = b.dataset.color;
      document.querySelectorAll('.sign-toolbar [data-color]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      const it = state.selected;
      if (it && it.type !== 'image') {
        it.color = state.color;
        renderItems();
      }
    })
  );

  document.querySelectorAll('.sign-toolbar [data-size]').forEach((b) =>
    b.addEventListener('click', () => {
      const it = state.selected;
      if (it?.type !== 'text') return;
      it.size = clamp(it.size + Number(b.dataset.size) * (it.size >= 20 ? 2 : 1), 6, 72);
      const t = pagesEl.querySelector(`.sign-item[data-id="${it.id}"] .sign-text`);
      if (t) t.style.fontSize = `calc(var(--k) * ${it.size}px)`;
    })
  );

  $('#sign-delete').addEventListener('click', () => state.selected && removeItem(state.selected));

  function updateToolbar() {
    $('#sign-size').hidden = state.selected?.type !== 'text';
    $('#sign-delete').hidden = !state.selected;
  }

  // --- Signature électronique et envoi -------------------------------------------

  function changedFields() {
    const out = {};
    for (const [k, v] of Object.entries(state.fields)) if (v !== state.initialFields[k]) out[k] = v;
    return out;
  }

  function updateGo() {
    const on = esignOn.checked;
    $('#esign-fields').hidden = !on;
    go.textContent = on ? 'Télécharger le PDF signé' : 'Télécharger le PDF rempli';
  }
  esignOn.addEventListener('change', updateGo);

  go.addEventListener('click', async () => {
    showError(error, '');
    document.activeElement?.blur?.();
    const esign = esignOn.checked
      ? {
          enabled: true,
          signer: $('#esign-signer').value.trim(),
          email: $('#esign-email').value.trim(),
          reason: $('#esign-reason').value.trim(),
          location: $('#esign-location').value.trim(),
          proof: esignProof.checked && !esignProof.disabled,
        }
      : null;
    if (esign && esign.signer.length < 2) {
      showError(error, 'Indiquez le nom du signataire pour la signature électronique (ou décochez-la).');
      $('#esign-signer').focus();
      return;
    }
    const fields = changedFields();
    const items = state.items.filter((i) => i.type !== 'text' || i.text.trim());
    if (!items.length && !Object.keys(fields).length && !esign) return showError(error, 'Rien à ajouter : placez au moins une signature, un texte ou une coche.');

    const images = [];
    const imageIndex = (src) => {
      let i = images.indexOf(src);
      if (i < 0) i = images.push(src) - 1;
      return i;
    };
    const r2 = (n) => Math.round(n * 100) / 100;
    const request = {
      items: items.map((i) =>
        i.type === 'text'
          ? { type: 'text', page: i.page, x: r2(i.x), y: r2(i.y), size: i.size, text: i.text, color: i.color }
          : i.type === 'image'
            ? { type: 'image', role: i.role, page: i.page, x: r2(i.x), y: r2(i.y), w: r2(i.w), h: r2(i.h), img: imageIndex(i.src) }
            : { type: i.type, page: i.page, x: r2(i.x), y: r2(i.y), w: r2(i.w), h: r2(i.h), color: i.color }
      ),
      images,
      fields,
      esign,
    };
    const form = new FormData();
    form.append('request', JSON.stringify(request));
    form.append('file', state.file, state.file.name);
    go.disabled = true;
    setProgress(progress, 0, 'Envoi…');
    try {
      const xhr = await post('/api/sign/apply', form, (r) => setProgress(progress, r === 1 ? null : r, r === 1 ? (esign ? 'Signature et horodatage en cours…' : 'Enregistrement…') : 'Envoi…'));
      const disposition = xhr.getResponseHeader('Content-Disposition') || '';
      const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
      const plain = /filename="?([^";]+)"?/i.exec(disposition);
      const name = star ? decodeURIComponent(star[1]) : plain ? plain[1] : 'document-signe.pdf';
      saveBlob(xhr.response, name);
      let info = {};
      try {
        info = JSON.parse(decodeURIComponent(xhr.getResponseHeader('X-Convertor-Info') || '')).sign || {};
      } catch {
        /* en-tête absent */
      }
      const notes = [];
      if (info.esign) notes.push(info.timestamped ? 'signature électronique horodatée' : 'signature électronique (sans horodatage : l’autorité d’horodatage n’a pas répondu)');
      if (info.filledFields) notes.push(`${info.filledFields} champ${info.filledFields > 1 ? 's' : ''} rempli${info.filledFields > 1 ? 's' : ''}`);
      setProgress(progress, 1, `✅ Terminé : ${name} (${formatBytes(xhr.response.size)})${notes.length ? ` — ${notes.join(', ')}` : ''}`);
    } catch (e) {
      progress.hidden = true;
      showError(error, e.message);
    } finally {
      go.disabled = !!state.doc?.locked;
    }
  });

  // --- Fenêtre « Votre signature » ----------------------------------------------

  const dialog = $('#sig-dialog');
  const canvas = $('#sig-canvas');
  const FONTS = [
    ['Mrs Saint Delafield', 'Manuscrite'],
    ['Great Vibes', 'Élégante'],
    ['Dancing Script', 'Simple'],
  ];
  const pad = { strokes: [], current: null };
  const dlg = { kind: 'signature', mode: 'draw', ink: 'blue', font: FONTS[0][0], imageCanvas: null, resolve: null };

  function setMode(mode) {
    dlg.mode = mode;
    dialog.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === mode)));
    dialog.querySelector('.sig-modes').dataset.active = mode;
    dialog.querySelectorAll('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== mode));
    if (mode === 'draw') sizeCanvas();
    if (mode === 'type') renderFonts();
  }
  dialog.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

  dialog.querySelectorAll('[data-ink]').forEach((b) =>
    b.addEventListener('click', () => {
      dlg.ink = b.dataset.ink;
      dialog.querySelectorAll('[data-ink]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      redraw();
      renderFonts();
      if (dlg.imageCanvas) showImagePreview();
    })
  );

  /** Ouvre la fenêtre ; résout avec { src, ratio } ou null. */
  function drawDialog(kind, force) {
    if (!force && state.sigs[kind]) return Promise.resolve(state.sigs[kind]);
    dlg.kind = kind;
    $('#sig-dialog-title').textContent = kind === 'initials' ? 'Votre paraphe' : 'Votre signature';
    pad.strokes = [];
    dlg.imageCanvas = null;
    $('#sig-image-preview').hidden = true;
    const signer = $('#esign-signer').value.trim();
    const typed = $('#sig-typed');
    typed.value = kind === 'initials' ? initialsOf(signer) : signer;
    typed.placeholder = kind === 'initials' ? 'Vos initiales' : 'Tapez votre nom';
    $('#sig-remember').checked = !!readStored(kind);
    dialog.showModal();
    setMode(dlg.mode);
    return new Promise((resolve) => (dlg.resolve = resolve));
  }

  const initialsOf = (name) =>
    name
      .split(/[\s-]+/)
      .filter(Boolean)
      .map((w) => w[0].toUpperCase())
      .join('')
      .slice(0, 4);

  dialog.addEventListener('close', () => {
    if (dlg.resolve) dlg.resolve(null);
    dlg.resolve = null;
  });

  $('#sig-ok').addEventListener('click', async () => {
    let out = null;
    if (dlg.mode === 'draw') out = pad.strokes.length ? exportCanvas(inkCanvas(canvas.width, canvas.height, (c) => drawStrokes(c, pad.strokes, 1))) : null;
    else if (dlg.mode === 'type') out = await typedSignature();
    else if (dlg.imageCanvas) out = exportCanvas(recolor(dlg.imageCanvas));
    if (!out) {
      const msg = dlg.mode === 'draw' ? 'Dessinez votre signature dans le cadre.' : dlg.mode === 'type' ? 'Tapez votre nom.' : 'Choisissez une image.';
      dialog.querySelector('.sig-dialog-inner').dataset.error = msg;
      return;
    }
    delete dialog.querySelector('.sig-dialog-inner').dataset.error;
    state.sigs[dlg.kind] = out;
    try {
      if ($('#sig-remember').checked) localStorage.setItem(STORE(dlg.kind), JSON.stringify(out));
      else localStorage.removeItem(STORE(dlg.kind));
    } catch {
      /* stockage indisponible (navigation privée) */
    }
    // Les éléments déjà posés prennent la nouvelle signature.
    for (const it of state.items) if (it.type === 'image' && it.role === dlg.kind) Object.assign(it, { src: out.src, ratio: out.ratio, h: it.w / out.ratio });
    if (state.doc) renderItems();
    const resolve = dlg.resolve;
    dlg.resolve = null;
    dialog.close();
    resolve?.(out);
    renderHint();
  });

  // Dessin à main levée : courbes lissées, épaisseur selon la pression du stylet.
  function sizeCanvas() {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(r.width * dpr));
    const h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    redraw();
  }

  function drawStrokes(ctx, strokes, scale) {
    ctx.strokeStyle = INK[dlg.ink];
    ctx.fillStyle = INK[dlg.ink];
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const base = (canvas.width / 600) * 2.6 * scale;
    for (const s of strokes) {
      if (s.length === 1) {
        ctx.beginPath();
        ctx.arc(s[0].x, s[0].y, base * 0.6, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      for (let i = 1; i < s.length; i++) {
        const a = s[i - 1];
        const b = s[i];
        const c = s[i + 1];
        ctx.lineWidth = base * (0.55 + 0.9 * ((a.p + b.p) / 2));
        ctx.beginPath();
        const m1 = i === 1 ? a : { x: (s[i - 2].x + a.x) / 2, y: (s[i - 2].y + a.y) / 2 };
        const m2 = c ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : b;
        ctx.moveTo(m1.x, m1.y);
        ctx.quadraticCurveTo(a.x, a.y, m2.x, m2.y);
        ctx.stroke();
      }
    }
  }

  function redraw() {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    drawStrokes(ctx, pad.strokes, 1);
  }

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    pad.current = [];
    pad.strokes.push(pad.current);
    addPoint(e);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!pad.current) return;
    for (const ev of e.getCoalescedEvents?.() || [e]) addPoint(ev);
    redraw();
  });
  const endStroke = () => {
    pad.current = null;
    redraw();
  };
  canvas.addEventListener('pointerup', endStroke);
  canvas.addEventListener('pointercancel', endStroke);

  function addPoint(e) {
    const r = canvas.getBoundingClientRect();
    const k = canvas.width / r.width;
    const p = e.pointerType === 'pen' && e.pressure > 0 ? e.pressure : 0.5;
    pad.current.push({ x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k, p });
  }

  $('#sig-clear').addEventListener('click', () => {
    pad.strokes = [];
    redraw();
  });
  window.addEventListener('resize', () => dialog.open && dlg.mode === 'draw' && sizeCanvas());

  // Nom tapé, dans une écriture manuscrite.
  function renderFonts() {
    const text = $('#sig-typed').value.trim() || (dlg.kind === 'initials' ? 'CM' : 'Camille Martin');
    $('#sig-fonts').replaceChildren(
      ...FONTS.map(([family, label]) => {
        const b = el('button', { type: 'button', role: 'radio', 'aria-checked': String(dlg.font === family), class: 'sig-font', 'aria-label': label }, el('span', {}, text));
        b.firstChild.style.fontFamily = `"${family}", cursive`;
        b.firstChild.style.color = INK[dlg.ink];
        b.addEventListener('click', () => {
          dlg.font = family;
          renderFonts();
        });
        return b;
      })
    );
  }
  $('#sig-typed').addEventListener('input', renderFonts);

  async function typedSignature() {
    const text = $('#sig-typed').value.trim();
    if (!text) return null;
    const size = 140;
    const font = `${size}px "${dlg.font}"`;
    try {
      await document.fonts.load(font, text);
    } catch {
      /* police de secours */
    }
    const probe = document.createElement('canvas').getContext('2d');
    probe.font = font;
    const w = Math.ceil(probe.measureText(text).width + size);
    return exportCanvas(
      inkCanvas(w, Math.ceil(size * 1.9), (c) => {
        c.font = font;
        c.fillStyle = INK[dlg.ink];
        c.textBaseline = 'middle';
        c.fillText(text, size / 2, size * 0.95);
      })
    );
  }

  // Image importée : fond clair rendu transparent, encre recolorée.
  $('#sig-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const k = Math.min(1, 1400 / Math.max(img.naturalWidth, img.naturalHeight));
      dlg.imageCanvas = inkCanvas(Math.round(img.naturalWidth * k), Math.round(img.naturalHeight * k), (c) => c.drawImage(img, 0, 0, c.canvas.width, c.canvas.height));
      showImagePreview();
    } catch {
      dialog.querySelector('.sig-dialog-inner').dataset.error = 'Image illisible.';
    } finally {
      URL.revokeObjectURL(url);
    }
  });

  function showImagePreview() {
    const out = exportCanvas(recolor(dlg.imageCanvas));
    const box = $('#sig-image-preview');
    box.hidden = false;
    box.replaceChildren(out ? el('img', { src: out.src, alt: 'Aperçu de la signature importée' }) : el('p', { class: 'muted small' }, 'Aucun trait sombre trouvé sur cette image.'));
  }

  function recolor(src) {
    const c = inkCanvas(src.width, src.height, (x) => x.drawImage(src, 0, 0));
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, c.width, c.height);
    const d = data.data;
    const hex = INK[dlg.ink];
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    for (let i = 0; i < d.length; i += 4) {
      const lum = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) * (d[i + 3] / 255) + 255 * (1 - d[i + 3] / 255);
      const a = clamp((200 - lum) / 120, 0, 1);
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = Math.round(a * 255);
    }
    ctx.putImageData(data, 0, 0);
    return c;
  }

  function inkCanvas(w, h, paint) {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    paint(c.getContext('2d'));
    return c;
  }

  /** Recadre sur l'encre, limite la taille et exporte en PNG transparent. */
  function exportCanvas(c) {
    const ctx = c.getContext('2d');
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let x0 = width;
    let y0 = height;
    let x1 = -1;
    let y1 = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    if (x1 < 0) return null;
    const m = Math.round(Math.max(x1 - x0, y1 - y0) * 0.03) + 2;
    x0 = Math.max(0, x0 - m);
    y0 = Math.max(0, y0 - m);
    x1 = Math.min(width - 1, x1 + m);
    y1 = Math.min(height - 1, y1 + m);
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const k = Math.min(1, 900 / w, 400 / h);
    const out = inkCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), (o) => {
      o.imageSmoothingQuality = 'high';
      o.drawImage(c, x0, y0, w, h, 0, 0, o.canvas.width, o.canvas.height);
    });
    return { src: out.toDataURL('image/png'), ratio: out.width / out.height };
  }

  renderHint();
})();
