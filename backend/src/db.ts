import pg from "pg";

// DATABASE_URL can be any Postgres the connecting role may create a schema in —
// including the shared cluster Postgres. The plugin owns an `inventory` schema
// and schema-qualifies every query, so it never touches 5stack's tables and
// needs no separate database.
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // A Postgres that does not answer fails the request in 10 s instead of
  // holding it (and its connection slot) until the client gives up.
  connectionTimeoutMillis: 10_000,
});

// An IDLE client whose connection drops (a Postgres restart, a failover)
// emits `error` on the pool. With no listener Node treats that as an
// uncaught exception and the process exits — taking any extraction it is
// running with it, since that child is not detached. The pool discards the
// client by itself; this only has to keep the process up.
pool.on("error", (e) => {
  console.error(`[db] idle client error: ${e.message}`);
});
