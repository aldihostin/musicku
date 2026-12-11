import "dotenv/config";
import session from "express-session";
import pg from "pg";
import connectPgSimple from "connect-pg-simple";

const { Pool } = pg;
const PgSession = connectPgSimple(session);

const connectionString = process.env.DATABASE_URL;

export const pool = connectionString
  ? new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: 10
    })
  : new Pool({
      host: process.env.SUPABASE_DB_HOST || process.env.DB_HOST,
      port: Number(process.env.SUPABASE_DB_PORT || process.env.DB_PORT) || 5432,
      database: process.env.SUPABASE_DB_NAME || process.env.DB_DATABASE || "postgres",
      user: process.env.SUPABASE_DB_USER || process.env.DB_USER || "postgres",
      password: process.env.SUPABASE_DB_PASSWORD || process.env.DB_PASSWORD,
      ssl: { rejectUnauthorized: false },
      max: 10
    });

export async function dbQuery(text, params = []) {
  return pool.query(text, params);
}

const sessionStore = new PgSession({
  pool,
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