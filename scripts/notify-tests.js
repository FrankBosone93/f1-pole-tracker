// scripts/notify-tests.js
//
// Notifica dei test invernali (dal 2026-12-28): una per ogni sessione di test,
// alla fine dei suoi giorni (tre, quattro o quanti sono), con il giro più veloce
// e la scuderia che ha girato di più (testo deciso dal proprietario del sito):
//   ⏱️ Test Bahrain: 1° <pilota>
//   <tempo>
//   <scuderia>: <giri> giri.
// Nelle singole giornate niente notifiche: i tempi dei test sono indicativi, e
// i risultati si vedono sul sito ogni sera. Il tocco apre il riepilogo di quella
// sessione (#s=test&d=<ultimo giorno>).
//
// Condizioni:
//   - tutte le giornate del test hanno i risultati in calendar.json
//     (lib/winter-tests.js li salva solo a giornata finita). Se 20 ore dopo la
//     fine ne manca ancora qualcuna, un avviso al solo proprietario;
//   - sono passati meno di due giorni dalla fine: più tardi non è più una notizia;
//   - non è già partita: status/notified-tests.json ricorda l'ultima sessione
//     notificata, con il suo ultimo giorno.
// Aspetta che il sito online abbia quei risultati (lib/live-site.js).
//
// Gira in notify-gp.yml, con gli stessi canali delle altre notifiche
// (lib/notify-channels.js).
//
// Uso:
//   node scripts/notify-tests.js            (controlla e, se serve, invia)
//   node scripts/notify-tests.js --dry-run  (mostra il messaggio senza inviare)

const fs = require('fs');
const path = require('path');
const { sendAll, sendWebPushAll } = require('./lib/notify-channels');
const { waitForLive } = require('./lib/live-site');
const { shortCircuit } = require('./lib/title-clinches');
const { surname } = require('./lib/gp-title');
const { testDays, dayEnd } = require('./lib/winter-tests');

const ROOT = path.join(__dirname, '..');
const STATE_PATH = path.join(ROOT, 'status', 'notified-tests.json');
const SITE_URL = 'https://frankbosone93.github.io/f1-pole-tracker/';
const DRY_RUN = process.argv.includes('--dry-run');
const HOUR = 3600000;
const ALERT_HOURS = 20, MAX_HOURS = 48; // ore dopo la fine dell'ultima giornata

const readJson = rel => {
    const p = path.join(ROOT, rel);
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : null;
};
const saveState = state => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf-8');

function buildMessage(test) {
    const rows = testDays([test]).flatMap(d => d.rows || []);
    const seconds = r => { const [m, s] = r.time.split(':'); return m * 60 + Number(s); };
    const best = rows.filter(r => r.time !== '-').sort((a, b) => seconds(a) - seconds(b))[0];
    if (!best) return null;
    const laps = new Map();
    rows.forEach(r => laps.set(r.team, (laps.get(r.team) || 0) + r.laps));
    const most = Math.max(...laps.values());
    const teams = [...laps].filter(([, n]) => n === most).map(([team]) => team).join(' e ');
    return {
        title: `⏱️ Test ${shortCircuit(test.circuit)}: 1° ${surname(best.driver)}`,
        message: `${best.time}\n${teams}: ${most} giri.`,
        click: `${SITE_URL}#s=test&d=${test.date}`,
    };
}

async function main() {
    const calendar = readJson('calendar.json');
    if (!calendar) throw new Error('calendar.json non trovato');
    const tests = calendar.tests || [];
    if (!tests.length) { console.log('Nessun test invernale in calendario: niente da notificare.'); return; }
    // L'ultima sessione di test finita o, se non lo è ancora nessuna, la prima.
    const endOf = t => dayEnd(testDays([t]).at(-1).day);
    const test = tests.filter(t => endOf(t) <= Date.now()).at(-1) || tests[0];
    const days = testDays([test]);
    const name = `Test ${shortCircuit(test.circuit)} (fine ${test.date})`;

    const report = buildMessage(test);
    if (report) console.log(`--- ${report.title}\n${report.message}\n(apre ${report.click})`);

    const state = readJson('status/notified-tests.json') || {};
    if (state.test === test.date) { console.log(`${name}: già notificato, niente da inviare.`); return; }
    const hours = (Date.now() - endOf(test)) / HOUR;
    if (hours < 0) { console.log(`${name}: non ancora finito, niente da notificare.`); return; }
    if (hours > MAX_HOURS) { console.log(`${name}: finito da più di due giorni, niente da notificare.`); return; }
    const missing = days.filter(d => !d.rows?.length).map(d => d.key.slice(3));
    if (missing.length) {
        console.log(`${name}: mancano i risultati del giorno ${missing.join(', ')}, si riprova dopo il prossimo aggiornamento.`);
        if (hours >= ALERT_HOURS) await alertOwner(test, missing, state);
        return;
    }
    if (DRY_RUN) { console.log('(--dry-run: notifica non inviata)'); return; }

    const online = live => JSON.stringify(live?.tests) === JSON.stringify(calendar.tests);
    if (!await waitForLive('calendar.json', online, 'i risultati dei test')) {
        console.warn('⚠️  Il sito online non ha ancora i risultati dei test: la notifica parte comunque.');
    }
    const { configured, delivered } = await sendAll(report);
    if (!configured) { console.warn('⚠️  Nessun canale di notifica configurato: notifica non inviata.'); return; }
    if (!delivered) throw new Error('notifica non consegnata su nessun canale');
    saveState({ test: test.date, at: new Date().toISOString() });
    console.log(`✅ ${name}: notifica inviata.`);
}

// Avviso al solo proprietario, una volta per sessione di test (come quello di
// notify-gp.js).
async function alertOwner(test, missing, state) {
    if (state.ownerAlert === test.date) { console.log('Avviso al proprietario già inviato.'); return; }
    const alert = {
        title: `🔧 Test ${shortCircuit(test.circuit)}: risultati non arrivati`,
        message: `Manca il giorno ${missing.join(', ')}: la notifica agli iscritti partirà solo se arriva entro domani. Da controllare OpenF1 e le automazioni su GitHub.`,
        click: SITE_URL,
    };
    console.log(`--- avviso al proprietario: ${alert.title}\n${alert.message}`);
    if (DRY_RUN) { console.log('(--dry-run: avviso non inviato)'); return; }
    const { delivered } = await sendWebPushAll(alert, { ownerOnly: true });
    if (delivered) saveState({ ...state, ownerAlert: test.date, ownerAlertAt: new Date().toISOString() });
}

main().catch(err => {
    console.error('❌ Errore durante la notifica dei test invernali:', err.message);
    process.exit(1);
});
