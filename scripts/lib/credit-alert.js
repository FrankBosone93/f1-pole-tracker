// scripts/lib/credit-alert.js
//
// Avviso al solo proprietario (prima iscrizione web push, il suo iPhone)
// quando l'API di Anthropic rifiuta il racconto per credito esaurito (dal
// 2026-12-11, su richiesta). Senza credito build-stats.js non fallisce: il
// racconto mancante è un dato "in attesa" e GitHub non manda nessuna mail,
// quindi senza questo avviso ce ne si accorgeva solo dalle schede senza
// racconto o dalla notifica del GP in ritardo (aspetta il racconto fino alla
// scadenza del lunedì).
//
// Una volta sola: lo stato in status/credit-alert.json ({ alertedAt }) evita
// di ripeterlo a ogni giro delle statistiche finché il credito manca; si
// azzera al primo giro senza errori di credito (credito ricaricato o nessun
// racconto da scrivere), così un esaurimento successivo avvisa di nuovo.

const fs = require('fs');
const path = require('path');

const STATE_PATH = path.join(__dirname, '..', '..', 'status', 'credit-alert.json');
const SITE_URL = 'https://frankbosone93.github.io/f1-pole-tracker/';

// Errore dell'API per credito esaurito (400 "Your credit balance is too low
// to access the Anthropic API...", o 402 se cambiasse il codice).
const isCreditError = err => !!err && (err.status === 402 || /credit balance/i.test(String(err.message || '')));

const readState = () => { try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')); } catch (e) { return {}; } };

async function alertCreditExhausted({ dryRun = false } = {}) {
    if (readState().alertedAt) { console.log('Credito esaurito: avviso al proprietario già inviato.'); return; }
    const alert = {
        title: '⚠️ Credito Claude Platform esaurito',
        message: 'I racconti del GP e della stagione non vengono scritti finché non ricarichi il credito. Dopo la ricarica si scrivono da soli al prossimo aggiornamento.',
        click: SITE_URL,
    };
    console.log(`--- avviso al proprietario: ${alert.title}\n${alert.message}`);
    if (dryRun || !process.env.VAPID_PRIVATE_KEY || !process.env.WEBPUSH_SUBSCRIPTIONS) {
        console.log('(avviso non inviato: prova o chiavi delle notifiche non impostate)');
        return;
    }
    const { sendWebPushAll } = require('./notify-channels');
    const { delivered } = await sendWebPushAll(alert, { ownerOnly: true });
    if (!delivered) { console.warn('⚠️  Avviso del credito esaurito non consegnato: si riprova al prossimo giro.'); return; }
    fs.writeFileSync(STATE_PATH, `${JSON.stringify({ alertedAt: new Date().toISOString() }, null, 2)}\n`);
    console.log('✅ Avviso del credito esaurito inviato al proprietario.');
}

// Giro senza errori di credito: stato azzerato (il file sparisce).
function clearCreditAlert() {
    if (!fs.existsSync(STATE_PATH)) return;
    fs.unlinkSync(STATE_PATH);
    console.log('Credito di nuovo disponibile: avviso del credito azzerato.');
}

module.exports = { isCreditError, alertCreditExhausted, clearCreditAlert };
