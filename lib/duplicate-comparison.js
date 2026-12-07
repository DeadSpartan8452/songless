'use strict';

const crypto = require('crypto');
const dupes = require('./dupes');

function cleanFile(value) {
  return String(value || '').trim().slice(0, 300);
}

function decisionKey(files) {
  const sorted = [...new Set((Array.isArray(files) ? files : []).map(cleanFile).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'fr'));
  if (sorted.length !== 2) return '';
  return crypto.createHash('sha256').update(sorted.join('\0')).digest('hex').slice(0, 24);
}

function reasonFor(left, right, leftSignature, rightSignature) {
  const sameTitle = leftSignature.title && leftSignature.title === rightSignature.title;
  const sameArtist = leftSignature.artist && leftSignature.artist === rightSignature.artist;
  const durationGap = leftSignature.duration && rightSignature.duration
    ? Math.abs(leftSignature.duration - rightSignature.duration) : null;
  if (sameTitle && sameArtist && durationGap !== null && durationGap <= 1) {
    return { confidence: 'high', reason: 'Même titre, même artiste et durée presque identique.' };
  }
  if (sameTitle && sameArtist) {
    return { confidence: 'high', reason: 'Même titre et même artiste, avec une durée compatible.' };
  }
  if (leftSignature.orig && leftSignature.orig === rightSignature.orig && sameArtist) {
    return { confidence: 'high', reason: 'Même titre source et même artiste.' };
  }
  if (sameArtist && left.duration > 0 && right.duration > 0
      && Math.abs(left.duration - right.duration) <= 2
      && dupes.titresDifferantDuneLettre(leftSignature.title, rightSignature.title)) {
    return { confidence: 'medium', reason: 'Même artiste et même durée, avec une seule lettre différente dans le titre.' };
  }
  return { confidence: 'medium', reason: 'Titre et artiste semblent répartis différemment entre les deux fiches.' };
}

function similarity(left, right) {
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (Math.min(left.length, right.length) < 5) return 0;
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= right.length; j++) {
      const above = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return 1 - previous[right.length] / Math.max(left.length, right.length);
}

function couldBeSimilar(left, right) {
  if (!left || !right) return false;
  if (left === right || left.includes(right) || right.includes(left)) return true;
  if (Math.min(left.length, right.length) < 6
      || Math.min(left.length, right.length) / Math.max(left.length, right.length) < 0.62) {
    return false;
  }
  const leftPairs = new Set();
  const rightPairs = new Set();
  for (let i = 0; i < left.length - 1; i++) leftPairs.add(left.slice(i, i + 2));
  for (let i = 0; i < right.length - 1; i++) rightPairs.add(right.slice(i, i + 2));
  let shared = 0;
  for (const pair of leftPairs) if (rightPairs.has(pair)) shared++;
  return shared / Math.min(leftPairs.size, rightPairs.size) >= 0.55;
}

function durationCompatible(left, right) {
  if (!left.duration || !right.duration) return false;
  const gap = Math.abs(left.duration - right.duration);
  return gap <= Math.max(5, Math.min(left.duration, right.duration) * 0.06);
}

function reviewEvidence(leftRecord, rightRecord) {
  const left = leftRecord.track;
  const right = rightRecord.track;
  if (left.size > 0 && left.size === right.size
      && dupes.audioIdentique(left.fileName, right.fileName)) {
    return { confidence: 'exact', exactFile: true, reason: 'Les fichiers ont exactement les mêmes octets.' };
  }
  const a = leftRecord.signature;
  const b = rightRecord.signature;
  if (!durationCompatible(a, b)) return null;

  const variantA = a.variants || [];
  const variantB = b.variants || [];
  if (variantA.length || variantB.length) return null;

  if (dupes.memeMorceau(a, b)) {
    return { confidence: 'high', exactFile: false, ...reasonFor(left, right, a, b) };
  }

  const sameTitle = Boolean(a.title && a.title === b.title);
  const sameArtist = Boolean(a.artist && a.artist === b.artist);
  if (sameTitle && couldBeSimilar(a.artist, b.artist)
      && similarity(a.artist, b.artist) >= 0.72) {
    return {
      confidence: 'medium', exactFile: false,
      reason: 'Même titre et durée proche ; les noms d’artiste sont semblables.',
    };
  }
  if (sameArtist && couldBeSimilar(a.title, b.title)) {
    const titleScore = similarity(a.title, b.title);
    if (titleScore >= 0.78) {
      return {
        confidence: 'medium', exactFile: false,
        reason: `Artiste identique, titre ressemblant (${Math.round(titleScore * 100)} %), durée proche.`,
      };
    }
  }
  if (!sameTitle && !sameArtist && couldBeSimilar(a.title, b.title)
      && couldBeSimilar(a.artist, b.artist)) {
    const titleScore = similarity(a.title, b.title);
    const artistScore = similarity(a.artist, b.artist);
    if (artistScore >= 0.82 && titleScore >= 0.78) {
      return {
        confidence: 'medium', exactFile: false,
        reason: `Artiste très proche, titre ressemblant (${Math.round(titleScore * 100)} %), durée proche.`,
      };
    }
  }
  const titleArtistSwap = (couldBeSimilar(a.title, b.artist)
      && similarity(a.title, b.artist) >= 0.84)
    || (couldBeSimilar(a.artist, b.title)
      && similarity(a.artist, b.title) >= 0.84);
  if (titleArtistSwap) {
    return {
      confidence: 'low', exactFile: false,
      reason: 'Certains noms se ressemblent ou semblent inversés entre titre et artiste ; à vérifier.',
    };
  }
  return null;
}

function publicTrack(track) {
  return {
    id: String(track.id || ''),
    fileName: cleanFile(track.fileName),
    title: String(track.title || '').slice(0, 200),
    artist: String(track.artist || '').slice(0, 200),
    duration: Math.max(0, Number(track.duration) || 0),
    genre: String(track.genre || 'Autre').slice(0, 80),
    year: Number(track.year) || null,
    hasCover: track.hasCover === true,
    size: Math.max(0, Number(track.size) || 0),
  };
}

function findComparisons(tracks, dismissedKeys = [], limit = 200) {
  const source = (Array.isArray(tracks) ? tracks : [])
    .filter(track => track && track.fileName)
    .map(track => ({ track: publicTrack(track), signature: dupes.signature(track, track.fileName) }));
  const dismissed = new Set(Array.isArray(dismissedKeys) ? dismissedKeys.map(String) : []);
  const comparisons = [];
  for (let i = 0; i < source.length; i++) {
    for (let j = i + 1; j < source.length; j++) {
      const evidence = reviewEvidence(source[i], source[j]);
      if (!evidence) continue;
      const files = [source[i].track.fileName, source[j].track.fileName];
      const key = decisionKey(files);
      if (!key || dismissed.has(key)) continue;
      comparisons.push({
        key,
        files,
        ...evidence,
        tracks: [source[i].track, source[j].track],
      });
      if (comparisons.length >= Math.max(1, Number(limit) || 200)) return comparisons;
    }
  }
  return comparisons;
}

module.exports = { decisionKey, findComparisons };
