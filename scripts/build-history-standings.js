// scripts/build-history-standings.js
//
// Classifica finale piloti e costruttori delle stagioni nel pannello
// "Stagioni" del sito (dal 2026-12-25): history/standings/{anno}.json, nello
// stesso formato di standings.json (posizione, pilota, squadra, punti,
// vittorie). Il sito la mostra con il tasto "Classifiche" dentro l'anno.
//
// Fonti: la stagione di standings.json (l'ultima conclusa, finché il
// calendario non passa all'anno nuovo) si copia da lì; le altre vengono da
// Jolpica (classifica finale dell'anno). Nomi dei piloti e squadra di ogni
// pilota come in history/{anno}.json: il nome già usato per quel cognome e
// la squadra dell'ultima gara corsa (Jolpica elenca le squadre di un pilota
// senza un ordine affidabile).
//
// Gira da sola dentro archive-finished-season.js: quando una stagione nuova
// entra in history/index.json, scrive la sua classifica appena standings.json
// comprende l'ultima gara. Un anno già scritto e non più in corso non si
// riscrive. Uso manuale:
//   node scripts/build-history-standings.js            (anni mancanti)
//   node scripts/build-history-standings.js 2023 --force  (riscrive un anno)

const fs = require('fs');
const path = require('path');
const { matchTeam } = require('./lib/f1-mapping');
const { fetchJson } = require('./lib/http');
const { standingsIncludeRace } = require('./lib/standings-fresh');
const { JOLPICA_HEADERS } = require('./lib/jolpica');
const { knownDriverNames, siteDriverName, surnameKey } = require('./lib/driver-names');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'history', 'standings');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf-8'));

function historyFacts(year) {
    const races = (readJson(`history/${year}.json`).races || [])
        .filter(r => r.results?.race?.length)
        .sort((a, b) => a.date.localeCompare(b.date));
    const lastTeam = new Map(), drivers = new Set(), teams = new Set();
    races.forEach(r => r.results.race.forEach(x => { lastTeam.set(surnameKey(x.driver), x.team); drivers.add(x.driver); teams.add(x.team); }));
    return { lastTeam, drivers: [...drivers], teams };
}

// Nome della squadra come nelle gare dell'anno ("Sauber" di Jolpica è
// "Kick Sauber" nelle gare 2024-2025).
function raceTeamName(team, teams) {
    if (teams.has(team)) return team;
    const k = team.toLowerCase();
    return [...teams].find(t => t.toLowerCase().includes(k) || k.includes(t.toLowerCase())) || team;
}

async function fromJolpica(year) {
    const get = kind => fetchJson(`https://api.jolpi.ca/ergast/f1/${year}/${kind}.json?limit=100`, { retries: 3, headers: JOLPICA_HEADERS });
    const d = (await get('driverStandings'))?.MRData?.StandingsTable?.StandingsLists?.[0];
    const c = (await get('constructorStandings'))?.MRData?.StandingsTable?.StandingsLists?.[0];
    if (!d?.DriverStandings?.length || !c?.ConstructorStandings?.length) throw new Error(`classifica ${year} non disponibile su Jolpica`);
    const { lastTeam, drivers, teams } = historyFacts(year);
    const names = knownDriverNames(drivers);
    const out = {
        season: year,
        updatedAt: new Date().toISOString(),
        drivers: d.DriverStandings.map(x => {
            const driver = siteDriverName({ first_name: x.Driver.givenName, last_name: x.Driver.familyName }, names);
            return {
                position: Number(x.position),
                driver,
                team: lastTeam.get(surnameKey(x.Driver.familyName)) || matchTeam((x.Constructors || []).slice(-1)[0]?.name || ''),
                points: Number(x.points),
                wins: Number(x.wins),
            };
        }),
        constructors: c.ConstructorStandings.map(x => ({
            position: Number(x.position),
            team: raceTeamName(matchTeam(x.Constructor.name), teams),
            points: Number(x.points),
            wins: Number(x.wins),
        })),
    };
    // Squadre con un nome che le gare dell'anno non usano: da controllare.
    const odd = out.constructors.map(t => t.team).filter(t => !teams.has(t));
    if (odd.length) console.warn(`⚠️  ${year}: squadre non trovate nelle gare dell'anno: ${odd.join(', ')}`);
    return out;
}

// Contenuto senza la data: un file si riscrive solo se cambia la classifica.
const sameStandings = (a, b) => JSON.stringify([a.drivers, a.constructors]) === JSON.stringify([b.drivers, b.constructors]);

// Scrive le classifiche che mancano (o, con force, tutte quelle chieste).
// Ritorna gli anni ancora in attesa della classifica dopo l'ultima gara.
async function ensureHistoryStandings({ years = readJson('history/index.json').years, force = false } = {}) {
    const current = readJson('standings.json');
    const calendar = readJson('calendar.json');
    const lastRace = (calendar.races || []).reduce((l, r) => (!l || r.round > l.round ? r : l), null);
    const waiting = [], failed = [];
    fs.mkdirSync(OUT_DIR, { recursive: true });
    for (const year of years) {
        const file = path.join(OUT_DIR, `${year}.json`);
        const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : null;
        let data;
        if (Number(calendar.season) === year) {
            // Stagione appena conclusa: solo quando standings.json comprende
            // l'ultima gara. Poi segue le correzioni (es. una squalifica
            // decisa dopo) finché il calendario non passa all'anno nuovo.
            if (!standingsIncludeRace(current, year, lastRace)) {
                if (!existing) waiting.push(year);
                continue;
            }
            data = { season: year, updatedAt: current.updatedAt, drivers: current.drivers, constructors: current.constructors };
        } else {
            if (existing && !force) continue;
            try {
                data = Number(current?.season) === year
                    ? { season: year, updatedAt: current.updatedAt, drivers: current.drivers, constructors: current.constructors }
                    : await fromJolpica(year);
            } catch (err) {
                failed.push(`${year}: ${err.message}`);
                continue;
            }
        }
        if (existing && sameStandings(existing, data)) continue;
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
        console.log(`Classifica finale ${year}: ${data.drivers.length} piloti, ${data.constructors.length} squadre. Campione ${data.drivers[0].driver} (${data.drivers[0].points}), costruttori ${data.constructors[0].team} (${data.constructors[0].points}).`);
    }
    if (waiting.length) console.log(`Classifica finale ${waiting.join(', ')}: standings.json non comprende ancora l'ultima gara, riproverò al prossimo giro.`);
    if (failed.length) throw new Error(`classifiche finali non disponibili (${failed.join('; ')})`);
    return waiting;
}

module.exports = { ensureHistoryStandings };

if (require.main === module) {
    const args = process.argv.slice(2);
    const only = args.filter(a => /^\d{4}$/.test(a)).map(Number);
    ensureHistoryStandings({ ...(only.length ? { years: only } : {}), force: args.includes('--force') })
        .catch(err => { console.error('❌', err.message); process.exit(1); });
}
