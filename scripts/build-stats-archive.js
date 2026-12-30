// scripts/build-stats-archive.js
//
// Archivio delle Statistiche per le stagioni 2021-2025 (dal 2026-12-30): il
// sito calcola i fatti dei GP solo dal 2026 (build-stats.js), qui si
// ricostruiscono quelli di prima. Crea stats/{anno}/{circuito}.json con i soli
// fatti, senza il racconto scritto da Claude (scelta dell'utente: per ora
// no), stats/{anno}/index.json con l'elenco dei GP e la stagione in numeri, e
// aggiorna l'elenco delle stagioni passate in stats.json, per il menu del
// sito. Un racconto già presente nel file di un GP resta.
//
// Uso manuale, una volta sola o dopo una correzione ai dati di quegli anni
// (build-stats.js non tocca più i GP delle stagioni passate):
//   node scripts/build-stats-archive.js              tutte le stagioni
//   node scripts/build-stats-archive.js 2023 2024    solo queste
//
// Pole, risultati, passo gara e telemetria vengono dai file del sito, come in
// build-stats.js. Da Jolpica (una dozzina di richieste a stagione) quello che
// lì non c'è:
//   - la griglia di partenza ufficiale: nel 2021-2022 history/ ha la
//     classifica delle qualifiche, senza penalità né Sprint, e dal 2023 conta
//     anche chi si è ritirato prima del via (Stroll a Barcellona 2025);
//   - il giro più veloce: il passo gara c'è dal 2023 e ha anche i giri di chi
//     è stato squalificato (Hamilton a Shanghai nel 2025);
//   - i punti di gare e Sprint, per la classifica dopo ogni GP.
// Controllati il 2026-12-30 tutti i 114 GP: griglia, arrivo, podio e giro più
// veloce con Wikipedia, classifica del mondiale dopo ogni gara con Wikipedia
// e con quella ufficiale di Jolpica. La lista PIT_LANE viene solo da
// Wikipedia (con formula1.com solo Suzuka 2022 e Melbourne 2025).

const {
    REGULATION_ERAS, eraOf, isWet, same, secs, readJson, writeStatsFile, writeJsonIfChanged,
    sprintFact, raceFacts, paceFacts, topSpeedFact, seasonStats, qualyDuels, pastSeasons,
} = require('./build-stats');
const { jolpicaRaces, jolpicaDriver } = require('./lib/jolpica');
const { knownDriverNames } = require('./lib/driver-names');
const { matchCircuitById } = require('./lib/f1-mapping');
const { circuitSlug } = require('./lib/openf1');
const { hasSprint, atCircuit, atCircuitFull } = require('./lib/title-clinches');

const FIRST_YEAR = 2021; // prima stagione del sito
const LAST_YEAR = 2025;  // dal 2026 ci pensa build-stats.js

// Due GP sullo stesso circuito nella stessa stagione: il primo ha un nome suo
// nel menu e nel file. La sua pole non è in data.json (una per circuito e
// anno) e si prende da Jolpica.
const TWIN_NAMES = { '2021-8': 'Red Bull Ring (Stiria)' };

// Tracciato modificato: i tempi non si confrontano con quelli di prima.
const NEW_LAYOUT = { 'Barcellona': 2023, 'Singapore': 2023 };

// Partiti dalla pit lane. Jolpica lo dice (griglia 0) solo fino al 2022, e non
// sempre: gli altri sono in fondo alla sua griglia. Da Wikipedia.
const PIT_LANE = {
    '2022-18': ['Gasly'],
    '2023-3': ['Pérez', 'Bottas'], '2023-4': ['Ocon', 'Hülkenberg'], '2023-7': ['Leclerc', 'Sargeant'],
    '2023-9': ['de Vries', 'Magnussen'], '2023-12': ['Hülkenberg'], '2023-16': ['Sargeant'], '2023-17': ['Pérez'],
    '2023-18': ['Alonso', 'Hülkenberg', 'Magnussen', 'Stroll'], '2023-19': ['Stroll'],
    '2024-5': ['Sargeant'], '2024-7': ['Alonso'], '2024-9': ['Bottas'], '2024-10': ['Albon'], '2024-12': ['Pérez'],
    '2024-13': ['Gasly'], '2024-15': ['Magnussen'], '2024-17': ['Hamilton', 'Ocon'], '2024-19': ['Russell'],
    '2024-20': ['Ocon'], '2024-21': ['Sainz'], '2024-22': ['Colapinto'],
    '2025-1': ['Bearman', 'Lawson'], '2025-2': ['Lawson'], '2025-6': ['Gasly'], '2025-7': ['Tsunoda'],
    '2025-9': ['Tsunoda'], '2025-10': ['Gasly', 'Lawson'], '2025-12': ['Colapinto'],
    '2025-13': ['Hamilton', 'Antonelli', 'Alonso', 'Sainz'], '2025-14': ['Tsunoda'], '2025-15': ['Bearman'],
    '2025-16': ['Hadjar', 'Gasly'], '2025-18': ['Albon', 'Gasly'], '2025-21': ['Verstappen', 'Ocon'],
    '2025-22': ['Tsunoda'], '2025-23': ['Colapinto'],
};

// A Suzuka nel 2022 Jolpica mette Gasly 17° e chi gli stava dietro un posto più
// giù: nella griglia ufficiale (formula1.com) Gasly è in pit lane.
const ONE_UP = { '2022-18': ['Magnussen', 'Stroll', 'Latifi'] };

// Punti massimi in una gara e in una Sprint, per un pilota e per una squadra:
// fino al 2024 c'era il punto del giro più veloce, nel 2021 la Sprint dava 3,
// 2 e 1 punto (title-clinches.js ha i valori dal 2025).
const maxPoints = year => ({
    drivers: { race: year <= 2024 ? 26 : 25, sprint: year === 2021 ? 3 : 8 },
    teams: { race: year <= 2024 ? 44 : 43, sprint: year === 2021 ? 5 : 15 },
});

const gare = n => `${n} ${n === 1 ? 'gara' : 'gare'}`;
const decimal = n => String(n).replace('.', ',');
const points = n => `${decimal(n)} ${n === 1 ? 'punto' : 'punti'}`;
const isDamp = weather => /umid/i.test(weather || ''); // pioggia in qualifica, ma pole con le slick
const and = name => (/^e/i.test(name) ? 'ed ' : 'e ') + name;
const text = (icon, t) => ({ icon, text: t });

// Come poleFact di build-stats.js, con tre differenze: il primo anno dei dati
// non ha confronti, "le regole attuali" hanno gli anni ("2022-2025") e la
// pista umida è indicata.
function poleFact(year, circuit, pole, poles) {
    if (isWet(pole.weather)) return text('🌧️', `**Pole sul bagnato** per ${pole.driver} (${pole.timeStr}): tempo non confrontabile con le qualifiche asciutte.`);
    const damp = isDamp(pole.weather) ? ' su pista umida' : '';
    const here = `**Pole** di ${pole.driver} in ${pole.timeStr}${damp}`;
    if (year === FIRST_YEAR) return text('⏱️', `${here}.`);
    const earlier = poles.filter(p => p.circuit === circuit && p.year < year).sort((a, b) => b.year - a.year);
    if (!earlier.length) return text('⏱️', `${here}, la prima ${atCircuitFull(circuit)} nei nostri dati (dal ${FIRST_YEAR}).`);
    if (NEW_LAYOUT[circuit] === year) return text('⏱️', `${here}: tracciato modificato, tempo non confrontabile con quelli di prima.`);
    const past = earlier.filter(p => !isWet(p.weather) && !(NEW_LAYOUT[circuit] <= year && p.year < NEW_LAYOUT[circuit]));
    if (!past.length) return text('⏱️', `${here}, non confrontabile con ${earlier.length > 1 ? 'quelle' : 'quella'} del ${earlier.map(p => p.year).reverse().join(' e del ')}, sul bagnato.`);

    const from = eraOf(year), next = REGULATION_ERAS.find(y => y > from);
    const rules = `con le regole ${from}-${next - 1}`;
    const who = p => `${p.driver}${isDamp(p.weather) ? ', su pista umida' : ''}`;
    const sameEra = past.filter(p => eraOf(p.year) === from);
    const vs = p => `${secs(pole.seconds - p.seconds)} s ${pole.seconds > p.seconds ? 'più lenta' : 'più veloce'} della pole ${p.year}`;
    if (!sameEra.length) {
        const wet = earlier.find(p => eraOf(p.year) === from); // qui si era già corso con queste regole, ma con la pole sul bagnato
        return text('⏱️', `**Pole ${pole.timeStr}**${damp}: ${vs(past[0])} (${who(past[0])}${wet ? `, con le regole precedenti); quella del ${wet.year} era sul bagnato` : `), prima stagione qui ${rules}`}.`);
    }
    const best = sameEra.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    if (pole.seconds < best.seconds) {
        const beaten = poles.some(p => p.circuit === circuit && p.year > year && eraOf(p.year) === from && !isWet(p.weather) && p.seconds < pole.seconds);
        return text('⏱️', `**Pole più veloce** ${atCircuitFull(circuit)} ${rules}${beaten ? ' fino a quel momento' : ''}: ${pole.timeStr}${damp}, ${secs(best.seconds - pole.seconds)} s meglio di ${best.driver} nel ${best.year}${isDamp(best.weather) ? ' (pista umida)' : ''}.`);
    }
    const prev = sameEra[0];
    const record = best === prev ? '' : `; il riferimento ${rules} era ${best.timeStr} di ${best.driver} (${best.year})`;
    return text('⏱️', `**Pole ${pole.timeStr}**${damp}: ${vs(prev)} (${who(prev)})${record}.`);
}

// Griglia di partenza ufficiale di un GP. Chi parte dalla pit lane (pit) conta
// come ultimo.
function officialGrid(key, results, driverOf, teamOf) {
    const rows = results.map(x => {
        const driver = driverOf(x);
        const listed = (list, n) => (list || []).some(name => same(name, n));
        return {
            driver, team: teamOf(x),
            slot: Number(x.grid) - (listed(ONE_UP[key], driver) ? 1 : 0),
            pit: x.grid === '0' || listed(PIT_LANE[key], driver),
        };
    });
    const pits = rows.filter(r => r.pit), last = rows.length - pits.length + 1;
    return rows.map(({ driver, team, slot, pit }) => (pit ? { position: last, driver, team, pit } : { position: slot, driver, team }))
        .sort((a, b) => a.position - b.position);
}

// Pole, vincitore e posizioni guadagnate e perse. Rispetto a raceFacts di
// build-stats.js il vincitore c'è sempre e si dice da dove è partito chi aveva
// la pole, se non dal primo posto (nel 2021-2022 capita spesso: la griglia dei
// weekend Sprint la decideva la Sprint). Doppietta e prima fila sono le stesse.
function winnerAndMoves(race, pole) {
    const facts = [];
    const results = race.results.race, grid = race.results.qualy;
    const start = driver => grid.find(g => same(g.driver, driver));
    const comeback = n => (n >= 6 ? `: rimonta di ${n - 1} posizioni` : '');
    const winner = results.find(r => r.position === 1);

    const row = results.find(r => same(r.driver, pole.driver));
    const from = start(pole.driver).position, back = from > 1;
    if (row === winner) facts.push(text('🏁', `**Pole e vittoria**: ${pole.driver}${back ? `, partito però ${from}°${comeback(from)}` : ''}.`));
    else facts.push(text('🏁', `**${pole.driver}**, autore della pole${back ? ` ma partito ${from}°` : ''}${row.retired ? `: ${row.retired.toLowerCase()}` : `, chiude ${row.position}°`}.`));
    if (row !== winner) {
        const w = start(winner.driver).position;
        facts.push(text('🚀', `**${winner.driver}** vince partendo ${w === 1 ? 'dal primo posto in griglia' : `${w}°${comeback(w)}`}.`));
    }

    const moves = results.filter(r => !r.retired).map(r => ({ r, s: start(r.driver) })).map(m => ({ ...m, gain: m.s.position - m.r.position }));
    // A pari merito due nomi, o il primo e quanti altri. Dalla pit lane niente
    // numero: non c'è un posto di partenza da cui contare.
    const list = gain => {
        const tied = moves.filter(m => m.gain === gain), number = ` (${gain > 0 ? '+' : ''}${gain})`;
        const shown = (tied.length > 2 ? tied.slice(0, 1) : tied).map(m => `${m.r.driver}, ${m.s.pit ? 'dalla pit lane' : `da ${m.s.position}°`} a ${m.r.position}°`);
        const onGrid = tied.filter(m => !m.s.pit).length;
        if (tied.length > 2) return `${shown[0]}, e altri ${tied.length - 1} piloti${number}`;
        if (onGrid) shown[onGrid - 1] += number;
        return shown.length > 1 ? `${shown[0]}, ${and(shown[1])}` : shown[0];
    };
    const best = Math.max(...moves.map(m => m.gain)), worst = Math.min(...moves.map(m => m.gain));
    if (best >= 3) facts.push(text('📈', `**Più posizioni guadagnate**: ${list(best)}.`));
    if (worst <= -3) facts.push(text('📉', `**Più posizioni perse**: ${list(worst)}.`));
    return [...facts, ...raceFacts(race, pole).filter(f => ['🤝', '🔒'].includes(f.icon))];
}

function fastestLapFact(results, driverOf) {
    const best = results.find(r => r.FastestLap?.rank === '1');
    return best ? text('⚡', `**Giro più veloce**: ${driverOf(best)} in ${best.FastestLap.Time.time} (giro ${best.FastestLap.lap}).`) : null;
}

// Classifica del mondiale (piloti o squadre) dopo la Sprint e dopo la gara di
// ogni GP, dai punti ufficiali: [{ sprint, race }], ognuno [{ name, points }]
// in ordine, a pari punti con i piazzamenti in gara.
function standingsByRound(rounds, nameOf) {
    const table = new Map();
    const add = (rows, isRace) => {
        for (const x of rows) {
            const name = nameOf(x);
            if (!table.has(name)) table.set(name, { name, points: 0, places: [] });
            const e = table.get(name);
            e.points += Number(x.points);
            const p = Number(x.position) - 1;
            if (isRace && !['R', 'D', 'W', 'N', 'E', 'F'].includes(x.positionText)) e.places[p] = (e.places[p] || 0) + 1;
        }
        const countback = (a, b) => { for (let i = 0; i < 24; i++) { const d = (b.places[i] || 0) - (a.places[i] || 0); if (d) return d; } return 0; };
        return [...table.values()].sort((a, b) => b.points - a.points || countback(a, b)).map(({ name, points }) => ({ name, points }));
    };
    return rounds.map(r => ({ sprint: add(r.sprint, false), race: add(r.race, true) }));
}

// Dove un titolo è diventato matematico: il primo GP dopo il quale il distacco
// supera i punti ancora in palio (bySprint: bastavano già quelli della Sprint).
function clinch(table, races, max) {
    const gap = rows => rows[0].points - rows[1].points;
    const left = i => races.slice(i + 1).reduce((n, r) => n + max.race + (hasSprint(r) ? max.sprint : 0), 0);
    const index = table.findIndex((t, i) => gap(t.race) > left(i));
    return { index, name: table[index].race[0].name, toGo: races.length - 1 - index, bySprint: hasSprint(races[index]) && gap(table[index].sprint) > left(index) + max.race };
}

// Il mondiale dopo il GP, come championshipFacts di build-stats.js: distacco e
// quanto è cambiato nel GP, titolo deciso qui o già deciso.
function championshipFacts(year, i, races, drivers, teams, titles) {
    const facts = [];
    const [first, second, third] = drivers[i].race;
    const title = titles.drivers;
    if (i < title.index) {
        const gap = first.points - second.points;
        if (!gap) facts.push(text('📊', `**${first.name}** ${and(second.name)} guidano il mondiale a pari punti, ${decimal(first.points)} ciascuno.`));
        else if (second.points === third.points) facts.push(text('📊', `**${first.name}** guida il mondiale con ${points(gap)} su ${second.name} ${and(third.name)}.`));
        else {
            const before = name => (i ? drivers[i - 1].race.find(d => d.name === name)?.points || 0 : 0);
            const delta = gap - (before(first.name) - before(second.name));
            facts.push(text('📊', `**${first.name}** guida il mondiale con ${points(gap)} su ${second.name}${i && delta ? ` (${delta > 0 ? '+' : ''}${decimal(delta)} in questo ${hasSprint(races[i]) ? 'weekend' : 'GP'})` : ''}.`));
        }
    }
    const decided = (t, what) => {
        if (i === t.index) return `**${t.name}** ${t.toGo ? `è matematicamente ${what}, con ${gare(t.toGo)} d'anticipo${t.bySprint ? ': titolo deciso già nella Sprint' : ''}` : `è ${what}`}.`;
        return `**${t.name}** è già ${what}: titolo deciso ${atCircuit(races[t.index].circuit)}, con ${gare(t.toGo)} d'anticipo.`;
    };
    if (i >= title.index) facts.push(text('🏆', decided(title, `Campione del Mondo ${year}`)));
    if (i >= titles.teams.index) facts.push(text('🏆', decided(titles.teams, `Campione del Mondo Costruttori ${year}`)));
    return facts;
}

async function buildSeason(year, poles) {
    const races = readJson(`history/${year}.json`).races.slice().sort((a, b) => a.round - b.round);
    const names = knownDriverNames(races.flatMap(r => [...r.results.qualy, ...r.results.race].map(x => x.driver)));
    const [results, qualifying, sprints] = [await jolpicaRaces(`${year}/results`), await jolpicaRaces(`${year}/qualifying`), await jolpicaRaces(`${year}/sprint`)];
    const ofRound = (list, race) => list.find(r => Number(r.round) === race.round);

    // Piloti e squadre con i nomi del sito ("Kick Sauber", per Jolpica "Sauber").
    const driverOf = x => jolpicaDriver(x.Driver, names);
    const teamNames = new Map();
    for (const race of races) for (const x of ofRound(results, race)?.Results || []) {
        const row = race.results.race.find(r => same(r.driver, driverOf(x)));
        if (row) teamNames.set(x.Constructor.constructorId, row.team);
    }
    const teamOf = x => teamNames.get(x.Constructor.constructorId);

    // Stessi round nei due calendari, e un circuito ripetuto con il suo nome.
    const rounds = races.map(race => {
        const jr = ofRound(results, race);
        if (!jr || matchCircuitById(jr.Circuit?.circuitId) !== race.circuit) throw new Error(`${year} round ${race.round}: su Jolpica non c'è ${race.circuit}`);
        const name = TWIN_NAMES[`${year}-${race.round}`];
        const q = ofRound(qualifying, race).QualifyingResults;
        const p1 = q.find(x => x.position === '1');
        const pole = name
            ? { year, circuit: name, driver: driverOf(p1), team: teamOf(p1), timeStr: p1.Q3 }
            : poles.find(p => p.year === year && p.circuit === race.circuit);
        const grid = officialGrid(`${year}-${race.round}`, jr.Results, driverOf, teamOf);
        return {
            race: { ...race, circuit: name || race.circuit, results: { ...race.results, qualy: grid } },
            site: race, name, pole, jr,
            sprint: ofRound(sprints, race)?.SprintResults || [],
            qualy: { rows: q.map(x => ({ team: teamOf(x), driver: driverOf(x), pos: Number(x.position) })) },
        };
    });

    const forPoints = rounds.map(r => ({ sprint: r.sprint, race: r.jr.Results }));
    const drivers = standingsByRound(forPoints, driverOf);
    const teams = standingsByRound(forPoints, teamOf);
    const max = maxPoints(year);
    const titles = { drivers: clinch(drivers, races, max.drivers), teams: clinch(teams, races, max.teams) };

    const gps = [];
    let last = null;
    rounds.forEach(({ race, site, name, pole, jr }, i) => {
        const facts = [
            poleFact(year, site.circuit, pole, poles),
            sprintFact(race),
            // Spa 2021: gli unici punti dimezzati di queste stagioni.
            jr.Results[0].points === '12.5' && text('🌧️', '**Punteggio dimezzato**: gara fermata per la pioggia, con la classifica presa dopo un solo giro dietro la safety car.'),
            ...winnerAndMoves(race, pole),
            fastestLapFact(jr.Results, driverOf),
            ...paceFacts(year, site.circuit, site.results.race).filter(f => f.icon !== '⚡'),
            topSpeedFact(year, site.circuit),
            ...championshipFacts(year, i, races, drivers, teams, titles),
        ].filter(Boolean);
        const file = `stats/${year}/${circuitSlug(race.circuit)}.json`;
        const label = { round: site.round, circuit: site.circuit, ...(name ? { name } : {}) };
        const story = readJson(file)?.story;
        last = { ...label, date: site.date, facts, ...(story ? { story } : {}) };
        writeJsonIfChanged(file, last);
        gps.push({ ...label, file });
    });

    const season = seasonStats(year, rounds.map(r => r.race), rounds.map(r => ({ ...r.pole, year })));
    season.qualyDuels = qualyDuels(rounds.map(r => r.qualy));
    season.progress = [];
    writeStatsFile(`stats/${year}/index.json`, { year, updatedAt: new Date().toISOString(), lastGp: last, gps, season });
    console.log(`${year}: ${gps.length} GP. Piloti: ${titles.drivers.name} dopo il round ${titles.drivers.index + 1}; squadre: ${titles.teams.name} dopo il round ${titles.teams.index + 1}.`);
}

async function main() {
    const asked = process.argv.slice(2).map(Number);
    const all = Array.from({ length: LAST_YEAR - FIRST_YEAR + 1 }, (_, i) => FIRST_YEAR + i);
    if (asked.some(y => !all.includes(y))) throw new Error(`stagioni possibili: ${all.join(', ')}`);
    const poles = readJson('data.json');
    for (const year of asked.length ? asked : all) await buildSeason(year, poles);
    const current = readJson('stats.json');
    writeStatsFile('stats.json', { ...current, pastSeasons: pastSeasons(current.year) });
}

main().catch(err => {
    console.error('❌ Archivio delle statistiche non creato:', err.message);
    process.exit(1);
});
