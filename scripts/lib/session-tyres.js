// scripts/lib/session-tyres.js
//
// Gomme nei risultati delle sessioni (dal 2026-12-29): campo "tyres" di ogni
// riga di calendar.json e history/{anno}.json, una lettera per mescola (S soft,
// M medium, H hard, I intermedia, W da bagnato, ? sconosciuta):
//   - prove libere e qualifiche: la gomma del giro mostrato ("S");
//   - gara e Sprint: i treni usati, in ordine ("MHS" = due cambi).
// Fonte OpenF1, quindi dal 2023: le stagioni prima non hanno il campo.

const { openf1Json } = require('./openf1');

const LETTERS = { SOFT: 'S', MEDIUM: 'M', HARD: 'H', INTERMEDIATE: 'I', WET: 'W' };

// Soste: il giro prima di ogni giro di uscita dai box (is_pit_out_lap di
// /laps; il giro 1 è la partenza, anche dalla pit lane). Le soste di OpenF1
// /pit si aggiungono solo se non si possono verificare, cioè se il giro dopo
// non ha il tempo (Miami 2025: giri senza dati, soste giuste solo in /pit):
// con il giro dopo cronometrato e non di uscita dai box sono sbagliate.
// Melbourne 2026: Leclerc fermo al giro 18 invece del 25, a Stroll mancavano
// le soste dei giri 26, 34 e 39; Città del Messico 2026: 9 piloti fermi al
// giro 1. Tutto entro i giri completati: un giro di uscita mai finito non
// conta (Zandvoort 2025, Leclerc ritirato nel giro dopo la sosta del 52).
// Verificato sulle soste ufficiali (Jolpica) di otto gare, comprese le tre
// sopra e tre con bandiera rossa.
function pitLapsFrom(laps, pits, totalLaps, lapsDone = new Map()) {
    const lastLapOf = n => { const done = lapsDone.get(n); return typeof done === 'number' ? Math.min(done, totalLaps) : totalLaps; };
    const timed = new Set(laps.filter(l => typeof l.lap_duration === 'number').map(l => `${l.driver_number}:${l.lap_number}`));
    const pitIn = {}, pitOut = {};
    const add = (obj, n, lap) => (obj[n] = obj[n] || []).push(lap);
    for (const l of laps) {
        if (!l.is_pit_out_lap || l.lap_number < 2 || l.lap_number > lastLapOf(l.driver_number)) continue;
        add(pitOut, l.driver_number, l.lap_number);
        add(pitIn, l.driver_number, l.lap_number - 1);
    }
    for (const p of pits) {
        const n = p.driver_number, lap = p.lap_number;
        if (lap >= 1 && lap <= lastLapOf(n) && !timed.has(`${n}:${lap + 1}`)) add(pitIn, n, lap);
    }
    for (const obj of [pitIn, pitOut]) for (const n in obj) obj[n] = [...new Set(obj[n])].sort((a, b) => a - b);
    return { pitIn, pitOut };
}

// Stint di ogni pilota: numero -> [{ from, to, compound, age }] (age = giri che
// le gomme avevano già). OpenF1 ne ha di impossibili, sistemati dal 2026-12-26:
// - dopo la bandiera a scacchi (Spa 2026, Antonelli: Soft dal giro 45 di 44,
//   e nelle Statistiche "Medium → Hard → Soft" con una sosta sola): saltati;
// - che finiscono prima di cominciare (Monaco 2025, Tsunoda: Soft dal giro 1
//   al giro 0, poi Hard dal giro 1). Se il pilota si è fermato alla fine di
//   quel giro lo ha fatto con quelle gomme: lo stint dura un giro e il
//   successivo comincia da quello dopo. Altrimenti è un doppione (Sepang
//   2026, Piastri) e si salta.
function cleanStints(stints, pitIn, totalLaps) {
    const out = {}, nextFrom = {};
    for (const s of stints.slice().sort((a, b) => a.stint_number - b.stint_number)) {
        const n = s.driver_number;
        let { lap_start: from, lap_end: to } = s;
        if (nextFrom[n]) { from = Math.max(from, nextFrom[n]); nextFrom[n] = 0; }
        if (from > totalLaps) continue;
        if (to < from) {
            if (!(pitIn[n] || []).includes(from)) continue;
            to = from;
            nextFrom[n] = from + 1;
        }
        (out[n] = out[n] || []).push({ from, to, compound: s.compound || null, age: s.tyre_age_at_start });
    }
    return out;
}

// Gli stessi per il passo gara: numero -> [[primo giro, ultimo giro, mescola], ...].
const stintsFrom = (...args) => Object.fromEntries(Object.entries(cleanStints(...args))
    .map(([n, list]) => [n, list.map(s => [s.from, s.to, s.compound])]));

// Treni di gomme usati in gara da ogni pilota, in ordine: numero -> "MHS".
// - OpenF1 divide in più stint lo stesso treno quando l'auto passa dalla corsia
//   dei box senza cambiarlo (dietro la safety car, con la bandiera rossa): lì
//   l'età delle gomme continua, con un giro di tolleranza. Sprint di Miami
//   2024: tre stint a testa per 18 piloti, tutti con un treno solo.
// - Se al passaggio hanno tenuto le gomme almeno 10 piloti, vale anche per chi
//   ha l'età sbagliata e aveva appena fatto un giro (Melbourne 2025, Stroll).
// - Uno stint di un giro senza mescola è un buco dei dati, non un cambio
//   (Qatar 2024, Ocon e Colapinto).
function tyreSets(cleaned) {
    const goesOn = (a, b) => a.compound === b.compound && b.age > 0 && Math.abs(b.age - (a.age + a.to - a.from + 1)) <= 1;
    const kept = {};
    for (const list of Object.values(cleaned)) list.forEach((s, i) => { if (i && goesOn(list[i - 1], s)) kept[s.from] = (kept[s.from] || 0) + 1; });
    return Object.fromEntries(Object.entries(cleaned).map(([n, list]) => {
        const known = list.filter(s => LETTERS[s.compound] || s.to > s.from || list.length === 1);
        const isNew = (s, i) => !i || !(goesOn(known[i - 1], s)
            || (s.compound === known[i - 1].compound && known[i - 1].from === known[i - 1].to && kept[s.from] >= 10));
        return [n, known.filter(isNew).map(s => LETTERS[s.compound] || '?').join('')];
    }));
}

// Gomma del giro di un pilota (numero) con quel tempo in secondi, o null. I
// confini tra due stint sono giri di rientro e di uscita, mai il giro migliore.
// Se OpenF1 non ha quel giro (Qualifiche Sprint di Singapore 2026, Pérez) vale
// la gomma del pilota solo quando ne ha usato un tipo solo.
function lapTyre(laps, stints, n, seconds) {
    if (typeof seconds !== 'number' || !laps.length) return null; // nessun giro: Baku 2025, qualifica
    const mine = stints.filter(s => s.driver_number === n).sort((a, b) => b.stint_number - a.stint_number);
    const lap = laps.find(l => l.driver_number === n && Math.abs(l.lap_duration - seconds) < 0.0015);
    const stint = (lap && mine.find(s => s.lap_start <= lap.lap_number && lap.lap_number <= s.lap_end))
        || (new Set(mine.map(s => s.compound)).size === 1 ? mine[0] : null);
    return LETTERS[stint?.compound] || null;
}

const openf1List = async (endpoint, session) => {
    try { return await openf1Json(`https://api.openf1.org/v1/${endpoint}?session_key=${session.session_key}`); }
    catch (err) { if (err.status === 404) return []; throw err; } // 404 = nessun dato (es. Sprint senza soste)
};
// Le gomme sono un'aggiunta: se OpenF1 non le dà, i risultati escono senza.
const orNone = async load => {
    try { return await load(); }
    catch (err) { console.warn(`⚠️  Gomme OpenF1 non disponibili - ${err.message}`); return () => null; }
};

// Prove libere e qualifiche: (numero pilota, tempo in secondi) => gomma.
const sessionLapTyres = session => orNone(async () => {
    const laps = await openf1List('laps', session), stints = await openf1List('stints', session);
    return (n, seconds) => lapTyre(laps, stints, n, seconds);
});

// Gara e Sprint, con le righe di session_result: (numero pilota) => gomme.
const sessionRaceTyres = (session, results) => orNone(async () => {
    const stints = await openf1List('stints', session), laps = await openf1List('laps', session), pits = await openf1List('pit', session);
    const lapsDone = new Map(results.filter(r => typeof r.number_of_laps === 'number').map(r => [r.driver_number, r.number_of_laps]));
    const totalLaps = Math.max(...lapsDone.values());
    const sets = tyreSets(cleanStints(stints, pitLapsFrom(laps, pits, totalLaps, lapsDone).pitIn, totalLaps));
    return n => sets[n];
});

// Risultati riscaricati senza le gomme (richiesta non riuscita): restano quelle
// già salvate, se la riga è la stessa. In gara vale il pilota: una penalità
// cambia il tempo, non le gomme.
function keepTyres(rows, saved, race = false) {
    return rows.map(r => {
        const old = !r.tyres && (saved || []).find(s => s.tyres && s.driver === r.driver && (race || s.time === r.time));
        return old ? { ...r, tyres: old.tyres } : r;
    });
}

module.exports = { pitLapsFrom, cleanStints, stintsFrom, lapTyre, tyreSets, sessionLapTyres, sessionRaceTyres, keepTyres };
