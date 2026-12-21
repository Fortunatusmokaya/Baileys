import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { assertVoipWasmAvailable } from '../../Socket/voip-wasm'

const testDir = dirname(fileURLToPath(import.meta.url))

type VoipRuntime = {
	VoipClient: new (config?: Record<string, unknown>) => {
		getActiveCalls(): unknown[]
		getActiveCallCount(): number
		getMemoryStats(): Record<string, unknown>
		setOptions(options: Record<string, unknown>): void
		endAllCalls(): void
	}
}

describe('VoIP runtime (vendored)', () => {
	it('commits the WASM loader assets next to the runtime', () => {
		// loader.js / worker-modules.js are text and committed; whatsapp.wasm
		// is fetched at build time (scripts/fetch-voip-wasm.mjs) and must not
		// be required for the test suite to pass on a fresh clone.
		for (const asset of ['loader.js', 'worker-modules.js']) {
			expect(existsSync(join(testDir, '..', '..', 'Assets', 'Wasm', asset))).toBe(true)
		}
	})

	it('throws a clear call-time error when the fetched WASM binary is missing', () => {
		const socketDir = join(mkdtempSync(join(tmpdir(), 'baileys-voip-')), 'Socket')
		expect(() => assertVoipWasmAvailable(socketDir)).toThrow(/binary is missing.*whatsapp\.wasm/)
		expect(() => assertVoipWasmAvailable(socketDir)).toThrow(/messaging is unaffected/)
	})

	it('accepts the WASM binary when present next to the socket layer', () => {
		const root = mkdtempSync(join(tmpdir(), 'baileys-voip-'))
		mkdirSync(join(root, 'Assets', 'Wasm'), { recursive: true })
		writeFileSync(join(root, 'Assets', 'Wasm', 'whatsapp.wasm'), 'dummy')
		expect(() => assertVoipWasmAvailable(join(root, 'Socket'))).not.toThrow()
	})

	it('loads lazily and constructs a socket-less client without network access', async () => {
		const runtimePath = join(testDir, '..', '..', 'Voip', 'index.mjs')
		const { VoipClient } = (await import(runtimePath)) as VoipRuntime
		const client = new VoipClient({ maxConcurrentCalls: 2 })
		expect(client.getActiveCalls()).toEqual([])
		expect(client.getActiveCallCount()).toBe(0)
		expect(typeof client.getMemoryStats()).toBe('object')
		client.setOptions({ maxConcurrentCalls: 1 })
		client.endAllCalls()
	})
})
