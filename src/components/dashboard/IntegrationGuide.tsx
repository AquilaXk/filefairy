'use client';

import React, { useRef, useState } from 'react';
import { useTranslations } from '#intl';
import { Check, Code2, Copy } from 'lucide-react';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';

type SnippetLanguage = 'curl' | 'node' | 'python';

const SNIPPET_TABS: ReadonlyArray<SnippetLanguage> = ['curl', 'node', 'python'];

const TAB_LABELS: Record<SnippetLanguage, string> = {
  curl: 'cURL',
  node: 'Node.js',
  python: 'Python',
};

interface IntegrationGuideProps {
  sampleKeyDisplay: string;
  apiOrigin: string;
}

/** The code samples of the guide: each posts a file to the conversion route of `origin`, the site that serves this page. */
export function integrationSnippets(origin: string, sampleKeyDisplay: string): Record<SnippetLanguage, string> {
  return {
    curl: String.raw`curl -X POST "${origin}/api/v1/convert" \
  -H "Authorization: Bearer ${sampleKeyDisplay}" \
  -F "file=@document.docx" \
  -F "targetFormat=pdf"`,
    node: `import fs from 'node:fs';

const formData = new FormData();
formData.append('file', new Blob([fs.readFileSync('document.docx')]), 'document.docx');
formData.append('targetFormat', 'pdf');

const res = await fetch('${origin}/api/v1/convert', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ${sampleKeyDisplay}',
  },
  body: formData,
});

const result = await res.json();
console.log(result);`,
    python: `import requests

url = "${origin}/api/v1/convert"
headers = {"Authorization": "Bearer ${sampleKeyDisplay}"}
with open("document.docx", "rb") as source_file:
    response = requests.post(
        url,
        headers=headers,
        files={"file": source_file},
        data={"targetFormat": "pdf"},
        timeout=60,
    )
print(response.json())`,
  };
}

export function IntegrationGuide({ sampleKeyDisplay, apiOrigin }: Readonly<IntegrationGuideProps>) {
  const t = useTranslations('dashboard.guide');
  const [codeTab, setCodeTab] = useState<SnippetLanguage>('curl');
  const { copiedKey, copyText } = useCopyFeedback(2000);
  const copiedSnippet = copiedKey === 'snippet';
  const tabRefs = useRef<Record<SnippetLanguage, HTMLButtonElement | null>>({
    curl: null,
    node: null,
    python: null,
  });

  const codeSnippets = integrationSnippets(apiOrigin, sampleKeyDisplay);

  const handleCopySnippet = () => {
    void copyText(codeSnippets[codeTab], 'snippet');
  };

  const handleTabKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    currentTab: SnippetLanguage
  ) => {
    const currentIndex = SNIPPET_TABS.indexOf(currentTab);
    if (currentIndex === -1) return;

    let nextTab: SnippetLanguage | null = null;
    if (event.key === 'ArrowRight') {
      nextTab = SNIPPET_TABS[(currentIndex + 1) % SNIPPET_TABS.length] ?? null;
    } else if (event.key === 'ArrowLeft') {
      nextTab = SNIPPET_TABS[(currentIndex - 1 + SNIPPET_TABS.length) % SNIPPET_TABS.length] ?? null;
    } else if (event.key === 'Home') {
      nextTab = SNIPPET_TABS[0] ?? null;
    } else if (event.key === 'End') {
      nextTab = SNIPPET_TABS.at(-1) ?? null;
    }

    if (nextTab) {
      event.preventDefault();
      setCodeTab(nextTab);
      tabRefs.current[nextTab]?.focus();
    }
  };

  const activeTabId = `sdk-guide-tab-${codeTab}`;

  return (
    <div className="border-t border-rule pt-6 min-w-0">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
        <div className="flex items-start gap-3">
          <div className="text-accent-ink shrink-0">
            <Code2 className="w-5 h-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-lg text-ink">
              {t('heading')}
            </h2>
            <p className="text-xs text-ink-2 mt-0.5">
              {t('intro')}
            </p>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={t('languageLabel')}
          className="flex rounded-md bg-sunken p-1 border border-rule self-start sm:self-auto"
        >
          {SNIPPET_TABS.map((tab) => {
            const isSelected = codeTab === tab;
            return (
              <button
                key={tab}
                id={`sdk-guide-tab-${tab}`}
                ref={(el) => {
                  tabRefs.current[tab] = el;
                }}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls="sdk-guide-tabpanel"
                tabIndex={isSelected ? 0 : -1}
                onClick={() => setCodeTab(tab)}
                onKeyDown={(event) => handleTabKeyDown(event, tab)}
                className={`min-h-[44px] px-3 py-1.5 text-xs rounded-sm transition-colors ${
                  isSelected
                    ? 'bg-surface text-ink font-medium shadow-elev-1'
                    : 'text-ink-3 hover:text-ink font-normal'
                }`}
              >
                {TAB_LABELS[tab]}
              </button>
            );
          })}
        </div>
      </div>

      <div
        id="sdk-guide-tabpanel"
        role="tabpanel"
        aria-labelledby={activeTabId}
        className="relative mt-4 min-w-0"
      >
        <pre tabIndex={0} className="p-4 pr-24 rounded-md bg-sunken text-ink-2 font-mono text-xs overflow-x-auto max-w-full leading-relaxed border border-rule">
          <code>{codeSnippets[codeTab]}</code>
        </pre>
        <button
          type="button"
          onClick={handleCopySnippet}
          aria-label={copiedSnippet ? undefined : t('copyLabel', { language: TAB_LABELS[codeTab] })}
          className="min-w-[44px] min-h-[44px] absolute top-2 right-2 inline-flex items-center justify-center gap-1.5 px-2.5 rounded-sm bg-surface hover:bg-canvas border border-rule text-ink-2 hover:text-ink text-xs font-medium transition-colors"
        >
          {copiedSnippet ? (
            <>
              <Check className="w-3.5 h-3.5 text-success" aria-hidden="true" />
              <span>{t('copied')}</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{t('copy')}</span>
            </>
          )}
        </button>
        <output aria-live="polite" className="sr-only">
          {copiedSnippet ? t('copiedAnnouncement', { language: TAB_LABELS[codeTab] }) : ''}
        </output>
      </div>
    </div>
  );
}
