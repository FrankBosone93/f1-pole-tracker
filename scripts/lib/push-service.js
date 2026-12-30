// scripts/lib/push-service.js
//
// Iscrizioni alle notifiche raccolte dal servizio su Cloudflare
// (push-service/worker.mjs, dal 2026-12-28): le legge chi manda le notifiche,
// cioè le automazioni (lib/notify-channels.js) e il Mac (send-push.js). Il
// token è nel segreto PUSH_SERVICE_TOKEN di GitHub e in
// private/push-service-token.txt.

const { fetchJson } = require('./http');

// Indirizzo pubblico del servizio, lo stesso di index.html.
const PUSH_SERVICE_URL = 'https://notifiche.poletracker.workers.dev';

// Con un nome proprio: Cloudflare rifiuta alcuni User-Agent di default delle
// librerie.
const headersFor = token => ({ Authorization: `Bearer ${token}`, 'User-Agent': 'push-client/1.0' });

// Tutte le iscrizioni: [{ id, endpoint, keys, owner? }]. Se il servizio non
// risponde riprova per quasi due minuti, poi è un errore.
async function readSubscriptions(token) {
    const all = [];
    for (let after = 0; after !== null;) {
        const page = await fetchJson(`${PUSH_SERVICE_URL}/subscriptions?after=${after}`, { headers: headersFor(token), retries: 5, retryDelays: [5000, 15000, 30000, 60000] });
        all.push(...page.subscriptions);
        after = page.next;
    }
    return all;
}

// Toglie le iscrizioni che il servizio push ha dichiarato scadute. Non è mai
// un errore: restando, si ritentano al prossimo invio.
async function removeExpired(endpoints, token) {
    try {
        for (let i = 0; i < endpoints.length; i += 100) {
            const res = await fetch(`${PUSH_SERVICE_URL}/expired`, {
                method: 'POST',
                headers: { ...headersFor(token), 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoints: endpoints.slice(i, i + 100) }),
                signal: AbortSignal.timeout(20000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        }
    } catch (err) { console.warn(`⚠️  Iscrizioni scadute non tolte dal servizio (${err.message}).`); }
}

module.exports = { readSubscriptions, removeExpired };
