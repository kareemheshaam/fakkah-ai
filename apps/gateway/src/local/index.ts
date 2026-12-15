import { createApp } from '../app';
import { mocks } from '../providers';
import { isLoopbackRequest, sidruneAdapter } from './sidrune-adapter';
import type { SmokeEnv } from './sidrune-adapter';
export { PasswordHasher } from '../password';
const app=createApp<SmokeEnv>({...mocks,'local-sidrune':sidruneAdapter()});
export default {fetch(req:Request,env:SmokeEnv,ctx:ExecutionContext) {
  if (!isLoopbackRequest(req)) return new Response('Not found.',{status:404,headers:{'Cache-Control':'no-store'}});
  return app.fetch(req,env,ctx);
}};
