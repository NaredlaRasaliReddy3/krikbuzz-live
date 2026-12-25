import pg from "pg";

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'fan',
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS matches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      team_a TEXT NOT NULL,
      team_b TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'live',
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balls (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      seq INT NOT NULL,
      innings INT NOT NULL,
      batting_team TEXT NOT NULL,
      over INT NOT NULL,
      ball INT NOT NULL,
      batter TEXT NOT NULL,
      bowler TEXT NOT NULL,
      runs INT NOT NULL,
      batter_runs INT NOT NULL,
      extra TEXT,
      legal BOOLEAN NOT NULL,
      is_wicket BOOLEAN NOT NULL DEFAULT false,
      wicket_type TEXT,
      commentary TEXT,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (match_id, seq)
    )
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS balls_match_innings_over
    ON balls (match_id, innings, over)
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS predictions (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id INT NOT NULL REFERENCES users(id),
      innings INT NOT NULL,
      over INT NOT NULL,
      bucket TEXT NOT NULL,
      scored BOOLEAN NOT NULL DEFAULT false,
      actual_runs INT,
      points INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (match_id, user_id, innings, over)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      match_id TEXT NOT NULL REFERENCES matches(id),
      user_id INT NOT NULL REFERENCES users(id),
      text TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pool.query(`
    INSERT INTO matches (id, name, team_a, team_b, status)
    VALUES ('demo', 'Hyderabad Hawks vs Delhi Dragons', 'Hyderabad Hawks', 'Delhi Dragons', 'live')
    ON CONFLICT (id) DO NOTHING
  `);
}