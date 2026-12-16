'use client';

import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { DocField } from './api-reference';
import { DOC } from './doc-text';
import { renderInlineCode } from './openapi-types';

const CHIP = 'rounded-xs bg-sunken text-ink-2 px-1.5 py-0.5';
/** Child lists deeper than this render when their <details> opens, keeping the hydrated payload small. */
const MAX_EAGER_DEPTH = 2;

export interface FieldListLabels {
  readonly in: Readonly<Record<'query' | 'path' | 'header', string>>;
  readonly required: string;
  readonly childProperties: string;
}

function FieldRow({
  field,
  labels,
  depth,
}: Readonly<{ field: DocField; labels: FieldListLabels; depth: number }>) {
  const [expanded, setExpanded] = useState(false);
  const hasChildren = field.children.length > 0;
  const deferChildren = depth >= MAX_EAGER_DEPTH;
  const showChildren = hasChildren && (!deferChildren || expanded);
  return (
    <div className="py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 font-mono text-sm">
        <span className="font-semibold text-accent-ink break-all">{field.name}</span>
        <span className="flex flex-wrap items-center gap-1.5 text-xs">
          {field.location && <span className={CHIP}>{labels.in[field.location]}</span>}
          <span className={CHIP}>{field.type}</span>
          {field.required && <span className="rounded-xs bg-danger-soft text-danger px-1.5 py-0.5">{labels.required}</span>}
        </span>
      </div>
      {field.description && <p className="mt-3 text-sm leading-relaxed text-ink">{renderInlineCode(field.description, DOC.smallCode)}</p>}
      {hasChildren && (
        <details
          className="mt-3 rounded-sm border border-rule p-3"
          onToggle={deferChildren ? (event) => setExpanded(event.currentTarget.open) : undefined}
        >
          <summary className="inline-flex min-h-6 items-center gap-1.5 text-sm text-ink-3 hover:text-ink cursor-pointer list-none [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-4 transition-transform [details[open]>summary>&]:rotate-180" aria-hidden="true" />
            {labels.childProperties}
          </summary>
          {showChildren && <FieldList fields={field.children} labels={labels} depth={depth + 1} />}
        </details>
      )}
    </div>
  );
}

export default function FieldList({
  fields,
  labels,
  depth = 0,
}: Readonly<{ fields: readonly DocField[]; labels: FieldListLabels; depth?: number }>) {
  return (
    <div className="my-5 divide-y divide-rule">
      {fields.map((field) => (
        <FieldRow key={`${field.location ?? 'body'}:${field.name}`} field={field} labels={labels} depth={depth} />
      ))}
    </div>
  );
}
