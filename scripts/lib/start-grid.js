// scripts/lib/start-grid.js
//
// Da dove è partito ogni pilota in gara (dal 2026-12-30): per i fatti e il
// racconto del GP (build-stats.js) e per il titolo della notifica
// (gp-title.js).
//
// Prima si usava la tabella Qualifiche del sito (results.qualy): è la griglia
// pubblicata dopo la qualifica, e non sa cosa cambia la domenica. Nel 2026 due
// fatti erano sbagliati: ad Austin Stroll era stato spostato in pit lane e chi
// gli stava dietro era salito di un posto (Bortoleto partiva 21°, non 22°), a
// Monaco Bortoleto era arrivato 11° dalla pit lane e non era citato.
//
// Due fonti:
//   1. Jolpica, qualche ora dopo la gara: la griglia ufficiale. Quando c'è vale
//      solo quella. Posto 0, o oltre l'ultimo = partito dalla pit lane;
//   2. OpenF1, subito dopo la gara: la prima posizione registrata di ogni
//      pilota, quasi un'ora prima del via, è il suo posto in griglia. Non sa di
//      chi finisce in pit lane all'ultimo momento: lo dirà Jolpica.
// Confrontate sulle 93 gare 2023-2026: uguali in 1897 casi su 1904, e gli altri
// 7 riguardano solo partenze dalla pit lane.

const { openf1Json } = require('./openf1');
const { openf1Race } = require('./race-control');
const { jolpicaJson, jolpicaDriver } = require('./jolpica');
const { matchCircuitById } = require('./f1-mapping');
const { knownDriverNames, surnameKey } = require('./driver-names');

const PIT_LANE = 'pit lane';

// Griglia ufficiale: pilota (nome del sito) -> posto o PIT_LANE. null se
// l'ultima gara che ha Jolpica non è ancora questa. round: solo per ricavare a
// mano la griglia di un GP passato.
async function officialGrid(season, race, round) {
    const last = (await jolpicaJson(`${season}/${round}/results.json?limit=100`)).MRData.RaceTable.Races[0];
    if (!last?.Results?.length || matchCircuitById(last.Circuit?.circuitId) !== race.circuit) return null;
    const names = knownDriverNames(race.results.race.map(r => r.driver));
    return new Map(last.Results.map(r => {
        const slot = Number(r.grid);
        return [jolpicaDriver(r.Driver, names), slot >= 1 && slot <= last.Results.length ? slot : PIT_LANE];
    }));
}

// La stessa griglia da OpenF1, senza le partenze dalla pit lane.
async function openf1Grid(season, race) {
    const { key, start, names } = await openf1Race(season, race.circuit, race.results.race);
    // Fino a due minuti dopo l'orario previsto: c'è ancora il giro di formazione.
    const until = new Date(start + 2 * 60000).toISOString().slice(0, 19);
    const rows = await openf1Json(`https://api.openf1.org/v1/position?session_key=${key}&date<${until}`);
    const grid = new Map();
    rows.sort((a, b) => a.date.localeCompare(b.date)).forEach(r => {
        if (!grid.has(names[r.driver_number])) grid.set(names[r.driver_number], r.position);
    });
    if (!grid.size) throw new Error('nessuna posizione prima del via');
    return grid;
}

// { grid, official } da salvare con il GP: grid = pilota -> posto in griglia,
// PIT_LANE, o null se non si sa (o se non è partito e un posto non ce l'ha).
async function startGrid(season, race, round = 'last') {
    let official = null;
    try {
        official = await officialGrid(season, race, round);
    } catch (err) {
        console.warn(`⚠️  ${race.circuit}: griglia ufficiale da Jolpica non disponibile (${err.message}).`);
    }
    const found = official || await openf1Grid(season, race);
    const slotOf = r => {
        const slot = found.get(r.driver) ?? null;
        return slot === PIT_LANE && r.retired === 'Non partito' ? null : slot;
    };
    const order = slot => (slot === null ? 99 : slot === PIT_LANE ? 98 : slot);
    const rows = race.results.race.map(r => [r.driver, slotOf(r)]).sort((a, b) => order(a[1]) - order(b[1]));
    return { grid: Object.fromEntries(rows), official: !!official };
}

// Funzione pilota -> { position, pit }, o undefined se non si sa da dove è
// partito. Chi parte dalla pit lane conta come ultimo. Senza grid (GP salvati
// prima del 2026-12-30, fonti che non rispondono) vale la tabella Qualifiche.
function startOf(race, grid) {
    if (!grid) return driver => (race.results?.qualy || []).find(q => surnameKey(q.driver) === surnameKey(driver));
    const slots = Object.entries(grid);
    const last = slots.length - slots.filter(([, slot]) => slot === PIT_LANE).length + 1;
    return driver => {
        const slot = slots.find(([name]) => surnameKey(name) === surnameKey(driver))?.[1];
        return slot === PIT_LANE ? { position: last, pit: true } : slot ? { position: slot } : undefined;
    };
}

module.exports = { PIT_LANE, startGrid, startOf };
