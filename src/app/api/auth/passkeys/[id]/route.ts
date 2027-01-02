import { NextRequest, NextResponse } from 'next/server';
import { authStoreUnavailableRefusal, codedRefusal, serverFault } from '@/lib/api/problem-details';
import { deletePasskey, listPasskeysForUser } from '@/lib/auth/passkey-store';
import { redisUserStore } from '@/lib/auth/redis-user-store';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { AuthStoreUnavailableError } from '@/lib/auth/store-unavailable';
import type { UserRecord } from '@/lib/auth/types';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/auth/passkeys/[id]');

export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ id: string }>;
}

function hasOtherAuthMethod(record: UserRecord, passkeyCount: number): boolean {
  if (passkeyCount > 1) return true;
  if (Boolean(record.passwordHash) && Boolean(record.salt)) return true;
  if (record.provider === 'google' || record.provider === 'github' || Boolean(record.githubId)) return true;
  return false;
}

/** Deletes a passkey owned by the signed-in user, preventing accidental account lockout when it is the sole credential. */
export async function DELETE(req: NextRequest, context: RouteContext) {
  const session = await readSessionOrRefusal(req);
  if ('refused' in session) return session.refused;
  if (!session.user) {
    return codedRefusal(401, undefined, 'Unauthorized: sign in to delete a passkey.');
  }

  const { id } = await context.params;
  if (!id || id.length > 2048) {
    return codedRefusal(404, undefined, 'Passkey not found.');
  }

  try {
    const record = await redisUserStore.findById(session.user.id);
    if (!record) return codedRefusal(404, undefined, 'Account not found.');

    const passkeys = await listPasskeysForUser(record.id);
    const owned = passkeys.find((pk) => pk.id === id);
    if (!owned) {
      return codedRefusal(404, undefined, 'Passkey not found.');
    }

    if (!hasOtherAuthMethod(record, passkeys.length)) {
      return codedRefusal(
        400,
        undefined,
        'Cannot remove your only sign-in method. Add another passkey or sign-in method first.'
      );
    }

    const removed = await deletePasskey(record.id, id);
    if (!removed) {
      return codedRefusal(404, undefined, 'Passkey not found.');
    }

    log.info('auth_audit', { event: 'passkey.deleted', userId: record.id });
    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    if (err instanceof AuthStoreUnavailableError) return authStoreUnavailableRefusal(err);
    return serverFault('auth/passkeys/[id]', err, 'Failed to delete passkey.');
  }
}
