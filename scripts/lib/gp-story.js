// scripts/lib/gp-story.js
//
// Racconti scritti da Claude (API di Anthropic) per la sezione "Statistiche",
// partendo SOLO dai dati del sito:
//   - gpStory: l'ultimo GP, un breve paragrafo (pole, griglia, risultati,
//     ritiri, fatti già calcolati, classifica) con i messaggi della direzione
//     gara di OpenF1 (safety car, bandiere rosse, penalità:
//     lib/race-control.js). Sopra l'elenco dei fatti, che resta comunque: se
//     l'API non risponde o la chiave non c'è, il sito mostra solo l'elenco
//     come prima;
//   - seasonStory (dal 2026-11-08): l'andamento della stagione finora, 2-3
//     paragrafi (GP per GP, classifica dopo ogni gara, titoli decisi, stagione
//     in numeri, duelli tra compagni: seasonStoryInput in build-stats.js).
//     Se non c'è, il sito non mostra la scheda;
//   - qualiTimesStory (dal 2026-12-20; dal 2027-01-01 a ogni terzo di
//     stagione, prima solo alla fine): un paragrafo sui tempi della pole
//     rispetto agli anni precedenti, con i cambi di regolamento indicati
//     (qualiTimesDue e qualiTimesInput in build-stats.js). Il sito lo mostra
//     nel riquadro del grafico dei tempi e sotto il racconto della stagione.
//
// Chiave nella variabile d'ambiente ANTHROPIC_API_KEY (segreto del
// repository, account API separato dall'abbonamento a Claude). Un testo si
// rigenera solo quando cambiano i dati passati a Claude (hash dell'input):
// update-stats.yml gira dopo ogni aggiornamento, ma la chiamata si paga solo
// a GP nuovo o con risultati corretti (pochi centesimi a GP).

const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');

const MODEL = 'claude-opus-5-5';

const SYSTEM = `Sei un giornalista di Formula 1 che scrive per un sito italiano di statistiche.
Scrivi un breve racconto del Gran Premio in italiano: un solo paragrafo, 3-4 frasi, al massimo 90 parole, testo semplice senza titoli, elenchi, grassetti o emoji.
Usa SOLO i dati forniti. Non aggiungere nulla che non sia nei dati: niente sorpassi specifici, meteo in gara, dichiarazioni o cause dei ritiri.
Safety car, virtual safety car, bandiere rosse e penalità solo se compaiono in "direzioneGara" (messaggi ufficiali in inglese, con il giro): citali solo se contano per il racconto, senza inventarne cause, dinamiche o conseguenze sulla classifica che i dati non dicono. Se "direzioneGara" è null o vuoto, non parlarne. Non inventare record o confronti con altri anni oltre a quelli già presenti nei fatti.
Riporta nomi, posizioni, tempi e punti esattamente come nei dati. Scrivi i distacchi con la virgola come in italiano (1,525 s). Usa "ad" davanti a città e circuiti che iniziano per vocale (ad Austin, ad Imola, ad Interlagos) e davanti alle altre parole che iniziano per a.
Dai al racconto un filo: chi ha vinto e come, il risultato dell'autore della pole, la cosa più notevole tra i fatti, cosa cambia nel mondiale.
Se nei fatti un titolo, piloti o costruttori, si decide in questo GP ("è matematicamente Campione" oppure, all'ultima gara, "è Campione" senza "già"), citalo sempre. Un titolo deciso in un GP precedente ("è già Campione") non è la notizia di questo GP.
Non usare la parola "polista": scrivi "poleman" o "pilota in pole".`;

const SEASON_SYSTEM = `Sei un giornalista di Formula 1 che scrive per un sito italiano di statistiche.
Scrivi il racconto della stagione in italiano: 2 o 3 paragrafi brevi separati da una riga vuota, al massimo 200 parole in tutto, testo semplice senza titoli, elenchi, grassetti o emoji.
Usa SOLO i dati forniti. Non aggiungere nulla che non sia nei dati: niente sorpassi, incidenti, dichiarazioni, cause dei ritiri, mercato piloti, età, nazionalità o carriere passate dei piloti, e nessun confronto con altre stagioni.
Racconta l'andamento della stagione, non una gara dopo l'altra: chi l'ha dominata e come è cambiata la classifica ("andamentoMondiale": cambi di leader, distacchi, quando e dove si è deciso un titolo), le squadre più forti, le sorprese (vincitori o pole inattesi, rimonte, vittorie nelle Sprint) e i duelli in qualifica tra compagni più netti. Cita solo le gare che contano.
Se "stagioneConclusa" è false, chiudi con cosa resta da decidere e quante gare mancano; se è true, chiudi con il bilancio finale.
Riporta nomi, posizioni, punti e numeri esattamente come nei dati. Usa "ad" davanti a città e circuiti che iniziano per vocale (ad Austin, ad Imola, ad Interlagos) e davanti alle altre parole che iniziano per a. Non usare la parola "polista": scrivi "poleman" o "pilota in pole".`;

const QUALI_SYSTEM = `Sei un giornalista di Formula 1 che scrive per un sito italiano di statistiche.
Scrivi un paragrafo in italiano sull'andamento dei tempi in qualifica (tempi della pole position) della stagione rispetto agli anni precedenti: un solo paragrafo, 4-6 frasi, al massimo 130 parole, testo semplice senza titoli, elenchi, grassetti o emoji.
Usa SOLO i dati forniti. Parti dal confronto con l'anno prima ("annoPerAnno": differenza mediana e quanti circuiti più lenti o più veloci), poi mettilo nella tendenza degli anni precedenti e cita al massimo due o tre circuiti significativi (differenze più grandi o più piccole, nuovi riferimenti del circuito o del regolamento, circuiti nuovi).
Se "stagioneConclusa" è false il confronto riguarda solo le gare disputate finora ("gareDisputate"): dillo subito (per esempio "dopo 8 gare su 24"), non presentarlo come un bilancio della stagione e non fare previsioni sulle gare che mancano. Se è true, è il bilancio della stagione.
Quando confronti anni con regolamenti diversi ("regolamenti", "cambioDiRegolamento") dillo sempre in modo esplicito, per esempio "con le auto del regolamento precedente", così è chiaro che le auto erano diverse. Non spiegare perché le auto sono più veloci o più lente: niente aerodinamica, motori, gomme, carburante o pesi, che non sono nei dati.
Le qualifiche sul bagnato e i confronti segnati come non confrontabili non vanno usati come prova di velocità: al massimo dì che sono esclusi.
Riporta tempi, anni, nomi e differenze esattamente come nei dati, con la virgola come in italiano (2,097 s). Usa "ad" davanti a città e circuiti che iniziano per vocale (ad Austin, ad Imola, ad Interlagos) e davanti alle altre parole che iniziano per a. Non usare la parola "polista": scrivi "poleman" o "pilota in pole".`;

// Stessa forma di prima per il racconto del GP ({ MODEL, SYSTEM, input }):
// gli hash già salvati restano validi e i racconti non si riscrivono. Se
// cambia SYSTEM (2026-11-08: titolo deciso nel GP sempre citato, niente
// "polista") si riscrive solo l'ultimo GP: gli altri sono archiviati. Il
// 2026-12-30 ("ad" anche davanti a Imola e Interlagos, come nei fatti e nelle
// notifiche) le impronte salvate sono state aggiornate insieme alle istruzioni,
// senza riscrivere i testi della stagione conclusa.
const inputHash = (system, input) => crypto.createHash('sha256').update(JSON.stringify({ MODEL, SYSTEM: system, input })).digest('hex').slice(0, 16);

// previous = il testo salvato al giro precedente ({ text, model, hash }).
// Ritorna il testo da salvare, oppure null se non c'è.
async function writeStory(system, intro, input, previous, label) {
    const hash = inputHash(system, input);
    if (previous?.hash === hash && previous.text) return previous;
    if (!process.env.ANTHROPIC_API_KEY) {
        console.log(`${label}: ANTHROPIC_API_KEY non impostata, salto.`);
        return null;
    }

    const client = new Anthropic();
    const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        output_config: { effort: 'medium' },
        // Se i filtri di sicurezza rifiutano la richiesta (improbabile per un
        // testo sportivo), l'API la ripete su un altro modello.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system,
        messages: [{ role: 'user', content: `${intro}\n${JSON.stringify(input, null, 2)}` }],
    });
    if (response.stop_reason === 'refusal') throw new Error(`richiesta rifiutata (${response.stop_details?.category || 'senza categoria'})`);
    if (response.stop_reason === 'max_tokens') throw new Error('risposta troncata');
    const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (!text) throw new Error('risposta vuota');
    console.log(`${label}: scritto da ${response.model} (${response.usage.input_tokens} token in entrata, ${response.usage.output_tokens} in uscita).`);
    return { text, model: response.model, hash };
}

const gpStory = (input, previous) => writeStory(SYSTEM, 'Dati del GP in JSON:', input, previous, 'Racconto del GP');
const seasonStory = (input, previous) => writeStory(SEASON_SYSTEM, 'Dati della stagione in JSON:', input, previous, 'Racconto della stagione');

const qualiTimesStory = (input, previous) => writeStory(QUALI_SYSTEM, 'Tempi della pole della stagione e degli anni precedenti in JSON:', input, previous, 'Tempi in qualifica');

module.exports = { gpStory, seasonStory, qualiTimesStory };
