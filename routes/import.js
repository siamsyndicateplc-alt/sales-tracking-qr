const express = require('express');
const router = express.Router();
const multer = require('multer');
const XLSX = require('xlsx');
const path = require('path');
const pool = require('../db/pg-client');

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.xlsx' || ext === '.xls') cb(null, true);
        else cb(new Error('รองรับเฉพาะไฟล์ Excel (.xlsx, .xls)'));
    }
});

function readExcelBuffer(buffer) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return XLSX.utils.sheet_to_json(ws, { defval: '' });
}

function extractJobs(rows, empMap) {
    const result = [];
    const skipped = [];
    for (const r of rows) {
        const jobNo = String(r['No.'] || r['Job No'] || r['Job Number'] || '').trim();
        const customer = String(r['Bill-to Name'] || r['Sell-to Customer Name'] || r['Customer'] || '').trim();
        const sp = String(r['Salesperson Code'] || r['Sales Person'] || r['SalesPersonCode'] || '').trim();
        let year = String(r['Year'] || r['year'] || '').trim().replace(/\.0$/, '');
        if (!jobNo || !customer) continue;
        if (empMap[sp]) {
            const { emp_id, emp_name } = empMap[sp];
            result.push({ emp_id, emp_name, job_number: jobNo, customer_name: customer, year });
        } else {
            skipped.push({ job_number: jobNo, salesperson_code: sp });
        }
    }
    return { result, skipped };
}

async function buildEmpMap() {
    const { rows: empRows } = await pool.query(
        "SELECT emp_id, emp_name, salesperson_code FROM employees WHERE salesperson_code IS NOT NULL AND salesperson_code <> ''"
    );
    const empMap = {};
    for (const e of empRows) empMap[e.salesperson_code] = { emp_id: e.emp_id, emp_name: e.emp_name };
    try {
        const { rows: aliasRows } = await pool.query(
            'SELECT a.alias, e.emp_id, e.emp_name FROM sp_code_aliases a JOIN employees e ON a.emp_id = e.emp_id'
        );
        for (const a of aliasRows) {
            if (!empMap[a.alias]) empMap[a.alias] = { emp_id: a.emp_id, emp_name: a.emp_name };
        }
        console.log('[import] empMap keys:', Object.keys(empMap).length, 'aliases:', aliasRows.length);
    } catch (e) {
        console.error('sp_code_aliases lookup error:', e.message);
    }
    return empMap;
}

// GET /api/import/emp-map
router.get('/emp-map', async (req, res) => {
    try {
        const { rows } = await pool.query(
            "SELECT emp_id, emp_name, salesperson_code FROM employees WHERE salesperson_code IS NOT NULL AND salesperson_code <> '' ORDER BY emp_name"
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/import/preview
router.post('/preview', upload.fields([
    { name: 'jobs_file', maxCount: 1 },
    { name: 'sales_file', maxCount: 1 }
]), async (req, res) => {
    try {
        const empMap = await buildEmpMap();
        let allRows = [], allSkipped = [];

        if (req.files['jobs_file']) {
            const { result, skipped } = extractJobs(readExcelBuffer(req.files['jobs_file'][0].buffer), empMap);
            allRows = allRows.concat(result); allSkipped = allSkipped.concat(skipped);
        }
        if (req.files['sales_file']) {
            const { result, skipped } = extractJobs(readExcelBuffer(req.files['sales_file'][0].buffer), empMap);
            allRows = allRows.concat(result); allSkipped = allSkipped.concat(skipped);
        }

        const seen = new Set();
        const unique = [];
        for (const r of allRows) {
            if (!seen.has(r.job_number)) { seen.add(r.job_number); unique.push(r); }
        }

        if (unique.length > 0) {
            const jobNos = unique.map(r => r.job_number);
            const { rows: existing } = await pool.query(
                'SELECT job_number FROM employee_master_data WHERE job_number = ANY($1)', [jobNos]
            );
            const existingSet = new Set(existing.map(r => r.job_number));
            for (const r of unique) r.exists = existingSet.has(r.job_number);
        }

        res.json({
            total: unique.length,
            new_count: unique.filter(r => !r.exists).length,
            duplicate_count: unique.filter(r => r.exists).length,
            skipped_count: allSkipped.length,
            rows: unique.slice(0, 50),
            skipped: allSkipped.slice(0, 20)
        });
    } catch (err) {
        console.error('Preview error:', err);
        res.status(500).json({ error: err.message });
    }
});

// POST /api/import/confirm
router.post('/confirm', upload.fields([
    { name: 'jobs_file', maxCount: 1 },
    { name: 'sales_file', maxCount: 1 }
]), async (req, res) => {
    try {
        const empMap = await buildEmpMap();
        let allRows = [];

        if (req.files['jobs_file']) {
            const { result } = extractJobs(readExcelBuffer(req.files['jobs_file'][0].buffer), empMap);
            allRows = allRows.concat(result);
        }
        if (req.files['sales_file']) {
            const { result } = extractJobs(readExcelBuffer(req.files['sales_file'][0].buffer), empMap);
            allRows = allRows.concat(result);
        }

        const seen = new Set();
        const unique = [];
        for (const r of allRows) {
            if (!seen.has(r.job_number)) { seen.add(r.job_number); unique.push(r); }
        }

        if (unique.length === 0) return res.json({ inserted: 0, skipped: 0 });

        let inserted = 0, skipped = 0;
        for (const r of unique) {
            const result = await pool.query(
                `INSERT INTO employee_master_data (emp_id, job_number, customer_name, year)
                 VALUES ($1,$2,$3,$4) ON CONFLICT (job_number) DO NOTHING`,
                [r.emp_id, r.job_number, r.customer_name, r.year]
            );
            if (result.rowCount > 0) inserted++;
            else skipped++;
        }

        res.json({ inserted, skipped, total: unique.length });
    } catch (err) {
        console.error('Import error:', err);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/import/employees
router.get('/employees', async (req, res) => {
    try {
        const { rows } = await pool.query(
            'SELECT emp_id, emp_name, department, sst_id, salesperson_code FROM employees ORDER BY emp_name'
        );
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/import/employees
router.post('/employees', async (req, res) => {
    const { emp_id, emp_name, department, sst_id, salesperson_code } = req.body;
    if (!emp_id || !emp_name) return res.status(400).json({ error: 'emp_id และ emp_name จำเป็นต้องกรอก' });
    try {
        await pool.query(
            `INSERT INTO employees (emp_id, emp_name, department, sst_id, salesperson_code)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (emp_id) DO UPDATE SET emp_name=$2, department=$3, sst_id=$4, salesperson_code=$5`,
            [emp_id.trim(), emp_name.trim(), department?.trim() || '', sst_id?.trim() || null, salesperson_code?.trim() || null]
        );
        res.json({ success: true });
    } catch (err) {
        console.error('Add employee error:', err);
        res.status(500).json({ error: err.message });
    }
});

// DELETE /api/import/employees/:emp_id
router.delete('/employees/:emp_id', async (req, res) => {
    try {
        await pool.query('DELETE FROM employees WHERE emp_id = $1', [req.params.emp_id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// ===== Project names (project_name) update: only fills/updates existing jobs, never inserts or deletes =====
const COLUMN_HINT = 'ฐานข้อมูลยังไม่มีคอลัมน์ project_description ในตาราง employee_master_data — ให้รัน: ALTER TABLE employee_master_data ADD COLUMN IF NOT EXISTS project_description TEXT DEFAULT \'\';';

const uploadProjects = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') cb(null, true);
        else cb(new Error('รองรับเฉพาะไฟล์ .xlsx, .xls, .csv'));
    }
}).single('projects_file');

function receiveProjectsFile(req, res, next) {
    uploadProjects(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.message });
        if (!req.file) return res.status(400).json({ error: 'กรุณาเลือกไฟล์' });
        next();
    });
}

const normHeader = (h) => String(h).trim().toLowerCase().replace(/[\s-]+/g, '_');

function parseProjectNames(buffer) {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const names = new Map();
    const conflicts = new Map();
    const allJobs = new Set();
    let rowsRead = 0, blankRows = 0, sheetsUsed = 0;
    let firstColumns = [];
    for (const sheetName of wb.SheetNames) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: '' });
        if (!rows.length) continue;
        const keyMap = {};
        for (const k of Object.keys(rows[0])) keyMap[normHeader(k)] = k;
        if (!firstColumns.length) firstColumns = Object.keys(keyMap);
        if (!keyMap.job_number || !keyMap.project_name) continue;
        sheetsUsed++;
        for (const r of rows) {
            const job = String(r[keyMap.job_number] ?? '').trim();
            if (!job) continue;
            rowsRead++;
            allJobs.add(job);
            const name = String(r[keyMap.project_name] ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
            if (!name) { blankRows++; continue; }
            if (conflicts.has(job)) { conflicts.get(job).add(name); continue; }
            if (names.has(job) && names.get(job) !== name) {
                conflicts.set(job, new Set([names.get(job), name]));
                names.delete(job);
                continue;
            }
            names.set(job, name);
        }
    }
    return { names, conflicts, allJobs, rowsRead, blankRows, sheetsUsed, firstColumns };
}

async function classifyProjectNames(parsed) {
    const jobs = Array.from(parsed.names.keys());
    // A job can have several rows (one per employee), so look at every row, not just one value per job
    const current = new Map(); // job -> array of current descriptions (one per row, trimmed)
    for (let i = 0; i < jobs.length; i += 5000) {
        const { rows } = await pool.query(
            "SELECT job_number, COALESCE(project_description, '') AS cur FROM employee_master_data WHERE job_number = ANY($1::text[])",
            [jobs.slice(i, i + 5000)]
        );
        for (const r of rows) {
            if (!current.has(r.job_number)) current.set(r.job_number, []);
            current.get(r.job_number).push(String(r.cur || '').trim());
        }
    }
    const fill = [], changed = [], same = [], notFound = [];
    for (const [job, name] of parsed.names) {
        const curs = current.get(job);
        if (!curs) { notFound.push({ job_number: job, project_name: name }); continue; }
        if (curs.every(c => c === name)) { same.push(job); continue; }
        const old = curs.find(c => c && c !== name); // a non-empty, different name
        if (old) changed.push({ job_number: job, old, new: name });
        else fill.push({ job_number: job, new: name }); // only empty rows (or rows already equal) need filling
    }
    return { fill, changed, same, notFound };
}

function projectsErrorResponse(res, err, label) {
    if (err && err.code === '42703') return res.status(400).json({ error: COLUMN_HINT });
    console.error(label, err);
    return res.status(500).json({ error: err.message });
}

function summarizeProjects(parsed, c) {
    const namedJobs = parsed.names.size + parsed.conflicts.size;
    return {
        rows_in_file: parsed.rowsRead,
        jobs_in_file: parsed.allJobs.size,
        no_name_jobs: parsed.allJobs.size - namedJobs,
        blank_rows: parsed.blankRows,
        fill_count: c.fill.length,
        changed_count: c.changed.length,
        same_count: c.same.length,
        not_found_count: c.notFound.length,
        conflict_count: parsed.conflicts.size
    };
}

// POST /api/import/projects/preview
router.post('/projects/preview', receiveProjectsFile, async (req, res) => {
    try {
        const parsed = parseProjectNames(req.file.buffer);
        if (!parsed.sheetsUsed) {
            return res.status(400).json({ error: `ไม่พบคอลัมน์ job_number และ project_name ในไฟล์ (คอลัมน์ที่พบ: ${parsed.firstColumns.join(', ') || 'ไม่มี'})` });
        }
        const c = await classifyProjectNames(parsed);
        res.json({
            ...summarizeProjects(parsed, c),
            changes: c.changed.slice(0, 50),
            fills: c.fill.slice(0, 20),
            not_found: c.notFound.slice(0, 20),
            conflicts: Array.from(parsed.conflicts.entries()).slice(0, 20).map(([job, set]) => ({ job_number: job, names: Array.from(set) }))
        });
    } catch (err) {
        projectsErrorResponse(res, err, 'Projects preview error:');
    }
});

// POST /api/import/projects/confirm
router.post('/projects/confirm', receiveProjectsFile, async (req, res) => {
    let client;
    try {
        const parsed = parseProjectNames(req.file.buffer);
        if (!parsed.sheetsUsed) {
            return res.status(400).json({ error: 'ไม่พบคอลัมน์ job_number และ project_name ในไฟล์' });
        }
        const c = await classifyProjectNames(parsed);
        const toUpdate = c.fill.map(r => [r.job_number, r.new]).concat(c.changed.map(r => [r.job_number, r.new]));

        let rowsUpdated = 0;
        if (toUpdate.length) {
            client = await pool.connect();
            await client.query('BEGIN');
            for (let i = 0; i < toUpdate.length; i += 1000) {
                const chunk = toUpdate.slice(i, i + 1000);
                const values = chunk.map((_, k) => `($${k * 2 + 1}::text, $${k * 2 + 2}::text)`).join(',');
                const r = await client.query(
                    `UPDATE employee_master_data SET project_description = v.name
                     FROM (VALUES ${values}) AS v(job, name)
                     WHERE employee_master_data.job_number = v.job AND COALESCE(employee_master_data.project_description, '') <> v.name`,
                    chunk.flat()
                );
                rowsUpdated += r.rowCount;
            }
            await client.query('COMMIT');
        }
        res.json({ ...summarizeProjects(parsed, c), updated_jobs: toUpdate.length, rows_updated: rowsUpdated });
    } catch (err) {
        if (client) { try { await client.query('ROLLBACK'); } catch {} }
        projectsErrorResponse(res, err, 'Projects confirm error:');
    } finally {
        if (client) client.release();
    }
});


module.exports = router;
