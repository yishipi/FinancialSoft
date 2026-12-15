/** 建立旧版 SQLite 的分钟归档和修订号触发器，供日线兼容测试使用。 */
export function createLegacyMinuteArchive(db) {
  db.exec(`
    CREATE TABLE intraday_bars (
      secid TEXT NOT NULL, period TEXT NOT NULL, barTime TEXT NOT NULL, barDate TEXT NOT NULL,
      open REAL NOT NULL, close REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, volume REAL,
      PRIMARY KEY (secid, period, barTime)
    );
    CREATE TABLE intraday_revisions (
      secid TEXT NOT NULL, period TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY (secid, period)
    );
    CREATE TRIGGER intraday_revision_insert AFTER INSERT ON intraday_bars BEGIN
      INSERT INTO intraday_revisions VALUES (NEW.secid, NEW.period, 1)
      ON CONFLICT(secid, period) DO UPDATE SET revision=revision+1;
    END;
    CREATE TRIGGER intraday_revision_update AFTER UPDATE ON intraday_bars
      WHEN NEW.open IS NOT OLD.open OR NEW.close IS NOT OLD.close OR NEW.high IS NOT OLD.high
        OR NEW.low IS NOT OLD.low OR NEW.volume IS NOT OLD.volume OR NEW.barDate IS NOT OLD.barDate BEGIN
      INSERT INTO intraday_revisions VALUES (NEW.secid, NEW.period, 1)
      ON CONFLICT(secid, period) DO UPDATE SET revision=revision+1;
    END;
    CREATE TRIGGER intraday_revision_delete AFTER DELETE ON intraday_bars BEGIN
      INSERT INTO intraday_revisions VALUES (OLD.secid, OLD.period, 1)
      ON CONFLICT(secid, period) DO UPDATE SET revision=revision+1;
    END;
  `);
}

export function legacyMinuteArchiveExists(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intraday_bars'").get());
}

export function seedLegacyMinuteBar(db, secid, bar) {
  db.prepare("INSERT INTO intraday_bars VALUES (?, 'm60', ?, ?, ?, ?, ?, ?, ?)")
    .run(secid, `${bar.date} 15:00`, bar.date, bar.open, bar.close, bar.high, bar.low, bar.volume);
}

export function countLegacyMinuteBars(db, secid) {
  return db.prepare('SELECT COUNT(*) AS count FROM intraday_bars WHERE secid=?').get(secid).count;
}
