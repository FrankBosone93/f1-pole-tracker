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
// Uso manuale: node scripts/update-standings.js

const fs = require('fs');
const path = require('path');
const { matchTeam } = require('./lib/f1-mapping');
const { writeStatus } = require('./lib/status');
const { fetchJson } = require('./lib/http');
const { JOLPICA_HEADERS } = require('./lib/jolpica');
const { knownDriverNames, siteDriverName } = require('./lib/driver-names');
const { openf1Json, openf1Sessions } = require('./lib/openf1');

// Squadra di ogni pilota e vittorie, dai risultati di gara in calendar.json
// (OpenF1): la squadra è quella dell'ultima gara (l'elenco delle squadre di
// Jolpica non è in ordine affidabile: Lawson 2026 "RB F1 Team", "Red Bull").
function calendarFacts() {
    const lastTeam = new Map(), driverWins = new Map(), teamWins = new Map();
    try {
        const cal = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'calendar.json'), 'utf-8'));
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
    const races = (await openf1Sessions(season)).filter(s => s.session_type === 'Race')
        .filter(s => new Date(s.date_end) < now)
        .sort((a, b) => b.date_start.localeCompare(a.date_start));
    for (const session of races.slice(0, 3)) { // l'ultima, o la precedente se non ancora calcolata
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
            ...(session === races[0] ? {} : { updatedAt: new Date(session.date_end).toISOString() }),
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

// Classifica da Jolpica nel formato del sito, o null se non disponibile.
async function standingsFromJolpica() {
    const [d, c] = [
        await fetchJson('https://api.jolpi.ca/ergast/f1/current/driverStandings.json', { retries: 3, headers: JOLPICA_HEADERS }),
        await fetchJson('https://api.jolpi.ca/ergast/f1/current/constructorStandings.json', { retries: 3, headers: JOLPICA_HEADERS }),
    ];
    const dl = d?.MRData?.StandingsTable?.StandingsLists?.[0];
    const cl = c?.MRData?.StandingsTable?.StandingsLists?.[0];
    if (!dl?.DriverStandings?.length || !cl?.ConstructorStandings?.length) return null;
    const names = knownDriverNames();
    const { lastTeam } = calendarFacts();
    return {
        season: Number(dl.season),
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

const STANDINGS_JSON_PATH = path.join(__dirname, '..', 'standings.json');

async function main() {
    const year = new Date().getUTCFullYear();
    try {
        console.log('Richiesta classifica a OpenF1 ...');
        const fromOpenF1 = await standingsFromOpenF1(year);
        if (fromOpenF1) return save(fromOpenF1);
        console.warn('⚠️  OpenF1 senza classifica per l\'ultima gara: provo Jolpica.');
    } catch (err) {
        console.warn(`⚠️  OpenF1 non disponibile (${err.message}): provo Jolpica.`);
    }

    console.log('Richiesta classifica a Jolpica (api.jolpi.ca) ...');
    const jolpica = await standingsFromJolpica();
    const existing = fs.existsSync(STANDINGS_JSON_PATH) ? JSON.parse(fs.readFileSync(STANDINGS_JSON_PATH, 'utf-8')) : null;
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
    if (jolpica) return save(jolpica);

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

function save({ season, updatedAt = new Date().toISOString(), drivers, constructors }) {
    const newStandings = { season, updatedAt, drivers, constructors };

    let existing = null;
    if (fs.existsSync(STANDINGS_JSON_PATH)) {
        existing = JSON.parse(fs.readFileSync(STANDINGS_JSON_PATH, 'utf-8'));
    }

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
