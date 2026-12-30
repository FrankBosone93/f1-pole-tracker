// scripts/lib/session-tyres.js
//
// Gomme nei risultati delle sessioni (dal 2026-12-29): campo "tyres" di ogni
// riga di calendar.json e history/{anno}.json, una lettera per mescola (S soft,
// M medium, H hard, I intermedia, W da bagnato, ? sconosciuta):
//   - prove libere e qualifiche: la gomma del giro mostrato ("S");
//   - gara e Sprint: i treni usati, in ordine ("MHS" = due cambi).
// Fonte OpenF1, quindi dal 2023: le stagioni prima non hanno il campo.

const { openf1Json } = require('./openf1');
const TYRE_FIXES = require('./tyre-fixes');

const LETTERS = { SOFT: 'S', MEDIUM: 'M', HARD: 'H', INTERMEDIATE: 'I', WET: 'W' };
const COMPOUNDS = Object.fromEntries(Object.entries(LETTERS).map(([name, letter]) => [letter, name]));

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

// Gomme e soste di ogni pilota in gara: numero -> { sets, stops }. sets = i
// treni usati, in ordine ([{ from, to, compound }]); stops = i giri delle
// soste, cioè degli ingressi ai box con cambio gomme.
// OpenF1 apre uno stint a ogni passaggio dalla corsia dei box, anche se l'auto
// non cambia gomme (dietro la safety car, per una penalità): fino al
// 2026-12-29 contavano tutti come soste (Baku 2026: 2 per 15 piloti invece di
// 1). Il treno è lo stesso di prima se la mescola è uguale e:
// - l'età delle gomme è cresciuta esattamente dei giri tra i due passaggi. Un
//   giro in meno vuol dire altre gomme: nella prima versione bastava, e a Città
//   del Messico 2026 mancava una sosta a Hamilton, Gasly e Hirakawa, passati con
//   la gara sospesa da soft usate di 3 giri ad altre soft usate di 3 giri;
// - oppure l'auto è rimasta in corsia oltre 1,3 s meno della sosta più veloce
//   della gara (tra quelle in cui cambia la mescola), cioè non si è fermata.
//   Nelle 93 gare fino al 2026 le soste vere arrivano a 0,8 s in meno
//   (Interlagos 2024), i passaggi senza fermarsi partono da 1,7 (Melbourne 2025);
// - oppure è il giro dopo una sosta con la gara sospesa: è la coda in corsia
//   alla ripartenza (Monaco 2026, giro 68). Gara sospesa = almeno 5 piloti in
//   corsia per più di 10 minuti (uno solo è in garage: Suzuka 2023, Pérez).
// Il cambio a volte è segnato nel giro sbagliato (Miami 2025, Sepang 2026),
// quindi stint e passaggi si abbinano in ordine. Uno stint in più dei passaggi
// è un doppione (Spa 2025: tre stint con una sosta); un passaggio in più, se
// l'auto si è fermata, è una sosta di cui mancano le gomme.
// Dove OpenF1 sbaglia proprio le gomme valgono quelle di Pirelli (tyre-fixes.js).
function raceTyres(stints, pitIn, pits, totalLaps) {
    const lane = new Map(pits.map(p => [`${p.driver_number}:${p.lap_number}`, p.lane_duration ?? p.pit_duration]));
    const suspended = [...lane.values()].filter(t => t > 600).length >= 5;
    const fixes = TYRE_FIXES[stints[0]?.session_key] || {};
    const drivers = Object.entries(cleanStints(stints, pitIn, totalLaps)).map(([n, list]) => {
        // Uno stint di un giro senza mescola è un buco dei dati (Qatar 2024,
        // Ocon e Colapinto).
        const known = list.filter(s => LETTERS[s.compound] || s.to > s.from);
        return { n, laps: pitIn[n] || [], list: known.length ? known : list.slice(0, 1) };
    });
    const sure = drivers.flatMap(({ n, laps, list }) => (list.length === laps.length + 1
        ? laps.filter((_, i) => list[i].compound !== list[i + 1].compound).map(lap => lane.get(`${n}:${lap}`)) : []))
        .filter(t => t > 0 && t < 60); // non quelle con la gara sospesa
    const fastest = sure.length >= 5 ? Math.min(...sure) : 0;

    return Object.fromEntries(drivers.map(({ n, laps, list }) => {
        if (fixes[n]) {
            const sets = fixes[n].split(' ').map((s, i, all) => ({ from: i ? Number(all[i - 1].slice(1)) + 1 : 1, to: Number(s.slice(1)), compound: COMPOUNDS[s[0]] }));
            return [n, { sets, stops: sets.slice(0, -1).map(s => s.to) }];
        }
        const passing = lap => lane.get(`${n}:${lap}`) < fastest - 1.3 || (suspended && lane.get(`${n}:${lap - 1}`) > 600);
        const last = list[list.length - 1].to;
        // Età sbagliata in uno stint solo: quello dopo riprende il conto di prima
        // (Bortoleto, Sprint di Singapore 2026: 2, 0, 4 giri).
        list.forEach((s, i) => {
            const a = list[i - 1], b = list[i + 1];
            if (a && b && a.compound === s.compound && s.compound === b.compound && b.age === a.age + b.from - a.from) s.age = a.age + s.from - a.from;
        });
        while (list.length > laps.length + 1) {
            const k = list.findIndex((s, i) => i && s.compound === list[i - 1].compound && s.age === list[i - 1].age);
            if (k < 0) break;
            list.splice(k, 1);
        }
        // Passaggi in più: prima quelli senza fermarsi, poi i più lontani da un cambio.
        const far = lap => Math.min(totalLaps, ...list.slice(1).map(s => Math.abs(s.from - 1 - lap)));
        const extra = laps.slice().sort((x, y) => passing(y) - passing(x) || far(y) - far(x)).slice(0, Math.max(0, laps.length - list.length + 1));
        const paired = laps.filter(lap => !extra.includes(lap));
        const lapOf = i => (!i ? 0 : paired.length === list.length - 1 ? paired[i - 1] : list[i].from - 1);

        const sets = [], stops = extra.filter(lap => !passing(lap));
        list.forEach((s, i) => {
            const before = list[i - 1], lap = lapOf(i);
            if (before && s.compound === before.compound) {
                if (s.age === before.age + lap - lapOf(i - 1) || passing(lap)) return;
            }
            if (i) stops.push(lap);
            sets.push({ from: i ? lap + 1 : 1, compound: s.compound });
        });
        sets.forEach((s, i) => { s.to = sets[i + 1] ? sets[i + 1].from - 1 : last; });
        return [n, { sets, stops: stops.sort((x, y) => x - y) }];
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
    const tyres = raceTyres(stints, pitLapsFrom(laps, pits, totalLaps, lapsDone).pitIn, pits, totalLaps);
    return n => tyres[n]?.sets.map(s => LETTERS[s.compound] || '?').join('');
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

module.exports = { pitLapsFrom, raceTyres, lapTyre, sessionLapTyres, sessionRaceTyres, keepTyres };
