import { Pool } from 'pg';

export const db = new Pool({
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres',
  password: process.env.PGPASSWORD ?? 'postgres',
  database: process.env.PGDATABASE ?? 'matching',
});

// pg removes failed idle clients from the pool and emits their errors here.
db.on('error', error => console.error('Idle PostgreSQL connection failed', error.message));
