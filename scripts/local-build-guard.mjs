import { spawnSync } from 'node:child_process';
if (process.env.FAKKAH_LOCAL_WRANGLER!=='1') {
  console.error('Use npm run sidrune:dev; this configuration is not deployable.');process.exit(1);
}
const npm=process.env.npm_execpath;
if (!npm) process.exit(1);
const built=spawnSync(process.execPath,[npm,'run','build'],{stdio:'inherit'});
process.exit(built.status??1);

