import { Boom } from '@hapi/boom'
import { isLidUser, isPnUser, jidNormalizedUser } from '../WABinary'
import { USyncQuery, USyncUser } from '../WAUSync'
import type { makeCommunitiesSocket } from './communities'

type BaseSock = ReturnType<typeof makeCommunitiesSocket>

export type UsernameResult = { username: string; jid: string; lid?: string; pn?: string; exists: boolean }

export const makeUsernameHelpers = (sock: BaseSock) => {
	const cache = new Map<string, { at: number; value: UsernameResult | null }>()

	return {
		/** find the account behind a WhatsApp @username */
		resolveUsername: async (username: string, pin?: string): Promise<UsernameResult | null> => {
			const name = String(username ?? '')
				.trim()
				.replace(/^@/, '')
				.toLowerCase()
			if (!/^[a-z0-9._]{3,35}$/.test(name)) {
				throw new Boom('that is not a valid WhatsApp username', { statusCode: 400 })
			}

			const cached = cache.get(name)
			if (cached && Date.now() - cached.at < 10 * 60 * 1000) return cached.value

			const user: any = new USyncUser().withUsername(name)
			if (pin) user.withUsernameKey(pin)
			const result: any = await sock.executeUSyncQuery(new USyncQuery().withContactProtocol().withUser(user))
			const entry = result?.list?.[0]
			let value: UsernameResult | null = null
			if (entry?.id) {
				const lid = isLidUser(entry.id) ? entry.id : undefined
				let pn = isPnUser(entry.id) ? jidNormalizedUser(entry.id) : undefined
				if (lid && !pn) {
					pn = (await sock.signalRepository.lidMapping.getPNForLID(lid).catch(() => undefined)) || undefined
					if (pn) pn = jidNormalizedUser(pn)
				}

				value = { username: name, jid: pn || entry.id, lid, pn, exists: !!entry.contact }
			}

			cache.set(name, { at: Date.now(), value })
			return value
		},

		/** the @username of each given account (null when it has none) */
		fetchUsernames: async (...jids: string[]) => {
			const query: any = new USyncQuery().withUsernameProtocol()
			for (const jid of jids) query.withUser(new USyncUser().withId(jid))
			const result: any = await sock.executeUSyncQuery(query)
			return (result?.list || []).map((entry: any) => ({
				jid: entry.id as string,
				username: typeof entry.username === 'string' ? (entry.username as string) : null
			}))
		}
	}
}
