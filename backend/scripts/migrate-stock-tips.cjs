const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const TABLE = 'game_stock_tips';

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function migrateStockTips(db) {
  return db.transaction(() => {
    if (tableExists(db, TABLE)) return { created: false };
    db.exec(`CREATE TABLE ${TABLE} (
      id varchar PRIMARY KEY NOT NULL,
      market varchar NOT NULL,
      senderId varchar NOT NULL,
      recipientId varchar NOT NULL,
      sender varchar NOT NULL,
      recipient varchar NOT NULL,
      symbol varchar NOT NULL,
      stance varchar NOT NULL,
      requestId varchar NOT NULL,
      createdAt varchar NOT NULL
    )`);
    db.exec(`CREATE UNIQUE INDEX UX_stock_tips_request ON ${TABLE}(senderId, requestId)`);
    db.exec(`CREATE INDEX IX_stock_tips_sent ON ${TABLE}(senderId, createdAt)`);
    db.exec(`CREATE INDEX IX_stock_tips_received ON ${TABLE}(recipientId, createdAt)`);
    return { created: true };
  })();
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--db') throw new Error('Usage: node scripts/migrate-stock-tips.cjs --db <sqlite-path>');
  const databasePath = path.resolve(args[1]);
  if (!fs.existsSync(databasePath) || !fs.statSync(databasePath).isFile()) throw new Error('Database file does not exist');
  const backupPath = databasePath + '.before-stock-tips.sqlite';
  const db = new Database(databasePath, { fileMustExist: true });
  try {
    if (tableExists(db, TABLE)) {
      const result = migrateStockTips(db);
      console.log(JSON.stringify(result));
      return;
    }
    if (fs.existsSync(backupPath)) throw new Error('Backup already exists; preserve it before proceeding');
    await db.backup(backupPath);
    console.log(JSON.stringify({ ...migrateStockTips(db), backup: backupPath }));
  } finally { db.close(); }
}

module.exports = { migrateStockTips };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
