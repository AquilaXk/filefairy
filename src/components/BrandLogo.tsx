'use client';

import React from 'react';
import { useTranslations } from '#intl';

/**
 * The FileFairy brand mark. The artwork lives in `public/filefairy-logo.webp`.
 * The header uses the same file at every size, so the mark stays identical
 * in the header, the README, and the favicon set.
 */
const LOGO_SRC = '/filefairy-logo.webp';

type LogoSizePreset = 'sm' | 'md' | 'lg' | 'xl';

interface BrandLogoProps {
  size?: LogoSizePreset | number;
  showText?: boolean;
  className?: string;
  iconClassName?: string;
}

interface BrandIconProps {
  size?: number;
  className?: string;
  decorative?: boolean;
}

export function BrandIcon({ size = 32, className = '', decorative = false }: Readonly<BrandIconProps>) {
  const t = useTranslations('header');
  return (
    // eslint-disable-next-line @next/next/no-img-element -- the mark is a fixed public asset at a fixed size
    <img
      src={LOGO_SRC}
      width={size}
      height={size}
      alt={decorative ? '' : t('brandName')}
      aria-hidden={decorative ? 'true' : undefined}
      className={`shrink-0 object-contain ${className}`}
    />
  );
}

const SIZE_MAP: Record<LogoSizePreset, { pixelSize: number; textClass: string }> = {
  sm: { pixelSize: 26, textClass: 'text-lg' },
  md: { pixelSize: 32, textClass: 'text-xl md:text-2xl' },
  lg: { pixelSize: 44, textClass: 'text-2xl md:text-3xl' },
  xl: { pixelSize: 56, textClass: 'text-3xl md:text-4xl' },
};

function resolveNumericTextClass(size: number): string {
  if (size >= 40) return 'text-2xl md:text-3xl';
  if (size >= 32) return 'text-xl md:text-2xl';
  return 'text-lg';
}

/** The mark beside the "FileFairy" wordmark, as a mark and a wordmark sit in the reference headers. */
export default function BrandLogo({ size = 'md', showText = true, className = '', iconClassName = '' }: Readonly<BrandLogoProps>) {
  const t = useTranslations('header');
  const resolved = typeof size === 'number' ? { pixelSize: size, textClass: resolveNumericTextClass(size) } : SIZE_MAP[size];

  return (
    <div className={`inline-flex items-center gap-2.5 select-none ${className}`}>
      <BrandIcon size={resolved.pixelSize} className={iconClassName} decorative={showText} />
      {showText && (
        <span className={`font-sans tracking-tight font-bold transition-colors flex items-center leading-none ${resolved.textClass} text-ink`}>
          {t('brandName')}
        </span>
      )}
    </div>
  );
}
