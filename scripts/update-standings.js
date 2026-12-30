// scripts/update-standings.js
//
// Scarica la classifica REALE del campionato piloti e costruttori (stagione
// in corso) e aggiorna standings.json. Fonti, in ordine:
//   1. OpenF1 (championship_drivers / championship_teams dopo l'ultima gara
//      o sprint): stessa fonte di tutti gli altri dati del weekend, aggiornata
//      subito dopo la gara; bloccata però durante le sessioni live;
//   2. Jolpica (api.jolpi.ca, archivio erede di Ergast).
// Le due coincidevano al 2026-10-26 (dopo Austin). Prima la fonte era
// f1api.dev, che ometteva i piloti non più in griglia (Tsunoda nel 2026). Gira dopo ogni gara
// (i punti si assegnano in gara, non in qualifica), insieme a
// check-pole-penalty.js — vedi .github/workflows/update-standings.yml.
//
// Ognuna delle due può essere ferma alla sessione precedente (OpenF1 finché non
// calcola l'ultima, Jolpica per qualche ora). updatedAt dice sempre fin dove
// arriva la classifica: adesso, se comprende tutte le Sprint e le gare già
// partite, altrimenti la fine dell'ultima che comprende. Vale la più recente
// delle due, e mai al posto di una già salvata più recente (dal 2026-12-30:
// prima, con i punti dell'ultima gara già arrivati da Jolpica, un giro in cui
// OpenF1 non li aveva ancora riportava la classifica a quella di prima).
//
// Uso manuale: node scripts/update-standings.js

const fs = require('fs');
const path = require('path');
const { matchTeam } = require('./lib/f1-mapping');
const { writeStatus } = require('./lib/status');
const { jolpicaJson } = require('./lib/jolpica');
const { knownDriverNames, siteDriverName } = require('./lib/driver-names');
const { openf1Json, openf1Sessions } = require('./lib/openf1');

const ROOT = path.join(__dirname, '..');
const STANDINGS_JSON_PATH = path.join(ROOT, 'standings.json');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf-8'));

// Squadra di ogni pilota e vittorie, dai risultati di gara in calendar.json
// (OpenF1): la squadra è quella dell'ultima gara (l'elenco delle squadre di
// Jolpica non è in ordine affidabile: Lawson 2026 "RB F1 Team", "Red Bull").
function calendarFacts() {
    const lastTeam = new Map(), driverWins = new Map(), teamWins = new Map();
    try {
        const cal = readJson('calendar.json');
        cal.races.filter(r => r.results?.race).sort((a, b) => a.date.localeCompare(b.date)).forEach(r => {
            r.results.race.forEach(x => lastTeam.set(x.driver, x.team));
            const w = r.results.race.find(x => x.position === 1);
            if (w) { driverWins.set(w.driver, (driverWins.get(w.driver) || 0) + 1); teamWins.set(w.team, (teamWins.get(w.team) || 0) + 1); }
        });
    } catch (e) { /* senza calendario: squadre dalla fonte, vittorie 0 */ }
    return { lastTeam, driverWins, teamWins };
}

// Classifica da OpenF1, o null se non disponibile.
async function standingsFromOpenF1(season) {
    const now = new Date();
    const started = (await openf1Sessions(season))
        .filter(s => s.session_type === 'Race' && !s.is_cancelled && new Date(s.date_start) <= now)
        .sort((a, b) => b.date_start.localeCompare(a.date_start));
    for (const session of started.filter(s => new Date(s.date_end) < now).slice(0, 3)) { // l'ultima, o la precedente se non ancora calcolata
        const drv = await openf1Json(`https://api.openf1.org/v1/championship_drivers?session_key=${session.session_key}`).catch(() => []);
        const teams = await openf1Json(`https://api.openf1.org/v1/championship_teams?session_key=${session.session_key}`).catch(() => []);
        if (!drv.length || !teams.length) continue;
        const info = new Map((await openf1Json(`https://api.openf1.org/v1/drivers?session_key=${session.session_key}`)).map(d => [d.driver_number, d]));
        // Piloti in classifica ma assenti dall'ultima gara (es. Tsunoda 2026):
        // nome dalla loro ultima sessione nota.
        for (const d of drv.filter(x => !info.has(x.driver_number))) {
            const all = await openf1Json(`https://api.openf1.org/v1/drivers?driver_number=${d.driver_number}`).catch(() => []);
            const last = all.sort((a, b) => b.session_key - a.session_key)[0];
            if (last) info.set(d.driver_number, last);
        }
        const names = knownDriverNames();
        const { lastTeam, driverWins, teamWins } = calendarFacts();
        console.log(`Classifica OpenF1 dopo: ${session.session_name} di ${session.circuit_short_name} (${session.date_start.slice(0, 10)})`);
        return {
            season: Number(season),
            // Senza i punti dell'ultima gara la classifica è quella della
            // sessione precedente (es. la Sprint): la data dev'essere la sua.
            // Con quella di adesso sembrerebbe già aggiornata dopo la gara
            // (lib/standings-fresh.js) e notifica e racconto del GP userebbero
            // i punti vecchi (dal 2026-12-28).
            ...(session === started[0] ? {} : { updatedAt: new Date(session.date_end).toISOString() }),
            drivers: drv.sort((a, b) => a.position_current - b.position_current).map(x => {
                const d = info.get(x.driver_number) || {};
                const driver = siteDriverName(d, names) || `#${x.driver_number}`;
                return { position: x.position_current, driver, team: lastTeam.get(driver) || matchTeam(d.team_name || ''), points: x.points_current, wins: driverWins.get(driver) || 0 };
            }),
            constructors: teams.sort((a, b) => a.position_current - b.position_current).map(x => {
                const team = matchTeam(x.team_name);
                return { position: x.position_current, team, points: x.points_current, wins: teamWins.get(team) || 0 };
            }),
        };
    }
    return null;
}

// Fin dove arriva la classifica di Jolpica: la fine dell'ultima Sprint o gara
// che comprende, o undefined se comprende tutte quelle già partite (o se
// calendar.json non è di quella stagione). round = GP a cui si riferisce; wins =
// vittorie di tutti i piloti, cioè le gare comprese: se manca quella del round,
// la classifica si ferma alla sua Sprint.
const SESSION_HOURS = { sprintRace: 1, race: 2 };
function jolpicaUpdatedAt(season, round, wins) {
    let calendar = null;
    try { calendar = readJson('calendar.json'); } catch (e) { /* senza calendario non si può dire */ }
    if (Number(calendar?.season) !== season) return undefined;
    const started = calendar.races.flatMap(r => Object.entries(SESSION_HOURS).filter(([key]) => r.schedule?.[key]?.date).map(([key, hours]) => {
        const start = Date.parse(`${r.schedule[key].date}T${r.schedule[key].time || '23:59:59Z'}`);
        return { round: r.round, key, start, end: start + hours * 3600000 };
    })).filter(s => s.start <= Date.now()).sort((a, b) => a.start - b.start);
    const racesUpToRound = started.filter(s => s.key === 'race' && s.round <= round).length;
    const included = started.filter(s => s.round < round || (s.round === round && (s.key !== 'race' || wins >= racesUpToRound))).at(-1);
    return !included || included === started.at(-1) ? undefined : new Date(included.end).toISOString();
}

// Classifica da Jolpica nel formato del sito, o null se non disponibile.
async function standingsFromJolpica() {
    const d = await jolpicaJson('current/driverStandings.json');
    const c = await jolpicaJson('current/constructorStandings.json');
    const dl = d?.MRData?.StandingsTable?.StandingsLists?.[0];
    const cl = c?.MRData?.StandingsTable?.StandingsLists?.[0];
    if (!dl?.DriverStandings?.length || !cl?.ConstructorStandings?.length) return null;
    const names = knownDriverNames();
    const { lastTeam } = calendarFacts();
    const updatedAt = jolpicaUpdatedAt(Number(dl.season), Math.min(Number(dl.round), Number(cl.round)), dl.DriverStandings.reduce((n, x) => n + Number(x.wins), 0));
    console.log(`Classifica Jolpica dopo il round ${dl.round}${updatedAt ? ', senza i punti dell\'ultima sessione' : ''}.`);
    return {
        season: Number(dl.season),
        ...(updatedAt ? { updatedAt } : {}),
        drivers: dl.DriverStandings.map(x => {
            const driver = siteDriverName({ first_name: x.Driver.givenName, last_name: x.Driver.familyName }, names);
            return {
            position: Number(x.position),
            driver,
            team: lastTeam.get(driver) || matchTeam((x.Constructors || []).slice(-1)[0]?.name || ''),
            points: Number(x.points),
            wins: Number(x.wins),
            };
        }),
        constructors: cl.ConstructorStandings.map(x => ({
            position: Number(x.position),
            team: matchTeam(x.Constructor.name),
            points: Number(x.points),
            wins: Number(x.wins),
        })),
    };
}

async function main() {
    const year = new Date().getUTCFullYear();
    const existing = fs.existsSync(STANDINGS_JSON_PATH) ? readJson('standings.json') : null;
    let older = null; // classifica di OpenF1 ferma alla sessione precedente
    try {
        console.log('Richiesta classifica a OpenF1 ...');
        const fromOpenF1 = await standingsFromOpenF1(year);
        if (fromOpenF1 && !fromOpenF1.updatedAt) return save(fromOpenF1, existing);
        older = fromOpenF1;
        console.warn('⚠️  OpenF1 senza classifica per l\'ultima gara: provo Jolpica.');
    } catch (err) {
        console.warn(`⚠️  OpenF1 non disponibile (${err.message}): provo Jolpica.`);
    }

    console.log('Richiesta classifica a Jolpica (api.jolpi.ca) ...');
    let jolpica = null;
    try {
        jolpica = await standingsFromJolpica();
    } catch (err) {
        if (!older) throw err;
        console.warn(`⚠️  Jolpica non disponibile (${err.message}).`);
    }
    // La più recente delle due; a pari sessione OpenF1.
    const until = s => (s.updatedAt ? Date.parse(s.updatedAt) : Infinity);
    if (older && !(jolpica && jolpica.season === older.season && until(jolpica) > until(older))) return save(older, existing);

    // Pausa invernale: finché non pubblica la stagione nuova, Jolpica
    // risponde ancora con la classifica finale di quella passata. Se è già
    // salvata resta com'è: riscritta da qui, con calendar.json già passato
    // alla stagione nuova (senza risultati), i piloti che hanno cambiato
    // squadra durante l'anno prendevano quella sbagliata (Lawson 2026:
    // "Red Bull" invece di "RB").
    if (jolpica && jolpica.season < year && existing && Number(existing.season) === jolpica.season) {
        console.log(`Nessuna classifica ${year} ancora disponibile (stagione non iniziata): resta quella ${existing.season} già salvata.`);
        return;
    }
    if (jolpica) return save(jolpica, existing);

    // Pausa invernale: da gennaio alla prima gara nessuna fonte ha ancora la
    // classifica della stagione nuova. Non è un errore (prima il badge del
    // sito restava rosso per settimane): resta la classifica finale della
    // stagione precedente già salvata.
    if (existing && Number(existing.season) < year) {
        console.log(`Nessuna classifica ${year} ancora disponibile (stagione non iniziata): resta quella ${existing.season}.`);
        return;
    }
    throw new Error('Classifica non disponibile né su OpenF1 né su Jolpica.');
}

function save({ season, updatedAt, drivers, constructors }, existing) {
    // Mai una classifica più vecchia al posto di quella già salvata: di una
    // stagione passata, o senza una sessione che quella salvata comprende.
    const newer = existing && (Number(existing.season) > season
        || (Number(existing.season) === season && updatedAt && Date.parse(existing.updatedAt) > Date.parse(updatedAt)));
    if (newer) {
        console.log(`Resta la classifica già salvata (${existing.season}, ${existing.updatedAt}): quella trovata è più vecchia (${season}${updatedAt ? `, ferma al ${updatedAt}` : ''}).`);
        return;
    }
    const newStandings = { season, updatedAt: updatedAt || new Date().toISOString(), drivers, constructors };

    const isSame = existing &&
        existing.season === newStandings.season &&
        JSON.stringify(existing.drivers) === JSON.stringify(newStandings.drivers) &&
        JSON.stringify(existing.constructors) === JSON.stringify(newStandings.constructors);

    if (isSame) {
        console.log('Nessuna modifica: la classifica era già aggiornata.');
        return;
    }

    fs.writeFileSync(STANDINGS_JSON_PATH, JSON.stringify(newStandings, null, 2) + '\n', 'utf-8');
    console.log(`✅ standings.json aggiornato (stagione ${season}).`);
    console.log('Top 3 piloti:', drivers.slice(0, 3).map(d => `${d.driver} (${d.points}pt)`).join(', '));
    console.log('Top 3 costruttori:', constructors.slice(0, 3).map(c => `${c.team} (${c.points}pt)`).join(', '));
}

main()
    .then(() => writeStatus('standings', true))
    .catch(err => {
        console.error('❌ Errore durante l\'aggiornamento classifiche:', err.message);
        writeStatus('standings', false, err.message);
        process.exit(1);
    });
