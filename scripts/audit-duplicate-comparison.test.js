'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'songless-duplicate-review-'));
process.env.SONGLESS_MUSIC_DIR = musicDir;
process.on('exit', () => fs.rmSync(musicDir, { recursive: true, force: true }));
const comparisons = require('../lib/duplicate-comparison');

let passed = 0;
function ok(name) {
  passed++;
  console.log(`OK  ${name}`);
}

const tracks = [
  {
    id: 'a', fileName: 'alpha-a.mp3', title: 'Même chanson', artist: 'Alpha',
    duration: 180, genre: 'Rock', year: 2001, size: 1000,
  },
  {
    id: 'b', fileName: 'alpha-b.mp3', title: 'Même chanson', artist: 'Alpha',
    duration: 181, genre: 'Rock', year: 2001, size: 999,
  },
  {
    id: 'c', fileName: 'beta.mp3', title: 'Même chanson', artist: 'Beta',
    duration: 180, genre: 'Pop', year: 2004, size: 800,
  },
  {
    id: 'd', fileName: 'alpha-live.mp3', title: 'Même chanson Live', artist: 'Alpha',
    duration: 180, genre: 'Rock', year: 2001, size: 1100,
  },
];

const found = comparisons.findComparisons(tracks);
assert.strictEqual(found.length, 1);
assert.deepStrictEqual(found[0].tracks.map(track => track.id), ['a', 'b']);
assert.strictEqual(found[0].confidence, 'high');
assert.match(found[0].reason, /titre.*artiste/i);
ok('une paire probable est expliquée sans rapprocher un autre artiste ou une version live');

const fuzzy = comparisons.findComparisons([
  { id: 'f1', fileName: 'one.mp3', title: 'The Final Promise', artist: 'DAGames', duration: 200, size: 900 },
  { id: 'f2', fileName: 'two.mp3', title: 'Final Promise', artist: 'DAGames', duration: 202, size: 901 },
]);
assert.strictEqual(fuzzy.length, 1);
assert.strictEqual(fuzzy[0].confidence, 'medium');
assert.match(fuzzy[0].reason, /ressemblant/i);
ok('une différence de titre plus large devient une proposition expliquée');

const swapped = comparisons.findComparisons([
  { id: 's1', fileName: 'swap-a.mp3', title: 'DAGames', artist: 'The Final Promise', duration: 200, size: 800 },
  { id: 's2', fileName: 'swap-b.mp3', title: 'The Final Promise', artist: 'DAGames', duration: 201, size: 801 },
]);
assert.strictEqual(swapped.length, 1);
assert.strictEqual(swapped[0].confidence, 'low');
assert.match(swapped[0].reason, /inversés/i);
ok('une inversion possible titre/artiste reste une proposition de faible confiance');

fs.writeFileSync(path.join(musicDir, 'bytes-a.mp3'), Buffer.from('same synthetic audio'));
fs.writeFileSync(path.join(musicDir, 'bytes-b.mp3'), Buffer.from('same synthetic audio'));
const byteMatches = comparisons.findComparisons([
  { id: 'x1', fileName: 'bytes-a.mp3', title: 'Un titre', artist: 'Alpha', duration: 180, size: 20 },
  { id: 'x2', fileName: 'bytes-b.mp3', title: 'Autre fiche', artist: 'Beta', duration: 181, size: 20 },
]);
assert.strictEqual(byteMatches.length, 1);
assert.strictEqual(byteMatches[0].exactFile, true);
assert.strictEqual(byteMatches[0].confidence, 'exact');
ok('les fichiers identiques en octets sont proposés même avec des fiches différentes');

const keyForward = comparisons.decisionKey(['alpha-a.mp3', 'alpha-b.mp3']);
const keyBackward = comparisons.decisionKey(['alpha-b.mp3', 'alpha-a.mp3']);
assert.strictEqual(keyForward, keyBackward);
assert.strictEqual(keyForward.length, 24);
assert.deepStrictEqual(comparisons.findComparisons(tracks, [keyForward]), []);
ok('une décision distincte reste stable quel que soit l’ordre des fichiers');

assert.strictEqual(comparisons.decisionKey(['seul.mp3']), '');
assert.strictEqual(comparisons.decisionKey(['a.mp3', 'a.mp3']), '');
ok('une décision exige exactement deux fichiers distincts');

const bounded = comparisons.findComparisons([
  ...tracks.slice(0, 2),
  { ...tracks[1], id: 'e', fileName: 'alpha-c.mp3' },
], [], 1);
assert.strictEqual(bounded.length, 1);
ok('le nombre de comparaisons retournées reste borné');

console.log(`\n${passed} tests de comparaison de doublons réussis.`);
