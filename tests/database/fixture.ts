import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { beforeAll, afterAll, beforeEach } from 'vitest';

export const database = 'matcher_test_' + randomUUID().replaceAll('-', '');
export const connection = {
  host: process.env.PGHOST ?? 'localhost', port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'postgres', password: process.env.PGPASSWORD ?? 'postgres',
};
export const admin = new Client({ ...connection, database: 'postgres' });
export const fixture = new Client({ ...connection, database });
export const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
export const run = (tz = 'UTC', siren = '900997767') => promisify(execFile)('npm', ['start','--',siren], {
  env: { ...process.env, PGDATABASE: database, TZ: tz, PGOPTIONS: '-c timezone=' + tz, PGAPPNAME: database },
  timeout: 10000,
});

beforeAll(async () => {
  await admin.connect();
  await admin.query('create database ' + database);
  await fixture.connect();
  for (const file of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    await fixture.query(readFileSync('migrations/' + file, 'utf8'));
  }
  await fixture.query(`create table writes (invoice uuid);
    create function audit_link() returns trigger language plpgsql as $$
    begin insert into writes values (new.matched_invoice_id); return new; end $$;
    create trigger audit after update of matched_invoice_id on transaction
    for each row execute function audit_link()`);
});
afterAll(async () => {
  await fixture.end();
  await admin.query('drop database if exists ' + database);
  await admin.end();
});
beforeEach(async () => {
  await fixture.query('truncate invoice_suggestion, match_link, match_run, writes, transaction, account, company, buying_invoice');
  await fixture.query("insert into company values ($1,'900997767','Company')",[id(1)]);
  await fixture.query('insert into account values ($1,$2,null)',[id(2),id(1)]);
});
export async function bill(n: number, amount: number, number: string | null = 'A-' + n, supplier: string | null = 'SFR', due = '2026-01-15') {
  await fixture.query("insert into buying_invoice values ($1,$2,$3,$4,$5,0,$6,'ToPay',null)",
    [id(n),id(1),supplier,number,amount,due]);
}
export async function payment(n: number, amount: number, label: string | null = 'SFR', reference: string | null = null, manual: number | null = null) {
  await fixture.query("insert into transaction values ($1,$2,$3,$4,$5,$6,'Booked','2026-01-15',$7,null)",
    [id(n),id(2),'BNK-'+n,amount,label,reference,manual && id(manual)]);
}
export async function links() {
  return (await fixture.query('select matched_invoice_id from transaction order by id')).rows.map(r => r.matched_invoice_id);
}
export async function writeCount() {
  return (await fixture.query('select count(*)::int as n from writes')).rows[0].n;
}
