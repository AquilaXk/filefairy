import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as providersRoute } from '../src/app/api/auth/providers/route';
import { GET as githubStartRoute } from '../src/app/api/auth/github/start/route';
import { GET as githubCallbackRoute } from '../src/app/api/auth/github/callback/route';
import { GET as googleCallbackRoute } from '../src/app/api/auth/google/callback/route';
import { hashPassword } from '../src/lib/auth/crypto';
import { eraseAccount, planAccountErasure } from '../src/lib/auth/erase-account';
import {
  createOAuthSession,
  exchangeGitHubCode,
  GITHUB_OAUTH_STATE_COOKIE_NAME,
  isGitHubOAuthConfigured,
  OAUTH_STATE_COOKIE_NAME,
} from '../src/lib/auth/oauth';
import {
  LINK_GITHUB_LUA_SCRIPT,
  redisUserStore,
} from '../src/lib/auth/redis-user-store';
import { createSessionCookie, createSessionToken, getSessionFromRequest } from '../src/lib/auth/session';
import { generateTotpSecret, sealTotpSecret } from '../src/lib/auth/totp';
import { TWO_FACTOR_CHALLENGE_COOKIE_NAME } from '../src/lib/auth/two-factor-challenge';
import { TERMS_VERSION } from '../src/lib/legal/documents';

const ORIGIN = 'http://localhost:3000';
const GH_CLIENT_ID = 'gh_test_client_id_123';
const GH_CLIENT_SECRET = 'gh_super_secret_value_never_leak_987';

function extractCookieValue(res: Response, name: string): string | undefined {
  const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''];
  for (const header of cookies) {
    const match = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

function mockGitHubFetch(options: {
  tokenStatus?: number;
  tokenBody?: unknown;
  userStatus?: number;
  userBody?: unknown;
  emailsStatus?: number;
  emailsBody?: unknown;
  onTokenBody?: (body: string) => void;
  onApiHeaders?: (headers: HeadersInit | undefined) => void;
}) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://github.com/login/oauth/access_token') {
      options.onTokenBody?.(String(init?.body ?? ''));
      return new Response(JSON.stringify(options.tokenBody ?? { access_token: 'gho_test_access_token_secret' }), {
        status: options.tokenStatus ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://api.github.com/user') {
      options.onApiHeaders?.(init?.headers);
      return new Response(
        JSON.stringify(
          options.userBody ?? {
            id: 424242,
            login: 'octodev',
            name: 'Octo Developer',
            avatar_url: 'https://avatars.githubusercontent.com/u/424242?v=4',
          }
        ),
        {
          status: options.userStatus ?? 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    if (url === 'https://api.github.com/user/emails') {
      options.onApiHeaders?.(init?.headers);
      return new Response(
        JSON.stringify(
          options.emailsBody ?? [
            { email: 'unverified@example.com', primary: true, verified: false },
            { email: 'octo@example.com', primary: false, verified: true },
          ]
        ),
        {
          status: options.emailsStatus ?? 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
}

describe('GitHub OAuth Sign-In', () => {
  beforeEach(() => {
    redisUserStore.resetStore();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('GITHUB_CLIENT_ID', GH_CLIENT_ID);
    vi.stubEnv('GITHUB_CLIENT_SECRET', GH_CLIENT_SECRET);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    redisUserStore.resetStore();
  });

  it('fails closed (503) when GITHUB_CLIENT_ID or GITHUB_CLIENT_SECRET is unset and exposes provider flags safely', async () => {
    vi.stubEnv('GITHUB_CLIENT_ID', '');
    vi.stubEnv('GITHUB_CLIENT_SECRET', '');
    expect(isGitHubOAuthConfigured()).toBe(false);

    const providersOff = await providersRoute();
    const providersOffJson = await providersOff.json();
    expect(providersOffJson).toEqual({
      success: true,
      providers: { google: true, github: false, passkeys: true },
    });
    expect(JSON.stringify(providersOffJson)).not.toContain(GH_CLIENT_ID);
    expect(JSON.stringify(providersOffJson)).not.toContain(GH_CLIENT_SECRET);

    const startOff = await githubStartRoute(new NextRequest(`${ORIGIN}/api/auth/github/start`));
    expect(startOff.status).toBe(503);
    expect((await startOff.json()).code).toBe('oauth_unavailable');

    const cbOff = await githubCallbackRoute(new NextRequest(`${ORIGIN}/api/auth/github/callback?code=abc&state=xyz`));
    expect(cbOff.status).toBe(307);
    expect(cbOff.headers.get('location')).toBe(`${ORIGIN}/auth?error=oauth_unavailable`);

    // Partial configuration must also fail closed
    vi.stubEnv('GITHUB_CLIENT_ID', GH_CLIENT_ID);
    vi.stubEnv('GITHUB_CLIENT_SECRET', '');
    expect(isGitHubOAuthConfigured()).toBe(false);
    expect((await githubStartRoute(new NextRequest(`${ORIGIN}/api/auth/github/start`))).status).toBe(503);

    vi.stubEnv('GITHUB_CLIENT_SECRET', GH_CLIENT_SECRET);
    expect(isGitHubOAuthConfigured()).toBe(true);
    const providersOn = await (await providersRoute()).json();
    expect(providersOn.providers.github).toBe(true);
    expect(JSON.stringify(providersOn)).not.toContain(GH_CLIENT_ID);
    expect(JSON.stringify(providersOn)).not.toContain(GH_CLIENT_SECRET);
  });

  it('starts GitHub OAuth with PKCE S256, CSRF state cookie, and supports JSON response mode', async () => {
    const startRes = await githubStartRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/start?acceptedTermsVersion=${TERMS_VERSION}`)
    );
    expect(startRes.status).toBe(307);
    const location = startRes.headers.get('location')!;
    const authUrl = new URL(location);
    expect(authUrl.origin).toBe('https://github.com');
    expect(authUrl.pathname).toBe('/login/oauth/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe(GH_CLIENT_ID);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/github/callback`);
    expect(authUrl.searchParams.get('scope')).toBe('read:user user:email');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();

    const setCookie = startRes.headers.get('set-cookie')!;
    expect(setCookie).toContain(`${GITHUB_OAUTH_STATE_COOKIE_NAME}=${authUrl.searchParams.get('state')}`);
    expect(setCookie).toContain('Path=/api/auth/github');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const jsonRes = await githubStartRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/start`, {
        headers: { accept: 'application/json' },
      })
    );
    expect(jsonRes.status).toBe(200);
    const jsonBody = await jsonRes.json();
    expect(jsonBody.success).toBe(true);
    expect(jsonBody.url).toContain('https://github.com/login/oauth/authorize?');

    const outdatedRes = await githubStartRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/start?acceptedTermsVersion=2020-01-01`)
    );
    expect(outdatedRes.status).toBe(400);
    expect((await outdatedRes.json()).code).toBe('terms_outdated');
  });

  it('blocks CSRF state mismatch, single-use replay, and cross-provider Google/GitHub state confusion', async () => {
    const startRes = await githubStartRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/start?acceptedTermsVersion=${TERMS_VERSION}`)
    );
    const state = new URL(startRes.headers.get('location')!).searchParams.get('state')!;

    // Missing cookie -> invalid_oauth_state
    const noCookie = await githubCallbackRoute(new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c1&state=${state}`));
    expect(noCookie.headers.get('location')).toBe(`${ORIGIN}/auth?error=invalid_oauth_state`);

    // Mismatched cookie -> invalid_oauth_state
    const wrongCookie = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c1&state=${state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=wrong_state` },
      })
    );
    expect(wrongCookie.headers.get('location')).toBe(`${ORIGIN}/auth?error=invalid_oauth_state`);

    // Cross-provider: GitHub state replayed against Google callback is rejected
    const googleCross = await googleCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/google/callback?code=mock_code_${state}&state=${state}`, {
        headers: { cookie: `${OAUTH_STATE_COOKIE_NAME}=${state}` },
      })
    );
    expect(googleCross.headers.get('location')).toBe(`${ORIGIN}/auth?error=invalid_oauth_state`);

    // Cross-provider: Google state replayed against GitHub callback is rejected
    const googleSession = await createOAuthSession({ provider: 'google', acceptedTermsVersion: TERMS_VERSION });
    const githubCross = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c1&state=${googleSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${googleSession.state}` },
      })
    );
    expect(githubCross.headers.get('location')).toBe(`${ORIGIN}/auth?error=invalid_oauth_state`);

    // Replay of an already-consumed GitHub state is rejected
    const ghSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    mockGitHubFetch({});
    const first = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=valid_code&state=${ghSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${ghSession.state}` },
      })
    );
    expect(first.headers.get('location')).toBe(`${ORIGIN}/dashboard`);

    const replay = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=valid_code&state=${ghSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${ghSession.state}` },
      })
    );
    expect(replay.headers.get('location')).toBe(`${ORIGIN}/auth?error=invalid_oauth_state`);
  });

  it('requires a verified GitHub email, prefers primary+verified, sends PKCE verifier, and leaks no secrets on error', async () => {
    let capturedTokenBody = '';
    const capturedAcceptHeaders: string[] = [];

    // Prefers primary + verified over other verified entries
    mockGitHubFetch({
      emailsBody: [
        { email: 'secondary@example.com', primary: false, verified: true },
        { email: 'primary-verified@example.com', primary: true, verified: true },
      ],
      onTokenBody: (body) => {
        capturedTokenBody = body;
      },
      onApiHeaders: (headers) => {
        if (headers && !Array.isArray(headers)) {
          const rec = headers as Record<string, string>;
          if (rec.Accept) capturedAcceptHeaders.push(rec.Accept);
        }
      },
    });

    const profile = await exchangeGitHubCode('code_123', `${ORIGIN}/api/auth/github/callback`, 'pkce_verifier_abc');
    expect(profile).toEqual({
      id: '424242',
      email: 'primary-verified@example.com',
      name: 'Octo Developer',
      avatarUrl: 'https://avatars.githubusercontent.com/u/424242?v=4',
      emailVerified: true,
    });
    expect(capturedTokenBody).toContain('code_verifier=pkce_verifier_abc');
    expect(capturedAcceptHeaders).toEqual(['application/vnd.github+json', 'application/vnd.github+json']);

    // Refuses unverified emails fail-closed
    vi.restoreAllMocks();
    mockGitHubFetch({
      emailsBody: [{ email: 'unverified@example.com', primary: true, verified: false }],
    });
    await expect(
      exchangeGitHubCode('code_unverified', `${ORIGIN}/api/auth/github/callback`, 'pkce_verifier_abc')
    ).rejects.toThrow(/no verified email/i);

    // Zero secret leakage when token endpoint fails
    vi.restoreAllMocks();
    mockGitHubFetch({
      tokenStatus: 401,
      tokenBody: { error: `bad_verification_code client_secret=${GH_CLIENT_SECRET}` },
    });
    let thrownMessage = '';
    try {
      await exchangeGitHubCode('bad_code', `${ORIGIN}/api/auth/github/callback`, 'pkce_verifier_abc');
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    expect(thrownMessage).toContain('401');
    expect(thrownMessage).not.toContain(GH_CLIENT_SECRET);
  });

  it('enforces terms, disposable-email checks, no-account-takeover linking, 2FA gate, and account erasure cleanup', async () => {
    // 1. New user without accepted terms -> terms_required
    const noTerms = await createOAuthSession({ provider: 'github' });
    mockGitHubFetch({
      userBody: { id: 1001, login: 'newuser', name: 'New User' },
      emailsBody: [{ email: 'newuser@example.com', primary: true, verified: true }],
    });
    const noTermsRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c1&state=${noTerms.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${noTerms.state}` },
      })
    );
    expect(noTermsRes.headers.get('location')).toBe(`${ORIGIN}/auth?tab=register&error=terms_required`);
    expect(await redisUserStore.findByEmail('newuser@example.com')).toBeNull();

    // 2. Disposable email refused on new sign-up
    const dispSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 1002, login: 'throwaway', name: 'Throwaway' },
      emailsBody: [{ email: 'burner@mailinator.com', primary: true, verified: true }],
    });
    const dispRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c2&state=${dispSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${dispSession.state}` },
      })
    );
    expect(dispRes.headers.get('location')).toBe(`${ORIGIN}/auth?error=disposable_email`);
    expect(await redisUserStore.findByEmail('burner@mailinator.com')).toBeNull();

    // 3. New GitHub account creation + returning sign-in by githubId even if email changes
    const createSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 2001, login: 'alicegh', name: 'Alice GitHub' },
      emailsBody: [{ email: 'alice.gh@example.com', primary: true, verified: true }],
    });
    const createRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c3&state=${createSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${createSession.state}` },
      })
    );
    expect(createRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    const createdRecord = await redisUserStore.findByGithubId('2001');
    expect(createdRecord).not.toBeNull();
    expect(createdRecord?.provider).toBe('github');
    expect(createdRecord?.emailVerified).toBe(true);
    // sanitizeUser must not leak githubId
    expect('githubId' in redisUserStore.sanitizeUser(createdRecord!)).toBe(false);

    // Returning sign-in with same githubId but a different GitHub email still resolves same user
    const returnSession = await createOAuthSession({ provider: 'github' });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 2001, login: 'alicegh', name: 'Alice GitHub' },
      emailsBody: [{ email: 'alice.newemail@example.com', primary: true, verified: true }],
    });
    const returnRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c4&state=${returnSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${returnSession.state}` },
      })
    );
    expect(returnRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    const sessionToken = extractCookieValue(returnRes, 'easyconvert_session');
    expect(sessionToken).toBeTruthy();
    const sessionUser = await getSessionFromRequest(
      new NextRequest(`${ORIGIN}/api/auth/me`, { headers: { cookie: `easyconvert_session=${sessionToken}` } })
    );
    expect(sessionUser?.id).toBe(createdRecord!.id);

    // 4. TOTP 2FA gate on GitHub OAuth sign-in
    const totpSecret = generateTotpSecret();
    await redisUserStore.updateUser(createdRecord!.id, {
      twoFactorEnabled: true,
      twoFactorSecret: sealTotpSecret(totpSecret, createdRecord!.id),
    });
    const twoFaSession = await createOAuthSession({ provider: 'github' });
    const twoFaRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c5&state=${twoFaSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${twoFaSession.state}` },
      })
    );
    expect(twoFaRes.headers.get('location')).toBe(`${ORIGIN}/auth?twoFactor=1`);
    expect(extractCookieValue(twoFaRes, TWO_FACTOR_CHALLENGE_COOKIE_NAME)).toBeTruthy();
    expect(extractCookieValue(twoFaRes, 'easyconvert_session')).toBeUndefined();

    // 5. Account erasure purges githubId index cleanly
    const plan = await planAccountErasure(createdRecord!.id);
    expect(plan).toBeDefined();
    await eraseAccount(plan!, { drainMs: 0 });
    expect(await redisUserStore.findByGithubId('2001')).toBeNull();
    expect(await redisUserStore.findById(createdRecord!.id)).toBeNull();

    // 6. No silent account takeover on established email+password account
    const { hash, salt, iterations } = await hashPassword('StrongPassword123!');
    const victim = await redisUserStore.createUser({
      email: 'victim@example.com',
      name: 'Victim User',
      provider: 'email',
      passwordHash: hash,
      salt,
      passwordIterations: iterations,
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    const takeoverSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 3001, login: 'attacker', name: 'Attacker' },
      emailsBody: [{ email: 'victim@example.com', primary: true, verified: true }],
    });
    const takeoverRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c6&state=${takeoverSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${takeoverSession.state}` },
      })
    );
    expect(takeoverRes.headers.get('location')).toBe(
      `${ORIGIN}/auth?error=account_linking_required&email=victim%40example.com`
    );
    expect((await redisUserStore.findById(victim.id))?.githubId).toBeUndefined();

    // 7. Explicit authenticated linking succeeds and preserves password provider
    const victimSessionCookie = createSessionCookie(createSessionToken(redisUserStore.sanitizeUser(victim))).split(';')[0]!;
    const linkSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    const linkRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c7&state=${linkSession.state}`, {
        headers: {
          cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${linkSession.state}; ${victimSessionCookie}`,
        },
      })
    );
    expect(linkRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    const linkedVictim = await redisUserStore.findById(victim.id);
    expect(linkedVictim?.githubId).toBe('3001');
    expect(linkedVictim?.provider).toBe('email');
    expect(await redisUserStore.findByGithubId('3001')).toMatchObject({ id: victim.id });

    // 8. Unverified squatter handover wipes squatter password & 2FA and links GitHub
    const squatter = await redisUserStore.createUser({
      email: 'squatted@example.com',
      name: 'Squatter',
      provider: 'email',
      passwordHash: hash,
      salt,
      passwordIterations: iterations,
      emailVerified: false,
      acceptedTermsVersion: TERMS_VERSION,
    });
    const handoverSession = await createOAuthSession({ provider: 'github', acceptedTermsVersion: TERMS_VERSION });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 4001, login: 'realowner', name: 'Real Owner' },
      emailsBody: [{ email: 'squatted@example.com', primary: true, verified: true }],
    });
    const handoverRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c8&state=${handoverSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${handoverSession.state}` },
      })
    );
    expect(handoverRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    const handedOver = await redisUserStore.findById(squatter.id);
    expect(handedOver?.provider).toBe('github');
    expect(handedOver?.githubId).toBe('4001');
    expect(handedOver?.passwordHash).toBe('');
    expect(handedOver?.emailVerified).toBe(true);
  });

  it('prevents email-change verification bypass on githubId match and enforces purgingAt/erasingAt guards on linkGithubId', async () => {
    // Blocker #2 regression: changing account email to an unowned address must NOT be marked verified by a GitHub login for another address
    const user = await redisUserStore.createUser({
      email: 'owner@example.com',
      name: 'Owner',
      provider: 'github',
      githubId: '9901',
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    expect(await redisUserStore.changeEmail(user.id, 'unowned@company.test')).toBe('ok');
    expect((await redisUserStore.findById(user.id))?.emailVerified).toBe(false);

    const sessionCookie = createSessionCookie(createSessionToken(redisUserStore.sanitizeUser((await redisUserStore.findById(user.id))!))).split(';')[0]!;
    const mismatchSession = await createOAuthSession({ provider: 'github' });
    mockGitHubFetch({
      userBody: { id: 9901, login: 'ownergh', name: 'Owner' },
      emailsBody: [{ email: 'owner@example.com', primary: true, verified: true }],
    });
    const mismatchRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c_mismatch&state=${mismatchSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${mismatchSession.state}; ${sessionCookie}` },
      })
    );
    expect(mismatchRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    expect((await redisUserStore.findById(user.id))?.emailVerified).toBe(false);

    // Confirming when GitHub DOES return the exact matching verified email succeeds
    const matchSession = await createOAuthSession({ provider: 'github' });
    vi.restoreAllMocks();
    mockGitHubFetch({
      userBody: { id: 9901, login: 'ownergh', name: 'Owner' },
      emailsBody: [{ email: 'unowned@company.test', primary: true, verified: true }],
    });
    const matchRes = await githubCallbackRoute(
      new NextRequest(`${ORIGIN}/api/auth/github/callback?code=c_match&state=${matchSession.state}`, {
        headers: { cookie: `${GITHUB_OAUTH_STATE_COOKIE_NAME}=${matchSession.state}; ${sessionCookie}` },
      })
    );
    expect(matchRes.headers.get('location')).toBe(`${ORIGIN}/dashboard`);
    expect((await redisUserStore.findById(user.id))?.emailVerified).toBe(true);

    // Blocker #5 regression: LINK_GITHUB_LUA_SCRIPT & in-memory linkGithubId refuse purgingAt (with emailVerified: true) and erasingAt
    expect(LINK_GITHUB_LUA_SCRIPT).toContain('if user["erasingAt"] ~= nil then');
    expect(LINK_GITHUB_LUA_SCRIPT).toContain('if user["purgingAt"] ~= nil and updates["emailVerified"] == true then');

    const erasingUser = await redisUserStore.createUser({
      email: 'erasing@example.com',
      name: 'Erasing',
      provider: 'email',
      emailVerified: true,
      acceptedTermsVersion: TERMS_VERSION,
    });
    await redisUserStore.updateUser(erasingUser.id, { erasingAt: Date.now() });
    expect(await redisUserStore.linkGithubId(erasingUser.id, '9902', { emailVerified: true })).toBe('missing');
    expect(await redisUserStore.findByGithubId('9902')).toBeNull();

    const purgingUser = await redisUserStore.createUser({
      email: 'purging@example.com',
      name: 'Purging',
      provider: 'email',
      emailVerified: false,
      acceptedTermsVersion: TERMS_VERSION,
    });
    await redisUserStore.updateUser(purgingUser.id, { purgingAt: Date.now() });
    expect(await redisUserStore.linkGithubId(purgingUser.id, '9903', { emailVerified: true })).toBe('missing');
    expect(await redisUserStore.findByGithubId('9903')).toBeNull();
  });
});
