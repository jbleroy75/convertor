'use strict';

// « Remplir et signer » : lecture d'un PDF (pages, champs de formulaire, signatures existantes),
// puis remplissage, signatures manuscrites (images), texte, coches, page de preuve et signature
// électronique PAdES.
//
// Le résultat est toujours une MISE À JOUR INCRÉMENTALE : les octets du PDF d'origine sont gardés
// tels quels et les objets ajoutés ou modifiés sont écrits à la suite. Ainsi :
//   - une signature électronique déjà présente reste valide (plusieurs signataires successifs) ;
//   - l'empreinte du document d'origine, inscrite sur la page de preuve, reste vérifiable.
//
// Coordonnées reçues du navigateur : en points PDF, origine en haut à gauche de la page TELLE
// QU'AFFICHÉE (boîte de recadrage, rotation /Rotate appliquée). Converties ici vers l'espace PDF.

const crypto = require('crypto');
const { PDFDocument, PDFName, PDFHexString, PDFArray, PDFDict, PDFRef, StandardFonts, rgb, degrees, LineCapStyle, pushGraphicsState, popGraphicsState, drawImage, PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList, PDFSignature, EncryptedPDFError } = require('pdf-lib');
const { signCms } = require('./pki');

class SignError extends Error {}

const MAX_ITEMS = 500;
const MAX_IMAGES = 12;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const SIG_RESERVED_BYTES = 32 * 1024;

const COLORS = { black: rgb(0, 0, 0), blue: rgb(0.06, 0.2, 0.62), red: rgb(0.75, 0.08, 0.08) };

// --- Texte (police standard Helvetica : codage WinAnsi) ------------------------

const WIN_ANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const winAnsi = (c) => /[ -~\u00a0-\u00ff]/.test(c) || WIN_ANSI_EXTRA.includes(c);

// Lettres latines sans décomposition Unicode (Ł n'est pas « L + accent »).
const NO_DECOMPOSITION = { Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', ı: 'i', Ŀ: 'L', ŀ: 'l', Ŧ: 'T', ŧ: 't', ĸ: 'k', Ŋ: 'N', ŋ: 'n' };

/** Texte affichable par Helvetica : accents conservés, autres caractères translittérés ou « ? ». */
function pdfText(value, max = 2000) {
  const out = [];
  for (const c of String(value ?? '')
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\u2028\u2029]/g, ' ')) {
    if (c === '\n' || winAnsi(c)) out.push(c);
    else {
      const base = (NO_DECOMPOSITION[c] || c).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      out.push(base && [...base].every(winAnsi) ? base : '?');
    }
  }
  return out.join('').slice(0, max);
}

// --- Lecture du document -------------------------------------------------------

async function loadPdf(bytes) {
  if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) throw new SignError('Ce fichier n’est pas un PDF.');
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    if (e instanceof EncryptedPDFError || /encrypt/i.test(e.message)) throw new SignError('Ce PDF est protégé (chiffré) : retirez d’abord sa protection, puis réessayez.');
    throw new SignError('PDF illisible ou abîmé.');
  }
}

/** Repère d'une page : taille affichée et conversions affichage ⇄ espace PDF. */
function frame(page) {
  const { x, y, width, height } = page.getCropBox();
  const rot = (((page.getRotation().angle || 0) % 360) + 360) % 360;
  const turned = rot === 90 || rot === 270;
  const toUser = (u, v) => (rot === 90 ? [x + v, y + u] : rot === 180 ? [x + width - u, y + v] : rot === 270 ? [x + width - v, y + height - u] : [x + u, y + height - v]);
  const fromUser = (X, Y) => (rot === 90 ? [Y - y, X - x] : rot === 180 ? [x + width - X, Y - y] : rot === 270 ? [y + height - Y, x + width - X] : [X - x, y + height - Y]);
  return { rot: [0, 90, 180, 270].includes(rot) ? rot : 0, width: turned ? height : width, height: turned ? width : height, toUser, fromUser };
}

/** Rectangle affiché {x,y,w,h} → [x1,y1,x2,y2] dans l'espace PDF. */
function userRect(f, r) {
  const [ax, ay] = f.toUser(r.x, r.y);
  const [bx, by] = f.toUser(r.x + r.w, r.y + r.h);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

function displayRect(f, rect) {
  const [ax, ay] = f.fromUser(rect.x, rect.y);
  const [bx, by] = f.fromUser(rect.x + rect.width, rect.y + rect.height);
  const r = (n) => Math.round(n * 100) / 100;
  return { x: r(Math.min(ax, bx)), y: r(Math.min(ay, by)), w: r(Math.abs(bx - ax)), h: r(Math.abs(by - ay)) };
}

/** Signatures électroniques déjà présentes (champs /Sig avec une valeur). */
function existingSignatures(doc) {
  const acro = doc.catalog.lookup(PDFName.of('AcroForm'));
  if (!(acro instanceof PDFDict)) return 0;
  let n = 0;
  const seen = new Set();
  const walk = (arr, depth) => {
    if (!(arr instanceof PDFArray) || depth > 20) return;
    for (let i = 0; i < arr.size(); i++) {
      const d = arr.lookup(i);
      if (!(d instanceof PDFDict) || seen.has(d)) continue;
      seen.add(d);
      if (d.lookup(PDFName.of('FT')) === PDFName.of('Sig') && d.lookup(PDFName.of('V')) instanceof PDFDict) n++;
      walk(d.lookup(PDFName.of('Kids')), depth + 1);
    }
  };
  walk(acro.lookup(PDFName.of('Fields')), 0);
  return n;
}

/** Certification « aucune modification permise » (DocMDP, P=1) : on ne doit rien ajouter. */
function lockedByCertification(doc) {
  const perms = doc.catalog.lookup(PDFName.of('Perms'));
  const sig = perms instanceof PDFDict ? perms.lookup(PDFName.of('DocMDP')) : null;
  const refs = sig instanceof PDFDict ? sig.lookup(PDFName.of('Reference')) : null;
  if (!(refs instanceof PDFArray)) return false;
  for (let i = 0; i < refs.size(); i++) {
    const params = refs.lookup(i)?.lookup?.(PDFName.of('TransformParams'));
    const p = params instanceof PDFDict ? params.lookup(PDFName.of('P')) : null;
    if (p && p.asNumber?.() === 1) return true;
  }
  return false;
}

/** Index « dictionnaire d'annotation → numéro de page ». */
function annotationPages(doc) {
  const map = new Map();
  doc.getPages().forEach((page, i) => {
    const annots = page.node.lookup(PDFName.of('Annots'));
    if (!(annots instanceof PDFArray)) return;
    for (let k = 0; k < annots.size(); k++) {
      const d = annots.lookup(k);
      if (d instanceof PDFDict) map.set(d, i);
    }
  });
  return map;
}

function fieldType(field) {
  if (field instanceof PDFTextField) return 'text';
  if (field instanceof PDFCheckBox) return 'checkbox';
  if (field instanceof PDFRadioGroup) return 'radio';
  if (field instanceof PDFDropdown) return 'select';
  if (field instanceof PDFOptionList) return 'select';
  if (field instanceof PDFSignature) return 'signature';
  return null;
}

/** Description du document pour l'éditeur : pages, champs à remplir, signatures présentes. */
async function inspect(bytes) {
  const doc = await loadPdf(bytes);
  const pages = doc.getPages();
  const frames = pages.map(frame);
  const out = {
    pages: frames.map((f) => ({ width: Math.round(f.width * 100) / 100, height: Math.round(f.height * 100) / 100 })),
    fields: [],
    signatures: existingSignatures(doc),
    locked: lockedByCertification(doc),
  };
  if (!(doc.catalog.lookup(PDFName.of('AcroForm')) instanceof PDFDict)) return out;
  const where = annotationPages(doc);
  let form;
  try {
    form = doc.getForm();
  } catch {
    return out;
  }
  for (const field of form.getFields()) {
    const type = fieldType(field);
    if (!type || field.isReadOnly()) continue;
    const name = field.getName();
    if (type === 'signature' && field.acroField.dict.lookup(PDFName.of('V'))) continue;
    let base = { name, type };
    try {
      if (type === 'text') base = { ...base, value: field.getText() || '', multiline: field.isMultiline(), maxLength: field.getMaxLength() ?? null };
      else if (type === 'checkbox') base.value = field.isChecked();
      else if (type === 'radio') base.value = field.getSelected() || '';
      else if (type === 'select') base = { ...base, value: [].concat(field.getSelected())[0] || '', options: field.getOptions().slice(0, 500) };
    } catch {
      continue;
    }
    for (const widget of field.acroField.getWidgets()) {
      const page = where.get(widget.dict);
      if (page === undefined) continue;
      const rect = displayRect(frames[page], widget.getRectangle());
      if (rect.w < 2 || rect.h < 2) continue;
      const entry = { ...base, page, rect };
      if (type === 'radio') entry.option = widget.getOnValue()?.decodeText?.() ?? null;
      if (type === 'checkbox' || type === 'radio') {
        // Plusieurs widgets pour un même champ : un seul suffit côté éditeur pour une case.
        if (type === 'checkbox' && out.fields.some((f) => f.name === name)) continue;
      } else if (out.fields.some((f) => f.name === name)) continue;
      out.fields.push(entry);
    }
    if (out.fields.length > 2000) break;
  }
  return out;
}

// --- Validation de la demande --------------------------------------------------

const num = (v, min, max, label) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new SignError(`Valeur invalide (${label})`);
  return n;
};

function cleanLine(v, max) {
  return pdfText(v, max).replace(/\n/g, ' ').trim();
}

function parseImages(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_IMAGES) throw new SignError('Trop d’images de signature');
  return list.map((src) => {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(src));
    if (!m) throw new SignError('Image de signature invalide');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > MAX_IMAGE_BYTES || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new SignError('Image de signature invalide');
    return buf;
  });
}

function parseRequest(raw, pageFrames) {
  const req = raw && typeof raw === 'object' ? raw : {};
  const images = parseImages(req.images);
  const items = Array.isArray(req.items) ? req.items : [];
  if (items.length > MAX_ITEMS) throw new SignError('Trop d’éléments sur le document');
  const clean = items.map((it) => {
    if (!it || typeof it !== 'object') throw new SignError('Élément invalide');
    const page = num(it.page, 0, pageFrames.length - 1, 'page');
    if (!Number.isInteger(page)) throw new SignError('Page invalide');
    const f = pageFrames[page];
    const x = num(it.x, -5, f.width + 5, 'position');
    const y = num(it.y, -5, f.height + 5, 'position');
    const color = Object.hasOwn(COLORS, it.color) ? it.color : 'black';
    if (it.type === 'text') {
      const text = pdfText(it.text, 4000);
      if (!text.trim()) return null;
      return { type: 'text', page, x, y, size: num(it.size ?? 12, 5, 96, 'taille du texte'), text, color };
    }
    const w = num(it.w, 1, f.width + 5, 'largeur');
    const h = num(it.h, 1, f.height + 5, 'hauteur');
    if (it.type === 'image') {
      const img = num(it.img, 0, images.length - 1, 'image');
      if (!Number.isInteger(img)) throw new SignError('Image invalide');
      return { type: 'image', page, x, y, w, h, img, role: ['signature', 'initials', 'image'].includes(it.role) ? it.role : 'image' };
    }
    if (['check', 'cross', 'dot'].includes(it.type)) return { type: it.type, page, x, y, w, h, color };
    throw new SignError('Type d’élément inconnu');
  });

  const fields = req.fields && typeof req.fields === 'object' && !Array.isArray(req.fields) ? req.fields : {};
  if (Object.keys(fields).length > 2000) throw new SignError('Trop de champs');

  let esign = null;
  if (req.esign && typeof req.esign === 'object' && req.esign.enabled) {
    const signer = cleanLine(req.esign.signer, 120);
    if (signer.length < 2) throw new SignError('Indiquez le nom du signataire pour la signature électronique.');
    const email = String(req.esign.email || '').trim();
    if (email && !/^[^\s@<>()"]{1,64}@[^\s@<>()"]{1,190}\.[a-z]{2,24}$/i.test(email)) throw new SignError('Adresse e-mail invalide');
    esign = {
      signer,
      email: email.toLowerCase(),
      reason: cleanLine(req.esign.reason, 200),
      location: cleanLine(req.esign.location, 120),
      proof: req.esign.proof !== false,
    };
  }
  return { items: clean.filter(Boolean), images, fields, esign };
}

// --- Remplissage ---------------------------------------------------------------

function fillFields(doc, values, font) {
  const names = Object.keys(values);
  if (!names.length || !(doc.catalog.lookup(PDFName.of('AcroForm')) instanceof PDFDict)) return 0;
  const form = doc.getForm();
  let filled = 0;
  for (const name of names) {
    const field = form.getFieldMaybe(name);
    if (!field || field.isReadOnly()) continue;
    const v = values[name];
    try {
      if (field instanceof PDFTextField) {
        let text = pdfText(v, 10_000);
        if (!field.isMultiline()) text = text.replace(/\n/g, ' ');
        const max = field.getMaxLength();
        if (max !== undefined) text = text.slice(0, max);
        if ((field.getText() || '') === text) continue;
        field.setText(text);
      } else if (field instanceof PDFCheckBox) {
        if (!!v === field.isChecked()) continue;
        v ? field.check() : field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        if (typeof v !== 'string' || !field.getOptions().includes(v) || field.getSelected() === v) continue;
        field.select(v);
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        if (typeof v !== 'string' || [].concat(field.getSelected())[0] === v) continue;
        if (!field.getOptions().includes(v) && !(field instanceof PDFDropdown && field.isEditable())) continue;
        field.select(v);
      } else continue;
      filled++;
    } catch (e) {
      console.warn(`[signature] champ « ${name} » : ${e.message}`);
    }
  }
  if (filled) {
    form.updateFieldAppearances(font);
    // Les apparences sont à jour : inutile (et gênant pour une signature) de les faire régénérer.
    form.acroForm.dict.delete(PDFName.of('NeedAppearances'));
  }
  return filled;
}

function drawItems(doc, items, embedded, font, skip) {
  // pdf-lib entoure lui-même le contenu existant de q … Q (autoNormalizeCTM) avant d'y ajouter
  // le sien : nos dessins ne subissent pas l'état graphique laissé par la page.
  const pages = doc.getPages();
  for (const it of items) {
    if (it === skip) continue;
    const page = pages[it.page];
    const f = frame(page);
    const rotate = degrees(f.rot);
    const color = COLORS[it.color] || COLORS.black;
    if (it.type === 'text') {
      const lineH = it.size * 1.2;
      it.text.split('\n').forEach((line, i) => {
        if (!line) return;
        const [x, y] = f.toUser(it.x, it.y + i * lineH + it.size * 0.947);
        page.drawText(line, { x, y, size: it.size, font, color, rotate });
      });
    } else if (it.type === 'image') {
      const [x, y] = f.toUser(it.x, it.y + it.h);
      page.drawImage(embedded[it.img], { x, y, width: it.w, height: it.h, rotate });
    } else {
      const P = (px, py) => {
        const [x, y] = f.toUser(it.x + px * it.w, it.y + py * it.h);
        return { x, y };
      };
      const thickness = Math.max(0.8, Math.min(it.w, it.h) * 0.12);
      const line = (a, b) => page.drawLine({ start: a, end: b, thickness, color, lineCap: LineCapStyle.Round });
      if (it.type === 'check') {
        line(P(0.14, 0.55), P(0.4, 0.82));
        line(P(0.4, 0.82), P(0.88, 0.18));
      } else if (it.type === 'cross') {
        line(P(0.18, 0.18), P(0.82, 0.82));
        line(P(0.82, 0.18), P(0.18, 0.82));
      } else {
        const c = P(0.5, 0.5);
        page.drawCircle({ x: c.x, y: c.y, size: Math.min(it.w, it.h) * 0.3, color });
      }
    }
  }
}

/**
 * Ajoute une annotation à la page SANS la « normaliser » (pdf-lib réécrirait le contenu et les
 * ressources de la page, modification interdite après une signature précédente).
 */
function addAnnotation(ctx, page, ref) {
  const current = page.node.get(PDFName.of('Annots'));
  const arr = current ? ctx.lookup(current) : null;
  if (arr instanceof PDFArray) arr.push(ref);
  else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
}

// --- Page de preuve ------------------------------------------------------------

function wrap(text, font, size, width) {
  const lines = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(' ')) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width || !line) line = next;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

const PARIS = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'full', timeStyle: 'long' });

function addProofPage(doc, { fonts, esign, now, originalHash, fileName, pagesCount, items, filledFields, priorSignatures, authority }) {
  const page = doc.addPage([595.28, 841.89]);
  const { regular, bold } = fonts;
  const left = 56;
  const width = 595.28 - 2 * left;
  let y = 841.89 - 64;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.38, 0.4, 0.45);

  page.drawText('Certificat de signature électronique', { x: left, y, size: 19, font: bold, color: ink });
  y -= 18;
  page.drawText('Dossier de preuve joint au document par Convertor (convertor.jbleroy.fr)', { x: left, y, size: 9.5, font: regular, color: muted });
  y -= 14;
  page.drawLine({ start: { x: left, y }, end: { x: left + width, y }, thickness: 0.6, color: rgb(0.8, 0.82, 0.86) });
  y -= 26;

  const row = (label, value) => {
    page.drawText(pdfText(label), { x: left, y, size: 9, font: bold, color: muted });
    y -= 13;
    for (const line of wrap(pdfText(value), regular, 10.5, width)) {
      page.drawText(line, { x: left, y, size: 10.5, font: regular, color: ink });
      y -= 14;
    }
    y -= 8;
  };

  const placed = (role) => {
    const pages = [...new Set(items.filter((i) => i.type === 'image' && i.role === role).map((i) => i.page + 1))].sort((a, b) => a - b);
    return pages.length ? `page${pages.length > 1 ? 's' : ''} ${pages.join(', ')}` : null;
  };

  row('Document', `${fileName} — ${pagesCount} page${pagesCount > 1 ? 's' : ''} (plus ce certificat)`);
  row('Empreinte SHA-256 du document avant signature', `${originalHash.slice(0, 32)}\n${originalHash.slice(32)}`);
  row('Signataire (identité déclarée, non vérifiée par Convertor)', `${esign.signer}${esign.email ? ` <${esign.email}>` : ''}`);
  if (esign.reason) row('Motif', esign.reason);
  if (esign.location) row('Lieu', esign.location);
  row('Date et heure de la signature', `${PARIS.format(now)} (${now.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')})`);
  const marks = [placed('signature') && `signature manuscrite : ${placed('signature')}`, placed('initials') && `paraphes : ${placed('initials')}`, filledFields ? `${filledFields} champ${filledFields > 1 ? 's' : ''} de formulaire rempli${filledFields > 1 ? 's' : ''}` : null].filter(Boolean);
  if (marks.length) row('Éléments apposés', marks.join(' ; '));
  if (priorSignatures) row('Signatures antérieures', `${priorSignatures} signature${priorSignatures > 1 ? 's' : ''} électronique${priorSignatures > 1 ? 's' : ''} déjà présente${priorSignatures > 1 ? 's' : ''}, conservée${priorSignatures > 1 ? 's' : ''} intacte${priorSignatures > 1 ? 's' : ''} (ajout en mise à jour incrémentale).`);
  row(
    'Signature électronique',
    `Format PAdES (ETSI EN 319 142-1), signature CAdES détachée, SHA-256 / RSA. Certificat à usage unique au nom du signataire, émis par « Convertor - Autorité de signature » (empreinte SHA-256 ${authority.fingerprint.slice(0, 16)}…) ; sa clé privée a été détruite juste après la signature. Horodatage RFC 3161 par une autorité tierce, inscrit dans la signature lorsqu'il a pu être obtenu.`
  );
  row(
    'Valeur juridique',
    'Signature électronique simple au sens du règlement (UE) n° 910/2014 « eIDAS » (article 25) et de l’article 1367 du Code civil : elle ne peut être refusée en justice au seul motif qu’elle est électronique. Toute modification du document après la signature est détectée. L’identité du signataire est déclarative : pour une identité vérifiée (signature avancée ou qualifiée), il faut passer par un prestataire de confiance.'
  );
  row(
    'Vérifier la signature',
    'Ouvrez le PDF dans Adobe Acrobat Reader (panneau « Signatures ») ou déposez-le sur le validateur de la Commission européenne : ec.europa.eu/digital-building-blocks/DSS/webapp-demo/validation. L’intégrité et l’horodatage y sont contrôlés ; l’autorité Convertor n’étant pas une autorité de confiance européenne, l’identité y apparaît « non vérifiée ».'
  );
  row('Confidentialité', 'Convertor ne conserve aucune copie du document ni de la signature : tout est effacé du serveur dès le PDF signé renvoyé.');

  // Zone de la signature électronique (le champ de signature la recouvre).
  const boxH = 54;
  const boxY = Math.max(48, y - boxH - 4);
  page.drawRectangle({ x: left, y: boxY, width, height: boxH, borderColor: rgb(0.72, 0.75, 0.8), borderWidth: 0.8, color: rgb(0.97, 0.98, 0.99) });
  page.drawText(pdfText(`Signé électroniquement par ${esign.signer}`), { x: left + 12, y: boxY + boxH - 22, size: 11, font: bold, color: ink });
  page.drawText(pdfText(`le ${now.toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' })} — détail dans le panneau « Signatures » d’Acrobat Reader`), { x: left + 12, y: boxY + 14, size: 8.5, font: regular, color: muted });
  return { page, rect: [left, boxY, left + width, boxY + boxH] };
}

// --- Écriture en mise à jour incrémentale --------------------------------------

function objectBytes(obj) {
  const b = new Uint8Array(obj.sizeInBytes());
  obj.copyBytesInto(b, 0);
  return b;
}

function snapshot(context) {
  const m = new Map();
  for (const [ref, obj] of context.enumerateIndirectObjects()) m.set(ref.tag, crypto.createHash('sha1').update(objectBytes(obj)).digest('base64'));
  return m;
}

/** Plus grand numéro d'objet utilisé dans le fichier (objets, flux d'objets, tables /Size). */
function maxObjectNumber(bytes) {
  const s = bytes.toString('latin1');
  let max = 0;
  for (const m of s.matchAll(/(?:^|[^\d])(\d{1,7})\s+\d{1,5}\s+obj\b/g)) max = Math.max(max, Number(m[1]));
  for (const m of s.matchAll(/\/Size\s+(\d{1,8})/g)) max = Math.max(max, Number(m[1]) - 1);
  return max;
}

/** Position de la dernière table de références et sa forme (table classique ou flux /XRef). */
function lastXref(bytes) {
  const tail = bytes.subarray(Math.max(0, bytes.length - 4096)).toString('latin1');
  const all = [...tail.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  if (!all.length) return null;
  const offset = Number(all[all.length - 1][1]);
  if (!(offset > 0 && offset < bytes.length)) return null;
  const head = bytes.subarray(offset, offset + 64).toString('latin1');
  if (/^xref\b/.test(head)) return { offset, stream: false };
  if (/^\d+\s+\d+\s+obj\b/.test(head)) return { offset, stream: true };
  return null;
}

const pad = (n, w) => String(n).padStart(w, '0');

function pdfDate(d) {
  return `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}+00'00'`;
}

const BYTE_RANGE_PLACEHOLDER = '[0 0000000000 0000000000 0000000000]';

function signatureDict(esign, now) {
  const text = (s) => PDFHexString.fromText(s).toString();
  return Buffer.from(
    '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached' +
      ` /ByteRange ${BYTE_RANGE_PLACEHOLDER}` +
      ` /Contents <${'0'.repeat(SIG_RESERVED_BYTES * 2)}>` +
      ` /M (${pdfDate(now)}) /Name ${text(esign.signer)}` +
      (esign.reason ? ` /Reason ${text(esign.reason)}` : '') +
      (esign.location ? ` /Location ${text(esign.location)}` : '') +
      (esign.email ? ` /ContactInfo ${text(esign.email)}` : '') +
      ' /Prop_Build << /App << /Name /Convertor >> /Filter << /Name /Adobe.PPKLite >> >> >>',
    'latin1'
  );
}

/**
 * Octets de la mise à jour : objets modifiés ou nouveaux, table de références (même forme que
 * l'original), remorque /Prev. `custom` : objets écrits tels quels (dictionnaire de signature).
 */
function buildUpdate(original, doc, before, xref, custom) {
  const ctx = doc.context;
  const chunks = [];
  let pos = original.length;
  const push = (b) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
    chunks.push(buf);
    pos += buf.length;
  };
  if (original[original.length - 1] !== 0x0a && original[original.length - 1] !== 0x0d) push('\n');

  const offsets = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    const own = custom.get(ref.tag);
    if (!own) {
      const h = crypto.createHash('sha1').update(objectBytes(obj)).digest('base64');
      if (before.get(ref.tag) === h) continue;
    }
    offsets.push({ num: ref.objectNumber, gen: ref.generationNumber, pos, ref });
    push(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
    push(own || objectBytes(obj));
    push('\nendobj\n');
  }

  const info = ctx.trailerInfo;
  const idArr = info.ID instanceof PDFArray ? info.ID : null;
  const first = idArr && idArr.size() ? idArr.get(0).toString() : `<${crypto.randomBytes(16).toString('hex')}>`;
  const id = `[${first} <${crypto.randomBytes(16).toString('hex')}>]`;
  const root = info.Root.toString();
  const infoRef = info.Info instanceof PDFRef ? ` /Info ${info.Info.toString()}` : '';

  if (!xref.stream) {
    const size = ctx.largestObjectNumber + 1;
    const xrefPos = pos;
    let table = 'xref\n';
    const sorted = offsets.sort((a, b) => a.num - b.num);
    for (let i = 0; i < sorted.length; ) {
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1].num === sorted[j].num + 1) j++;
      table += `${sorted[i].num} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) table += `${pad(sorted[k].pos, 10)} ${pad(sorted[k].gen, 5)} n\r\n`;
      i = j + 1;
    }
    push(table);
    push(`trailer\n<< /Size ${size} /Root ${root}${infoRef} /ID ${id} /Prev ${xref.offset} >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  } else {
    // Flux de références (PDF 1.5+), sans compression : W [1 4 2].
    const selfNum = ctx.largestObjectNumber + 1;
    const xrefPos = pos;
    offsets.push({ num: selfNum, gen: 0, pos: xrefPos });
    const sorted = offsets.sort((a, b) => a.num - b.num);
    const index = [];
    const rows = [];
    for (let i = 0; i < sorted.length; ) {
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1].num === sorted[j].num + 1) j++;
      index.push(sorted[i].num, j - i + 1);
      for (let k = i; k <= j; k++) {
        const r = Buffer.alloc(7);
        r[0] = 1;
        r.writeUInt32BE(sorted[k].pos, 1);
        r.writeUInt16BE(Math.min(sorted[k].gen, 0xffff), 5);
        rows.push(r);
      }
      i = j + 1;
    }
    const data = Buffer.concat(rows);
    push(`${selfNum} 0 obj\n<< /Type /XRef /Size ${selfNum + 1} /W [1 4 2] /Index [${index.join(' ')}] /Root ${root}${infoRef} /ID ${id} /Prev ${xref.offset} /Length ${data.length} >>\nstream\n`);
    push(data);
    push(`\nendstream\nendobj\nstartxref\n${xrefPos}\n%%EOF\n`);
  }
  return Buffer.concat([original, ...chunks]);
}

/** Remplit la signature réservée : /ByteRange puis /Contents (CMS en hexadécimal). */
async function sealSignature(file, { authority, esign, timestamp }) {
  const marker = Buffer.from(`/ByteRange ${BYTE_RANGE_PLACEHOLDER}`, 'latin1');
  const at = file.lastIndexOf(marker);
  if (at < 0) throw new Error('signature réservée introuvable');
  const brStart = at + '/ByteRange '.length;
  const contentsStart = file.indexOf(Buffer.from('/Contents <', 'latin1'), brStart) + '/Contents '.length;
  const contentsEnd = contentsStart + 2 + SIG_RESERVED_BYTES * 2;
  const range = `[0 ${contentsStart} ${contentsEnd} ${file.length - contentsEnd}]`;
  if (range.length > BYTE_RANGE_PLACEHOLDER.length) throw new Error('fichier trop grand pour la signature');
  file.write(range.padEnd(BYTE_RANGE_PLACEHOLDER.length, ' '), brStart, 'latin1');
  const digest = crypto.createHash('sha256').update(file.subarray(0, contentsStart)).update(file.subarray(contentsEnd)).digest();
  const leaf = await authority.issue({ signer: esign.signer, email: esign.email });
  const { cms, timestamped } = await signCms({ digest, leaf, authority, timestamp });
  if (cms.length > SIG_RESERVED_BYTES) throw new Error('signature plus grande que la place réservée');
  file.write(cms.toString('hex').padEnd(SIG_RESERVED_BYTES * 2, '0'), contentsStart + 1, 'latin1');
  return { timestamped, certificate: leaf.cert };
}

/**
 * Applique la demande à `bytes` (PDF d'origine) et renvoie le PDF résultant.
 * `options.authority` est requise pour une signature électronique ; `options.timestamp(sig)`
 * renvoie un jeton RFC 3161 ou null.
 */
async function fillAndSign(bytes, rawRequest, { authority, timestamp, fileName = 'document.pdf', now = new Date() } = {}) {
  let original = Buffer.from(bytes);
  let doc = await loadPdf(original);
  let xref = lastXref(original);
  if (!xref) {
    // Fichier mal formé (table de références absente ou fausse) : on le réécrit proprement d'abord.
    original = Buffer.from(await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
    doc = await loadPdf(original);
    xref = lastXref(original);
    if (!xref) throw new SignError('PDF abîmé : impossible de l’enregistrer.');
  }
  if (lockedByCertification(doc)) throw new SignError('Ce PDF est certifié par son auteur sans aucune modification permise : il ne peut pas être rempli ni signé.');
  const pages = doc.getPages();
  const frames = pages.map(frame);
  const req = parseRequest(rawRequest, frames);
  if (!req.items.length && !Object.keys(req.fields).length && !req.esign) throw new SignError('Rien à ajouter : placez au moins une signature, un texte ou une coche.');
  if (req.esign && !authority) throw new SignError('Signature électronique indisponible pour le moment.');

  const ctx = doc.context;
  ctx.largestObjectNumber = Math.max(ctx.largestObjectNumber, maxObjectNumber(original));
  const before = snapshot(ctx);
  const originalHash = crypto.createHash('sha256').update(original).digest('hex');
  const priorSignatures = existingSignatures(doc);

  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = req.esign?.proof && !priorSignatures ? await doc.embedFont(StandardFonts.HelveticaBold) : null;
  const filledFields = fillFields(doc, req.fields, regular);
  const embedded = await Promise.all(req.images.map((b) => doc.embedPng(b)));

  // Signature électronique : la première signature manuscrite (page non pivotée) devient l'apparence
  // du champ de signature — c'est ce que font les logiciels de signature, et cela reste une
  // modification « signature » permise pour les signataires précédents.
  let sigItem = null;
  if (req.esign) sigItem = req.items.find((i) => i.type === 'image' && i.role === 'signature' && frames[i.page].rot === 0) || null;
  drawItems(doc, req.items, embedded, regular, sigItem);

  let result = { filledFields, items: req.items.length, timestamped: false, esign: !!req.esign };
  const custom = new Map();
  if (req.esign) {
    let widgetPage;
    let rect;
    let ap;
    // Document déjà signé : ajouter une page modifierait la structure couverte par les signatures
    // précédentes (les validateurs stricts le refusent). La preuve est alors dans la signature même.
    if (priorSignatures) result.proofSkipped = !!req.esign.proof;
    if (req.esign.proof && !priorSignatures) {
      const proof = addProofPage(doc, { fonts: { regular, bold }, esign: req.esign, now, originalHash, fileName, pagesCount: pages.length, items: req.items, filledFields, priorSignatures, authority });
      widgetPage = proof.page;
      rect = proof.rect;
    }
    if (sigItem) {
      widgetPage = pages[sigItem.page];
      rect = userRect(frames[sigItem.page], sigItem);
      const w = rect[2] - rect[0];
      const h = rect[3] - rect[1];
      const img = embedded[sigItem.img];
      ap = ctx.register(
        ctx.formXObject([pushGraphicsState(), ...drawImage('Img', { x: 0, y: 0, width: w, height: h, rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0) }), popGraphicsState()], {
          BBox: [0, 0, w, h],
          Resources: { XObject: { Img: img.ref } },
        })
      );
    }
    widgetPage ??= pages[0];
    rect ??= [0, 0, 0, 0];
    ap ??= ctx.register(ctx.formXObject([], { BBox: [0, 0, Math.max(1, rect[2] - rect[0]), Math.max(1, rect[3] - rect[1])], Resources: {} }));

    const form = doc.getForm();
    const taken = new Set(form.getFields().map((f) => f.getName()));
    let n = priorSignatures + 1;
    while (taken.has(`Signature ${n}`)) n++;
    const sigRef = ctx.nextRef();
    ctx.assign(sigRef, ctx.obj({ Type: 'Sig' }));
    custom.set(sigRef.tag, signatureDict(req.esign, now));
    const widget = ctx.register(
      ctx.obj({
        Type: 'Annot',
        Subtype: 'Widget',
        FT: 'Sig',
        T: PDFHexString.fromText(`Signature ${n}`),
        V: sigRef,
        F: 132,
        Rect: rect,
        P: widgetPage.ref,
        AP: { N: ap },
      })
    );
    addAnnotation(ctx, widgetPage, widget);
    form.acroForm.addField(widget);
    form.acroForm.dict.set(PDFName.of('SigFlags'), ctx.obj(3));
    form.acroForm.dict.delete(PDFName.of('NeedAppearances'));
    // Extension ETSI déclarée dans le catalogue (PAdES, ETSI EN 319 142-1 §5.2).
    if (!doc.catalog.has(PDFName.of('Extensions'))) doc.catalog.set(PDFName.of('Extensions'), ctx.obj({ ESIC: { BaseVersion: PDFName.of('1.7'), ExtensionLevel: 2 } }));
  }

  await doc.flush();
  const file = buildUpdate(original, doc, before, xref, custom);
  if (req.esign) {
    const sealed = await sealSignature(file, { authority, esign: req.esign, timestamp });
    result = { ...result, timestamped: sealed.timestamped };
  }
  return { pdf: file, info: result };
}

module.exports = { inspect, fillAndSign, SignError, pdfText, frame, lastXref, SIG_RESERVED_BYTES };
