#!/bin/bash
# scripts/lib/push-with-retry.sh
#
# Wrapper attorno a "git push" con retry automatico. Più workflow schedulati
# di questo repository girano in finestre orarie vicine (i cron di GitHub
# Actions possono ritardare parecchio nei periodi di carico, facendo
# scattare workflow diversi quasi in contemporanea): se due di loro fanno
# commit+push nello stesso momento, il primo vince e i successivi vengono
# respinti dal branch protection di git ("fetch first" / "cannot lock
# ref") anche se toccano file completamente diversi - è un conflitto sul
# branch, non sul contenuto (osservato realmente più volte in produzione).
#
# Ad ogni tentativo fallito: si riallinea con origin/main (fetch + rebase,
# che va a buon fine senza conflitti reali quando i workflow toccano file
# diversi) e ripete il push, con una breve pausa casuale per non
# risincronizzarsi di nuovo con l'altro workflow allo stesso istante.
#
# Uso, dentro uno step "run:" (dopo aver già fatto git add + git commit):
#   source scripts/lib/push-with-retry.sh
#   push_or_yield         dati: se gli stessi file li ha appena salvati
#                         un'altra automazione non è un errore
#   push_with_retry       è un errore anche quello (update-stats.yml)
#   push_with_retry 15    insiste per una decina di minuti (notify-gp.yml)
#
# Se non riesce, dal 2026-12-30 il commit di questo run si scarta e la cartella
# torna uguale a origin/main: ciò che manca si riprende al run dopo. Prima il
# commit respinto restava lì, e nei job che salvano più cose di seguito
# (update-calendar.yml, update-all.yml) si portava dietro anche i salvataggi
# successivi.

# Conflitti che si risolvono da soli (dal 2026-12-30; prima facevano perdere
# anche i dati appena scaricati, salvati nello stesso commit):
# - status/*.json, riscritti da più automazioni a ogni run (status/poles.json da
#   update-poles.yml e update-calendar.yml): valgono quelli di questo run, i più
#   recenti;
# - notifications.json, quando nello stesso momento ne è stata aggiunta un'altra
#   a mano: restano tutte e due (lib/notify-log.js).
resolve_known_conflicts() {
    local file files
    files=$(git diff --name-only --diff-filter=U)
    if [ -z "$files" ] || grep -qvE '^(status/[^/]+|notifications)\.json$' <<< "$files"; then return 1; fi
    for file in $files; do
        # Durante un rebase la versione 2 è quella di main, la 3 ("theirs")
        # quella di questo run.
        if [ "$file" = notifications.json ]; then
            node -e "require('./scripts/lib/notify-log').mergeLogs(process.argv.slice(1))" "$(git show :2:notifications.json)" "$(git show :3:notifications.json)" || return 1
        else
            git checkout --theirs -- "$file" || return 1
        fi
        git add -- "$file" || return 1
    done
    GIT_EDITOR=true git rebase --continue
}

# Restituisce 2 se un'altra automazione ha cambiato gli stessi file nello
# stesso momento, 1 se GitHub non risponde o rifiuta.
push_with_retry() {
    local attempts=${1:-5} attempt code=1
    for ((attempt = 1; attempt <= attempts; attempt++)); do
        if git push; then
            return 0
        fi
        if [ "$attempt" -eq "$attempts" ]; then
            break
        fi
        echo "⏳ Push rifiutato (tentativo $attempt/$attempts): probabilmente un altro workflow ha pushato nel frattempo. Mi riallineo e riprovo..."
        if git fetch origin main && ! git rebase --autostash origin/main && ! resolve_known_conflicts; then
            # Fermo senza file in conflitto: non è un'altra automazione, è un errore.
            [ -z "$(git diff --name-only --diff-filter=U)" ] || code=2
            break
        fi
        # Dopo i primi tentativi non è più un altro workflow: si aspetta GitHub.
        if [ "$attempt" -lt 5 ]; then sleep $((RANDOM % 8 + 2)); else sleep 60; fi
    done
    if [ "$code" -eq 2 ]; then
        echo "::warning::Non salvato: un'altra automazione ha cambiato gli stessi file nello stesso momento. Ciò che manca si riprende al prossimo run."
    else
        echo "::error::Push fallito dopo $attempt tentativi."
    fi
    git rebase --abort 2>/dev/null || true
    git fetch origin main || true
    git reset --hard origin/main || true
    return "$code"
}

push_or_yield() {
    push_with_retry || [ $? -eq 2 ]
}
