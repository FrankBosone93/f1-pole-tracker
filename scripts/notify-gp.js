// scripts/notify-gp.js
//
// Dopo ogni GP controlla che i dati del sito siano aggiornati e invia una
// notifica push con il riepilogo. Dal 2026-12-11 il titolo racconta il fatto
// principale della gara (lib/gp-title.js, es. "🚀 Antonelli vince a Monza
// partendo 19°"; prima "✅ GP di Austin 2026" o "⚠️ …" con dati mancanti);
// sotto podio e leader del mondiale con i soli cognomi, e in fondo l'elenco
// di cosa manca, se manca qualcosa.
//
// Controlli sull'ultimo GP con risultato di gara in calendar.json:
//   - pole in data.json            (update-poles.js)
//   - risultati di gara            (update-calendar.js)
//   - classifica aggiornata dopo la gara (update-standings.js)
//   - telemetria del giro di pole  (build-telemetry.js)
//   - passo gara                   (build-race-pace.js)
//
// Una sola notifica per GP: lo stato è in status/notified.json. Il ✅ parte
// appena i dati sono completi; se il giorno dopo la gara alle 7:00 UTC manca
// ancora qualcosa (es. il passo gara) parte il ⚠️ con i dati che ci sono e
// "❌ Non aggiornati: …". Dal 2026-11-08 dopo il ⚠️ non parte più il ✅
// quando i dati si completano (prima arrivavano due notifiche), e senza i
// risultati di gara non parte nulla per gli iscritti: si aspetta. Dal
// 2026-11-10, passata la stessa scadenza senza risultati, parte un solo
// avviso al proprietario del sito, così un GP senza risultati non resta senza
// notifica senza che nessuno lo sappia.
//
// Il tocco apre il racconto del GP nelle Statistiche: dal 2026-11-10 la
// notifica aspetta che il sito online abbia le statistiche di questo GP
// (lib/live-site.js). Prima partiva insieme al loro ricalcolo
// (update-stats.yml, avviato dallo stesso aggiornamento dei dati): l'8
// novembre 16 secondi prima che fossero salvate, e chi la toccava subito
// vedeva il racconto vecchio o quello del GP precedente.
//
// Invio alla web app con lib/notify-channels.js, come le altre notifiche.
//
// Uso:
//   node scripts/notify-gp.js              (controlla e, se serve, invia)
//   node scripts/notify-gp.js --dry-run    (mostra il messaggio senza inviarlo)
//   node scripts/notify-gp.js --test-push  (notifica di prova solo all'iPhone
//                                           del proprietario, senza toccare lo
//                                           stato)

const fs = require('fs');
const path = require('path');
const { autoCircuitsAddedIn } = require('./lib/auto-circuits');
const { sendAll, sendWebPushAll } = require('./lib/notify-channels');
const { standingsIncludeRace } = require('./lib/standings-fresh');
const { warnDeadline, gpDataChecks, poleDidNotStart } = require('./lib/gp-data');
const { liveJson, waitForLive } = require('./lib/live-site');
const { shortCircuit, completeProgress } = require('./lib/title-clinches');
const { gpTitle, surname } = require('./lib/gp-title');

const ROOT = path.join(__dirname, '..');
const STATE_PATH = path.join(ROOT, 'status', 'notified.json');
const SITE_URL = 'https://frankbosone93.github.io/f1-pole-tracker/';
const DRY_RUN = process.argv.includes('--dry-run');
const TEST_PUSH = process.argv.includes('--test-push');

const readJson = (rel, fallback = null) => {
    const p = path.join(ROOT, rel);
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : fallback;
};

function lastCompletedGp(calendar) {
    const done = (calendar.races || []).filter(r => Array.isArray(r.results?.race) && r.results.race.length);
    return done.length ? done.reduce((a, b) => (b.date > a.date ? b : a)) : null;
}

// Ultima gara del calendario già finita (anche senza risultati ancora): serve
// a capire se i risultati dell'ultimo weekend mancano del tutto. "Finita" =
// almeno 2 ore e mezza dopo il via (orario UTC del calendario), così il
// controllo può partire già la domenica sera, subito dopo i dati.
const RACE_DURATION_MS = 2.5 * 3600000;
const raceStart = r => new Date(`${r.schedule?.race?.date || r.date}T${r.schedule?.race?.time || '23:59:59Z'}`);
function lastRaceByDate(calendar, now) {
    const past = (calendar.races || []).filter(r => r.date && raceStart(r).getTime() + RACE_DURATION_MS < now.getTime());
    return past.length ? past.reduce((a, b) => (b.date > a.date ? b : a)) : null;
}

// Fino alla scadenza (warnDeadline, lib/gp-data.js: il giorno dopo la gara
// alle 7:00 UTC) un GP con dati incompleti aspetta: il controllo parte dopo
// ogni aggiornamento dei dati. Con i dati completi invece la notifica parte
// subito; dalla scadenza parte con i dati che ci sono.

// Dove porta il tocco (dal 2026-11-08): la sezione Statistiche, che si apre
// sull'ultimo GP con il racconto e i fatti (sul telefono è la prima scheda),
// con o senza passo gara. Prima portava al passo gara con il confronto tra i
// primi due, o all'andamento dei tempi del circuito senza passo gara.
const CLICK_URL = `${SITE_URL}#mode=stats`;

// Le statistiche (stats.json) sono già quelle di questo GP, con il racconto
// scritto? storyStatus (build-stats.js, dal 2026-11-10): "complete" = scritto
// con tutti i dati, "deadline" = scritto alla scadenza con quelli che c'erano,
// "waiting" = non ancora scritto perché manca qualche dato.
const statsHaveGp = (stats, year, circuit) => !!stats && Number(stats.year) === year && stats.lastGp?.circuit === circuit;
// Pronte = racconto scritto (se l'API di Anthropic non risponde, il ricalcolo
// successivo riprova; dopo la scadenza + 3 ore si parte comunque, vedi sotto).
const statsReadyFor = (stats, year, circuit) => statsHaveGp(stats, year, circuit) && !!stats.lastGp.storyStatus && stats.lastGp.storyStatus !== 'waiting' && !!stats.lastGp.story?.text;
// Se dopo la scadenza il ricalcolo delle statistiche non arriva (fermo o in
// errore), la notifica non resta bloccata: parte comunque dopo 3 ore.
const STATS_GRACE_MS = 3 * 3600000;

function buildReport() {
    const calendar = readJson('calendar.json');
    if (!calendar) throw new Error('calendar.json non trovato');
    const now = new Date();
    const year = Number(calendar.season);

    // Il GP da notificare è l'ultima gara già corsa. Se i suoi risultati non ci
    // sono ancora, è comunque quella (e il report dirà che mancano).
    const race = lastRaceByDate(calendar, now) || lastCompletedGp(calendar);
    if (!race) return null;
    const circuit = race.circuit;

    const poles = readJson('data.json', []);
    const standings = readJson('standings.json');
    const telemetry = readJson('telemetry.json');
    const paceIndex = readJson('pace/index.json');

    const pole = poles.find(d => d.year === year && d.circuit === circuit);
    const results = Array.isArray(race.results?.race) && race.results.race.length ? race.results.race : null;
    const standingsFresh = standingsIncludeRace(standings, year, race);
    // Stessi controlli del racconto del GP (lib/gp-data.js).
    const checks = gpDataChecks({ year, race, poles, standings, telemetry, paceIndex });
    const missing = checks.filter(([, ok]) => !ok).map(([label]) => label.toLowerCase());
    const complete = missing.length === 0;

    // Titolo narrativo (lib/gp-title.js), con la classifica dopo ogni GP di
    // stats.json, completata con quella salvata con i GP che Jolpica non ha
    // ancora (la notifica aspetta le statistiche di questo GP: vedi
    // statsReady). Senza risultati di gara (solo l'anteprima con --dry-run,
    // la notifica in quel caso non parte) resta "⚠️ GP di …".
    const stats = readJson('stats.json');
    const progress = Number(stats?.year) === year
        ? completeProgress(stats.season?.progress || [], (stats.gps || []).map(g => ({ ...g, standings: readJson(g.file)?.standings }))) : [];
    const grid = statsHaveGp(stats, year, circuit) ? stats.lastGp.grid : null;
    const narrative = gpTitle({ race, races: calendar.races || [], pole: pole || null, progress, grid });

    const lines = [];
    // La pole già arrivata con la notifica del sabato (notify-pole.js) non si
    // ripete; resta comunque tra i dati controllati qui sopra.
    // (sent: false = segnata senza inviarla, la pole va mostrata qui).
    const poleState = readJson('status/notified-pole.json', {});
    const poleNotified = poleState.pole === `${year}|${circuit}` && poleState.sent !== false;
    const poleNote = !pole?.penaltyNote ? '' : poleDidNotStart(race, pole) ? ' · non partito' : ' · penalità in griglia';
    if (pole && !poleNotified) lines.push(`⏱️ Pole: ${surname(pole.driver)} (${pole.team}) ${pole.timeStr}${poleNote}`);
    if (results) {
        const podium = results.slice(0, 3).map(r => `${r.position}° ${surname(r.driver)}`).join(' · ');
        // Con il titolo che inizia già con 🏆 la riga della gara usa 🏎️.
        // Se il titolo non nomina il GP (doppietta, serie, titoli...), la
        // riga si apre con il nome corto del circuito invece di "Gara"
        // ("🏆 Qatar: 1° …"), così si capisce sempre di quale GP si parla
        // (dal 2026-12-11; anche nell'elenco della campanella).
        const label = narrative && !narrative.hasCircuit ? shortCircuit(circuit) : 'Gara';
        lines.push(`${narrative?.emoji === '🏆' ? '🏎️' : '🏆'} ${label}: ${podium}`);
    }
    if (standingsFresh && standings.drivers?.length && standings.constructors?.length) {
        const d = standings.drivers[0], c = standings.constructors[0];
        lines.push(`📊 Mondiale: ${surname(d.driver)} ${d.points} pt · Costruttori: ${c.team} ${c.points} pt`);
    }
    // Elenco dei dati solo se manca qualcosa, in fondo e solo con ciò che
    // manca: con tutto aggiornato basta il ✅ del titolo.
    const missingLabels = checks.filter(([, ok]) => !ok).map(([label]) => label);
    if (missingLabels.length) lines.push(`❌ Non aggiornati: ${missingLabels.join(', ')}`);
    lines.push('Tocca per il racconto del GP.');

    return {
        key: `${year}|${circuit}`,
        year,
        circuit,
        // stats.json del repository ha già questo GP, con il racconto scritto?
        statsReady: statsReadyFor(readJson('stats.json'), year, circuit),
        complete,
        hasResults: !!results,
        missing,
        warnAfter: warnDeadline(race),
        // Circuito nuovo riconosciuto in automatico quest'anno (nome = città):
        // dal 2026-12-11 non più una riga nella notifica a tutti, ma un avviso
        // a parte solo al proprietario (alertOwnerNewCircuit), così il nome si
        // può cambiare se non piace.
        newCircuit: autoCircuitsAddedIn(year).includes(circuit),
        // Titolo narrativo; i dati mancanti li dice la riga ❌ in fondo.
        title: narrative ? `${narrative.emoji} ${narrative.text}` : `⚠️ GP di ${shortCircuit(circuit)} ${year}`,
        message: lines.join('\n'),
        click: CLICK_URL,
    };
}

async function main() {
    if (TEST_PUSH) {
        const r = await sendWebPushAll({ title: '🔔 Notifica di prova', message: 'Le notifiche della web app funzionano.', click: SITE_URL }, { ownerOnly: true });
        if (!r.delivered) throw new Error('nessuna notifica di prova consegnata');
        return;
    }
    const report = buildReport();
    if (!report) { console.log('Nessun GP disputato in calendario: niente da notificare.'); return; }

    const state = readJson('status/notified.json', {});
    console.log(`Ultimo GP: ${report.key} - ${report.complete ? 'dati completi' : `dati incompleti (mancano: ${report.missing.join(', ')})`}`);
    console.log(`--- ${report.title}\n${report.message}\n(apre ${report.click})`);

    // Una sola notifica per GP: dopo un ⚠️ niente ✅ quando i dati si
    // completano.
    if (state.gp === report.key) {
        console.log('Già notificato per questo GP: niente da inviare.');
        return;
    }
    if (!report.complete && Date.now() < report.warnAfter) {
        console.log(`Dati ancora incompleti: niente ⚠️ prima di ${new Date(report.warnAfter).toISOString()} (si riprova dopo il prossimo aggiornamento).`);
        return;
    }
    if (!report.hasResults) {
        console.log('Risultati di gara ancora assenti: niente ⚠️ senza podio (si riprova dopo il prossimo aggiornamento).');
        await alertOwnerNoResults(report, state);
        return;
    }
    // Statistiche del GP con il racconto non ancora salvate: le sta
    // ricalcolando update-stats.yml, che alla fine fa ripartire questo
    // controllo. Il racconto si scrive con tutti i dati, o dalla scadenza con
    // quelli che ci sono (update-stats.yml gira anche subito dopo la
    // scadenza): il ⚠️ aspetta quel racconto. 3 ore dopo la scadenza non si
    // aspetta più (se il calcolo delle statistiche è fermo la notifica non
    // deve restare bloccata).
    if (!report.statsReady && Date.now() < report.warnAfter + STATS_GRACE_MS) {
        console.log('Statistiche di questo GP con il racconto non ancora salvate (stats.json): la notifica aspetta il loro aggiornamento, che fa ripartire questo controllo.');
        return;
    }
    if (DRY_RUN) {
        if (report.newCircuit) await alertOwnerNewCircuit(report);
        console.log(`(statistiche del GP con il racconto sul sito online: ${statsReadyFor(await liveJson('stats.json'), report.year, report.circuit) ? 'sì' : 'non ancora'})`);
        console.log('(--dry-run: notifica non inviata)');
        return;
    }
    if (!await waitForLive('stats.json', stats => statsReadyFor(stats, report.year, report.circuit), 'le statistiche di questo GP con il racconto')) {
        console.warn('⚠️  Il sito online non ha ancora le statistiche di questo GP con il racconto: la notifica parte comunque.');
    }

    // Nessun iscritto o chiavi non impostate non è un errore: lo stato non
    // cambia, così si invierà appena ci sono.
    const { configured, delivered } = await sendAll(report);
    if (!configured) { console.warn('⚠️  Nessun iscritto o chiavi non impostate: notifica non inviata.'); return; }
    if (!delivered) throw new Error('notifica non consegnata a nessun iscritto');
    fs.writeFileSync(STATE_PATH, JSON.stringify({
        gp: report.key,
        result: report.complete ? 'ok' : 'warned',
        ...(report.complete ? {} : { missing: report.missing }),
        at: new Date().toISOString(),
    }, null, 2) + '\n', 'utf-8');
    console.log('✅ Notifica inviata.');
    if (report.newCircuit) await alertOwnerNewCircuit(report);
}

// Avviso al solo proprietario: il GP appena notificato è su un circuito
// nuovo, aggiunto in automatico con il nome della città. Parte una volta,
// subito dopo la notifica del GP (che parte una sola volta per GP); se non
// viene consegnato non si riprova, non è un errore.
async function alertOwnerNewCircuit(report) {
    const alert = {
        title: `ℹ️ Circuito nuovo: ${report.circuit}`,
        message: `Il circuito dell'ultimo GP non era nel sito: è stato aggiunto in automatico con il nome «${report.circuit}». Se non ti piace si può cambiare.`,
        click: `${SITE_URL}#c=${encodeURIComponent(report.circuit)}`,
    };
    console.log(`--- avviso al proprietario: ${alert.title}\n${alert.message}`);
    if (DRY_RUN) { console.log('(--dry-run: avviso non inviato)'); return; }
    const { delivered } = await sendWebPushAll(alert, { ownerOnly: true });
    console.log(delivered ? '✅ Avviso del circuito nuovo inviato al proprietario.' : '⚠️  Avviso del circuito nuovo non consegnato.');
}

// Avviso al solo proprietario: scadenza passata e risultati di gara ancora
// assenti. Una volta per GP (ownerAlert in status/notified.json); la notifica
// per tutti parte comunque appena i risultati arrivano.
async function alertOwnerNoResults(report, state) {
    if (state.ownerAlert === report.key) { console.log('Avviso al proprietario già inviato per questo GP.'); return; }
    const alert = {
        title: `🔧 GP di ${shortCircuit(report.circuit)} ${report.year}: risultati non arrivati`,
        message: 'Il giorno dopo la gara il sito non ha ancora i risultati: la notifica agli iscritti partirà quando arrivano. Da controllare OpenF1, Jolpica e le automazioni su GitHub.',
        click: SITE_URL,
    };
    console.log(`--- avviso al proprietario: ${alert.title}\n${alert.message}`);
    if (DRY_RUN) { console.log('(--dry-run: avviso non inviato)'); return; }
    const { delivered } = await sendWebPushAll(alert, { ownerOnly: true });
    if (!delivered) { console.warn('⚠️  Avviso al proprietario non consegnato: si riprova al prossimo controllo.'); return; }
    fs.writeFileSync(STATE_PATH, JSON.stringify({ ...state, ownerAlert: report.key, ownerAlertAt: new Date().toISOString() }, null, 2) + '\n', 'utf-8');
    console.log('✅ Avviso al proprietario inviato.');
}

main().catch(err => {
    console.error('❌ Errore durante la notifica:', err.message);
    process.exit(1);
});
