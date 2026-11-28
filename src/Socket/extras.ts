import { Boom } from '@hapi/boom'
import type { MiscMessageGenerationOptions, SocketConfig, WAMediaUpload, WAMessageKey } from '../Types'
import {
	addStickerExif,
	buildStickerReaction,
	delay,
	generateMessageIDV2,
	isAnimatedWebp,
	isWebp,
	makeStickerWebp,
	MAX_STICKER_REACTIONS,
	prepareWAMessageMedia,
	type StickerExifOptions,
	type StickerWebpOptions
} from '../Utils'
import type { makeCommunitiesSocket } from './communities'

type BaseSock = ReturnType<typeof makeCommunitiesSocket>

export type StickerReactionOptions = {
	/** how many sticker reactions to add (1 to 30, default 1) */
	count?: number
	/** wait between two reactions in ms (default 0) */
	delayMs?: number
	/** force the animated flag; by default it is read from the webp */
	animated?: boolean
	/** convert photos, GIFs and short videos given as a Buffer (default true) */
	convert?: boolean | StickerWebpOptions
}

export const makeExtraHelpers = (sock: BaseSock, logger: SocketConfig['logger']) => {
	// an uploaded sticker is reused for 6 hours
	const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000
	const uploads = new WeakMap<object, { at: number; sticker: any }>()

	const uploadSticker = async (sticker: WAMediaUpload, options: StickerReactionOptions) => {
		const cacheKey = typeof sticker === 'object' && sticker ? (sticker as object) : undefined
		const cached = cacheKey && uploads.get(cacheKey)
		if (cached && Date.now() - cached.at < UPLOAD_TTL_MS) return cached.sticker

		let media: WAMediaUpload = sticker
		let animated = options.animated
		if (Buffer.isBuffer(sticker)) {
			if (!isWebp(sticker) && options.convert !== false) {
				const made = await makeStickerWebp(sticker, typeof options.convert === 'object' ? options.convert : {})
				media = made.data
				animated ??= made.isAnimated
			} else {
				animated ??= isAnimatedWebp(sticker)
			}
		}

		const prepared = await prepareWAMessageMedia(
			{ sticker: media, mimetype: 'image/webp' } as any,
			{ upload: sock.waUploadToServer, logger } as any
		)
		const message = { ...prepared.stickerMessage!, isAnimated: !!animated }
		if (cacheKey) uploads.set(cacheKey, { at: Date.now(), sticker: message })
		return message
	}

	const sendStickerReaction = async (
		key: WAMessageKey,
		stickers: WAMediaUpload | WAMediaUpload[],
		options: StickerReactionOptions = {}
	) => {
		const { count = 1, delayMs = 0 } = options
		const list = Array.isArray(stickers) ? stickers : [stickers]
		if (!list.length) throw new Boom('sendStickerReaction needs at least one sticker', { statusCode: 400 })
		if (!key?.remoteJid || !key.id) {
			throw new Boom('sendStickerReaction needs the key of the message to react to', { statusCode: 400 })
		}

		const total = Math.min(MAX_STICKER_REACTIONS, Math.max(1, Math.floor(count) || 1))
		const uploaded = []
		for (const sticker of list.slice(0, total)) {
			uploaded.push(await uploadSticker(sticker, options))
		}

		const ids: string[] = []
		for (let i = 0; i < total; i++) {
			if (i > 0 && delayMs > 0) await delay(delayMs)
			const messageId = generateMessageIDV2(sock.user?.id)
			await sock.relayMessage(key.remoteJid, buildStickerReaction(uploaded[i % uploaded.length]!, key), { messageId })
			ids.push(messageId)
		}

		return ids
	}

	return {
		/** send a sticker with your pack name and author; photos, GIFs and videos are converted first */
		sendSticker: async (
			jid: string,
			sticker: Buffer,
			options: MiscMessageGenerationOptions & StickerExifOptions & { convert?: StickerWebpOptions } = {}
		) => {
			const { pack, author, emojis, packId, convert, ...sendOptions } = options
			if (!Buffer.isBuffer(sticker)) throw new Boom('sendSticker needs a Buffer', { statusCode: 400 })
			const made = isWebp(sticker)
				? { data: sticker, isAnimated: isAnimatedWebp(sticker) }
				: await makeStickerWebp(sticker, convert)
			const data =
				pack || author || emojis?.length ? addStickerExif(made.data, { pack, author, emojis, packId }) : made.data
			return sock.sendMessage(jid, { sticker: data, isAnimated: made.isAnimated } as any, sendOptions)
		},

		sendStickerReaction
	}
}
