import { readdir,readFile } from 'node:fs/promises';
async function scan(dir) {
  for (const item of await readdir(dir,{withFileTypes:true})) {
    const path=`${dir}/${item.name}`;
    if (item.isDirectory()) {await scan(path);continue;}
    if (!/\.(js|mjs|json|map|html|css)$/.test(item.name)) continue;
    if (/local_dispatch_allowance|fakkah-sidrune-local|127\.0\.0\.1:8788|\bSIDRUNE_MODEL\b|\bSIDRUNE_TOKEN_FIELD\b/.test(await readFile(path,'utf8'))) throw new Error(`Local smoke-test integration was bundled: ${path}`);
  }
}
await scan('.wrangler/hosted-bundle');await scan('apps/dashboard/dist');
console.log('Hosted Worker and frontend exclude local smoke-test configuration.');
