import { createDatabase } from '../src/lib/db';
import { DomainError } from '../src/lib/contracts';
import { archiveConfig } from '../src/lib/wecom/config';
import { collectArchive, nativeArchiveSource } from '../src/lib/wecom/archive';

async function run() {
  if (process.argv.slice(2).join(' ') !== '--once') throw new DomainError(400, 'USAGE', '用法：npm run wecom:archive -- --once；仅拉取一个有界加密批次。');
  const config = archiveConfig(), source = nativeArchiveSource();
  // Runtime collector never applies schema changes implicitly. Migrate with the owner's normal deployment job.
  const db = await createDatabase({ migrate: false });
  try { console.log(JSON.stringify(await collectArchive(db, config.corpId, source), null, 2)); }
  finally { await db.close(); }
}
run().catch(error => { console.error(JSON.stringify({ code: error instanceof DomainError ? error.code : 'WECOM_ARCHIVE_FAILED', message: error instanceof DomainError ? error.message : '采集失败，请检查配置；未输出原始错误或凭证。' })); process.exitCode = 1; });
