import { Boom } from '@hapi/boom'
import type { AnyMessageContent, SocketConfig } from '../Types'
import { buildGroupStatusMessage, generateWAMessageContent, generateWAMessageFromContent } from '../Utils'
import { jidNormalizedUser } from '../WABinary'
import type { makeCommunitiesSocket } from './communities'

type BaseSock = ReturnType<typeof makeCommunitiesSocket>

export const makeGroupStatusHelpers = (sock: BaseSock, logger: SocketConfig['logger']) => ({
	/** post a status inside a group (text, photo, video, voice or sticker) */
	sendGroupStatus: async (
		jid: string,
		content: AnyMessageContent,
		options: { backgroundColor?: string; font?: number } = {}
	) => {
		if (!jid?.endsWith('@g.us')) {
			throw new Boom('a group status can only go to a group', { statusCode: 400 })
		}

		const inner = await generateWAMessageContent(content, {
			...options,
			upload: sock.waUploadToServer,
			logger
		} as any)
		const me = sock.user?.lid || sock.user?.id
		const message = generateWAMessageFromContent(
			jid,
			buildGroupStatusMessage(inner, me ? jidNormalizedUser(me) : undefined),
			{ userJid: sock.user?.id } as any
		)
		await sock.relayMessage(jid, message.message!, { messageId: message.key.id! })
		return message
	}
})
