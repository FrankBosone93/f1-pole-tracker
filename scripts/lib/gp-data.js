// scripts/lib/gp-data.js
//
// I dati di un GP dopo la gara, controllati allo stesso modo dalla notifica
// (notify-gp.js) e dal racconto del GP (build-stats.js): pole, risultati di
// gara, classifica aggiornata dopo la gara, telemetria della pole e passo
// gara. Dal 2026-11-10 il racconto si scrive solo quando ci sono tutti,
// oppure dalla scadenza qui sotto con quelli che ci sono: prima si scriveva
// subito e si riscriveva quando arrivava il passo gara, e chi toccava la
// notifica poteva leggere il racconto senza i fatti di strategia.

const { standingsIncludeRace } = require('./standings-fresh');
const { surnameKey } = require('./driver-names');

// Scarto massimo tra il tempo di pole in data.json e la durata del giro
// OpenF1 scelto. Le due fonti differiscono al più di pochi millesimi (tutti
// gli 85 giri attuali combaciano entro 0.05s): una soglia più larga (era 0.5)
// permetteva di scegliere un giro di Q1/Q2 quando il tempo in data.json era
// sbagliato (successo con Las Vegas e Abu Dhabi 2023).
const POLE_LAP_TOLERANCE_S = 0.1;

// La telemetria salvata (entry) è del giro di pole di oggi (pole di
// data.json)? Se la pole passa a un altro pilota o a un altro giro (tempo
// cancellato o corretto dopo la qualifica) quella salvata non vale più: conta
// come mancante e build-telemetry.js la riscarica. Fino al 2026-12-30 si
// guardava solo se il circuito c'era già, e il giro del pilota di prima restava
// con il nome del pilota nuovo.
const samePoleLap = (entry, pole) => !!entry && !!pole && surnameKey(entry.driver) === surnameKey(pole.driver)
    && Math.abs(entry.lapTime - pole.seconds) <= POLE_LAP_TOLERANCE_S;

// Il pilota in pole non è proprio partito (Leclerc a Monaco 2021, guasto nel
// giro verso la griglia): in griglia risulta primo, ma la nota sulla pole
// (penaltyNote di data.json) serve lo stesso. Dal 2026-12-30.
const poleDidNotStart = (race, pole) => !!pole && (race?.results?.race || [])
    .some(r => r.retired === 'Non partito' && surnameKey(r.driver) === surnameKey(pole.driver));

// Scadenza: il giorno dopo la gara alle 7:00 UTC (8:00 in Italia d'inverno),
// dopo i run di recupero del mattino. Prima la notifica aspetta i dati
// completi; da lì parte il ⚠️ con i dati che ci sono, e il racconto si scrive
// con quelli.
const warnDeadline = race => new Date(`${race.date}T07:00:00Z`).getTime() + 86400000;

// [[etichetta, presente], ...] nell'ordine mostrato dalla notifica.
function gpDataChecks({ year, race, poles, standings, telemetry, paceIndex }) {
    const circuit = race.circuit;
    const pole = (poles || []).find(d => d.year === year && d.circuit === circuit);
    return [
        ['Pole', !!pole],
        ['Gara', Array.isArray(race.results?.race) && race.results.race.length > 0],
        ['Classifica', !!standingsIncludeRace(standings, year, race)],
        ['Telemetria', samePoleLap(telemetry?.seasons?.[year]?.circuits?.[circuit], pole)],
        ['Passo gara', (paceIndex?.races?.[year] || []).some(r => r.circuit === circuit)],
    ];
}

module.exports = { warnDeadline, gpDataChecks, samePoleLap, poleDidNotStart, POLE_LAP_TOLERANCE_S };
