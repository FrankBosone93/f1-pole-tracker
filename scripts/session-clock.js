// scripts/session-clock.js
//
// Orologio delle sessioni (workflow session-clock.yml): circa mezz'ora dopo la
// fine prevista di ogni sessione fa partire l'aggiornamento dei dati, le
// statistiche e le notifiche.
//
// Perché: i cron di GitHub partono in ritardo e nei weekend ne salta circa 7
// su 10 (calendario, dal 10 novembre 2026: 73 giri partiti su 243), così pole
// e GP arrivavano sul sito da una a sette ore dopo la fine. L'orologio arriva
// all'ora giusta con i timer di GitHub: ambienti del repository ("attesa-...",
// Settings > Environments) con un'attesa fissa, che non tengono accesa nessuna
// macchina (prova del 27 dicembre 2026: da 5 a 19 secondi di ritardo). Ogni
// giro legge calendar.json, sceglie il timer più lungo che ci sta, aspetta e
// si rilancia: basta quindi una partenza riuscita prima del weekend. Gli orari
// fissi degli altri workflow restano come riserva.
//
// All'appuntamento controlla su OpenF1 che la sessione sia davvero finita e
// che i risultati siano usciti, altrimenti ricontrolla ogni 5 minuti: con le
// bandiere rosse o la pioggia si può finire molto dopo (Interlagos 2026,
// qualifica: 87 minuti oltre l'orario previsto). Dopo un lancio guarda i file
// del sito: se manca ancora qualcosa rilancia, sempre più di rado.
// Anche dopo ogni giornata dei test invernali, per cui i segnali di fine sono
// altri (lib/winter-tests.js).
//
// Uso (workflow): node scripts/session-clock.js
//   STATO = memoria dell'orologio tra un giro e l'altro (JSON, la scrive lui)
//   PROVA = orario UTC di un appuntamento finto: a quell'ora lancia un
//           aggiornamento vero, una volta sola
// Scrive in $GITHUB_OUTPUT action (wait, con timer e scade; update; stop) e
// stato, da passare al giro dopo.
// Dal computer: node scripts/session-clock.js --list  (prossimi appuntamenti)

const fs = require('fs');
const path = require('path');
const { fetchJson, sleep } = require('./lib/http');
const { openf1Json, openf1Sessions, CIRCUIT_MAP } = require('./lib/openf1');
const { warnDeadline } = require('./lib/gp-data');
const { testDays, dayEnd, testDayState } = require('./lib/winter-tests');

const MINUTE = 60000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;

// Dal più lungo al più corto: nomi e minuti sono quelli impostati nel
// repository (Settings > Environments > Wait timer).
const TIMERS = [
    { environment: 'attesa-1-giorno', minutes: 1440 },
    { environment: 'attesa-3-ore', minutes: 180 },
    { environment: 'attesa-30-minuti', minutes: 30 },
    { environment: 'attesa-5-minuti', minutes: 5 },
];
// Per un appuntamento un timer si usa solo se dopo restano almeno questi
// minuti (può scattare un po' tardi); gli ultimi li aspetta questo script.
const MARGIN_MINUTES = 3;
// OpenF1 gratuita riapre 30 minuti dopo la fine prevista della sessione.
const AFTER_END_MINUTES = 31;
// Una sessione conta come finita dopo questi minuti dal segnale di OpenF1.
const SETTLE_MINUTES = 10;
// Minuti tra un lancio e il successivo finché manca qualcosa (poi l'ultimo).
const RETRY_MINUTES = [8, 8, 10, 15, 30, 30, 60];
// Più lontano di così l'orologio si ferma: riparte con uno dei suoi orari.
const MAX_DAYS = 3;

// Nome su OpenF1 e durata prevista (date_end di OpenF1 è sempre quella del
// programma, anche se la sessione finisce prima o dopo).
const SESSIONS = {
    fp1: { name: 'Practice 1', minutes: 60, label: 'Prove libere 1' },
    fp2: { name: 'Practice 2', minutes: 60, label: 'Prove libere 2' },
    fp3: { name: 'Practice 3', minutes: 60, label: 'Prove libere 3' },
    sprintQualy: { name: 'Sprint Qualifying', minutes: 44, label: 'Qualifiche Sprint' },
    sprintRace: { name: 'Sprint', minutes: 60, label: 'Sprint' },
    qualy: { name: 'Qualifying', minutes: 60, label: 'Qualifica' },
    race: { name: 'Race', minutes: 120, label: 'Gara' },
};
const label = a => (a.key === 'season' ? `Fine stagione ${a.year}`
    : a.key === 'test' ? `Test invernali, giorno ${a.day}, ${a.circuit}`
        : `${SESSIONS[a.key].label}, ${a.circuit}`);

// --- Appuntamenti ---------------------------------------------------------------

// Gli appuntamenti del calendario in ordine di orario, { id, key, year,
// circuit, at, until, done }: at = quando scatta, until = fin quando si
// riprova, done = sul sito c'è già tutto (e la notifica, se prevista, è
// partita). In ingresso il contenuto dei file del sito (readFiles).
function appointments({ calendar, telemetry, notifiedPole, notified, notifiedSeason, notifiedTests }) {
    const list = [];
    const add = (year, race) => {
        const gp = `${year}|${race.circuit}`;
        const start = key => {
            const s = race.schedule?.[key];
            return s?.date && s.time ? Date.parse(`${s.date}T${s.time}`) : null; // senza orario non c'è niente da centrare
        };
        for (const [key, { minutes }] of Object.entries(SESSIONS)) {
            if (!start(key)) continue;
            const at = start(key) + (minutes + AFTER_END_MINUTES) * MINUTE;
            // Prove libere e Sprint: solo i risultati, senza notifica.
            let until = at + 2 * HOUR, done = !!race.results?.[key]?.length;
            if (key === 'qualy') {
                // La notifica della pole parte solo prima del via della gara.
                until = start('race') || until;
                done = notifiedPole?.pole === gp && !!telemetry?.seasons?.[year]?.circuits?.[race.circuit];
            } else if (key === 'race') {
                // La notifica del GP parte con tutti i dati, o dalla scadenza
                // del giorno dopo con quelli che ci sono (lib/gp-data.js).
                until = warnDeadline(race) + 4 * HOUR;
                done = notified?.gp === gp;
            }
            list.push({ id: `${gp}|${key}`, key, year, circuit: race.circuit, at, until, done });
        }
    };
    const season = Number(calendar.season);
    const races = calendar.races || [];
    races.forEach(r => add(season, r));
    if (calendar.nextSeason?.race) add(Number(calendar.nextSeason.season), calendar.nextSeason.race);

    // Test invernali: i risultati di ogni giornata e, dopo l'ultima di ogni
    // sessione di test, la sua notifica (notify-tests.js).
    testDays(calendar.tests).forEach(({ test, key, day, rows }) => {
        const last = day.date === test.date;
        const at = dayEnd(day) + AFTER_END_MINUTES * MINUTE;
        list.push({
            id: `${season}|test|${day.date}`, key: 'test', year: season, circuit: test.circuit, day: Number(key.slice(3)), date: day.date,
            at, until: at + (last ? 26 : 4) * HOUR, done: !!rows?.length && (!last || notifiedTests?.test === test.date),
        });
    });

    // Notifica di fine stagione: dalle 8:00 UTC del giorno dopo l'ultima gara
    // (notify-season.js, che aspetta il racconto al massimo un giorno).
    const lastDate = races.map(r => r.date).filter(Boolean).sort().pop();
    if (lastDate) {
        const at = Date.parse(`${lastDate}T08:02:00Z`) + DAY;
        list.push({ id: `${season}|fine`, key: 'season', year: season, circuit: null, at, until: at + 26 * HOUR, done: notifiedSeason?.season === season });
    }
    return list.sort((a, b) => a.at - b.at);
}

// --- Cosa fare adesso -----------------------------------------------------------

// Attesa fino a target: con un timer di GitHub se dopo restano almeno margin
// minuti, altrimenti dentro lo script (pochi minuti).
function waitFor(session, target, now, margin) {
    const timer = TIMERS.find(t => (t.minutes + margin) * MINUTE <= target - now);
    return { action: timer ? 'wait' : 'sleep', timer, session, target };
}

// memo = ultimo lancio: { id dell'appuntamento, n = quanti lanci, at = quando }.
// action: check = l'appuntamento è arrivato, wait = timer, sleep = ultimi
// minuti, stop = niente di vicino.
function plan(list, now, memo = null) {
    const due = list.filter(a => a.at <= now && now < a.until && !a.done).pop();
    const next = list.find(a => a.at > now && !a.done);
    if (due) {
        const retryAt = memo?.id === due.id ? memo.at + RETRY_MINUTES[Math.min(memo.n, RETRY_MINUTES.length) - 1] * MINUTE : now;
        if (retryAt <= now) return { action: 'check', session: due };
        if (!next || retryAt < next.at) return waitFor(due, retryAt, now, 0);
    }
    if (!next || next.at - now > MAX_DAYS * DAY) return { action: 'stop', session: next };
    return waitFor(next, next.at, now, MARGIN_MINUTES);
}

// La sessione è finita e OpenF1 ha i risultati? { ready, why }.
async function sessionState(a) {
    if (a.key === 'season') return { ready: true, why: 'la stagione è finita' };
    const name = SESSIONS[a.key]?.name;
    const get = endpoint => openf1Json(`https://api.openf1.org/v1/${endpoint}`)
        .catch(err => { if (err.status === 404) return []; throw err; }); // 404 = nessun dato
    try {
        const s = (await openf1Sessions(a.year)).find(x => (a.key === 'test' ? x.date_start.startsWith(a.date) : x.session_name === name)
            && !x.is_cancelled && (CIRCUIT_MAP[x.circuit_short_name] || x.circuit_short_name) === a.circuit);
        // Programma cambiato: l'aggiornamento riscrive gli orari in calendar.json.
        if (!s) return { ready: true, why: 'non è più nel programma, aggiorno il calendario' };
        if (Date.parse(s.date_end) > Date.now()) return { ready: true, why: `spostata (nuova fine ${s.date_end}), aggiorno il calendario` };
        if (a.key === 'test') return await testDayState(s);
        // Fine vera: "SESSION FINISHED". Una bandiera rossa è un altro segnale
        // ("SESSION ABORTED"), quindi durante un'interruzione si aspetta. In
        // qualifica la fine c'è dopo ogni fase: vale quella della terza.
        const end = (await get(`race_control?session_key=${s.session_key}`))
            .filter(m => m.message === 'SESSION FINISHED' && (!name.includes('Qualifying') || m.qualifying_phase === 3))
            .map(m => Date.parse(m.date)).sort((x, y) => x - y).pop();
        if (!end) return { ready: false, why: 'non è ancora finita' };
        if (Date.now() - end < SETTLE_MINUTES * MINUTE) return { ready: false, why: `appena finita (${utc(end)} UTC)` };
        if (!(await get(`session_result?session_key=${s.session_key}`)).length) return { ready: false, why: 'risultati non ancora pubblicati su OpenF1' };
        return { ready: true, why: `finita alle ${utc(end)} UTC, risultati pubblicati` };
    } catch (err) {
        return { ready: false, why: err.status === 401 ? 'OpenF1 è ancora chiusa' : `OpenF1 non risponde (${err.message})` };
    }
}

// Dopo il controllo: si lancia l'aggiornamento o si ricontrolla. Finché OpenF1
// non dà il via libera si ricontrolla ogni 5 minuti per tre ore, poi ogni 30;
// intanto dopo due ore, e poi una volta l'ora, si lancia comunque (per
// qualifica e gara c'è il ripiego di Jolpica).
function decide(session, ready, now, memo) {
    const last = memo?.id === session.id ? memo : null; // ultimo lancio per questa sessione
    const forceAt = last ? last.at + HOUR : session.at + 2 * HOUR;
    if (!ready && now < forceAt) return waitFor(session, now + (now - session.at < 3 * HOUR ? 5 : 30) * MINUTE, now, 0);
    return { action: 'update', session, memo: { id: session.id, n: (last?.n || 0) + 1, at: now } };
}

// --- Un solo orologio alla volta --------------------------------------------------

// Il giro già attivo che rende inutile questo, o null. Non si usa concurrency
// di GitHub: metterebbe i doppioni in coda e poi li annullerebbe, riempiendo
// l'elenco dei giri di "cancelled".
//   - Un giro partito da un orario (titolo con "avvio") si ferma se c'è già un
//     orologio che gira o un altro avvio partito prima.
//   - Un giro rilanciato si ferma solo se ce n'è un altro rilanciato prima,
//     che non sia quello che lo ha appena lanciato (parent).
//   - Dopo 26 ore (il timer più lungo ne dura 24) un giro è rimasto appeso:
//     non conta.
const START_SUFFIX = ': avvio'; // run-name di session-clock.yml
function rivalRun(runs, { id, parent, now }) {
    const alive = r => r.status !== 'completed' && r.id !== id && r.id !== parent && !r.display_title.startsWith('Prova')
        && now - Date.parse(r.created_at) < 26 * HOUR;
    const relaunched = r => !r.display_title.endsWith(START_SUFFIX);
    return runs.find(r => alive(r) && (parent ? relaunched(r) && r.id < id : relaunched(r) || r.id < id)) || null;
}

async function findRival(parent) {
    const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_REF_NAME, GH_TOKEN } = process.env;
    if (!GITHUB_RUN_ID) return null; // dal computer
    try {
        const { workflow_runs: runs } = await fetchJson(
            `https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/workflows/session-clock.yml/runs?branch=${encodeURIComponent(GITHUB_REF_NAME)}&per_page=100`,
            { retries: 3, headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${GH_TOKEN}` } });
        return rivalRun(runs, { id: Number(GITHUB_RUN_ID), parent, now: Date.now() });
    } catch (err) {
        // Meglio due orologi (un aggiornamento doppio non fa danni) che nessuno.
        console.warn(`⚠️  Elenco dei giri non disponibile (${err.message}): vado avanti.`);
        return null;
    }
}

// --- Giro -------------------------------------------------------------------------

const readJson = rel => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8')); } catch (err) { return null; } };
function readFiles() {
    const calendar = readJson('calendar.json');
    if (!calendar) throw new Error('calendar.json non trovato o illeggibile');
    return {
        calendar,
        telemetry: readJson('telemetry.json'),
        notifiedPole: readJson('status/notified-pole.json'),
        notified: readJson('status/notified.json'),
        notifiedSeason: readJson('status/notified-season.json'),
        notifiedTests: readJson('status/notified-tests.json'),
    };
}

// PROVA: un solo appuntamento, all'orario indicato e con l'ultima gara
// disputata (così si prova anche il controllo su OpenF1); un lancio e basta.
function testList(files, when, memo) {
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(when) ? Date.parse(when) : NaN;
    if (Number.isNaN(at)) throw new Error('PROVA: serve un orario UTC, es. 2026-12-28T15:40:00Z');
    const last = appointments(files).filter(a => a.key === 'race' && a.at < Date.now()).pop();
    if (!last) throw new Error('PROVA: nessuna gara disputata in questa stagione');
    return [{ ...last, id: 'prova', at, until: at + HOUR, done: memo?.id === 'prova' }];
}

const utc = ms => new Date(ms).toISOString().slice(11, 16);
const italian = ms => new Date(ms).toLocaleString('it-IT', { timeZone: 'Europe/Rome', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
// Nel log del giro e nel suo riepilogo su GitHub.
function say(text) {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}
function output(values) {
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''));
}

async function main() {
    if (process.argv.includes('--list')) {
        appointments(readFiles()).filter(a => a.until > Date.now()).slice(0, 12)
            .forEach(a => console.log(`${italian(a.at)}  ${label(a)}${a.done ? ' (già fatto)' : ''}`));
        return;
    }
    let state = {};
    try { state = JSON.parse(process.env.STATO || '{}'); } catch (err) { console.warn('⚠️  STATO illeggibile: riparto da zero.'); }
    const test = process.env.PROVA;

    const rival = test ? null : await findRival(state.da);
    if (rival) {
        say(`✋ C'è già un orologio attivo (giro ${rival.id}): questo si ferma.`);
        return output({ action: 'stop' });
    }

    const files = readFiles();
    const list = test ? testList(files, test, state.memo) : appointments(files);
    const launched = list.find(a => a.id === state.memo?.id);
    if (launched?.done) say(`✅ ${label(launched)}: fatto.`);

    let step = plan(list, Date.now(), state.memo);
    while (step.action === 'sleep') {
        say(`⏱️ ${label(step.session)}: aspetto le ${utc(step.target)} UTC.`);
        await sleep(step.target - Date.now());
        step = plan(list, Date.now(), state.memo);
    }
    if (step.action === 'check') {
        const { session } = step;
        const { ready, why } = await sessionState(session);
        say(`🔎 ${label(session)}: ${why}.`);
        step = decide(session, ready, Date.now(), state.memo);
        if (step.action === 'update') say(`🚀 Lancio dell'aggiornamento${step.memo.n > 1 ? ` (tentativo ${step.memo.n})` : ''}, ${Math.round((Date.now() - session.at) / MINUTE)} minuti dopo l'appuntamento.`);
    }

    if (step.action === 'stop') {
        say(step.session
            ? `💤 Prossimo appuntamento ${italian(step.session.at)} (${label(step.session)}): è lontano, l'orologio si ferma e riparte con uno dei suoi orari.`
            : '💤 Nessun appuntamento: l\'orologio si ferma.');
        return output({ action: 'stop' });
    }
    const stato = JSON.stringify({ da: Number(process.env.GITHUB_RUN_ID), memo: step.memo || state.memo });
    if (step.action === 'update') return output({ action: 'update', stato });
    say(`⏳ ${label(step.session)}: prossimo controllo ${italian(step.target)}, timer da ${step.timer.minutes} minuti.`);
    output({ action: 'wait', timer: step.timer.environment, scade: Math.round(Date.now() / 1000) + step.timer.minutes * 60, stato });
}

module.exports = { TIMERS, SESSIONS, appointments, plan, decide, sessionState, rivalRun, main };

if (require.main === module) {
    main().catch(err => {
        console.error('❌ Errore dell\'orologio:', err.message);
        process.exit(1);
    });
}
