'use client';

import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslations } from '#intl';
import type {
  CreatedSignedUrlBanner,
  CreateStorageCredentialInput,
} from '@/hooks/useDashboardIntegrations';
import type { SandboxHashEntry } from '@/lib/api-keys/sandbox-hashes';
import type { CreateSignedUrlBaseInput, PublicSignedUrlBase } from '@/lib/signed-urls/store';
import type { CredentialSummary } from '@/lib/storage/credentials-vault';
import { SandboxHashesSection } from './SandboxHashesSection';
import { SignedUrlsSection } from './SignedUrlsSection';
import { StorageCredentialsSection } from './StorageCredentialsSection';

export interface IntegrationsPanelProps {
  credentials: readonly CredentialSummary[];
  signedUrls: readonly PublicSignedUrlBase[];
  sandboxHashes: readonly SandboxHashEntry[];
  maxSandboxHashes: number;
  loading: boolean;
  creatingCred: boolean;
  creatingSignedUrl: boolean;
  creatingHash: boolean;
  busyCredIds: readonly string[];
  busySignedUrlIds: readonly string[];
  busyHashes: readonly string[];
  createdSignedUrl: CreatedSignedUrlBanner | null;
  onDismissCreatedSignedUrl: () => void;
  onRefresh: () => void;
  onCreateCredential: (input: CreateStorageCredentialInput) => Promise<boolean>;
  onDeleteCredential: (id: string) => void;
  onCreateSignedUrl: (input: CreateSignedUrlBaseInput) => Promise<boolean>;
  onDeleteSignedUrl: (id: string) => void;
  onRegisterSandboxHash: (hash: string, label?: string) => Promise<boolean>;
  onDeleteSandboxHash: (hash: string) => void;
}

export function IntegrationsPanel({
  credentials,
  signedUrls,
  sandboxHashes,
  maxSandboxHashes,
  loading,
  creatingCred,
  creatingSignedUrl,
  creatingHash,
  busyCredIds,
  busySignedUrlIds,
  busyHashes,
  createdSignedUrl,
  onDismissCreatedSignedUrl,
  onRefresh,
  onCreateCredential,
  onDeleteCredential,
  onCreateSignedUrl,
  onDeleteSignedUrl,
  onRegisterSandboxHash,
  onDeleteSandboxHash,
}: Readonly<IntegrationsPanelProps>) {
  const t = useTranslations('dashboard.integrations');

  return (
    <div
      id="dashboard-panel-integrations"
      role="tabpanel"
      aria-labelledby="dashboard-tab-integrations"
      className="space-y-8"
    >
      <div className="flex justify-end">
        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="min-h-[44px] inline-flex items-center gap-2 px-4 rounded-sm border border-rule text-xs font-semibold hover:bg-sunken cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{t('refresh')}</span>
        </button>
      </div>

      <StorageCredentialsSection
        credentials={credentials}
        creating={creatingCred}
        busyIds={busyCredIds}
        onCreate={onCreateCredential}
        onDelete={onDeleteCredential}
      />

      <SignedUrlsSection
        signedUrls={signedUrls}
        creating={creatingSignedUrl}
        busyIds={busySignedUrlIds}
        createdBanner={createdSignedUrl}
        onDismissBanner={onDismissCreatedSignedUrl}
        onCreate={onCreateSignedUrl}
        onDelete={onDeleteSignedUrl}
      />

      <SandboxHashesSection
        hashes={sandboxHashes}
        maxEntries={maxSandboxHashes}
        creating={creatingHash}
        busyHashes={busyHashes}
        onRegister={onRegisterSandboxHash}
        onDelete={onDeleteSandboxHash}
      />
    </div>
  );
}
