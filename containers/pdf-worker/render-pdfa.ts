/**
 * HTML → PDF → PDF/A-2b via wkhtmltopdf + Ghostscript (§8.1.2).
 */

import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const renderProcessOptions = {
  maxBuffer: 16 * 1024 * 1024,
  timeout: 30_000,
  killSignal: 'SIGKILL' as const,
};

const SRGB_ICC_CANDIDATES = [
  process.env.PDFA_SRGB_ICC_PROFILE,
  '/usr/share/color/icc/sRGB.icc',
  '/usr/share/color/icc/colord/sRGB.icc',
  '/usr/share/color/icc/icc/sRGB.icc',
].filter((p): p is string => typeof p === 'string' && p.length > 0);

async function findSrgbInDir(dir: string): Promise<string | null> {
  try {
    const files = await readdir(dir);
    const match = files.find(
      (f) => f.toLowerCase().includes('srgb') && f.toLowerCase().endsWith('.icc')
    );
    if (match) return join(dir, match);
  } catch {
    // directory missing
  }
  return null;
}

async function ghostscriptBundledSrgbProfile(): Promise<string | null> {
  const base = '/usr/share/ghostscript';
  try {
    const versions = await readdir(base);
    for (const version of versions.sort().reverse()) {
      const found = await findSrgbInDir(join(base, version, 'Resource/ColorProfiles'));
      if (found) return found;
    }
  } catch {
    return null;
  }
  return null;
}

async function resolveSrgbIccProfile(): Promise<string | null> {
  const bundled = await ghostscriptBundledSrgbProfile();
  if (bundled) return bundled;

  for (const path of SRGB_ICC_CANDIDATES) {
    try {
      await access(path);
      return path;
    } catch {
      // try next candidate
    }
  }

  for (const dir of [
    '/usr/share/color/icc/icc',
    '/usr/share/color/icc/colord',
    '/usr/share/color/icc',
  ]) {
    const found = await findSrgbInDir(dir);
    if (found) return found;
  }

  return null;
}

export async function renderHtmlToPdfA(html: string): Promise<Uint8Array> {
  // mkdtemp makes a new directory that only this user can open. The files in it
  // cannot be planted or read by another user of the shared temp directory.
  const workDir = await mkdtemp(join(tmpdir(), 'ct-packet-'));
  const htmlPath = join(workDir, 'packet.html');
  const pdfPath = join(workDir, 'packet.pdf');
  const pdfaPath = join(workDir, 'packet-pdfa.pdf');

  try {
    await writeFile(htmlPath, html, 'utf8');

    await execFileAsync(
      'wkhtmltopdf',
      [
        '--quiet',
        '--encoding',
        'utf-8',
        // Block wkhtmltopdf from reading local files / following file: and
        // intranet references embedded in the (Worker-supplied) HTML. Without
        // this, crafted packet HTML could exfiltrate container files or hit
        // internal endpoints (SSRF). Evidence-packet HTML is self-contained, so
        // disabling local-file access does not affect a normal render.
        '--disable-local-file-access',
        // Attacker-influenced packet HTML must not execute script or fetch
        // remote resources during render (issue #65).
        '--disable-javascript',
        '--disable-external-links',
        '--no-images',
        '--print-media-type',
        '--page-size',
        'A4',
        '--margin-top',
        '20mm',
        '--margin-bottom',
        '20mm',
        '--margin-left',
        '22mm',
        '--margin-right',
        '22mm',
        htmlPath,
        pdfPath,
      ],
      renderProcessOptions
    );

    const iccProfile = await resolveSrgbIccProfile();
    if (!iccProfile) {
      throw new Error(
        'sRGB ICC profile not found (install icc-profiles-free or ghostscript Resource/ColorProfiles)'
      );
    }
    const gsArgs = [
      '-dPDFA=2',
      '-dBATCH',
      '-dNOPAUSE',
      '-dNOOUTERSAVE',
      '-sProcessColorModel=DeviceRGB',
      '-sDEVICE=pdfwrite',
      '-dPDFACompatibilityPolicy=1',
      '-dEmbedAllFonts=true',
      '-sColorConversionStrategy=RGB',
      `-sOutputICCProfile=${iccProfile}`,
      `-sOutputFile=${pdfaPath}`,
      pdfPath,
    ];

    await execFileAsync('gs', gsArgs, renderProcessOptions);

    const bytes = await readFile(pdfaPath);
    return new Uint8Array(bytes);
  } finally {
    // A cleanup error must not replace the render error.
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
