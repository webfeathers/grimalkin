#!/usr/bin/env bash
# The full test suite, in one command: `pnpm test` / `npm test`.
#
# Over half the suite (search, move_facts, merges, preferences, connector
# policy) needs a real Postgres, and those suites skip silently when
# TEST_DATABASE_URL is unset, so a run without a database still reports all
# green. This script makes the database run the default: it starts a loopback
# Postgres container (grimalkin-test-pg), migrates it, and runs every test against
# it. No database is a loud failure, not a quiet skip. A container that cannot
# serve the suites -- one holding the name but no published port -- is rebuilt
# rather than waited on.
#
#   TEST_DATABASE_URL=...  use that database instead of the container. A database
#                          you supply is used as given, so two runs sharing one
#                          can still read each other's rows; the container path
#                          gives every run a database of its own.
#   pnpm test:unit         the no-database subset, explicitly (scripts/test.sh --unit)
set -euo pipefail
cd "$(dirname "$0")/.."

# Node 22+ (type stripping). A shell whose default is older gets the newest
# installed nvm version rather than a cryptic "bad option".
node_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] || [ "$(node_major "$NODE_BIN")" -lt 22 ]; then
  NODE_BIN=""
  for n in $(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -V -r); do
    if [ "$(node_major "$n")" -ge 22 ]; then NODE_BIN="$n"; break; fi
  done
  [ -n "$NODE_BIN" ] || { echo "FAIL: Grimalkin needs Node 22 or newer (found $(node -v 2>/dev/null || echo none)). Install one with: nvm install 22" >&2; exit 1; }
  export PATH="$(dirname "$NODE_BIN"):$PATH"
fi

# The Claude Code guard is Python with no dependencies; its tests need no database.
command -v python3 >/dev/null || { echo "FAIL: the guard tests need python3" >&2; exit 1; }
python3 -m unittest discover -s claude-code-plugin/tests -q \
  || { echo "FAIL: claude-code-plugin tests" >&2; exit 1; }

if [ "${1:-}" = --unit ]; then
  echo "test:unit: database suites will be SKIPPED; run pnpm test for the full suite" >&2
  exec "$NODE_BIN" --test --experimental-strip-types test/*.test.ts
fi

CONTAINER=grimalkin-test-pg
PORT=55433

# The suites dial 127.0.0.1:$PORT, so that is what has to answer. `docker exec
# pg_isready` goes in over the container's own socket instead, and reports ready
# even when $PORT was never published -- the run then dies in `drizzle-kit
# migrate`, blaming the migration for a connection that was never possible.
# Prove the address the suites actually use.
reachable() {
  "$NODE_BIN" -e '
    const s = require("node:net").connect(Number(process.argv[1]), "127.0.0.1")
    s.setTimeout(2000)
    s.on("connect", () => { s.end(); process.exit(0) })
    s.on("error", () => process.exit(1))
    s.on("timeout", () => { s.destroy(); process.exit(1) })' "$PORT"
}

# Both ways of bringing the container up fail the same way when another process
# already holds $PORT. Docker prints its own reason first; this adds the fix.
port_advice() {
  echo "FAIL: could not start $CONTAINER on 127.0.0.1:$PORT. Free that port (see: lsof -nP -iTCP:$PORT -sTCP:LISTEN), or point TEST_DATABASE_URL at your own loopback test database." >&2
  exit 1
}

# Which host port the running container actually publishes for 5432, if any.
# Empty for a container that is stopped or was started with no publish.
published_port() {
  docker inspect "$CONTAINER" \
    --format '{{with index .NetworkSettings.Ports "5432/tcp"}}{{with index . 0}}{{.HostPort}}{{end}}{{end}}' 2>/dev/null
}

if [ -z "${TEST_DATABASE_URL:-}" ]; then
  command -v docker >/dev/null && docker info >/dev/null 2>&1 \
    || { echo "FAIL: the database suites need Docker running (or set TEST_DATABASE_URL to a local *test* database). For the no-database subset only: pnpm test:unit" >&2; exit 1; }
  state="$(docker ps -a --filter "name=^/${CONTAINER}\$" --format '{{.State}}')"
  if [ -n "$state" ] && [ "$state" != running ]; then
    docker start "$CONTAINER" >/dev/null || port_advice
  fi

  # Docker publishes nothing, silently, when a container is started while its
  # port is taken -- by an older container of this same database under a former
  # name, most often. Such a container can never serve the suites, so rebuild it
  # rather than hang: the test database is disposable and the migrations below
  # recreate it. -v takes its anonymous volume too, instead of orphaning it.
  if [ -n "$state" ] && [ "$(published_port)" != "$PORT" ]; then
    echo "note: $CONTAINER publishes no 127.0.0.1:$PORT; rebuilding it (the test database is disposable)" >&2
    docker rm -f -v "$CONTAINER" >/dev/null
    state=""
  fi

  if [ -z "$state" ]; then
    docker run -d --name "$CONTAINER" -e POSTGRES_PASSWORD=test -e POSTGRES_DB=grimalkin_test \
      -p "127.0.0.1:$PORT:5432" postgres:17 >/dev/null || port_advice
  fi

  ready=
  for _ in $(seq 1 60); do
    if docker exec "$CONTAINER" pg_isready -U postgres -d grimalkin_test >/dev/null 2>&1 && reachable; then
      ready=yes; break
    fi
    sleep 1
  done
  if [ "$ready" != yes ]; then
    if docker exec "$CONTAINER" pg_isready -U postgres -d grimalkin_test >/dev/null 2>&1; then
      echo "FAIL: $CONTAINER is up but nothing answers on 127.0.0.1:$PORT, so no suite can connect. Rebuild it: docker rm -f -v $CONTAINER" >&2
    else
      echo "FAIL: $CONTAINER did not become ready; see: docker logs $CONTAINER" >&2
    fi
    exit 1
  fi
  # A database of this run's own. Every suite shares whatever database it is
  # given, so two runs against one server read each other's rows: a similar-facts
  # assertion picked up an entity the other run had just written. One database
  # per run also means no suite can inherit rows from a previous run.
  #
  # Dropped on the way out. A run that is killed outright leaves one behind, so
  # first sweep any that nothing is connected to and whose stamp is over two
  # hours old -- never a newer one, which may belong to a run in progress.
  cutoff=$(( $(date +%s) - 7200 ))
  dbsql() { docker exec -i "$CONTAINER" psql -U postgres -d postgres -qAt "$@"; }
  dbsql -c "select datname from pg_database d where datname like 'grimalkin\_test\_run\_%'
              and not exists (select 1 from pg_stat_activity a where a.datname = d.datname)" \
    | while IFS= read -r stale; do
        stamp="${stale#grimalkin_test_run_}"; stamp="${stamp%%_*}"
        case "$stamp" in ''|*[!0-9]*) continue ;; esac
        if [ "$stamp" -lt "$cutoff" ]; then dbsql -c "drop database if exists \"$stale\"" >/dev/null; fi
      done
  RUN_DB="grimalkin_test_run_$(date +%s)_$$"
  dbsql -c "create database \"$RUN_DB\"" >/dev/null
  trap 'dbsql -c "drop database if exists \"$RUN_DB\" with (force)" >/dev/null 2>&1 || true' EXIT INT TERM
  export TEST_DATABASE_URL="postgres://postgres:test@127.0.0.1:$PORT/$RUN_DB"
fi

# Same guard the suites apply, checked before migrating: never touch anything
# but a loopback database with "test" in its name.
"$NODE_BIN" -e '
  const u = new URL(process.env.TEST_DATABASE_URL)
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || !u.pathname.includes("test")) {
    console.error(`FAIL: TEST_DATABASE_URL must be a loopback database with "test" in its name (got ${u.hostname}${u.pathname})`)
    process.exit(1)
  }'

# drizzle-kit prefers DATABASE_PUBLIC_URL, which in a .env or shell points at
# production. Strip it so the migration can only reach the test database.
env -u DATABASE_PUBLIC_URL DATABASE_URL="$TEST_DATABASE_URL" ./node_modules/.bin/drizzle-kit migrate >/dev/null \
  || { echo "FAIL: migrating the test database failed; rerun: DATABASE_URL=\$TEST_DATABASE_URL drizzle-kit migrate" >&2; exit 1; }

# Not exec: that would replace this shell, and the trap above -- the only thing
# that drops this run's database -- would never run.
"$NODE_BIN" --test --experimental-strip-types test/*.test.ts
