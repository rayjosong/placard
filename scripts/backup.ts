import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../server/src/config.js";
import { backupDatabase, openDatabase } from "../server/src/db.js";

const DEFAULT_RETENTION = 7;

async function main(): Promise<void> {
  const config = loadConfig();
  const retention = Math.max(
    1,
    Number(process.env.BACKUP_RETENTION_COUNT ?? DEFAULT_RETENTION) ||
      DEFAULT_RETENTION,
  );
  const backupsRoot = path.join(config.dataDir, "backups");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const targetDir = path.join(backupsRoot, stamp);

  await fsp.mkdir(targetDir, { recursive: true });

  const db = openDatabase(config.dbPath);
  try {
    const dbBackupPath = path.join(targetDir, path.basename(config.dbPath));
    await backupDatabase(db, dbBackupPath);
  } finally {
    db.close();
  }

  if (fs.existsSync(config.uploadsDir)) {
    const uploadsBackupDir = path.join(targetDir, "uploads");
    await fsp.cp(config.uploadsDir, uploadsBackupDir, { recursive: true });
  }

  // Prune older snapshots beyond retention count.
  const entries = await fsp.readdir(backupsRoot, { withFileTypes: true });
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const stale of dirs.slice(retention)) {
    await fsp.rm(path.join(backupsRoot, stale), {
      recursive: true,
      force: true,
    });
  }

  console.log(`Backup written to ${targetDir} (keeping latest ${retention}).`);
}

main().catch((err) => {
  console.error("Backup failed:", err);
  process.exit(1);
});
