import { randomBytes } from 'crypto'
import { proto } from '../../WAProto/index.js'
import type { WAMessageContent } from '../Types'

const STATUS_MEDIA_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'stickerMessage'] as const

/** Wrap ready message content so it shows as a status inside a group */
export const buildGroupStatusMessage = (
	inner: WAMessageContent,
	authorJid: string | undefined,
	messageSecret: Uint8Array = randomBytes(32)
): WAMessageContent => {
	const content: any = { ...inner }
	for (const key of STATUS_MEDIA_KEYS) {
		if (!content[key]) continue
		content[key] = {
			...content[key],
			contextInfo: {
				...(content[key].contextInfo || {}),
				isGroupStatus: true,
				statusAttributions: authorJid
					? [{ type: proto.StatusAttribution.Type.GROUP_STATUS, groupStatus: { authorJid } }]
					: [],
				featureEligibilities: { canReceiveMultiReact: true }
			}
		}
	}

	return {
		messageContextInfo: { messageSecret },
		groupStatusMessageV2: { message: { ...content, messageContextInfo: { messageSecret } } }
	}
}
