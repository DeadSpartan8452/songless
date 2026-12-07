'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./store');
const playerStore = require('./player-store');
const audioProvenance = require('./audio-provenance');
const importer = require('./importer');

const MUSIC_DIR = importer.MUSIC_DIR;
const PROFILE_LIBRARY_DIR = path.join(MUSIC_DIR, 'Profils');

function profileOrigin(profile) {
  if (!profile || !profile.id || !profile.nom) {
    throw new Error('Le profil propriétaire est absent ou invalide.');
  }
  return {
    id: `profile:${profile.id}`,
    label: profile.nom,
    kind: 'profile',
    profileId: profile.id,
  };
}

function createOwnedImportPlaylist(origin, trackIds, kind) {
  const ids = [...new Set((trackIds || []).filter(Boolean).map(String))];
  if (!origin || !origin.profileId || !ids.length) return null;
  const now = new Date();
  const stamp = `${now.toLocaleDateString('fr-FR')} ${now.toLocaleTimeString('fr-FR', {
    hour: '2-digit', minute: '2-digit',
  })}`;
  return playerStore.createPlaylist({
    nom: `${origin.label} · ${kind} · ${stamp}`,
    description: `${ids.length} morceau(s) importé(s). Profil propriétaire : ${origin.label}.`,
    ownerProfileId: origin.profileId,
    ownerProfileName: origin.label,
    trackIds: ids,
    status: 'draft',
  });
}

function sameFile(left, right) {
  try {
    const a = fs.statSync(left);
    const b = fs.statSync(right);
    if (!a.isFile() || !b.isFile() || a.size !== b.size) return false;
    if (a.nlink > 1 && b.nlink > 1 && a.dev === b.dev && a.ino === b.ino) return true;
    const digest = file => {
      const hash = crypto.createHash('sha256');
      const input = fs.createReadStream(file);
      return new Promise((resolve, reject) => {
        input.on('data', chunk => hash.update(chunk));
        input.on('error', reject);
        input.on('end', () => resolve(hash.digest('hex')));
      });
    };
    return digest(left).then(aHash => digest(right).then(bHash => aHash === bHash));
  } catch (_) {
    return Promise.resolve(false);
  }
}

async function linkProfileFile(fileName, origin) {
  const profile = profileOrigin({
    id: origin && origin.profileId,
    nom: origin && origin.label,
  });
  const name = String(fileName || '');
  if (!profile || !name || path.basename(name) !== name || name.includes('\0')) return null;
  const root = path.resolve(PROFILE_LIBRARY_DIR);
  const folder = path.resolve(root, profile.profileId);
  if (folder !== root && !folder.startsWith(root + path.sep)) return null;
  const source = path.join(MUSIC_DIR, name);
  if (!fs.existsSync(source)) return null;
  fs.mkdirSync(folder, { recursive: true });
  const manifest = path.join(folder, '.songless-profile.json');
  const manifestText = `${JSON.stringify({ version: 1, profileId: profile.profileId,
    profileName: profile.label }, null, 2)}\n`;
  try {
    if (fs.readFileSync(manifest, 'utf8') !== manifestText) {
      const temporary = `${manifest}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, manifestText, { flag: 'w' });
      fs.renameSync(temporary, manifest);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.writeFileSync(manifest, manifestText, { flag: 'wx' });
  }

  const extension = path.extname(name);
  const base = path.basename(name, extension);
  let destination = path.join(folder, name);
  let suffix = 2;
  while (fs.existsSync(destination)) {
    if (await sameFile(source, destination)) return destination;
    destination = path.join(folder, `${base} (${suffix++})${extension}`);
  }
  try {
    fs.linkSync(source, destination);
    return destination;
  } catch (error) {
    if (error.code === 'EEXIST') return destination;
    const failure = new Error('Le lien vers le dossier du profil n’a pas pu être créé. Le fichier musical original est conservé.');
    failure.code = error.code || 'LINK_FAILED';
    throw failure;
  }
}

async function assignDownloadedFile(fileName, origin) {
  const source = profileOrigin({ id: origin && origin.profileId, nom: origin && origin.label });
  if (!fileName || path.basename(String(fileName)) !== String(fileName)) return null;
  store.set(String(fileName), { importSource: source });
  audioProvenance.tagProfile(path.join(MUSIC_DIR, String(fileName)), source);
  try {
    return { folder: await linkProfileFile(String(fileName), source), warning: '' };
  } catch (error) {
    return { folder: null, warning: error.message };
  }
}

async function assignNewDownloadedFile(entry, origin) {
  if (!entry || entry.alreadyPresent) {
    return { folder: null, warning: '', skipped: true };
  }
  const result = await assignDownloadedFile(entry.fileName, origin);
  return { ...result, skipped: false };
}

async function tagImportedFiles(report, origin, playlistKind = '', options = {}) {
  const source = profileOrigin({
    id: origin && origin.profileId,
    nom: origin && origin.label,
  });
  const files = report.ajoutes || [];
  const patches = Object.fromEntries(files.map(item => [item.fichier, { importSource: source }]));
  if (Object.keys(patches).length) store.setMany(patches);

  const onProgress = options.onProgress || (() => {});
  const tagResults = [];
  let profileFolderWarnings = 0;
  onProgress({
    phase: 'profile', current: 0, total: Math.max(1, files.length),
    label: 'Association au profil',
  });
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const filePath = path.join(MUSIC_DIR, file.fichier);
    tagResults.push(audioProvenance.tagProfile(filePath, source));
    try { await linkProfileFile(file.fichier, source); }
    catch (_) { profileFolderWarnings++; }
    onProgress({
      phase: 'profile', current: index + 1,
      total: Math.max(1, files.length), label: 'Association au profil',
    });
    if ((index + 1) % 4 === 0) await new Promise(resolve => setImmediate(resolve));
  }

  report.provenanceTags = {
    mp3Tagged: tagResults.filter(result => result.status === 'tagged').length,
    metadataJsonFallback: tagResults.filter(result => result.status !== 'tagged').length,
  };
  report.profileFolderWarnings = profileFolderWarnings;
  if (!playlistKind) return null;

  const ids = files.map(item => Buffer.from(item.fichier).toString('base64url'));
  try {
    const playlist = createOwnedImportPlaylist(source, ids, playlistKind);
    return playlist && {
      id: playlist.id,
      nom: playlist.nom,
      ownerProfileName: source.label,
      count: ids.length,
    };
  } catch (error) {
    report.playlistWarning = error.message;
    return null;
  }
}

async function importArchiveForProfile(archivePath, profile, options = {}) {
  const origin = profileOrigin(profile);
  const report = await importer.importerArchive(archivePath, options);
  const playlist = await tagImportedFiles(report, origin, options.playlistKind || 'ZIP importé', options);
  return { report, playlist };
}

module.exports = {
  createOwnedImportPlaylist,
  assignDownloadedFile,
  assignNewDownloadedFile,
  linkProfileFile,
  importArchiveForProfile,
  profileOrigin,
  tagImportedFiles,
};
