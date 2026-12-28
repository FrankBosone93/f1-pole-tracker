// scripts/lib/notify-channels.js
//
// Canali di invio condivisi da tutte le notifiche (notify-*.js, avvisi al
// proprietario, send-push.js):
//   - ntfy: canale nella variabile d'ambiente NTFY_TOPIC (segreto del
//     repository: chi conosce il nome del canale può leggerne i messaggi);
//   - web app sulla schermata Home (Web Push, lib/webpush.js): chiave privata
//     in VAPID_PRIVATE_KEY, iscrizioni dal servizio su Cloudflare
//     (lib/push-service.js, token in PUSH_SERVICE_TOKEN).
// Un canale non configurato si salta senza errori.
//
// report = { title, message, click, priority?, appleTitle? }

const { sendWebPush } = require('./webpush');
const { readSubscriptions, removeExpired } = require('./push-service');
const { logNotification } = require('./notify-log');

async function sendNtfy(report, topic) {
    // Pubblicazione in JSON (non con le intestazioni HTTP, che non accettano
    // emoji e lettere accentate senza codifiche speciali).
    const res = await fetch('https://ntfy.sh/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            topic,
            title: report.title,
            message: report.message,
            // Nessun tag: ntfy li mostra come emoji davanti al titolo, che ha
            // già la sua.
            priority: report.priority || 3,
            click: report.click,
        }),
    });
    if (!res.ok) throw new Error(`ntfy HTTP ${res.status}: ${await res.text()}`);
}

// Iscrizioni della web app: [{ id, endpoint, keys, owner? }]. Senza il servizio
// su Cloudflare (token non impostato) valgono quelle del segreto
// WEBPUSH_SUBSCRIPTIONS, come prima del 2026-12-28: un JSON, la prima è del
// proprietario.
async function webPushSubscriptions() {
    if (process.env.PUSH_SERVICE_TOKEN) return readSubscriptions(process.env.PUSH_SERVICE_TOKEN);
    const raw = (process.env.WEBPUSH_SUBSCRIPTIONS || '').trim();
    if (!raw) return [];
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (err) {
        console.warn(`⚠️  Web app: il segreto WEBPUSH_SUBSCRIPTIONS non è un JSON valido (${err.message}), canale saltato.`);
        return [];
    }
    return (Array.isArray(parsed) ? parsed : [parsed]).map((s, i) => ({ ...s, id: i + 1, owner: i === 0 })).filter(s => s.endpoint && s.keys);
}

const webPushConfigured = () => !!process.env.VAPID_PRIVATE_KEY && !!(process.env.PUSH_SERVICE_TOKEN || process.env.WEBPUSH_SUBSCRIPTIONS);

// Notifica alla web app: una richiesta per iscrizione. 404/410 = iscrizione
// scaduta (iOS può invalidarla): si toglie dall'elenco e il sito la rinnova da
// solo alla prossima apertura.
// ownerOnly: solo al proprietario del sito (avvisi tecnici che agli altri non
// servono). subs: iscrizioni già lette, invece di tutte.
async function sendWebPushAll(report, { ownerOnly = false, subs } = {}) {
    const key = process.env.VAPID_PRIVATE_KEY;
    if (!key) subs = [];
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
    if (!subs.length) { console.log('Web app: nessuna iscrizione configurata, salto.'); return { configured: false, delivered: 0 }; }
    let delivered = 0;
    const expired = [];
    const sendOne = async sub => {
        // Solo il numero dell'iscrizione: i log sono pubblici.
        const who = `#${sub.id}`;
        const title = report.appleTitle && new URL(sub.endpoint).hostname.endsWith('push.apple.com') ? report.appleTitle : report.title;
        // Un errore di rete verso un iscritto non deve fermare gli altri, né
        // far fallire l'invio dopo che ntfy ha già consegnato (lo stato non
        // verrebbe salvato e la stessa notifica ripartirebbe al run dopo).
        let status, text;
        try { ({ status, text } = await sendWebPush(sub, { title, body: report.message, url: report.click }, key)); }
        catch (err) { console.warn(`⚠️  Web app ${who}: invio non riuscito (${err.message}).`); return; }
        if (status >= 200 && status < 300) delivered++;
        else if (status === 404 || status === 410) { expired.push(sub.endpoint); console.warn(`⚠️  Web app ${who}: iscrizione scaduta (HTTP ${status}).`); }
        else console.warn(`⚠️  Web app ${who}: HTTP ${status} ${text}`);
    };
    // Dieci invii alla volta, dalla stessa coda.
    const queue = subs.values();
    await Promise.all(Array.from({ length: 10 }, async () => { for (const sub of queue) await sendOne(sub); }));
    console.log(`Web app: ${delivered}/${subs.length} notifiche consegnate.`);
    if (expired.length && process.env.PUSH_SERVICE_TOKEN) await removeExpired(expired, process.env.PUSH_SERVICE_TOKEN);
    return { configured: true, delivered };
}

// Invia su tutti i canali configurati. Ritorna { configured, delivered }:
// basta un canale andato a buon fine perché la notifica conti come inviata
// (un errore sull'altro resta nel log).
async function sendAll(report) {
    // Prima di tutto l'elenco degli iscritti: se il servizio non risponde il
    // giro fallisce qui e al prossimo si riprova. Se intanto partisse ntfy, la
    // notifica risulterebbe inviata e gli iscritti non la riceverebbero più.
    const subs = process.env.VAPID_PRIVATE_KEY ? await webPushSubscriptions() : [];
    const topic = process.env.NTFY_TOPIC;
    let delivered = 0, configured = false;
    if (topic) {
        configured = true;
        try { await sendNtfy(report, topic); delivered++; console.log('ntfy: notifica inviata.'); }
        catch (err) { console.warn(`⚠️  ntfy: ${err.message}`); }
    } else {
        console.warn('⚠️  NTFY_TOPIC non impostato: ntfy saltato.');
    }
    const web = await sendWebPushAll(report, { subs });
    // Consegnata almeno a qualcuno: entra nell'elenco della campanella del
    // sito (lib/notify-log.js), committato dal workflow con lo stato.
    if (delivered + web.delivered > 0) logNotification({ title: report.title, body: report.message, url: report.click });
    return { configured: configured || web.configured, delivered: delivered + web.delivered };
}

module.exports = { sendAll, sendWebPushAll, webPushSubscriptions, webPushConfigured };
