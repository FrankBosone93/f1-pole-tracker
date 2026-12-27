// scripts/session-clock.js
//
// Orologio delle sessioni (workflow session-clock.yml). GitHub fa partire i
// cron in ritardo e nei weekend ne salta circa 7 su 10 (calendario, dal 10
// novembre 2026: 73 giri partiti su 243), così pole e risultati arrivano sul
// sito da una a sette ore dopo la fine della sessione. L'orologio invece
// arriva all'ora giusta con i timer di GitHub: ambienti del repository
// ("attesa-...") con un'attesa fissa, che non tengono accesa nessuna
// macchina. Ogni giro sceglie il timer più lungo che ci sta, aspetta e si
// rilancia; gli ultimi minuti li aspetta questo script.
//
// Dal 2026-12-27 è una PROVA A VUOTO: l'orario da centrare si indica a mano e
// all'ora giusta non parte niente (nessun aggiornamento, nessuna notifica).
//
// Uso:
//   node scripts/session-clock.js plan <orario UTC> [giro]
//       -> cosa fare adesso, scritto anche in $GITHUB_OUTPUT: action=wait con
//          timer=<ambiente>, action=fire (mancano pochi minuti) oppure
//          action=stop (orario già passato, troppo lontano, troppi giri);
//   node scripts/session-clock.js sleep <orario UTC>
//       -> aspetta fino all'orario (pochi minuti al massimo) e dice di quanto
//          lo ha mancato.

const fs = require('fs');
const { sleep } = require('./lib/http');

const MINUTE = 60000;
// Dal più lungo al più corto: nomi e minuti sono quelli impostati nel
// repository (Settings > Environments > Wait timer).
const TIMERS = [
    { environment: 'attesa-1-giorno', minutes: 1440 },
    { environment: 'attesa-3-ore', minutes: 180 },
    { environment: 'attesa-30-minuti', minutes: 30 },
    { environment: 'attesa-5-minuti', minutes: 5 },
];
// Un timer si usa solo se dopo restano almeno questi minuti: può scattare in
// ritardo, e tra un giro e l'altro passa un po' di tempo.
const MARGIN_MINUTES = 3;
// L'attesa più lunga dentro lo script (sotto questa soglia nessun timer ci
// sta più).
const MAX_SLEEP_MINUTES = TIMERS[TIMERS.length - 1].minutes + MARGIN_MINUTES;
// Limiti di sicurezza: mai una catena senza fine per un orario sbagliato.
const MAX_ROUNDS = 40;
const MAX_DAYS = 8;

const pickTimer = remainingMs => TIMERS.find(t => (t.minutes + MARGIN_MINUTES) * MINUTE <= remainingMs) || null;

// { action, timer?, reason? } per l'orario target (ms), adesso (ms) e il
// numero del giro.
function plan(target, now, round = 1) {
    const remaining = target - now;
    if (Number.isNaN(remaining)) throw new Error('orario non valido (serve un orario UTC, es. 2026-12-27T15:40:00Z)');
    if (round > MAX_ROUNDS) return { action: 'stop', reason: `più di ${MAX_ROUNDS} giri` };
    if (remaining > MAX_DAYS * 1440 * MINUTE) return { action: 'stop', reason: `mancano più di ${MAX_DAYS} giorni` };
    // Al primo giro un orario passato è un errore (o un doppione arrivato
    // dopo lo scatto); più avanti è solo un timer scattato tardi.
    if (remaining < 0 && round === 1) return { action: 'stop', reason: 'orario già passato' };
    const timer = pickTimer(remaining);
    return timer ? { action: 'wait', timer } : { action: 'fire' };
}

// "1 g 4 h 12 min 5 s", senza le parti a zero.
function duration(ms) {
    const s = Math.round(Math.abs(ms) / 1000);
    const parts = [[Math.floor(s / 86400), 'g'], [Math.floor(s / 3600) % 24, 'h'], [Math.floor(s / 60) % 60, 'min'], [s % 60, 's']];
    return parts.filter(([n]) => n > 0).map(([n, u]) => `${n} ${u}`).join(' ') || '0 s';
}

// Nel log del giro e nel suo riepilogo su GitHub.
function say(text) {
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
}
const setOutput = (key, value) => {
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
};

async function main() {
    const [mode, when, roundArg] = process.argv.slice(2);
    // Solo orari UTC completi: "2026-12-27 15:40" sarebbe letto con il fuso
    // della macchina.
    const target = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(when || '') ? new Date(when).getTime() : NaN;

    if (mode === 'plan') {
        const round = Number(roundArg) || 1;
        const now = Date.now();
        const { action, timer, reason } = plan(target, now, round);
        setOutput('action', action);
        setOutput('timer', timer ? timer.environment : '');
        const left = target >= now ? `mancano ${duration(target - now)}` : `passato da ${duration(target - now)}`;
        const what = { wait: () => `timer da ${duration(timer.minutes * MINUTE)}`, fire: () => 'ultimi minuti, poi lo scatto', stop: () => `mi fermo (${reason})` }[action]();
        say(`⏱️ Giro ${round}, ${new Date(now).toISOString()}: appuntamento ${when}, ${left}: ${what}.`);
    } else if (mode === 'sleep') {
        const wait = target - Date.now();
        if (Number.isNaN(wait)) throw new Error('orario non valido');
        if (wait > MAX_SLEEP_MINUTES * MINUTE) throw new Error(`mancano ${duration(wait)}: serve un timer`);
        if (wait > 0) await sleep(wait);
        say(`🔔 Scatto alle ${new Date().toISOString()}, ${duration(Date.now() - target)} dopo l'orario previsto (prova a vuoto: non parte niente).`);
    } else {
        throw new Error('uso: node scripts/session-clock.js plan|sleep <orario UTC> [giro]');
    }
}

module.exports = { TIMERS, MARGIN_MINUTES, MAX_ROUNDS, plan, pickTimer, duration };

if (require.main === module) {
    main().catch(err => {
        console.error('❌ Errore dell\'orologio:', err.message);
        process.exit(1);
    });
}
