// push-service/worker.mjs
//
// Servizio delle iscrizioni alle notifiche, su Cloudflare Workers (piano
// gratuito). Dal 2026-12-28 chi attiva le notifiche dal sito si iscrive da
// solo; prima il sito, che è statico, mostrava un codice da copiare e
// l'iscrizione si aggiungeva a mano a un segreto di GitHub.
//
//   POST /subscribe      dal sito: salva l'iscrizione del dispositivo e gli
//                        manda la notifica di benvenuto
//                        { subscription, name?, previous?, activate? }
//   POST /unsubscribe    dal sito: la cancella { endpoint }
//   GET  /subscriptions  con il token: tutte le iscrizioni, per chi manda le
//                        notifiche (scripts/lib/push-service.js). Senza nomi:
//                        i log di GitHub Actions sono pubblici.
//   POST /expired        con il token: toglie quelle scadute { endpoints }
//
// Le iscrizioni stanno in un database D1 (schema.sql). Pubblicazione, elenco
// con i nomi e altre operazioni: push-service/manage.js, dal Mac di sviluppo.

// Siti da cui ci si può iscrivere, con l'indirizzo che apre il benvenuto. Se
// il sito cambia dominio, quello nuovo si aggiunge qui.
const SITES = new Map([
    ['https://frankbosone93.github.io', 'https://frankbosone93.github.io/f1-pole-tracker/'],
]);

// Servizi push dei browser: Chrome e simili, Safari, Firefox, Edge. Il
// benvenuto è una richiesta verso l'indirizzo ricevuto, che quindi non può
// essere un sito qualsiasi.
const PUSH_HOST = /^(fcm\.googleapis\.com|([\w-]+\.)*push\.apple\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*notify\.windows\.com)$/;

// Iscrizioni per pagina di GET /subscriptions: il piano gratuito dà 10 ms di
// calcolo a richiesta.
const PAGE = 1000;

export default {
    async fetch(request, env) {
        const { pathname, searchParams } = new URL(request.url);
        const origin = request.headers.get('Origin');
        const site = SITES.get(origin);
        const cors = site ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
        const reply = (status, body) => Response.json(body, { status, headers: cors });
        try {
            if (request.method === 'OPTIONS') {
                return new Response(null, { status: site ? 204 : 403, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
            }
            switch (`${request.method} ${pathname}`) {
                case 'POST /subscribe':
                case 'POST /unsubscribe': {
                    if (!site) return reply(403, { error: 'origin' });
                    if (await tooMany(request, env)) return reply(429, { error: 'too many requests' });
                    const body = await readBody(request);
                    if (!body) return reply(400, { error: 'body' });
                    if (pathname === '/subscribe') return reply(...await subscribe(env, body, site));
                    await remove(env, [String(body.endpoint)]);
                    return reply(200, { status: 'removed' });
                }
                case 'GET /subscriptions':
                case 'POST /expired': {
                    if (!await authorized(request, env)) return reply(401, { error: 'token' });
                    if (pathname === '/subscriptions') return reply(200, await list(env, Number(searchParams.get('after')) || 0));
                    const endpoints = (await readBody(request))?.endpoints;
                    if (!Array.isArray(endpoints) || endpoints.length > 100) return reply(400, { error: 'body' });
                    if (endpoints.length) await remove(env, endpoints.map(String));
                    return reply(200, { status: 'removed' });
                }
            }
            return reply(404, { error: 'not found' });
        } catch (err) {
            console.error(err);
            return reply(500, { error: 'server' });
        }
    },
};

// --- Iscrizione --------------------------------------------------------------

// activate = l'utente ha appena toccato "Attiva": riceve sempre il benvenuto,
// che gli conferma che le notifiche arrivano. Senza, è il sito che all'apertura
// controlla che l'iscrizione del dispositivo sia ancora qui.
async function subscribe(env, body, site) {
    const sub = parseSubscription(body.subscription);
    if (!sub) return [400, { error: 'subscription' }];
    const name = cleanName(body.name);
    const isNew = await save(env, sub, name, body.previous);
    if (!isNew && !body.activate) return [200, { status: 'known' }];

    // Il benvenuto è anche la prova che l'iscrizione è vera: se il servizio
    // push non la riconosce non resta salvata, quindi non si può riempire il
    // database di iscrizioni inventate.
    const status = await sendPush(env, sub, {
        title: `🏁 Ti diamo il benvenuto${name ? `, ${name}` : ''}`,
        body: 'Riceverai una notifica dopo la pole del sabato, al termine del GP e quando ci sono novità sul sito.\nTocca per aprire F1 Pole Tracker.',
        url: site,
    });
    // 4xx = iscrizione non valida o scaduta: il sito ne chiede una nuova al
    // browser. Altri errori sono un intoppo del servizio push.
    const rejected = status >= 400 && status < 500 && status !== 429;
    const delivered = status >= 200 && status < 300;
    if (delivered || (!isNew && !rejected)) return isNew ? [201, { status: 'new' }] : [200, { status: 'known' }];
    await remove(env, [sub.endpoint]);
    return rejected ? [410, { error: 'expired' }] : [502, { error: 'push service' }];
}

// Salva l'iscrizione; true se non c'era. previous = l'indirizzo che il
// dispositivo aveva prima, se il browser gliene ha dato uno nuovo: la riga
// resta la stessa, con nome e proprietario.
async function save(env, sub, name, previous) {
    const values = [sub.endpoint, sub.p256dh, sub.auth, name];
    const update = endpoint => env.DB.prepare("UPDATE subscriptions SET endpoint = ?1, p256dh = ?2, auth = ?3, name = CASE ?4 WHEN '' THEN name ELSE ?4 END, active = 1 WHERE endpoint = ?5")
        .bind(...values, endpoint).run();
    const same = await env.DB.prepare('SELECT p256dh, auth, name, active FROM subscriptions WHERE endpoint = ?').bind(sub.endpoint).first();
    if (same) {
        if (same.p256dh !== sub.p256dh || same.auth !== sub.auth || !same.active || (name && same.name !== name)) await update(sub.endpoint);
        return false;
    }
    if (previous && (await update(String(previous))).meta.changes) return false;
    // OR IGNORE: due richieste insieme dello stesso dispositivo sono una sola
    // iscrizione, con un solo benvenuto.
    const { meta } = await env.DB.prepare('INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, name) VALUES (?1, ?2, ?3, ?4)').bind(...values).run();
    return meta.changes > 0;
}

function parseSubscription(sub) {
    try {
        const { endpoint, keys: { p256dh, auth } } = sub;
        const url = new URL(endpoint);
        const ok = url.protocol === 'https:' && !url.port && PUSH_HOST.test(url.hostname) && endpoint.length <= 2000
            && fromB64u(p256dh).length === 65 && fromB64u(auth).length === 16;
        return ok ? { endpoint, p256dh, auth } : null;
    } catch (err) { return null; }
}

// Una riga di testo, al massimo 40 caratteri.
const cleanName = name => [...String(name ?? '').replace(/[\p{C}\s]+/gu, ' ').trim()].slice(0, 40).join('').trim();

// L'iscrizione del proprietario si spegne soltanto: riattivando le notifiche
// dallo stesso dispositivo (previous) resta la sua, e gli avvisi tecnici
// continuano ad arrivargli.
async function remove(env, endpoints) {
    const off = env.DB.prepare('UPDATE subscriptions SET active = 0 WHERE endpoint = ? AND owner = 1');
    const del = env.DB.prepare('DELETE FROM subscriptions WHERE endpoint = ? AND owner = 0');
    await env.DB.batch(endpoints.flatMap(e => [off.bind(e), del.bind(e)]));
}

// Una pagina di iscrizioni; next = da passare come "after" per la successiva.
async function list(env, after) {
    const { results } = await env.DB.prepare('SELECT id, endpoint, p256dh, auth, owner FROM subscriptions WHERE active = 1 AND id > ? ORDER BY id LIMIT ?').bind(after, PAGE).all();
    return {
        subscriptions: results.map(r => ({ id: r.id, endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth }, ...(r.owner ? { owner: true } : {}) })),
        next: results.length === PAGE ? results.at(-1).id : null,
    };
}

// --- Richieste ---------------------------------------------------------------

async function readBody(request) {
    if (Number(request.headers.get('Content-Length')) > 200000) return null;
    try {
        const body = await request.json();
        return body && typeof body === 'object' ? body : null;
    } catch (err) { return null; }
}

// Freno per indirizzo di rete. Il conteggio lo tiene Cloudflare per un minuto,
// qui non si salva niente.
async function tooMany(request, env) {
    if (!env.LIMITER) return false;
    const { success } = await env.LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || '' });
    return !success;
}

// Confronto in tempo costante, sulle impronte: hanno sempre la stessa lunghezza.
async function authorized(request, env) {
    const given = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    if (!given || !env.ADMIN_TOKEN) return false;
    const [a, b] = await Promise.all([given, env.ADMIN_TOKEN].map(async s => new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(s)))));
    return a.reduce((diff, byte, i) => diff | (byte ^ b[i]), 0) === 0;
}

// --- Web Push ----------------------------------------------------------------
// Come scripts/lib/webpush.js (RFC 8291 e 8292), con WebCrypto: qui il modulo
// crypto di Node non c'è.

const utf8 = text => new TextEncoder().encode(text);
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const concat = (...parts) => new Uint8Array(parts.flatMap(p => [...p]));

async function hkdf(salt, secret, info, length) {
    const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

async function encrypt(text, { p256dh, auth }) {
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const devicePublic = fromB64u(p256dh);
    const deviceKey = await crypto.subtle.importKey('raw', devicePublic, curve, false, []);
    const own = await crypto.subtle.generateKey(curve, true, ['deriveBits']);
    const ownPublic = new Uint8Array(await crypto.subtle.exportKey('raw', own.publicKey));
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: deviceKey }, own.privateKey, 256);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const secret = await hkdf(fromB64u(auth), shared, concat(utf8('WebPush: info\0'), devicePublic, ownPublic), 32);
    const key = await crypto.subtle.importKey('raw', await hkdf(salt, secret, utf8('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
    const iv = await hkdf(salt, secret, utf8('Content-Encoding: nonce\0'), 12);
    // Un solo record: testo e delimitatore 2 (ultimo record).
    const record = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, concat(utf8(text), [2])));
    // Sale, dimensione del record (4096, 4 byte), lunghezza della chiave, chiave.
    return concat(salt, [0, 0, 16, 0, ownPublic.length], ownPublic, record);
}

// Firma del mittente, una per servizio push. Si riusa per qualche ora: Apple
// chiede di non rinnovarla più di una volta l'ora.
const signatures = new Map();

async function vapidAuthorization(env, endpoint) {
    const { origin } = new URL(endpoint);
    const now = Math.floor(Date.now() / 1000);
    const last = signatures.get(origin);
    if (last && now - last.at < 6 * 3600) return last.value;
    const point = fromB64u(env.VAPID_PUBLIC_KEY);
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: env.VAPID_PRIVATE_KEY, x: b64u(point.slice(1, 33)), y: b64u(point.slice(33)) },
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const part = value => b64u(utf8(JSON.stringify(value)));
    const token = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: origin, exp: now + 12 * 3600, sub: [...SITES.values()][0] })}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(token));
    const value = `vapid t=${token}.${b64u(signature)}, k=${env.VAPID_PUBLIC_KEY}`;
    signatures.set(origin, { value, at: now });
    return value;
}

// Stato HTTP del servizio push: 0 se non risponde, 400 anche se le chiavi
// dell'iscrizione sono inventate.
async function sendPush(env, sub, payload) {
    let body;
    try { body = await encrypt(JSON.stringify(payload), sub); }
    catch (err) { return 400; }
    const headers = {
        Authorization: await vapidAuthorization(env, sub.endpoint),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(3 * 24 * 3600),
        Urgency: 'normal',
    };
    try {
        const res = await fetch(sub.endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
        if (!res.ok) console.warn(`Benvenuto: HTTP ${res.status}`);
        await res.body?.cancel();
        return res.status;
    } catch (err) {
        console.warn(`Benvenuto: ${err.message}`);
        return 0;
    }
}
