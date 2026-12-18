// Mihomo (Clash Meta) core binary resolution, version probing, ephemeral port
// allocation, and on-demand download from official GitHub releases.
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { delimiter, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { DEFAULT_MIHOMO_VERSION, selectMihomoAsset } from '../common/clash.ts'
import { stateDir } from '../common/config.ts'
import { agyFetch, agyFetchDirect, formatFetchError } from './net.ts'

export function clashStateDir(): string {
  return join(stateDir(), 'clash')
}

function isExecutableFile(p: string): boolean {
  return Boolean(p) && existsSync(p)
}

function findInPath(names: readonly string[]): string | null {
  const pathEnv = process.env.PATH ?? ''
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const cand = join(dir, name.endsWith(ext) ? name : name + ext)
        if (isExecutableFile(cand)) return cand
      }
    }
  }
  return null
}

/** Resolve an installed mihomo/clash binary: explicit config/env -> managed dir -> PATH. */
export function resolveClashBinary(configuredBin?: string, dir = clashStateDir()): string | null {
  const explicit = (configuredBin?.trim() || process.env.DSH_AGY_CLASH_BIN?.trim() || '')
  if (explicit && isExecutableFile(explicit)) return explicit

  const binName = process.platform === 'win32' ? 'mihomo.exe' : 'mihomo'
  const managed = join(dir, binName)
  if (isExecutableFile(managed)) return managed

  return findInPath(['mihomo', 'clash-meta', 'clash'])
}

/** Probe mihomo/clash version (`mihomo -v`). Returns null on timeout or failure. */
export function probeClashVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['-v'], { encoding: 'utf8', timeout: 5_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        resolve(null)
        return
      }
      const text = `${stdout ?? ''}\n${stderr ?? ''}`
      const m = text.match(/v\d+\.\d+\.\d+(?:[-.\w]*)?/i)
      resolve(m ? m[0] : text.trim().split(/\r?\n/)[0]?.slice(0, 64) || null)
    })
  })
}

/** Allocate a free TCP port on loopback 127.0.0.1. */
export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      server.close((closeErr) => {
        if (closeErr) reject(closeErr)
        else if (port <= 0) reject(new Error('Failed to allocate loopback port'))
        else resolve(port)
      })
    })
  })
}

function extractZipBinaryWindows(zipPath: string, extractDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const script = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
    execFile('powershell', ['-NoProfile', '-Command', script], { timeout: 30_000, windowsHide: true }, (err) => {
      if (err) {
        reject(new Error(`Failed to extract mihomo zip: ${err.message}`))
        return
      }
      const exe = readdirSync(extractDir).find((f) => f.toLowerCase().endsWith('.exe'))
      if (!exe) {
        reject(new Error('Extracted mihomo archive did not contain an .exe binary'))
        return
      }
      resolve(join(extractDir, exe))
    })
  })
}

async function fetchBytesOnce(url: string, useProxy: boolean, timeoutMs: number): Promise<Buffer> {
  const init: RequestInit = {
    headers: { 'User-Agent': 'dsh-agy-link' },
    redirect: 'follow',
  }
  const res = useProxy
    ? await agyFetch(url, init, undefined, 'clash-download', timeoutMs)
    : await agyFetchDirect(url, init, timeoutMs)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${new URL(url).host}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 100_000) {
    throw new Error(`Downloaded mihomo archive unexpectedly small (${buf.length} bytes)`)
  }
  return buf
}

function buildDownloadCandidates(assetName: string, overrideUrl?: string): string[] {
  const explicit = overrideUrl?.trim() || process.env.DSH_AGY_CLASH_DOWNLOAD_URL?.trim() || ''
  const official = `https://github.com/MetaCubeX/mihomo/releases/download/${DEFAULT_MIHOMO_VERSION}/${assetName}`
  if (explicit) return [explicit, official]
  return [
    `https://gh-proxy.com/${official}`,
    `https://hk.gh-proxy.com/${official}`,
    official,
  ]
}

async function fetchDownloadBytes(candidates: readonly string[], log?: (msg: string) => void): Promise<Buffer> {
  const errors: string[] = []
  for (const url of candidates) {
    const host = (() => {
      try { return new URL(url).host } catch { return url }
    })()
    try {
      log?.(`fetching mihomo archive from ${host}`)
      // Try via configured/system proxy first only for direct github.com; mirrors go direct first.
      const preferProxy = host === 'github.com'
      return await fetchBytesOnce(url, preferProxy, 120_000)
    } catch (firstErr) {
      if (host === 'github.com') {
        try {
          return await fetchBytesOnce(url, false, 120_000)
        } catch (secondErr) {
          errors.push(`${host}: ${formatFetchError(secondErr)}`)
          continue
        }
      }
      errors.push(`${host}: ${formatFetchError(firstErr)}`)
    }
  }
  throw new Error(`Mihomo core download failed (${errors.join('; ')})`)
}

/**
 * Download and install the official MetaCubeX/mihomo binary into `destDir`.
 * Honors `DSH_AGY_CLASH_DOWNLOAD_URL` (or `downloadUrlOverride`) when set.
 */
export async function downloadMihomoBinary(opts: {
  destDir?: string
  log?: (msg: string) => void
  downloadUrlOverride?: string
}): Promise<{ binPath: string; version: string | null }> {
  const destDir = opts.destDir ?? clashStateDir()
  const asset = selectMihomoAsset(process.platform, process.arch, DEFAULT_MIHOMO_VERSION)
  if (!asset) {
    throw new Error(`Unsupported platform/arch for auto-downloading mihomo: ${process.platform}/${process.arch}`)
  }
  const candidates = buildDownloadCandidates(asset.assetName, opts.downloadUrlOverride)
  mkdirSync(destDir, { recursive: true, mode: 0o700 })
  opts.log?.(`downloading mihomo core (${asset.assetName})`)
  const archiveBuf = await fetchDownloadBytes(candidates, opts.log)
  const targetPath = join(destDir, asset.binName)
  const tmpBin = join(destDir, `.${asset.binName}.tmp.${process.pid}.${Date.now()}`)

  if (asset.archive === 'gz') {
    const rawBin = gunzipSync(archiveBuf)
    writeFileSync(tmpBin, rawBin, { mode: 0o755 })
    if (process.platform !== 'win32') chmodSync(tmpBin, 0o755)
    const verified = await probeClashVersion(tmpBin)
    if (!verified) {
      rmSync(tmpBin, { force: true })
      throw new Error('Downloaded mihomo binary failed version verification')
    }
    renameSync(tmpBin, targetPath)
    opts.log?.(`mihomo core installed: ${verified}`)
    return { binPath: targetPath, version: verified }
  }

  const tmpZip = join(destDir, `.mihomo-${process.pid}-${Date.now()}.zip`)
  const extractDir = join(destDir, `.extract-${process.pid}-${Date.now()}`)
  mkdirSync(extractDir, { recursive: true })
  try {
    writeFileSync(tmpZip, archiveBuf)
    const extracted = await extractZipBinaryWindows(tmpZip, extractDir)
    const verified = await probeClashVersion(extracted)
    if (!verified) throw new Error('Downloaded mihomo binary failed version verification')
    renameSync(extracted, targetPath)
    opts.log?.(`mihomo core installed: ${verified}`)
    return { binPath: targetPath, version: verified }
  } finally {
    rmSync(tmpZip, { force: true })
    rmSync(extractDir, { recursive: true, force: true })
  }
}
