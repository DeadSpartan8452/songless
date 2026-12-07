'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const NodeID3 = require('node-id3');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'songless-profile-import-'));
const musicDir = path.join(root, 'musiques');
fs.mkdirSync(musicDir, { recursive: true });
process.env.SONGLESS_MUSIC_DIR = musicDir;
process.env.SONGLESS_METADATA_FILE = path.join(root, 'metadata.json');
process.env.SONGLESS_METADATA_BACKUP_DIR = path.join(root, 'metadata-backups');
process.env.SONGLESS_DATA_FILE = path.join(root, 'songless-data.json');
process.env.SONGLESS_BACKUP_DIR = path.join(root, 'player-backups');

try {
  const profileImport = require('../lib/profile-import');
  const store = require('../lib/store');
  const playerStore = require('../lib/player-store');
  const provenance = require('../lib/audio-provenance');
  const fileName = 'synthetic-track.mp3';
  const audio = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
  fs.writeFileSync(path.join(musicDir, fileName), Buffer.concat([
    NodeID3.create({ title: 'Synthetic Track', artist: 'Synthetic Artist' }), audio,
  ]));

  const origin = {
    id: 'profile:synthetic-profile', profileId: 'synthetic-profile',
    label: 'Synthetic Profile', kind: 'profile',
  };
  profileImport.assignDownloadedFile(fileName, origin).then(result => {
    assert.ok(result && result.folder);
    const metadata = store.load(true).tracks[fileName];
    assert.strictEqual(metadata.importSource.profileId, origin.profileId);
    assert.strictEqual(metadata.importSource.label, origin.label);
    assert.deepStrictEqual(provenance.sourceFromFile(path.join(musicDir, fileName)), {
      id: origin.id, label: origin.label, kind: origin.kind,
      profileId: origin.profileId,
    });
    assert.deepStrictEqual(
      NodeID3.removeTagsFromBuffer(fs.readFileSync(path.join(musicDir, fileName))), audio
    );

    const linked = path.join(musicDir, 'Profils', origin.profileId, fileName);
    assert.ok(fs.statSync(linked).nlink >= 2);
    const manifest = JSON.parse(fs.readFileSync(
      path.join(musicDir, 'Profils', origin.profileId, '.songless-profile.json'), 'utf8'
    ));
    assert.strictEqual(manifest.profileId, origin.profileId);

    const untouchedName = 'already-existing.mp3';
    fs.writeFileSync(path.join(musicDir, untouchedName), Buffer.from('synthetic existing bytes'));
    return profileImport.assignNewDownloadedFile({
      fileName: untouchedName, alreadyPresent: true,
    }, { id: 'profile:other-profile', profileId: 'other-profile',
      label: 'Other Profile', kind: 'profile' }).then(duplicateResult => {
      assert.strictEqual(duplicateResult.skipped, true);
      assert.strictEqual(store.load(true).tracks[untouchedName], undefined);
      assert.strictEqual(fs.existsSync(path.join(musicDir, 'Profils', 'other-profile', untouchedName)), false);
    }).then(() => {

    const trackId = Buffer.from(fileName).toString('base64url');
    const playlist = profileImport.createOwnedImportPlaylist(origin, [trackId], 'Test synthétique');
    assert.strictEqual(playlist.ownerProfileId, origin.profileId);
    assert.strictEqual(playerStore.playlistById(playlist.id).trackIds[0], trackId);
    console.log('OK  import lié aux métadonnées, au tag ID3, au dossier et à la playlist du profil');
    console.log('OK  un téléchargement déjà présent ne change pas de profil');
    });
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
} catch (error) {
  fs.rmSync(root, { recursive: true, force: true });
  throw error;
}
