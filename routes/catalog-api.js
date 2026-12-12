// Public data API for external apps: /api/v1/*  (API key required)  +  key admin: /api/catalog-admin/keys (admin login)
const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const pool = require('../db/pg-client');   // sst_db: holds catalog_api_keys
const dw = require('../db/dw-client');     // dw_main: read-only
const { core } = require('./catalog');
const { SCHEMA, MAX_ROWS, getMeta, getCount, dateColumn, qi, sourceOf, DESC, csvCell, validDate, audit } = core;

const hash = (k) => crypto.createHash('sha256').update(k).digest('hex');
const MAX_LIMIT = 1000;

// ---------- key admin (mounted behind adminAuth in server.js) ----------
const admin = express.Router();
admin.get('/keys', async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT id, key_prefix, label, created_at, expires_at, revoked_at, last_used_at, use_count
                                             FROM catalog_api_keys ORDER BY id DESC`);
        res.json({ keys: rows });
    } catch (e) { console.error('keys list:', e.message); res.status(500).json({ error: 'โหลดรายการ key ไม่สำเร็จ' }); }
});
admin.post('/keys', async (req, res) => {
    const label = String((req.body && req.body.label) || '').trim().slice(0, 100);
    if (!label) return res.status(400).json({ error: 'กรุณาระบุชื่อแอป/ผู้ใช้งาน' });
    const days = parseInt(req.body.expiresInDays);
    const key = 'sst_' + crypto.randomBytes(24).toString('hex');
    try {
        await pool.query(
            `INSERT INTO catalog_api_keys (key_hash, key_prefix, label, expires_at)
             VALUES ($1, $2, $3, CASE WHEN $4::int > 0 THEN NOW() + ($4::int * INTERVAL '1 day') END)`,
            [hash(key), key.slice(0, 8), label, Number.isFinite(days) ? days : null]);
        audit(req, { event: 'key_created', label });
        res.json({ key, note: 'เก็บ key นี้ไว้ทันที ระบบจะไม่แสดงอีก' });
    } catch (e) { console.error('key create:', e.message); res.status(500).json({ error: 'สร้าง key ไม่สำเร็จ' }); }
});
admin.delete('/keys/:id', async (req, res) => {
    try {
        const r = await pool.query('UPDATE catalog_api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [parseInt(req.params.id) || 0]);
        keyCache.clear();
        audit(req, { event: 'key_revoked', id: req.params.id });
        res.json({ revoked: r.rowCount });
    } catch (e) { res.status(500).json({ error: 'ยกเลิก key ไม่สำเร็จ' }); }
});

// ---------- API key auth ----------
const keyCache = new Map(); // hash -> { row, at }
async function lookup(h) {
    const c = keyCache.get(h);
    if (c && Date.now() - c.at < 60 * 1000) return c.row;
    const { rows } = await pool.query(
        `SELECT id, label FROM catalog_api_keys WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`, [h]);
    const row = rows[0] || null;
    keyCache.set(h, { row, at: Date.now() });
    return row;
}
function extractKey(req) {
    const a = req.get('authorization') || '';
    const m = /^Bearer\s+(\S+)$/i.exec(a);
    return m ? m[1] : (req.get('x-api-key') || '');
}
async function apiKeyAuth(req, res, next) {
    const key = extractKey(req);
    if (!/^sst_[a-f0-9]{48}$/.test(key)) return res.status(401).json({ error: 'missing or invalid API key' });
    try {
        const h = hash(key), row = await lookup(h);
        if (!row) return res.status(401).json({ error: 'missing or invalid API key' });
        req.apiKey = { id: row.id, label: row.label, hash: h };
        req.auth = { user: 'key:' + row.label };
        pool.query('UPDATE catalog_api_keys SET last_used_at = NOW(), use_count = use_count + 1 WHERE id = $1', [row.id]).catch(() => {});
        next();
    } catch (e) { console.error('api auth:', e.message); res.status(500).json({ error: 'auth unavailable' }); }
}
const limiter = rateLimit({
    windowMs: 60 * 1000, max: 60,
    keyGenerator: (req) => (req.apiKey && req.apiKey.hash) || 'anon',
    validate: false, standardHeaders: true, legacyHeaders: false,
    message: { error: 'rate limit exceeded (60 requests/minute per key)' }
});

// ---------- v1 ----------
const v1 = express.Router();
v1.get('/openapi.json', async (req, res) => {
    const base = `${req.get('x-forwarded-proto') || req.protocol}://${req.get('host')}/api/v1`;
    res.json({
        openapi: '3.0.3',
        info: { title: 'SST Data Catalog API', version: '1.0.0', description: 'Read-only access to cleaned data-warehouse tables. Personal/contact/GPS columns are not exposed.' },
        servers: [{ url: base }],
        components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } },
        security: [{ bearer: [] }, { apiKey: [] }],
        paths: {
            '/tables': { get: { summary: 'List available tables', responses: { 200: { description: 'OK' } } } },
            '/tables/{name}': { get: { summary: 'Rows of a table (JSON or CSV)', parameters: [
                { name: 'name', in: 'path', required: true, schema: { type: 'string' } },
                { name: 'limit', in: 'query', schema: { type: 'integer', default: 100, maximum: MAX_LIMIT } },
                { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
                { name: 'from', in: 'query', schema: { type: 'string', format: 'date' }, description: 'filter on the table date column' },
                { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
                { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'csv'], default: 'json' }, description: 'csv returns up to ' + MAX_ROWS + ' rows and ignores limit/offset' }
            ], responses: { 200: { description: 'OK' }, 401: { description: 'bad key' }, 404: { description: 'unknown table' } } } },
            '/tables/{name}/columns': { get: { summary: 'Columns of a table', parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'OK' } } } }
        }
    });
});

v1.use(apiKeyAuth, limiter);

v1.get('/tables', async (req, res) => {
    try {
        const m = await getMeta();
        const tables = await Promise.all(Object.keys(m).sort().map(async (name) => ({
            name, source: sourceOf(name), description: DESC[name] || '', columns: m[name].length, rows: await getCount(name), date_column: dateColumn(m[name])
        })));
        res.json({ tables });
    } catch (e) { console.error('v1 tables:', e.message); res.status(500).json({ error: 'warehouse unavailable' }); }
});

v1.get('/tables/:name/columns', async (req, res) => {
    try {
        const cols = (await getMeta())[req.params.name];
        if (!cols) return res.status(404).json({ error: 'unknown table' });
        res.json({ table: req.params.name, columns: cols });
    } catch (e) { res.status(500).json({ error: 'warehouse unavailable' }); }
});

v1.get('/tables/:name', async (req, res) => {
    const name = req.params.name;
    let client;
    try {
        const cols = (await getMeta())[name];
        if (!cols) return res.status(404).json({ error: 'unknown table' });
        const dc = dateColumn(cols), { from, to } = req.query;
        const params = [], where = [];
        if ((from && !validDate(from)) || (to && !validDate(to))) return res.status(400).json({ error: 'from/to must be YYYY-MM-DD' });
        if ((from || to) && !dc) return res.status(400).json({ error: 'table has no date column' });
        if (from) { params.push(from); where.push(`${qi(dc)} >= $${params.length}::date`); }
        if (to)   { params.push(to);   where.push(`${qi(dc)} < ($${params.length}::date + 1)`); }
        const base = `SELECT * FROM ${qi(SCHEMA)}.${qi(name)}` + (where.length ? ' WHERE ' + where.join(' AND ') : '');

        if (req.query.format === 'csv') {
            client = await dw.connect();
            await client.query('BEGIN READ ONLY');
            await client.query(`DECLARE dl NO SCROLL CURSOR FOR ${base}`, params);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.write('\uFEFF' + cols.map(c => csvCell(c.name)).join(',') + '\r\n');
            let total = 0, aborted = false;
            res.on('close', () => { aborted = true; });
            while (!aborted && total < MAX_ROWS) {
                const r = await client.query('FETCH 5000 FROM dl');
                if (!r.rows.length) break;
                let chunk = '';
                for (const row of r.rows) { if (total >= MAX_ROWS) break; chunk += cols.map(c => csvCell(row[c.name])).join(',') + '\r\n'; total++; }
                if (!res.write(chunk)) await new Promise(ok => res.once('drain', ok));
            }
            audit(req, { via: 'api', table: name, format: 'csv', from: from || null, to: to || null, rows: total, aborted });
            return res.end();
        }

        const limit = Math.min(Math.max(parseInt(req.query.limit) || 100, 1), MAX_LIMIT);
        const offset = Math.max(parseInt(req.query.offset) || 0, 0);
        params.push(limit, offset);
        const { rows } = await dw.query(`${base} ORDER BY 1 LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
        audit(req, { via: 'api', table: name, format: 'json', from: from || null, to: to || null, rows: rows.length, offset });
        res.json({ table: name, limit, offset, count: rows.length, next_offset: rows.length === limit ? offset + limit : null, data: rows });
    } catch (e) {
        console.error('v1 table:', e.message);
        audit(req, { via: 'api', table: name, error: e.message });
        if (!res.headersSent) res.status(500).json({ error: 'query failed' }); else res.end();
    } finally {
        if (client) { try { await client.query('ROLLBACK'); } catch {} client.release(); }
    }
});

module.exports = { v1, admin };
