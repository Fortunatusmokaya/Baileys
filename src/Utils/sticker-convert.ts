import { Boom } from '@hapi/boom'
import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { proto } from '../../WAProto/index.js'
import type { WAMessageKey } from '../Types'

export const MAX_STICKER_REACTIONS = 30

/** Wrap an uploaded sticker so that it is attached to `key` as a sticker reaction */
export const buildStickerReaction = (sticker: proto.Message.IStickerMessage, key: WAMessageKey): proto.IMessage => {
	if (!key?.remoteJid || !key.id) {
		throw new Boom('sticker reaction needs the key of the message to react to', { statusCode: 400 })
	}

	if (!sticker?.mediaKey || !(sticker.url || sticker.directPath)) {
		throw new Boom('sticker reaction needs an uploaded sticker', { statusCode: 400 })
	}

	return {
		stickerMessage: { ...sticker, isAnimated: !!sticker.isAnimated },
		messageContextInfo: {
			messageAssociation: {
				associationType: proto.MessageAssociation.AssociationType.STICKER_ANNOTATION,
				parentMessageKey: {
					remoteJid: key.remoteJid,
					fromMe: !!key.fromMe,
					id: key.id,
					...(key.participant ? { participant: key.participant } : {})
				}
			}
		}
	}
}

const isRiffWebp = (data: Uint8Array) =>
	data.length >= 16 &&
	Buffer.from(data.subarray(0, 4)).toString('latin1') === 'RIFF' &&
	Buffer.from(data.subarray(8, 12)).toString('latin1') === 'WEBP'

/** true when `data` is a webp file */
export const isWebp = (data: Uint8Array | null | undefined): boolean => !!data && isRiffWebp(data)

/** true when `data` is a webp file that moves (animation flag or ANIM / ANMF chunk) */
export const isAnimatedWebp = (data: Uint8Array | null | undefined): boolean => {
	if (!data || !isRiffWebp(data)) return false
	const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
	let offset = 12
	while (offset + 8 <= view.length) {
		const id = view.toString('latin1', offset, offset + 4)
		const size = view.readUInt32LE(offset + 4)
		if (id === 'ANIM' || id === 'ANMF') return true
		if (id === 'VP8X' && offset + 8 < view.length && (view[offset + 8]! & 0x02) !== 0) return true
		offset += 8 + size + (size % 2)
	}

	return false
}

export type StickerWebpOptions = {
	/** width and height of the sticker (default 512) */
	size?: number
	/** only the first seconds of a video / GIF are used (default 6) */
	maxSeconds?: number
	/** frames per second for a video (default 12) */
	fps?: number
	/** webp quality 1 to 100 (default 60) */
	quality?: number
	/** the result is squeezed until it is below this size (default 900 KB) */
	maxBytes?: number
	/** ffmpeg binary (default "ffmpeg") */
	ffmpegPath?: string
}

type MediaKind = 'webp' | 'gif' | 'image' | 'video'

const sniffMedia = (data: Buffer): MediaKind => {
	if (isRiffWebp(data)) return 'webp'
	const head = data.toString('latin1', 0, 6)
	if (head === 'GIF87a' || head === 'GIF89a') return 'gif'
	if (data[0] === 0xff && data[1] === 0xd8) return 'image'
	if (data.toString('latin1', 1, 4) === 'PNG') return 'image'
	return 'video'
}

const runFfmpeg = (binary: string, args: string[]) =>
	new Promise<void>((resolve, reject) => {
		const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] })
		let stderr = ''
		child.stderr.on('data', chunk => {
			stderr = (stderr + chunk).slice(-600)
		})
		child.on('error', () =>
			reject(new Boom('ffmpeg is needed to turn a video into an animated sticker', { statusCode: 501 }))
		)
		child.on('close', code =>
			code === 0 ? resolve() : reject(new Boom(`ffmpeg could not convert the video: ${stderr.trim()}`, { statusCode: 422 }))
		)
	})

/**
 * Turn a photo, GIF, animated webp or short video into a sticker webp.
 * Moving input stays moving. Photos / GIFs need the optional `sharp` package,
 * videos need `ffmpeg` on the host.
 */
export const makeStickerWebp = async (
	input: Buffer,
	options: StickerWebpOptions = {}
): Promise<{ data: Buffer; isAnimated: boolean }> => {
	if (!Buffer.isBuffer(input) || !input.length) {
		throw new Boom('makeStickerWebp needs the media as a Buffer', { statusCode: 400 })
	}

	const size = options.size ?? 512
	const maxBytes = options.maxBytes ?? 900 * 1024
	const maxSeconds = options.maxSeconds ?? 6
	const kind = sniffMedia(input)

	if (kind === 'webp' && input.length <= maxBytes) {
		return { data: input, isAnimated: isAnimatedWebp(input) }
	}

	if (kind === 'video') {
		const base = join(tmpdir(), `dex-sticker-${Date.now()}-${Math.random().toString(36).slice(2)}`)
		const source = `${base}.bin`
		const target = `${base}.webp`
		try {
			await fs.writeFile(source, input)
			let fps = options.fps ?? 12
			let quality = options.quality ?? 60
			let data: Buffer = Buffer.alloc(0)
			for (let attempt = 0; attempt < 4; attempt++) {
				const filter =
					`fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease,` +
					`pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
				await runFfmpeg(options.ffmpegPath ?? 'ffmpeg', [
					'-y', '-t', String(maxSeconds), '-i', source, '-an', '-vf', filter,
					'-c:v', 'libwebp', '-loop', '0', '-q:v', String(quality), '-compression_level', '4', target
				])
				data = await fs.readFile(target)
				if (data.length <= maxBytes) break
				fps = Math.max(6, fps - 3)
				quality = Math.max(15, quality - 15)
			}

			if (data.length > maxBytes) {
				throw new Boom('the video is too long or too detailed for a sticker', { statusCode: 413 })
			}

			return { data, isAnimated: isAnimatedWebp(data) }
		} finally {
			await fs.rm(source, { force: true }).catch(() => {})
			await fs.rm(target, { force: true }).catch(() => {})
		}
	}

	// @ts-ignore - sharp is an optional peer dependency
	const sharp = await import('sharp').then(
		mod => (mod as any).default ?? mod,
		() => {
			throw new Boom('the "sharp" package is needed to turn a photo or GIF into a sticker', { statusCode: 501 })
		}
	)
	const animated = kind === 'gif' || (kind === 'webp' && isAnimatedWebp(input))
	let quality = options.quality ?? 60
	let data: Buffer = Buffer.alloc(0)
	for (let attempt = 0; attempt < 4; attempt++) {
		data = await sharp(input, { animated })
			.resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
			.webp({ quality })
			.toBuffer()
		if (data.length <= maxBytes) break
		quality = Math.max(10, quality - 15)
	}

	if (data.length > maxBytes) {
		throw new Boom('the picture is too large for a sticker', { statusCode: 413 })
	}

	return { data, isAnimated: isAnimatedWebp(data) }
}
