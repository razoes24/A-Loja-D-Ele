'use strict';
// Armazenamento dos limites de pedidos (express-rate-limit) na base de dados, partilhado por todas
// as instâncias do servidor. Necessário no Netlify, onde cada função tem a sua própria memória:
// com o armazenamento em memória, um atacante podia contornar o limite de tentativas de login.

class DbRateLimitStore {
  constructor(db, prefix) {
    this.db = db;
    this.prefix = `${prefix}:`;
    this.localKeys = false;
  }

  init(options) {
    this.windowMs = options.windowMs;
  }

  async increment(key) {
    const k = this.prefix + key;
    const now = Date.now();
    const reset = now + this.windowMs;
    // Uma só instrução atómica: começa uma janela nova se a anterior já expirou
    const row = await this.db.get(
      `INSERT INTO rate_limits (key, hits, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(key) DO UPDATE SET
         hits = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.hits + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN excluded.reset_at ELSE rate_limits.reset_at END
       RETURNING hits, reset_at`,
      k, reset, now, now
    );
    return { totalHits: row.hits, resetTime: new Date(row.reset_at) };
  }

  async decrement(key) {
    await this.db.run('UPDATE rate_limits SET hits = MAX(hits - 1, 0) WHERE key = ?', this.prefix + key);
  }

  async resetKey(key) {
    await this.db.run('DELETE FROM rate_limits WHERE key = ?', this.prefix + key);
  }
}

module.exports = { DbRateLimitStore };
