// push-service/manage.js
//
// Gestione del servizio delle iscrizioni (worker.mjs) dal Mac di sviluppo, con
// le API di Cloudflare:
//
//   node push-service/manage.js deploy [nome]   pubblica il servizio. La prima volta crea anche
//                                               il database e l'indirizzo <nome>.workers.dev; dopo,
//                                               senza nome (un nome diverso cambia l'indirizzo)
//   node push-service/manage.js list            iscritti, con nome, dispositivo e data
//   node push-service/manage.js import <file>   aggiunge le iscrizioni di un file JSON, senza
//                                               benvenuto; la prima è quella del proprietario
//   node push-service/manage.js owner <id>      sposta su quell'iscritto gli avvisi tecnici
//   node push-service/manage.js remove <id>     cancella un iscritto
//
// Token delle API in private/cloudflare-api-token.txt, con i soli permessi
// Workers Scripts (Write), D1 (Write) e Account Settings (Read).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { VAPID_PUBLIC_KEY } = require('../scripts/lib/webpush');

const NAME = 'notifiche'; // del servizio e del database
const PRIVATE = path.join(__dirname, '..', 'private');
const secret = file => fs.readFileSync(path.join(PRIVATE, file), 'utf-8').trim();

async function api(method, route, body) {
    const form = body instanceof FormData;
    const res = await fetch(`https://api.cloudflare.com/client/v4${route}`, {
        method,
        headers: { Authorization: `Bearer ${secret('cloudflare-api-token.txt')}`, ...(form ? {} : { 'Content-Type': 'application/json' }) },
        body: form ? body : body && JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.success) throw new Error(`${method} ${route}: HTTP ${res.status} ${(data.errors || []).map(e => `${e.message} (${e.code})`).join('; ')}`);
    return data.result;
}

async function account() {
    const list = await api('GET', '/accounts');
    if (list.length !== 1) throw new Error(`il token vede ${list.length} account di Cloudflare: ne serve uno solo`);
    return `/accounts/${list[0].id}`;
}

async function database(base, { create = false } = {}) {
    const found = (await api('GET', `${base}/d1/database?name=${NAME}`)).find(d => d.name === NAME);
    if (found) return found.uuid;
    if (!create) throw new Error('database non trovato: prima serve "deploy"');
    // I dati restano nell'Unione Europea: si può scegliere solo alla creazione.
    return (await api('POST', `${base}/d1/database`, { name: NAME, jurisdiction: 'eu' })).uuid;
}

async function openDatabase() {
    const base = await account();
    const id = await database(base);
    return async (sql, params = []) => (await api('POST', `${base}/d1/database/${id}/query`, { sql, params }))[0];
}

// Indirizzo <nome>.workers.dev dell'account. Finisce nel codice pubblico del
// sito, quindi lo si sceglie: Cloudflare può averne già assegnato uno in
// automatico, ricavato dall'account.
async function chooseSubdomain(base, wanted) {
    const route = `${base}/workers/subdomain`;
    const current = (await api('GET', route).catch(() => null))?.subdomain;
    if (!wanted && !current) throw new Error('l\'account non ha ancora un indirizzo workers.dev: sceglilo con "deploy <nome>"');
    if (!wanted || wanted === current) return current;
    if (current) await api('DELETE', route);
    return (await api('PUT', route, { subdomain: wanted })).subdomain;
}

async function deploy(wantedSubdomain) {
    const base = await account();
    const subdomain = await chooseSubdomain(base, wantedSubdomain);
    const db = await database(base, { create: true });
    await api('POST', `${base}/d1/database/${db}/query`, { sql: fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf-8').replace(/--.*$/gm, '') });

    // Token con cui le automazioni leggono le iscrizioni: si crea la prima volta.
    const tokenFile = path.join(PRIVATE, 'push-service-token.txt');
    if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    const token = secret('push-service-token.txt');

    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify({
        main_module: 'worker.mjs',
        compatibility_date: '2026-12-01',
        // Niente registri: conterrebbero gli indirizzi IP di chi si iscrive.
        observability: { enabled: false },
        bindings: [
            { type: 'd1', name: 'DB', database_id: db },
            { type: 'ratelimit', name: 'LIMITER', namespace_id: '1001', simple: { limit: 20, period: 60 } },
            { type: 'plain_text', name: 'VAPID_PUBLIC_KEY', text: VAPID_PUBLIC_KEY },
            { type: 'secret_text', name: 'VAPID_PRIVATE_KEY', text: secret('vapid-private-key.txt') },
            { type: 'secret_text', name: 'ADMIN_TOKEN', text: token },
        ],
    })], { type: 'application/json' }));
    form.append('worker.mjs', new Blob([fs.readFileSync(path.join(__dirname, 'worker.mjs'))], { type: 'application/javascript+module' }), 'worker.mjs');
    await api('PUT', `${base}/workers/scripts/${NAME}`, form);

    await api('POST', `${base}/workers/scripts/${NAME}/subdomain`, { enabled: true, previews_enabled: false });

    // Un indirizzo nuovo risponde dopo qualche minuto (certificato).
    const url = `https://${NAME}.${subdomain}.workers.dev`;
    console.log(`Pubblicato su ${url}, controllo che risponda...`);
    for (let attempt = 1; ; attempt++) {
        const status = await fetch(`${url}/subscriptions`, { headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'push-client/1.0' } }).then(r => r.status, err => err.message);
        if (status === 200) break;
        if (attempt === 20) throw new Error(`il servizio non risponde come previsto (${status})`);
        await new Promise(r => setTimeout(r, 15000));
    }
    console.log('✅ Il servizio risponde.');
}

const DEVICES = [[/push\.apple\.com$/, 'iPhone, iPad o Mac'], [/googleapis\.com$/, 'Chrome o Android'], [/mozilla\.com$/, 'Firefox'], [/windows\.com$/, 'Edge']];

async function list() {
    const sql = await openDatabase();
    const { results } = await sql('SELECT id, endpoint, name, owner, active, created_at FROM subscriptions ORDER BY id');
    for (const r of results) {
        const { hostname } = new URL(r.endpoint);
        const device = DEVICES.find(([host]) => host.test(hostname))?.[1] || hostname;
        console.log(`${String(r.id).padStart(4)}  ${r.created_at.slice(0, 10)}  ${device.padEnd(18)}  ${r.name || '(senza nome)'}${r.owner ? '  [proprietario]' : ''}${r.active ? '' : '  [spenta]'}`);
    }
    console.log(`${results.filter(r => r.active).length} iscrizioni attive.`);
}

async function importFile(file) {
    const subs = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const sql = await openDatabase();
    let added = 0;
    for (const [i, s] of subs.entries()) {
        const { meta } = await sql('INSERT OR IGNORE INTO subscriptions (endpoint, p256dh, auth, name, owner) VALUES (?, ?, ?, ?, ?)', [s.endpoint, s.keys.p256dh, s.keys.auth, s.name || '', i === 0 ? 1 : 0]);
        added += meta.changes ? 1 : 0;
    }
    console.log(`${added} iscrizioni aggiunte su ${subs.length}.`);
}

async function change(id, sql) {
    const run = await openDatabase();
    const { results: [row] } = await run('SELECT id FROM subscriptions WHERE id = ?', [Number(id)]);
    if (!row) throw new Error(`nessun iscritto con numero ${id}`);
    await run(sql, [row.id]);
    await list();
}

const [command, value] = process.argv.slice(2);
const COMMANDS = {
    deploy: () => deploy(value),
    list,
    import: () => importFile(value),
    owner: () => change(value, 'UPDATE subscriptions SET owner = (id = ?)'),
    remove: () => change(value, 'DELETE FROM subscriptions WHERE id = ?'),
};
if (!COMMANDS[command]) { console.error(`Comandi: ${Object.keys(COMMANDS).join(', ')}`); process.exit(1); }
COMMANDS[command]().catch(err => { console.error('❌', err.message); process.exit(1); });
