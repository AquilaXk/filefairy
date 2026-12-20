'use client';

import { useRef, useState } from 'react';
import { useTranslations } from '#intl';
import type { ApiKeyEditPayload } from '@/components/dashboard/ApiKeyDialogs';
import { useDashboardErrorWording } from '@/components/i18n/error-wording';
import { warnBrowserFailure } from '@/lib/browser-failure';

function createIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function useApiKeyEditAndRotate({
  fetchKeysAndQuota,
  onRotatedSecret,
}: Readonly<{
  fetchKeysAndQuota: () => Promise<void>;
  onRotatedSecret: (secretKey: string, graceExpiresAt?: number) => void;
}>) {
  const t = useTranslations('dashboard.errors');
  const problemWording = useDashboardErrorWording();

  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editPending, setEditPending] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null);
  const [rotatePending, setRotatePending] = useState(false);
  const [rotateError, setRotateError] = useState<string | null>(null);
  const rotateIdempotencyRef = useRef<{ signature: string; key: string } | null>(null);

  const requestEdit = (id: string | null) => {
    setEditError(null);
    setEditingKeyId(id);
  };

  const confirmEdit = async (id: string, payload: ApiKeyEditPayload) => {
    setEditPending(true);
    setEditError(null);
    try {
      const res = await fetch(`/api/keys/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        setEditError(problemWording(data, res.status, t('editKey')));
        return;
      }
      setEditingKeyId(null);
      await fetchKeysAndQuota();
    } catch (error) {
      warnBrowserFailure('Updating API key failed', error);
      setEditError(t('editKeyNetwork'));
    } finally {
      setEditPending(false);
    }
  };

  const requestRotate = (id: string | null) => {
    setRotateError(null);
    setRotatingKeyId(id);
    rotateIdempotencyRef.current = null;
  };

  const confirmRotate = async (id: string, gracePeriodSeconds: number) => {
    const signature = `${id}:${gracePeriodSeconds}`;
    if (!rotateIdempotencyRef.current || rotateIdempotencyRef.current.signature !== signature) {
      rotateIdempotencyRef.current = { signature, key: createIdempotencyKey() };
    }
    const idempotencyKey = rotateIdempotencyRef.current.key;
    setRotatePending(true);
    setRotateError(null);
    try {
      const res = await fetch(`/api/keys/${encodeURIComponent(id)}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ gracePeriodSeconds }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.ok && data?.success === true && typeof data.secretKey === 'string') {
        rotateIdempotencyRef.current = null;
        setRotatingKeyId(null);
        const grace = typeof data.graceExpiresAt === 'number' ? data.graceExpiresAt : 0;
        onRotatedSecret(data.secretKey, grace);
        await fetchKeysAndQuota();
        return;
      }
      setRotateError(problemWording(data, res.status, t('rotateKey')));
    } catch (error) {
      warnBrowserFailure('Rotating API key failed', error);
      setRotateError(t('rotateKeyNetwork'));
    } finally {
      setRotatePending(false);
    }
  };

  return {
    editingKeyId,
    editPending,
    editError,
    rotatingKeyId,
    rotatePending,
    rotateError,
    requestEdit,
    confirmEdit,
    requestRotate,
    confirmRotate,
  };
}
