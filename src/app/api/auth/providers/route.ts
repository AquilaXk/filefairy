import { NextResponse } from 'next/server';
import { isGitHubOAuthConfigured, isGoogleSignInEnabled } from '@/lib/auth/oauth';

export const dynamic = 'force-dynamic';

/** Reports which sign-in methods are enabled on this server without exposing client IDs or secrets. */
export function GET() {
  return NextResponse.json(
    {
      success: true,
      providers: {
        google: isGoogleSignInEnabled(),
        github: isGitHubOAuthConfigured(),
        passkeys: true,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
