'use client';

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown, Copy, Download, Loader2, Play, Plus } from 'lucide-react';
import { useTranslations } from '#intl';
import Header from '@/components/Header';
import Footer from '@/components/Footer';
import { useProblemWording } from '@/components/i18n/error-wording';
import { warnBrowserFailure } from '@/lib/browser-failure';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { useViewerAccount } from '@/hooks/useViewerPlan';
import { Link } from '@/i18n/navigation';
import { JobBuilderTaskCard } from '@/components/job-builder/JobBuilderTaskCard';
import {
  buildJobPayload,
  buildJobSnippet,
  collectDownloadUrls,
  INITIAL_BUILDER_TASKS,
  parseSavedCredentialsResponse,
  type BuilderSnippetLanguage,
  type BuilderTaskItem,
  type JobDownloadItem,
  type SavedStorageCredentialOption,
} from '@/components/job-builder/job-builder-snippets';

type OutputTab = 'json' | BuilderSnippetLanguage;

const OUTPUT_TABS: readonly OutputTab[] = ['json', 'curl', 'typescript', 'python', 'cli'];

interface JobRunState {
  phase: 'idle' | 'submitting' | 'polling' | 'completed' | 'failed' | 'unauthenticated';
  jobId?: string;
  status?: string;
  downloadUrls: JobDownloadItem[];
  error?: string;
}

const subscribeToNothing = () => () => undefined;

function useSiteOrigin(): string {
  return useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => 'https://convert.aquilaxk.site');
}

function extractCreatedJobId(data: Record<string, unknown> | null): string | null {
  if (!data) return null;
  if (typeof data.jobId === 'string') return data.jobId;
  return typeof data.id === 'string' ? data.id : null;
}

function PipelineConnector() {
  return (
    <div aria-hidden="true" className="flex justify-center py-1">
      <div className="flex flex-col items-center text-ink-3/80">
        <span className="w-px h-3 bg-rule-strong/50" />
        <ChevronDown className="w-3.5 h-3.5 -mt-1.5" />
      </div>
    </div>
  );
}

function JobBuilderPreviewSection({
  activeTab,
  previewText,
  copiedKey,
  busy,
  runState,
  tabRefs,
  onSelectTab,
  onTabKeyDown,
  onCopy,
  onRunJob,
}: Readonly<{
  activeTab: OutputTab;
  previewText: string;
  copiedKey: string | null;
  busy: boolean;
  runState: JobRunState;
  tabRefs: React.MutableRefObject<Record<OutputTab, HTMLButtonElement | null>>;
  onSelectTab: (tab: OutputTab) => void;
  onTabKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>, tab: OutputTab) => void;
  onCopy: () => void;
  onRunJob: () => void;
}>) {
  const t = useTranslations('jobBuilder');
  return (
    <section aria-label={t('previewHeading')} className="lg:col-span-5 lg:sticky lg:top-24 space-y-4 min-w-0">
      <div className="rounded-xs border border-rule bg-surface shadow-elev-1 overflow-hidden">
        <div className="px-4 py-2.5 bg-sunken/60 border-b border-rule flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <code className="shrink-0 rounded-xs px-1.5 py-0.5 text-[11px] font-sans font-semibold bg-info text-canvas">
              POST
            </code>
            <code className="font-mono text-xs text-ink-2 truncate">/api/v1/jobs</code>
          </div>
          <button
            type="button"
            onClick={onCopy}
            className="min-h-[44px] md:min-h-8 inline-flex items-center gap-1.5 px-2.5 rounded-xs border border-rule bg-surface text-xs font-medium text-ink-2 hover:text-ink hover:border-rule-strong transition-colors cursor-pointer shrink-0"
          >
            {copiedKey === 'jb-snippet' ? (
              <Check aria-hidden="true" className="w-3.5 h-3.5 text-success" />
            ) : (
              <Copy aria-hidden="true" className="w-3.5 h-3.5" />
            )}
            <span>{copiedKey === 'jb-snippet' ? t('copied') : t('copy')}</span>
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('tabsLabel')}
          className="flex items-center overflow-x-auto border-b border-rule bg-surface px-1.5 sm:px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {OUTPUT_TABS.map((tab) => {
            const selected = activeTab === tab;
            return (
              <button
                key={tab}
                id={`jb-preview-tab-${tab}`}
                ref={(el) => {
                  tabRefs.current[tab] = el;
                }}
                role="tab"
                aria-selected={selected}
                aria-controls="jb-preview-tabpanel"
                tabIndex={selected ? 0 : -1}
                type="button"
                onClick={() => onSelectTab(tab)}
                onKeyDown={(event) => onTabKeyDown(event, tab)}
                className={`min-h-[44px] md:min-h-[40px] px-2.5 sm:px-3 text-xs sm:text-[13px] border-b-2 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  selected ? 'border-accent text-accent-ink font-medium' : 'border-transparent text-ink-3 hover:text-ink'
                }`}
              >
                {t(`tabs.${tab}`)}
              </button>
            );
          })}
        </div>

        <div
          id="jb-preview-tabpanel"
          role="tabpanel"
          aria-labelledby={`jb-preview-tab-${activeTab}`}
        >
          <pre
            tabIndex={0}
            className="bg-canvas/60 text-xs leading-6 font-mono text-ink overflow-x-auto max-h-[26rem] lg:max-h-[30rem]"
          >
            <code className="block w-max min-w-full p-4">{previewText}</code>
          </pre>
        </div>

        <output aria-live="polite" className="sr-only">
          {copiedKey === 'jb-snippet' ? t('copied') : ''}
        </output>

        <div className="px-4 py-3 bg-sunken/60 border-t border-rule flex flex-wrap items-center justify-between gap-3">
          <code className="font-mono text-xs text-ink-3">application/json</code>
          <button
            type="button"
            disabled={busy}
            onClick={onRunJob}
            className="btn-primary min-h-[44px] md:min-h-[38px] w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 rounded-xs text-sm font-medium disabled:opacity-60 cursor-pointer"
          >
            {busy ? <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" /> : <Play aria-hidden="true" className="w-4 h-4" />}
            <span>{busy ? t('run.running') : t('run.button')}</span>
          </button>
        </div>
      </div>

      {runState.phase === 'unauthenticated' && (
        <div className="p-4 rounded-xs border border-rule bg-surface text-sm text-ink space-y-3">
          <p>{t('run.signInRequired')}</p>
          <Link
            href={{ pathname: '/auth', query: { redirect: '/job-builder' } }}
            className="btn-primary min-h-[44px] md:min-h-9 inline-flex items-center px-4 rounded-xs text-sm font-medium"
          >
            {t('run.signInAction')}
          </Link>
        </div>
      )}

      {runState.phase !== 'idle' && runState.phase !== 'unauthenticated' && (
        <div className="p-4 rounded-xs border border-rule bg-surface space-y-2.5 text-sm">
          {runState.jobId && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-xs text-ink">{runState.jobId}</span>
              <span className="px-2 py-0.5 rounded-xs text-xs font-medium bg-sunken border border-rule text-ink-2">
                {runState.status ?? runState.phase}
              </span>
            </div>
          )}
          {runState.error && (
            <p role="alert" className="text-danger text-sm">
              {runState.error}
            </p>
          )}
          {runState.downloadUrls.length > 0 && (
            <div className="flex flex-wrap gap-2 pt-1">
              {runState.downloadUrls.map((item, idx) => (
                <a
                  key={item.url}
                  href={item.url}
                  download={item.filename || true}
                  className="btn-primary min-h-[44px] md:min-h-9 inline-flex items-center gap-1.5 px-4 rounded-xs text-sm font-medium"
                >
                  <Download aria-hidden="true" className="w-4 h-4" />
                  <span>{item.filename || t('run.downloadItem', { index: idx + 1 })}</span>
                </a>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function JobBuilderTasksSection({
  tasks,
  tag,
  savedCredentials,
  onChangeTag,
  onAddTask,
  onUpdateTask,
  onMoveTask,
  onRemoveTask,
}: Readonly<{
  tasks: readonly BuilderTaskItem[];
  tag: string;
  savedCredentials: readonly SavedStorageCredentialOption[];
  onChangeTag: (next: string) => void;
  onAddTask: () => void;
  onUpdateTask: (index: number, patch: Partial<BuilderTaskItem>) => void;
  onMoveTask: (index: number, delta: -1 | 1) => void;
  onRemoveTask: (index: number) => void;
}>) {
  const t = useTranslations('jobBuilder');
  return (
    <section aria-label={t('tasksHeading')} className="lg:col-span-7 space-y-4 min-w-0">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="text-base sm:text-lg font-semibold text-ink">{t('tasksHeading')}</h2>
          <span className="px-2 py-0.5 rounded-xs bg-sunken border border-rule text-xs font-medium text-ink-2 tabular-nums">
            {tasks.length}
          </span>
        </div>
      </div>

      <div className="px-4 py-3 rounded-xs border border-rule bg-surface shadow-elev-1 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
        <label htmlFor="jb-job-tag" className="text-[13px] font-medium leading-snug text-ink sm:w-40 shrink-0">
          {t('tagLabel')}
        </label>
        <input
          id="jb-job-tag"
          type="text"
          value={tag}
          onChange={(event) => onChangeTag(event.target.value)}
          placeholder={t('tagPlaceholder')}
          className="w-full flex-1 min-w-0 min-h-[44px] md:min-h-[38px] px-3 rounded-xs bg-canvas border border-rule-strong text-base md:text-sm text-ink focus:border-accent transition-colors"
        />
      </div>

      <ol className="list-none m-0 p-0">
        {tasks.map((task, index) => (
          <li key={task.id}>
            {index > 0 && <PipelineConnector />}
            <JobBuilderTaskCard
              task={task}
              index={index}
              total={tasks.length}
              availableInputs={tasks.slice(0, index).map((item) => item.name).filter(Boolean)}
              savedCredentials={savedCredentials}
              onChange={(patch) => onUpdateTask(index, patch)}
              onMoveUp={() => onMoveTask(index, -1)}
              onMoveDown={() => onMoveTask(index, 1)}
              onRemove={() => onRemoveTask(index)}
            />
          </li>
        ))}
      </ol>

      <button
        type="button"
        onClick={onAddTask}
        className="w-full min-h-[44px] md:min-h-[40px] rounded-xs border border-dashed border-rule-strong/70 bg-surface text-sm font-medium text-ink-2 hover:text-accent-ink hover:border-accent-edge hover:bg-accent-soft/40 inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
      >
        <Plus aria-hidden="true" className="w-4 h-4" />
        <span>{t('addTask')}</span>
      </button>
    </section>
  );
}

export default function JobBuilderPageView() {
  const t = useTranslations('jobBuilder');
  const problemWording = useProblemWording();
  const origin = useSiteOrigin();
  const { copiedKey, copyText } = useCopyFeedback(2000);
  const signedIn = useViewerAccount() !== null;

  const [tasks, setTasks] = useState<BuilderTaskItem[]>(() => [...INITIAL_BUILDER_TASKS]);
  const [tag, setTag] = useState('');
  const [activeTab, setActiveTab] = useState<OutputTab>('json');
  const [runState, setRunState] = useState<JobRunState>({ phase: 'idle', downloadUrls: [] });
  const [savedCredentials, setSavedCredentials] = useState<SavedStorageCredentialOption[]>([]);
  const nextIdRef = useRef(4);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const tabRefs = useRef<Record<OutputTab, HTMLButtonElement | null>>({
    json: null,
    curl: null,
    typescript: null,
    python: null,
    cli: null,
  });

  useEffect(() => {
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!signedIn) {
      setSavedCredentials((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const controller = new AbortController();
    void fetch('/api/v1/storage/credentials', { signal: controller.signal })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((body: unknown) => {
        if (controller.signal.aborted) return;
        setSavedCredentials(parseSavedCredentialsResponse(body));
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [signedIn]);

  const payload = useMemo(() => buildJobPayload(tasks, tag), [tasks, tag]);
  const previewText = useMemo(() => {
    if (activeTab === 'json') return JSON.stringify(payload, null, 2);
    return buildJobSnippet(activeTab, payload, origin);
  }, [activeTab, payload, origin]);

  const addTask = () => {
    const num = nextIdRef.current++;
    const previousName = tasks.at(-1)?.name ?? '';
    setTasks((prev) => [
      ...prev,
      {
        id: `task-${num}`,
        name: `step-${num}`,
        operation: 'convert',
        input: previousName,
        output_format: 'pdf',
        filename: '',
        url: '',
        file: '',
        credential_ref: '',
        prefix: '',
        directory: '',
        optionsJson: '',
      },
    ]);
  };

  const updateTask = (index: number, patch: Partial<BuilderTaskItem>) => {
    setTasks((prev) => prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  };

  const moveTask = (index: number, delta: -1 | 1) => {
    setTasks((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeTask = (index: number) => {
    setTasks((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== index)));
  };

  const handleRunJob = async () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setRunState({ phase: 'submitting', downloadUrls: [] });
    try {
      const res = await fetch('/api/v1/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.status === 401) {
        setRunState({ phase: 'unauthenticated', downloadUrls: [] });
        return;
      }
      const jobId = extractCreatedJobId(data);
      if (!res.ok || !data || !jobId) {
        setRunState({
          phase: 'failed',
          downloadUrls: [],
          error: problemWording(data, res.status, t('run.submitFailed')),
        });
        return;
      }
      const initialDownloads = collectDownloadUrls(data);
      const initialStatus = typeof data.status === 'string' ? data.status : 'waiting';
      if (initialStatus === 'completed') {
        setRunState({ phase: 'completed', jobId, status: initialStatus, downloadUrls: initialDownloads });
        return;
      }
      setRunState({ phase: 'polling', jobId, status: initialStatus, downloadUrls: initialDownloads });

      let attempts = 0;
      pollTimerRef.current = setInterval(() => {
        attempts += 1;
        if (attempts > 60) {
          if (pollTimerRef.current) clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setRunState((prev) => ({ ...prev, phase: 'failed', error: t('run.timedOut') }));
          return;
        }
        void fetch(`/api/v1/jobs/${encodeURIComponent(jobId)}`)
          .then(async (pollRes) => ({
            ok: pollRes.ok,
            status: pollRes.status,
            body: (await pollRes.json().catch(() => null)) as Record<string, unknown> | null,
          }))
          .then(({ ok, status, body }) => {
            if (!ok || !body) {
              if (pollTimerRef.current) clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
              setRunState({ phase: 'failed', jobId, downloadUrls: [], error: problemWording(body, status, t('run.pollFailed')) });
              return;
            }
            const jobStatus = typeof body.status === 'string' ? body.status : 'waiting';
            const downloads = collectDownloadUrls(body);
            if (jobStatus === 'completed') {
              if (pollTimerRef.current) clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
              setRunState({ phase: 'completed', jobId, status: jobStatus, downloadUrls: downloads });
            } else if (jobStatus === 'failed' || jobStatus === 'cancelled') {
              if (pollTimerRef.current) clearInterval(pollTimerRef.current);
              pollTimerRef.current = null;
              setRunState({
                phase: 'failed',
                jobId,
                status: jobStatus,
                downloadUrls: downloads,
                error: typeof body.failedReason === 'string' ? body.failedReason : t('run.jobFailed'),
              });
            } else {
              setRunState({ phase: 'polling', jobId, status: jobStatus, downloadUrls: downloads });
            }
          })
          .catch((error) => {
            warnBrowserFailure('Polling job builder status failed', error);
          });
      }, 1000);
    } catch (error) {
      warnBrowserFailure('Submitting job builder run failed', error);
      setRunState({ phase: 'failed', downloadUrls: [], error: t('run.networkError') });
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, tab: OutputTab) => {
    const idx = OUTPUT_TABS.indexOf(tab);
    let next: OutputTab | null = null;
    if (event.key === 'ArrowRight') next = OUTPUT_TABS[(idx + 1) % OUTPUT_TABS.length];
    else if (event.key === 'ArrowLeft') next = OUTPUT_TABS[(idx - 1 + OUTPUT_TABS.length) % OUTPUT_TABS.length];
    else if (event.key === 'Home') next = OUTPUT_TABS[0];
    else if (event.key === 'End') next = OUTPUT_TABS.at(-1) ?? null;
    if (next) {
      event.preventDefault();
      setActiveTab(next);
      tabRefs.current[next]?.focus();
    }
  };

  const busy = runState.phase === 'submitting' || runState.phase === 'polling';

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <main id="main-content" className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
        <div className="border-b border-rule pb-6 mb-7">
          <h1 className="text-2xl sm:text-3xl text-ink">{t('title')}</h1>
          <p className="mt-1.5 text-sm sm:text-base text-ink-2 max-w-2xl">{t('lead')}</p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 xl:gap-8 items-start">
          <JobBuilderTasksSection
            tasks={tasks}
            tag={tag}
            savedCredentials={savedCredentials}
            onChangeTag={setTag}
            onAddTask={addTask}
            onUpdateTask={updateTask}
            onMoveTask={moveTask}
            onRemoveTask={removeTask}
          />

          <JobBuilderPreviewSection
            activeTab={activeTab}
            previewText={previewText}
            copiedKey={copiedKey}
            busy={busy}
            runState={runState}
            tabRefs={tabRefs}
            onSelectTab={setActiveTab}
            onTabKeyDown={handleTabKeyDown}
            onCopy={() => void copyText(previewText, 'jb-snippet')}
            onRunJob={() => void handleRunJob()}
          />
        </div>
      </main>

      <Footer />
    </div>
  );
}
