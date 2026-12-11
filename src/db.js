import "dotenv/config";
import postgres from "postgres";
import session from "express-session";
import pg from "pg";
import connectPgSimple from "connect-pg-simple";

const { Pool } = pg;
const PgSession = connectPgSimple(session);

const connectionString = process.env.DATABASE_URL;

// Client utama memakai library `postgres`
export const sql = postgres(connectionString, {
  ssl: "require",
  max: 10
});

// Pool `pg` khusus untuk connect-pg-simple session store
const pgPool = new Pool({
  connectionString,
  ssl: { rejectUnauthorized: false },
  max: 5
});

// Helper query yang mengembalikan { rows, rowCount } agar kompatibel dengan music-user.js & kelola-music.js
export async function dbQuery(text, params = []) {
  // Mengubah placeholder $1, $2, ... ke format tagged template `postgres`
  let paramIndex = 0;
  const parts = text.split(/\$\d+/g);
  const values = [];

  for (let i = 0; i < parts.length - 1; i++) {
    const match = text.slice(text.indexOf(parts[i]) + parts[i].length).match(/^\$(\d+)/);
    if (match) {
      const idx = Number.parseInt(match[1], 10) - 1;
      values.push(params[idx]);
    } else {
      values.push(params[paramIndex++]);
    }
  }

  const rows = await sql.unsafe(text, params);
  return {
    rows,
    rowCount: rows.count ?? rows.length
  };
}

const sessionStore = new PgSession({
  pool: pgPool,
  tableName: "session",
  createTableIfMissing: true
});

export const sessionConfig = session({
  store: sessionStore,
  name: process.env.SESSIONS_COOKIENAME || "connect.sid",
  secret: process.env.SESSIONS_SECRET || "my-super-secret-key-12345",
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 30 * 24 * 60 * 60 * 1000,
    secure: process.env.NODE_ENV === "production",
    httpOnly: true,
    sameSite: "lax"
  }
});
