// scripts/lib/notify-log.js
//
// Elenco pubblico delle notifiche mandate a tutti (dal 2026-12-12), letto
// dalla campanella in alto del sito (openInbox in index.html). Prima ogni
// dispositivo salvava da sé le notifiche ricevute (service worker), ma
// sull'iPhone la memoria del service worker svegliato da una notifica si
// cancella subito dopo (verificato con send-push.js --debug) e l'elenco
// restava vuoto. Ora l'elenco è uno solo, uguale per tutti: lo scrive chi
// manda la notifica (sendAll in lib/notify-channels.js per pole, GP e fine
// stagione; scripts/send-push.js --all per le Novità) e si pubblica con il
// sito. Le notifiche personali (benvenuto, avvisi al solo proprietario,
// prove) non ci finiscono.
//
// notifications.json = { items: [{ id, at, title, body, url }] }, le più
// recenti prima, al massimo MAX. Una voce con "at" nel futuro (invio
// programmato) il sito la mostra solo da quell'istante.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'notifications.json');
const MAX = 50;

function readLog() {
    try {
        const data = JSON.parse(fs.readFileSync(FILE, 'utf-8'));
        return Array.isArray(data.items) ? data.items : [];
    } catch (e) { return []; }
}

function writeLog(items) {
    items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    fs.writeFileSync(FILE, `${JSON.stringify({ items: items.slice(0, MAX) }, null, 2)}\n`);
}

function logNotification({ title, body = '', url = '', at = new Date().toISOString() }) {
    const id = `${at.replace(/\D/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
    writeLog([{ id, at, title, body, url }, ...readLog()]);
    console.log(`Notifica aggiunta all'elenco del sito (notifications.json): ${title}`);
    return id;
}

// Versioni dell'elenco (testo dei file) cambiate nello stesso momento, una
// notifica automatica e una mandata a mano: tutte le voci, una volta sola. La
// usa push-with-retry.sh.
function mergeLogs(versions) {
    const items = versions.flatMap(text => JSON.parse(text).items);
    writeLog([...new Map(items.map(n => [n.id, n])).values()]);
}

module.exports = { logNotification, readLog, mergeLogs };
