// scripts/notify-pole.js
//
// Notifica della pole, appena è salvata in data.json dopo la qualifica (di
// solito il sabato): pilota, tempo, squadra, gomma, meteo ed eventuale
// penalità in griglia. Dal 2026-12-11: titolo con il nome corto del
// circuito e la preposizione giusta ("🏁 Pole ad Abu Dhabi", prima "Pole a
// Abu Dhabi (Yas Marina)"), solo il cognome del pilota, niente più orario
// della gara.
// Gira nel workflow notify-gp.yml, che parte dopo ogni aggiornamento dei dati
// (calendario, pole, telemetria...); stessi canali della notifica dopo il GP
// (lib/notify-channels.js).
//
// Regole:
//   - solo per una pole della stagione in corso la cui gara NON è ancora
//     partita: una pole salvata in ritardo (lunedì) è già nella notifica
//     dopo il GP, inutile mandarla da sola;
//   - una sola volta per GP: stato in status/notified-pole.json;
//   - la gomma (da telemetry.json) c'è solo se la telemetria è già pronta,
//     senza aspettarla;
//   - il tocco apre il circuito sull'andamento dei tempi: dal 2026-11-10 la
//     notifica aspetta che il sito online abbia la pole (lib/live-site.js),
//     perché GitHub Pages la pubblica circa un minuto dopo il salvataggio.
//
// Uso:
//   node scripts/notify-pole.js            (controlla e, se serve, invia)
//   node scripts/notify-pole.js --dry-run  (mostra il messaggio senza inviarlo;
//                                           --gp "Città del Messico" per una
//                                           pole qualsiasi della stagione)

const fs = require('fs');
const path = require('path');
const { sendAll } = require('./lib/notify-channels');
const { liveJson, waitForLive } = require('./lib/live-site');
const { atCircuit } = require('./lib/title-clinches');

const ROOT = path.join(__dirname, '..');
const STATE_PATH = path.join(ROOT, 'status', 'notified-pole.json');
const SITE_URL = 'https://frankbosone93.github.io/f1-pole-tracker/';
const DRY_RUN = process.argv.includes('--dry-run');
const gpArg = process.argv.includes('--gp') ? process.argv[process.argv.indexOf('--gp') + 1] : null;

const readJson = (rel, fallback = null) => {
    const p = path.join(ROOT, rel);
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : fallback;
};

const TYRES = {
    SOFT: '🔴 Soft', MEDIUM: '🟡 Medium', HARD: '⚪ Hard',
    INTERMEDIATE: '🟢 Intermedia', WET: '🔵 Da bagnato',
};

const sessionStart = s => (s?.date ? new Date(`${s.date}T${s.time || '23:59:59Z'}`) : null);

// Cognome, con le particelle: "Andrea Kimi Antonelli" -> "Antonelli",
// "Nyck de Vries" -> "de Vries".
function surname(name) {
    const parts = String(name).trim().split(/\s+/);
    let i = parts.length - 1;
    while (i > 0 && /^(de|di|da|van|von|der|den|la|le)$/i.test(parts[i - 1])) i--;
    return parts.slice(i).join(' ');
}

// Meteo di data.json in minuscolo dopo la prima parola: "☁️ Notturno
// Nuvoloso" -> "☁️ Notturno nuvoloso", "🌧️ Pioggia Battente" -> "🌧️ Pioggia
// battente" (il sito lo mostra come titolo, la notifica come frase).
function sentenceWeather(w) {
    const m = String(w).match(/^(\S+\s+)(\S+)(.*)$/);
    return m ? m[1] + m[2] + m[3].toLowerCase() : w;
}

// Penalità in griglia del pilota in pole (penaltyNote di data.json, scritta
// da check-pole-penalty.js): "⚠️ Penalità in griglia: parte 11°", o senza
// posizione se la nota non la dice.
function penaltyLine(note) {
    if (!note) return null;
    const m = String(note).match(/partit[oa] (?:al )?(\d+)°/);
    return `⚠️ Penalità in griglia${m ? `: parte ${m[1]}°` : ''}`;
}

function buildReport() {
    const calendar = readJson('calendar.json');
    if (!calendar) throw new Error('calendar.json non trovato');
    const year = Number(calendar.season);
    const poles = readJson('data.json', []);
    const now = new Date();

    // La gara più vicina con la qualifica già disputata, la pole salvata e il
    // via ancora da dare (con --gp: quella indicata, per le prove).
    const race = (calendar.races || [])
        .filter(r => gpArg ? r.circuit === gpArg : (sessionStart(r.schedule?.qualy) <= now && sessionStart(r.schedule?.race || { date: r.date }) > now))
        .filter(r => poles.some(p => p.year === year && p.circuit === r.circuit))
        .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (!race) return null;

    const pole = poles.find(p => p.year === year && p.circuit === race.circuit);
    const tyre = readJson('telemetry.json')?.seasons?.[year]?.circuits?.[race.circuit]?.tyre;

    const lines = [`⏱️ ${surname(pole.driver)} (${pole.team}) · ${pole.timeStr}`];
    const conditions = [tyre && TYRES[tyre], pole.weather && sentenceWeather(pole.weather)].filter(Boolean).join(' · ');
    if (conditions) lines.push(conditions);
    const penalty = penaltyLine(pole.penaltyNote);
    if (penalty) lines.push(penalty);
    lines.push('Tocca per i dettagli.');

    return {
        key: `${year}|${race.circuit}`,
        // data.json del sito online ha già questa pole?
        online: poles => Array.isArray(poles) && poles.some(p => p.year === year && p.circuit === race.circuit && p.timeStr === pole.timeStr),
        title: `🏁 Pole ${atCircuit(race.circuit)}`,
        message: lines.join('\n'),
        click: `${SITE_URL}#c=${encodeURIComponent(race.circuit)}`,
    };
}

async function main() {
    const report = buildReport();
    if (!report) { console.log('Nessuna pole nuova con la gara ancora da disputare: niente da notificare.'); return; }

    console.log(`Pole: ${report.key}`);
    console.log(`--- ${report.title}\n${report.message}\n(apre ${report.click})`);
    if (DRY_RUN) {
        console.log(`(pole sul sito online: ${report.online(await liveJson('data.json')) ? 'sì' : 'non ancora'})`);
        console.log('(--dry-run: notifica non inviata)');
        return;
    }

    const state = readJson('status/notified-pole.json', {});
    if (state.pole === report.key) { console.log('Pole già notificata: niente da inviare.'); return; }

    if (!await waitForLive('data.json', report.online, 'questa pole')) {
        console.warn('⚠️  Il sito online non ha ancora questa pole: la notifica parte comunque.');
    }

    const { configured, delivered } = await sendAll(report);
    if (!configured) { console.warn('⚠️  Nessun canale di notifica configurato: notifica non inviata.'); return; }
    if (!delivered) throw new Error('notifica non consegnata su nessun canale');
    fs.writeFileSync(STATE_PATH, JSON.stringify({ pole: report.key, sent: true, at: new Date().toISOString() }, null, 2) + '\n', 'utf-8');
    console.log('✅ Notifica della pole inviata.');
}

main().catch(err => {
    console.error('❌ Errore durante la notifica della pole:', err.message);
    process.exit(1);
});
