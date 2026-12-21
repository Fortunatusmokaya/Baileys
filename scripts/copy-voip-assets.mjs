#!/usr/bin/env node
/**
 * Copies the vendored VoIP runtime (`src/Voip/*.mjs`, see src/Voip/NOTICE.md)
 * and the WhatsApp Web VoIP WASM assets (`src/Assets/Wasm/`) into `lib/`
 * after `tsc`, since TypeScript only emits the `.ts` sources. Wired into the
 * `build` script so `prepare` on a GitHub install produces a complete lib/.
 * `whatsapp.wasm` itself is fetched into `src/Assets/Wasm/` by
 * scripts/fetch-voip-wasm.mjs just before this runs; that fetch is fail-soft,
 * so the binary may legitimately be absent here.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')

const copies = [
	{ from: join(rootDir, 'src', 'Voip'), to: join(rootDir, 'lib', 'Voip'), filter: name => name.endsWith('.mjs') },
	{ from: join(rootDir, 'src', 'Assets', 'Wasm'), to: join(rootDir, 'lib', 'Assets', 'Wasm'), filter: () => true }
]

// If the WASM fetch failed, drop any stale copy from a previous build so
// lib/ honestly reflects that calling is unavailable (the socket then throws
// a clear error at call time instead of loading an outdated binary).
const srcWasm = join(rootDir, 'src', 'Assets', 'Wasm', 'whatsapp.wasm')
if (!existsSync(srcWasm)) {
	rmSync(join(rootDir, 'lib', 'Assets', 'Wasm', 'whatsapp.wasm'), { force: true })
	console.warn('WARNING: src/Assets/Wasm/whatsapp.wasm is missing; VoIP calling will be unavailable in this build.')
}

for (const { from, to, filter } of copies) {
	if (!existsSync(from)) {
		throw new Error(`VoIP asset source missing: ${from}`)
	}

	mkdirSync(to, { recursive: true })
	for (const name of readdirSync(from).filter(filter)) {
		copyFileSync(join(from, name), join(to, name))
	}
}
