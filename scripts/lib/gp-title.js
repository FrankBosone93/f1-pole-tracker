// scripts/lib/gp-title.js
//
// Titolo "narrativo" della notifica dopo il GP (dal 2026-12-11, scelto
// dall'utente al posto di "✅ GP di <circuito> <anno>"): racconta il fatto
// principale della gara, con i soli cognomi. Solo regole sui dati del sito,
// senza IA. Vale il primo caso che si verifica, in quest'ordine:
//
//   1. 👑 titolo piloti deciso in questo GP   "Antonelli è Campione del Mondo"
//   2. 🏆 titolo costruttori deciso qui        "Mercedes Campione Costruttori"
//   3. 🚀 rimonta: vince partendo 6° o peggio  "Antonelli vince a Monza partendo 19°"
//   4. 💥 pole sfumata: chi era in pole chiude 10° o peggio, o si ritira
//                                              "Leclerc vince, Antonelli dalla pole al 15°"
//   5. 🔥 terza vittoria di fila o più         "Antonelli, quinta vittoria di fila"
//   6. 🎉 prima vittoria della stagione (non al primo GP)
//                                              "Prima vittoria stagionale per Hamilton"
//   7. 🤝 doppietta                            "Doppietta Mercedes, vince Antonelli"
//   8. 🔄 cambio di leader del mondiale        "Antonelli in testa al mondiale"
//   9. 🏁 dalla pole alla vittoria             "Norris, pole e vittoria"
//  10. 🏆 ultimo GP della stagione             "Verstappen vince l'ultima ad Abu Dhabi"
//  11. 🏆 tutti gli altri                      "Verstappen vince a Las Vegas"
//
// Il titolo sta su una riga della schermata di blocco (circa 35-40
// caratteri): per questo niente nome del GP nei casi che non lo richiedono.

const { surnameKey } = require('./driver-names');
const { titleClinches, atCircuit } = require('./title-clinches');
const { startOf } = require('./start-grid');
// Casi in cui il titolo contiene già il nome del GP.
const CIRCUIT_KEYS = new Set(['rimonta', 'ultimo', 'vittoria']);

const COMEBACK_GRID = 6;
const POLE_LOST_POSITION = 10;
const STREAK_MIN = 3;

// Cognome, con le particelle: "Andrea Kimi Antonelli" -> "Antonelli",
// "Nyck de Vries" -> "de Vries".
function surname(name) {
    const parts = String(name).trim().split(/\s+/);
    let i = parts.length - 1;
    while (i > 0 && /^(de|di|da|van|von|der|den|la|le)$/i.test(parts[i - 1])) i--;
    return parts.slice(i).join(' ');
}

const ORDINALS = { 3: 'terza', 4: 'quarta', 5: 'quinta', 6: 'sesta', 7: 'settima', 8: 'ottava', 9: 'nona', 10: 'decima' };
const ordinal = n => ORDINALS[n] || `${n}ª`;
const same = (a, b) => surnameKey(a) === surnameKey(b);
const winnerOf = r => (r.results?.race || []).find(x => x.position === 1) || null;

// race = gara del GP (calendar.json, con risultati); races = tutte le gare
// della stagione; pole = pole del GP in data.json (o null); progress =
// classifica dopo ogni GP (stats.json season.progress, può non avere ancora
// questo GP: allora niente casi 1, 2 e 8); grid = griglia di partenza salvata
// con il GP (stats.json lastGp.grid, vedi start-grid.js).
// Restituisce { key, emoji, text, hasCircuit } o null senza risultati di
// gara. hasCircuit: il titolo nomina già il GP (rimonta, ultimo GP,
// vittoria semplice); negli altri casi notify-gp.js lo scrive nella riga
// della gara (dal 2026-12-11).
function gpTitle({ race, races, pole, progress = [], grid }) {
    const results = race.results?.race || [];
    const winner = winnerOf(race);
    if (!winner) return null;
    const W = surname(winner.driver);
    const ordered = races.slice().sort((a, b) => a.date.localeCompare(b.date));
    const before = ordered.filter(r => r.date < race.date && winnerOf(r));
    const t = (key, emoji, text) => ({ key, emoji, text, hasCircuit: CIRCUIT_KEYS.has(key) });

    // 1-2. Titoli decisi in questo GP (stesso calcolo del racconto della stagione).
    const hasProgress = progress.some(p => p.circuit === race.circuit);
    if (hasProgress) {
        const clinch = titleClinches(progress, ordered);
        if (clinch.piloti?.decisoA === race.circuit) return t('piloti', '👑', `${surname(clinch.piloti.pilota)} è Campione del Mondo`);
        if (clinch.costruttori?.decisoA === race.circuit) return t('costruttori', '🏆', `${clinch.costruttori.squadra} Campione Costruttori`);
    }

    // 3. Rimonta: posto di partenza, come nei fatti del GP.
    const from = startOf(race, grid)(winner.driver);
    if (from?.position >= COMEBACK_GRID) return t('rimonta', '🚀', `${W} vince ${atCircuit(race.circuit)} ${from.pit ? 'dalla pit lane' : `partendo ${from.position}°`}`);

    // 4. Pole sfumata.
    if (pole && !same(pole.driver, winner.driver)) {
        const row = results.find(r => same(r.driver, pole.driver));
        if (row && (row.retired || row.position >= POLE_LOST_POSITION)) {
            const P = surname(pole.driver);
            // Dal 2026-12-30: prima anche un pilota in pole squalificato (come
            // Norris a Las Vegas 2025) o non partito (Leclerc a Monaco 2021)
            // sarebbe uscito come "dalla pole al ritiro".
            if (row.retired === 'Non partito') return t('pole-sfumata', '💥', `${W} vince, ${P} in pole ma non parte`);
            const end = row.retired === 'Squalificato' ? 'alla squalifica' : row.retired ? 'al ritiro' : `al ${row.position}°`;
            return t('pole-sfumata', '💥', `${W} vince, ${P} dalla pole ${end}`);
        }
    }

    // 5. Serie di vittorie consecutive (questa compresa).
    let streak = 1;
    for (let i = before.length - 1; i >= 0 && same(winnerOf(before[i]).driver, winner.driver); i--) streak++;
    if (streak >= STREAK_MIN) return t('serie', '🔥', `${W}, ${ordinal(streak)} vittoria di fila`);

    // 6. Prima vittoria della stagione (al primo GP lo sarebbe per forza).
    if (before.length && !before.some(r => same(winnerOf(r).driver, winner.driver))) {
        return t('prima-vittoria', '🎉', `Prima vittoria stagionale per ${W}`);
    }

    // 7. Doppietta.
    const second = results.find(x => x.position === 2);
    if (second && second.team === winner.team) return t('doppietta', '🤝', `Doppietta ${winner.team}, vince ${W}`);

    // 8. Cambio di leader del mondiale.
    const i = progress.findIndex(p => p.circuit === race.circuit);
    if (i > 0) {
        const leader = rows => rows?.slice().sort((a, b) => b.points - a.points)[0]?.driver;
        const now = leader(progress[i].drivers), prev = leader(progress[i - 1].drivers);
        if (now && prev && !same(now, prev)) return t('leader', '🔄', `${surname(now)} in testa al mondiale`);
    }

    // 9. Dalla pole alla vittoria.
    if (pole && same(pole.driver, winner.driver)) return t('pole-vittoria', '🏁', `${W}, pole e vittoria`);

    // 10. Ultimo GP della stagione.
    if (ordered[ordered.length - 1]?.circuit === race.circuit) return t('ultimo', '🏆', `${W} vince l'ultima ${atCircuit(race.circuit)}`);

    // 11. Tutti gli altri.
    return t('vittoria', '🏆', `${W} vince ${atCircuit(race.circuit)}`);
}

module.exports = { gpTitle, surname };
