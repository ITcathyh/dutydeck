import { readFile } from 'node:fs/promises';
import { resolveDocsCommand } from './command.mjs';

/** Example contract for a fictional docs system; see README.md for the endpoints it expects. */
export default function register(api) {
  const endpoint = binding => {
    const url = new URL(String(binding.config.endpoint));
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) throw new Error('DOCS_ENDPOINT_INVALID');
    return url.href.replace(/\/$/, '');
  };
  const post = async (path, body, { binding, signal }) => {
    const response = await fetch(`${endpoint(binding)}${path}`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: binding.config.client_id, client_secret: await binding.getSecret('client_secret'), ...body })
    });
    // The docs system answers 401 when a refresh token was revoked or expired there.
    if (response.status === 401) return undefined;
    if (!response.ok) throw new Error('DOCS_REQUEST_FAILED');
    return response.json();
  };

  const ownerToken = async binding => {
    const path = binding.config.owner_login_file;
    if (!path) throw new Error('DOCS_OWNER_LOGIN_FILE_REQUIRED');
    try { return JSON.parse(await readFile(path, 'utf8')).access_token || undefined; }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw new Error('DOCS_OWNER_LOGIN_UNREADABLE'); }
  };

  api.registerCredentialProvider({
    id: 'docs',
    async resolveCommand({ args }) { return resolveDocsCommand(args); },
    async issue(input) {
      const publicEnv = { DOCS_URL: endpoint(input.binding) };
      if (input.identity === 'bot') {
        const token = await input.binding.getSecret('bot_token');
        if (!token) throw new Error('DOCS_BOT_TOKEN_REQUIRED');
        return { status: 'issued', env: { DOCS_TOKEN: token }, publicEnv };
      }
      if (input.identity === 'owner') {
        // The login the docs CLI already keeps on this machine. It is read for each command and never copied into Dutydeck.
        const token = await ownerToken(input.binding);
        if (!token) return { status: 'authorization_required' };
        // Tell an expired login apart before anything runs; the host then informs the owner privately.
        const check = await fetch(`${publicEnv.DOCS_URL}/whoami`, { signal: input.signal, headers: { authorization: `Bearer ${token}` } });
        if (check.status === 401) return { status: 'authorization_required' };
        if (!check.ok) throw new Error('DOCS_REQUEST_FAILED');
        return { status: 'issued', env: { DOCS_TOKEN: token }, publicEnv };
      }
      // One exchange per command: nothing is cached here, so two requesters can never share a token.
      const token = await post('/oauth/token', { grant_type: 'refresh_token', refresh_token: input.grant.refreshToken, scope: input.access }, input);
      if (!token) return { status: 'authorization_required' };
      return { status: 'issued', env: { DOCS_TOKEN: token.access_token }, publicEnv, expiresAt: Date.now() + token.expires_in * 1000,
        ...(token.refresh_token ? { grant: { refreshToken: token.refresh_token } } : {}) };
    },
    async beginAuthorization({ binding, redirectUri, state }) {
      const url = new URL(`${endpoint(binding)}/oauth/authorize`);
      url.search = new URLSearchParams({ client_id: String(binding.config.client_id), response_type: 'code', redirect_uri: redirectUri, state }).toString();
      return { url: url.href };
    },
    async completeAuthorization(input) {
      if (!input.params.code) throw new Error('DOCS_AUTHORIZATION_DENIED');
      const token = await post('/oauth/token', { grant_type: 'authorization_code', code: input.params.code, redirect_uri: input.redirectUri }, input);
      if (!token) throw new Error('DOCS_AUTHORIZATION_DENIED');
      return { grant: { refreshToken: token.refresh_token }, account: token.account };
    },
    async revokeAuthorization(input) {
      await post('/oauth/revoke', { token: input.grant.refreshToken }, input);
    },
    async release(input) {
      // The bot and owner tokens are long-lived; only tokens minted for one command are revoked.
      if ([await input.binding.getSecret('bot_token'), await ownerToken(input.binding)].includes(input.env.DOCS_TOKEN)) return;
      await post('/oauth/revoke', { token: input.env.DOCS_TOKEN }, input);
    }
  });
}
