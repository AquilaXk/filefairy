import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { POST as captureJobsPost } from '@/app/api/capture/jobs/route';
import { validateCaptureOptions } from '@/lib/capture-options';
import { postProcessCapturedPdf } from '@/lib/capture/website-capture';
import { extractPdfDocument } from '@/lib/conversions/pdf-text-document';
import { extractPdfTextLayerPages } from '@/lib/conversions/pdf-text-geometry';
import { validateJobGraph } from '@/lib/jobs';
import { openCaptureJobOptions, openPasswordOption, sealPasswordOption } from '@/lib/queue/option-secrets';
import { resourceQueues } from '@/lib/queue/conversion-queue';
import { redactForOutput } from '@/lib/security/redact';
import { UnsupportedOptionError } from '@/lib/types';

async function makeFourPagePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 4; i++) {
    const page = doc.addPage([400, 300]);
    page.drawText(`Captured Page Body ${i}`, { x: 40, y: 150, size: 14, font });
  }
  return Buffer.from(await doc.save());
}

describe('capture/website extended options and security bounds', () => {
  const targetUrl = new URL('https://docs.example.com/guide');

  it('rejects forbidden hop-by-hop, Host, Cookie, and Authorization custom headers', () => {
    const forbiddenHeaders: Array<Record<string, string>> = [
      { Host: 'internal.local' },
      { Cookie: 'session=abc' },
      { Authorization: 'Bearer secret' },
      { Connection: 'keep-alive' },
      { 'Transfer-Encoding': 'chunked' },
      { 'Proxy-Authorization': 'Basic abc' },
      { 'X-Forwarded-For': '127.0.0.1' },
      { 'X-Custom': 'line1\r\nInjected: true' },
    ];
    for (const forbidden of forbiddenHeaders) {
      expect(() => validateCaptureOptions({ headers: forbidden }, targetUrl)).toThrow(UnsupportedOptionError);
    }

    expect(() =>
      validateCaptureOptions({ headers: { 'Accept-Language': 'en-US', 'X-Theme': 'light' } }, targetUrl)
    ).not.toThrow();
  });

  it('restricts cookies strictly to the target origin and rejects cross-origin or wildcard domains', () => {
    expect(() =>
      validateCaptureOptions(
        { cookies: [{ name: 'sid', value: 'ok123', domain: 'docs.example.com', path: '/', secure: true, sameSite: 'Lax' }] },
        targetUrl
      )
    ).not.toThrow();

    expect(() =>
      validateCaptureOptions({ cookies: [{ name: 'sid', value: 'x', domain: 'other.example.com' }] }, targetUrl)
    ).toThrow(UnsupportedOptionError);

    expect(() =>
      validateCaptureOptions({ cookies: [{ name: 'sid', value: 'x', domain: '.example.com' }] }, targetUrl)
    ).toThrow(UnsupportedOptionError);

    expect(() =>
      validateCaptureOptions({ cookies: [{ name: 'sid', value: 'a; evil=1' }] }, targetUrl)
    ).toThrow(UnsupportedOptionError);

    expect(() =>
      validateCaptureOptions({ cookies: [{ name: 'sid', value: 'ok', secure: false }] }, targetUrl)
    ).toThrow(UnsupportedOptionError);
  });

  it('validates cssMediaType, waitForElement, closeCookieBanners, addCss, and PDF options fail-closed', () => {
    expect(() =>
      validateCaptureOptions(
        {
          cssMediaType: 'print',
          waitForElement: '#article-ready',
          closeCookieBanners: true,
          addCss: 'body { font-size: 14px; }',
          pdf: {
            marginTop: 15,
            marginRight: 10,
            marginBottom: 20,
            marginLeft: 12,
            displayHeaderFooter: true,
            headerTemplate: '<div style="font-size:9px"><span class="title"></span></div>',
            footerTemplate: 'Page <span class="pageNumber"></span> / <span class="totalPages"></span>',
            pageRanges: '1-2,4',
          },
        },
        targetUrl
      )
    ).not.toThrow();

    expect(() => validateCaptureOptions({ cssMediaType: 'handheld' as unknown as 'screen' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ waitForElement: 'div\n#x' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: '@import url("https://evil.test/a.css");' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: '@\\69mport url("https://evil.test/a.css");' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url(https://evil.test/track.png); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url("https://attacker.example/leak?x=a)b"); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: `body { background: url('https://attacker.example/a"b'); }` }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url("https://attacker.example/leak" /*)*/ ); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url/*x*/("https://attacker.example/x"); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: image-set("https://attacker.example/leak.png" 1x); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: -webkit-image-set("https://attacker.example/leak.png" 1x); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: '@font-face { src: src("https://attacker.example/font.woff2"); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url(file:///etc/passwd); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { width: expression(alert(1)); }' }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ addCss: 'body { background: url(data:image/png;base64,iVBORw0KGgo=); }' }, targetUrl)).not.toThrow();
    expect(() => validateCaptureOptions({ addCss: 'body { background: url("data:image/png;base64,iVBORw0KGgo="); }' }, targetUrl)).not.toThrow();
    expect(() => validateCaptureOptions({ pdf: { marginTop: 80 } }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ pdf: { headerTemplate: '<script>alert(1)</script>' } }, targetUrl)).toThrow(UnsupportedOptionError);
    expect(() => validateCaptureOptions({ pdf: { pageRanges: '3-1' } }, targetUrl)).toThrow(UnsupportedOptionError);
  });

  it('enforces capture option validation inside validateJobGraph at submission', () => {
    const bad = validateJobGraph({
      nodes: {
        cap: {
          op: 'capture.website',
          url: 'https://docs.example.com/page',
          targetFormat: 'pdf',
          options: {
            capture: {
              headers: { Authorization: 'Bearer nope' },
            },
          },
        },
        out: { op: 'export.internal', input: 'cap' },
      },
    } as never);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.path === 'nodes.cap.options.capture')).toBe(true);
  });

  it('applies PDF pageRanges and displayHeaderFooter templates onto captured PDF bytes', async () => {
    const rawPdf = await makeFourPagePdf();
    const processed = await postProcessCapturedPdf(
      rawPdf,
      {
        pdf: {
          pageRanges: '2-3',
          displayHeaderFooter: true,
          headerTemplate: '<span class="title"></span>',
          footerTemplate: 'Page <span class="pageNumber"></span> of <span class="totalPages"></span>',
        },
      },
      { title: 'Quarterly Report', url: 'https://docs.example.com/report' }
    );

    const doc = await PDFDocument.load(processed);
    expect(doc.getPageCount()).toBe(2);

    const extracted = await extractPdfDocument(processed);
    expect(extracted.text).toContain('Captured Page Body 2');
    expect(extracted.text).toContain('Captured Page Body 3');
    expect(extracted.text).not.toContain('Captured Page Body 1');
    expect(extracted.text).not.toContain('Captured Page Body 4');
    expect(extracted.text).toContain('Quarterly Report');

    const perPage = await extractPdfTextLayerPages(processed, new Set([1, 2]));
    expect(perPage.get(1)?.text).toContain('Page 1 of 2');
    expect(perPage.get(2)?.text).toContain('Page 2 of 2');
  });

  it('verifies native/capture-website/capture.py origin-scoping and 4-sided margin helpers in Python', () => {
    const driverDir = path.resolve(process.cwd(), 'native', 'capture-website');
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(driverDir)})
import capture
out = {
  "same_ok": capture.same_origin("https://docs.example.com/a", "https://docs.example.com:443/b"),
  "cross_host": capture.same_origin("https://cdn.example.com/a", "https://docs.example.com/b"),
  "cross_scheme": capture.same_origin("http://docs.example.com/a", "https://docs.example.com/b"),
  "headers": capture.sanitize_capture_headers({
    "X-Theme": "dark",
    "Authorization": "Bearer secret",
    "Host": "evil.local",
    "Cookie": "a=b",
    "X-Bad": "a\\r\\nb"
  }),
  "cookies": capture.sanitize_capture_cookies([
    {"name": "ok", "value": "1", "domain": "docs.example.com", "sameSite": "Strict", "secure": False},
    {"name": "wild", "value": "2", "domain": ".example.com"},
    {"name": "other", "value": "3", "domain": "evil.com"}
  ], "https://docs.example.com/page"),
  "margins": capture.extract_pdf_margins_mm({"margin": 10, "marginTop": 15, "marginLeft": 5, "marginBottom": 99}),
  "media_screen": capture.build_css_media_script("screen"),
  "media_print": capture.build_css_media_script("print"),
  "media_none": capture.build_css_media_script(None),
  "css_ok": capture.is_safe_add_css('body { background: url("data:image/png;base64,iVBORw0KGgo="); }'),
  "css_paren_bypass": capture.is_safe_add_css('body { background: url("https://attacker.example/leak?x=a)b"); }'),
  "css_quote_bypass": capture.is_safe_add_css(${JSON.stringify(`body { background: url('https://attacker.example/a"b'); }`)}),
  "css_comment_bypass": capture.is_safe_add_css('body { background: url("https://attacker.example/leak" /*)*/ ); }'),
  "css_imageset": capture.is_safe_add_css('body { background: image-set("https://attacker.example/leak.png" 1x); }')
}
print(json.dumps(out))
`;
    const stdout = execFileSync('/usr/bin/python3', ['-c', pyScript], { encoding: 'utf-8' });
    const parsed = JSON.parse(stdout);
    expect(parsed.same_ok).toBe(true);
    expect(parsed.cross_host).toBe(false);
    expect(parsed.cross_scheme).toBe(false);
    expect(parsed.headers).toEqual([['X-Theme', 'dark']]);
    expect(parsed.cookies).toHaveLength(1);
    expect(parsed.cookies[0]).toMatchObject({
      name: 'ok',
      value: '1',
      domain: 'docs.example.com',
      hostOnly: true,
      secure: true,
      sameSite: 'Strict',
    });
    expect(parsed.margins).toEqual([5.0, 15.0, 10.0, 50.0]);
    expect(parsed.media_screen).toContain('cssRules');
    expect(parsed.media_screen).toContain('"screen"');
    expect(parsed.media_print).toContain('"print"');
    expect(parsed.media_none).toBeNull();
    expect(parsed.css_ok).toBe(true);
    expect(parsed.css_paren_bypass).toBe(false);
    expect(parsed.css_quote_bypass).toBe(false);
    expect(parsed.css_comment_bypass).toBe(false);
    expect(parsed.css_imageset).toBe(false);
  });

  it('redacts capture cookies/headers on output and seals them at rest in queued jobs and /api/capture/jobs', async () => {
    const rawOpts = {
      capture: {
        cookies: [{ name: 'sid', value: 'SUPER_SECRET_COOKIE_VAL', sameSite: 'Strict' as const }],
        headers: { 'X-Custom-Token': 'SUPER_SECRET_HEADER_VAL' },
        cssMediaType: 'screen' as const,
      },
    };
    const redacted = redactForOutput(rawOpts);
    const redactedJson = JSON.stringify(redacted);
    expect(redactedJson).not.toContain('SUPER_SECRET_COOKIE_VAL');
    expect(redactedJson).not.toContain('SUPER_SECRET_HEADER_VAL');
    expect(redacted.capture.cookies).toBe('***');
    expect(redacted.capture.headers).toBe('***');

    const sealed = sealPasswordOption(rawOpts, 'job_cap_seal_1');
    const sealedJson = JSON.stringify(sealed);
    expect(sealedJson).not.toContain('SUPER_SECRET_COOKIE_VAL');
    expect(sealedJson).not.toContain('SUPER_SECRET_HEADER_VAL');
    const opened = openPasswordOption(sealed, 'job_cap_seal_1');
    expect(opened.capture.cookies).toEqual(rawOpts.capture.cookies);
    expect(opened.capture.headers).toEqual(rawOpts.capture.headers);
    // Unsealed plaintext capture cookies/headers must fail closed when opened by a worker.
    expect(() => openPasswordOption(rawOpts, 'job_cap_unsealed_1')).toThrow(/unsealed capture/i);

    // Direct /api/capture/jobs accepts extended capture options, seals cookies/headers, and refuses forbidden headers.
    const okRes = await captureJobsPost(
      new NextRequest('http://localhost/api/capture/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '2001:db8:ca9:1::1' },
        body: JSON.stringify({
          url: 'https://docs.example.com/guide',
          targetFormat: 'pdf',
          options: {
            cssMediaType: 'screen',
            closeCookieBanners: true,
            cookies: [{ name: 'sid', value: 'ROUTE_COOKIE_SECRET', sameSite: 'Strict' }],
            headers: { 'X-Theme': 'ROUTE_HEADER_SECRET' },
            pdf: { marginTop: 15, displayHeaderFooter: true, pageRanges: '1-2' },
          },
        }),
      })
    );
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as { jobId: string };
    const queued = await resourceQueues.memory.getJob(okBody.jobId);
    expect(queued).toBeDefined();
    expect(JSON.stringify(queued!.data)).not.toContain('ROUTE_COOKIE_SECRET');
    expect(JSON.stringify(queued!.data)).not.toContain('ROUTE_HEADER_SECRET');
    const openedJobOpts = openCaptureJobOptions(queued!.data.captureJob?.options, okBody.jobId);
    expect(openedJobOpts?.cookies?.[0]?.value).toBe('ROUTE_COOKIE_SECRET');
    expect(openedJobOpts?.headers?.['X-Theme']).toBe('ROUTE_HEADER_SECRET');
    expect(openedJobOpts?.pdf?.pageRanges).toBe('1-2');

    const badRes = await captureJobsPost(
      new NextRequest('http://localhost/api/capture/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '2001:db8:ca9:2::1' },
        body: JSON.stringify({
          url: 'https://docs.example.com/guide',
          targetFormat: 'pdf',
          options: {
            headers: { Authorization: 'Bearer nope' },
          },
        }),
      })
    );
    expect(badRes.status).toBe(422);
  });
});
