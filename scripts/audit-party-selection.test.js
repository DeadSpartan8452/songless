'use strict';

const assert = require('assert');
const selection = require('../lib/party-selection');
const titles = require('../lib/titles');

const tracks = [
  { id: 'synth-1', title: 'Synthetic One', genre: 'Rock', genreConfidence: 'low' },
  { id: 'synth-2', title: 'Synthetic Two', genre: 'Pop', genreConfidence: 'high' },
  { id: 'synth-3', title: 'Synthetic Three', genre: 'Rock', genreConfidence: 'high' },
];

const genreOnly = selection.normalizeSelection({
  filters: { genre: { value: 'rock' } },
});
assert.deepStrictEqual(
  selection.filterTracks(tracks, genreOnly).map(track => track.id),
  ['synth-1', 'synth-3']
);

const filteredGenreDraw = selection.normalizeSelection({
  filters: { genre: { value: 'Rock' } },
  genreDraws: [{ genre: 'Pop', count: 1 }],
});
assert.deepStrictEqual(
  selection.filterTracks(tracks, filteredGenreDraw).map(track => track.id),
  ['synth-1', 'synth-3']
);
assert.deepStrictEqual(
  selection.drawTracksByGenre(
    selection.filterTracks(tracks, filteredGenreDraw), filteredGenreDraw.genreDraws
  ),
  []
);

const excludedGenre = selection.normalizeSelection({
  filters: { genre: { value: 'Pop', exclude: true } },
});
assert.deepStrictEqual(
  selection.filterTracks(tracks, excludedGenre).map(track => track.id),
  ['synth-1', 'synth-3']
);
assert.deepStrictEqual(
  selection.drawTracksByGenre(tracks, [{ genre: 'Rock', count: 10 }]).map(track => track.id),
  ['synth-3']
);

const artistOnLeft = titles.detectSwappedSides([
  { fileName: 'one', artist: 'DAGames', title: 'Synthetic Song One' },
  { fileName: 'two', artist: 'DAGames', title: 'Synthetic Song Two' },
  { fileName: 'three', artist: 'DAGames', title: 'Synthetic Song Three' },
]);
assert.deepStrictEqual([...artistOnLeft], []);

const singleAmbiguousEntry = titles.detectSwappedSides([
  { fileName: 'one', artist: 'Synthetic Song', title: 'DAGames' },
]);
assert.deepStrictEqual([...singleAmbiguousEntry], []);

console.log('OK  filtres explicites par genre appliqués aussi aux pioches');
console.log('OK  confiance faible incluse au filtre, mais exclue des pioches fiables');
console.log('OK  aucune inversion automatique sur un artiste répété à gauche');
console.log('OK  entrée ambiguë isolée conservée sans permutation');
