#!/usr/bin/env node
/**
 * Fetches the WhatsApp Web VoIP WASM binary (`whatsapp.wasm`, ~9.8 MB) that
 * powers voice/video calling. It is intentionally NOT committed to this
 * repository (see src/Voip/NOTICE.md for provenance); instead it is
 * downloaded at build time from a pinned innovatorssoft/Baileys commit and
 * verified against a pinned SHA-256 before being written to
 * `src/Assets/Wasm/whatsapp.wasm`, from where the build copies it into
 * `lib/Assets/Wasm/`.
 *
 * Wired into the `build` script (before copy-voip-assets) with `--soft`, so
 * `prepare` on a GitHub install fetches it automatically, but a failed
 * download only warns loudly and still lets the build succeed — messaging
 * must never break because an optional calling asset could not be fetched.
 * VoIP calls then fail at call time with a clear error instead.
 *
 * Run standalone (without `--soft`) to fetch/repair the binary manually;
 * that exits non-zero on failure. Override the download URL with the
 * BAILEYS_VOIP_WASM_URL environment variable (the SHA-256 check still
 * applies).
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PINNED_COMMIT = '5ed105592be114a0b45cd22fe72eef21eb066243'
const EXPECTED_SHA256 = '5f1350997c0bf3213782a7bdd3c846529d328552bfa7b87f10224f021346ce35'
const DEFAULT_URL = `https://raw.githubusercontent.com/innovatorssoft/Baileys/${PINNED_COMMIT}/lib/Assets/Wasm/whatsapp.wasm`

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const destPath = join(rootDir, 'src', 'Assets', 'Wasm', 'whatsapp.wasm')
const soft = process.argv.includes('--soft')
const url = process.env.BAILEYS_VOIP_WASM_URL || DEFAULT_URL

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex')

const fail = message => {
	const lines = [
		'',
		'========================================================================',
		'WARNING: could not obtain the VoIP WASM binary (whatsapp.wasm).',
		message,
		'Voice/video calling will NOT work until this is fixed, but normal',
		'messaging is unaffected. To retry, run:',
		'  node ./scripts/fetch-voip-wasm.mjs',
		'(or set BAILEYS_VOIP_WASM_URL to a mirror of the pinned file).',
		'========================================================================',
		''
	]
	console.error(lines.join('\n'))
	process.exit(soft ? 0 : 1)
}

if (existsSync(destPath) && sha256(readFileSync(destPath)) === EXPECTED_SHA256) {
	console.log('VoIP WASM already present and verified (src/Assets/Wasm/whatsapp.wasm)')
	process.exit(0)
}

let buffer
try {
	console.log(`Downloading VoIP WASM from ${url} ...`)
	const response = await fetch(url, { redirect: 'follow' })
	if (!response.ok) {
		fail(`Download failed: HTTP ${response.status} ${response.statusText} for ${url}`)
	}

	buffer = Buffer.from(await response.arrayBuffer())
} catch (err) {
	fail(`Download failed: ${err?.message || err} (${url})`)
}

const actualSha256 = sha256(buffer)
if (actualSha256 !== EXPECTED_SHA256) {
	fail(
		`SHA-256 mismatch for downloaded whatsapp.wasm.\n` +
			`  expected: ${EXPECTED_SHA256}\n` +
			`  actual:   ${actualSha256}\n` +
			'Refusing to use an unverified binary.'
	)
}

// Write atomically so an interrupted build never leaves a truncated binary
// that later builds would mistake for a valid one.
mkdirSync(dirname(destPath), { recursive: true })
const tmpPath = `${destPath}.tmp-${process.pid}`
try {
	writeFileSync(tmpPath, buffer)
	renameSync(tmpPath, destPath)
} catch (err) {
	rmSync(tmpPath, { force: true })
	fail(`Could not write ${destPath}: ${err?.message || err}`)
}

console.log(`VoIP WASM downloaded and verified (sha256 ${actualSha256}) -> src/Assets/Wasm/whatsapp.wasm`)
