const path = require('node:path');
const Database = require('better-sqlite3');

function migrateAccountWork(db) {
    return db.transaction(() => {
        if (!db.pragma('table_info(accounts)').some(column => column.name === 'id')) throw Error('Missing game accounts table');
        const exists = db.pragma('table_info(account_work_shifts)').length > 0;
        db.exec(`CREATE TABLE IF NOT EXISTS account_work_shifts (
            accountId varchar NOT NULL, workDate varchar NOT NULL, readyAt bigint NOT NULL, paidAt bigint,
            wage integer NOT NULL, PRIMARY KEY(accountId, workDate),
            FOREIGN KEY(accountId) REFERENCES accounts(id) ON DELETE CASCADE
        )`);
        const columns = db.pragma('table_info(account_work_shifts)');
        if (['accountId','workDate','readyAt','paidAt','wage'].some(name => !columns.some(column => column.name === name))
            || columns.find(column => column.name === 'accountId').pk !== 1 || columns.find(column => column.name === 'workDate').pk !== 2) {
            throw Error('Unexpected account_work_shifts schema');
        }
        db.exec('CREATE UNIQUE INDEX IF NOT EXISTS IDX_account_work_pending ON account_work_shifts(accountId) WHERE "paidAt" IS NULL');
        return {added: !exists};
    })();
}

module.exports = {migrateAccountWork};
if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== '--db') throw Error('Usage: node scripts/migrate-account-work.cjs --db <game-sqlite-file>');
    const db = new Database(path.resolve(args[1]), {fileMustExist:true});
    try { console.log(JSON.stringify(migrateAccountWork(db))); } finally { db.close(); }
}
