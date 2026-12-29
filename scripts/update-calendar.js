// scripts/update-calendar.js
//
// Aggiorna calendar.json: calendario della stagione IN CORSO (rilevata da
// sola, quindi passa all'anno nuovo appena il suo calendario è pubblicato)
// con orari ufficiali di ogni sessione, vincitore e risultati completi di
// prove libere (solo GP in evidenza), Qualifiche Sprint e Sprint, qualifiche
// e gara.
//
// Fonti: calendario da lib/season-calendar.js (OpenF1, ripiego Jolpica);
// risultati da OpenF1 (lib/openf1-results.js), ripiego Jolpica per qualifica
// e gara (Jolpica non ha le prove libere). f1api.dev, la fonte di prima, è
// stata eliminata il 2026-10-26 (orari sbagliati, risultati in ritardo di
// giorni, penalità mancanti). Le Sprint (dal 2026-11-08) vengono solo da
// OpenF1, vedi SPRINT_SESSIONS. Con i test invernali (dal 2026-12-28, per le
// stagioni dal 2027): lib/winter-tests.js.
//
// Uso manuale: node scripts/update-calendar.js

const fs = require('fs');
const path = require('path');
const { matchCircuitById } = require('./lib/f1-mapping');
const { writeStatus } = require('./lib/status');
const { openf1Sessions, CIRCUIT_MAP } = require('./lib/openf1');
const { loadSeasonCalendar } = require('./lib/season-calendar');
const { jolpicaRaces, jolpicaRaceRows, jolpicaQualyRows } = require('./lib/jolpica');
const { knownDriverNames } = require('./lib/driver-names');
const { openf1PracticeResults, openf1RaceResults, openf1QualyResults } = require('./lib/openf1-results');
const { checkSprintWithJolpica } = require('./lib/sprint-check');
const { keepTyres } = require('./lib/session-tyres');
const { loadWinterTests } = require('./lib/winter-tests');

// Sessioni della stagione da OpenF1 (per i risultati). Se OpenF1 non
// risponde (es. sessione in corso): lista vuota, e i risultati arrivano da
// Jolpica o restano quelli già salvati.
async function loadOpenF1Sessions(season) {
    try {
        return await openf1Sessions(season);
    } catch (err) {
        console.warn(`⚠️  Sessioni OpenF1 non disponibili (${err.message}): risultati da Jolpica o in cache.`);
        return [];
    }
}

// Risultati di un round da Jolpica (ripiego), solo se il circuito coincide.
async function jolpicaRound(season, round, circuit, kind) {
    try {
        const [race] = await jolpicaRaces(`${season}/${round}/${{ race: 'results', qualy: 'qualifying', sprint: 'sprint' }[kind]}`);
        if (!race || matchCircuitById(race.Circuit?.circuitId) !== circuit) return null;
        return race;
    } catch (err) {
        console.warn(`⚠️  ${circuit}: ${kind} Jolpica non disponibile - ${err.message}`);
        return null;
    }
}

const CALENDAR_JSON_PATH = path.join(__dirname, '..', 'calendar.json');
// Prove libere e gara da OpenF1: vedi lib/openf1-results.js.
const PRACTICE_SESSION_NAMES = { fp1: 'Practice 1', fp2: 'Practice 2', fp3: 'Practice 3' };
// Weekend sprint (dal 2026-11-08): risultati per tutte le gare della stagione,
// come qualifica e gara (non solo per il GP in evidenza come le prove libere).
// Qualifiche Sprint come la qualifica: griglia di partenza della Sprint, con *
// per chi è arretrato per penalità (OpenF1 starting_grid della sessione).
// Sprint come la gara, da OpenF1 controllata con Jolpica (penalità date dopo
// la Sprint e piloti che OpenF1 non ha: lib/sprint-check.js). Qualifiche
// Sprint solo da OpenF1 (Jolpica non le ha). Se OpenF1 non risponde si
// riprova al run successivo. Chiave = quella di schedule;
// nome della sessione = session_name di OpenF1. La pole del sito (data.json,
// sezione Qualifiche) resta sempre e solo quella della qualifica del GP.
const SPRINT_SESSIONS = [
    ['sprintQualy', 'Sprint Qualifying', 'Qualifiche Sprint', openf1QualyResults],
    ['sprintRace', 'Sprint', 'Sprint', openf1RaceResults],
];

// Le penalità post-gara possono arrivare anche giorni dopo: i risultati
// OpenF1 di una gara si ricontrollano per una settimana, poi restano in cache.
const RACE_RECHECK_DAYS = 7;
// node scripts/update-calendar.js --refresh-race: ricontrolla da OpenF1 tutte
// le gare della stagione, anche quelle oltre i 7 giorni (es. dopo una
// modifica alla conversione dei risultati).
const FORCE_RACE_REFRESH = process.argv.includes('--refresh-race');

async function main() {
    const { season, source, races } = await loadSeasonCalendar(null, { learn: true });
    console.log(`Stagione corrente: ${season} (${races.length} gare, calendario ${{ openf1: 'da OpenF1', jolpica: 'da Jolpica', saved: 'già salvato' }[source]})`);

    // Calendario già presente: riusiamo i risultati già scaricati in run
    // precedenti invece di riscaricarli ogni volta (una volta disputata una
    // sessione i suoi risultati non cambiano più).
    let existingCalendar = null;
    if (fs.existsSync(CALENDAR_JSON_PATH)) {
        existingCalendar = JSON.parse(fs.readFileSync(CALENDAR_JSON_PATH, 'utf-8'));
    }
    // Chiave = circuito, NON numero di round: l'API può rinumerare il
    // calendario a stagione in corso (successo nel 2026: Sepang inserita come
    // round 16, Singapore passata da 16 a 17) e i risultati in cache
    // finirebbero attribuiti alla gara sbagliata. Un circuito compare una
    // sola volta per stagione, quindi è una chiave stabile.
    // Solo per la STESSA stagione: al cambio d'anno (a gennaio, quando OpenF1
    // ha già il calendario nuovo) i risultati della stagione precedente
    // finirebbero sulle gare del nuovo anno ancora da correre, con i
    // vincitori dell'anno prima (e l'archiviazione considererebbe conclusa
    // la stagione appena iniziata).
    const existingByCircuit = new Map();
    const sameSeason = existingCalendar && Number(existingCalendar.season) === Number(season);
    if (existingCalendar && !sameSeason) console.log(`Nuova stagione: i risultati in cache del ${existingCalendar.season} non si riusano per il ${season}.`);
    if (sameSeason && Array.isArray(existingCalendar.races)) {
        existingCalendar.races.forEach(r => existingByCircuit.set(r.circuit, r));
    }

    const now = new Date();
    const driverNames = knownDriverNames();
    // Colori ufficiali delle scuderie nella stagione (dal 2026-12-29), per le
    // tabelle dei risultati: valgono gli ultimi pubblicati da OpenF1.
    const colors = { ...(sameSeason && existingCalendar.colors) };
    const openf1Sessions = await loadOpenF1Sessions(season);
    const todayStr = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');

    // GP in evidenza (stessa logica di determineFeaturedRace() in index.html):
    // il prossimo GP con data >= oggi, oppure l'ultimo disputato se la
    // stagione è finita. Solo per questa gara conserviamo i risultati delle
    // prove libere (fp1/fp2/fp3) - il sito li mostra soltanto lì, per le gare
    // precedenti non servono più a nessuno e appesantirebbero solo il file.
    const racesWithDate = races.map(r => ({ round: r.round, date: r.schedule?.race?.date || null }));
    const upcomingRace = racesWithDate.find(r => r.date && r.date >= todayStr);
    let featuredRound = upcomingRace?.round;
    if (featuredRound === undefined) {
        const pastRaces = racesWithDate.filter(r => r.date).sort((a, b) => b.date.localeCompare(a.date));
        featuredRound = pastRaces.length > 0 ? pastRaces[0].round : null;
    }

    const calendarRaces = [];

    for (const race of races) {
        const round = race.round;
        const mappedCircuit = race.circuit;
        // Orari ufficiali UTC di ogni sessione: la conversione al fuso
        // italiano (ora legale compresa) avviene nel sito, in index.html.
        const schedule = race.schedule;

        const date = schedule.race?.date || race.date || null;
        // Inizio del weekend di gara (venerdì delle prove libere), usato dal
        // sito per decidere quando mostrare di default questo circuito invece
        // dell'ultimo GP disputato.
        const weekendStart = schedule.fp1?.date || schedule.qualy?.date || date;

        const existingRace = existingByCircuit.get(mappedCircuit);

        let winner = null;
        const results = { fp1: null, fp2: null, fp3: null, sprintQualy: null, sprintRace: null, qualy: null, race: null };

        // Gara: OpenF1 come fonte principale, Jolpica come ripiego (vedi
        // openf1RaceResults). raceSource dice da dove vengono i risultati
        // salvati: quelli non OpenF1 (anche se già in cache) vengono
        // sostituiti appena OpenF1 li ha, e quelli OpenF1 si ricontrollano
        // per RACE_RECHECK_DAYS giorni (penalità post-gara).
        const cachedRaceResults = existingRace?.results?.race;
        const raceStart = race.schedule?.race?.date ? new Date(`${race.schedule.race.date}T${race.schedule.race.time || '23:59:59Z'}`) : null;
        const raceIsPast = raceStart && raceStart <= now;
        let raceSource = existingRace?.raceSource || (cachedRaceResults ? 'f1api' : null);
        if (cachedRaceResults) results.race = cachedRaceResults;
        const settled = !FORCE_RACE_REFRESH && cachedRaceResults && raceSource === 'openf1' && raceStart && (now - raceStart) > RACE_RECHECK_DAYS * 86400000;

        if (raceIsPast && !settled) {
            const session = openf1Sessions.find(s => s.session_name === 'Race'
                && CIRCUIT_MAP[s.circuit_short_name] === mappedCircuit && new Date(s.date_end) < now);
            let fromOpenF1 = null;
            if (session) {
                try { fromOpenF1 = await openf1RaceResults(session, driverNames, colors); }
                catch (err) { console.warn(`⚠️  ${mappedCircuit}: risultati gara OpenF1 non disponibili - ${err.message}`); }
            }
            if (fromOpenF1) {
                const key = rows => (rows || []).map(r => `${r.position}|${r.driver}|${r.time}|${r.retired}`).join(';');
                if (cachedRaceResults && key(cachedRaceResults) !== key(fromOpenF1)) {
                    if (raceSource === 'openf1') console.log(`🔁 ${mappedCircuit}: classifica di gara aggiornata da OpenF1 (es. penalità post-gara).`);
                    else {
                        const firstDiff = fromOpenF1.find((r, i) => !cachedRaceResults[i] || cachedRaceResults[i].driver !== r.driver);
                        console.log(`📥 ${mappedCircuit}: classifica di gara da OpenF1 al posto di ${raceSource || 'altra fonte'}${firstDiff ? ` (prima differenza: P${firstDiff.position} ${firstDiff.driver})` : ' (distacchi/formato)'}.`);
                    }
                } else if (!cachedRaceResults) {
                    console.log(`📥 ${mappedCircuit}: classifica di gara da OpenF1.`);
                }
                results.race = keepTyres(fromOpenF1, cachedRaceResults, true);
                raceSource = 'openf1';
            } else if (!cachedRaceResults) {
                // Ripiego: Jolpica.
                const j = await jolpicaRound(season, round, mappedCircuit, 'race');
                if (j && j.Results.length) {
                    results.race = jolpicaRaceRows(j, driverNames);
                    raceSource = 'jolpica';
                    console.log(`📥 ${mappedCircuit}: classifica di gara da Jolpica (OpenF1 non disponibile).`);
                }
            }
        }
        if (!results.race) raceSource = null;
        const winnerRow = (results.race || []).find(r => r.position === 1);
        if (winnerRow) winner = { driver: winnerRow.driver, team: winnerRow.team };

        // Prove libere e qualifiche: una richiesta per sessione, solo se non
        // già in cache e solo se la sessione è già passata (niente 404 inutili
        // per i weekend futuri).
        // Qualifica: come la gara, OpenF1 principale (qualySource) e Jolpica
        // ripiego; si ricontrolla per RACE_RECHECK_DAYS giorni.
        const cachedQualy = existingRace?.results?.qualy;
        let qualySource = existingRace?.qualySource || (cachedQualy ? 'f1api' : null);
        if (cachedQualy) results.qualy = cachedQualy;
        const qualyStart = schedule.qualy?.date ? new Date(`${schedule.qualy.date}T${schedule.qualy.time || '23:59:59Z'}`) : null;
        const qualySettled = !FORCE_RACE_REFRESH && cachedQualy && qualySource === 'openf1' && qualyStart && (now - qualyStart) > RACE_RECHECK_DAYS * 86400000;
        if (qualyStart && qualyStart <= now && !qualySettled) {
            const session = openf1Sessions.find(s => s.session_name === 'Qualifying'
                && CIRCUIT_MAP[s.circuit_short_name] === mappedCircuit && new Date(s.date_end) < now);
            let fromOpenF1 = null;
            if (session) {
                try { fromOpenF1 = await openf1QualyResults(session, driverNames, colors); }
                catch (err) { console.warn(`⚠️  ${mappedCircuit}: qualifica OpenF1 non disponibile - ${err.message}`); }
            }
            if (fromOpenF1) {
                fromOpenF1 = keepTyres(fromOpenF1, cachedQualy);
                if (JSON.stringify(cachedQualy) !== JSON.stringify(fromOpenF1)) {
                    const firstDiff = fromOpenF1.find((r, i) => !cachedQualy?.[i] || cachedQualy[i].driver !== r.driver);
                    console.log(`📥 ${mappedCircuit}: qualifica da OpenF1${cachedQualy && qualySource !== 'openf1' ? ` al posto di ${qualySource}` : ''}${firstDiff && cachedQualy ? ` (prima differenza: P${firstDiff.position} ${firstDiff.driver})` : ''}.`);
                }
                results.qualy = fromOpenF1;
                qualySource = 'openf1';
            } else if (!cachedQualy) {
                // Ripiego: Jolpica (ordine di qualifica, senza griglia).
                const j = await jolpicaRound(season, round, mappedCircuit, 'qualy');
                if (j && j.QualifyingResults.length) {
                    results.qualy = jolpicaQualyRows(j, driverNames);
                    qualySource = 'jolpica';
                    console.log(`📥 ${mappedCircuit}: qualifica da Jolpica (OpenF1 non disponibile).`);
                }
            }
        }
        if (!results.qualy) qualySource = null;

        // Sprint: come qualifica e gara si ricontrollano per RACE_RECHECK_DAYS
        // giorni (penalità dopo la sessione), poi restano in cache.
        for (const [key, sessionName, label, fetchResults] of SPRINT_SESSIONS) {
            const cached = existingRace?.results?.[key];
            if (cached) results[key] = cached;
            const info = schedule[key];
            if (!info?.date) continue; // weekend senza sprint
            const start = new Date(`${info.date}T${info.time || '23:59:59Z'}`);
            if (isNaN(start) || start > now) continue; // ancora da disputare
            if (cached && !FORCE_RACE_REFRESH && (now - start) > RACE_RECHECK_DAYS * 86400000) continue;
            const session = openf1Sessions.find(s => s.session_name === sessionName
                && CIRCUIT_MAP[s.circuit_short_name] === mappedCircuit && new Date(s.date_end) < now);
            if (!session) continue;
            try {
                let rows = await fetchResults(session, driverNames, colors);
                if (rows && key === 'sprintRace') {
                    const checked = checkSprintWithJolpica(rows, await jolpicaRound(season, round, mappedCircuit, 'sprint'), driverNames);
                    if (checked.changes.length) console.log(`🔧 ${mappedCircuit}: Sprint corretta con Jolpica - ${checked.changes.join('; ')}`);
                    rows = checked.rows;
                }
                if (rows) rows = keepTyres(rows, cached, key === 'sprintRace');
                if (rows && JSON.stringify(rows) !== JSON.stringify(cached)) {
                    console.log(`📥 ${mappedCircuit}: ${label} da OpenF1${cached ? ' (classifica cambiata)' : ''}.`);
                    results[key] = rows;
                }
            } catch (err) {
                console.warn(`⚠️  ${mappedCircuit}: ${label} OpenF1 non disponibile - ${err.message}`);
            }
        }

        for (const key of ['fp1', 'fp2', 'fp3']) {
            // I risultati delle prove libere si scartano (anche se già in
            // cache da un run precedente) per ogni gara che non è più quella
            // in evidenza: il sito li nasconde comunque, quindi non ha senso
            // continuare a scaricarli/conservarli. Così calendar.json si
            // alleggerisce da solo non appena un GP "passa il turno".
            if ((key === 'fp1' || key === 'fp2' || key === 'fp3') && round !== featuredRound) {
                continue;
            }
            const cached = existingRace?.results?.[key];
            if (cached) results[key] = cached;
            const sessionInfo = schedule[key];
            // Orario assente ma data nota (visto su Sepang 2026, round 16):
            // la sessione conta come disputata dal giorno dopo la sua data.
            if (!sessionInfo?.date) continue; // sessione non prevista in questo weekend
            const sessionStart = new Date(`${sessionInfo.date}T${sessionInfo.time || '23:59:59Z'}`);
            if (isNaN(sessionStart) || sessionStart > now) continue; // ancora da disputare
            // Già salvate: non cambiano più. Se mancano le gomme si riprova per
            // qualche giorno.
            if (cached && (cached.some(r => r.tyres) || (now - sessionStart) > RACE_RECHECK_DAYS * 86400000)) continue;

            // Prove libere: solo OpenF1 (classifica ufficiale, di solito
            // pubblicata poco dopo la sessione; Jolpica non le ha). Se OpenF1
            // non risponde si riprova al run successivo.
            const session = openf1Sessions.find(s => s.session_name === PRACTICE_SESSION_NAMES[key]
                && CIRCUIT_MAP[s.circuit_short_name] === mappedCircuit && new Date(s.date_end) < now);
            if (session) {
                try {
                    results[key] = await openf1PracticeResults(session, driverNames, colors) || cached || null;
                    if (results[key]) console.log(`📥 ${mappedCircuit} ${key}: risultati da OpenF1`);
                } catch (err) {
                    console.warn(`⚠️  ${mappedCircuit} ${key}: risultati OpenF1 non disponibili - ${err.message}`);
                }
            }
        }

        calendarRaces.push({ round, circuit: mappedCircuit, raceName: race.raceName || '', date, weekendStart, winner, schedule, results, ...(raceSource ? { raceSource } : {}), ...(qualySource ? { qualySource } : {}) });
        console.log(`Round ${round} - ${mappedCircuit}: ${winner ? `${winner.driver} (${winner.team})` : 'da disputare'}`);
    }

    const tests = await loadWinterTests({ season: Number(season), firstRaceDate: calendarRaces[0].date, saved: (sameSeason && existingCalendar.tests) || [], driverNames });

    // Primo GP della stagione dopo (dal 2026-12-08), solo quando quella in
    // corso non ha più gare da correre: il riquadro "Prossimo GP" lo mostra
    // subito invece di restare sull'ultimo GP fino a gennaio, quando la
    // stagione nuova diventa quella in corso (currentSeason). Il resto del
    // sito (classifiche, statistiche, Calendario) resta sulla stagione in
    // corso. Se la stagione dopo non ha ancora un calendario, niente.
    let nextSeason = null;
    if (upcomingRace === undefined) {
        try {
            const next = await loadSeasonCalendar(Number(season) + 1, { learn: true });
            const first = next.races.slice().sort((a, b) => a.round - b.round)[0];
            const date = first.schedule.race?.date || first.date || null;
            nextSeason = {
                season: next.season,
                race: {
                    round: first.round, circuit: first.circuit, raceName: first.raceName || '', date,
                    weekendStart: first.schedule.fp1?.date || first.schedule.qualy?.date || date,
                    schedule: first.schedule,
                },
            };
            console.log(`Stagione ${season} finita: prossimo GP ${next.season} R${first.round} ${first.circuit} (${date}).`);
        } catch (err) {
            nextSeason = sameSeason ? existingCalendar.nextSeason || null : null;
            console.log(`Calendario ${Number(season) + 1} non ancora disponibile (${err.message}).`);
        }
    }

    const newCalendar = { season, updatedAt: new Date().toISOString(), races: calendarRaces, colors, ...(tests.length ? { tests } : {}), ...(nextSeason ? { nextSeason } : {}) };

    const isSame = existingCalendar &&
        existingCalendar.season === newCalendar.season &&
        JSON.stringify(existingCalendar.races) === JSON.stringify(newCalendar.races) &&
        JSON.stringify(existingCalendar.colors) === JSON.stringify(colors) &&
        JSON.stringify(existingCalendar.tests || []) === JSON.stringify(tests) &&
        JSON.stringify(existingCalendar.nextSeason || null) === JSON.stringify(newCalendar.nextSeason || null);

    if (isSame) {
        console.log('Nessuna modifica: il calendario era già aggiornato.');
        return;
    }

    fs.writeFileSync(CALENDAR_JSON_PATH, JSON.stringify(newCalendar, null, 2) + '\n', 'utf-8');
    console.log(`✅ calendar.json aggiornato (stagione ${season}).`);
}

main()
    .then(() => writeStatus('calendar', true))
    .catch(err => {
        console.error('❌ Errore durante l\'aggiornamento calendario:', err.message);
        writeStatus('calendar', false, err.message);
        process.exit(1);
    });
