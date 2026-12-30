// scripts/update-news.js
//
// Scarica le ultime notizie F1 dal feed RSS di FormulaPassion.it (fonte
// scelta esplicitamente dall'utente) e scrive news.json con le 5 più
// recenti. Nessuna chiave richiesta: è un feed RSS pubblico.
//
// Pensato per essere eseguito da una GitHub Action pianificata più volte al
// giorno (vedi .github/workflows/update-news.yml), ma funziona anche a mano:
//   node scripts/update-news.js

const fs = require('fs');
const path = require('path');

const FEED_URL = 'https://www.formulapassion.it/f1/feed';
const NEWS_JSON_PATH = path.join(__dirname, '..', 'news.json');
const ITEM_COUNT = 5;

// Con un limite di tempo e un secondo tentativo (dal 2026-12-30): senza, un sito
// che accetta la richiesta e non risponde teneva fermo lo script.
async function fetchText(url, attempts = 2) {
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`HTTP ${res.status} per ${url}`);
        return await res.text();
    } catch (err) {
        if (attempts <= 1) throw err;
        console.warn(`   ⏳ ${err.message}, riprovo tra 5s...`);
        await new Promise(r => setTimeout(r, 5000));
        return fetchText(url, attempts - 1);
    }
}

// Decodifica le entity HTML/numeriche più comuni nei feed RSS (es. &#8220;
// per le virgolette tipografiche, &#8217; per l'apostrofo, &#8230; per "…").
// Non serve una libreria: il set di entity usato da WordPress è piccolo e
// stabile.
const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
// Una sola passata: decodificando prima &amp; e poi &lt;, "&amp;lt;" (cioè
// il testo "&lt;") diventava "<". Gestite anche le entity esadecimali
// (&#x2019;); quelle sconosciute restano com'erano.
function decodeEntities(str) {
    return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
        if (name[0] === '#') {
            const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        }
        const named = NAMED_ENTITIES[name.toLowerCase()];
        return named === undefined ? entity : named;
    });
}

// Data del feed in formato ISO, o null se manca o non è valida (una data
// malformata faceva fallire tutto l'aggiornamento con un RangeError).
function isoDate(str) {
    const d = str ? new Date(str) : null;
    return d && !isNaN(d.getTime()) ? d.toISOString() : null;
}

function extractTag(block, tag) {
    const match = block.match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?(.*?)(?:\\]\\]>)?</${tag}>`, 's'));
    return match ? decodeEntities(match[1].trim()) : null;
}

function parseItems(xml) {
    const rawItems = xml.match(/<item>([\s\S]*?)<\/item>/g) || [];
    return rawItems.map(block => ({
        title: extractTag(block, 'title'),
        link: extractTag(block, 'link'),
        date: extractTag(block, 'pubDate'),
        author: extractTag(block, 'dc:creator'),
        image: extractTag(block, 'image_medium') || extractTag(block, 'image'),
    }));
}

async function main() {
    console.log(`Richiesta a ${FEED_URL} ...`);
    const xml = await fetchText(FEED_URL);
    const items = parseItems(xml).slice(0, ITEM_COUNT);

    if (items.length === 0) {
        throw new Error('Nessun articolo trovato nel feed RSS.');
    }
    if (items.some(i => !i.title || !i.link)) {
        throw new Error('Uno o più articoli senza titolo/link: formato del feed cambiato?');
    }

    const newNews = {
        source: 'FormulaPassion.it',
        updatedAt: new Date().toISOString(),
        items: items.map(i => ({
            title: i.title,
            link: i.link,
            date: isoDate(i.date),
            author: i.author,
            image: i.image,
        })),
    };

    let existing = null;
    if (fs.existsSync(NEWS_JSON_PATH)) {
        existing = JSON.parse(fs.readFileSync(NEWS_JSON_PATH, 'utf-8'));
    }
    const isSame = existing && JSON.stringify(existing.items) === JSON.stringify(newNews.items);
    if (isSame) {
        console.log('Nessuna modifica: le news erano già aggiornate.');
        return;
    }

    fs.writeFileSync(NEWS_JSON_PATH, JSON.stringify(newNews, null, 2) + '\n', 'utf-8');
    console.log(`✅ news.json aggiornato (${newNews.items.length} articoli).`);
    newNews.items.forEach(i => console.log(`  - ${i.title}`));
}

main().catch(err => {
    console.error('❌ Errore durante l\'aggiornamento news:', err.message);
    process.exit(1);
});
