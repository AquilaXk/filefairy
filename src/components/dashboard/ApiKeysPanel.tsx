import React, { useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from '#intl';
import { Clock, Plus } from 'lucide-react';
import type { ApiKey, ApiKeyScope, ChargeEntry, QuotaUsage } from '@/lib/api-keys/types';
import { CreateApiKeyForm, GeneratedSecretBanner } from './ApiKeyCreateCard';
import { EditApiKeyDialog, RotateApiKeyDialog, type ApiKeyEditPayload } from './ApiKeyDialogs';
import { ApiKeysTable } from './ApiKeysTable';
import { DeleteApiKeyDialog } from './DeleteApiKeyDialog';
import { IntegrationGuide } from './IntegrationGuide';
import { displayedUsage, type KeyExpiryOption } from './dashboard-types';

function QuotaSummaryStrip({ quota }: Readonly<{ quota: QuotaUsage }>) {
  const t = useTranslations('dashboard.quota');
  const format = useFormatter();
  const usedToday = displayedUsage(quota.usedToday, quota.dailyLimit);
  const monthly = quota.period === 'month';
  const pct = quota.dailyLimit > 0 ? (usedToday / quota.dailyLimit) * 100 : 0;
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
      <div className="border-t border-rule pt-5">
        <div className="text-xs font-medium text-ink-3">
          {t(monthly ? 'usedMonth' : 'used')}
        </div>
        <div className="mt-2 flex items-baseline gap-2">
          <span className="text-2xl sm:text-3xl font-semibold tabular-nums text-accent-ink">
            {format.number(usedToday)}
          </span>
          <span className="text-ink-3 text-sm">
            {t('allowed', { limit: quota.dailyLimit })}
          </span>
        </div>
        <div className="mt-3 w-full bg-rule rounded-full h-2 overflow-hidden">
          <div
            className="bg-accent h-2 rounded-full transition-all duration-300"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>

      <div className="border-t border-rule pt-5">
        <div className="text-xs font-medium text-ink-3">
          {t('remaining')}
        </div>
        <div className="mt-2 text-2xl sm:text-3xl font-semibold tabular-nums text-ink">
          {format.number(quota.remaining)}{' '}
          <span className="text-sm font-normal text-ink-3">{t('callsLeft')}</span>
        </div>
        <p className="mt-2 text-xs text-ink-3">
          {t('remainingNote')}
        </p>
      </div>

      <div className="border-t border-rule pt-5">
        <div className="text-xs font-medium text-ink-3">
          {t(monthly ? 'resetMonth' : 'reset')}
        </div>
        <div className="mt-2 flex items-center gap-2 text-xl font-semibold tabular-nums text-ink">
          <Clock className="w-5 h-5 text-accent-ink" aria-hidden="true" />
          <span>{monthly ? format.dateTime(new Date(quota.resetAt), { year: 'numeric', month: 'short', day: 'numeric' }) : '00:00 UTC'}</span>
        </div>
        <p className="mt-2 text-xs text-ink-3">
          {t(monthly ? 'resetNoteMonth' : 'resetNote')}
        </p>
      </div>
    </div>
  );
}

/** The place of the usage block of an account whose address is not confirmed: it has no allowance of its own to show yet. */
function QuotaUnavailableStrip() {
  const t = useTranslations('dashboard.quota');
  return (
    <div className="border-t border-rule pt-5">
      <div className="text-xs font-medium text-ink-3">{t('used')}</div>
      <p className="mt-2 text-sm text-ink-2">{t('unavailable')}</p>
    </div>
  );
}

export interface ApiKeysPanelState {
  apiKeys: ApiKey[];
  quota: QuotaUsage | null;
  /** The newest charges of the account, newest first. */
  charges: ChargeEntry[];
  newKeyName: string;
  generatedSecret: string | null;
  generatedGraceExpiresAt?: number;
  isGeneratingKey: boolean;
  showGenerateForm: boolean;
  copiedKey: boolean;
  deletingKeyId: string | null;
  /** Why the last attempt to delete that key failed; its dialog shows it. */
  deleteKeyError: string | null;
  deleteKeyPending: boolean;
  editingKeyId?: string | null;
  editKeyError?: string | null;
  editKeyPending?: boolean;
  rotatingKeyId?: string | null;
  rotateKeyError?: string | null;
  rotateKeyPending?: boolean;
  sandbox?: boolean;
  selectedScopes: ApiKeyScope[];
  keyExpiry: KeyExpiryOption;
  acceptedTerms: boolean;
}

export interface ApiKeysPanelActions {
  onOpenGenerateForm: () => void;
  onCloseGenerateForm: () => void;
  onDismissGeneratedSecret: () => void;
  onNameChange: (name: string) => void;
  onToggleScope: (scope: ApiKeyScope, checked: boolean) => void;
  onExpiryChange: (expiry: KeyExpiryOption) => void;
  onSandboxChange?: (value: boolean) => void;
  onAcceptedTermsChange: (value: boolean) => void;
  onGenerateKey: (e: React.FormEvent) => void;
  onRequestDelete: (id: string | null) => void;
  onConfirmDelete: (id: string) => void;
  onRequestEdit?: (id: string | null) => void;
  onConfirmEdit?: (id: string, payload: ApiKeyEditPayload) => void;
  onRequestRotate?: (id: string | null) => void;
  onConfirmRotate?: (id: string, gracePeriodSeconds: number) => void;
  onCopy: (text: string) => void;
}

interface ApiKeysPanelProps {
  state: ApiKeysPanelState;
  actions: ApiKeysPanelActions;
  /** True for an account whose address is not confirmed: the usage block says it is shown once the address is. */
  quotaUnavailable?: boolean;
}

const subscribeToNothing = () => () => undefined;

/** The origin this page is served from, which the code samples call; empty on the server, where this panel is never drawn. */
function useSiteOrigin(): string {
  return useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => '');
}

export function ApiKeysPanel({ state, actions, quotaUnavailable = false }: Readonly<ApiKeysPanelProps>) {
  const {
    apiKeys,
    quota,
    newKeyName,
    generatedSecret,
    generatedGraceExpiresAt,
    isGeneratingKey,
    showGenerateForm,
    copiedKey,
    deletingKeyId,
    deleteKeyError,
    deleteKeyPending,
    editingKeyId = null,
    editKeyError = null,
    editKeyPending = false,
    rotatingKeyId = null,
    rotateKeyError = null,
    rotateKeyPending = false,
    sandbox = false,
    selectedScopes,
    keyExpiry,
    acceptedTerms,
  } = state;
  const t = useTranslations('dashboard.keys');
  const siteOrigin = useSiteOrigin();
  const sampleKeyDisplay = generatedSecret || '$EASYCONVERT_API_KEY';

  return (
    <div
      id="dashboard-panel-api"
      role="tabpanel"
      aria-labelledby="dashboard-tab-api"
      className="space-y-6"
    >
      {quotaUnavailable ? <QuotaUnavailableStrip /> : quota && <QuotaSummaryStrip quota={quota} />}

      {generatedSecret && (
        <GeneratedSecretBanner
          secret={generatedSecret}
          graceExpiresAt={generatedGraceExpiresAt}
          copiedKey={copiedKey}
          onCopy={actions.onCopy}
          onDismiss={actions.onDismissGeneratedSecret}
        />
      )}

      <div className="border-t border-rule pt-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
          <div>
            <h2 className="text-xl text-ink">{t('heading')}</h2>
            <p className="text-sm text-ink-2">
              {t('intro')}
            </p>
          </div>

          <button
            type="button"
            onClick={actions.onOpenGenerateForm}
            className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 py-2 rounded-sm font-semibold text-sm self-start sm:self-auto"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>{t('generate')}</span>
          </button>
        </div>

        {showGenerateForm && (
          <CreateApiKeyForm
            newKeyName={newKeyName}
            selectedScopes={selectedScopes}
            keyExpiry={keyExpiry}
            sandbox={sandbox}
            acceptedTerms={acceptedTerms}
            isGeneratingKey={isGeneratingKey}
            onNameChange={actions.onNameChange}
            onToggleScope={actions.onToggleScope}
            onExpiryChange={actions.onExpiryChange}
            onSandboxChange={actions.onSandboxChange}
            onAcceptedTermsChange={actions.onAcceptedTermsChange}
            onSubmit={actions.onGenerateKey}
            onCancel={actions.onCloseGenerateForm}
          />
        )}

        <ApiKeysTable
          apiKeys={apiKeys}
          onRequestEdit={actions.onRequestEdit ? (key) => actions.onRequestEdit?.(key.id) : undefined}
          onRequestRotate={actions.onRequestRotate ? (key) => actions.onRequestRotate?.(key.id) : undefined}
          onRequestDelete={actions.onRequestDelete}
        />
        <DeleteApiKeyDialog
          apiKey={apiKeys.find((key) => key.id === deletingKeyId)}
          pending={deleteKeyPending}
          error={deleteKeyError}
          onConfirm={actions.onConfirmDelete}
          onClose={() => actions.onRequestDelete(null)}
        />
        {actions.onConfirmEdit && actions.onRequestEdit && (
          <EditApiKeyDialog
            apiKey={apiKeys.find((key) => key.id === editingKeyId)}
            pending={editKeyPending}
            error={editKeyError}
            onSave={actions.onConfirmEdit}
            onClose={() => actions.onRequestEdit?.(null)}
          />
        )}
        {actions.onConfirmRotate && actions.onRequestRotate && (
          <RotateApiKeyDialog
            apiKey={apiKeys.find((key) => key.id === rotatingKeyId)}
            pending={rotateKeyPending}
            error={rotateKeyError}
            onConfirm={actions.onConfirmRotate}
            onClose={() => actions.onRequestRotate?.(null)}
          />
        )}
      </div>

      <IntegrationGuide sampleKeyDisplay={sampleKeyDisplay} apiOrigin={siteOrigin} />
    </div>
  );
}
