// server.js
const express = require('express');
const path = require('path');
require('dotenv').config();
const rateLimit = require('express-rate-limit');

// Rate limiters configurations
const stripPort = (ip) => (ip || '').replace(/^::ffff:/, '').replace(/:\d+$/, '');

const surveyLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 60, // Increased to 60 to prevent blocking multiple clients on the same office/public Wi-Fi
    message: { error: 'คุณส่งคำขอถี่เกินไป กรุณาลองใหม่อีกครั้งในภายหลัง' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => stripPort(req.ip || req.socket.remoteAddress),
    validate: { keyGeneratorIpFallback: false }
});

const eventsLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 120, // Increased to 120 to support high concurrent scans
    message: { error: 'คุณส่งคำขอถี่เกินไป กรุณาลองใหม่อีกครั้งในภายหลัง' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => stripPort(req.ip || req.socket.remoteAddress),
    validate: { keyGeneratorIpFallback: false }
});

const configLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 120, // Increased to 120 to support high concurrent config fetches
    message: { error: 'คุณส่งคำขอถี่เกินไป กรุณาลองใหม่อีกครั้งในภายหลัง' },
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => stripPort(req.ip || req.socket.remoteAddress),
    validate: { keyGeneratorIpFallback: false }
});

const app = express();
app.set('trust proxy', 1); // Trust first proxy (Vercel) to resolve correct client IP instead of Vercel router IP
const PORT = process.env.PORT || 3000;

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Request Logger Middleware
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} - ${res.statusCode} (${duration}ms)`);
    });
    next();
});

// Protect dashboard.html and upload-jobs.html
const basicAuth = require('express-basic-auth');
const adminAuth = basicAuth({
    users: { [process.env.DASHBOARD_USER || 'admin']: process.env.DASHBOARD_PASS || 'sstadmin2026' },
    challenge: true,
    realm: 'SST Admin'
});
// /dashboard.html is public (limited view, uses /api/reports/public-summary).
// The full dashboard is the same page served behind the admin login at /dashboard-admin.
app.get('/dashboard-admin', adminAuth, (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.use('/upload-jobs.html', adminAuth);
app.use('/api/import', adminAuth);

// SST Data Catalog (warehouse downloads): its own login, separate from admin
const catalogAuth = basicAuth({
    users: { [process.env.CATALOG_USER || 'team']: process.env.CATALOG_PASS || require('crypto').randomBytes(24).toString('hex') },
    challenge: true,
    realm: 'SST Data Catalog'
});
app.use('/warehouse.html', catalogAuth);
app.use('/api/catalog', catalogAuth);
app.use('/api/catalog-admin', adminAuth); // issue / revoke API keys (admin only)

// Serve Static Files
// Cache fonts for 1 year
app.use('/fonts', express.static(path.join(__dirname, 'public/fonts'), {
    maxAge: '1y',
    immutable: true
}));
app.get('/', (req, res) => res.redirect(302, '/qr-generator.html'));
app.use(express.static(path.join(__dirname, 'public')));

// Mount API Routes
const qrLogsRouter = require('./routes/qr-logs');
const surveyRouter = require('./routes/survey');
const reportsRouter = require('./routes/reports');
const eventsRouter = require('./routes/events');
const employeesRouter = require('./routes/employees');
const webhookRouter = require('./routes/webhook');
const importRouter = require('./routes/import');
const catalogRouter = require('./routes/catalog');

app.use('/api/qr-logs', qrLogsRouter);
app.use('/api/survey', surveyLimiter, surveyRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/events', eventsLimiter, eventsRouter);
app.use('/api/employees', employeesRouter);
app.use('/api/webhook', webhookRouter);
app.use('/api/import', importRouter); // auth applied above via adminAuth middleware
const catalogApi = require('./routes/catalog-api');
app.use('/api/catalog-admin', catalogApi.admin);
app.use('/api/catalog-restricted', catalogApi.restrictedWebAuth, catalogRouter.restricted.router); // restricted key as Basic-auth password
app.use('/api/v1', catalogApi.v1); // external apps: API key auth inside
app.use('/api/catalog', catalogRouter); // auth applied above via catalogAuth
app.use('/api/config', configLimiter);

// Config Endpoints
app.get('/api/config/supabase-anon', (req, res) => {
    res.json({
        supabaseUrl: process.env.SUPABASE_URL,
        supabaseKey: process.env.SUPABASE_KEY
    });
});

// Config Endpoints

app.get('/api/config/qr-base', (req, res) => {
    if (process.env.QR_REDIRECT_BASE_URL) {
        return res.json({ baseUrl: process.env.QR_REDIRECT_BASE_URL });
    }
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host');
    res.json({ baseUrl: `${protocol}://${host}/scan.html` });
});

// Short QR URL redirect: /s/:token → /scan.html?t=token
app.get('/s/:token', (req, res) => {
    const token = req.params.token.replace(/[^a-f0-9]/gi, '').slice(0, 10);
    if (!token) return res.redirect('/');
    res.redirect(302, `/scan.html?t=${token}`);
});

// Fallback for non-existent public files or APIs
app.use((req, res) => {
    if (req.accepts('html')) {
        res.status(404).sendFile(path.join(__dirname, 'public', '404.html'), {}, (err) => {
            if (err) {
                res.status(404).send('<h1>404 - ไม่พบหน้าเว็บที่คุณต้องการ</h1>');
            }
        });
    } else {
        res.status(404).json({ error: 'Not found' });
    }
});

// Global Error Handler
app.use((err, req, res, next) => {
    console.error('Unhandled System Error:', err);
    res.status(500).json({ 
        error: 'เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้งในภายหลัง' 
    });
});

// Export the app for Vercel Serverless
module.exports = app;

// Only listen locally if run directly
if (require.main === module) {
    const wsServer = require('./ws-server');
    const httpServer = app.listen(PORT, '0.0.0.0', () => {
        console.log(`🚀 Sales Tracking Server is running on port ${PORT}`);
        console.log(`🌍 URL: http://localhost:${PORT}/`);
        console.log(`🔒 Environment: ${process.env.NODE_ENV || 'development'}`);
    });
    wsServer.init(httpServer);
}
