// Read-only pool for the RESTRICTED schema (full columns incl. sensitive ones). Separate DB role from the normal catalog.
const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    host:     process.env.DW_HOST || process.env.DB_HOST,
    port:     parseInt(process.env.DW_PORT || process.env.DB_PORT) || 5432,
    database: process.env.DW_NAME || 'dw_main',
    user:     process.env.DW_RESTRICTED_USER,
    password: process.env.DW_RESTRICTED_PASS,
    ssl: false,
    max: 2,
    options: '-c search_path=catalog_restricted -c default_transaction_read_only=on'
});
pool.on('error', (err) => console.error('DW restricted pool error:', err.message));
module.exports = pool;
