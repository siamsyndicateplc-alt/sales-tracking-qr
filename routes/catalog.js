// SST Data Catalog: list allowed warehouse views and download them as CSV.
// Safety: only objects that exist in schema "catalog" AND are readable by the read-only role are exposed.
// No user SQL ever reaches the DB; identifiers come from the DB's own catalog, never from the request.
const express = require('express');
const fs = require('fs');
const path = require('path');
const stdPool = require('../db/dw-client');
const restrictedPool = require('../db/dw-restricted-client');

const MAX_ROWS = parseInt(process.env.CATALOG_MAX_ROWS) || 300000;
const FETCH_SIZE = 5000;
const LOG_FILE = path.join(__dirname, '..', 'logs', 'catalog-downloads.log');

const SOURCES = [
    [/^clean_nav_|^dim_/, 'NAV'], [/skyfrog/, 'Skyfrog'], [/tigersoft/, 'Tigersoft'],
    [/hr_|employee/, 'HR'], [/sst_/, 'SST'], [/expense|new_product|customer|vendor|project/, 'Shared']
];
const DESC = {
    clean_nav_sales_orders: 'ใบสั่งขาย (Sales Order)', clean_nav_purchase_orders: 'ใบสั่งซื้อ (Purchase Order)',
    clean_nav_customers: 'ข้อมูลลูกค้า (ไม่รวมที่อยู่/ผู้ติดต่อ)', clean_nav_vendors: 'ข้อมูลผู้ขาย (ไม่รวมที่อยู่/ผู้ติดต่อ)',
    clean_nav_jobs: 'งาน/โครงการ (Job)', clean_nav_job_quote_list: 'รายการใบเสนอราคางาน',
    clean_nav_job_planning_lines: 'แผนงาน (Job Planning Lines)', clean_nav_job_ledger_entries: 'รายการบัญชีงาน',
    clean_nav_sales_quotes: 'ใบเสนอราคา', clean_nav_sale_line: 'รายการบรรทัดขาย', clean_nav_purchase_line: 'รายการบรรทัดซื้อ',
    clean_nav_posted_sales_invoices: 'ใบแจ้งหนี้ขายที่ลงบัญชีแล้ว', clean_nav_posted_sales_credit_memos: 'ใบลดหนี้ขาย',
    clean_nav_posted_transfer_receipts: 'ใบรับโอนสินค้า', clean_nav_posted_transfer_receipt_lines: 'บรรทัดใบรับโอนสินค้า',
    clean_nav_item_ledger_entries: 'รายการเคลื่อนไหวสินค้า (ตารางใหญ่)',
    clean_nav_general_ledger_entries: 'รายการบัญชีแยกประเภท', clean_nav_warehouse_entries: 'รายการคลังสินค้า',
    clean_nav_assembly_orders: 'ใบสั่งประกอบ', clean_nav_assembly_lines: 'บรรทัดใบสั่งประกอบ',
    clean_nav_items: 'ข้อมูลสินค้า', clean_nav_contact_list: 'รายชื่อผู้ติดต่อ (ไม่รวมเบอร์/อีเมล)',
    clean_customer: 'ลูกค้า (ตัวกลาง)', clean_vendor: 'ผู้ขาย (ตัวกลาง)', clean_project: 'โครงการ (ตัวกลาง)',
    clean_skyfrog_jobs: 'งานขนส่ง Skyfrog (ไม่รวมพิกัด/ที่อยู่)', clean_sst_qr_scan: 'การสแกน QR', clean_sst_survey: 'แบบสำรวจความพึงพอใจ',
    clean_new_product: 'สินค้าใหม่', dim_customer: 'Dimension ลูกค้า', dim_vendor: 'Dimension ผู้ขาย',
    dim_project: 'Dimension โครงการ', dim_date: 'Dimension วันที่'
};
const DATE_PREF = ['posting_date', 'order_date', 'event_date', 'ot_request_date', 'create_datetime', 'scan_timestamp',
    'submitted_at', 'registering_date', 'planning_date', 'document_date', 'full_date'];

const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const sourceOf = (n) => (SOURCES.find(([re]) => re.test(n)) || [null, 'อื่นๆ'])[1];

function csvCell(v) {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) v = isNaN(v) ? '' : v.toISOString().replace('T', ' ').replace(/\.000Z$/, '').replace(/ 00:00:00$/, '');
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s; // spreadsheet formula injection
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
const validDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s));

function audit(req, entry) {
    try {
        fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
        fs.appendFileSync(LOG_FILE, JSON.stringify({ at: new Date().toISOString(), user: (req.auth && req.auth.user) || null, ip: req.ip, ...entry }) + '\n');
    } catch (e) { console.error('catalog audit failed:', e.message); }
}


function createCatalog({ schema, pool, tag }) {
    const router = express.Router();
    const baseAudit = audit;
    const auditS = (req, entry) => baseAudit(req, { scope: tag || 'standard', ...entry });
    // --- metadata cache (columns come from the DB; refreshed every 10 min) ---
    let meta = null, metaAt = 0;
    async function getMeta() {
        if (meta && Date.now() - metaAt < 10 * 60 * 1000) return meta;
        const { rows } = await pool.query(
            `SELECT table_name, column_name, data_type
               FROM information_schema.columns
              WHERE table_schema = $1
              ORDER BY table_name, ordinal_position`, [schema]);
        const m = {};
        for (const r of rows) (m[r.table_name] = m[r.table_name] || []).push({ name: r.column_name, type: r.data_type });
        meta = m; metaAt = Date.now();
        return m;
    }
    const isDateType = (t) => /^(date|timestamp)/.test(t);
    function dateColumn(cols) {
        for (const p of DATE_PREF) if (cols.find(c => c.name === p && isDateType(c.type))) return p;
        const c = cols.find(c => isDateType(c.type) && !c.name.startsWith('_'));
        return c ? c.name : null;
    }

    // --- approximate row counts, cached 1h ---
    const counts = {};
    async function getCount(table) {
        const c = counts[table];
        if (c && Date.now() - c.at < 60 * 60 * 1000) return c.n;
        try {
            const { rows } = await pool.query(`SELECT count(*)::bigint AS n FROM ${qi(schema)}.${qi(table)}`);
            counts[table] = { n: Number(rows[0].n), at: Date.now() };
            return counts[table].n;
        } catch { return null; }
    }

    // req.allowedTables (set by auth for restricted keys) limits which tables a request may see
    async function metaFor(req) {
        const m = await getMeta();
        if (!req.allowedTables) return m;
        const o = {};
        for (const t of req.allowedTables) if (m[t]) o[t] = m[t];
        return o;
    }
    router.get('/tables', async (req, res) => {
        try {
            const m = await metaFor(req);
            const names = Object.keys(m).sort();
            const list = await Promise.all(names.map(async (name) => ({
                name,
                source: sourceOf(name),
                description: DESC[name] || '',
                columns: m[name].length,
                rows: await getCount(name),
                dateColumn: dateColumn(m[name])
            })));
            res.json({ tables: list, maxRows: MAX_ROWS });
        } catch (e) {
            console.error('catalog /tables:', e.message);
            res.status(500).json({ error: 'โหลดรายการตารางไม่สำเร็จ' });
        }
    });

    router.get('/tables/:name/columns', async (req, res) => {
        try {
            const m = await metaFor(req);
            if (!m[req.params.name]) return res.status(404).json({ error: 'ไม่พบตาราง' });
            res.json({ columns: m[req.params.name], dateColumn: dateColumn(m[req.params.name]) });
        } catch (e) { res.status(500).json({ error: 'โหลดคอลัมน์ไม่สำเร็จ' }); }
    });

    router.get('/download/:name', async (req, res) => {
        const name = req.params.name;
        let client;
        try {
            const m = await metaFor(req);
            const cols = m[name];
            if (!cols) return res.status(404).json({ error: 'ไม่พบตาราง' });

            const dc = dateColumn(cols);
            const { from, to } = req.query;
            const params = [], where = [];
            if (from) { if (!validDate(from)) return res.status(400).json({ error: 'รูปแบบวันที่เริ่มต้นไม่ถูกต้อง (YYYY-MM-DD)' }); }
            if (to)   { if (!validDate(to))   return res.status(400).json({ error: 'รูปแบบวันที่สิ้นสุดไม่ถูกต้อง (YYYY-MM-DD)' }); }
            if ((from || to) && !dc) return res.status(400).json({ error: 'ตารางนี้ไม่มีคอลัมน์วันที่สำหรับกรอง' });
            if (from) { params.push(from); where.push(`${qi(dc)} >= $${params.length}::date`); }
            if (to)   { params.push(to);   where.push(`${qi(dc)} < ($${params.length}::date + 1)`); }

            const sql = `SELECT * FROM ${qi(schema)}.${qi(name)}` + (where.length ? ' WHERE ' + where.join(' AND ') : '');
            client = await pool.connect();
            await client.query('BEGIN READ ONLY');
            await client.query(`DECLARE dl NO SCROLL CURSOR FOR ${sql}`, params);

            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${name}_${new Date().toISOString().slice(0, 10)}.csv"`);
            res.write('\uFEFF' + cols.map(c => csvCell(c.name)).join(',') + '\r\n');

            let total = 0, truncated = false;
            let aborted = false;
            res.on('close', () => { aborted = true; });
            while (!aborted) {
                const r = await client.query(`FETCH ${FETCH_SIZE} FROM dl`);
                if (!r.rows.length) break;
                let chunk = '';
                for (const row of r.rows) {
                    if (total >= MAX_ROWS) { truncated = true; break; }
                    chunk += cols.map(c => csvCell(row[c.name])).join(',') + '\r\n';
                    total++;
                }
                if (!res.write(chunk)) await new Promise(ok => res.once('drain', ok));
                if (truncated) break;
            }
            await client.query('ROLLBACK');
            auditS(req, { table: name, from: from || null, to: to || null, rows: total, truncated, aborted });
            res.end();
        } catch (e) {
            console.error('catalog download:', e.message);
            auditS(req, { table: name, error: e.message });
            if (!res.headersSent) res.status(500).json({ error: 'ดาวน์โหลดไม่สำเร็จ' }); else res.end();
        } finally {
            if (client) { try { await client.query('ROLLBACK'); } catch {} client.release(); }
        }
    });



    return { router, core: { SCHEMA: schema, schema, pool, MAX_ROWS, getMeta, metaFor, auditS, getCount, dateColumn, qi, sourceOf, DESC, csvCell, validDate, audit } };
}

const std = createCatalog({ schema: 'catalog', pool: stdPool });
const restricted = createCatalog({ schema: 'catalog_restricted', pool: restrictedPool, tag: 'restricted' });
module.exports = std.router;
module.exports.core = std.core;
module.exports.restricted = restricted;
module.exports.createCatalog = createCatalog;
