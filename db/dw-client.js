// Read-only pool for the data warehouse (dw_main), schema "catalog" only.
const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    host:     process.env.DW_HOST || process.env.DB_HOST,
    port:     parseInt(process.env.DW_PORT || process.env.DB_PORT) || 5432,
    database: process.env.DW_NAME || 'dw_main',
    user:     process.env.DW_USER,
    password: process.env.DW_PASS,
    ssl: false,
    max: 3,
    options: '-c search_path=catalog -c default_transaction_read_only=on'
});
pool.on('error', (err) => console.error('DW pool error:', err.message));
module.exports = pool;
