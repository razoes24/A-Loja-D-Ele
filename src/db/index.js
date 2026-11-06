'use strict';
// Base de dados via libSQL (formato SQLite). Funciona com um ficheiro local (desenvolvimento,
// `npm start`) e com o Turso na nuvem (Netlify). O SQL é o mesmo nos dois casos.
//
// API (assíncrona):
//   await db.get(sql, ...args)   -> primeira linha ou undefined
//   await db.all(sql, ...args)   -> array de linhas
//   await db.run(sql, ...args)   -> { changes, lastInsertRowid }
//   await db.tx(async (t) => …)  -> transação de escrita (BEGIN IMMEDIATE); `t` tem a mesma API
const fs = require('node:fs');
const path = require('node:path');

const { SCHEMA_SQL, SCHEMA_VERSION } = require('./schema');

const DEFAULT_SETTINGS = {
  min_notice_minutes: '60',
  max_advance_days: '60',
  slot_step_minutes: '30',
  buffer_minutes: '0', // intervalo mínimo entre clientes (o barbeiro trabalha seguido)
  client_change_hours: '2', // o cliente pode cancelar/remarcar pelo link até X horas antes
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isBusy = (e) => /SQLITE_BUSY|database is locked/i.test(`${e && (e.code || '')} ${e && e.message}`);

function toArgs(args) {
  return args.map((a) => (a === undefined ? null : a));
}

function toRow(row, columns) {
  if (!row) return undefined;
  const o = {};
  columns.forEach((c, i) => { o[c] = row[i]; });
  return o;
}

class Db {
  constructor(executor, { client = executor, inTx = false } = {}) {
    this.x = executor;
    this.client = client;
    this.inTx = inTx;
    this.chain = Promise.resolve(); // dentro de uma transação, os comandos correm em fila
  }

  async exec(sql, args) {
    if (this.inTx) {
      const p = this.chain.then(() => this.x.execute({ sql, args: toArgs(args) }));
      this.chain = p.catch(() => {});
      return p;
    }
    // Fora de transações, uma escrita pode encontrar a BD ocupada por outro processo: tentar de novo.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.x.execute({ sql, args: toArgs(args) });
      } catch (e) {
        if (this.inTx || !isBusy(e) || attempt >= 100) throw e;
        await sleep(20 + Math.random() * 30);
      }
    }
  }

  async get(sql, ...args) {
    const r = await this.exec(sql, args);
    return toRow(r.rows[0], r.columns);
  }

  async all(sql, ...args) {
    const r = await this.exec(sql, args);
    return r.rows.map((row) => toRow(row, r.columns));
  }

  async run(sql, ...args) {
    const r = await this.exec(sql, args);
    return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid == null ? null : Number(r.lastInsertRowid) };
  }

  async script(sql) {
    return this.client.executeMultiple(sql);
  }

  /**
   * Transação de escrita. Bloqueia outras escritas até terminar (equivale a BEGIN IMMEDIATE),
   * por isso o que se verifica dentro dela continua válido no momento do INSERT.
   * Se outra transação estiver a decorrer, espera e tenta de novo (até ~10 s).
   */
  async tx(fn) {
    if (this.inTx) return fn(this);
    for (let attempt = 0; ; attempt++) {
      let t;
      try {
        t = await this.client.transaction('write');
      } catch (e) {
        if (isBusy(e) && attempt < 300) { await sleep(10 + Math.random() * 40); continue; }
        throw e;
      }
      try {
        const result = await fn(new Db(t, { client: this.client, inTx: true }));
        await t.commit();
        return result;
      } catch (e) {
        try { await t.rollback(); } catch { /* já terminada */ }
        if (isBusy(e) && attempt < 300) { await sleep(10 + Math.random() * 40); continue; }
        throw e;
      } finally {
        t.close();
      }
    }
  }

  close() {
    this.client.close();
  }
}

function isRemote(url) {
  return /^(libsql|https?|wss?):\/\//.test(url);
}

/** Abre a BD: `url` é um ficheiro local (caminho ou file:…) ou um endereço do Turso (libsql://…). */
async function openDb(url, { authToken } = {}) {
  let client;
  if (isRemote(url)) {
    // Cliente só HTTP: não precisa de módulos nativos (adequado às funções do Netlify)
    const { createClient } = require('@libsql/client/web');
    client = createClient({ url, authToken });
  } else {
    const file = url.replace(/^file:/, '');
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const { createClient } = require('@libsql/client');
    client = createClient({ url: `file:${path.resolve(file).split(path.sep).join('/')}` });
    await client.execute('PRAGMA journal_mode = WAL');
  }
  const db = new Db(client);
  await migrate(db);
  return db;
}

/** Cria/atualiza as tabelas (pode correr sempre: só acrescenta o que falta). */
async function migrate(db) {
  // Já está na versão atual? Então não há nada a fazer (arranque mais rápido nas funções do Netlify).
  try {
    const v = await db.get("SELECT value FROM settings WHERE key = 'schema_version'");
    if (v && Number(v.value) >= SCHEMA_VERSION) return;
  } catch { /* BD nova: a tabela settings ainda não existe */ }
  await db.script(SCHEMA_SQL);
  const cols = new Set((await db.all('PRAGMA table_info(bookings)')).map((c) => c.name));
  if (!cols.has('review_request')) await db.run('ALTER TABLE bookings ADD COLUMN review_request TEXT');
  if (!cols.has('review_request_at')) await db.run('ALTER TABLE bookings ADD COLUMN review_request_at TEXT');
  if (!cols.has('public_token')) {
    await db.run('ALTER TABLE bookings ADD COLUMN public_token TEXT');
    await db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_public_token ON bookings (public_token)');
  }
  // Lembretes por email e edição de marcações
  for (const [c, def] of [['reminder_sent', 'INTEGER NOT NULL DEFAULT 0'], ['reminder_attempts', 'INTEGER NOT NULL DEFAULT 0'], ['reminder_sent_at', 'TEXT'], ['updated_at', 'TEXT']]) {
    if (!cols.has(c)) await db.run(`ALTER TABLE bookings ADD COLUMN ${c} ${def}`);
  }
  // Vários serviços numa marcação, faltas e link do cliente para cancelar/remarcar
  for (const [c, def] of [['services_json', 'TEXT'], ['no_show', 'INTEGER NOT NULL DEFAULT 0'], ['no_show_at', 'TEXT'], ['manage_token', 'TEXT']]) {
    if (!cols.has(c)) await db.run(`ALTER TABLE bookings ADD COLUMN ${c} ${def}`);
  }
  await db.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_manage_token ON bookings (manage_token)');
  // Marcações futuras já existentes também ganham o link (os emails de lembrete passam a levá-lo)
  await db.run("UPDATE bookings SET manage_token = lower(hex(randomblob(24))) WHERE manage_token IS NULL AND status = 'confirmed' AND start_at > ?", new Date().toISOString());
  // Loja de produtos (reservar e pagar na loja). A foto fica na própria BD (as funções do Netlify não guardam ficheiros).
  await db.script(`
    CREATE TABLE IF NOT EXISTS products (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      name                  TEXT    NOT NULL,
      description           TEXT,
      price_cents           INTEGER NOT NULL CHECK (price_cents > 0),
      original_price_cents  INTEGER,
      active                INTEGER NOT NULL DEFAULT 1,
      sort_order            INTEGER NOT NULL DEFAULT 0,
      photo_type            TEXT,
      photo_data            TEXT,
      photo_version         INTEGER,
      created_at            TEXT    NOT NULL,
      updated_at            TEXT
    );
    CREATE TABLE IF NOT EXISTS product_orders (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_name   TEXT    NOT NULL,
      customer_phone  TEXT    NOT NULL,
      customer_email  TEXT,
      items_json      TEXT    NOT NULL,
      total_cents     INTEGER NOT NULL,
      status          TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
      created_at      TEXT    NOT NULL,
      updated_at      TEXT,
      created_ip      TEXT,
      ready_at        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_product_orders_status ON product_orders (status, created_at);
  `);
  // Fotos da página inicial trocadas pelo barbeiro, avaliações escolhidas por ele e várias fotos por produto (até 6)
  await db.script(`
    CREATE TABLE IF NOT EXISTS site_photos (
      slot     TEXT PRIMARY KEY,
      type     TEXT NOT NULL,
      data     TEXT NOT NULL,
      version  INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reviews (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      author      TEXT    NOT NULL,
      rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      text        TEXT    NOT NULL,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS product_photos (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      product_id  INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      sort_order  INTEGER NOT NULL DEFAULT 0,
      type        TEXT    NOT NULL,
      data        TEXT    NOT NULL,
      version     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_product_photos ON product_photos (product_id, sort_order);
  `);
  // A foto única que os produtos tinham passa a ser a primeira da galeria
  await db.run(`INSERT INTO product_photos (product_id, sort_order, type, data, version)
    SELECT id, 0, photo_type, photo_data, COALESCE(photo_version, 1) FROM products
    WHERE photo_data IS NOT NULL AND NOT EXISTS (SELECT 1 FROM product_photos pp WHERE pp.product_id = products.id)`);
  await db.run('UPDATE products SET photo_type = NULL, photo_data = NULL WHERE photo_data IS NOT NULL');
  // Stock dos produtos: NULL = sem controlo de stock (sem limite)
  const productCols = new Set((await db.all('PRAGMA table_info(products)')).map((c) => c.name));
  if (!productCols.has('stock')) await db.run('ALTER TABLE products ADD COLUMN stock INTEGER');
  // "Está pronto a levantar": a reserva continua por levantar (pending) mas com a data do aviso
  const orderCols = new Set((await db.all('PRAGMA table_info(product_orders)')).map((c) => c.name));
  if (!orderCols.has('ready_at')) await db.run('ALTER TABLE product_orders ADD COLUMN ready_at TEXT');
  const svcCols = new Set((await db.all('PRAGMA table_info(services)')).map((c) => c.name));
  if (!svcCols.has('deleted')) await db.run('ALTER TABLE services ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', k, v);
  }
  await db.run("INSERT INTO settings (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(SCHEMA_VERSION));
}

module.exports = { openDb, migrate, Db, DEFAULT_SETTINGS };
