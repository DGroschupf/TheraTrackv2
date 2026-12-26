/**
 * Ad-hoc sign the macOS app when no Developer ID is available.
 *
 * Apple Silicon refuses to execute unsigned Mach-O binaries, and this bundle
 * carries a lot of them (CPython, Ollama, whisper.cpp, ffmpeg, every compiled
 * Python extension). Without a signature the app dies before any JavaScript
 * runs, with nothing in the log to explain why.
 *
 * With a real "Developer ID Application" certificate in the keychain this hook
 * stays out of the way and electron-builder signs and (optionally) notarizes as
 * usual — which is what a build for other people's machines needs. The ad-hoc
 * signature only makes a local build runnable on the machine that produced it.
 */

const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')

function hasDeveloperId() {
  if (process.env.CSC_LINK || process.env.CSC_NAME || process.env.CSC_KEY_PASSWORD) return true
  try {
    const out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    return out.includes('Developer ID Application')
  } catch {
    return false
  }
}

/** Resources dir layout differs by platform: mac nests it inside the .app bundle. */
function resourcesDir(context) {
  return context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources')
}

/**
 * Pilot-only credential seeding. NOT part of the normal build — a normal build
 * ships with no .env, forcing keys through Einstellungen → KI-Anbieter, on
 * purpose (see backend/app/services/provider_config.py: DB row wins over env,
 * and a shipped .env is directly readable by anyone who has the DMG/installer).
 *
 * Set PILOT_ENV_FILE to a local, gitignored .env when building a one-off for a
 * small, trusted tester group who shouldn't have to paste keys by hand. Use
 * scoped/rate-limited keys and rotate them after the pilot — this file ends up
 * inside the shipped bundle in plaintext, extractable by anyone with the app.
 */
function seedPilotEnv(context) {
  const src = process.env.PILOT_ENV_FILE
  if (!src) return
  if (!fs.existsSync(src)) throw new Error(`PILOT_ENV_FILE set but not found: ${src}`)

  const dest = path.join(resourcesDir(context), 'backend', '.env')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
  console.warn(`  ⚠ PILOT build: seeded ${dest} from ${src} — plaintext keys ship inside this bundle. Rotate them after the pilot.`)
}

exports.default = async function afterPack(context) {
  seedPilotEnv(context)

  if (context.electronPlatformName !== 'darwin') return
  if (hasDeveloperId()) return // electron-builder will do the real signing

  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const entitlements = path.join(__dirname, 'entitlements.mac.plist')

  console.log('  • no Developer ID found — applying an ad-hoc signature so the app can run locally')
  execFileSync('codesign', [
    '--force', '--deep', '--sign', '-',
    '--options', 'runtime',
    '--entitlements', entitlements,
    app,
  ], { stdio: 'inherit' })
}
