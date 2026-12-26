// scripts/lib/team-colors.js
//
// Colore della scuderia dei giri di pole (campo "color", "#RRGGBB", dal
// 2026-12-26): il sito lo usa per le curve della telemetria. Per i giri nuovi
// arriva da OpenF1 (build-telemetry.js); qui si completano, senza richieste,
// quelli che non lo hanno: dal passo gara dello stesso GP, altrimenti da un
// altro giro di pole della stessa scuderia nella stagione.
//
// A mano, su tutto l'archivio: node scripts/lib/team-colors.js

const fs = require('fs');
const path = require('path');
const { circuitSlug } = require('./openf1');

const ROOT = path.join(__dirname, '..', '..');

// Modifica "circuits" ({nome circuito: giro}); restituisce quanti ne ha completati.
function fillTeamColors(season, circuits) {
    let filled = 0;
    for (const [name, entry] of Object.entries(circuits)) {
        if (entry.color || !entry.team) continue;
        let color = null;
        try {
            const race = JSON.parse(fs.readFileSync(path.join(ROOT, 'pace', String(season), `${circuitSlug(name)}.json`), 'utf-8'));
            color = race.drivers.find(d => d.team === entry.team && d.color)?.color || null;
        } catch (e) { /* passo gara non ancora disponibile */ }
        color ||= Object.values(circuits).find(e => e.team === entry.team && e.color)?.color || null;
        if (!color) continue;
        circuits[name] = { ...entry, color: color.toUpperCase() };
        filled++;
    }
    return filled;
}

module.exports = { fillTeamColors };

if (require.main === module) {
    const { splitTelemetry } = require('./telemetry-split');
    const file = path.join(ROOT, 'telemetry.json');
    const telemetry = JSON.parse(fs.readFileSync(file, 'utf-8'));
    let filled = 0;
    for (const [season, value] of Object.entries(telemetry.seasons)) filled += fillTeamColors(season, value.circuits);
    if (filled) {
        telemetry.updatedAt = new Date().toISOString();
        fs.writeFileSync(file, JSON.stringify(telemetry) + '\n', 'utf-8');
        splitTelemetry(telemetry);
    }
    console.log(`Colori delle scuderie: ${filled} giri completati.`);
}
