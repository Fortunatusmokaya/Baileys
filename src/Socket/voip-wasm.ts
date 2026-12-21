import { Boom } from '@hapi/boom'
import { existsSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

/**
 * The VoIP WASM binary is fetched at build time, not committed (see
 * scripts/fetch-voip-wasm.mjs and src/Voip/NOTICE.md). The build is
 * fail-soft so messaging-only installs never break, which means the binary
 * can legitimately be absent at runtime; surface that as a clear call-time
 * error instead of an obscure WASM loader failure.
 *
 * `socketDir` is this file's directory in both layouts (src/Socket when
 * running from source, lib/Socket when built), and the assets sit in the
 * sibling Assets/Wasm directory in both cases.
 */
export const assertVoipWasmAvailable = (socketDir: string = dirname(fileURLToPath(import.meta.url))) => {
	const wasmPath = join(socketDir, '..', 'Assets', 'Wasm', 'whatsapp.wasm')
	if (!existsSync(wasmPath)) {
		throw new Boom(
			`VoIP calling is unavailable: the WhatsApp VoIP WASM binary is missing (${wasmPath}). ` +
				'It is downloaded at build time; run `node ./scripts/fetch-voip-wasm.mjs` (or reinstall/rebuild) ' +
				'with network access to fetch it. Normal messaging is unaffected.',
			{ statusCode: 500 }
		)
	}
}
