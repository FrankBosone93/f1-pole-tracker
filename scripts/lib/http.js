// scripts/lib/http.js
//
// Richieste HTTP condivise da tutti gli script (prima fetchJson era copiato,
// con piccole varianti, in 8 file diversi).

class HttpError extends Error {
    constructor(status, url) {
        super(`HTTP ${status} per ${url}`);
        this.status = status;
        this.url = url;
    }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// GET + JSON.
//  - allow404: un 404 non è un errore, restituisce null (es. risultati di
//    una sessione non ancora pubblicati dall'API).
//  - retries: tentativi totali per errori di rete, risposte mai arrivate e 5xx
//    (pausa 1s). Gli altri errori (404, il 401 di OpenF1 durante le sessioni
//    dal vivo...) non si ritentano mai: non cambierebbero.
//  - timeoutMs: tempo massimo per la risposta completa (dal 2026-12-30). Senza,
//    un server che accetta la richiesta e poi non risponde teneva fermo lo
//    script finché GitHub non chiudeva tutto il giro.
//  - headers: intestazioni della richiesta (es. User-Agent per Jolpica).
//  - retryDelays: pause in ms prima del 2°, 3°, ... tentativo (es. [5000,
//    15000, 30000] per il meteo, dove un intoppo di Open-Meteo dura anche
//    più di qualche secondo); senza, 1s fisso.
// Un 429 (troppe richieste: OpenF1 ha un rate limit reale) viene sempre
// ritentato con backoff crescente, fino a 5 tentativi, a meno che il server non
// chieda di aspettare più di due minuti: allora è un errore, riprova il giro dopo.
const TIMEOUT_MS = 30000;
const MAX_WAIT_429_MS = 120000;
const canRetry = err => !(err instanceof HttpError) || err.status >= 500 || err.status === 408;

async function fetchJson(url, { allow404 = false, retries = 1, headers, retryDelays, timeoutMs = TIMEOUT_MS } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            const res = await fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(timeoutMs) });
            if (res.status === 404 && allow404) return null;
            if (res.status === 429 && attempt < 5) {
                // Rispetta Retry-After se il server lo manda, altrimenti
                // backoff crescente.
                const retryAfterMs = Number(res.headers.get('retry-after')) * 1000;
                const waitMs = retryAfterMs > 0 ? retryAfterMs : 1000 * attempt;
                if (waitMs <= MAX_WAIT_429_MS) {
                    console.warn(`   ⏳ 429 (troppe richieste), riprovo tra ${waitMs}ms...`);
                    await sleep(waitMs);
                    continue;
                }
            }
            if (!res.ok) throw new HttpError(res.status, url);
            return await res.json();
        } catch (e) {
            const err = e?.name === 'TimeoutError' ? new Error(`nessuna risposta entro ${timeoutMs / 1000} s da ${url}`) : e;
            if (attempt >= retries || !canRetry(err)) throw err;
            const waitMs = retryDelays?.[attempt - 1] ?? 1000;
            if (retryDelays) console.warn(`   ⏳ ${err.message}, riprovo tra ${waitMs / 1000}s...`);
            await sleep(waitMs);
        }
    }
}

module.exports = { HttpError, sleep, fetchJson };
