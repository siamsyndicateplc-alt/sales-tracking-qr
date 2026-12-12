// External data API (/api/v1/*, API key) + key admin (/api/catalog-admin/*, admin login)
// Two tiers: "standard" keys read schema catalog (sensitive columns removed);
// "restricted" keys are issued per person/purpose and may also read selected tables of schema catalog_restricted (full columns).
const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const pool = require('../db/pg-client');   // sst_db: holds catalog_api_keys
const catalog = require('./catalog');
const std = catalog.core;
const rst = catalog.restricted.core;
const { MAX_ROWS, qi, sourceOf, DESC, csvCell, validDate, audit, dateColumn } = std;

const hash = (k) => crypto.createHash('sha256').update(k).digest('hex');
const MAX_LIMIT = 1000;
const KEY_RE = /^sst_[a-f0-9]{48}$/;

// ---------- key lookup ----------
const keyCache = new Map(); // hash -> { row, at }
async function lookup(h) {
    const c = keyCache.get(h);
    if (c && Date.now() - c.at < 60 * 1000) return c.row;
    const { rows } = await pool.query(
        `SELECT id, label, scope, restricted_tables FROM catalog_api_keys
          WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())`, [h]);
    const row = rows[0] || null;
    keyCache.set(h, { row, at: Date.now() });
    return row;
}
async function authKey(key) {
    if (!KEY_RE.test(key || '')) return null;
    const h = hash(key), row = await lookup(h);
    if (!row) return null;
    pool.query('UPDATE catalog_api_keys SET last_used_at = NOW(), use_count = use_count + 1 WHERE id = $1', [row.id]).catch(() => {});
    return { id: row.id, label: row.label, scope: row.scope || 'standard', tables: row.restricted_tables || [], hash: h };
}
function extractKey(req) {
    const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
    return m ? m[1] : (req.get('x-api-key') || '');
}
async function apiKeyAuth(req, res, next) {
    try {
        const k = await authKey(extractKey(req));
        if (!k) return res.status(401).json({ error: 'missing or invalid API key' });
        req.apiKey = k; req.auth = { user: 'key:' + k.label };
        next();
    } catch (e) { console.error('api auth:', e.message); res.status(500).json({ error: 'auth unavailable' }); }
}
function requireRestricted(req, res, next) {
    if (req.apiKey.scope !== 'restricted') return res.status(403).json({ error: 'this key has no restricted access' });
    req.allowedTables = req.apiKey.tables;
    next();
}
// Web login for the restricted tier: HTTP Basic, the password is a restricted API key (username = any name, for the log)
async function restrictedWebAuth(req, res, next) {
    const deny = () => { res.set('WWW-Authenticate', 'Basic realm="SST Restricted data (use your restricted key as password)"'); res.status(401).json({ error: 'restricted key required' }); };
    const m = /^Basic\s+(.+)$/i.exec(req.get('authorization') || '');
    if (!m) return deny();
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const key = decoded.slice(decoded.indexOf(':') + 1), user = decoded.slice(0, Math.max(decoded.indexOf(':'), 0));
    try {
        const k = await authKey(key);
        if (!k || k.scope !== 'restricted') return deny();
        req.apiKey = k; req.allowedTables = k.tables; req.auth = { user: `key:${k.label}/${user}`.slice(0, 120) };
        next();
    } catch (e) { res.status(500).json({ error: 'auth unavailable' }); }
}
const limiter = rateLimit({
    windowMs: 60 * 1000, max: 60,
    keyGenerator: (req) => (req.apiKey && req.apiKey.hash) || 'anon',
    validate: false, standardHeaders: true, legacyHeaders: false,
    message: { error: 'rate limit exceeded (60 requests/minute per key)' }
});

// ---------- key admin (mounted behind adminAuth) ----------
const admin = express.Router();
admin.get('/restricted-tables', async (req, res) => {
    try { res.json({ tables: Object.keys(await rst.getMeta()).sort() }); }
    catch (e) { res.status(500).json({ error: 'โหลดรายการตาราง restricted ไม่สำเร็จ' }); }
});
admin.get('/keys', async (req, res) => {
    try {
        const { rows } = await pool.query(`SELECT id, key_prefix, label, scope, restricted_tables, purpose, approved_by, created_at, expires_at, revoked_at, last_used_at, use_count
                                             FROM catalog_api_keys ORDER BY id DESC`);
        res.json({ keys: rows });
    } catch (e) { console.error('keys list:', e.message); res.status(500).json({ error: 'โหลดรายการ key ไม่สำเร็จ' }); }
});
admin.post('/keys', async (req, res) => {
    const b = req.body || {};
    const label = String(b.label || '').trim().slice(0, 100);
    if (!label) return res.status(400).json({ error: 'กรุณาระบุชื่อแอป/ผู้ใช้งาน' });
    const scope = b.scope === 'restricted' ? 'restricted' : 'standard';
    let tables = null, purpose = null, approvedBy = null;
    let days = parseInt(b.expiresInDays);
    if (scope === 'restricted') {
        purpose = String(b.purpose || '').trim().slice(0, 300);
        approvedBy = String(b.approvedBy || '').trim().slice(0, 100);
        if (!purpose || !approvedBy) return res.status(400).json({ error: 'key ระดับ restricted ต้องระบุวัตถุประสงค์และผู้อนุมัติ' });
        let known;
        try { known = Object.keys(await rst.getMeta()); } catch { return res.status(500).json({ error: 'เชื่อมต่อ restricted schema ไม่ได้' }); }
        tables = (Array.isArray(b.tables) ? b.tables : []).map(String).filter((t, i, a) => known.includes(t) && a.indexOf(t) === i);
        if (!tables.length) return res.status(400).json({ error: 'เลือกตาราง restricted อย่างน้อย 1 ตาราง' });
        if (!(days > 0 && days <= 180)) days = 30; // restricted keys always expire (default 30, max 180 days)
    }
    const key = 'sst_' + crypto.randomBytes(24).toString('hex');
    try {
        await pool.query(
            `INSERT INTO catalog_api_keys (key_hash, key_prefix, label, scope, restricted_tables, purpose, approved_by, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8::int > 0 THEN NOW() + ($8::int * INTERVAL '1 day') END)`,
            [hash(key), key.slice(0, 8), label, scope, tables, purpose, approvedBy, Number.isFinite(days) ? days : null]);
        audit(req, { event: 'key_created', label, scope, tables, purpose, approvedBy, days });
        res.json({ key, scope, note: 'เก็บ key นี้ไว้ทันที ระบบจะไม่แสดงอีก' });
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

// ---------- v1 handlers, built per schema ----------
function buildV1(core, tag) {
    const r = express.Router();
    const { schema, pool: dw, metaFor, auditS } = core;

    r.get('/tables', async (req, res) => {
        try {
            const m = await metaFor(req);
            const tables = await Promise.all(Object.keys(m).sort().map(async (name) => ({
                name, source: sourceOf(name), description: DESC[name] || '', columns: m[name].length, rows: await core.getCount(name), date_column: dateColumn(m[name])
            })));
            res.json({ tables });
        } catch (e) { console.error('v1 tables:', e.message); res.status(500).json({ error: 'warehouse unavailable' }); }
    });

    r.get('/tables/:name/columns', async (req, res) => {
        try {
            const cols = (await metaFor(req))[req.params.name];
            if (!cols) return res.status(404).json({ error: 'unknown table' });
            res.json({ table: req.params.name, columns: cols });
        } catch (e) { res.status(500).json({ error: 'warehouse unavailable' }); }
    });

    r.get('/tables/:name', async (req, res) => {
        const name = req.params.name;
        let client;
        try {
            const cols = (await metaFor(req))[name];
            if (!cols) return res.status(404).json({ error: 'unknown table' });
            const dc = dateColumn(cols), { from, to } = req.query;
            const params = [], where = [];
            if ((from && !validDate(from)) || (to && !validDate(to))) return res.status(400).json({ error: 'from/to must be YYYY-MM-DD' });
            if ((from || to) && !dc) return res.status(400).json({ error: 'table has no date column' });
            if (from) { params.push(from); where.push(`${qi(dc)} >= $${params.length}::date`); }
            if (to)   { params.push(to);   where.push(`${qi(dc)} < ($${params.length}::date + 1)`); }
            const base = `SELECT * FROM ${qi(schema)}.${qi(name)}` + (where.length ? ' WHERE ' + where.join(' AND ') : '');

            if (req.query.format === 'csv') {
                client = await dw.connect();
                await client.query('BEGIN READ ONLY');
                await client.query(`DECLARE dl NO SCROLL CURSOR FOR ${base}`, params);
                res.setHeader('Content-Type', 'text/csv; charset=utf-8');
                res.write('\uFEFF' + cols.map(c => csvCell(c.name)).join(',') + '\r\n');
                let total = 0, aborted = false;
                res.on('close', () => { aborted = true; });
                while (!aborted && total < MAX_ROWS) {
                    const rr = await client.query('FETCH 5000 FROM dl');
                    if (!rr.rows.length) break;
                    let chunk = '';
                    for (const row of rr.rows) { if (total >= MAX_ROWS) break; chunk += cols.map(c => csvCell(row[c.name])).join(',') + '\r\n'; total++; }
                    if (!res.write(chunk)) await new Promise(ok => res.once('drain', ok));
                }
                auditS(req, { via: 'api', table: name, format: 'csv', from: from || null, to: to || null, rows: total, aborted });
                return res.end();
            }

            const limit = Math.min(Math.max(parseInt(req.query.limit) || 100, 1), MAX_LIMIT);
            const offset = Math.max(parseInt(req.query.offset) || 0, 0);
            params.push(limit, offset);
            const { rows } = await dw.query(`${base} ORDER BY 1 LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
            auditS(req, { via: 'api', table: name, format: 'json', from: from || null, to: to || null, rows: rows.length, offset });
            res.json({ table: name, limit, offset, count: rows.length, next_offset: rows.length === limit ? offset + limit : null, data: rows });
        } catch (e) {
            console.error('v1 table:', e.message);
            auditS(req, { via: 'api', table: name, error: e.message });
            if (!res.headersSent) res.status(500).json({ error: 'query failed' }); else res.end();
        } finally {
            if (client) { try { await client.query('ROLLBACK'); } catch {} client.release(); }
        }
    });
    return r;
}

const v1 = express.Router();
v1.get('/openapi.json', (req, res) => {
    const base = `${req.get('x-forwarded-proto') || req.protocol}://${req.get('host')}/api/v1`;
    const tableParams = [
        { name: 'name', in: 'path', required: true, schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', default: 100, maximum: MAX_LIMIT } },
        { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
        { name: 'from', in: 'query', schema: { type: 'string', format: 'date' }, description: 'filter on the table date column' },
        { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
        { name: 'format', in: 'query', schema: { type: 'string', enum: ['json', 'csv'], default: 'json' }, description: 'csv returns up to ' + MAX_ROWS + ' rows and ignores limit/offset' }
    ];
    const ok = { 200: { description: 'OK' }, 401: { description: 'bad key' }, 403: { description: 'no access' }, 404: { description: 'unknown table' } };
    res.json({
        openapi: '3.0.3',
        info: { title: 'SST Data Catalog API', version: '1.1.0', description: 'Read-only access to cleaned data-warehouse tables. Standard keys never see personal/contact/GPS columns. /restricted/* needs a restricted key issued per person and purpose.' },
        servers: [{ url: base }],
        components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' }, apiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' } } },
        security: [{ bearer: [] }, { apiKey: [] }],
        paths: {
            '/tables': { get: { summary: 'List available tables', responses: ok } },
            '/tables/{name}': { get: { summary: 'Rows of a table (JSON or CSV)', parameters: tableParams, responses: ok } },
            '/tables/{name}/columns': { get: { summary: 'Columns of a table', parameters: [tableParams[0]], responses: ok } },
            '/restricted/tables': { get: { summary: 'Restricted tables this key may read (full columns)', responses: ok } },
            '/restricted/tables/{name}': { get: { summary: 'Rows of a restricted table', parameters: tableParams, responses: ok } },
            '/restricted/tables/{name}/columns': { get: { summary: 'Columns of a restricted table', parameters: [tableParams[0]], responses: ok } }
        }
    });
});
v1.use(apiKeyAuth, limiter);
v1.use('/restricted', requireRestricted, buildV1(rst, 'restricted'));
v1.use(buildV1(std));

module.exports = { v1, admin, restrictedWebAuth };
