'use client';

import React, { useState } from 'react';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useFormatter, useTranslations } from '#intl';
import type { CreateStorageCredentialInput } from '@/hooks/useDashboardIntegrations';
import { buildCustomerStorageCredentials } from '@/lib/storage/credential-builder';
import type {
  CredentialSummary,
  CustomerStorageCredentials,
  StorageProviderType,
} from '@/lib/storage/credentials-vault';

interface FieldSpec {
  key: string;
  labelKey: string;
  kind?: 'text' | 'password' | 'url' | 'number' | 'textarea';
  required?: boolean;
  placeholder?: string;
}

const PROVIDER_TYPES: readonly StorageProviderType[] = [
  's3',
  'gcs',
  'azure-blob',
  'sftp',
  'webdav',
  'swift',
  'http',
];

const PROVIDER_FIELDS: Readonly<Record<StorageProviderType, readonly FieldSpec[]>> = {
  s3: [
    { key: 'bucket', labelKey: 'bucket', required: true, placeholder: 'my-bucket' },
    { key: 'region', labelKey: 'region', placeholder: 'us-east-1' },
    { key: 'accessKeyId', labelKey: 'accessKeyId', required: true },
    { key: 'secretAccessKey', labelKey: 'secretAccessKey', kind: 'password', required: true },
    { key: 'endpoint', labelKey: 'endpoint', kind: 'url', placeholder: 'https://s3.example.com' },
    { key: 'sessionToken', labelKey: 'sessionToken', kind: 'password' },
  ],
  gcs: [
    { key: 'bucket', labelKey: 'bucket', required: true, placeholder: 'my-gcs-bucket' },
    { key: 'serviceAccountKeyJson', labelKey: 'serviceAccountKeyJson', kind: 'textarea' },
    { key: 'projectId', labelKey: 'projectId' },
    { key: 'clientEmail', labelKey: 'clientEmail' },
    { key: 'privateKey', labelKey: 'privateKey', kind: 'password' },
    { key: 'endpoint', labelKey: 'endpoint', kind: 'url' },
  ],
  'azure-blob': [
    { key: 'storageAccount', labelKey: 'storageAccount', required: true },
    { key: 'containerName', labelKey: 'containerName', required: true },
    { key: 'accountKey', labelKey: 'accountKey', kind: 'password' },
    { key: 'sasToken', labelKey: 'sasToken', kind: 'password' },
    { key: 'connectionString', labelKey: 'connectionString', kind: 'password' },
    { key: 'customEndpoint', labelKey: 'endpoint', kind: 'url' },
  ],
  sftp: [
    { key: 'host', labelKey: 'host', required: true, placeholder: 'sftp.example.com' },
    { key: 'port', labelKey: 'port', kind: 'number', placeholder: '22' },
    { key: 'username', labelKey: 'username', required: true },
    { key: 'password', labelKey: 'password', kind: 'password' },
    { key: 'privateKey', labelKey: 'privateKey', kind: 'textarea' },
    { key: 'passphrase', labelKey: 'passphrase', kind: 'password' },
    { key: 'basePath', labelKey: 'basePath', placeholder: '/uploads' },
  ],
  webdav: [
    { key: 'url', labelKey: 'url', kind: 'url', required: true, placeholder: 'https://webdav.example.com/dav' },
    { key: 'username', labelKey: 'username' },
    { key: 'password', labelKey: 'password', kind: 'password' },
    { key: 'basePath', labelKey: 'basePath' },
  ],
  swift: [
    { key: 'container', labelKey: 'container', required: true },
    { key: 'storageUrl', labelKey: 'storageUrl', kind: 'url' },
    { key: 'authToken', labelKey: 'authToken', kind: 'password' },
    { key: 'authUrl', labelKey: 'authUrl', kind: 'url' },
    { key: 'username', labelKey: 'username' },
    { key: 'password', labelKey: 'password', kind: 'password' },
    { key: 'projectName', labelKey: 'projectName' },
    { key: 'region', labelKey: 'region' },
  ],
  http: [
    { key: 'url', labelKey: 'url', kind: 'url', placeholder: 'https://files.example.com' },
    { key: 'bearerToken', labelKey: 'bearerToken', kind: 'password' },
  ],
};

function buildCredentialsObject(
  providerType: StorageProviderType,
  fields: Record<string, string>,
  forcePathStyle: boolean
): CustomerStorageCredentials {
  const payload: Record<string, unknown> = { type: providerType };
  for (const spec of PROVIDER_FIELDS[providerType]) {
    const raw = fields[spec.key]?.trim();
    if (!raw) continue;
    payload[spec.key] = spec.kind === 'number' ? Number(raw) : raw;
  }
  if (providerType === 's3' && forcePathStyle) {
    payload.forcePathStyle = true;
  }
  return buildCustomerStorageCredentials(providerType, payload);
}

const INPUT_CLASS =
  'mt-1 w-full min-h-[44px] px-3 rounded-sm bg-canvas border border-rule-strong text-base sm:text-sm text-ink';

export function StorageCredentialsSection({
  credentials,
  creating,
  busyIds,
  onCreate,
  onDelete,
}: Readonly<{
  credentials: readonly CredentialSummary[];
  creating: boolean;
  busyIds: readonly string[];
  onCreate: (input: CreateStorageCredentialInput) => Promise<boolean>;
  onDelete: (id: string) => void;
}>) {
  const t = useTranslations('dashboard.integrations.credentials');
  const format = useFormatter();
  const [showForm, setShowForm] = useState(false);
  const [providerType, setProviderType] = useState<StorageProviderType>('s3');
  const [name, setName] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [forcePathStyle, setForcePathStyle] = useState(false);

  const resetForm = () => {
    setName('');
    setTtlSeconds('');
    setFields({});
    setForcePathStyle(false);
    setShowForm(false);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsedTtl = ttlSeconds.trim() ? Number(ttlSeconds.trim()) : undefined;
    const ok = await onCreate({
      providerType,
      credentials: buildCredentialsObject(providerType, fields, forcePathStyle),
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(parsedTtl && Number.isFinite(parsedTtl) ? { ttlSeconds: parsedTtl } : {}),
    });
    if (ok) resetForm();
  };

  return (
    <section aria-label={t('heading')} className="border-t border-rule pt-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-5">
        <div>
          <h2 className="text-xl text-ink">{t('heading')}</h2>
          <p className="text-sm text-ink-2">{t('intro')}</p>
        </div>
        <button
          type="button"
          onClick={() => setShowForm((open) => !open)}
          className="btn-primary min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm text-sm font-semibold self-start sm:self-auto cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{t('add')}</span>
        </button>
      </div>

      {showForm && (
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="p-4 rounded-md border border-rule bg-surface space-y-4 mb-5"
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="cred-provider-select" className="block text-xs font-medium text-ink-2">
                {t('providerLabel')}
              </label>
              <select
                id="cred-provider-select"
                value={providerType}
                onChange={(event) => {
                  setProviderType(event.target.value as StorageProviderType);
                  setFields({});
                  setForcePathStyle(false);
                }}
                className={`${INPUT_CLASS} select-chevron pr-9 cursor-pointer`}
              >
                {PROVIDER_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {type}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="cred-name-input" className="block text-xs font-medium text-ink-2">
                {t('nameLabel')}
              </label>
              <input
                id="cred-name-input"
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t('namePlaceholder')}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor="cred-ttl-input" className="block text-xs font-medium text-ink-2">
                {t('ttlLabel')}
              </label>
              <input
                id="cred-ttl-input"
                type="number"
                min={60}
                max={7776000}
                value={ttlSeconds}
                onChange={(event) => setTtlSeconds(event.target.value)}
                placeholder="86400"
                className={INPUT_CLASS}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {PROVIDER_FIELDS[providerType].map((spec) => {
              const inputId = `cred-field-${providerType}-${spec.key}`;
              const label = t(`fields.${spec.labelKey}` as 'fields.bucket');
              if (spec.kind === 'textarea') {
                return (
                  <div key={spec.key} className="sm:col-span-2">
                    <label htmlFor={inputId} className="block text-xs font-medium text-ink-2">
                      {label}
                    </label>
                    <textarea
                      id={inputId}
                      rows={3}
                      required={spec.required}
                      value={fields[spec.key] ?? ''}
                      onChange={(event) => setFields((prev) => ({ ...prev, [spec.key]: event.target.value }))}
                      className="mt-1 w-full p-3 rounded-sm bg-canvas border border-rule-strong font-mono text-xs text-ink"
                    />
                  </div>
                );
              }
              return (
                <div key={spec.key}>
                  <label htmlFor={inputId} className="block text-xs font-medium text-ink-2">
                    {label}
                  </label>
                  <input
                    id={inputId}
                    type={spec.kind ?? 'text'}
                    required={spec.required}
                    placeholder={spec.placeholder}
                    autoComplete="off"
                    value={fields[spec.key] ?? ''}
                    onChange={(event) => setFields((prev) => ({ ...prev, [spec.key]: event.target.value }))}
                    className={INPUT_CLASS}
                  />
                </div>
              );
            })}
          </div>

          {providerType === 's3' && (
            <label className="min-h-[44px] inline-flex items-center gap-2 text-sm text-ink cursor-pointer">
              <input
                type="checkbox"
                checked={forcePathStyle}
                onChange={(event) => setForcePathStyle(event.target.checked)}
                className="size-4"
              />
              <span>{t('forcePathStyle')}</span>
            </label>
          )}

          <p className="text-xs text-ink-3">{t('secretWriteOnlyNote')}</p>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={creating}
              className="btn-primary min-h-[44px] px-4 rounded-sm text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-60 cursor-pointer"
            >
              {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
              <span>{t('save')}</span>
            </button>
            <button
              type="button"
              onClick={resetForm}
              className="min-h-[44px] px-4 rounded-sm border border-rule text-sm font-medium text-ink hover:bg-sunken cursor-pointer"
            >
              {t('cancel')}
            </button>
          </div>
        </form>
      )}

      {credentials.length === 0 ? (
        <p className="text-sm text-ink-3 py-6 px-4 border border-dashed border-rule rounded-sm">{t('empty')}</p>
      ) : (
        <div className="overflow-x-auto max-w-full">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule text-ink-3 text-xs">
                <th className="pb-3 pr-4 font-medium">{t('columns.name')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.provider')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.created')}</th>
                <th className="pb-3 pr-4 font-medium">{t('columns.expires')}</th>
                <th className="pb-3 font-medium text-right">{t('columns.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {credentials.map((cred) => {
                const busy = busyIds.includes(cred.id);
                return (
                  <tr key={cred.id} className="hover:bg-sunken/50">
                    <td className="py-3 pr-4">
                      <div className="font-semibold text-ink">{cred.name ?? cred.providerType}</div>
                      <div className="font-mono text-xs text-ink-3">{cred.id}</div>
                    </td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">{cred.providerType}</td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {format.dateTime(new Date(cred.createdAt), { dateStyle: 'medium' })}
                    </td>
                    <td className="py-3 pr-4 text-xs text-ink-2 whitespace-nowrap">
                      {cred.expiresAt
                        ? format.dateTime(new Date(cred.expiresAt), { dateStyle: 'medium' })
                        : t('noExpiry')}
                    </td>
                    <td className="py-3 text-right whitespace-nowrap">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDelete(cred.id)}
                        aria-label={t('deleteLabel', { name: cred.name ?? cred.id })}
                        className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm border border-rule text-ink-3 hover:text-danger hover:bg-danger-soft disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
