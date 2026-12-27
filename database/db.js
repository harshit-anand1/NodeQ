const {Pool} = require('pg');

if(!process.env.DATABASE_URL){
    throw new Error('Database_URL environment is required');

}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.DB_POOL_MAX) || 10
});

pool.on('error', (err)=>{
    console.error('Unexpected postgre error:', err );
});

module.exports = pool;
