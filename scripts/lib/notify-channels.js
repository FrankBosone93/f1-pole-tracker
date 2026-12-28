// scripts/lib/notify-channels.js
//
// Invio condiviso da tutte le notifiche (notify-*.js, avvisi al proprietario,
// send-push.js): Web Push alla web app sulla schermata Home (lib/webpush.js),
// con la chiave privata in VAPID_PRIVATE_KEY e le iscrizioni lette dal servizio
// su Cloudflare (lib/push-service.js, token in PUSH_SERVICE_TOKEN). Senza
// chiave o token non si invia nulla, e non è un errore.
//
// report = { title, message, click, appleTitle? }

const { sendWebPush } = require('./webpush');
const { readSubscriptions, removeExpired } = require('./push-service');
const { logNotification } = require('./notify-log');

const webPushConfigured = () => !!(process.env.VAPID_PRIVATE_KEY && process.env.PUSH_SERVICE_TOKEN);

// Tutte le iscrizioni: [{ id, endpoint, keys, owner? }].
const webPushSubscriptions = () => readSubscriptions(process.env.PUSH_SERVICE_TOKEN);

// Una richiesta per iscrizione. 404/410 = iscrizione scaduta (iOS può
// invalidarla): si toglie dall'elenco e il sito la rinnova da solo alla
// prossima apertura. Ritorna { configured, delivered }.
// ownerOnly: solo al proprietario del sito (avvisi tecnici che agli altri non
// servono). subs: iscrizioni già lette, invece di tutte.
async function sendWebPushAll(report, { ownerOnly = false, subs } = {}) {
    if (!webPushConfigured()) { console.warn('⚠️  Web app: chiave o token non impostati, salto.'); return { configured: false, delivered: 0 }; }
    if (!subs) {
        try { subs = await webPushSubscriptions(); }
        catch (err) {
            // Un avviso tecnico non consegnato non deve far fallire il resto.
            if (!ownerOnly) throw err;
            console.warn(`⚠️  Web app: elenco degli iscritti non letto (${err.message}).`);
            return { configured: true, delivered: 0 };
        }
    }
    if (ownerOnly) subs = subs.filter(s => s.owner);
    if (!subs.length) { console.log('Web app: nessun iscritto, salto.'); return { configured: false, delivered: 0 }; }
    let delivered = 0;
    const expired = [];
    const sendOne = async sub => {
        // Solo il numero dell'iscrizione: i log sono pubblici.
        const who = `#${sub.id}`;
        const title = report.appleTitle && new URL(sub.endpoint).hostname.endsWith('push.apple.com') ? report.appleTitle : report.title;
        // Un errore di rete verso un iscritto non deve fermare gli altri, né
        // far fallire l'invio (lo stato non verrebbe salvato e la stessa
        // notifica ripartirebbe al run dopo).
        let status, text;
        try { ({ status, text } = await sendWebPush(sub, { title, body: report.message, url: report.click }, process.env.VAPID_PRIVATE_KEY)); }
        catch (err) { console.warn(`⚠️  Web app ${who}: invio non riuscito (${err.message}).`); return; }
        if (status >= 200 && status < 300) delivered++;
        else if (status === 404 || status === 410) { expired.push(sub.endpoint); console.warn(`⚠️  Web app ${who}: iscrizione scaduta (HTTP ${status}).`); }
        else console.warn(`⚠️  Web app ${who}: HTTP ${status} ${text}`);
    };
    // Dieci invii alla volta, dalla stessa coda.
    const queue = subs.values();
    await Promise.all(Array.from({ length: 10 }, async () => { for (const sub of queue) await sendOne(sub); }));
    console.log(`Web app: ${delivered}/${subs.length} notifiche consegnate.`);
    if (expired.length) await removeExpired(expired, process.env.PUSH_SERVICE_TOKEN);
    return { configured: true, delivered };
}

// Notifica a tutti gli iscritti: basta raggiungerne uno perché conti come
// inviata. Se il servizio con l'elenco non risponde è un errore: non è partito
// nulla, e al giro dopo si riprova.
async function sendAll(report) {
    const result = await sendWebPushAll(report);
    // Entra nell'elenco della campanella del sito (lib/notify-log.js),
    // committato dal workflow con lo stato.
    if (result.delivered) logNotification({ title: report.title, body: report.message, url: report.click });
    return result;
}

module.exports = { sendAll, sendWebPushAll, webPushSubscriptions, webPushConfigured };
