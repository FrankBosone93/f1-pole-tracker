// scripts/lib/tyre-fixes.js
//
// Gomme di gara dove i dati di OpenF1 sono sbagliati, copiate dalle infografiche
// ufficiali "Pit stops" di Pirelli (press.pirelli.com, comunicato della
// domenica). Il 2026-12-30 la regola di raceTyres (session-tyres.js) è stata
// confrontata con quelle infografiche in tutte le 93 gare dal 2023, 1894 piloti:
// sono uguali tranne questi e sei casi in cui i dati danno ragione a OpenF1
// (ora dell'ingresso ai box, tempo in corsia o da fermo): Norris a Sakhir e
// Hülkenberg a Montreal nel 2023, Colapinto a Interlagos nel 2024, Albon a
// Melbourne nel 2025, Lawson a Baku e Bearman a Zandvoort nel 2026.
//
// session_key di OpenF1 -> numero del pilota -> treni in ordine: mescola (S soft,
// M medium, H hard, I intermedia, W da bagnato) e ultimo giro fatto con quel treno.
module.exports = {
    7787: { 1: 'M8 H55 S57 S58' },                    // 2023 Melbourne: Verstappen cambia anche alla seconda bandiera rossa
    9149: {                                           // 2023 Zandvoort: tutti cambiano con la gara sospesa (giro 64)
        10: 'S1 I11 S46 S60 I64 I72',                 //   Gasly
        14: 'S2 I10 S48 S61 I64 I72',                 //   Alonso
        20: 'S1 I9 S35 M60 I63 I72',                  //   Magnussen
    },
    11234: { 55: 'S11 H33 S45 S56' },                 // 2026 Melbourne: Sainz, terzo treno soft e non medium
    11299: { 14: 'M3 S58 S78' },                      // 2026 Monaco: Alonso riparte con le stesse gomme
    11307: { 18: 'M5' },                              // 2026 Barcellona: Stroll parte con le medium, non con le hard
    11353: { 18: 'S2 S15 M35 H45' },                  // 2026 Zandvoort: Stroll, terzo treno medium e non hard
    11404: {                                          // 2026 Città del Messico (gara sospesa al giro 45)
        18: 'S3 S5',                                  //   Stroll: secondo treno senza mescola in OpenF1
        27: 'M31 S45 S59 S71',                        //   Hülkenberg: al 59 penalità e cambio gomme
        63: 'S33 M44 S45 S71',                        //   Russell
        81: 'S26 M44 S71',                            //   Piastri: un treno solo di soft dopo le medium
    },
    11731: {                                          // 2026 Sepang: stint doppi e fuori ordine
        11: 'S1 I9 M18 H21 H39 M44 S55',              //   Pérez
        81: 'M2 I9 H33 H45 M55',                      //   Piastri
    },
};
