import { createApp } from './app';
import { mocks } from './providers';
import type { ProviderAdapter } from './providers';
import type { Env } from './shared';

export { PasswordHasher } from './password';
const fixture:ProviderAdapter<Env>={
  async forwardRequest(input){
    return mocks['mock-a'].forwardRequest({...input,route:{...input.route,upstreamModel:'fixture-chat'}});
  },
};
export default createApp({sidrune:fixture});
