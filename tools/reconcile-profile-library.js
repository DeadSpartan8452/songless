'use strict';

const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const playerStore = require('../lib/player-store');
const profileImport = require('../lib/profile-import');
const audioProvenance = require('../lib/audio-provenance');

const AUDIO_EXTENSIONS = new Set([
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.aac', '.flac', '.opus',
]);
const apply = process.argv.includes('--apply');
const musicDir = path.resolve(process.env.SONGLESS_MUSIC_DIR
  || path.join(__dirname, '..', 'musiques'));
const profiles = new Map(playerStore.publicState().profiles
  .map(profile => [String(profile.id), profile]));
const metadata = store.load(true);
const audioFiles = fs.readdirSync(musicDir, { withFileTypes: true })
  .filter(entry => entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
  .map(entry => entry.name);
const owners = new Map();
const patches = {};
let recoveredFromAudioTag = 0;
let taggedAudioCount = 0;
let tagsMatchingMetadata = 0;
let unassigned = 0;
let folders = 0;
let folderErrors = 0;
let profileFolderLinksVerified = 0;
const folderErrorCodes = {};

for (const fileName of audioFiles) {
  const current = metadata.tracks[fileName] || {};
  let source = current.importSource;
  const taggedSource = audioProvenance.sourceFromFile(path.join(musicDir, fileName));
  if (taggedSource) {
    taggedAudioCount++;
    if (source && String(source.profileId || '') === taggedSource.profileId) {
      tagsMatchingMetadata++;
    }
  }
  if (!source || !source.profileId) {
    source = taggedSource;
    if (source && source.profileId) recoveredFromAudioTag++;
  }
  if (!source || !source.profileId || !source.label) {
    unassigned++;
    continue;
  }
  const profile = profiles.get(String(source.profileId));
  const origin = {
    id: `profile:${source.profileId}`,
    profileId: String(source.profileId),
    label: profile ? profile.nom : String(source.label),
    kind: 'profile',
  };
  if (!current.importSource
      || String(current.importSource.profileId || '') !== origin.profileId) {
    patches[fileName] = { importSource: origin };
  }
  const ids = owners.get(origin.profileId) || { origin, trackIds: [] };
  ids.trackIds.push(Buffer.from(fileName).toString('base64url'));
  owners.set(origin.profileId, ids);
}

const missingByProfile = [];
for (const [profileId, value] of owners) {
  const existingIds = new Set(playerStore.allPlaylists()
    .filter(playlist => String(playlist.ownerProfileId || '') === profileId)
    .flatMap(playlist => playlist.trackIds || []));
  const missing = value.trackIds.filter(id => !existingIds.has(id));
  if (missing.length) missingByProfile.push({ origin: value.origin, trackIds: missing });
}

(async () => {
  if (apply) {
    if (Object.keys(patches).length) store.setMany(patches);
    for (const [, value] of owners) {
      for (const trackId of value.trackIds) {
        const fileName = Buffer.from(trackId, 'base64url').toString('utf8');
        try {
          const linked = await profileImport.linkProfileFile(fileName, value.origin);
          if (linked) folders++;
        } catch (_) {
          folderErrors++;
          const code = _ && typeof _ === 'object'
            ? `${_.name || 'Error'}:${_.code || 'NO_CODE'}` : typeof _;
          folderErrorCodes[code] = (folderErrorCodes[code] || 0) + 1;
        }
      }
    }
    for (const group of missingByProfile) {
      try {
        profileImport.createOwnedImportPlaylist(group.origin, group.trackIds,
          'Bibliothèque attribuée');
      } catch (_) {
        // Le rapport agrégé ci-dessous indique les collections prévues.
      }
    }
  }

  if (apply) {
    for (const [profileId, value] of owners) {
      for (const trackId of value.trackIds) {
        const fileName = Buffer.from(trackId, 'base64url').toString('utf8');
        const source = path.join(musicDir, fileName);
        const linked = path.join(musicDir, 'Profils', profileId, fileName);
        try {
          const originalStat = fs.statSync(source);
          const linkedStat = fs.statSync(linked);
          if (originalStat.size === linkedStat.size && linkedStat.nlink >= 2) {
            profileFolderLinksVerified++;
          }
        } catch (_) { /* comptabilisé comme non vérifié */ }
      }
    }
  }

  console.log(JSON.stringify({
    mode: apply ? 'applied' : 'preview',
    scannedAudioFiles: audioFiles.length,
    profilesAffected: owners.size,
    filesWithProfile: [...owners.values()].reduce((sum, group) => sum + group.trackIds.length, 0),
    recoveredFromMp3Provenance: recoveredFromAudioTag,
    audioFilesWithProfileId3Tag: taggedAudioCount,
    id3TagsMatchingJsonMetadata: tagsMatchingMetadata,
    filesWithoutProfile: unassigned,
    metadataEntriesToUpdate: Object.keys(patches).length,
    missingPlaylistTracks: missingByProfile.reduce((sum, group) => sum + group.trackIds.length, 0),
    profilePlaylistsToCreate: missingByProfile.length,
    profileFoldersLinked: folders,
    profileFolderLinksVerified,
    profileFolderLinkErrors: folderErrors,
    profileFolderLinkErrorCodes: folderErrorCodes,
  }, null, 2));
})().catch(error => {
  console.error('Réconciliation des profils interrompue :', error.message);
  process.exitCode = 1;
});
