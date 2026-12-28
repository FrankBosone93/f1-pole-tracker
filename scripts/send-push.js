// scripts/send-push.js
//
// Invio manuale di una notifica alla web app (Web Push), usato dal Mac di
// sviluppo per la notifica delle Novità (nuovo changelog) e per le prove.
// Chiave privata e token del servizio delle iscrizioni stanno nella cartella
// private/ (esclusa da git, vedi private/LEGGIMI.txt).
//
// Uso:
//   node scripts/send-push.js --owner --title "..." --body "..." [--url "#novita"]
//   node scripts/send-push.js --id 4,7 --title "..." --body "..."
//   node scripts/send-push.js --all --title "📝 Novità su F1 Pole Tracker" --apple-title "📝 Novità" --body "..." --url "#novita"
//
// --owner = solo l'iPhone del proprietario; --id = iscritti con quei numeri
// (node push-service/manage.js list); --all = tutti. Senza uno di questi non
// invia nulla. I nomi li scrive chi si iscrive, quindi non si usano per
// scegliere a chi mandare. --url relativo al sito.
//
// --apple-title (facoltativo): titolo per iPhone, iPad e Mac (iscrizioni su
// web.push.apple.com). Apple scrive già sotto la notifica "da F1 Pole", quindi
// dal 2026-11-11 le Novità lì si chiamano solo "📝 Novità"; gli altri
// dispositivi (Android, Chrome) ricevono --title.

const fs = require('fs');
const path = require('path');
const { sendWebPushAll, webPushSubscriptions, webPushConfigured } = require('./lib/notify-channels');
const { logNotification } = require('./lib/notify-log');

const SITE_URL = 'https://frankbosone93.github.io/f1-pole-tracker/';

function arg(name) {
    const i = process.argv.indexOf(`--${name}`);
    return i > -1 ? process.argv[i + 1] : null;
}
const flag = name => process.argv.includes(`--${name}`);

// Le stesse variabili d'ambiente delle automazioni, dai file di private/.
function loadPrivate() {
    for (const [name, file] of [['VAPID_PRIVATE_KEY', 'vapid-private-key.txt'], ['PUSH_SERVICE_TOKEN', 'push-service-token.txt']]) {
        const full = path.join(__dirname, '..', 'private', file);
        if (fs.existsSync(full)) process.env[name] = fs.readFileSync(full, 'utf-8').trim();
    }
}

async function main() {
    const title = arg('title'), appleTitle = arg('apple-title'), message = arg('body') || '';
    const ids = (arg('id') || '').split(',').map(Number).filter(Boolean);
    if (!title || [flag('all'), flag('owner'), ids.length > 0].filter(Boolean).length !== 1) throw new Error('servono --title e uno solo tra --owner, --id <numeri> e --all');
    loadPrivate();
    if (!webPushConfigured()) throw new Error('chiave o token mancanti in private/ (vedi private/LEGGIMI.txt)');
    let subs = await webPushSubscriptions();
    if (!flag('all')) subs = subs.filter(s => flag('owner') ? s.owner : ids.includes(s.id));
    if (!subs.length) throw new Error('nessuna iscrizione trovata (elenco: node push-service/manage.js list)');
    const url = new URL(arg('url') || '', SITE_URL).href;
    const { delivered } = await sendWebPushAll({ title, appleTitle, message, click: url }, { subs });
    if (!delivered) throw new Error('nessuna notifica consegnata');
    // Mandata a tutti: entra nell'elenco della campanella del sito
    // (notifications.json, lib/notify-log.js), da committare e pubblicare.
    // Le notifiche a singoli iscritti (--owner, --id) no.
    // --no-log: già nell'elenco (es. voce aggiunta prima per un invio programmato).
    if (flag('all') && !flag('no-log')) logNotification({ title, body: message, url });
}

main().catch(err => { console.error('❌', err.message); process.exit(1); });
