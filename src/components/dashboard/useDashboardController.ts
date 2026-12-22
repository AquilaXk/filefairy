import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from '#intl';
import { useRouter } from '@/i18n/navigation';
import type { User } from '@/lib/auth/types';
import type { ApiKey, ApiKeyScope, ChargeEntry, QuotaUsage } from '@/lib/api-keys/types';
import type { DashboardSnapshot } from '@/lib/dashboard/snapshot-types';
import type { ApiKeysPanelActions, ApiKeysPanelState } from './ApiKeysPanel';
import {
  resolveExpiryTimestamp,
  type DashboardTab,
  type KeyExpiryOption,
} from './dashboard-types';
import { useFilesAndDlqController } from './useDashboardResources';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { applySessionChange } from '@/lib/viewer-plan';
import { useDashboardErrorWording } from '../i18n/error-wording';
import { useReadSequence } from './useReadSequence';
import { TERMS_VERSION } from '@/lib/legal/documents';
import { assertNever } from '@/lib/type-guards';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { useApiKeyEditAndRotate } from '@/hooks/useApiKeyEditAndRotate';
import { useDashboardAutomation } from '@/hooks/useDashboardAutomation';
import { useDashboardIntegrations } from '@/hooks/useDashboardIntegrations';
import { useDashboardJobs } from '@/hooks/useDashboardJobs';
import { useRecordDelete } from './useRecordDelete';

/** The body of a key creation, or why there is none; `defaultName` names a key the form left unnamed. */
export function buildKeyCreationRequest(
  newKeyName: string,
  selectedScopes: ApiKeyScope[],
  keyExpiry: KeyExpiryOption,
  nowMs: number,
  defaultName: string,
  sandbox = false
):
  | { ok: true; body: { name: string; scopes: ApiKeyScope[]; expiresAt?: number; sandbox?: boolean } }
  | { ok: false; error: 'noScopes' } {
  if (selectedScopes.length === 0) return { ok: false, error: 'noScopes' };
  return {
    ok: true,
    body: {
      name: newKeyName || defaultName,
      scopes: selectedScopes,
      expiresAt: resolveExpiryTimestamp(keyExpiry, nowMs),
      ...(sandbox ? { sandbox: true } : {}),
    },
  };
}

/** A successful answer of a dashboard route that carries `field`. */
function isSuccess<Field extends string>(data: unknown, field: Field): data is { success: true } & Record<Field, unknown> {
  return typeof data === 'object' && data !== null && 'success' in data && data.success === true && field in data;
}

function useClipboardCopyStatus() {
  const { copiedKey, copyText } = useCopyFeedback(2000);
  const copyToClipboard = useCallback(
    (text: string) => {
      void copyText(text, 'secret');
    },
    [copyText]
  );
  return { copiedKey: copiedKey !== null, copyToClipboard };
}

type KeyCreationState =
  | { readonly phase: 'closed' }
  | { readonly phase: 'editing' }
  | { readonly phase: 'generating' }
  | { readonly phase: 'created'; readonly secretKey: string; readonly graceExpiresAt?: number };

type KeyDeleteDialogState =
  | { readonly phase: 'closed' }
  | { readonly phase: 'confirming'; readonly keyId: string }
  | { readonly phase: 'error'; readonly keyId: string; readonly message: string };

type DashboardSessionState =
  | { readonly phase: 'loading' }
  | { readonly phase: 'authenticated'; readonly user: User }
  | { readonly phase: 'unauthenticated' };

function projectKeyCreation(state: KeyCreationState): {
  showGenerateForm: boolean;
  isGeneratingKey: boolean;
  generatedSecret: string | null;
  generatedGraceExpiresAt?: number;
} {
  switch (state.phase) {
    case 'closed':
      return { showGenerateForm: false, isGeneratingKey: false, generatedSecret: null };
    case 'editing':
      return { showGenerateForm: true, isGeneratingKey: false, generatedSecret: null };
    case 'generating':
      return { showGenerateForm: true, isGeneratingKey: true, generatedSecret: null };
    case 'created':
      return {
        showGenerateForm: false,
        isGeneratingKey: false,
        generatedSecret: state.secretKey,
        generatedGraceExpiresAt: state.graceExpiresAt,
      };
    default:
      return assertNever(state);
  }
}

function projectKeyDeleteDialog(state: KeyDeleteDialogState): {
  deletingKeyId: string | null;
  deleteKeyError: string | null;
} {
  switch (state.phase) {
    case 'closed':
      return { deletingKeyId: null, deleteKeyError: null };
    case 'confirming':
      return { deletingKeyId: state.keyId, deleteKeyError: null };
    case 'error':
      return { deletingKeyId: state.keyId, deleteKeyError: state.message };
    default:
      return assertNever(state);
  }
}

function projectDashboardSession(state: DashboardSessionState): { user: User | null; loading: boolean } {
  switch (state.phase) {
    case 'loading':
      return { user: null, loading: true };
    case 'authenticated':
      return { user: state.user, loading: false };
    case 'unauthenticated':
      return { user: null, loading: false };
    default:
      return assertNever(state);
  }
}

export function useApiKeysController(
  enabled: boolean,
  onReportError: (error: string | null) => void,
  initial?: Pick<DashboardSnapshot, 'keys' | 'quota' | 'charges'>
) {
  const t = useTranslations('dashboard.errors');
  const tKeys = useTranslations('dashboard.keys');
  const problemWording = useDashboardErrorWording();
  const readWording = useDashboardErrorWording({ untypedRefusal: 'action' });
  const [apiKeys, setApiKeys] = useState<ApiKey[]>((initial?.keys as ApiKey[] | undefined) ?? []);
  const [quota, setQuota] = useState<QuotaUsage | null>(initial?.quota ?? null);
  const [charges, setCharges] = useState<ChargeEntry[]>(initial?.charges ?? []);
  const [newKeyName, setNewKeyName] = useState('');
  const [creationState, setCreationState] = useState<KeyCreationState>({ phase: 'closed' });
  const [deleteDialog, setDeleteDialog] = useState<KeyDeleteDialogState>({ phase: 'closed' });
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>([
    'convert:write',
    'convert:read',
    'storage:download',
  ]);
  const [keyExpiry, setKeyExpiry] = useState<KeyExpiryOption>('30d');
  const [sandbox, setSandbox] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const { copiedKey, copyToClipboard } = useClipboardCopyStatus();
  const keysReads = useReadSequence();

  const fetchKeysAndQuota = useCallback(async () => {
    const isLatest = keysReads.begin();
    try {
      const [keysRes, quotaRes] = await Promise.all([
        fetch('/api/keys'),
        fetch('/api/keys/usage'),
      ]);
      const [keysData, quotaData]: unknown[] = await Promise.all([
        keysRes.json().catch(() => null),
        quotaRes.json().catch(() => null),
      ]);
      if (!isLatest()) return;
      if (!keysRes.ok) onReportError(readWording(keysData, keysRes.status, t('loadKeys')));
      else if (isSuccess(keysData, 'keys')) setApiKeys(keysData.keys as ApiKey[]);
      if (quotaRes.ok && isSuccess(quotaData, 'usage')) {
        setQuota(quotaData.usage as QuotaUsage);
        const answered = quotaData as { charges?: unknown };
        if (Array.isArray(answered.charges)) setCharges(answered.charges as ChargeEntry[]);
      }
    } catch (error) {
      warnBrowserFailure('Reading the API keys failed', error);
      if (isLatest()) onReportError(t('loadKeysNetwork'));
    }
  }, [keysReads, onReportError, readWording, t]);

  // The read runs when the dashboard is enabled, not again when the zone switch after hydration renews the wording.
  const fetchKeysAndQuotaRef = useRef(fetchKeysAndQuota);
  fetchKeysAndQuotaRef.current = fetchKeysAndQuota;
  // The server rendered the keys and the usage when it had them; the read then waits for the first tab opening or return.
  const seeded = initial?.keys !== undefined && initial.quota !== undefined;
  useEffect(() => {
    if (enabled && !seeded) void fetchKeysAndQuotaRef.current();
  }, [enabled, seeded]);

  const handleGenerateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const request = buildKeyCreationRequest(newKeyName, selectedScopes, keyExpiry, Date.now(), tKeys('defaultName'), sandbox);
    if (!request.ok) {
      onReportError(t(request.error));
      return;
    }
    setCreationState({ phase: 'generating' });
    onReportError(null);
    try {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...request.body, ...(acceptedTerms ? { acceptedTermsVersion: TERMS_VERSION } : {}) }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (
        res.ok &&
        data &&
        typeof data === 'object' &&
        'success' in data &&
        data.success &&
        'secretKey' in data &&
        typeof data.secretKey === 'string'
      ) {
        setCreationState({ phase: 'created', secretKey: data.secretKey });
        setNewKeyName('');
        setSandbox(false);
        await fetchKeysAndQuota();
        return;
      }
      onReportError(problemWording(data, res.status, t('createKey')));
      setCreationState({ phase: 'editing' });
    } catch (error) {
      warnBrowserFailure('Creating an API key failed', error);
      onReportError(t('createKeyNetwork'));
      setCreationState({ phase: 'editing' });
    }
  };

  // A deleted key leaves the list with the read that follows; one the server no longer knows leaves it at once. Either way the dialog
  // of that key closes; a failure stays in it, worded there, so that the person can try again.
  const keyDelete = useRecordDelete({
    url: (id) => `/api/keys/${id}`,
    goneSentence: t('deleteKeyGone'),
    failedSentence: t('deleteKey'),
    networkSentence: t('deleteKeyNetwork'),
    warnNetworkFailure: (error) => warnBrowserFailure('Deleting an API key failed', error),
    onReportError,
    onRemoved: (id, wasGone) => {
      if (wasGone) setApiKeys((prev) => prev.filter((key) => key.id !== id));
      setDeleteDialog((current) => (current.phase !== 'closed' && current.keyId === id ? { phase: 'closed' } : current));
    },
    refetch: fetchKeysAndQuota,
  });

  const handleToggleScope = (scope: ApiKeyScope, checked: boolean) => {
    setSelectedScopes((prev) => {
      if (checked) return prev.includes(scope) ? prev : [...prev, scope];
      return prev.filter((s) => s !== scope);
    });
  };

  const keyEditRotate = useApiKeyEditAndRotate({
    fetchKeysAndQuota,
    onRotatedSecret: (secretKey, graceExpiresAt) => {
      setCreationState({ phase: 'created', secretKey, graceExpiresAt });
    },
  });

  const { showGenerateForm, isGeneratingKey, generatedSecret, generatedGraceExpiresAt } = projectKeyCreation(creationState);
  const { deletingKeyId, deleteKeyError } = projectKeyDeleteDialog(deleteDialog);

  const state: ApiKeysPanelState = {
    apiKeys, quota, charges, newKeyName, generatedSecret, generatedGraceExpiresAt, isGeneratingKey,
    showGenerateForm, copiedKey, deletingKeyId, deleteKeyError,
    editingKeyId: keyEditRotate.editingKeyId,
    editKeyError: keyEditRotate.editError,
    editKeyPending: keyEditRotate.editPending,
    rotatingKeyId: keyEditRotate.rotatingKeyId,
    rotateKeyError: keyEditRotate.rotateError,
    rotateKeyPending: keyEditRotate.rotatePending,
    sandbox,
    selectedScopes, keyExpiry, acceptedTerms,
    deleteKeyPending: deletingKeyId !== null && keyDelete.pendingIds.includes(deletingKeyId),
  };

  const actions: ApiKeysPanelActions = {
    onOpenGenerateForm: () => setCreationState({ phase: 'editing' }),
    onCloseGenerateForm: () => setCreationState({ phase: 'closed' }),
    onDismissGeneratedSecret: () => setCreationState({ phase: 'closed' }),
    onNameChange: setNewKeyName,
    onToggleScope: handleToggleScope,
    onExpiryChange: setKeyExpiry,
    onSandboxChange: setSandbox,
    onAcceptedTermsChange: setAcceptedTerms,
    onGenerateKey: (event) => { void handleGenerateKey(event); },
    onRequestDelete: (id) => {
      setDeleteDialog(id === null ? { phase: 'closed' } : { phase: 'confirming', keyId: id });
    },
    onConfirmDelete: (id) => {
      void keyDelete.remove(id, false).then((errorMessage) => {
        if (errorMessage !== null) {
          setDeleteDialog({ phase: 'error', keyId: id, message: errorMessage });
        }
      });
    },
    onRequestEdit: keyEditRotate.requestEdit,
    onConfirmEdit: (id, payload) => {
      void keyEditRotate.confirmEdit(id, payload);
    },
    onRequestRotate: keyEditRotate.requestRotate,
    onConfirmRotate: (id, gracePeriodSeconds) => {
      void keyEditRotate.confirmRotate(id, gracePeriodSeconds);
    },
    onCopy: copyToClipboard,
  };

  return { state, actions, copyToClipboard, refresh: fetchKeysAndQuota };
}

const VALID_DASHBOARD_TABS: ReadonlySet<string> = new Set<DashboardTab>([
  'api',
  'files',
  'dlq',
  'automation',
  'integrations',
  'usage',
  'security',
]);

function parseDashboardTab(raw: string | null | undefined): DashboardTab {
  return raw && VALID_DASHBOARD_TABS.has(raw) ? (raw as DashboardTab) : 'api';
}

function initialDashboardSession(initial?: DashboardSnapshot): DashboardSessionState {
  if (initial?.user) return { phase: 'authenticated', user: initial.user };
  if (initial) return { phase: 'unauthenticated' };
  return { phase: 'loading' };
}

export function useDashboardController(initial?: DashboardSnapshot) {
  const t = useTranslations('dashboard.errors');
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const searchParams = useSearchParams();
  const requestedTab = searchParams?.get('tab');
  const [session, setSession] = useState<DashboardSessionState>(() => initialDashboardSession(initial));
  const [activeTab, setActiveTab] = useState<DashboardTab>(() => parseDashboardTab(requestedTab));
  const [actionError, setActionError] = useState<string | null>(null);

  const reportError = useCallback((error: string | null) => setActionError(error), []);
  const clearActionError = useCallback(() => setActionError(null), []);

  const fetchProfile = useCallback(async () => {
    const signOutAndLeave = () => {
      setSession((prev) => (prev.phase === 'unauthenticated' ? prev : { phase: 'unauthenticated' }));
      routerRef.current.push('/auth');
    };
    try {
      const res = await fetch('/api/auth/me');
      // A store that cannot answer is not a signed-out person: keep the page waiting instead of sending them to sign in.
      if (res.status === 401 || res.status === 403) {
        signOutAndLeave();
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (data.success && data.user) {
        setSession({ phase: 'authenticated', user: data.user });
      } else {
        signOutAndLeave();
      }
    } catch (error) {
      warnBrowserFailure('Reading the dashboard session failed', error);
    }
  }, []);

  const { user, loading } = projectDashboardSession(session);

  // The server read the session for the first paint; only a page it could not read for asks for it here.
  const hasInitialUser = initial !== undefined;
  useEffect(() => {
    if (!hasInitialUser) void fetchProfile();
  }, [fetchProfile, hasInitialUser]);

  const handleLogout = async () => {
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      // A sign-out the server refused leaves the session, so the header keeps the account until the page is read again.
      if (res.ok) applySessionChange(null);
    } catch (error) {
      warnBrowserFailure('Signing out failed', error);
      setActionError(t('signOutNetwork'));
    }
    router.push('/auth');
    router.refresh();
  };

  const keys = useApiKeysController(Boolean(user), reportError, initial);
  const filesAndDlq = useFilesAndDlqController(Boolean(user), reportError, initial);
  const jobs = useDashboardJobs(Boolean(user) && activeTab === 'files', reportError);
  const automation = useDashboardAutomation(Boolean(user) && activeTab === 'automation', reportError);
  const integrations = useDashboardIntegrations(Boolean(user) && activeTab === 'integrations', reportError);

  // A conversion made through the API changes the usage, the files and the failed webhooks without this page knowing,
  // so a tab reads its data again when it opens, and the summary and the badges when the person comes back to the page.
  const readers: Record<DashboardTab, () => Promise<void>> = {
    api: keys.refresh,
    usage: keys.refresh,
    files: filesAndDlq.fetchUserFiles,
    dlq: async () => {
      await Promise.all([filesAndDlq.fetchDlqEntries(), filesAndDlq.refreshWebhooks()]);
    },
    automation: async () => undefined,
    integrations: async () => undefined,
    security: async () => undefined,
  };
  const readersRef = useRef({
    ...readers,
    all: [keys.refresh, filesAndDlq.fetchUserFiles, filesAndDlq.fetchDlqEntries, filesAndDlq.refreshWebhooks],
  });
  readersRef.current = {
    ...readers,
    all: [keys.refresh, filesAndDlq.fetchUserFiles, filesAndDlq.fetchDlqEntries, filesAndDlq.refreshWebhooks],
  };

  const enabled = Boolean(user);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  useEffect(() => {
    if (!enabled) return;
    const refreshAll = () => {
      if (document.visibilityState === 'hidden') return;
      for (const read of readersRef.current.all) void read();
    };
    window.addEventListener('focus', refreshAll);
    document.addEventListener('visibilitychange', refreshAll);
    return () => {
      window.removeEventListener('focus', refreshAll);
      document.removeEventListener('visibilitychange', refreshAll);
    };
  }, [enabled]);

  const selectTab = (tab: DashboardTab) => {
    clearActionError();
    filesAndDlq.setInspectingDlq(null);
    setActiveTab(tab);
    if (enabledRef.current) void readersRef.current[tab]();
  };

  const prevRequestedTabRef = useRef(requestedTab);
  const { setInspectingDlq } = filesAndDlq;
  useEffect(() => {
    if (prevRequestedTabRef.current === requestedTab) return;
    prevRequestedTabRef.current = requestedTab;
    const nextTab = parseDashboardTab(requestedTab);
    clearActionError();
    setInspectingDlq(null);
    setActiveTab(nextTab);
    if (enabledRef.current) void readersRef.current[nextTab]();
  }, [requestedTab, clearActionError, setInspectingDlq]);

  return {
    user, loading, activeTab, selectTab, actionError, clearActionError,
    handleLogout, keys, filesAndDlq, jobs, automation, integrations,
  };
}
