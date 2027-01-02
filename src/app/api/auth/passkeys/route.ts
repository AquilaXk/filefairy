import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { listPasskeysForUser, sanitizePasskey } from '@/lib/auth/passkey-store';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';

export const dynamic = 'force-dynamic';

/** Lists the signed-in user's registered passkeys without exposing raw COSE public key material. */
export async function GET(req: NextRequest) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) {
    return codedRefusal(401, undefined, 'Unauthorized: sign in to view your passkeys.');
  }

  try {
    const records = await listPasskeysForUser(session.user.id);
    return NextResponse.json(
      {
        success: true,
        passkeys: records.map(sanitizePasskey),
      },
      { headers: { 'Cache-Control': 'private, no-store' } }
    );
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys', err, 'Failed to list passkeys.');
  }
}
