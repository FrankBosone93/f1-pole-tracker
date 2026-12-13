// scripts/lib/telemetry-split.js
//
// Telemetria per il sito divisa in file piccoli (dal 2026-12-13): il sito non
// scarica più telemetry.json all'apertura (1,7 MB, 197 KB compressi, il 75%
// dei dati dell'apertura, che servivano solo aprendo la vista Telemetria).
//   - telemetry/index.json: per stagione e circuito pilota, squadra, tempo e
//     gomma del giro di pole (senza i campioni), più il file di ogni circuito
//     ("files"), ~1,4 KB compressi. Basta alle schede delle qualifiche e a
//     sapere dove c'è la telemetria.
//   - telemetry/<circuito>.json: i campioni del giro di pole di tutte le
//     stagioni di quel circuito (2-9,5 KB compressi), scaricati dal sito
//     appena si sceglie il circuito, così il confronto tra anni non chiede
//     altri download.
// telemetry.json resta la fonte per gli script (build-stats, notifiche,
// pole-pending): questi file si ricavano da lì, a ogni scrittura di
// build-telemetry.js. Si riscrivono solo se cambiano (niente commit inutili).
//
// A mano: node scripts/lib/telemetry-split.js

const fs = require('fs');
const path = require('path');
const { circuitSlug } = require('./openf1');

const ROOT = path.join(__dirname, '..', '..');
const DIR = path.join(ROOT, 'telemetry');

function writeIfChanged(file, content) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === content) return false;
    fs.writeFileSync(file, content, 'utf-8');
    return true;
}

function splitTelemetry(telemetry) {
    const seasons = (telemetry && telemetry.seasons) || {};
    const index = { seasons: {}, files: {} };
    const byCircuit = {};
    for (const [season, value] of Object.entries(seasons)) {
        for (const [name, entry] of Object.entries((value && value.circuits) || {})) {
            const { samples, ...rest } = entry;
            (index.seasons[season] ||= { circuits: {} }).circuits[name] = rest;
            if (Array.isArray(samples)) (byCircuit[name] ||= {})[season] = { samples };
        }
    }
    fs.mkdirSync(DIR, { recursive: true });
    const keep = new Set(['index.json']);
    let changed = 0;
    for (const [name, bySeason] of Object.entries(byCircuit)) {
        const file = `${circuitSlug(name)}.json`;
        keep.add(file);
        index.files[name] = `telemetry/${file}`;
        if (writeIfChanged(path.join(DIR, file), JSON.stringify({ circuit: name, seasons: bySeason }) + '\n')) changed++;
    }
    // updatedAt solo se cambia qualcosa: con la data a ogni giro l'indice
    // cambierebbe sempre.
    const indexFile = path.join(DIR, 'index.json');
    let previous = null;
    try { previous = JSON.parse(fs.readFileSync(indexFile, 'utf-8')); } catch (e) { /* primo giro */ }
    const same = previous && JSON.stringify({ seasons: previous.seasons, files: previous.files }) === JSON.stringify(index);
    if (!same || changed) {
        writeIfChanged(indexFile, JSON.stringify({ updatedAt: telemetry.updatedAt || new Date().toISOString(), ...index }) + '\n');
    }
    // File di circuiti non più presenti nella telemetria.
    for (const f of fs.readdirSync(DIR)) if (f.endsWith('.json') && !keep.has(f)) fs.unlinkSync(path.join(DIR, f));
    return { circuits: Object.keys(byCircuit).length, changed };
}

module.exports = { splitTelemetry };

if (require.main === module) {
    const telemetry = JSON.parse(fs.readFileSync(path.join(ROOT, 'telemetry.json'), 'utf-8'));
    const r = splitTelemetry(telemetry);
    console.log(`telemetry/: ${r.circuits} circuiti, ${r.changed} file riscritti.`);
}
