import { getDb, getDictStats } from '../src/server/db.js';
import { importEcdictFromRemote } from '../src/server/services/dictImport.js';

/** 执行 CLI 词典初始化脚本，下载并导入 ECDICT 核心词库到本地 SQLite。 */
async function main() {
  const db = getDb();
  console.log('开始从 GitHub 拉取 ECDICT 核心考级与高频词库...');
  const result = await importEcdictFromRemote(db, {
    /** 打印流式导入扫描和写入进度。 */
    onProgress(scanned, inserted) {
      console.log(`已扫描 ${scanned.toLocaleString()} 行，已导入 ${inserted.toLocaleString()} 词条...`);
    },
  });
  const stats = getDictStats(db);
  console.log(
    `导入完成！共扫描 ${result.scanned.toLocaleString()} 行，本次写入 ${result.inserted.toLocaleString()} 条；当前词库总计 ${stats.totalCount.toLocaleString()} 词（含考级标签 ${stats.taggedCount.toLocaleString()} 词）。`
  );
}

main().catch((err) => {
  console.error('词库初始化失败:', err);
  process.exit(1);
});
