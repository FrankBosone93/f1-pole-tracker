// scripts/lib/team-colors.js
//
// Colore della scuderia dei giri di pole (campo "color", "#RRGGBB", dal
// 2026-12-26): il sito lo usa per le curve della telemetria. Per i giri nuovi
// arriva da OpenF1 (build-telemetry.js); qui si completano, senza richieste,
// quelli che non lo hanno: dal passo gara dello stesso GP, altrimenti da un
// altro giro di pole della stessa scuderia nella stagione.
//
// A mano, su tutto l'archivio: node scripts/lib/team-colors.js
//
// SEASON_COLORS: colori ufficiali delle stagioni prima di OpenF1 (dal 2023),
// per le tabelle dei risultati. Fonte: FastF1, colori "official".

const fs = require('fs');
const path = require('path');
const { circuitSlug } = require('./openf1');

const ROOT = path.join(__dirname, '..', '..');

const SEASON_COLORS = {
    2021: {
        'Alfa Romeo': '#900000', AlphaTauri: '#2B4562', Alpine: '#0090FF', 'Aston Martin': '#006F62', Ferrari: '#DC0004',
        Haas: '#FFFFFF', McLaren: '#FF9800', Mercedes: '#00D2BE', 'Red Bull': '#0600EF', Williams: '#005AFF',
    },
    2022: {
        'Alfa Romeo': '#B12039', AlphaTauri: '#4E7C9B', Alpine: '#2293D1', 'Aston Martin': '#2D826D', Ferrari: '#ED1C24',
        Haas: '#B6BABD', McLaren: '#F58020', Mercedes: '#6CD3BF', 'Red Bull': '#1E5BC6', Williams: '#37BEDD',
    },
};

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

module.exports = { fillTeamColors, SEASON_COLORS };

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
