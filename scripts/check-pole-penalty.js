// scripts/check-pole-penalty.js
//
// Controlla la griglia di partenza REALE delle ultime gare: fonte principale
// OpenF1 (starting_grid della qualifica, penalità già applicate, pubblicata
// prima della gara), ripiego Jolpica (campo "grid" dei risultati di gara;
// prima era f1api.dev, eliminato il 2026-10-26).
// Se il pilota che ha
// ottenuto la pole in qualifica non è partito P1 in griglia (penalità), lo
// segnala aggiungendo un campo "penaltyNote" alla entry corrispondente in
// data.json — la pole resta assegnata al più veloce in qualifica (invariata),
// si aggiunge solo un avviso sintetico su chi è partito davanti per davvero.
// Dal 2026-12-30 l'avviso si mette anche se il pilota in pole non è partito
// (come Leclerc a Monaco 2021), quando arrivano i risultati di gara.
//
// Uso manuale: node scripts/check-pole-penalty.js

const fs = require('fs');
const path = require('path');
const { matchCircuitById } = require('./lib/f1-mapping');
const { loadSeasonCalendar } = require('./lib/season-calendar');
const { jolpicaRaces } = require('./lib/jolpica');
const { writeStatus } = require('./lib/status');
const { HttpError } = require('./lib/http');
const { openf1Json, openf1Sessions: openf1SeasonSessions, CIRCUIT_MAP } = require('./lib/openf1');
const { surnameKey, knownDriverNames, siteDriverName } = require('./lib/driver-names');
const { poleDidNotStart } = require('./lib/gp-data');

// Nome di chi parte davanti come sul resto del sito ("Andrea Kimi Antonelli",
// non "Kimi Antonelli" di OpenF1): fino al 2026-11-10 la nota usava il nome
// della fonte.
let siteNames = null;
const frontName = (first, last) => siteDriverName({ first_name: first, last_name: last }, siteNames || (siteNames = knownDriverNames())) || null;

// Griglia da OpenF1: { poleGrid, frontRowName } del pilota in pole registrato, o
// null se OpenF1 non ha (ancora) la griglia.
async function gridFromOpenF1(session, poleDriver) {
    let grid;
    try { grid = await openf1Json(`https://api.openf1.org/v1/starting_grid?session_key=${session.session_key}`); }
    catch (err) { if (err.status === 404) return null; throw err; }
    if (!grid.length) return null;
    const drivers = await openf1Json(`https://api.openf1.org/v1/drivers?session_key=${session.session_key}`);
    const byNumber = new Map(drivers.map(d => [d.driver_number, d]));
    const pole = grid.find(g => surnameKey(byNumber.get(g.driver_number)?.last_name) === surnameKey(poleDriver));
    const front = grid.find(g => g.position === 1);
    if (!pole || !front) return null;
    const f = byNumber.get(front.driver_number) || {};
    return { poleGrid: pole.position, frontRowName: frontName(f.first_name, f.last_name) };
}

const DATA_JSON_PATH = path.join(__dirname, '..', 'data.json');
const CALENDAR_JSON_PATH = path.join(__dirname, '..', 'calendar.json');

// Quante delle ultime gare già disputate ricontrollare a ogni run: coprono un
// run saltato o un 404 temporaneo senza riscaricare l'intera stagione.
const RECENT_RACES = 3;

// Dopo la gara l'API può dare 404 per ore prima di pubblicare i risultati.
// Entro questa finestra non è un errore: si riprova al run successivo.
const PENDING_GRACE_HOURS = 72;

// Controlla la penalità di un singolo round. Ritorna true se currentData
// (in memoria) è cambiato. Il circuito viene dal calendario (/current), così
// OpenF1 si può interrogare anche se Jolpica non ha ancora i risultati.
async function checkRound(season, race, currentData, openf1Sessions, savedCalendar) {
    const round = race.round;
    const mappedCircuit = race.circuit;
    const year = parseInt(season, 10);
    if (!year || isNaN(year)) {
        throw new Error(`Anno stagione non valido: "${season}"`);
    }
    console.log(`Round ${round} (${mappedCircuit}):`);

    // --- Carica la entry già scritta da update-poles.js per questo anno+circuito ---
    const entry = currentData.find(d => d.year === year && d.circuit === mappedCircuit);
    if (!entry) {
        console.log(`Nessuna entry in data.json per ${year} - ${mappedCircuit} (la qualifica non è ancora stata registrata?). Nessuna azione.`);
        return false;
    }

    // Non partito: nella griglia di partenza risulta ancora primo, lo dicono
    // solo i risultati di gara.
    const saved = Number(savedCalendar?.season) === year ? savedCalendar.races.find(r => r.circuit === mappedCircuit) : null;
    if (poleDidNotStart(saved, entry)) {
        if (entry.penaltyNote) {
            console.log(`${entry.driver} in pole ma non partito: nota già presente, lasciata com'è.`);
            return false;
        }
        entry.penaltyNote = 'Pole in qualifica, ma non partito in gara.';
        console.log(`🚩 ${entry.driver} in pole ma non partito (${year} - ${mappedCircuit}): nota aggiunta.`);
        return true;
    }

    // 1. OpenF1 (principale)
    const session = (openf1Sessions || []).find(s => CIRCUIT_MAP[s.circuit_short_name] === mappedCircuit);
    if (session) {
        try {
            const g = await gridFromOpenF1(session, entry.driver);
            if (g) {
                console.log(`   griglia da OpenF1: ${entry.driver} parte ${g.poleGrid}°`);
                return applyGrid(entry, year, mappedCircuit, g);
            }
        } catch (err) {
            console.warn(`   ⚠️  OpenF1: ${err.message} - uso Jolpica.`);
        }
    }

    // 2. Jolpica (ripiego): griglia dai risultati di gara.
    const path = `${season}/${round}/results`;
    console.log(`   Jolpica: ${path}`);
    const [j] = await jolpicaRaces(path);
    const results = j && matchCircuitById(j.Circuit?.circuitId) === mappedCircuit ? j.Results : [];
    if (!results.length) throw new HttpError(404, `https://api.jolpi.ca/ergast/f1/${path}`);
    const poleRow = results.find(r => surnameKey(r.Driver.familyName) === surnameKey(entry.driver));
    if (!poleRow) {
        console.log(`⚠️  Pilota "${entry.driver}" (pole in qualifica) non trovato tra i risultati di gara. Impossibile verificare la griglia di partenza. Nessuna azione.`);
        return false;
    }
    const front = results.find(r => r.grid === '1');
    return applyGrid(entry, year, mappedCircuit, {
        poleGrid: parseInt(poleRow.grid, 10),
        frontRowName: front ? frontName(front.Driver.givenName, front.Driver.familyName) : null,
    });
}

function applyGrid(entry, year, mappedCircuit, grid) {
    if (!grid) return false;
    const { poleGrid, frontRowName } = grid;
    if (!Number.isInteger(poleGrid)) {
        console.log(`Posizione in griglia di ${entry.driver} non leggibile (${poleGrid}): nessuna azione.`);
        return false;
    }
    if (!frontRowName || poleGrid === 1) {
        // Nessuna penalità: il pilota in pole è partito davanti. Rimuovi un eventuale
        // avviso stale (non dovrebbe succedere, ma per sicurezza).
        if (entry.penaltyNote) {
            delete entry.penaltyNote;
            console.log(`Nessuna penalità: rimosso un penaltyNote obsoleto per ${year} - ${mappedCircuit}.`);
            return true;
        }
        console.log(`Nessuna penalità per ${entry.driver} (${year} - ${mappedCircuit}): partito regolarmente P1. Nessuna azione.`);
        return false;
    }

    // Una nota già presente (spesso scritta a mano con il motivo preciso) non
    // si sovrascrive con quella generica.
    if (entry.penaltyNote) {
        console.log(`Pilota in pole partito ${poleGrid}°: nota già presente, lasciata com'è.`);
        return false;
    }
    // Griglia 0 = partenza dalla pit lane (Jolpica): prima diventava "partito 0°".
    const where = poleGrid === 0 ? 'dalla pit lane' : `${poleGrid}° in griglia per una penalità`;
    const note = `Pole in qualifica, ma partito ${where}: il via al palo è stato di ${frontRowName}.`;
    entry.penaltyNote = note;
    console.log(`🚩 Penalità rilevata per ${entry.driver} (${year} - ${mappedCircuit}): ${note}`);
    return true;
}

async function main() {
    const { season, races } = await loadSeasonCalendar();

    const now = new Date();
    // Gara senza orario nel calendario: disputata dal giorno dopo la sua data.
    const raceStart = r => {
        const q = r.schedule?.race;
        if (!q?.date) return null;
        const d = q.time ? new Date(`${q.date}T${q.time}`) : new Date(`${q.date}T23:59:59Z`);
        return isNaN(d) ? null : d;
    };
    // Dalla qualifica in poi, non dalla gara (dal 2026-12-08): la griglia di
    // OpenF1 con le penalità esce prima del via, e il controllo parte anche
    // dal workflow del calendario appena la griglia cambia (pole-pending.js
    // grid). Prima del via Jolpica non ha i risultati: il suo 404 rientra
    // nell'attesa qui sotto (ore dal via negative).
    const qualyStart = r => {
        const q = r.schedule?.qualy;
        if (!q?.date) return null;
        const d = new Date(`${q.date}T${q.time || '23:59:59Z'}`);
        return isNaN(d) ? null : d;
    };
    const recent = races
        .filter(r => { const d = qualyStart(r) || raceStart(r); return d && d <= now; })
        .sort((a, b) => a.round - b.round)
        .slice(-RECENT_RACES);
    if (recent.length === 0) {
        console.log('Nessuna gara ancora disputata nella stagione corrente. Nessuna azione.');
        return;
    }

    const currentData = JSON.parse(fs.readFileSync(DATA_JSON_PATH, 'utf-8'));
    const savedCalendar = fs.existsSync(CALENDAR_JSON_PATH) ? JSON.parse(fs.readFileSync(CALENDAR_JSON_PATH, 'utf-8')) : null;
    let openf1Sessions = null;
    try {
        openf1Sessions = (await openf1SeasonSessions(season)).filter(s => s.session_name === 'Qualifying');
    } catch (err) {
        console.warn(`⚠️  OpenF1 non disponibile (${err.message}): griglia da Jolpica.`);
    }
    let changed = false;
    const errors = [];
    for (const race of recent) {
        try {
            if (await checkRound(season, race, currentData, openf1Sessions, savedCalendar)) changed = true;
        } catch (err) {
            const hoursSince = raceStart(race) ? (now - raceStart(race)) / 3600000 : 0;
            if (err instanceof HttpError && err.status === 404 && hoursSince < PENDING_GRACE_HOURS) {
                console.warn(`⏳ Round ${race.round}: risultati di gara non ancora pubblicati (404, gara conclusa ${hoursSince.toFixed(1)}h fa): riproverò al prossimo run.`);
            } else {
                console.error(`❌ Round ${race.round}: ${err.message}`);
                errors.push(`round ${race.round}: ${err.message}`);
            }
        }
    }

    if (changed) {
        fs.writeFileSync(DATA_JSON_PATH, JSON.stringify(currentData, null, 2) + '\n', 'utf-8');
        console.log(`✅ data.json aggiornato: ${DATA_JSON_PATH}`);
    }

    if (errors.length > 0) throw new Error(errors.join(' | '));
}

main()
    .then(() => writeStatus('penalty', true))
    .catch(err => {
        console.error('❌ Errore durante il controllo penalità:', err.message);
        writeStatus('penalty', false, err.message);
        process.exit(1);
    });
