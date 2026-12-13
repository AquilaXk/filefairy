'use client';

import React from 'react';
import { useTranslations } from '#intl';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { AlertCircle, Loader2, X } from 'lucide-react';
import { DashboardHeader } from '@/components/dashboard/DashboardHeader';
import { ApiKeysPanel } from '@/components/dashboard/ApiKeysPanel';
import { JobsHistoryPanel } from '@/components/dashboard/JobsHistoryPanel';
import { WebhooksPanel } from '@/components/dashboard/WebhooksPanel';
import { AccountQuotaPanel } from '@/components/dashboard/AccountQuotaPanel';
import { AccountSecurityPanel } from '@/components/dashboard/AccountSecurityPanel';
import { EmailVerificationNotice } from '@/components/dashboard/EmailVerificationNotice';
import { countsAsAnonymousForConversions } from '@/lib/auth/email-verified';
import { useDashboardController } from '@/components/dashboard/useDashboardController';
import type { DashboardSnapshot } from '@/lib/dashboard/snapshot-types';

export default function DashboardPageView({ initial }: Readonly<{ initial?: DashboardSnapshot }>) {
  const t = useTranslations('dashboard');
  const {
    user,
    loading,
    activeTab,
    selectTab,
    actionError,
    clearActionError,
    handleLogout,
    keys,
    filesAndDlq,
  } = useDashboardController(initial);

  return (
    <div className="min-h-screen flex flex-col">
      <Header initialUser={initial?.user} />

      <main
        id="main-content"
        className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12"
      >
        {loading || !user ? (
          <div className="py-20 flex flex-col items-center justify-center gap-3">
            <h1 className="text-2xl text-ink">
              {t('header.heading')}
            </h1>
            <output
              aria-live="polite"
              className="flex flex-col items-center justify-center gap-3"
            >
              <Loader2
                className="w-7 h-7 animate-spin text-accent-ink"
                aria-hidden="true"
              />
              <span className="text-sm text-ink-2">
                {t('loading')}
              </span>
            </output>
          </div>
        ) : (
          <>
            <DashboardHeader
              user={user}
              activeTab={activeTab}
              filesCount={filesAndDlq.userFiles.length}
              dlqCount={filesAndDlq.dlqEntries.length}
              onSelectTab={selectTab}
              onLogout={() => {
                void handleLogout();
              }}
            />

            <EmailVerificationNotice initial={initial?.emailVerification} />

            {actionError && (
              <div className="mb-6 pl-4 pr-2 py-2.5 rounded-md bg-danger-soft border border-danger-edge/30 text-danger text-sm flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertCircle className="w-5 h-5 shrink-0" aria-hidden="true" />
                  <p role="alert" className="min-w-0 break-words">{actionError}</p>
                </div>
                <button
                  type="button"
                  onClick={clearActionError}
                  aria-label={t('dismissError')}
                  className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-sm hover:bg-danger-soft shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {activeTab === 'api' && <ApiKeysPanel state={keys.state} actions={keys.actions} quotaUnavailable={countsAsAnonymousForConversions(user)} />}

            {activeTab === 'files' && (
              <JobsHistoryPanel
                files={filesAndDlq.userFiles}
                deletingFileIds={filesAndDlq.deletingFileIds}
                loading={filesAndDlq.filesLoading}
                onRefresh={() => {
                  void filesAndDlq.fetchUserFiles();
                }}
                onDeleteFile={(id) => {
                  void filesAndDlq.handleDeleteFile(id);
                }}
              />
            )}

            {activeTab === 'dlq' && (
              <WebhooksPanel
                entries={filesAndDlq.dlqEntries}
                loading={filesAndDlq.dlqLoading}
                replayingId={filesAndDlq.replayingDlqId}
                feedback={filesAndDlq.dlqFeedback}
                inspectingEntry={filesAndDlq.inspectingDlq}
                onRefresh={() => {
                  void filesAndDlq.fetchDlqEntries();
                }}
                onClearAll={() => {
                  void filesAndDlq.handleClearDlq();
                }}
                onDismissFeedback={() => filesAndDlq.setDlqFeedback(null)}
                onInspect={filesAndDlq.setInspectingDlq}
                onReplay={(id) => {
                  void filesAndDlq.handleReplayWebhook(id);
                }}
                onDelete={(id) => {
                  void filesAndDlq.handleDeleteDlq(id);
                }}
              />
            )}

            {activeTab === 'usage' && (
              <AccountQuotaPanel
                user={user}
                quota={keys.state.quota}
                apiKeys={keys.state.apiKeys}
                charges={keys.state.charges}
                quotaUnavailable={countsAsAnonymousForConversions(user)}
              />
            )}

            {activeTab === 'security' && <AccountSecurityPanel user={user} />}
          </>
        )}
      </main>

      <Footer />
    </div>
  );
}
