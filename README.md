# Convertor

Outil web pour **convertir n'importe quel fichier**, **zipper**, et **transférer de gros fichiers chiffrés de bout en bout**.
Destiné à `https://convertor.jbleroy.fr`.

## Fonctionnalités

### Conversion
- **Images** : PNG, JPG, WebP, GIF, BMP, TIFF, ICO, HEIC, AVIF, PSD, SVG → PNG, JPG, WebP, GIF, BMP, TIFF, ICO, PDF
- **Vidéo** : MP4, WebM, MKV, MOV, AVI, WMV, FLV… → MP4, WebM, MKV, MOV, AVI, GIF animé, ou extraction audio
- **Audio** : MP3, WAV, OGG, FLAC, AAC, M4A, Opus, WMA, AIFF… → MP3, WAV, OGG, FLAC, AAC, M4A, Opus
- **Documents** : DOC/DOCX/ODT/RTF/TXT ↔ PDF, DOCX, ODT, RTF, TXT, HTML, Markdown, EPUB
- **Tableurs / présentations** : XLS/XLSX/ODS/CSV, PPT/PPTX/ODP → PDF et formats Office/OpenDocument
- **PDF** → PNG/JPG (une image par page), TXT, DOCX, ODT
- **Markdown / HTML / EPUB / RST / LaTeX** ↔ entre eux, et vers PDF/DOCX
- **Données** : JSON ↔ YAML ↔ CSV ↔ TSV (et vers XLSX/ODS)
- Plusieurs fichiers d'un coup, résultat en **ZIP**, ou **« ZIP sans conversion »**
- Les fichiers sont supprimés du serveur dès la réponse envoyée

### Compression
- **Photos** (JPG, PNG, WebP, HEIC…) : réduction de taille et de qualité, métadonnées (GPS, appareil) supprimées
- **Vidéos** → MP4 H.264 plus léger (résolution max réglable), **audio** → MP3, **PDF** via Ghostscript
- Trois niveaux (légère, équilibrée, forte) + réglages avancés ; gain affiché fichier par fichier
- Si le résultat n'est pas plus léger, le fichier d'origine est rendu tel quel

### Outils
- **PDF** : fusionner (ordre réglable), extraire des pages (`1-3, 5, 8-`), découper en une page par fichier
- **Filigrane PDF** : un texte (diagonale, mosaïque ou pied de page ; opacité et couleur réglables) sur chaque page d'un ou plusieurs PDF, **ou de tous les PDF d'un ZIP** (sous-dossiers et ZIP imbriqués compris, autres fichiers recopiés tels quels ; un PDF protégé ou abîmé n'est jamais rendu sans filigrane, il est listé dans `FILIGRANE-ERREURS.txt`)
- **Lire le texte (OCR)** : images et PDF scannés → texte, ou **PDF cherchable** (texte sélectionnable, même aspect). Moteur **standard** gratuit (Tesseract, sur le serveur, français + anglais) ou **IA Qwen** (Qwen-VL-OCR d'Alibaba Cloud : tableaux en Markdown, écriture manuscrite, mise en page), payé par paquets de pages via **Stripe Checkout (Apple Pay, Google Pay, carte)**, sans compte : le jeton d'achat est gardé dans le navigateur, les pages non lues ne sont pas décomptées
- **Améliorer une image (IA)** : agrandir ×2, ×3, ×4 ou garder la taille, en reconstituant les contours et en retirant flou, bruit et blocs JPEG. Réseau Real-ESRGAN « general x4v3 » (BSD-3, `models/`) exécuté **sur le serveur** par ONNX Runtime (aucun service externe) ; deux niveaux de débruitage ; transparence conservée ; jusqu'à 4 Mpx en entrée (~15 s par Mpx)
- **Images** : réunir en un seul PDF, redimensionner (%, largeur ou hauteur), faire pivoter
- **Vidéo / audio** : couper un extrait (début / fin)
- **ZIP** : regrouper n'importe quels fichiers

### Remplir et signer
- Onglet **Remplir et signer** : on dépose un PDF, ses pages s'affichent et l'on y pose, à la souris ou au doigt :
  **signature manuscrite** (dessinée, nom tapé dans une écriture manuscrite, ou photo d'une signature sur papier dont le fond est rendu transparent),
  **paraphe**, **texte** libre, **date** du jour, **coches / croix / points** ; déplacement, redimensionnement, couleur (noir, bleu, rouge)
- **Formulaires PDF** : les champs (texte, cases, boutons radio, listes) se remplissent directement sur la page ; un champ de signature vide affiche « Signer ici »
- **Signature électronique PAdES** (ETSI EN 319 142-1, niveau **B-T**) : CAdES détachée (`/SubFilter /ETSI.CAdES.detached`), SHA-256 / RSA,
  attributs signés *content-type*, *message-digest*, *signing-certificate-v2* ; **horodatage RFC 3161** par une autorité tierce (DigiCert, puis SSL.com) ; sans réponse, niveau B-B
- **Certificat à usage unique** au nom déclaré du signataire (et son e-mail, facultatif), émis par l'autorité « Convertor » (RSA 3072, créée au premier démarrage dans `DATA_DIR/sign/`) ;
  la clé privée du signataire est créée pour la signature puis oubliée. La signature manuscrite devient l'apparence du champ de signature (cliquable dans Acrobat Reader)
- **Page « Certificat de signature »** (facultative) : empreinte SHA-256 du document d'origine, signataire, motif, lieu, date, éléments apposés, valeur juridique, comment vérifier
- **Mise à jour incrémentale** : les octets du PDF d'origine sont conservés tels quels. Un PDF **déjà signé** peut être signé par une autre personne sans invalider les signatures précédentes
  (pas de page de preuve ajoutée dans ce cas, pour rester une modification « signature » permise) ; un PDF certifié « aucune modification » est refusé
- Valeur juridique : **signature électronique simple** au sens d'eIDAS (art. 25) et de l'article 1367 du Code civil ; identité déclarative (une signature avancée ou qualifiée suppose un prestataire qui vérifie l'identité).
  Contrôlée avec Poppler (`pdfsig`) et pyHanko : intègre, horodatage de confiance, aucune modification interdite entre deux signataires quand le second ajoute seulement sa signature. L'autorité Convertor n'étant pas dans les listes de confiance (AATL, EUTL),
  Acrobat affiche « validité de l'identité inconnue »
- Rien n'est conservé : PDF, images de signature et clé du signataire sont effacés à la fin de la requête ; la signature mémorisée (case à cocher) reste dans le navigateur

### Transfert sécurisé
- **Chiffrement de bout en bout dans le navigateur** (AES-256-GCM, blocs de 8 Mio) : le serveur ne voit jamais le contenu, ni le nom des fichiers
- **La clé est dans le fragment du lien** (`/t/<id>#<clé>`), jamais envoyé au serveur ; `Referrer-Policy: no-referrer`
- **Mot de passe optionnel** : PBKDF2-SHA256 600 000 itérations, combiné à la clé du lien (il faut les deux)
- **Accès verrouillé** : un jeton dérivé de la clé (HKDF) est exigé pour récupérer les blocs chiffrés ; le serveur n'en stocke que l'empreinte SHA-256. **10 échecs = transfert détruit**
- **Intégrité** : nonce = index du bloc + drapeau « dernier bloc » (construction STREAM) → toute altération, troncature ou réordonnancement est détecté
- **Expiration** (1 h → 30 j) et **nombre de téléchargements limité** (autodestruction possible dès le 1er)
- **Gros fichiers** : jusqu'à 50 Go (réglable), envoi en parallèle avec reprise automatique, téléchargement déchiffré **en flux** via un service worker (aucune limite mémoire)
- Plusieurs fichiers ou un dossier → ZIP créé à la volée dans le navigateur (limite 4 Go pour un ZIP ; un fichier seul n'a pas cette limite)
- **Lien lisible par une IA** (choix à chaque envoi, « Chiffré de bout en bout » par défaut ; accès IA désactivable ensuite dans « Mes envois ») : lien `/ia/<id>/<clé>` qu'un assistant IA (ChatGPT, Claude, Gemini…) peut ouvrir sans JavaScript. Fichier seul → servi directement (PDF, image, texte…) ; ZIP → page listant les fichiers, chacun extrait à la volée. Le serveur déchiffre au moment de la lecture (ce n'est plus du bout en bout pour cet envoi, rien n'est écrit en clair), pas de mot de passe, ouvertures illimitées jusqu'à l'expiration ; HTML/SVG/code servis en texte brut
- **Consigne pour l'IA** : la page lue par l'IA affiche votre consigne, le texte du fichier (PDF via pdftotext, **scans et photos via OCR Tesseract**, DOCX/ODT/EPUB via pandoc, tableurs et présentations via LibreOffice) et un lien vers l'original. Boutons « Ouvrir dans ChatGPT / Claude » avec la consigne préremplie. Le texte extrait est gardé 1 h en mémoire seulement ; le fichier déchiffré n'existe sur disque que le temps de l'extraction
- **Notifications** (Web Push, interrupteur « M'avertir ») : à chaque téléchargement, ouverture du lien IA (au plus une par 10 min) ou nouveau dépôt. Le serveur n'envoie que l'identifiant, le nom du fichier reste dans le navigateur. Sur iPhone/iPad : ajouter le site à l'écran d'accueil d'abord (iOS 16.4+). Le conteneur doit pouvoir joindre les services de push (`PUSH_ENABLED=0` pour désactiver)
- « Mes envois » : suivi des téléchargements et suppression à tout moment (stocké dans le navigateur, sans la clé)
- CSP stricte, aucun script tiers, aucun cookie, aucun traceur, pas de journal d'accès

### Demander des fichiers
- Onglet Transfert → **Recevoir des fichiers** : un lien de dépôt `/d/<id>#<clé publique>` à envoyer à n'importe qui (sans compte)
- Les fichiers déposés sont **chiffrés dans le navigateur de l'expéditeur pour vous seul** : clé ECDH P-256 générée chez vous, clé privée uniquement dans votre lien de boîte de réception `/r/<id>#…` (et dans ce navigateur). Le serveur n'a ni la clé privée ni la clé publique : il ne peut ni lire les dépôts ni glisser sa propre clé
- Titre et message de la demande chiffrés aussi ; nom de l'expéditeur et message facultatifs, chiffrés
- Dépôts acceptés 1, 7 ou 30 jours ; chaque fichier gardé 30 jours ; clore ou tout supprimer à tout moment ; notification à chaque dépôt

## Déploiement (Docker + HTTPS automatique)

Prérequis : un serveur avec Docker, et un enregistrement DNS `convertor.jbleroy.fr` (A/AAAA) pointant dessus. Ports 80 et 443 ouverts.

```bash
git clone https://github.com/jbleroy75/convertor.git && cd convertor
cp .env.example .env          # ajuster les quotas si besoin
docker compose up -d --build
```

Caddy obtient le certificat Let's Encrypt tout seul. L'application tourne :
- sur un **réseau Docker interne sans accès Internet** (un fichier piégé ne peut faire aucune requête sortante),
- en utilisateur non-root, système de fichiers en lecture seule, sans capacités Linux,
- avec une politique ImageMagick durcie (`deploy/imagemagick-policy.xml`), FFmpeg limité aux démuxeurs locaux, Pandoc en `--sandbox`.

Les transferts sont stockés dans le volume `transfers` et nettoyés automatiquement (expiration, quota, envois abandonnés après 24 h).

### Déploiement en production (Coolify)

Le site tourne sur Coolify, qui construit le `Dockerfile` et gère Traefik et le HTTPS.
Réglages de l'application : dépôt public `https://github.com/jbleroy75/convertor` (branche `main`),
Build Pack **Dockerfile**, domaine `https://convertor.jbleroy.fr`, port `3000`,
variable `TRUST_PROXY=1`, volume persistant monté sur `/data`.

**Déploiement automatique** : à chaque push sur `main`, la GitHub Action lance les tests, puis demande
à Coolify de redéployer, suit le build (et affiche ses logs en cas d'échec), puis vérifie
`https://convertor.jbleroy.fr/healthz`. Configuration unique, dans GitHub → *Settings → Secrets and variables → Actions* :

| Secret | Valeur |
|---|---|
| `COOLIFY_WEBHOOK` | Coolify → l'application → *Webhooks* → **Deploy Webhook** (URL `…/api/v1/deploy?uuid=…`) |
| `COOLIFY_TOKEN` | Coolify → *Keys & Tokens → API Tokens* : jeton avec les droits **deploy** et **read** |

Tant que ces secrets sont absents, l'étape de déploiement est ignorée.

**Durcissement du conteneur dans Coolify** (le `docker-compose.yml` ne s'applique pas en mode Dockerfile) :

- *Configuration → Advanced → Custom Docker Options* : `--cap-drop=ALL --security-opt=no-new-privileges=true`
- *Resource Limits* : mémoire `4g` (ou selon le serveur)
- L'application tourne déjà en utilisateur non-root (`USER node` dans le `Dockerfile`).

Limite connue : sous Coolify, le conteneur garde un accès sortant à Internet (Traefik doit pouvoir le joindre
sur le réseau Coolify). Les moteurs restent bridés individuellement : FFmpeg limité au protocole `file`
et aux démuxeurs locaux, pandoc en `--sandbox`, politique ImageMagick sans coders réseau. LibreOffice
n'a pas d'équivalent ; pour un blocage strict, ajouter une règle de pare-feu `DOCKER-USER` sur l'hôte
ou utiliser le `docker-compose.yml` sur un serveur sans Coolify.

Le `docker-compose.yml` (avec Caddy) reste disponible pour héberger le site sur un serveur sans Coolify.

### Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `DOMAIN` | `convertor.jbleroy.fr` | Domaine public |
| `TRANSFER_MAX_GB` | `50` | Taille max d'un transfert |
| `TRANSFER_STORAGE_GB` | `200` | Quota disque total des transferts |
| `CONVERT_MAX_FILE_MB` | `1024` | Taille max d'un fichier à convertir |
| `CONVERT_CONCURRENCY` | nb CPU − 1 (max 4) | Conversions lourdes simultanées |
| `UPSCALE_THREADS` | nb CPU − 1 (max 4) | Fils de calcul de l'amélioration d'image (une à la fois) |
| `UPSCALE_MAX_INPUT_MPX` | `4` | Taille max d'une image à améliorer (mégapixels) |
| `UPSCALE_MAX_OUTPUT_MPX` | `64` | Taille max du résultat (mégapixels) |
| `QWEN_API_KEY` | — | Clé Alibaba Cloud Model Studio (OCR IA). Sans elle, ou sans `STRIPE_SECRET_KEY`, l'OCR IA est masqué |
| `QWEN_BASE_URL` | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | Point d'accès compatible OpenAI de la région de la clé |
| `QWEN_OCR_MODEL` | `qwen-vl-ocr` | Modèle d'OCR |
| `STRIPE_SECRET_KEY` | — | Clé secrète Stripe (paiement des paquets ; Apple Pay s'active dans Stripe → Moyens de paiement) |
| `OCR_PACKS` | `100:199,500:599` | Paquets « pages:prix en centimes » |
| `OCR_MAX_PAGES` | `100` | Pages max par PDF à lire |
| `SIGN_MAX_FILE_MB` | `100` | Taille max d'un PDF à remplir / signer |
| `SIGN_MAX_PAGES` | `200` | Pages max d'un PDF à remplir / signer |
| `SIGN_TSA_URLS` | `http://timestamp.digicert.com,http://ts.ssl.com` | Autorités d'horodatage RFC 3161, dans l'ordre (`off` : aucune, niveau B-B) |
| `SIGN_TSA_TIMEOUT_S` | `8` | Délai de réponse d'une autorité d'horodatage |
| `APP_MEM_LIMIT` | `4g` | Mémoire max du conteneur |

## Développement

Outils requis en local : Node 20+, `ffmpeg`, `imagemagick`, `libreoffice`, `poppler-utils`, `ghostscript`, `librsvg2-bin`, et le binaire officiel de [pandoc](https://github.com/jgm/pandoc/releases) (celui de Debian/Ubuntu casse `--sandbox` pour docx/odt/epub ; indiquer son chemin via `PANDOC_BIN`).

```bash
npm install
npm start          # http://localhost:3000
npm test           # crypto, conversions réelles, API de transfert
```

## Architecture

```
server/
  index.js              application Express, en-têtes de sécurité
  convert/index.js      règles de conversion et moteurs (ffmpeg, ImageMagick, LibreOffice, pandoc, poppler, JS)
  routes/convert.js     POST /api/convert, GET /api/formats
  tools/index.js        compression et outils PDF / images / médias (options validées)
  tools/upscale.js      amélioration d'image : Real-ESRGAN (ONNX Runtime), par tuiles
  routes/tools.js       GET /api/tools, POST /api/tools/:id
  ocr/                  OCR standard (Tesseract) et IA (Qwen-VL-OCR), crédits et paiement Stripe
  routes/ocr.js         offre, paiement, retour de paiement, solde des crédits OCR IA
  sign/der.js           encodage / lecture DER (ASN.1) minimal
  sign/pki.js           autorité de signature, certificats X.509, CMS PAdES, horodatage RFC 3161
  sign/pdf.js           lecture des champs, remplissage, page de preuve, mise à jour incrémentale signée
  routes/sign.js        POST /api/sign/preview (pages + champs), POST /api/sign/apply (PDF rempli / signé)
models/                 poids Real-ESRGAN exportés en ONNX (débruitage léger / fort) + licence
  routes/transfers.js   API de transfert (le serveur ne manipule que des blocs chiffrés)
  transfers/store.js    stockage disque + nettoyage
public/
  js/crypto.js          chiffrement E2E (WebCrypto), partagé page / service worker / tests
  js/send.js            découpage, chiffrement, envoi parallèle
  js/receive.js, sw.js  déchiffrement en flux côté destinataire
  js/sign.js            éditeur « Remplir et signer » (placement, champs, signature dessinée / tapée / importée)
```
