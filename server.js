const express = require('express');
const multer = require('multer');
const musicMetadata = require('./lib/music-metadata');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const QRCode = require('qrcode');

const T = require('./lib/titles');
const store = require('./lib/store');
const trackMetadata = require('./lib/track-metadata');
const automaticMetadata = require('./lib/automatic-metadata');
const downloader = require('./lib/downloader');
const importer = require('./lib/importer');
const importProgress = require('./lib/import-progress');
const profileImport = require('./lib/profile-import');
const health = require('./lib/health');
const playerStore = require('./lib/player-store');
const partyStore = require('./lib/party');
const partyEngineModule = require('./lib/party-engine');
const partySelection = require('./lib/party-selection');
const partySuggestions = require('./lib/party-suggestions');
const partyIntruder = require('./lib/party-intruder');
const partyEasterEggs = require('./lib/party-easter-eggs');
const modeRegistry = require('./lib/mode-registry');
const antivirus = require('./lib/antivirus');
const clamavDatabase = require('./lib/clamav-database');
const blacklist = require('./lib/blacklist');
const sourceBalance = require('./public/source-balance');
const audioProvenance = require('./lib/audio-provenance');
const duplicateComparison = require('./lib/duplicate-comparison');
const preflight = require('./lib/preflight');
const instanceAuthModule = require('./lib/instance-auth');
const registerPlaylistRoutes = require('./lib/playlist-routes');
const playlistTools = require('./lib/playlists');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const INTERNET = process.argv.includes('--internet');
const PUBLIC_PORT = Number(process.env.SONGLESS_PUBLIC_PORT) || 3001;
const PUBLIC_URL = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(String(process.env.SONGLESS_PUBLIC_URL || '').replace(/\/$/, ''))
  ? String(process.env.SONGLESS_PUBLIC_URL).replace(/\/$/, '') : '';
const INSTANCE_SECRET_PROVIDED = Boolean(process.env.SONGLESS_INSTANCE_SECRET);
const MOBILE_HOST = process.env.SONGLESS_MOBILE_HOST === '1';
const instanceAuth = instanceAuthModule.create(process.env.SONGLESS_INSTANCE_SECRET, {
  allowLocalForTests: process.env.SONGLESS_TEST_ALLOW_LOCAL_ADMIN === '1',
});

// ==========================================
// MODE RÉSEAU LOCAL
// ==========================================
//
// Par défaut le serveur n'écoute que la boucle locale : lui seul peut jouer.
// Avec `--lan` (ou SONGLESS_LAN=1), il s'ouvre au réseau de la maison pour
// qu'on joue depuis le téléphone. Les appareils distants deviennent des
// manettes : ils peuvent répondre et offrir un morceau, mais ne peuvent ni
// consulter la bibliothèque, ni éditer, supprimer ou commander la partie.
const LAN = process.argv.includes('--lan') || process.env.SONGLESS_LAN === '1';
const HOTE = LAN ? '0.0.0.0' : '127.0.0.1';
// Secret éphémère transmis uniquement dans le QR affiché sur l'ordinateur.
// Un voisin sur le même Wi-Fi ne peut donc pas modifier les profils partagés.
const LAN_PAIR_TOKEN = crypto.randomBytes(18).toString('base64url');

/** Adresses IPv4 par lesquelles le téléphone peut joindre cette machine. */
function adresseRoutable(adresse) {
  return /^\d+\.\d+\.\d+\.\d+$/.test(adresse);
}

function estLoopbackOuLli(adresse) {
  return adresse === '127.0.0.1'
    || adresse.startsWith('169.254.')
    || /^0\.0\.0\.0$/.test(adresse);
}

function interfaceVirtuelle(nom) {
  const nomLower = String(nom || '').toLowerCase();
  return /(vbox|vmware|virtual|hyper-?v|wsl|docker|podman|veth|utun|tun|tap|vpn|hamachi|wireguard|nordvpn|zerotier)/i.test(nomLower);
}

function estLocale(adresse) {
  return /^192\.168\./.test(adresse)
    || /^10\./.test(adresse)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(adresse);
}

function scoreInterface(nom, adresse) {
  let score = 100;
  if (interfaceVirtuelle(nom)) score += 800;
  if (estLocale(adresse)) score -= 400;
  if (/^(wifi|wireless|wlan|ethernet|lan|wi-?fi)/i.test(nom)) score -= 30;
  return score;
}

function adressesLocales() {
  const out = [];
  const cartes = os.networkInterfaces();
  for (const [nom, liste] of Object.entries(cartes)) {
    for (const carte of liste || []) {
      if (carte.family !== 'IPv4' && carte.family !== 4) continue;
      if (carte.internal) continue;
      const adresse = String(carte.address || '');
      if (!adresseRoutable(adresse) || estLoopbackOuLli(adresse)) continue;
      out.push({
        nom,
        adresse,
        score: scoreInterface(nom, adresse),
      });
    }
  }

  const triees = out
    .sort((a, b) => a.score - b.score || a.adresse.localeCompare(b.adresse))
    .map(item => ({ nom: item.nom, adresse: item.adresse }));

  const vues = new Set();
  return triees.filter(item => {
    if (vues.has(item.adresse)) return false;
    vues.add(item.adresse);
    return true;
  });
}

function urlsLan(paired = false) {
  return adressesLocales().map(item => {
    const base = `http://${item.adresse}:${PORT}`;
    return paired
      ? `${base}/controller.html?pair=${encodeURIComponent(LAN_PAIR_TOKEN)}`
      : base;
  });
}

function urlLan(paired = false) {
  return urlsLan(paired)[0] || null;
}

/**
 * La requête vient-elle de la machine qui héberge le jeu ?
 *
 * La boucle locale ne suffit pas : ouvrir soi-même http://192.168.1.x:3000 sur
 * le PC hôte arrive par l'adresse réseau de la machine, et on se retrouverait
 * en lecture seule chez soi. Ses propres adresses comptent donc comme locales.
 */
function estMachineLocale(req) {
  // Un tunnel arrive depuis la boucle locale. Sans ce test, cette connexion
  // serait prise à tort pour l'hôte du jeu et recevrait les droits du PC.
  if (estEntreeInternet(req)) return false;
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') return true;
  return adressesLocales().some(a => a.adresse === ip);
}

function estEntreeInternet(req) {
  return Boolean(req.get('CF-Connecting-IP'))
    || (INTERNET && Number(req.socket.localPort) === PUBLIC_PORT);
}

// Dossiers de stockage
const MUSIC_DIR = process.env.SONGLESS_MUSIC_DIR
  ? path.resolve(process.env.SONGLESS_MUSIC_DIR)
  : path.join(__dirname, 'musiques');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Création des dossiers s'ils n'existent pas
if (!fs.existsSync(MUSIC_DIR)) {
  fs.mkdirSync(MUSIC_DIR, { recursive: true });
}
if (!fs.existsSync(PUBLIC_DIR)) {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });
}

// Les archives transitent par un dossier temporaire, pas par musiques/
const UPLOAD_TMP = path.join(__dirname, '.cache', 'upload');
const ANDROID_INBOX = process.env.SONGLESS_ANDROID_INBOX
  ? path.resolve(process.env.SONGLESS_ANDROID_INBOX)
  : path.join(__dirname, '.cache', 'android-inbox');

const estArchive = (nom) => path.extname(nom).toLowerCase() === '.zip';

// Configuration de Multer pour l'upload de musiques
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // Même un MP3 reste en quarantaine jusqu'au verdict antivirus.
    fs.mkdirSync(UPLOAD_TMP, { recursive: true });
    cb(null, UPLOAD_TMP);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    const base = path.basename(file.originalname, ext);
    // On conserve les accents : le nom sert de repli si les tags manquent.
    cb(null, importer.nomLibre(`${importer.nomSur(base)}${ext}`));
  }
});

// Filtre : fichiers audio courants, plus les archives .zip
const fileFilter = (req, file, cb) => {
  const mimeTypes = [
    'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav',
    'audio/ogg', 'audio/x-m4a', 'audio/mp4', 'audio/aac',
    'audio/flac', 'audio/x-flac', 'audio/opus', 'audio/ogg; codecs=opus',
    'application/zip', 'application/x-zip-compressed', 'multipart/x-zip',
  ];
  const fileExts = [...importer.AUDIO_EXT, '.zip'];

  const ext = path.extname(file.originalname).toLowerCase();
  if (mimeTypes.includes(file.mimetype) || fileExts.includes(ext)) {
    cb(null, true);
  } else {
    cb(new Error('Format non supporté. Audio : MP3, WAV, OGG, M4A, FLAC, AAC, OPUS. Ou une archive .zip.'), false);
  }
};

// Le serveur ne tourne que sur cette machine : le seul plafond utile est celui
// du disque. 32 Go laisse passer n'importe quelle archive de musique.
const TAILLE_MAX = 32 * 1024 * 1024 * 1024;

const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: TAILLE_MAX },
});
const REMOTE_UPLOAD_MAX = 200 * 1024 * 1024;
const remoteUpload = multer({
  storage,
  fileFilter,
  limits: { fileSize: REMOTE_UPLOAD_MAX, files: 1 },
});

// Le catalogue complet ne contient que des identifiants et peut dépasser 100 Ko.
// Les autres routes gardent une limite stricte afin d'éviter les gros payloads.
app.use((req, res, next) => {
  const limit = req.path === '/api/party/create' ? '8mb'
    : req.path === '/api/sources/assign/preview' ? '2mb' : '100kb';
  express.json({ limit })(req, res, next);
});
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'La sélection envoyée est trop volumineuse. Réduis-la ou utilise une playlist enregistrée.' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Payload JSON invalide.' });
  }
  next(err);
});

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  if (estEntreeInternet(req)) {
    res.set('Strict-Transport-Security', 'max-age=31536000');
  }
  next();
});

app.get('/admin-bootstrap', (req, res) => {
  if (!estMachineLocale(req) || !instanceAuth.authorize(req.query.token)) {
    return res.status(403).type('text/plain')
      .send('Lien administrateur Songless invalide. Relance Songless.bat.');
  }
  instanceAuth.setCookie(res);
  res.set('Cache-Control', 'no-store');
  res.redirect(303, '/');
});

const remoteRates = new Map();
function remoteIp(req) {
  return String(req.get('CF-Connecting-IP') || req.socket.remoteAddress || 'inconnue').split(',')[0].trim();
}
function rateAllowed(req, bucket, limit, windowMs) {
  if (estLocal(req)) return true;
  const now = Date.now();
  const key = `${bucket}:${remoteIp(req)}`;
  const current = remoteRates.get(key);
  if (!current || current.until <= now) {
    if (remoteRates.size > 5000) {
      for (const [storedKey, stored] of remoteRates) {
        if (stored.until <= now) remoteRates.delete(storedKey);
      }
      if (remoteRates.size > 5000) remoteRates.clear();
    }
    remoteRates.set(key, { count: 1, until: now + windowMs });
    return true;
  }
  current.count++;
  return current.count <= limit;
}

app.use('/api/', (req, res, next) => {
  if (!rateAllowed(req, 'api', 900, 60_000)) {
    return res.status(429).json({ error: 'Trop de requêtes. Réessaie dans une minute.' });
  }
  next();
});

function invitationFromRequest(req) {
  const pathMatch = req.path.match(/^\/api\/party\/([^/]+)/);
  const codeValue = req.get('X-Songless-Party') || (pathMatch && decodeURIComponent(pathMatch[1])) || '';
  return partyStore.isInvited(codeValue, req.get('X-Songless-Invite'));
}

// Garde-fou du mode réseau : le téléphone ne reçoit que les routes nécessaires
// à une télécommande Kahoot. Il peut créer son profil, rejoindre, répondre et
// offrir un morceau ; bibliothèque, réglages et commandes d'hôte restent cachés.
app.use((req, res, next) => {
  const local = estLocal(req);
  if (local) return next();
  const throughTunnel = estEntreeInternet(req);
  const paired = !throughTunnel && req.get('X-Songless-Pair') === LAN_PAIR_TOKEN;
  const invited = invitationFromRequest(req);
  req.songlessRemote = true;

  if (req.path === '/api/controller/profiles') {
    if (!paired && !invited) return res.status(403).json({ error: 'Invitation Songless invalide ou expirée.' });
    if (req.method === 'GET' || req.method === 'POST') return next();
  }

  // Renommer un profil partagé modifie durablement les données du PC hôte.
  // Une simple invitation Internet ne doit donc jamais suffire : il faut le
  // jeton d'appairage remis par le QR code affiché sur le réseau local.
  if (req.path.startsWith('/api/controller/profiles/')) {
    if (!paired) return res.status(403).json({ error: 'Modification réservée aux appareils appairés en réseau local.' });
    if (req.method === 'PUT') return next();
  }

  // Le son d'une manche n'est accessible qu'avec le jeton aléatoire remis au
  // joueur après son entrée dans cette partie. Une balise <audio> ne sait pas
  // envoyer nos en-têtes personnalisés, le jeton passe donc dans l'URL du flux.
  const partyAudio = req.path.match(/^\/api\/party\/([^/]+)\/audio$/);
  if (req.method === 'GET' && partyAudio) {
    const party = partyStore.get(decodeURIComponent(partyAudio[1]));
    const role = party && partyStore.accessRole(party, req.get('X-Songless-Access'));
    const player = party && partyStore.findPlayer(party, req.get('X-Songless-Player'));
    const allowedPlayer = player && (party.mode !== 'auction'
      || party.auction && party.auction.activeProfileId === player.profileId);
    if (party && (allowedPlayer
      || role === 'tv' || role === 'remote_admin')) return next();
    return res.status(403).json({ error: 'Accès audio réservé aux joueurs de cette partie.' });
  }

  // Seule exception d'écriture accordée aux téléphones : offrir un morceau
  // à la bibliothèque, par fichier ou par recherche/URL.
  if (req.path === '/api/upload' || req.path === '/api/download') {
    if (!paired && !invited) return res.status(403).json({ error: 'Invitation Songless invalide ou expirée.' });
    const invitedParty = invited && partyStore.get(
      req.get('X-Songless-Party') || (req.body && req.body.partyCode)
    );
    const playerToken = req.get('X-Songless-Player') || (req.body && req.body.playerToken);
    const invitedPlayer = invitedParty && partyStore.findPlayer(invitedParty, playerToken);
    const activePlaylist = invitedParty && playerStore.playlistById(
      invitedParty.settings && invitedParty.settings.playlistId
    );
    const playlistLimit = playlistTools.proposalLimit(activePlaylist, Boolean(invitedPlayer));
    if (!rateAllowed(req, 'music', playlistLimit, 60 * 60_000)) {
      return res.status(429).json({ error: `Limite de ${playlistLimit} propositions de musique par heure atteinte.` });
    }
    if (req.method === 'POST') return next();
  }

  if (req.path.startsWith('/api/party/')) {
    const match = req.path.match(/^\/api\/party\/([^/]+)/);
    const party = match && partyStore.get(decodeURIComponent(match[1]));
    const playerToken = req.get('X-Songless-Player') || (req.body && req.body.playerToken);
    const authenticatedPlayer = party && partyStore.findPlayer(party, playerToken);
    const accessRole = party && partyStore.accessRole(
      party,
      req.get('X-Songless-Access') || req.query.accessToken || (req.body && req.body.accessToken)
    );
    const invitedCode = String(req.get('X-Songless-Party') || '').toUpperCase();
    const invitedForParty = invited && match
      && invitedCode === String(decodeURIComponent(match[1])).toUpperCase();
    if (!paired && !invitedForParty && !accessRole && !authenticatedPlayer) {
      return res.status(403).json({ error: 'Invitation Songless invalide ou expirée.' });
    }
    if (req.path === '/api/party/create') {
      return res.status(403).json({ error: 'Commande réservée à l’ordinateur hôte.' });
    }
    if (req.path.endsWith('/command') && accessRole !== 'remote_admin') {
      return res.status(403).json({ error: 'Commande réservée à l’ordinateur hôte.' });
    }
    return next();
  }

  if (req.path === '/api/context') return next();
  if (req.path.startsWith('/api/')) {
    return res.status(403).json({ error: 'Cette fonction est réservée à l’ordinateur hôte.' });
  }

  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  res.status(403).json({
    error: 'Le téléphone est une télécommande de jeu : aucune modification n’est autorisée.',
  });
});

app.get(['/', '/index.html'], (req, res, next) => {
  if (!estLocal(req)) return res.sendFile(path.join(PUBLIC_DIR, 'controller.html'));
  next();
});

app.use(express.static(PUBLIC_DIR));

// Court silence utilisé par le bouton du tutoriel mobile pour autoriser le
// son. iOS et Android exigent une première lecture déclenchée par un geste.
app.get('/silence.wav', (req, res) => {
  const samples = 800;
  const dataSize = samples * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  res.type('audio/wav').set('Cache-Control', 'public, max-age=86400').send(wav);
});

/**
 * Route: contexte de la page.
 * Dit au navigateur s'il est sur la machine hôte ou sur un appareil du réseau,
 * pour qu'il masque de lui-même ce qu'il n'a pas le droit de faire plutôt que
 * de laisser le joueur buter sur un refus.
 */
app.get('/api/context', (req, res) => {
  const local = estLocal(req);
  const lanPaired = !estEntreeInternet(req) && req.get('X-Songless-Pair') === LAN_PAIR_TOKEN;
  const paired = local || lanPaired || invitationFromRequest(req);
  res.json({
    deviceLocal: estMachineLocale(req),
    mobileHost: MOBILE_HOST,
    lan: LAN,
    local,
    paired,
    canEditProfiles: local || lanPaired,
    canAdd: paired,
    controller: !local,
    readOnly: !local,
    url: LAN ? urlLan() : null,
    urls: LAN ? urlsLan() : [],
    publicUrl: PUBLIC_URL || null,
    port: PORT,
  });
});

/** Route: QR code de l'adresse à scanner avec le téléphone. */
app.get('/api/lan/qr.svg', async (req, res) => {
  const url = urlLan(true);
  if (!url) return res.status(404).json({ error: 'Aucune adresse réseau détectée sur cette machine.' });
  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, width: 220 });
    res.set('Content-Type', 'image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(svg);
  } catch (e) {
    res.status(500).json({ error: 'QR code impossible à produire.' });
  }
});

// ==========================================
// PROFILS PARTAGÉS ET SAUVEGARDES
// ==========================================

app.get('/api/player/state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(playerStore.publicState());
});

app.post('/api/player/profiles', (req, res) => {
  try {
    res.status(201).json(playerStore.upsertProfile(req.body || {}));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/controller/profiles', (req, res) => {
  const profiles = playerStore.publicState().profiles.map(profile => ({
    id: profile.id,
    nom: profile.nom,
    emoji: profile.emoji,
    multiplayer: profile.multiplayer,
  }));
  res.set('Cache-Control', 'no-store');
  res.json({ profiles });
});

app.post('/api/controller/profiles', (req, res) => {
  try {
    const profile = playerStore.createProfile(req.body || {});
    res.status(201).json({ id: profile.id, nom: profile.nom, emoji: profile.emoji });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/controller/profiles/:id', (req, res) => {
  try {
    const profile = playerStore.updateProfile(req.params.id, {
      nom: req.body && req.body.nom,
      emoji: req.body && req.body.emoji,
    });
    if (!profile) return res.status(404).json({ error: 'Profil introuvable.' });
    res.json({ id: profile.id, nom: profile.nom, emoji: profile.emoji, multiplayer: profile.multiplayer });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/player/profiles/:id', (req, res) => {
  try {
    const profile = playerStore.updateProfile(req.params.id, req.body || {});
    if (!profile) return res.status(404).json({ error: 'Profil introuvable.' });
    res.json(profile);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/player/profiles/:id', (req, res) => {
  if (!playerStore.deleteProfile(req.params.id)) {
    return res.status(404).json({ error: 'Profil introuvable.' });
  }
  res.json({ success: true });
});

app.put('/api/player/lists', (req, res) => {
  try {
    res.json(playerStore.replaceLists(req.body || {}));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/player/export', (req, res) => {
  const state = playerStore.publicState();
  res.set('Content-Disposition', 'attachment; filename="songless-sauvegarde.json"');
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(`${JSON.stringify(state, null, 2)}\n`);
});

app.post('/api/player/import', (req, res) => {
  try {
    playerStore.backup();
    res.json(playerStore.replaceAll(req.body || {}));
  } catch (error) {
    res.status(400).json({ error: `Sauvegarde invalide : ${error.message}` });
  }
});

// ==========================================
// PARTIES MULTIJOUEURS SUR LE RÉSEAU LOCAL
// ==========================================

function profileById(id) {
  return playerStore.publicState().profiles.find(p => p.id === String(id || '')) || null;
}

function partyInviteUrl(base, party) {
  if (!base) return null;
  const query = new URLSearchParams({ party: party.code });
  const fragment = new URLSearchParams({ invite: party.inviteToken });
  return `${base}/controller.html?${query}#${fragment}`;
}

function estLocal(req) {
  // Dans l'application Android, le serveur et la WebView vivent dans le même
  // exécutable : une requête de boucle locale est donc déjà une preuve d'hôte.
  // Cela évite qu'une rotation du cookie au redémarrage laisse l'interface
  // visible mais incapable de relire sa propre bibliothèque. Les appareils du
  // Wi-Fi restent distants et ne passent jamais estMachineLocale().
  return estMachineLocale(req) && (MOBILE_HOST || instanceAuth.isAuthorized(req));
}

function partyAccessUrl(base, party, issued) {
  if (!base) return null;
  const page = issued.role === 'tv' ? 'tv.html' : 'remote.html';
  const query = new URLSearchParams({ party: party.code });
  const fragment = new URLSearchParams({ access: issued.accessToken });
  return `${base}/${page}?${query}#${fragment}`;
}

function validPartyTrackIds(values) {
  if (!Array.isArray(values)) return [];
  const available = new Set(listAudioFiles());
  const valid = [];
  const seen = new Set();
  for (const value of values.slice(0, partySelection.MAX_PARTY_TRACK_IDS)) {
    const id = String(value || '');
    const resolved = resoudreMorceau(id);
    if (!resolved || !available.has(resolved.fileName) || seen.has(id)) continue;
    seen.add(id);
    valid.push(id);
  }
  return valid;
}

async function tracksFromIds(ids) {
  const metadata = store.load().tracks;
  const result = [];
  for (const trackId of ids) {
    const resolved = resoudreMorceau(trackId);
    if (!resolved) continue;
    result.push(await buildTrack(resolved.fileName, metadata[resolved.fileName]));
  }
  return result;
}

async function allBuiltTracks() {
  const metadata = store.load().tracks;
  const result = [];
  for (const fileName of listAudioFiles()) {
    result.push(await buildTrack(fileName, metadata[fileName]));
  }
  return result;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const handle = await fs.promises.open(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function partyTrackIdsAfterBlacklist(values, mode, settings = {}, selectionInput = null) {
  const validIds = validPartyTrackIds(values);
  const built = await tracksFromIds(validIds);
  const selection = partySelection.normalizeSelection(selectionInput);
  const selectionEligible = partySelection.filterTracks(built, selection)
    .filter(track => !Number(track.duration) || Number(track.duration) >= 5);
  const answer = String(settings.answer || 'titre');
  const theme = String(settings.theme || 'all');
  const allowed = new Set(blacklist.evaluate(
    selectionEligible.filter(track => {
      if (answer === 'annee' && !trackMetadata.isTrusted(track, 'year')) return false;
      if (theme.startsWith('decade:')) {
        if (!trackMetadata.isTrusted(track, 'year')) return false;
        const decade = Number.parseInt(theme.slice(7), 10);
        if (!Number.isFinite(decade)) return false;
        if (decade === 1970) return track.year <= 1979;
        return track.year >= decade && track.year <= decade + 9;
      }
      if (theme.startsWith('genre:')) {
        if (!trackMetadata.isTrusted(track, 'genre')) return false;
        return String(track.genre || '').toLowerCase() === theme.slice(6).toLowerCase();
      }
      return true;
    }),
    playerStore.blacklistRules(),
    mode
  ).allowed.map(track => track.id));
  const eligible = selectionEligible.filter(track => allowed.has(track.id));
  const balance = settings.sourceBalance;
  if (selection.genreDraws && selection.genreDraws.length) {
    const seed = String(settings.sourceSeed || 'songless');
    const excludedIds = Array.isArray(balance && balance.excludedIds)
      ? balance.excludedIds.slice(0, 500).map(String) : [];
    const selected = [];
    for (const [index, draw] of selection.genreDraws.entries()) {
      const group = eligible.filter(track => trackMetadata.isTrusted(track, 'genre')
        && String(track.genre || '').trim().localeCompare(
          draw.genre, 'fr-FR', { sensitivity: 'base' }
        ) === 0);
      if (balance && balance.enabled === true) {
        selected.push(...sourceBalance.select(group, draw.count, {
          seed: `${seed}|genre:${index}:${draw.genre}`,
          excludedIds,
        }).selected);
      } else {
        selected.push(...partySelection.drawTracks(
          group, draw.count, `${seed}|genre:${index}:${draw.genre}`
        ));
      }
    }
    return selected.map(track => track.id);
  }
  if (balance && balance.enabled === true) {
    return sourceBalance.select(eligible, selection.count || balance.count, {
      seed: settings.sourceSeed || 'songless',
      excludedIds: Array.isArray(balance.excludedIds) ? balance.excludedIds.slice(0,500).map(String) : [],
    }).selected.map(track => track.id);
  }
  const selected = partySelection.drawTracks(
    eligible, selection.count, settings.sourceSeed || 'songless'
  );
  return selected.map(track => track.id);
}

async function partyTrackData(trackId) {
  const resolved = resoudreMorceau(trackId);
  if (!resolved || !fs.existsSync(resolved.filePath)) {
    throw new Error('Le morceau de cette manche est introuvable.');
  }
  const track = await buildTrack(resolved.fileName, store.load().tracks[resolved.fileName]);
  return {
    track,
    answer: {
      mode: 'titre',
      title: track.title,
      originalTitle: track.originalTitle,
      artist: track.artist,
      year: track.year,
      aliases: track.aliases || [],
    },
  };
}

const partyEngine = partyEngineModule.create({
  command: partyStore.command,
  loadTrack: partyTrackData,
  buildIntruderChallenge: async currentParty => partyIntruder.generate(
      await tracksFromIds(currentParty.trackIds),
      {
        seed: currentParty.seed,
        round: currentParty.round + 1,
        totalRounds: currentParty.totalRounds || 10,
      }
    ),
  playerStore,
});

app.get('/api/party/modes', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ modes: modeRegistry.publicModes() });
});

app.get('/api/modes', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ modes: modeRegistry.publicCatalog() });
});

// ==========================================
// EXCLUSIONS TEMPORAIRES DE LA BIBLIOTHÈQUE
// ==========================================

app.get('/api/blacklist', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    rules: playerStore.blacklistRules(),
    targetTypes: blacklist.TARGET_TYPES,
    durationTypes: blacklist.DURATION_TYPES,
    modes: blacklist.MODE_IDS,
  });
});

// Aperçus de bibliothèque bornés, temporaires et consommables une seule fois.
const blacklistLibraryPreviews = new Map();
function blacklistPreviewInput(body) {
  const { previewToken, trackIds, ...input } = body || {};
  return input;
}
app.post('/api/blacklist/preview', async (req, res) => {
  try {
    const existing = playerStore.blacklistRules();
    let rules = existing;
    let libraryPreview = null;
    const tracks = await allBuiltTracks();
    if (req.body && req.body.rule) {
      const previous = existing.find(rule => rule.id === String(req.body.rule.id || '')) || null;
      const input = blacklistPreviewInput(req.body.rule);
      const candidate = blacklist.normalizeRule(input.targetType === 'library'
        ? { ...input, trackIds: tracks.map(track => track.id) } : input, previous);
      if (candidate.targetType === 'library') libraryPreview = { input, candidate };
      rules = existing.filter(rule => rule.id !== candidate.id).concat(candidate);
    }
    const mode = String(req.body && req.body.mode || 'solo_title');
    const result = blacklist.evaluate(tracks, rules, mode);
    let previewToken;
    if (libraryPreview) {
      for (const [token, item] of blacklistLibraryPreviews) {
        if (item.expiresAt <= Date.now()) blacklistLibraryPreviews.delete(token);
      }
      while (blacklistLibraryPreviews.size >= 20) {
        blacklistLibraryPreviews.delete(blacklistLibraryPreviews.keys().next().value);
      }
      previewToken = crypto.randomBytes(24).toString('base64url');
      blacklistLibraryPreviews.set(previewToken, {
        ...libraryPreview, expiresAt: Date.now() + 5 * 60_000,
      });
    }
    res.json({
      ...(previewToken ? { previewToken, snapshotCount: libraryPreview.candidate.trackIds.length } : {}),
      total: tracks.length,
      remaining: result.allowed.length,
      excluded: result.excluded.length,
      reasons: result.excluded.slice(0, 20).map(item => ({
        id: item.track.id,
        title: item.track.title,
        reasons: item.rules.map(rule => rule.reason || `${rule.targetType} : ${rule.targetValue}`),
      })),
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/blacklist', (req, res) => {
  try {
    let input = blacklistPreviewInput(req.body);
    if (input.targetType === 'library') {
      const token = String(req.body.previewToken || '');
      const preview = blacklistLibraryPreviews.get(token);
      if (!preview || preview.expiresAt <= Date.now()
        || JSON.stringify(input) !== JSON.stringify(preview.input)) {
        return res.status(400).json({ error: 'Prévisualise à nouveau la bibliothèque avant de l’écarter.' });
      }
      input = preview.candidate;
      blacklistLibraryPreviews.delete(token);
    }
    res.status(201).json(playerStore.createBlacklistRule(input));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/blacklist/:id', (req, res) => {
  try {
    const rule = playerStore.updateBlacklistRule(req.params.id, req.body || {});
    if (!rule) return res.status(404).json({ error: 'Exclusion introuvable.' });
    res.json(rule);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/blacklist/:id', (req, res) => {
  if (!playerStore.deleteBlacklistRule(req.params.id)) {
    return res.status(404).json({ error: 'Exclusion introuvable.' });
  }
  res.json({ success: true });
});

app.post('/api/blacklist/consume', (req, res) => {
  res.json({ rules: playerStore.consumeBlacklistParty(req.body && req.body.mode) });
});

app.post('/api/party/create', async (req, res) => {
  try {
    const hostProfile = req.body.profileId ? profileById(req.body.profileId) : {
      id: 'host_player',
      nom: 'Manaël',
      emoji: '🎧',
      multiplayer: {},
    };
    const rawSettings = req.body && req.body.settings && typeof req.body.settings === 'object'
      ? req.body.settings
      : {};
    const mergedSettings = {
      ...rawSettings,
      sourceSeed: String(req.body.seed || 'songless'),
      audioFx: rawSettings.audioFx || rawSettings.audiofx || rawSettings.audio_fx
        || rawSettings['audio-fx'] || (req.body && (req.body.audioFx || req.body.audiofx || req.body.audio_fx))
        || 'none',
    };
    const partyMode = modeRegistry.normalizeModeId(req.body.mode);
    const selectedPlaylist = mergedSettings.playlistId
      ? playerStore.playlistById(mergedSettings.playlistId) : null;
    if (selectedPlaylist && selectedPlaylist.collaborative && selectedPlaylist.status === 'draft') {
      const timerMinutes = Number(selectedPlaylist.settings && selectedPlaylist.settings.timerMinutes) || 0;
      playerStore.updatePlaylist(selectedPlaylist.id, {
        status: 'collecting',
        deadlineAt: timerMinutes ? new Date(Date.now() + timerMinutes * 60_000).toISOString() : null,
      });
      selectedPlaylist.status = 'collecting';
      selectedPlaylist.deadlineAt = timerMinutes
        ? new Date(Date.now() + timerMinutes * 60_000).toISOString() : null;
    }
    const requestedTrackIds = Array.isArray(req.body.trackIds) && req.body.trackIds.length
      ? req.body.trackIds : (selectedPlaylist ? selectedPlaylist.trackIds : req.body.trackIds);
    const filteredTrackIds = await partyTrackIdsAfterBlacklist(
      requestedTrackIds,
      partyMode,
      mergedSettings,
      req.body.selectionFilters
    );
    for (let index = filteredTrackIds.length - 1; index > 0; index--) {
      const other = crypto.randomInt(index + 1);
      [filteredTrackIds[index], filteredTrackIds[other]] = [filteredTrackIds[other], filteredTrackIds[index]];
    }
    if (Array.isArray(requestedTrackIds) && requestedTrackIds.length && filteredTrackIds.length === 0) {
      throw new Error('Aucune chanson exploitable dans cette sélection et ces réglages.');
    }
    const created = partyStore.create({
      mode: req.body.mode,
      totalRounds: req.body.totalRounds !== 'infinite' && filteredTrackIds.length
        ? Math.min(Number(req.body.totalRounds) || 10, filteredTrackIds.length) : req.body.totalRounds,
      seed: req.body.seed,
      settings: mergedSettings,
      trackIds: filteredTrackIds,
    });
    playerStore.consumeBlacklistParty(partyMode);
    const hostPlayer = partyStore.join(created.party.code, hostProfile).player;
    if (hostPlayer) hostPlayer.host = true;

    const demoBots = [];
    if (req.body.demo) {
      const botProfiles = [
        { id: 'bot_sarah', nom: 'Sarah', emoji: '⚡', persona: 'fast' },
        { id: 'bot_lucas', nom: 'Lucas', emoji: '🚀', persona: 'quick' },
        { id: 'bot_chloe', nom: 'Chloé', emoji: '🌸', persona: 'balanced' },
        { id: 'bot_thomas', nom: 'Thomas', emoji: '🛡️', persona: 'clutch' },
        { id: 'bot_alexandre', nom: 'Alexandre', emoji: '🎰', persona: 'guesser' },
      ];
      for (const bot of botProfiles) {
        const joined = partyStore.join(created.party.code, bot);
        if (joined) {
          demoBots.push({
            nom: bot.nom,
            emoji: bot.emoji,
            persona: bot.persona,
            playerToken: joined.player.token,
          });
        }
      }
    }

    res.status(201).json({
      code: created.party.code,
      trackIds: filteredTrackIds,
      hostToken: created.hostToken,
      playerToken: hostPlayer ? hostPlayer.token : null,
      demoBots,
      inviteUrls: {
        lan: partyInviteUrl(urlLan(), created.party),
        internet: partyInviteUrl(PUBLIC_URL, created.party),
      },
      state: partyStore.publicState(
        created.party,
        hostPlayer ? hostPlayer.token : null,
        created.hostToken
      ),
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/party/:code/access', (req, res) => {
  try {
    if (!estLocal(req)) {
      return res.status(403).json({ error: 'Appairage réservé à l’ordinateur hôte.' });
    }
    const party = partyStore.get(req.params.code);
    if (!party) return res.status(404).json({ error: 'Partie introuvable.' });
    const ttlMinutes = Math.min(720, Math.max(5, Number(req.body.ttlMinutes) || 120));
    const issued = partyStore.issueAccessToken(
      party,
      req.body.hostToken,
      req.body.role,
      ttlMinutes * 60 * 1000
    );
    res.status(201).json({
      id: issued.id,
      role: issued.role,
      expiresAt: issued.expiresAt,
      accessToken: issued.accessToken,
      urls: {
        lan: partyAccessUrl(urlLan(), party, issued),
        internet: partyAccessUrl(PUBLIC_URL, party, issued),
      },
    });
  } catch (error) {
    res.status(403).json({ error: error.message });
  }
});

app.delete('/api/party/:code/access/:id', (req, res) => {
  try {
    if (!estLocal(req)) {
      return res.status(403).json({ error: 'Révocation réservée à l’ordinateur hôte.' });
    }
    const party = partyStore.get(req.params.code);
    if (!party) return res.status(404).json({ error: 'Partie introuvable.' });
    partyStore.revokeAccessToken(party, req.body.hostToken, req.params.id);
    res.status(204).end();
  } catch (error) {
    res.status(403).json({ error: error.message });
  }
});

app.post('/api/party/:code/join', (req, res) => {
  try {
    let profile = profileById(req.body && req.body.profileId);
    if (!profile) return res.status(400).json({ error: 'Profil introuvable.' });
    const inviteToken = String(req.body && req.body.inviteToken || '');
    if (inviteToken && !partyStore.isInvited(req.params.code, inviteToken)) {
      return res.status(403).json({ error: 'Ce lien ne correspond pas à ce code de partie.' });
    }
    const joined = partyStore.join(req.params.code, profile);
    if (!joined) return res.status(404).json({ error: 'Code de partie introuvable.' });
    res.json({
      playerToken: joined.player.token,
      state: partyStore.publicState(joined.party, joined.player.token, null),
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/** QR code d'invitation d'un salon, visible uniquement par l'hote local. */
app.post('/api/party/:code/qr.svg', async (req, res) => {
  const party = partyStore.get(req.params.code);
  if (!party) return res.status(404).json({ error: 'Partie introuvable.' });

  const state = partyStore.publicState(party, null, req.body.hostToken);
  if (!estLocal(req) || !state.isHost) {
    return res.status(403).json({ error: 'QR code reserve a l\'ordinateur hote.' });
  }

  const kind = req.body.kind === 'internet' ? 'internet' : 'lan';
  const base = kind === 'internet' ? PUBLIC_URL : urlLan();
  const inviteUrl = partyInviteUrl(base, party);
  if (!inviteUrl) {
    return res.status(404).json({ error: 'Adresse d\'invitation indisponible.' });
  }

  try {
    const svg = await QRCode.toString(inviteUrl, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 240,
    });
    res.type('image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(svg);
  } catch (_) {
    res.status(500).json({ error: 'QR code impossible a produire.' });
  }
});

app.get('/api/party/:code', (req, res) => {
  const party = partyStore.get(req.params.code);
  if (!party) return res.status(404).json({ error: 'Partie introuvable.' });
  res.set('Cache-Control', 'no-store');
  res.json(partyStore.publicState(
    party,
    req.get('X-Songless-Player') || req.query.playerToken,
    req.get('X-Songless-Host') || req.query.hostToken,
    req.get('X-Songless-Access') || req.query.accessToken
  ));
});

/** QR d'un rôle temporaire, régénéré uniquement pour l'hôte local. */
app.post('/api/party/:code/access-qr.svg', async (req, res) => {
  const party = partyStore.get(req.params.code);
  if (!party || !estLocal(req)) {
    return res.status(403).json({ error: 'QR code réservé à l’hôte local.' });
  }
  const state = partyStore.publicState(party, null, req.body.hostToken);
  const role = partyStore.accessRole(party, req.body.accessToken);
  if (!state.isHost || !['tv', 'remote_admin'].includes(role) || role !== req.body.role) {
    return res.status(403).json({ error: 'Accès temporaire invalide ou expiré.' });
  }
  const base = PUBLIC_URL || urlLan();
  const accessUrl = partyAccessUrl(base, party, {
    role,
    accessToken: req.body.accessToken,
  });
  if (!accessUrl) return res.status(404).json({ error: 'Adresse réseau indisponible.' });
  try {
    const svg = await QRCode.toString(accessUrl, {
      type: 'svg', errorCorrectionLevel: 'M', margin: 2, width: 240,
    });
    res.type('image/svg+xml');
    res.set('Cache-Control', 'no-store');
    res.send(svg);
  } catch (_) {
    res.status(500).json({ error: 'QR code impossible à produire.' });
  }
});

app.get('/api/party/:code/audio', (req, res) => {
  try {
    const party = partyStore.get(req.params.code);
    const player = party && partyStore.findPlayer(party, req.get('X-Songless-Player'));
    const accessRole = party && partyStore.accessRole(party, req.get('X-Songless-Access'));
    const allowedPlayer = player && (party.mode !== 'auction'
      || party.auction && party.auction.activeProfileId === player.profileId);
    if (!party || (!allowedPlayer && accessRole !== 'tv' && accessRole !== 'remote_admin')) {
      return res.status(403).json({ error: 'Accès audio réservé aux joueurs de cette partie.' });
    }
    if (Number(req.query.round) !== party.round || !party.currentTrackId) {
      return res.status(409).json({ error: 'Cette manche n’est plus active.' });
    }
    const morceau = resoudreMorceau(party.currentTrackId);
    if (!morceau) return res.status(404).json({ error: 'Morceau introuvable.' });
    res.set('Cache-Control', 'private, no-store');
    streamAudio(req, res, morceau);
  } catch (error) {
    console.error('Erreur audio multijoueur:', error.message);
    res.status(500).json({ error: 'Impossible de transmettre le son de la manche.' });
  }
});

app.get('/api/party/:code/suggestions', (req, res) => {
  const party = partyStore.get(req.params.code);
  const player = party && partyStore.findPlayer(party, req.query.playerToken);
  if (!party || !player) {
    return res.status(403).json({ error: 'Suggestions réservées aux joueurs de cette partie.' });
  }
  if (party.status !== 'round') return res.json({ suggestions: [] });

  const results = partySuggestions.suggestions({
    query: req.query.q,
    answerMode: party.settings.answer,
    fileNames: listAudioFiles(),
    metadata: store.load().tracks,
    limit: 16,
  });
  res.set('Cache-Control', 'no-store');
  res.json({ suggestions: results });
});

app.post('/api/party/:code/command', async (req, res) => {
  try {
    const party = partyStore.get(req.params.code);
    if (!party) return res.status(404).json({ error: 'Partie introuvable.' });
    const accessRole = partyStore.accessRole(party, req.body.accessToken);
    const remoteAdmin = accessRole === 'remote_admin';
    if (remoteAdmin) {
      if (req.body.action === 'start-next-round') await partyEngine.startNextRound(party);
      else if (req.body.action === 'reveal') await partyEngine.revealCurrentRound(party, req.body.data);
      else if (req.body.action === 'finish' || req.body.action === 'lobby') {
        partyStore.command(party, party.hostToken, req.body.action, {});
      } else {
        throw new Error('Cette commande n’est pas autorisée sur la télécommande.');
      }
    } else if (req.body.action === 'start-next-round') {
      if (!partyStore.publicState(party, null, req.body.hostToken).isHost) {
        throw new Error('Commande réservée à l’hôte.');
      }
      await partyEngine.startNextRound(party);
    } else {
      partyStore.command(party, req.body.hostToken, req.body.action, req.body.data);
    }
    partyEngine.commitFinished(party);
    res.json(partyStore.publicState(
      party,
      req.body.playerToken,
      req.body.hostToken,
      req.body.accessToken
    ));
  } catch (error) {
    res.status(403).json({ error: error.message });
  }
});

app.get('/api/party-history', (req, res) => {
  if (!estLocal(req)) {
    return res.status(403).json({ error: 'Historique réservé au poste hôte.' });
  }
  res.set('Cache-Control', 'no-store');
  res.json({ history: playerStore.partyHistory() });
});

app.post('/api/party/:code/action', (req, res) => {
  try {
    const party = partyStore.get(req.params.code);
    if (!party) return res.status(404).json({ error: 'Partie introuvable.' });
    partyStore.playerAction(party, req.body.playerToken, req.body.action, req.body.data);
    res.json(partyStore.publicState(party, req.body.playerToken, req.body.hostToken));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/**
 * Traduit l'identifiant d'un morceau en chemin de fichier, sans jamais sortir
 * de `musiques/`.
 *
 * L'identifiant est le nom de fichier encodé en base64url — donc contrôlé par
 * le client, qui peut y glisser ce qu'il veut. Sans vérification, un id valant
 * `../package.json` faisait servir n'importe quel fichier de la machine par la
 * route audio, et surtout supprimer n'importe quel fichier par la route DELETE
 * (`fs.unlink`, sans corbeille). `path.join` ne protège de rien : il résout
 * les `..` sans broncher.
 *
 * On résout donc le chemin pour de bon et on exige qu'il reste sous MUSIC_DIR.
 *
 * @param {string} id  identifiant base64url reçu du client
 * @returns {{fileName: string, filePath: string} | null}  null si hors dossier
 */
function resoudreMorceau(id) {
  let fileName;
  try {
    fileName = Buffer.from(String(id || ''), 'base64url').toString('utf-8');
  } catch (_) {
    return null;
  }
  if (!fileName || fileName.includes('\0')) return null;

  const racine = path.resolve(MUSIC_DIR);
  const filePath = path.resolve(racine, fileName);

  // Le séparateur final évite qu'un dossier voisin nommé « musiques-old »
  // passe le test par simple préfixe de chaîne.
  if (filePath !== racine && !filePath.startsWith(racine + path.sep)) return null;

  return { fileName, filePath };
}

// Helper: parse le nom de fichier en cas de métadonnées manquantes
function parseFilename(fileName) {
  const ext = path.extname(fileName);
  const nameWithoutExt = path.basename(fileName, ext);
  
  // Modèle classique: "Artiste - Titre"
  const parts = nameWithoutExt.split(' - ');
  if (parts.length >= 2) {
    const artist = parts[0].trim();
    const title = parts.slice(1).join(' - ').trim();
    return { artist, title };
  }
  
  return { artist: 'Artiste Inconnu', title: nameWithoutExt.trim() };
}

// Cache mémoire des tags lus sur disque, pour les fichiers pas encore enrichis.
// Clé : "nom|mtime|taille" — un fichier remplacé est donc relu automatiquement.
const tagCache = new Map();

async function readTags(fileName) {
  const filePath = path.join(MUSIC_DIR, fileName);
  let key;
  try {
    const stat = await fs.promises.stat(filePath);
    key = `${fileName}|${stat.mtimeMs}|${stat.size}`;
  } catch (_) {
    return { title: '', artist: '', duration: 0, hasCover: false };
  }
  if (tagCache.has(key)) return tagCache.get(key);

  const info = { title: '', artist: '', duration: 0, hasCover: false,
    importSource: audioProvenance.sourceFromFile(filePath) };
  try {
    const meta = await musicMetadata.parseFile(filePath, { duration: true });
    info.title = meta.common.title || '';
    info.artist = meta.common.artist || '';
    info.duration = meta.format.duration || 0;
    info.hasCover = !!(meta.common.picture && meta.common.picture.length > 0);
  } catch (err) {
    console.warn(`Métadonnées illisibles pour ${fileName} : ${err.message}`);
  }
  tagCache.set(key, info);
  return info;
}

function listAudioFiles() {
  const audioExtensions = ['.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.aac', '.flac', '.opus'];
  return fs.readdirSync(MUSIC_DIR)
    .filter(file => audioExtensions.includes(path.extname(file).toLowerCase()));
}

/**
 * Construit la fiche d'un morceau : metadata.json d'abord (titres lisibles,
 * genres, alias produits par tools/enrich.js), tags du fichier en secours.
 */
async function buildTrack(fileName, meta) {
  const id = Buffer.from(fileName).toString('base64url');
  const classification = trackMetadata.readClassification(meta);
  const tags = (!meta || !meta.importSource || !meta.title)
    ? await readTags(fileName) : null;
  const importSource = meta && meta.importSource
    ? sourceBalance.sourceOf(meta)
    : tags && tags.importSource || sourceBalance.sourceOf(meta);

  if (meta && meta.title) {
    const track = {
      id,
      fileName,
      importSource,
      videoId: meta.videoId || null,
      title: meta.title,
      translatedTitle: meta.translatedTitle || '',
      originalTitle: meta.originalTitle || '',
      artist: meta.artist || '',
      artistSource: meta.artistSource || 'unknown',
      artistConfidence: meta.artistConfidence || 'unknown',
      artistReviewReason: meta.artistReviewReason || null,
      unofficialVariant: automaticMetadata.estVersionNonOfficielle(meta, fileName),
      musicbrainzRecordingId: meta.musicbrainzRecordingId || null,
      metadataMatch: meta.metadataMatch || null,
      album: meta.album || null,
      albumSource: meta.albumSource || 'unknown',
      albumConfidence: meta.albumConfidence || 'unknown',
      genre: meta.genre || 'Autre',
      duration: meta.duration || 0,
      ...classification,
      aliases: meta.aliases || [],
      hasCover: !!meta.hasCover,
      needsReview: !!meta.needsReview,
      easterEgg: meta.easterEgg || null,
      enriched: true,
    };
    return {...track, classificationReview: trackMetadata.reviewStatus(track)};
  }

  // Pas encore enrichi : on fait au mieux avec les tags et le nom de fichier.
  const fallbackTags = tags || await readTags(fileName);
  const fromName = T.fromFilename(fileName);
  const title = T.cleanTitle(fallbackTags.title) || fromName.title || fileName;
  const artist = T.cleanTitle(fallbackTags.artist) || fromName.artist || 'Artiste inconnu';

  const track = {
    id,
    fileName,
    importSource,
    videoId: meta?.videoId || null,
    title,
    translatedTitle: meta?.translatedTitle || '',
    originalTitle: '',
    artist,
    artistSource: 'unknown',
    artistConfidence: 'unknown',
    artistReviewReason: null,
    unofficialVariant: automaticMetadata.estVersionNonOfficielle({ ...meta, title }, fileName),
    musicbrainzRecordingId: meta?.musicbrainzRecordingId || null,
    metadataMatch: meta?.metadataMatch || null,
    album: meta?.album || null,
    albumSource: meta?.albumSource || 'unknown',
    albumConfidence: meta?.albumConfidence || 'unknown',
    genre: 'Autre',
    duration: fallbackTags.duration,
    ...classification,
    aliases: T.buildAliases(title, `${artist} ${title}`),
    hasCover: fallbackTags.hasCover,
    needsReview: T.detectScript(title) !== 'latin',
    easterEgg: null,
    enriched: false,
  };
  return {...track, classificationReview: trackMetadata.reviewStatus(track)};
}

// Route: Lister les musiques
app.post('/api/library/open-folder', (req, res) => {
  if (process.platform !== 'win32' || MOBILE_HOST) {
    return res.status(501).json({ error: 'Cette action est disponible sur l’application Windows.' });
  }
  if (req.songlessRemote) {
    return res.status(403).json({ error: 'Action réservée à l’ordinateur hôte.' });
  }
  execFile('explorer.exe', [MUSIC_DIR], { windowsHide: true }, error => {
    if (error) return res.status(500).json({ error: 'Impossible d’ouvrir le dossier musical.' });
    res.json({ ok: true });
  });
});

app.get('/api/tracks', async (req, res) => {
  try {
    const audioFiles = listAudioFiles();
    const metaTracks = store.load().tracks;

    const tracks = [];
    for (const file of audioFiles) {
      tracks.push(await buildTrack(file, metaTracks[file]));
    }

    res.json(tracks);
  } catch (error) {
    console.error('Erreur listing tracks:', error);
    res.status(500).json({ error: 'Impossible de lister les fichiers audio' });
  }
});

// Route: Genres présents dans la bibliothèque, avec le nombre de morceaux
app.get('/api/genres', (req, res) => {
  try {
    const audioFiles = new Set(listAudioFiles());
    const metaTracks = store.load().tracks;

    const counts = new Map();
    for (const file of audioFiles) {
      const genre = (metaTracks[file] && metaTracks[file].genre) || 'Autre';
      counts.set(genre, (counts.get(genre) || 0) + 1);
    }

    // Ordre canonique d'abord, puis les genres personnalisés, "Autre" en dernier.
    const known = T.GENRES.filter(g => counts.has(g) && g !== 'Autre');
    const custom = [...counts.keys()]
      .filter(g => !T.GENRES.includes(g))
      .sort((a, b) => a.localeCompare(b, 'fr'));
    const ordered = [...known, ...custom, ...(counts.has('Autre') ? ['Autre'] : [])];

    res.json({
      total: audioFiles.size,
      genres: ordered.map(name => ({ name, count: counts.get(name) })),
      all: T.GENRES,          // liste canonique, pour les menus déroulants
    });
  } catch (error) {
    console.error('Erreur listing genres:', error);
    res.status(500).json({ error: 'Impossible de lister les genres' });
  }
});

function streamAudio(req, res, morceau) {
  const { fileName, filePath } = morceau;
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Fichier introuvable' });
  }

  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const range = req.headers.range;
  const mimeTypes = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
    '.mp4': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.opus': 'audio/opus',
  };
  const contentType = mimeTypes[path.extname(fileName).toLowerCase()] || 'audio/mpeg';

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    if (!Number.isFinite(start) || start < 0 || end < start || end >= fileSize) {
      res.set('Content-Range', `bytes */${fileSize}`);
      return res.sendStatus(416);
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': (end - start) + 1,
      'Content-Type': contentType,
    });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  res.writeHead(200, {
    'Accept-Ranges': 'bytes',
    'Content-Length': fileSize,
    'Content-Type': contentType,
  });
  fs.createReadStream(filePath).pipe(res);
}

// Route: Stream audio local du PC
app.get('/api/tracks/:id/audio', (req, res) => {
  try {
    const morceau = resoudreMorceau(req.params.id);
    if (!morceau) return res.status(400).json({ error: 'Identifiant invalide' });
    streamAudio(req, res, morceau);
  } catch (error) {
    console.error('Erreur streaming audio:', error);
    res.status(500).json({ error: 'Erreur lors de la lecture du fichier audio' });
  }
});

// Route: Récupérer la pochette
function envoyerPochetteParDefaut(res) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
    <rect width="160" height="160" rx="18" fill="#201a35"/>
    <circle cx="62" cy="112" r="22" fill="#a78bfa"/>
    <path d="M78 112V45l49-10v58" fill="none" stroke="#a78bfa" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="112" cy="94" r="22" fill="#a78bfa"/>
  </svg>`;
  res.type('image/svg+xml').set('Cache-Control', 'private, max-age=300').send(svg);
}

app.get('/api/tracks/:id/cover', async (req, res) => {
  try {
    const morceau = resoudreMorceau(req.params.id);
    if (!morceau) return res.status(400).json({ error: 'Identifiant invalide' });
    const { filePath } = morceau;

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Fichier introuvable' });
    }

    const metadata = await musicMetadata.parseFile(filePath);
    if (metadata.common.picture && metadata.common.picture.length > 0) {
      const picture = metadata.common.picture[0];
      res.set('Content-Type', picture.format);
      return res.send(picture.data);
    } else {
      return envoyerPochetteParDefaut(res);
    }
  } catch (error) {
    // Certains fichiers audio lisibles contiennent néanmoins des métadonnées
    // de pochette incomplètes. Cela ne doit ni polluer la console ni casser la
    // bibliothèque : le jeu affiche simplement sa pochette neutre.
    envoyerPochetteParDefaut(res);
  }
});

/**
 * Route: Upload d'un fichier audio ou d'une archive .zip.
 *
 * Dans les deux cas, ce qui entre est trié comme le reste de la bibliothèque
 * (titre lisible, genre, alias). Les doublons probables sont signalés mais
 * conservés ; parodies, remix et autres variantes ne sont jamais supprimés.
 */
app.get('/api/import-progress', (req, res) => {
  if (!estMachineLocale(req)) {
    return res.status(403).json({ error: 'Progression réservée au PC hôte.' });
  }
  const id = req.get('X-Songless-Import-Id');
  const progress = importProgress.get(id);
  if (!progress) return res.status(404).json({ error: 'Importation en attente.' });
  res.set('Cache-Control', 'no-store');
  res.json(progress);
});

app.post('/api/upload', (req, res) => {
  const selectedUpload = req.songlessRemote ? remoteUpload : upload;
  selectedUpload.single('audio')(req, res, async (err) => {
    if (err) {
      console.error('Erreur upload:', err);
      // Multer renvoie « File too large » en anglais : on explique quoi faire.
      const message = err.code === 'LIMIT_FILE_SIZE'
        ? (req.songlessRemote
          ? 'Fichier trop volumineux depuis un téléphone (plafond 200 Mo).'
          : `Archive trop volumineuse (plafond ${Math.round(TAILLE_MAX / 1073741824)} Go). `
            + 'Importe-la sans passer par le navigateur : node tools/import.js "chemin du .zip ou du dossier"')
        : err.message;
      return res.status(400).json({ error: message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Aucun fichier reçu ou format incorrect' });
    }

    const nom = req.file.filename;
    const archive = estArchive(nom);
    const progressId = req.get('X-Songless-Import-Id');
    const reportProgress = values => importProgress.update(progressId, values);

    try {
      const ownerSource = importOrigin(req);
      const skipAntivirus = req.body && req.body.skipAntivirus === 'true';
      reportProgress({
        phase: 'security', current: 0, total: 0,
        label: 'Analyse de sécurité en cours',
      });
      if (skipAntivirus && (!estLocal(req) || req.songlessRemote)) {
        throw new Error('Le mode sans analyse est réservé à un import local sur le PC hôte.');
      }
      const scanResult = skipAntivirus
        ? { clean: false, engine: 'Analyse Songless ignorée à la demande de l’hôte' }
        : await antivirus.scan(req.file.path);
      let rapport;
      if (archive) {
        rapport = await importer.importerArchive(req.file.path, {
          onProgress: reportProgress,
        });
      } else {
        reportProgress({ phase: 'install', current: 0, total: 1, label: 'Installation du fichier audio' });
        const installation = importer.installer([req.file.path], { deplacer: true });
        rapport = await importer.trier(installation.ecrits, {
          nomsOrigine: installation.nomsOrigine,
          onProgress: reportProgress,
        });
      }

      const importedPlaylist=await profileImport.tagImportedFiles(
        rapport,
        ownerSource,
        archive ? 'ZIP importé' : '',
        { onProgress: reportProgress },
      );

      // L'archive n'a plus d'utilité une fois son contenu extrait.
      if (archive) {
        try { fs.unlinkSync(req.file.path); } catch (_) { /* déjà parti */ }
      }

      reportProgress({
        phase: 'complete', current: 1, total: 1,
        label: 'Import terminé', done: true,
      });

      res.json({
        success: true,
        playlist: importedPlaylist,
        playlistWarning: rapport.playlistWarning || '',
        profileFolderWarnings: rapport.profileFolderWarnings || 0,
        antivirus: scanResult.clean
          ? `${scanResult.engine} : fichier sain` : scanResult.engine,
        archive,
        file: nom,
        ajoutes: rapport.ajoutes.map(item => ({
          ...item,
          id: item.fichier ? Buffer.from(item.fichier).toString('base64url') : null,
        })),
        doublons: rapport.doublons,
        erreurs: rapport.erreurs,
        aRevoir: rapport.aRevoir,
      });
    } catch (e) {
      reportProgress({ phase: 'error', label: e.message, done: true });
      console.error('Erreur import:', e);
      // Un fichier qu'on n'a pas su traiter ne doit pas rester dans musiques/
      try { fs.unlinkSync(req.file.path); } catch (_) { /* déjà parti */ }
      res.status(400).json({ error: e.message });
    }
  });
});

/**
 * Importe en une passe un dossier choisi avec le sélecteur natif Android.
 * Le module natif ne touche jamais directement à la bibliothèque : il copie
 * d’abord dans un lot privé, que ClamAV contrôle intégralement avant tout tri.
 */
app.post('/api/android/import-folder', async (req, res) => {
  if (!MOBILE_HOST || !estLocal(req)) {
    return res.status(403).json({error: 'Import de dossier réservé à l’application Android hôte.'});
  }
  const batchId = String(req.body && req.body.batchId || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(batchId)) {
    return res.status(400).json({error: 'Lot Android invalide.'});
  }
  const batch = path.resolve(ANDROID_INBOX, batchId);
  if (path.dirname(batch) !== ANDROID_INBOX || !fs.existsSync(batch)) {
    return res.status(404).json({error: 'Lot Android introuvable ou déjà traité.'});
  }

  try {
    const ownerSource = importOrigin(req);
    const files = fs.readdirSync(batch)
      .filter(name => importer.AUDIO_EXT.includes(path.extname(name).toLowerCase()))
      .map(name => path.join(batch, name));
    if (files.length === 0) throw new Error('Ce dossier ne contient aucun fichier audio compatible.');
    if (files.length > 5000) throw new Error('Ce dossier dépasse la limite de 5000 musiques.');

    const scanResult = await antivirus.scan(batch, {timeout: 60 * 60 * 1000});
    const installation = importer.installer(files, {deplacer: true});
    if (installation.ecrits.length !== files.length) {
      for (const installed of installation.ecrits) {
        try { fs.unlinkSync(path.join(importer.MUSIC_DIR, installed)); } catch (_) { /* absent */ }
      }
      throw new Error('Certains morceaux n’ont pas pu être installés : import arrêté.');
    }
    const rapport = await importer.trier(installation.ecrits, {
      nomsOrigine: installation.nomsOrigine,
    });
    const importedPlaylist=await profileImport.tagImportedFiles(rapport, ownerSource, 'Dossier importé');
    res.json({
      success: true,
      playlist: importedPlaylist,
      playlistWarning: rapport.playlistWarning || '',
      profileFolderWarnings: rapport.profileFolderWarnings || 0,
      antivirus: `${scanResult.engine} : dossier sain`,
      ajoutes: rapport.ajoutes,
      doublons: rapport.doublons,
      erreurs: rapport.erreurs,
      aRevoir: rapport.aRevoir,
      genresIncomplets: rapport.genresIncomplets,
    });
  } catch (error) {
    console.error('Erreur import dossier Android:', error.message);
    res.status(400).json({error: error.message});
  } finally {
    try { fs.rmSync(batch, {recursive: true, force: true}); } catch (_) { /* lot déjà vidé */ }
  }
});

// Route: Supprimer une musique
app.delete('/api/tracks/:id', async (req, res) => {
  try {
    const morceau = resoudreMorceau(req.params.id);
    if (!morceau) return res.status(400).json({ error: 'Identifiant invalide' });
    const { fileName, filePath } = morceau;

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Fichier introuvable' });
    }

    await fs.promises.unlink(filePath);
    store.remove(fileName);          // pas de métadonnées orphelines
    res.json({ success: true, message: 'Musique supprimée avec succès' });
  } catch (error) {
    console.error('Erreur suppression:', error);
    res.status(500).json({ error: 'Impossible de supprimer la musique' });
  }
});

// ==========================================
// MÉTADONNÉES (titre affiché, genre, alias)
// ==========================================

const bulkMetadataPreviews = new Map();
const BULK_PREVIEW_TTL = 10 * 60 * 1000;

function purgeBulkMetadataPreviews() {
  const now = Date.now();
  for (const [token, preview] of bulkMetadataPreviews) {
    if (preview.expiresAt <= now) bulkMetadataPreviews.delete(token);
  }
}

app.post('/api/tracks/meta-preview', (req, res) => {
  try {
    purgeBulkMetadataPreviews();
    const ids = [...new Set(Array.isArray(req.body && req.body.ids) ? req.body.ids : [])];
    if (!ids.length || ids.length > 500 || ids.some(id => typeof id !== 'string')) {
      return res.status(400).json({ error: 'Sélection invalide (1 à 500 morceaux).' });
    }
    const requestedGenre = String(req.body.genre || '').trim();
    const genre = T.resolveGenre(requestedGenre);
    if (!genre) return res.status(400).json({ error: 'Choisissez un genre canonique valide.' });
    const classification = trackMetadata.classificationPatch({
      genreDetail: req.body.genreDetail,
      genreSource: 'manual',
      genreConfidence: 'high',
    });
    const files = ids.map((id) => {
      const track = resoudreMorceau(id);
      if (!track || !fs.existsSync(track.filePath)) throw new Error('Sélection périmée ou morceau absent.');
      const current = store.get(track.fileName) || {};
      return {
        id,
        fileName: track.fileName,
        title: current.title || T.fromFilename(track.fileName).title || track.fileName,
        currentGenre: current.genre || 'Autre',
        currentGenreDetail: current.genreDetail || '',
      };
    });
    const token = crypto.randomBytes(24).toString('base64url');
    const patch = { genre, ...classification };
    bulkMetadataPreviews.set(token, {
      expiresAt: Date.now() + BULK_PREVIEW_TTL,
      files: files.map(file => file.fileName),
      patch,
    });
    return res.json({
      token,
      expiresInSeconds: BULK_PREVIEW_TTL / 1000,
      patch,
      items: files.map(({ fileName, ...item }) => item),
    });
  } catch (error) {
    return res.status(400).json({ error: error.message || 'Impossible de préparer cet aperçu.' });
  }
});

app.post('/api/tracks/meta-apply', (req, res) => {
  purgeBulkMetadataPreviews();
  const token = String(req.body && req.body.token || '');
  const preview = bulkMetadataPreviews.get(token);
  if (!preview) return res.status(400).json({ error: 'Aperçu absent ou expiré : recommencez la prévisualisation.' });

  try {
    const entries = {};
    for (const fileName of preview.files) {
      const filePath = path.join(MUSIC_DIR, fileName);
      if (!fs.existsSync(filePath)) throw new Error('La bibliothèque a changé : aucun changement appliqué.');
      entries[fileName] = preview.patch;
    }
    store.setMany(entries);
    bulkMetadataPreviews.delete(token);
    return res.json({ success: true, updated: Object.keys(entries).length });
  } catch (error) {
    return res.status(409).json({ error: error.message || 'Impossible d’appliquer cet aperçu.' });
  }
});

// Route: Corriger la fiche d'un morceau
app.patch('/api/tracks/:id/meta', (req, res) => {
  try {
    const morceau = resoudreMorceau(req.params.id);
    if (!morceau) return res.status(400).json({ error: 'Identifiant invalide' });
    const { fileName, filePath } = morceau;

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Fichier introuvable' });
    }

    const current = store.get(fileName) || {};
    const body = req.body || {};
    const { title, artist, genre, aliases } = body;
    const patch = trackMetadata.classificationPatch(body);
    const titleEdited = typeof title === 'string' && !!title.trim();
    const artistEdited = typeof artist === 'string';
    const titleChanged = titleEdited
      && T.norm(title.trim()) !== T.norm(current.title || '');
    const artistChanged = artistEdited
      && T.norm(artist.trim()) !== T.norm(current.artist || '');
    const identityChanged = titleChanged || artistChanged;
    const identityEdited = (typeof title === 'string' && !!title.trim())
      || typeof artist === 'string'
      || (typeof genre === 'string' && !!genre.trim())
      || Array.isArray(aliases);

    if (Object.hasOwn(body, 'musicbrainzRecordingId')) {
      const recordingId = String(body.musicbrainzRecordingId || '').trim().toLowerCase();
      if (recordingId
        && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(recordingId)) {
        return res.status(400).json({ error: 'Identifiant MusicBrainz invalide' });
      }
      patch.musicbrainzRecordingId = recordingId || null;
      patch.metadataMatch = recordingId ? 'musicbrainz' : 'manual';
    } else if (identityChanged) {
      patch.musicbrainzRecordingId = null;
      patch.metadataMatch = 'manual';
    }

    if (Object.hasOwn(body, 'album')) {
      patch.album = String(body.album || '').trim().slice(0, 160) || null;
      patch.albumSource = patch.album
        ? String(body.albumSource || 'manual').trim().slice(0, 32)
        : 'unknown';
      patch.albumConfidence = patch.album
        ? String(body.albumConfidence || 'high').trim().slice(0, 16)
        : 'unknown';
    } else if (identityChanged && current.albumSource !== 'manual') {
      patch.album = null;
      patch.albumSource = 'unknown';
      patch.albumConfidence = 'unknown';
    }

    if (identityEdited) {
      patch.reviewed = true;
      patch.needsReview = false;
    }

    if (typeof title === 'string' && title.trim()) {
      const clean = title.trim();
      // L'ancien titre devient le titre d'origine s'il n'y en avait pas.
      if (!current.originalTitle && current.title && T.norm(current.title) !== T.norm(clean)) {
        patch.originalTitle = current.title;
      }
      patch.title = clean;
    }
    if (Object.hasOwn(body, 'translatedTitle')) {
      patch.translatedTitle = String(body.translatedTitle || '').trim().slice(0, 240);
    }
    if (typeof artist === 'string') {
      patch.artist = artist.trim();
      patch.artistSource = patch.artist ? 'manual' : 'unknown';
      patch.artistConfidence = patch.artist ? 'high' : 'unknown';
      patch.artistReviewReason = null;
    }
    if (typeof genre === 'string' && genre.trim()) {
      const resolved = T.resolveGenre(genre) || genre.trim();
      patch.genre = resolved;
    }

    if (identityEdited) {
      patch.aliases = T.buildAliases(
        patch.title || current.title,
        patch.originalTitle || current.originalTitle,
        current.aliases || [],
        Array.isArray(aliases) ? aliases : [],
      );
    }

    if (Object.hasOwn(body, 'easterEgg')) {
      const easterEggId = String(body.easterEgg || '').trim().toLowerCase();
      if (easterEggId && !partyEasterEggs.CATALOG[easterEggId]) {
        return res.status(400).json({ error: 'Easter egg inconnu' });
      }
      patch.easterEgg = easterEggId || null;
    }

    store.set(fileName, patch);
    res.json({ success: true, track: store.get(fileName) });
  } catch (error) {
    console.error('Erreur mise à jour métadonnées:', error);
    res.status(500).json({ error: 'Impossible de mettre à jour la fiche' });
  }
});

// ==========================================
// TÉLÉCHARGEMENT AUTOMATIQUE
// ==========================================

/**
 * Ouvre un flux d'événements (Server-Sent Events) et renvoie de quoi y écrire.
 * Les traitements longs — téléchargement, import d'une playlist, diagnostic —
 * ont tous besoin de rendre compte pendant qu'ils travaillent.
 */
function ouvrirFlux(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  return (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

// Route: État des outils externes (yt-dlp / ffmpeg)
app.get('/api/download/status', (req, res) => {
  res.json({ ...downloader.checkTools(), mobileHost: MOBILE_HOST });
});

app.get('/api/antivirus/status', (req, res) => {
  if (!estLocal(req)) return res.status(403).json({ error: 'Diagnostic réservé à l’hôte local.' });
  res.json({...antivirus.status(), mobileHost: MOBILE_HOST});
});

app.post('/api/antivirus/update', async (req, res) => {
  if (!estLocal(req)) return res.status(403).json({ error: 'Mise à jour réservée à l’hôte local.' });
  if (!MOBILE_HOST) return res.status(400).json({ error: 'Mise à jour intégrée réservée à Android.' });
  try {
    const result = await clamavDatabase.update();
    if (!result.status.ready) throw new Error('Les bases antivirus restent incomplètes.');

    fs.mkdirSync(UPLOAD_TMP, {recursive: true});
    const probe = path.join(UPLOAD_TMP, `clamav-probe-${crypto.randomBytes(8).toString('hex')}.txt`);
    try {
      fs.writeFileSync(probe, 'Songless antivirus verification file.\n', {flag: 'wx'});
      await antivirus.scan(probe, {timeout: 15 * 60 * 1000});
    } finally {
      try { fs.unlinkSync(probe); } catch (_) { /* déjà absent */ }
    }
    res.json({success: true, updated: result.updated, antivirus: antivirus.status()});
  } catch (error) {
    console.error('Erreur mise à jour antivirus:', error.message);
    res.status(500).json({error: error.message});
  }
});

app.post('/api/preflight', async (req, res) => {
  if (!estLocal(req)) {
    return res.status(403).json({ error: 'Diagnostic réservé à l’ordinateur hôte.' });
  }
  try {
    const tracks = store.load(true).tracks;
    const dependencyCheck = preflight.checkDependencies(
      __dirname,
      require('./package.json').dependencies
    );
    const report = await preflight.run({
      root: __dirname, musicDir: MUSIC_DIR, tracks,
      port: Number(PORT), publicPort: PUBLIC_PORT,
      internetMode: INTERNET, publicUrl: PUBLIC_URL,
      dependenciesOk: dependencyCheck.ok,
      missingDependencies: dependencyCheck.missing,
      mobileHost: MOBILE_HOST,
      antivirus: antivirus.status(),
      tools: downloader.checkTools(), partyStore, qrCode: QRCode,
    });
    res.set('Cache-Control', 'no-store');
    res.json(report);
  } catch (error) {
    res.status(500).json({ error: `Diagnostic impossible : ${error.message}` });
  }
});

// Une compilation proposée depuis un téléphone reste raisonnable jusqu'à
// 30 titres. Au-delà, l'ordinateur hôte choisit s'il souhaite importer le
// reste. Les demandes ne sont jamais persistées et expirent après deux
// minutes : aucun lien, titre ou choix ne finit dans les données de profil.
const PHONE_COMPILATION_FREE_LIMIT = 30;
const COMPILATION_HARD_LIMIT = 100;
const DOWNLOAD_APPROVAL_TTL = 2 * 60_000;
const downloadApprovals = new Map();

function requestDownloadApproval(media) {
  const id = crypto.randomBytes(18).toString('base64url');
  let finish;
  const promise = new Promise((resolve) => { finish = resolve; });
  const approval = {
    id,
    title: String(media.title || 'Compilation').slice(0, 180),
    count: Math.min(Number(media.chapterCount) || media.entries.length, COMPILATION_HARD_LIMIT),
    sourceCount: Number(media.chapterCount) || media.entries.length,
    createdAt: Date.now(),
    finish,
  };
  approval.timer = setTimeout(() => {
    if (!downloadApprovals.delete(id)) return;
    finish(false);
  }, DOWNLOAD_APPROVAL_TTL);
  downloadApprovals.set(id, approval);
  return { id, promise };
}

app.get('/api/download/approvals', (req, res) => {
  const now = Date.now();
  const pending = [];
  for (const approval of downloadApprovals.values()) {
    if (approval.createdAt + DOWNLOAD_APPROVAL_TTL <= now) continue;
    pending.push({
      id: approval.id,
      title: approval.title,
      count: approval.count,
      sourceCount: approval.sourceCount,
      expiresAt: approval.createdAt + DOWNLOAD_APPROVAL_TTL,
    });
  }
  res.json({ pending });
});

app.post('/api/download/approvals/:id', (req, res) => {
  const approval = downloadApprovals.get(req.params.id);
  if (!approval) {
    return res.status(404).json({ error: 'Cette demande a expiré ou a déjà été traitée.' });
  }
  const accepted = req.body && req.body.accepted === true;
  downloadApprovals.delete(req.params.id);
  clearTimeout(approval.timer);
  approval.finish(accepted);
  res.json({ ok: true, accepted });
});

/**
 * Route: Télécharger un titre et l'ajouter à la bibliothèque.
 * Réponse en flux (Server-Sent Events) pour suivre la progression en direct.
 */
require('./lib/source-routes')(app, {store, playerStore, downloader, allBuiltTracks,
  validPartyTrackIds, resoudreMorceau, ouvrirFlux});
registerPlaylistRoutes(app, {
  playerStore,
  partyStore,
  allBuiltTracks,
  validPartyTrackIds,
  qrCode: QRCode,
  isHostRequest: estLocal,
});

function importOrigin(req) {
  const profileId = String(req.body && req.body.sourceProfileId || '').trim();
  if (!profileId) throw new Error('Choisis le profil Songless propriétaire avant l’import.');
  const profile = playerStore.publicState().profiles.find(item => item.id === profileId);
  if (!profile) throw new Error('Le profil propriétaire choisi n’existe plus. Choisis à nouveau la personne.');
  return {id: `profile:${profile.id}`, label: profile.nom, kind: 'profile', profileId: profile.id};
}
app.post('/api/download', async (req, res) => {
  const { query, genre, artist, force } = req.body || {};

  if (!query || !String(query).trim()) {
    return res.status(400).json({ error: 'Indiquez un titre de musique ou une URL.' });
  }

  if (req.songlessRemote) {
    const value = String(query).trim();
    try {
      const candidate = new URL(value);
      const host = candidate.hostname.toLowerCase().replace(/^www\./, '');
      const allowed = candidate.protocol === 'https:'
        && ['youtube.com', 'youtu.be', 'music.youtube.com'].includes(host);
      if (!allowed) {
        return res.status(400).json({ error: 'À distance, seules les URL HTTPS YouTube sont acceptées.' });
      }
    } catch (_) {
      // Ce n'est pas une URL : yt-dlp effectuera une recherche par titre/artiste.
    }
  }

  const tools = downloader.checkTools();
  if (!tools.ok) {
    return res.status(503).json({ error: `Outil manquant : ${tools.missing.join(', ')}` });
  }

  const send = ouvrirFlux(res);

  try {
    const ownerSource = importOrigin(req);
    const value = String(query).trim();
    const isUrl = /^https?:\/\//i.test(value);
    const chapterLimit = COMPILATION_HARD_LIMIT;
    const media = isUrl ? await downloader.inspectMediaUrl(value, {
      limite: chapterLimit,
      onLog: (message) => send('progress', { message }),
    }) : null;

    if (media && media.isCompilation) {
      if (!media.canSplit || media.entries.length < 2) {
        throw new Error('Compilation détectée, mais ses morceaux ne sont pas listés en chapitres. Songless refuse de télécharger toute la vidéo comme un seul titre.');
      }

      let approvedBeyondThirty = true;
      if (req.songlessRemote && media.chapterCount > PHONE_COMPILATION_FREE_LIMIT) {
        const approval = requestDownloadApproval(media);
        send('approval', {
          id: approval.id,
          total: media.chapterCount,
          freeLimit: PHONE_COMPILATION_FREE_LIMIT,
          hardLimit: COMPILATION_HARD_LIMIT,
        });
        approvedBeyondThirty = await approval.promise;
        send('approval-result', {
          accepted: approvedBeyondThirty,
          limit: approvedBeyondThirty ? COMPILATION_HARD_LIMIT : PHONE_COMPILATION_FREE_LIMIT,
        });
      }

      const allowedLimit = req.songlessRemote && !approvedBeyondThirty
        ? PHONE_COMPILATION_FREE_LIMIT
        : COMPILATION_HARD_LIMIT;
      const selectedEntries = media.entries.slice(0, allowedLimit);
      const wasTruncated = media.chapterCount > selectedEntries.length;

      send('list', {
        titre: media.title,
        total: selectedEntries.length,
        sourceTotal: media.chapterCount,
        tronquee: wasTruncated,
        compilation: true,
        limite: allowedLimit,
      });

      const bilan = { ajoutes: [], doublons: [], erreurs: [], profileFolderWarnings: 0 };
      for (let index = 0; index < selectedEntries.length; index++) {
        const item = selectedEntries[index];
        send('item', {
          index: index + 1,
          total: selectedEntries.length,
          titre: item.title,
          etat: 'en-cours',
        });
        try {
          const entry = await downloader.downloadTrack(item.query, {
            importSource: ownerSource,
            genre: genre || null,
            onLog: (message) => send('progress', {
              message,
              index: index + 1,
              total: selectedEntries.length,
            }),
          });
          if (entry.alreadyPresent) {
            bilan.doublons.push({ titre: entry.title || item.title });
            send('item', { index: index + 1, total: selectedEntries.length,
              titre: entry.title || item.title, etat: 'doublon' });
          } else {
            const assigned = await profileImport.assignDownloadedFile(entry.fileName, ownerSource);
            if (assigned.warning) bilan.profileFolderWarnings++;
            bilan.ajoutes.push({ titre: entry.title, artiste: entry.artist, genre: entry.genre,
              id: entry.fileName ? Buffer.from(entry.fileName).toString('base64url') : null });
            send('item', { index: index + 1, total: selectedEntries.length,
              titre: entry.title, etat: 'ajoute', genre: entry.genre });
          }
        } catch (error) {
          bilan.erreurs.push({ titre: item.title, erreur: error.message });
          send('item', { index: index + 1, total: selectedEntries.length,
            titre: item.title, etat: 'erreur', erreur: error.message });
        }
      }

      let importedPlaylist=null,playlistWarning='';
      try{importedPlaylist=profileImport.createOwnedImportPlaylist(ownerSource,bilan.ajoutes.map(item=>item.id),'Compilation téléchargée');}
      catch(error){playlistWarning=error.message;}
      send('done', {
        ...bilan,
        compilation: true,
        tronquee: wasTruncated,
        playlist:importedPlaylist,
        playlistWarning,
      });
      return;
    }

    const entry = await downloader.downloadTrack(String(query).trim(), {
      importSource: ownerSource,
      genre: genre || null,
      artist: artist || null,
      force: !!force,
      prefetchedInfo: media ? media.info : null,
      onLog: (message) => send('progress', { message }),
    });
    const assigned = await profileImport.assignDownloadedFile(entry.fileName, ownerSource);
    if (assigned.warning) entry.profileFolderWarning = assigned.warning;
    try {
      entry.profilePlaylist = profileImport.createOwnedImportPlaylist(
        ownerSource,
        [entry.fileName ? Buffer.from(entry.fileName).toString('base64url') : null],
        'Téléchargements',
      );
    } catch (error) {
      entry.profilePlaylistWarning = error.message;
    }
    send('done', { track: {
      ...entry,
      id: entry.fileName ? Buffer.from(entry.fileName).toString('base64url') : null,
    } });
  } catch (error) {
    console.error('Erreur téléchargement:', error.message);
    send('error', { error: error.message });
  } finally {
    res.end();
  }
});

/**
 * Route: importer une playlist entière.
 *
 * yt-dlp énumère la playlist, puis chaque titre passe par exactement le même
 * chemin qu'un ajout à l'unité : titre source conservé, genre, alias, écartement des
 * doublons. Un titre en échec n'interrompt pas les suivants — sur cinquante
 * morceaux, il y en a toujours un de bloqué ou supprimé.
 */
app.post('/api/download/playlist', async (req, res) => {
  const { url, genre } = req.body || {};

  if (!url || !String(url).trim()) {
    return res.status(400).json({ error: 'Colle l\'adresse d\'une playlist.' });
  }

  const tools = downloader.checkTools();
  if (!tools.ok) {
    return res.status(503).json({ error: `Outil manquant : ${tools.missing.join(', ')}` });
  }

  const send = ouvrirFlux(res);

  // Le navigateur peut fermer l'onglet en cours de route : inutile de
  // continuer à télécharger dans le vide.
  let abandonne = false;
  res.on('close', () => { abandonne = true; });

  try {
    const ownerSource = importOrigin(req);
    const { titre, entrees, tronquee } = await downloader.listPlaylist(String(url).trim(), {
      noLimit: true,
      onLog: (message) => send('progress', { message }),
    });

    send('list', { titre, total: entrees.length, tronquee });
    const bilan = { ajoutes: [], doublons: [], erreurs: [], profileFolderWarnings: 0 };

    for (let i = 0; i < entrees.length; i++) {
      if (abandonne) break;
      const item = entrees[i];
      send('item', { index: i + 1, total: entrees.length, titre: item.title, etat: 'en-cours' });

      try {
        const entry = await downloader.downloadTrack(item.url, {
          importSource: ownerSource,
          genre: genre || null,
          onLog: (message) => send('progress', { message, index: i + 1 }),
        });

        if (entry.alreadyPresent) {
          bilan.doublons.push({ titre: entry.title || item.title });
          send('item', { index: i + 1, total: entrees.length, titre: entry.title || item.title, etat: 'doublon' });
        } else {
          const assigned = await profileImport.assignDownloadedFile(entry.fileName, ownerSource);
          if (assigned.warning) bilan.profileFolderWarnings++;
          bilan.ajoutes.push({ titre: entry.title, artiste: entry.artist, genre: entry.genre,
            id: entry.fileName ? Buffer.from(entry.fileName).toString('base64url') : null });
          send('item', { index: i + 1, total: entrees.length, titre: entry.title, etat: 'ajoute', genre: entry.genre });
        }
      } catch (e) {
        bilan.erreurs.push({ titre: item.title, erreur: e.message });
        send('item', { index: i + 1, total: entrees.length, titre: item.title, etat: 'erreur', erreur: e.message });
      }
    }

    let importedPlaylist=null,playlistWarning='';
    if(ownerSource){
      try{importedPlaylist=profileImport.createOwnedImportPlaylist(ownerSource,bilan.ajoutes.map(item=>item.id),'Playlist YouTube');}
      catch(error){playlistWarning=error.message;}
    }
    send('done', { ...bilan, interrompu: abandonne, tronquee,
      playlist:importedPlaylist,playlistWarning });
  } catch (error) {
    console.error('Erreur import playlist:', error.message);
    send('error', { error: error.message });
  } finally {
    res.end();
  }
});

// ==========================================
// DIAGNOSTIC DE LA BIBLIOTHÈQUE
// ==========================================

app.get('/api/library/duplicates', async (_req, res) => {
  try {
    const tracks = await allBuiltTracks();
    for (const track of tracks) {
      try {
        track.size = fs.statSync(path.join(MUSIC_DIR, track.fileName)).size;
      } catch (_) {
        track.size = 0;
      }
    }
    const dismissed = playerStore.duplicateDecisions();
    const comparisons = duplicateComparison.findComparisons(
      tracks,
      dismissed.map(item => item.key),
      200
    );
    const hashes = new Map();
    for (const comparison of comparisons) {
      const [left, right] = comparison.tracks;
      if (!left.size || left.size !== right.size) continue;
      for (const track of [left, right]) {
        if (!hashes.has(track.fileName)) {
          hashes.set(track.fileName, await sha256File(path.join(MUSIC_DIR, track.fileName)));
        }
      }
      if (hashes.get(left.fileName) === hashes.get(right.fileName)) {
        comparison.exactFile = true;
        comparison.confidence = 'exact';
        comparison.reason = 'Les deux fichiers ont exactement les mêmes octets.';
      }
    }
    res.set('Cache-Control', 'no-store');
    res.json({
      totalTracks: tracks.length,
      total: comparisons.length,
      truncated: comparisons.length >= 200,
      dismissed: dismissed.length,
      decisions: dismissed,
      comparisons,
    });
  } catch (error) {
    res.status(500).json({ error: `Comparaison impossible : ${error.message}` });
  }
});

app.post('/api/library/duplicates/decision', (req, res) => {
  try {
    res.status(201).json(playerStore.recordDuplicateDecision(req.body || {}));
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/library/duplicates/decision/:key', (req, res) => {
  if (!playerStore.deleteDuplicateDecision(req.params.key)) {
    return res.status(404).json({ error: 'Décision introuvable.' });
  }
  res.json({ success: true });
});

/**
 * Route: passer la bibliothèque en revue.
 * `?deep=1` ajoute l'analyse audio par ffmpeg — plusieurs minutes sur une
 * grosse bibliothèque, d'où le flux de progression.
 */
app.get('/api/library/health', async (req, res) => {
  const deep = req.query.deep === '1';
  const send = ouvrirFlux(res);

  // Une progression par fichier saturerait le flux : on n'écrit qu'un cran
  // sur vingt, plus le tout dernier.
  let dernierEnvoi = 0;

  try {
    const rapport = await health.analyser({
      deep,
      onProgress: (p) => {
        if (p.fait - dernierEnvoi < 20 && p.fait !== p.total) return;
        dernierEnvoi = p.fait;
        send('progress', p);
      },
    });
    send('done', rapport);
  } catch (error) {
    console.error('Erreur diagnostic:', error);
    send('error', { error: error.message });
  } finally {
    res.end();
  }
});

// Gestionnaire d'erreur Express (protège contre les requêtes JSON invalides ou corrompues)
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Format JSON invalide.' });
  }
  console.error('Erreur Express non interceptée:', err);
  if (!res.headersSent) {
    res.status(err.status || 500).json({ error: err.message || 'Erreur interne du serveur' });
  }
});

process.on('uncaughtException', (err) => {
  console.error('Erreur critique non interceptée (uncaughtException):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Promesse rejetée non interceptée (unhandledRejection):', reason);
});

// Lancement
app.listen(PORT, HOTE, async () => {
  console.log(`==================================================`);
  console.log(`🐾 Serveur Songless lancé avec succès !`);
  console.log(`👉 http://localhost:${PORT}`);
  console.log(`📁 Dossier musiques : ${MUSIC_DIR}`);
  if (!INSTANCE_SECRET_PROVIDED) {
    console.log('Administration locale prête via le lanceur Songless.');
  }

  if (!LAN) {
    console.log(`🔒 Écoute sur ${HOTE} — accessible depuis cette machine seulement`);
    console.log(`📱 Pour jouer depuis le téléphone : node server.js --lan`);
    console.log(`==================================================`);
    return;
  }

  const adresse = urlLan();
  const adresseAppairee = urlLan(true);
  console.log(`📱 Mode réseau local : ${adresse || 'aucune adresse IPv4 détectée'}`);
  console.log(`🔒 Les téléphones répondent et peuvent offrir un morceau ; le PC reste l'hôte`);

  if (adresse) {
    try {
      // QR code dans le terminal : le téléphone le scanne directement à l'écran.
      const qr = await QRCode.toString(adresseAppairee, { type: 'terminal', small: true });
      console.log(qr);
    } catch (_) {
      /* pas de QR : l'adresse en clair suffit */
    }
  }
  console.log(`==================================================`);
});

if (INTERNET) {
  app.listen(PUBLIC_PORT, '127.0.0.1', () => {
    console.log(`🔐 Entrée Internet isolée : http://127.0.0.1:${PUBLIC_PORT}`);
  });
}
