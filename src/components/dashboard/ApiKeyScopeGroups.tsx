import React from 'react';
import { useTranslations } from '#intl';
import type { ApiKeyScope } from '@/lib/api-keys/types';

type ScopeGroupKey =
  | 'core'
  | 'credentials'
  | 'webhooks'
  | 'presets'
  | 'signedUrls'
  | 'watchedSources';

type ScopeMessageKey =
  | 'convertWrite'
  | 'convertRead'
  | 'storageDownload'
  | 'credentialsRead'
  | 'credentialsWrite'
  | 'webhooksRead'
  | 'webhooksWrite'
  | 'presetsRead'
  | 'presetsWrite'
  | 'signedUrlsRead'
  | 'signedUrlsWrite'
  | 'watchedSourcesRead'
  | 'watchedSourcesWrite';

interface ScopeItemSpec {
  readonly id: ApiKeyScope;
  readonly key: ScopeMessageKey;
}

interface ScopeGroupSpec {
  readonly key: ScopeGroupKey;
  readonly items: readonly ScopeItemSpec[];
}

export const API_KEY_SCOPE_GROUPS: readonly ScopeGroupSpec[] = [
  {
    key: 'core',
    items: [
      { id: 'convert:write', key: 'convertWrite' },
      { id: 'convert:read', key: 'convertRead' },
      { id: 'storage:download', key: 'storageDownload' },
    ],
  },
  {
    key: 'credentials',
    items: [
      { id: 'credentials:read', key: 'credentialsRead' },
      { id: 'credentials:write', key: 'credentialsWrite' },
    ],
  },
  {
    key: 'webhooks',
    items: [
      { id: 'webhooks:read', key: 'webhooksRead' },
      { id: 'webhooks:write', key: 'webhooksWrite' },
    ],
  },
  {
    key: 'presets',
    items: [
      { id: 'presets:read', key: 'presetsRead' },
      { id: 'presets:write', key: 'presetsWrite' },
    ],
  },
  {
    key: 'signedUrls',
    items: [
      { id: 'signed_urls:read', key: 'signedUrlsRead' },
      { id: 'signed_urls:write', key: 'signedUrlsWrite' },
    ],
  },
  {
    key: 'watchedSources',
    items: [
      { id: 'watched_sources:read', key: 'watchedSourcesRead' },
      { id: 'watched_sources:write', key: 'watchedSourcesWrite' },
    ],
  },
];

interface ApiKeyScopeGroupsProps {
  idPrefix: string;
  legend: string;
  legendClassName: string;
  selectedScopes: readonly ApiKeyScope[];
  requiredMessage: string;
  disabled?: boolean;
  onToggleScope: (scope: ApiKeyScope, checked: boolean) => void;
}

export function ApiKeyScopeGroups({
  idPrefix,
  legend,
  legendClassName,
  selectedScopes,
  requiredMessage,
  disabled = false,
  onToggleScope,
}: Readonly<ApiKeyScopeGroupsProps>) {
  const t = useTranslations('dashboard.keys');

  return (
    <fieldset className="border-0 p-0 m-0 min-w-0">
      <legend className={legendClassName}>{legend}</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {API_KEY_SCOPE_GROUPS.map((group) => (
          <div key={group.key} className="rounded-sm border border-rule bg-canvas/40 p-3 min-w-0">
            <fieldset className="border-0 p-0 m-0 min-w-0">
              <legend className="block text-xs font-semibold text-ink-2 mb-1.5">
                {t(`scopeGroups.${group.key}`)}
              </legend>
              <div className="space-y-0.5">
                {group.items.map((scopeItem) => {
                  const checkboxId = `${idPrefix}-${scopeItem.id.replace(':', '-')}`;
                  return (
                    <label
                      key={scopeItem.id}
                      htmlFor={checkboxId}
                      className="min-h-[44px] sm:min-h-[32px] flex items-center gap-2.5 py-1 text-xs cursor-pointer select-none text-ink"
                    >
                      <input
                        id={checkboxId}
                        type="checkbox"
                        disabled={disabled}
                        checked={selectedScopes.includes(scopeItem.id)}
                        onChange={(event) => onToggleScope(scopeItem.id, event.target.checked)}
                        className="size-4 shrink-0 cursor-pointer"
                      />
                      <span className="font-mono break-words min-w-0 leading-snug">
                        {t(`scopes.${scopeItem.key}`, { scope: scopeItem.id })}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          </div>
        ))}
      </div>
      {selectedScopes.length === 0 && (
        <p role="alert" className="text-xs font-medium text-danger mt-2">
          {requiredMessage}
        </p>
      )}
    </fieldset>
  );
}
