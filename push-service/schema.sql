-- Iscrizioni alle notifiche: database D1 "notifiche", nell'Unione Europea.
-- Lo crea e lo aggiorna push-service/manage.js deploy.
CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint TEXT NOT NULL UNIQUE,      -- indirizzo push del dispositivo
    p256dh TEXT NOT NULL,               -- chiavi per cifrare i messaggi
    auth TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',      -- facoltativo, scritto da chi si iscrive
    owner INTEGER NOT NULL DEFAULT 0,   -- 1 = proprietario del sito (avvisi tecnici)
    active INTEGER NOT NULL DEFAULT 1,  -- 0 = spenta: solo il proprietario, le altre si cancellano
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
