// scripts/lib/winter-tests.js
//
// Test invernali (dal 2026-12-28, per le stagioni dal 2027): giornate, tempi e
// giri di ogni pilota, salvati in calendar.json ("tests") e a fine stagione in
// history/{anno}.json. Il sito li mostra al posto del "Prossimo GP" nella
// settimana dei test e in cima al Calendario; non entrano mai in pole,
// statistiche, classifiche e passo gara.
//
// Fonte OpenF1: il meeting si chiama "Pre-Season Testing" e ogni giornata è una
// sessione "Day 1", "Day 2"... di circa nove ore (Jolpica non ha i test). La
// mescola delle gomme non si mostra: OpenF1 dà "MEDIUM" sia per la C3 sia per
// la C4, e per un giro migliore su cinque non la sa.
//
// Usato da update-calendar.js e build-history.js (dati), session-clock.js
// (giornata finita?) e notify-tests.js (notifica a fine sessione di test).
//
// tests = [{
//   circuit, weekendStart, date,           primo e ultimo giorno
//   trackKm,                               se nota, per i chilometri
//   colors: { scuderia: "#RRGGBB" },
//   schedule: { day1: { date, time, minutes }, ... },   time null = orario non ancora ufficiale
//   results: { day1: [{ position, driver, team, time, laps }] o null, ... }
// }]

const { openf1Json, openf1Meetings, openf1Sessions, CIRCUIT_MAP } = require('./openf1');
const { CIRCUIT_INFO } = require('./weather');
const { matchTeam } = require('./f1-mapping');
const { siteDriverName } = require('./driver-names');
const { fmtLap } = require('./openf1-results');

const MINUTE = 60000, HOUR = 60 * MINUTE;
const FIRST_SEASON = 2027;
// Lunghezza del tracciato, solo dove si fanno i test: altrove niente chilometri.
const TRACK_KM = { 'Bahrain (Sakhir)': 5.412, 'Barcellona': 4.657 };
// Silenzio della direzione gara dopo il quale la giornata conta come finita.
const QUIET_MINUTES = 20;
// Minuti dopo la fine prevista: da qui si salvano i risultati che ci sono,
// anche senza un segnale chiaro di fine (l'orologio lancia comunque dopo due
// ore e mezza, vedi decide in session-clock.js).
const FORCE_MINUTES = 150;
// I risultati di una giornata si rileggono per due giorni, poi restano salvati.
const RECHECK_HOURS = 48;

// Righe di un elenco di OpenF1; 404 = nessun dato.
const rowsOf = query => openf1Json(`https://api.openf1.org/v1/${query}`)
    .catch(err => { if (err.status === 404) return []; throw err; });

// Fine prevista di una giornata. Senza orario ufficiale le 16:00 UTC, quella di
// tutte le giornate in Bahrain dal 2024 al 2026.
const dayEnd = day => (day.time
    ? Date.parse(`${day.date}T${day.time}`) + day.minutes * MINUTE
    : Date.parse(`${day.date}T16:00:00Z`));

// OpenF1 inserisce i test con ore provvisorie, e finché è così anche il fuso è
// sbagliato (il 28 dicembre 2026 +04:00 per il Bahrain, che è a +03:00): si
// salva solo il giorno.
function hasOfficialTime(session, circuit) {
    const tz = CIRCUIT_INFO[circuit]?.tz;
    if (!tz || !session.gmt_offset) return true;
    const real = new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: 'longOffset' })
        .formatToParts(new Date(session.date_start)).find(p => p.type === 'timeZoneName').value.slice(3) || '+00:00';
    return session.gmt_offset.replace(/^(?=\d)/, '+').slice(0, 6) === real;
}

// La giornata è finita e i risultati sono completi? { ready, why }. session =
// sessione di OpenF1, da controllare dopo la sua fine prevista.
//
// Il segnale delle altre sessioni, "SESSION FINISHED", qui la sera manca in 8
// giornate su 12 (2024-2026): dopo l'ultima bandiera rossa si provano partenze
// e procedure, e poi più niente. Si guarda quindi che l'ultimo segnale non sia
// una partenza o una ripresa e che la direzione gara taccia da 20 minuti. Le
// due giornate prolungate di un'ora (26 febbraio 2025, 13 febbraio 2026) alla
// fine prevista risultavano partite.
async function testDayState(session) {
    const key = `session_key=${session.session_key}`;
    const messages = (await rowsOf(`race_control?${key}`)).sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const signal = messages.filter(m => /^SESSION /.test(m.message)).pop()?.message || '';
    if (/START|WILL (BE )?RESUME|WILL END/.test(signal) && !/ NOT /.test(signal)) return { ready: false, why: 'non è ancora finita' };
    const last = messages.length ? Date.parse(messages[messages.length - 1].date) : 0;
    if (Date.now() - last < QUIET_MINUTES * MINUTE) return { ready: false, why: `in pista fino alle ${new Date(last).toISOString().slice(11, 16)} UTC, aspetto che sia finita davvero` };

    const results = await rowsOf(`session_result?${key}`);
    if (!results.length) return { ready: false, why: 'risultati non ancora pubblicati su OpenF1' };
    // Completi se arrivano agli ultimi giri: number_of_laps è il numero
    // dell'ultimo giro del pilota.
    const from = new Date(Date.parse(session.date_end) - HOUR).toISOString();
    const lapsOf = new Map(results.map(r => [r.driver_number, r.number_of_laps || 0]));
    if ((await rowsOf(`laps?${key}&date_start>=${from}`)).some(l => l.lap_number > (lapsOf.get(l.driver_number) || 0))) {
        return { ready: false, why: 'risultati ancora parziali su OpenF1' };
    }
    return { ready: true, why: 'giornata finita, risultati pubblicati' };
}

// Tempi e giri di una giornata: { rows, colors }, o null se non ci sono. Prima
// chi ha un tempo; chi non ha girato non compare (OpenF1 lo elenca con 0 giri).
async function readDay(session, driverNames) {
    const results = (await rowsOf(`session_result?session_key=${session.session_key}`)).filter(r => r.number_of_laps > 0);
    if (!results.length) return null;
    const drivers = new Map((await rowsOf(`drivers?session_key=${session.session_key}`)).map(d => [d.driver_number, d]));
    const seconds = r => (typeof r.duration === 'number' ? r.duration : Infinity);
    const colors = {};
    const rows = results.sort((a, b) => seconds(a) - seconds(b) || b.number_of_laps - a.number_of_laps).map((r, i) => {
        const d = drivers.get(r.driver_number) || {};
        const team = matchTeam(d.team_name || '');
        if (d.team_colour) colors[team] = `#${d.team_colour.toUpperCase()}`;
        return {
            position: i + 1,
            driver: siteDriverName(d, driverNames) || `#${r.driver_number}`,
            team,
            time: seconds(r) < Infinity ? fmtLap(r.duration) : '-',
            laps: r.number_of_laps,
        };
    });
    return { rows, colors };
}

// I test di una stagione prima del primo GP, in ordine di data. saved = quelli
// già in calendar.json (stessa stagione): i loro risultati si tengono e, con
// OpenF1 chiusa (durante una giornata di test, o una sessione), restano com'erano.
async function loadWinterTests({ season, firstRaceDate, saved = [], driverNames }) {
    if (season < FIRST_SEASON) return [];
    const now = Date.now();
    let meetings, sessions;
    try {
        meetings = (await openf1Meetings(season)).filter(m => /testing/i.test(m.meeting_name) && !m.is_cancelled && !(m.date_start.slice(0, 10) > firstRaceDate));
        sessions = await openf1Sessions(season);
    } catch (err) {
        console.warn(`⚠️  Test invernali: OpenF1 non disponibile (${err.message}), restano quelli già salvati.`);
        return saved;
    }
    // I risultati si ritrovano per circuito e data: il numero del giorno può cambiare.
    const known = new Map(saved.flatMap(t => Object.entries(t.schedule).map(([key, day]) => [`${t.circuit}|${day.date}`, t.results[key]])));
    const colors = Object.assign({}, ...saved.map(t => t.colors));
    const tests = [];
    for (const m of meetings.sort((a, b) => a.date_start.localeCompare(b.date_start))) {
        const circuit = CIRCUIT_MAP[m.circuit_short_name] || m.circuit_short_name;
        const days = sessions.filter(s => s.meeting_key === m.meeting_key && !s.is_cancelled).sort((a, b) => a.date_start.localeCompare(b.date_start));
        if (!days.length) continue;
        const schedule = {}, results = {};
        for (const [i, s] of days.entries()) {
            const key = `day${/^Day (\d+)$/.exec(s.session_name)?.[1] || i + 1}`;
            const start = new Date(s.date_start).toISOString(), date = start.slice(0, 10);
            schedule[key] = hasOfficialTime(s, circuit)
                ? { date, time: `${start.slice(11, 19)}Z`, minutes: Math.round((Date.parse(s.date_end) - Date.parse(start)) / MINUTE) }
                : { date, time: null };
            const end = dayEnd(schedule[key]);
            const before = known.get(`${circuit}|${date}`) || null;
            results[key] = before;
            if (end > now || (before && now - end > RECHECK_HOURS * HOUR)) continue;
            const label = `Test invernali, giorno ${key.slice(3)}`;
            try {
                if (!before && now - end < FORCE_MINUTES * MINUTE) {
                    const { ready, why } = await testDayState(s);
                    if (!ready) { console.log(`⏳ ${label}: ${why}.`); continue; }
                }
                const day = await readDay(s, driverNames);
                if (!day) continue;
                if (JSON.stringify(day.rows) !== JSON.stringify(before)) console.log(`📥 ${label}: risultati da OpenF1${before ? ' (cambiati)' : ''}.`);
                results[key] = day.rows;
                Object.assign(colors, day.colors);
            } catch (err) {
                console.warn(`⚠️  ${label}: risultati OpenF1 non disponibili - ${err.message}`);
            }
        }
        const teams = [...new Set(Object.values(results).flatMap(rows => rows || []).map(r => r.team))].sort();
        tests.push({
            circuit,
            weekendStart: schedule[Object.keys(schedule)[0]].date,
            date: schedule[Object.keys(schedule).pop()].date,
            ...(TRACK_KM[circuit] ? { trackKm: TRACK_KM[circuit] } : {}),
            colors: Object.fromEntries(teams.filter(t => colors[t]).map(t => [t, colors[t]])),
            schedule,
            results,
        });
    }
    return tests;
}

// Tutte le giornate, in ordine: [{ test, key, day, rows }].
const testDays = tests => (tests || []).flatMap(test => Object.entries(test.schedule).map(([key, day]) => ({ test, key, day, rows: test.results[key] })));

module.exports = { loadWinterTests, testDayState, testDays, dayEnd };
