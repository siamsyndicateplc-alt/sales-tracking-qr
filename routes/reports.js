const express = require('express');
const router = express.Router();
const pool = require('../db/pg-client');
const basicAuth = require('express-basic-auth');

const adminAuth = basicAuth({
    users: { [process.env.DASHBOARD_USER || 'admin']: process.env.DASHBOARD_PASS || 'sstadmin2026' },
    challenge: true,
    realm: 'SST Admin' // same realm as the /dashboard-admin page, so the browser asks for the password only once
});
// Everything under /api/reports needs the admin login, except the limited public summary
router.use((req, res, next) => (req.path === '/public-summary' ? next() : adminAuth(req, res, next)));

// ===== Date range / paging helpers =====
// Range comes from either ?from=YYYY-MM-DD&to=YYYY-MM-DD (Bangkok dates, inclusive) or ?days=N|all
const DAY_MS = 24 * 60 * 60 * 1000;
const BKK_OFFSET_MS = 7 * 60 * 60 * 1000; // Thailand has no DST
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const bkkDate = (d) => new Date(d.getTime() + BKK_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (dateStr, n) => new Date(Date.parse(`${dateStr}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const startOfDay = (dateStr) => new Date(`${dateStr}T00:00:00+07:00`);
const validDate = (s) => {
    if (!DATE_RE.test(s || '')) return null;
    const t = Date.parse(`${s}T00:00:00Z`);
    return !isNaN(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
};

function resolveRange(query) {
    let from = validDate(query.from);
    let to = validDate(query.to);
    if (from && to && from > to) [from, to] = [to, from];
    if (from || to) {
        return {
            custom: true, from, to,
            lower: from ? startOfDay(from) : null,
            upper: to ? new Date(startOfDay(to).getTime() + DAY_MS) : null
        };
    }
    const n = parseInt(query.days, 10);
    if (query.days && query.days !== 'all' && !isNaN(n) && n > 0) {
        return { custom: false, from: null, to: null, lower: new Date(Date.now() - n * DAY_MS), upper: null };
    }
    return { custom: false, from: null, to: null, lower: null, upper: null };
}

function addRangeConditions(column, range, conds, args) {
    if (range.lower) { args.push(range.lower); conds.push(`${column} >= $${args.length}`); }
    if (range.upper) { args.push(range.upper); conds.push(`${column} < $${args.length}`); }
}

// Axis of the daily chart: last 30 days, or the chosen custom range (at most 62 days, ending at "to")
function chartAxis(range) {
    const today = bkkDate(new Date());
    let to = today;
    let from = addDays(today, -29);
    if (range.custom) {
        to = range.to || today;
        from = range.from || addDays(to, -29);
        if (from < addDays(to, -61)) from = addDays(to, -61);
    }
    const days = [];
    for (let d = from; d <= to && days.length < 62; d = addDays(d, 1)) days.push(d);
    return { days, lower: startOfDay(from), upper: new Date(startOfDay(to).getTime() + DAY_MS) };
}

function parsePaging(query) {
    const pageSize = Math.min(Math.max(parseInt(query.page_size, 10) || 100, 1), 100);
    const page = Math.max(parseInt(query.page, 10) || 1, 1);
    return { page, pageSize, offset: (page - 1) * pageSize };
}

const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');
const searchTerm = (query) => String(query.q || '').trim().slice(0, 100);
const keyOf = (r) => `${r.employee_id}|${r.project_name}|${r.customer_name}`;

// QR codes created in the range whose customer has not answered yet (newest first, one row per employee+job+customer)
async function computePending(range, employeeId) {
    const args = [];
    const conds = [];
    if (employeeId) { args.push(employeeId); conds.push(`employee_id = $${args.length}`); }
    addRangeConditions('created_at', range, conds, args);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

    const [qrRes, doneRes, scannedRes] = await Promise.all([
        pool.query(`SELECT employee_id, employee_name, project_name, customer_name, created_at FROM qr_logs ${where} ORDER BY created_at DESC`, args),
        pool.query('SELECT DISTINCT employee_id, project_name, customer_name FROM survey_results'),
        pool.query("SELECT DISTINCT employee_id, project_name, customer_name FROM events WHERE event_type = 'scanned'")
    ]);
    const done = new Set(doneRes.rows.map(keyOf));
    const scanned = new Set(scannedRes.rows.map(keyOf));
    const seen = new Set();
    const pending = [];
    for (const q of qrRes.rows) {
        const key = keyOf(q);
        if (done.has(key) || seen.has(key)) continue;
        seen.add(key);
        pending.push({
            scan_time: q.created_at,
            customer_name: q.customer_name,
            project_name: q.project_name,
            employee_id: q.employee_id,
            employee_name: q.employee_name,
            status: scanned.has(key) ? 'สแกนแล้วยังไม่ตอบ' : 'ยังไม่ได้สแกน'
        });
    }
    return pending;
}

router.get('/ws-token', (req, res) => {
    try {
        const wsServer = require('../ws-server');
        res.json({ token: wsServer.issueToken() });
    } catch {
        res.status(503).json({ error: 'WebSocket not available' });
    }
});

// Full dashboard data (admin). The public endpoint below reuses it and keeps only whitelisted fields.
async function buildSummary(query) {
    {
        const range = resolveRange(query);
        const employeeId = query.employee_id || '';

        const surveyArgs = [];
        const surveyConds = [];
        if (employeeId) { surveyArgs.push(employeeId); surveyConds.push(`employee_id = $${surveyArgs.length}`); }
        addRangeConditions('submitted_at', range, surveyConds, surveyArgs);
        const surveyWhere = surveyConds.length ? `WHERE ${surveyConds.join(' AND ')}` : '';

        const axis = chartAxis(range);
        const chartLower = range.lower && range.lower > axis.lower ? range.lower : axis.lower;
        const chartUpper = range.upper && range.upper < axis.upper ? range.upper : axis.upper;
        const chartArgs = [chartLower, chartUpper];
        let chartEmp = '';
        if (employeeId) { chartArgs.push(employeeId); chartEmp = 'AND employee_id = $3'; }

        const [qrCountRes, surveyRes, dailyRes, empListRes, pendingAll] = await Promise.all([
            pool.query('SELECT COUNT(*)::int AS n FROM qr_logs'),
            pool.query(`SELECT * FROM survey_results ${surveyWhere} ORDER BY submitted_at DESC`, surveyArgs),
            pool.query(`SELECT TO_CHAR(submitted_at AT TIME ZONE 'Asia/Bangkok','YYYY-MM-DD') AS day, COUNT(*)::int AS count FROM survey_results WHERE submitted_at >= $1 AND submitted_at < $2 ${chartEmp} GROUP BY day ORDER BY day`, chartArgs),
            pool.query(`SELECT DISTINCT employee_id, employee_name FROM survey_results ORDER BY employee_name`),
            computePending(range, employeeId)
        ]);

        const surveys = surveyRes.rows;
        const dailyCounts = dailyRes.rows;
        const employeeList = empListRes.rows;

        const qrCreated = qrCountRes.rows[0].n;
        const surveyCompleted = surveys.length;
        const responseRate = qrCreated > 0
            ? Math.round((surveyCompleted / qrCreated) * 1000) / 10
            : 0;

        const allScores = surveys.flatMap(s =>
            ['q1','q2','q3','q4']
                .map(q => parseFloat(s[`score_${q}`]))
                .filter(n => !isNaN(n) && n > 0)
        );
        const avgScore = allScores.length > 0
            ? Math.round((allScores.reduce((a,b) => a+b, 0) / allScores.length) * 10) / 10
            : 0;

        const overallDistribution = {5:0, 4:0, 3:0, 2:0, 1:0};
        allScores.forEach(s => {
            const rounded = Math.round(s);
            if (overallDistribution[rounded] !== undefined) overallDistribution[rounded]++;
        });

        const employeeMap = {};
        surveys.forEach(s => {
            const key = s.employee_id;
            if (!employeeMap[key]) {
                employeeMap[key] = { employee_id: s.employee_id, employee_name: s.employee_name, scores: [], count: 0 };
            }
            employeeMap[key].count++;
            ['q1','q2','q3','q4'].forEach(q => {
                const v = parseFloat(s[`score_${q}`]);
                if (!isNaN(v) && v > 0) employeeMap[key].scores.push(v);
            });
        });

        const byEmployee = Object.values(employeeMap).map(e => ({
            employee_id: e.employee_id,
            employee_name: e.employee_name,
            count: e.count,
            avg_score: e.scores.length > 0
                ? Math.round((e.scores.reduce((a,b) => a+b, 0) / e.scores.length) * 10) / 10
                : 0
        }));

        const avgPerQuestion = {};
        ['q1','q2','q3','q4'].forEach(q => {
            const scores = surveys.map(s => parseFloat(s[`score_${q}`])).filter(n => !isNaN(n) && n > 0);
            const distribution = {5:0, 4:0, 3:0, 2:0, 1:0};
            scores.forEach(s => { const r = Math.round(s); if (distribution[r] !== undefined) distribution[r]++; });
            avgPerQuestion[q] = {
                avg: scores.length > 0 ? Math.round((scores.reduce((a,b) => a+b, 0) / scores.length) * 10) / 10 : 0,
                distribution,
                total: scores.length
            };
        });

        const improvementOptions = ['ไม่มีสิ่งที่ควรปรับปรุง','กระบวนการสั่งซื้อ','การประชาสัมพันธ์','ความรวดเร็วในการประสานงานขาย','อื่น ๆ'];
        const counts = {};
        improvementOptions.forEach(opt => counts[opt] = 0);
        surveys.forEach(s => {
            const values = (s.improvements || '').split('|').filter(Boolean);
            values.forEach(v => {
                const matched = improvementOptions.find(opt => opt === v || opt.includes(v.slice(0,5)) || v.includes(opt.slice(0,5)));
                if (matched) counts[matched]++;
            });
        });
        const total = Object.values(counts).reduce((a,b) => a+b, 0);
        const improvementBreakdown = improvementOptions.map(opt => ({
            label: opt, count: counts[opt],
            percent: total > 0 ? Math.round((counts[opt] / total) * 1000) / 10 : 0
        }));

        const feedbackAll = surveys.filter(s => s.improvements_other && s.improvements_other.trim());
        const recentFeedback = feedbackAll
            .slice(0, 10)
            .map(s => ({
                submitted_at: s.submitted_at,
                customer_name: s.customer_name || 'ลูกค้า',
                project_name: s.project_name,
                text: s.improvements_other
            }));

        const recentSurveys = surveys.slice(0, 10).map(s => ({
            submitted_at: s.submitted_at,
            employee_id: s.employee_id,
            employee_name: s.employee_name,
            project_name: s.project_name,
            customer_name: s.customer_name,
            score_q1: s.score_q1,
            score_q2: s.score_q2,
            score_q3: s.score_q3,
            pdpa_consent_1: s.pdpa_consent_1,
            improvements: s.improvements,
            contact_name: s.contact_name,
            contact_phone: s.contact_phone
        }));

        return {
            totals: { qr_created: qrCreated, survey_completed: surveyCompleted, response_rate: responseRate, avg_score: avgScore, overall_distribution: overallDistribution, overall_total_scores: allScores.length },
            by_employee: byEmployee,
            pending_customers: pendingAll.slice(0, 20),
            pending_total: pendingAll.length,
            avg_per_question: avgPerQuestion,
            improvement_breakdown: improvementBreakdown,
            recent_feedback: recentFeedback,
            feedback_total: feedbackAll.length,
            recent_surveys: recentSurveys,
            daily_counts: dailyCounts,
            chart_days: axis.days,
            employee_list: employeeList
        };
    }
}

router.get('/summary', async (req, res) => {
    try {
        res.json(await buildSummary(req.query));
    } catch (err) {
        console.error('Dashboard summary error:', err);
        res.status(500).json({ error: 'Failed to load summary' });
    }
});

// GET /api/reports/public-summary — no login. Whitelist only: no employee ranking, no pending list,
// no employee list/filter, no contact details. (Date range filters work; employee_id is ignored.)
router.get('/public-summary', async (req, res) => {
    try {
        const { employee_id, ...query } = req.query; // eslint-disable-line no-unused-vars
        const d = await buildSummary(query);
        res.set('Cache-Control', 'no-store');
        res.json({
            totals: d.totals,
            avg_per_question: d.avg_per_question,
            improvement_breakdown: d.improvement_breakdown,
            recent_feedback: d.recent_feedback.map(f => ({ submitted_at: f.submitted_at, customer_name: f.customer_name, text: f.text })),
            recent_surveys: d.recent_surveys.map(s => ({
                submitted_at: s.submitted_at, employee_id: s.employee_id, employee_name: s.employee_name,
                project_name: s.project_name, customer_name: s.customer_name,
                score_q1: s.score_q1, score_q2: s.score_q2, score_q3: s.score_q3, pdpa_consent_1: s.pdpa_consent_1
            })),
            daily_counts: d.daily_counts,
            chart_days: d.chart_days
        });
    } catch (err) {
        console.error('Public summary error:', err);
        res.status(500).json({ error: 'Failed to load summary' });
    }
});

// GET /api/reports/surveys?from&to&days&employee_id&q&page&page_size — paged survey results (no contact details)
router.get('/surveys', async (req, res) => {
    try {
        const range = resolveRange(req.query);
        const employeeId = req.query.employee_id || '';
        const q = searchTerm(req.query);
        const { page, pageSize, offset } = parsePaging(req.query);

        const args = [];
        const conds = [];
        if (employeeId) { args.push(employeeId); conds.push(`employee_id = $${args.length}`); }
        addRangeConditions('submitted_at', range, conds, args);
        if (q) {
            args.push(`%${escapeLike(q)}%`);
            const p = `$${args.length}`;
            conds.push(`(customer_name ILIKE ${p} OR project_name ILIKE ${p} OR employee_name ILIKE ${p} OR employee_id ILIKE ${p})`);
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

        const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM survey_results ${where}`, args);
        const rowsRes = await pool.query(
            `SELECT submitted_at, employee_id, employee_name, project_name, customer_name, score_q1, score_q2, score_q3, pdpa_consent_1
             FROM survey_results ${where} ORDER BY submitted_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
            args
        );
        res.json({ rows: rowsRes.rows, total: countRes.rows[0].total, page, page_size: pageSize });
    } catch (err) {
        console.error('Surveys list error:', err);
        res.status(500).json({ error: 'Failed to load surveys' });
    }
});

// GET /api/reports/feedback?from&to&days&employee_id&q&page&page_size — paged "additional comments" from customers
router.get('/feedback', async (req, res) => {
    try {
        const range = resolveRange(req.query);
        const employeeId = req.query.employee_id || '';
        const q = searchTerm(req.query);
        const { page, pageSize, offset } = parsePaging(req.query);

        const args = [];
        const conds = ["improvements_other IS NOT NULL", "TRIM(improvements_other) <> ''"];
        if (employeeId) { args.push(employeeId); conds.push(`employee_id = $${args.length}`); }
        addRangeConditions('submitted_at', range, conds, args);
        if (q) {
            args.push(`%${escapeLike(q)}%`);
            const p = `$${args.length}`;
            conds.push(`(improvements_other ILIKE ${p} OR customer_name ILIKE ${p} OR project_name ILIKE ${p} OR employee_name ILIKE ${p})`);
        }
        const where = `WHERE ${conds.join(' AND ')}`;

        const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM survey_results ${where}`, args);
        const rowsRes = await pool.query(
            `SELECT submitted_at, employee_id, employee_name, project_name, customer_name, improvements_other AS text
             FROM survey_results ${where} ORDER BY submitted_at DESC LIMIT ${pageSize} OFFSET ${offset}`,
            args
        );
        res.json({ rows: rowsRes.rows, total: countRes.rows[0].total, page, page_size: pageSize });
    } catch (err) {
        console.error('Feedback list error:', err);
        res.status(500).json({ error: 'Failed to load feedback' });
    }
});

// GET /api/reports/pending?from&to&days&employee_id&q&page&page_size — paged list of QR codes still waiting for an answer
router.get('/pending', async (req, res) => {
    try {
        const range = resolveRange(req.query);
        const employeeId = req.query.employee_id || '';
        const q = searchTerm(req.query).toLowerCase();
        const { page, pageSize, offset } = parsePaging(req.query);

        let list = await computePending(range, employeeId);
        if (q) {
            list = list.filter(p => [p.customer_name, p.project_name, p.employee_name, p.employee_id]
                .some(v => String(v || '').toLowerCase().includes(q)));
        }
        res.json({ rows: list.slice(offset, offset + pageSize), total: list.length, page, page_size: pageSize });
    } catch (err) {
        console.error('Pending list error:', err);
        res.status(500).json({ error: 'Failed to load pending list' });
    }
});

function toThaiTimeString(isoString) {
    if (!isoString) return '';
    try { return new Date(isoString).toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }); }
    catch { return isoString; }
}

// One CSV cell: quote when needed, and defuse spreadsheet formulas (=, +, -, @) typed by customers
function csvCell(v) {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get('/export-csv', async (req, res) => {
    try {
        const { rows: surveys } = await pool.query('SELECT * FROM survey_results ORDER BY submitted_at DESC');

        // Extra score context: employee department and the project display name (both optional lookups)
        const deptByEmp = new Map();
        try {
            const { rows } = await pool.query('SELECT emp_id, sst_id, department FROM employees');
            for (const e of rows) {
                if (e.sst_id) deptByEmp.set(e.sst_id, e.department || '');
                if (e.emp_id && !deptByEmp.has(e.emp_id)) deptByEmp.set(e.emp_id, e.department || '');
            }
        } catch (e) { console.warn('Export: department lookup skipped:', e.message); }
        const titleByJob = new Map();
        try {
            const jobs = Array.from(new Set(surveys.map(s => s.project_name).filter(Boolean)));
            for (let i = 0; i < jobs.length; i += 5000) {
                const { rows } = await pool.query(
                    "SELECT job_number, MAX(COALESCE(project_description, '')) AS title FROM employee_master_data WHERE job_number = ANY($1::text[]) GROUP BY job_number",
                    [jobs.slice(i, i + 5000)]
                );
                for (const r of rows) titleByJob.set(r.job_number, r.title || '');
            }
        } catch (e) { console.warn('Export: project title lookup skipped:', e.message); }

        // All score-related data. Not included: customer name, contact name, phone, email.
        // (score_q4 is left out: the form always sends 0 for it. The average uses Q1-Q3, same as the dashboard.)
        const headers = ['submitted_at','employee_id','employee_name','department','project_name','project_title','score_q1','score_q2','score_q3','avg_score','improvements','improvements_other','pdpa_consent_1','pdpa_consent_2'];
        let csv = headers.join(',') + '\n';
        surveys.forEach(s => {
            const scores = ['q1','q2','q3'].map(q => parseFloat(s[`score_${q}`]) || 0);
            const avg = scores.reduce((a,b) => a+b, 0) / 3;
            csv += [
                toThaiTimeString(s.submitted_at), s.employee_id, s.employee_name,
                deptByEmp.get(s.employee_id) || '',
                s.project_name, titleByJob.get(s.project_name) || '',
                s.score_q1, s.score_q2, s.score_q3, avg.toFixed(2),
                s.improvements, s.improvements_other,
                s.pdpa_consent_1, s.pdpa_consent_2
            ].map(csvCell).join(',') + '\n';
        });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename=survey_${Date.now()}.csv`);
        res.send('﻿' + csv);
    } catch (err) {
        console.error('Export CSV error:', err);
        res.status(500).send('Export failed');
    }
});

module.exports = router;
