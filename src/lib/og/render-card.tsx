import React from 'react';
import { ImageResponse } from 'next/og';
import { BRAND_LOGO_DATA_URI } from './brand-mark';
import { loadOgFonts } from './fonts';
import type { OgCardSpec } from './resolve-card';

/**
 * 1200x630 OpenGraph / Twitter (`summary_large_image`) / KakaoTalk social preview card renderer built on `next/og`.
 *
 * Layout and visual hierarchy use standard social preview dimensions paired with a format-bridge pill motif:
 *  - Exact `1200x630` canvas with a `1080x510` inner safe frame (`padding: 56px 60px`) so X/Twitter's
 *    `2:1` vertical crop and KakaoTalk's rounded preview container clip zero glyphs or badges.
 *  - Pre-rendered 96x96 PNG data URI of `public/filefairy-logo.webp` (`./brand-mark`), so `next/og`
 *    renders the same artwork as `src/components/BrandLogo.tsx` without loading `sharp` in `webslim`.
 */

export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

function headlineFontSize(headline: string, hasFormatBridge: boolean): number {
  const len = headline.length;
  if (hasFormatBridge) {
    if (len <= 20) return 56;
    if (len <= 32) return 48;
    return 42;
  }
  if (len <= 20) return 62;
  if (len <= 32) return 52;
  return 44;
}

function BrandMark({ size }: Readonly<{ size: number }>) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- Satori renders data-URI img elements inside ImageResponse
    <img src={BRAND_LOGO_DATA_URI} width={size} height={size} alt="" />
  );
}

function FormatBridge({ sourceBadge, targetBadge }: Readonly<{ sourceBadge: string; targetBadge?: string }>) {
  if (!targetBadge) {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          marginBottom: 22,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '10px 22px',
            borderRadius: 14,
            background: 'rgba(102, 68, 214, 0.22)',
            border: '1px solid rgba(189, 164, 252, 0.44)',
            color: '#DDD6FE',
            fontSize: 26,
            fontWeight: 700,
            letterSpacing: '0.04em',
          }}
        >
          <div
            style={{
              width: 10,
              height: 10,
              borderRadius: 999,
              background: '#C998F2',
            }}
          />
          <span>.{sourceBadge}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 18,
        marginBottom: 24,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '12px 26px',
          borderRadius: 16,
          background: 'rgba(25, 22, 42, 0.90)',
          border: '1.5px solid rgba(167, 154, 206, 0.34)',
          color: '#F3F0FA',
          fontSize: 28,
          fontWeight: 700,
          letterSpacing: '0.04em',
        }}
      >
        <div
          style={{
            width: 10,
            height: 10,
            borderRadius: 999,
            background: '#BDA4FC',
          }}
        />
        <span>{sourceBadge}</span>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 52,
          height: 52,
          borderRadius: 999,
          background: 'linear-gradient(135deg, rgba(201, 152, 242, 0.28) 0%, rgba(102, 68, 214, 0.38) 100%)',
          border: '1px solid rgba(201, 152, 242, 0.45)',
        }}
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
          <path
            d="M5 12H19M19 12L13 6M19 12L13 18"
            stroke="#DDD6FE"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '12px 28px',
          borderRadius: 16,
          background: 'linear-gradient(135deg, rgba(102, 68, 214, 0.40) 0%, rgba(177, 138, 233, 0.32) 100%)',
          border: '1.5px solid rgba(201, 152, 242, 0.56)',
          color: '#FFFFFF',
          fontSize: 28,
          fontWeight: 700,
          letterSpacing: '0.04em',
        }}
      >
        <div
          style={{
            width: 10,
            height: 10,
            borderRadius: 999,
            background: '#C998F2',
          }}
        />
        <span>{targetBadge}</span>
      </div>
    </div>
  );
}

function OgCardCanvas({ spec }: Readonly<{ spec: OgCardSpec }>) {
  const hasBridge = Boolean(spec.sourceBadge);
  const titleSize = headlineFontSize(spec.headline, hasBridge);

  return (
    <div
      style={{
        width: OG_IMAGE_WIDTH,
        height: OG_IMAGE_HEIGHT,
        display: 'flex',
        position: 'relative',
        backgroundColor: '#0E0C18',
        backgroundImage:
          'radial-gradient(circle at 14% 16%, rgba(201, 152, 242, 0.24) 0%, rgba(14, 12, 24, 0) 52%), radial-gradient(circle at 86% 82%, rgba(102, 68, 214, 0.32) 0%, rgba(14, 12, 24, 0) 54%)',
        padding: '44px 52px',
        fontFamily: '"EasyConvert Sans"',
        color: '#F5F3FB',
      }}
    >
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          borderRadius: 28,
          padding: '44px 52px',
          background: 'linear-gradient(180deg, rgba(30, 26, 48, 0.84) 0%, rgba(18, 16, 30, 0.94) 100%)',
          border: '1px solid rgba(189, 164, 252, 0.22)',
          boxShadow: '0 24px 60px rgba(8, 6, 18, 0.55)',
        }}
      >
        {/* Top brand & eyebrow row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <BrandMark size={48} />
            <span
              style={{
                fontSize: 30,
                fontWeight: 700,
                letterSpacing: '-0.02em',
                color: '#FFFFFF',
              }}
            >
              FileFairy
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              padding: '8px 18px',
              borderRadius: 999,
              background: 'rgba(39, 30, 66, 0.88)',
              border: '1px solid rgba(189, 164, 252, 0.34)',
              color: '#DDD6FE',
              fontSize: 18,
              fontWeight: 700,
              letterSpacing: '0.06em',
            }}
          >
            {spec.eyebrow}
          </div>
        </div>

        {/* Center hero block */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            marginTop: 8,
            marginBottom: 8,
          }}
        >
          {spec.sourceBadge ? (
            <FormatBridge sourceBadge={spec.sourceBadge} targetBadge={spec.targetBadge} />
          ) : null}

          <div
            style={{
              display: 'flex',
              fontSize: titleSize,
              fontWeight: 700,
              lineHeight: 1.16,
              letterSpacing: '-0.025em',
              color: '#FFFFFF',
              marginBottom: 18,
            }}
          >
            {spec.headline}
          </div>

          <div
            style={{
              display: 'flex',
              fontSize: 25,
              fontWeight: 400,
              lineHeight: 1.48,
              color: '#B8B1CC',
              maxWidth: 960,
              wordBreak: spec.locale === 'ko' ? 'keep-all' : 'normal',
            }}
          >
            {spec.description}
          </div>

          {spec.pills && spec.pills.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 24 }}>
              {spec.pills.map((pill) => (
                <div
                  key={pill}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    padding: '7px 16px',
                    borderRadius: 10,
                    background: 'rgba(39, 30, 66, 0.72)',
                    border: '1px solid rgba(189, 164, 252, 0.24)',
                    color: '#DDD6FE',
                    fontSize: 17,
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                  }}
                >
                  {pill}
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {/* Bottom footer bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            paddingTop: 22,
            borderTop: '1px solid rgba(189, 164, 252, 0.16)',
            width: '100%',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              style={{
                width: 9,
                height: 9,
                borderRadius: 999,
                background: '#34D399',
              }}
            />
            <span style={{ fontSize: 21, fontWeight: 700, color: '#EDEBF6', letterSpacing: '-0.01em' }}>
              convert.aquilaxk.site
            </span>
          </div>

          <span style={{ fontSize: 20, fontWeight: 400, color: '#B8B1CC' }}>{spec.footerRight}</span>
        </div>
      </div>
    </div>
  );
}

export async function renderOgCardPng(spec: OgCardSpec): Promise<Uint8Array> {
  const fonts = await loadOgFonts();
  const response = new ImageResponse(<OgCardCanvas spec={spec} />, {
    width: OG_IMAGE_WIDTH,
    height: OG_IMAGE_HEIGHT,
    fonts,
  });
  return new Uint8Array(await response.arrayBuffer());
}
