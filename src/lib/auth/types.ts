/** `paid` is an account with package credits or an entitling subscription (docs/policy-decisions.md, entry 285). */
export type UserTier = 'free' | 'paid';

export type AuthProvider = 'email' | 'google' | 'github';

export interface User {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  tier: UserTier;
  /** When a paid `tier` ends, in milliseconds since the epoch; the account is on the free plan from then (a subscription that is canceled at period end). */
  tierUntil?: number;
  provider: AuthProvider;
  createdAt: number;
  updatedAt: number;
  conversionsCount?: number;
  sessionVersion?: number;
  emailVerified?: boolean;
  /** The version of the terms accepted at sign-up (`TERMS_VERSION`); absent on accounts made before it was recorded. */
  acceptedTermsVersion?: string;
  /** Epoch milliseconds when an operator suspended this account; absent when active. */
  suspendedAt?: number;
  /** Sanitized operator reason explaining why the account was suspended. */
  suspendedReason?: string;
  /** Whether sign-in with a password requires a time-based one-time code from an authenticator app. */
  twoFactorEnabled?: boolean;
}

export interface UserRecord extends User {
  passwordHash?: string;
  salt?: string;
  /** The PBKDF2 iterations `passwordHash` was made with; absent on a hash that an earlier release stored (100,000). */
  passwordIterations?: number;
  /** Canonical numeric GitHub account ID bound to this user; never returned to clients (`sanitizeUser`). */
  githubId?: string;
  /**
   * When the address of an email account was first confirmed, in milliseconds since the epoch. Absent on an account that was never
   * confirmed, on one confirmed before this was recorded (`emailVerified` alone says so), and on an OAuth account. Whatever the
   * account holds that is older than this was made before anyone proved the address (`revokeStandingAccess`).
   */
  verifiedAt?: number;
  /** When the purge of unverified accounts claimed the account (`claimUnverifiedForPurge`); from then on its address can no longer be confirmed. */
  purgingAt?: number;
  /** When account erasure claimed the account (`eraseAccount`); while set, background billing webhooks and pollers must not recreate account state. */
  erasingAt?: number;
  /** The Base32 secret of an enabled authenticator app; never returned to clients (`sanitizeUser`). */
  twoFactorSecret?: string;
  /** A secret generated during setup, kept until the first valid code confirms it. */
  twoFactorPendingSecret?: string;
  /** Epoch milliseconds when the pending setup secret was made; stale setups expire. */
  twoFactorPendingAt?: number;
  /** The last accepted TOTP time step, so the same one-time code cannot be replayed at sign-in. */
  twoFactorLastUsedStep?: number;
  /** When the address became unverified after an email change, so the unverified-account purge counts from the change. */
  unverifiedSince?: number;
}

/**
 * Partial user updates passed to `UserStore.updateUser`. Passing `null` for an optional field removes it
 * in both Redis Lua (`cjson.null` -> `nil`) and the in-memory store.
 */
export type UserRecordUpdates = {
  [K in keyof Omit<UserRecord, 'id' | 'email' | 'createdAt'>]?:
    | Omit<UserRecord, 'id' | 'email' | 'createdAt'>[K]
    | null;
};

export interface SessionPayload {
  sub: string;
  email: string;
  name: string;
  tier: UserTier;
  jti?: string;
  iss?: string;
  aud?: string;
  sessionVersion?: number;
  /** Marks a short-lived token that is not a session (the password step of a two-factor sign-in). */
  purpose?: string;
  /** Session version of the account at the password step of a two-factor sign-in. */
  sessionVersionAtChallenge?: number;
  iat: number;
  exp: number;
}

export interface AuthResponse {
  user: User;
  token?: string;
}

export interface GoogleUserInfo {
  id: string;
  email: string;
  name: string;
  picture?: string;
  emailVerified: boolean;
}

export interface GitHubUserInfo {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string;
  emailVerified: boolean;
}

/** Supported WebAuthn COSE public-key algorithms: ES256 (-7), RS256 (-257), EdDSA (-8). */
export type PasskeyAlgorithm = -7 | -257 | -8;

export interface PasskeyRecord {
  /** Base64url-encoded WebAuthn credential ID. */
  id: string;
  userId: string;
  /** Base64url-encoded COSE_Key CBOR bytes. */
  publicKeyCose: string;
  algorithm: PasskeyAlgorithm;
  /** Monotonic WebAuthn authenticator signature counter. */
  counter: number;
  /** User-facing passkey label (at most 64 characters). */
  label: string;
  /** Authenticator transport hints reported at registration. */
  transports?: string[];
  createdAt: number;
  lastUsedAt?: number;
}

/** Client-safe view of a passkey; omits raw COSE public key material and signature counter. */
export interface PublicPasskeySummary {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt?: number;
  transports?: string[];
}
