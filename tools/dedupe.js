#!/usr/bin/env node
'use strict';

/**
 * Repère les doublons de la bibliothèque : deux fichiers différents pour le
 * même morceau (téléchargé deux fois, ou déjà présent sous un autre nom).
 *
 *   node tools/dedupe.js            liste les doublons probables
 *   node tools/dedupe.js --apply    désactivé : décision dans Songless
 *
 * Cet outil ne supprime plus de fichier. Chaque décision doit être confirmée
 * dans l'écran de comparaison de Songless.
 */

const fs = require('fs');
const path = require('path');
const store = require('../lib/store');
const dupes = require('../lib/dupes');

const MUSIC_DIR = path.join(__dirname, '..', 'musiques');
const APPLY = process.argv.includes('--apply');

// La définition de « même morceau » vit dans lib/dupes.js, partagée avec
// l'import et le téléchargement. Cet outil en avait une copie, restée en
// arrière : deux comportements pour une seule question.
const signature = dupes.signature;
const sameTrack = dupes.memeMorceau;

function main() {
  if (APPLY) {
    console.error('Suppression automatique désactivée. Examine les paires dans Songless.');
    process.exitCode = 2;
    return;
  }
  const tracks = store.load(true).tracks;
  const files = Object.keys(tracks).filter((f) => fs.existsSync(path.join(MUSIC_DIR, f)));

  const sigs = files.map((f) => signature(tracks[f], f));
  const pairs = [];
  const consumed = new Set();

  for (let i = 0; i < sigs.length; i++) {
    if (consumed.has(sigs[i].file)) continue;
    for (let j = i + 1; j < sigs.length; j++) {
      if (consumed.has(sigs[j].file)) continue;
      if (!sameTrack(sigs[i], sigs[j])) continue;

      const a = path.join(MUSIC_DIR, sigs[i].file);
      const b = path.join(MUSIC_DIR, sigs[j].file);
      // On garde le plus ancien : c'est celui qui était déjà dans ta bibliothèque.
      const aTime = fs.statSync(a).mtimeMs;
      const bTime = fs.statSync(b).mtimeMs;
      const keep = aTime <= bTime ? sigs[i].file : sigs[j].file;
      const drop = keep === sigs[i].file ? sigs[j].file : sigs[i].file;

      pairs.push({ keep, drop });
      consumed.add(drop);
    }
  }

  if (pairs.length === 0) {
    console.log('Aucun doublon détecté.');
    return;
  }

  console.log(`${pairs.length} doublon(s) :\n`);
  for (const { keep, drop } of pairs) {
    console.log(`  comparer : ${keep}`);
    console.log(`  avec     : ${drop}\n`);
  }

  console.log('Aucun fichier ni fiche n’a été modifié. Confirme les paires dans Songless.');
}

main();
