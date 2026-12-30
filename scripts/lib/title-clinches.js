// scripts/lib/title-clinches.js
//
// Punti ancora in palio e gara in cui un titolo è diventato matematico.
// Usato da build-stats.js (frasi sul mondiale nei fatti del GP, compreso il
// "titolo deciso a ..." dei GP dopo quello decisivo, e titoli decisi nel
// racconto della stagione) e da notify-season.js (notifica di fine stagione:
// "deciso a ..."), così dicono sempre la stessa cosa.

// Punti massimi in una gara e in una Sprint: per un pilota (primo posto) e
// per una squadra (primo e secondo posto).
const MAX_RACE = 25, MAX_SPRINT = 8;
const MAX_TEAM_RACE = 25 + 18, MAX_TEAM_SPRINT = 8 + 7;
const hasSprint = r => !!r.schedule?.sprintRace?.date;

// Gara in cui un titolo è diventato matematico: la prima dopo la quale il
// distacco tra primo e secondo supera i punti ancora in palio (gare e Sprint
// rimaste nel calendario). progress = classifica dopo ogni gara (stats.json,
// season.progress: piloti e squadre con i punti).
function titleClinches(progress, races) {
    const find = team => {
        for (const p of progress) {
            const rows = team ? p.teams : p.drivers;
            const race = races.find(r => r.circuit === p.circuit);
            if (rows.length < 2 || !race) continue;
            const after = races.filter(r => r.date > race.date);
            const left = after.length * (team ? MAX_TEAM_RACE : MAX_RACE) + after.filter(hasSprint).length * (team ? MAX_TEAM_SPRINT : MAX_SPRINT);
            if (rows[0].points - rows[1].points > left) {
                return { [team ? 'squadra' : 'pilota']: team ? rows[0].team : rows[0].driver, decisoA: p.circuit, garaNumero: p.round, gareDAnticipo: after.length };
            }
        }
        return null;
    };
    return { piloti: find(false), costruttori: find(true) };
}

// progress senza buchi. Jolpica pubblica la classifica ore o giorni dopo la gara
// (Lusail 2026: nove): per i GP che non ha ancora vale quella salvata con il
// GP subito dopo la gara (standings di stats/{anno}/{circuito}.json). Senza, la
// notifica del GP che decide un titolo non lo direbbe (dal 2026-12-28).
// gps = GP disputati in ordine: [{ round, circuit, standings }].
function completeProgress(progress, gps) {
    return gps.map(({ round, circuit, standings }) => progress.find(p => p.circuit === circuit)
        || (standings && { round, circuit, drivers: standings.drivers, teams: standings.constructors })).filter(Boolean);
}

// Nome corto del circuito, senza la parte tra parentesi: "Interlagos (San
// Paolo)" -> "Interlagos". Usato nei titoli delle notifiche (dal
// 2026-12-11), dove il nome intero veniva troncato sulla schermata di blocco.
const shortCircuit = circuit => String(circuit).replace(/\s*\(.*\)\s*$/, '');

// "a Città del Messico", "ad Abu Dhabi", "ad Interlagos", "in Qatar", "al Red
// Bull Ring", con il nome corto: dove si è deciso un titolo (racconto della
// stagione) e titolo della notifica della pole ("Pole ad Abu Dhabi"). "ad"
// davanti a ogni vocale dal 2026-12-11 (prima solo davanti alla a: "a Imola").
const PREPOSITIONS = { 'Qatar': 'in ', 'Bahrain': 'in ', 'Red Bull Ring': 'al ', 'Paul Ricard': 'al ', 'Hungaroring': "all'" };
// Dal 2026-12-30 una regola sola anche per i cognomi ("davanti ad Ocon").
const toName = name => (/^[aeiou]/i.test(name) ? 'ad ' : 'a ') + name;
// "e Norris", "ed Esteban Ocon".
const andName = name => (/^e/i.test(name) ? 'ed ' : 'e ') + name;
function atCircuit(circuit) {
    const name = shortCircuit(circuit);
    return PREPOSITIONS[name] ? PREPOSITIONS[name] + name : toName(name);
}
// Con il nome intero, nei fatti del GP: "in Qatar (Lusail)", "ad Abu Dhabi
// (Yas Marina)". Fino al 2026-12-30 lì c'era sempre "a".
const atCircuitFull = circuit => atCircuit(circuit) + String(circuit).slice(shortCircuit(circuit).length);

module.exports = { MAX_RACE, MAX_SPRINT, MAX_TEAM_RACE, MAX_TEAM_SPRINT, hasSprint, titleClinches, completeProgress, atCircuit, atCircuitFull, toName, andName, shortCircuit };
