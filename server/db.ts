import { PGlite } from "@electric-sql/pglite";
import type { DateTime } from "luxon";
import pg from "pg";
import type { Config } from "./config";
import { slotsForDay } from "./schedule";

/** The small slice of Postgres the app uses, so it runs on real Postgres or embedded PGlite. */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(work: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export const SCHEMA = `
create table if not exists technicians (
  id serial primary key,
  name text not null,
  skills text[] not null
);
create table if not exists customers (
  id serial primary key,
  name text not null,
  phone text not null unique,
  address text,
  zip text,
  created_at timestamptz not null default now()
);
create table if not exists jobs (
  id serial primary key,
  customer_id int not null references customers(id),
  technician_id int not null references technicians(id),
  service_code text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  price_min int not null,
  price_max int not null,
  notes text,
  conversation_id text,
  created_at timestamptz not null default now()
);
create table if not exists escalations (
  id serial primary key,
  conversation_id text,
  reason text not null,
  urgency text not null check (urgency in ('normal', 'urgent')),
  created_at timestamptz not null default now()
);
create table if not exists tool_calls (
  id serial primary key,
  conversation_id text,
  tool text not null,
  input jsonb not null,
  result jsonb not null,
  ok boolean not null,
  ms int not null,
  created_at timestamptz not null default now()
);
`;

function wrapPglite(lite: PGlite | Parameters<Parameters<PGlite["transaction"]>[0]>[0]): Db {
  return {
    query: async (sql, params) => ({ rows: (await lite.query(sql, params)).rows as never[] }),
    transaction: (work) =>
      "transaction" in lite
        ? (lite as PGlite).transaction((tx) => work(wrapPglite(tx)))
        : work(wrapPglite(lite)),
    close: async () => {
      if ("close" in lite) await (lite as PGlite).close();
    },
  };
}

function wrapPool(pool: pg.Pool): Db {
  const clientDb = (client: pg.PoolClient): Db => ({
    query: async (sql, params) => ({ rows: (await client.query(sql, params)).rows }),
    transaction: (work) => work(clientDb(client)),
    close: async () => undefined,
  });
  return {
    query: async (sql, params) => ({ rows: (await pool.query(sql, params)).rows }),
    transaction: async (work) => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const result = await work(clientDb(client));
        await client.query("commit");
        return result;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Real Postgres when DATABASE_URL is set; otherwise an in-memory embedded Postgres (PGlite). */
export async function openDb(url = process.env.DATABASE_URL): Promise<Db> {
  const db = url ? wrapPool(new pg.Pool({ connectionString: url })) : wrapPglite(await PGlite.create());
  for (const statement of SCHEMA.split(";").map((part) => part.trim()).filter(Boolean)) {
    await db.query(statement);
  }
  return db;
}

export const SAMPLE_CUSTOMER = { name: "Sam Lee", phone: "5550123", address: "22 Maple Ave", zip: "01201" };

/** Empty every table and load the business's technicians plus one existing booking. */
export async function resetData(db: Db, config: Config, now: DateTime): Promise<void> {
  await db.query("truncate tool_calls, escalations, jobs, customers, technicians restart identity cascade");
  for (const tech of config.technicians) {
    await db.query("insert into technicians (name, skills) values ($1, $2)", [tech.name, tech.skills]);
  }
  const customer = await db.query<{ id: number }>(
    "insert into customers (name, phone, address, zip) values ($1, $2, $3, $4) returning id",
    [SAMPLE_CUSTOMER.name, SAMPLE_CUSTOMER.phone, SAMPLE_CUSTOMER.address, SAMPLE_CUSTOMER.zip],
  );
  // The sample customer's furnace visit: the first open slot two or more days from now.
  const furnace = config.services.find((s) => s.code === "furnace-repair") ?? config.services[0];
  let day = now.setZone(config.business.timezone).plus({ days: 2 }).startOf("day");
  let slot = slotsForDay(config, day, furnace.minutes)[0];
  while (!slot) {
    day = day.plus({ days: 1 });
    slot = slotsForDay(config, day, furnace.minutes)[0];
  }
  const tech = config.technicians.findIndex((t) => t.skills.includes(furnace.skill)) + 1;
  await db.query(
    `insert into jobs (customer_id, technician_id, service_code, starts_at, ends_at, price_min, price_max)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      customer.rows[0].id,
      tech,
      furnace.code,
      slot.toISO(),
      slot.plus({ minutes: furnace.minutes }).toISO(),
      furnace.priceMin,
      furnace.priceMax,
    ],
  );
}
