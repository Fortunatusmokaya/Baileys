import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'

export type StickerExifOptions = {
	/** pack name shown under the sticker */
	pack?: string
	/** author / publisher shown under the sticker */
	author?: string
	emojis?: string[]
	packId?: string
}

type Chunk = { id: string; data: Buffer }

const readChunks = (webp: Buffer): Chunk[] => {
	const chunks: Chunk[] = []
	let offset = 12
	while (offset + 8 <= webp.length) {
		const size = webp.readUInt32LE(offset + 4)
		const end = offset + 8 + size
		if (end > webp.length) break
		chunks.push({ id: webp.toString('latin1', offset, offset + 4), data: webp.subarray(offset + 8, end) })
		offset = end + (size % 2)
	}

	return chunks
}

const writeChunks = (chunks: Chunk[]) => {
	const parts: Buffer[] = []
	for (const chunk of chunks) {
		const head = Buffer.alloc(8)
		head.write(chunk.id, 0, 'latin1')
		head.writeUInt32LE(chunk.data.length, 4)
		parts.push(head, chunk.data)
		if (chunk.data.length % 2) parts.push(Buffer.alloc(1))
	}

	const body = Buffer.concat(parts)
	const riff = Buffer.alloc(12)
	riff.write('RIFF', 0, 'latin1')
	riff.writeUInt32LE(body.length + 4, 4)
	riff.write('WEBP', 8, 'latin1')
	return Buffer.concat([riff, body])
}

const simpleWebpSize = (chunk: Chunk) => {
	const d = chunk.data
	if (chunk.id === 'VP8 ' && d.length >= 10 && d[3] === 0x9d && d[4] === 0x01 && d[5] === 0x2a) {
		return { width: d.readUInt16LE(6) & 0x3fff, height: d.readUInt16LE(8) & 0x3fff, alpha: false }
	}

	if (chunk.id === 'VP8L' && d.length >= 5 && d[0] === 0x2f) {
		const bits = d.readUInt32LE(1)
		return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, alpha: !!((bits >> 28) & 1) }
	}

	return undefined
}

/** the EXIF block WhatsApp reads the sticker pack name and author from */
export const buildStickerExif = (options: StickerExifOptions) => {
	const json = Buffer.from(
		JSON.stringify({
			'sticker-pack-id': options.packId || randomBytes(16).toString('hex'),
			'sticker-pack-name': options.pack || '',
			'sticker-pack-publisher': options.author || '',
			emojis: options.emojis || []
		}),
		'utf-8'
	)
	const head = Buffer.from([
		0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x16,
		0x00, 0x00, 0x00
	])
	head.writeUInt32LE(json.length, 14)
	return Buffer.concat([head, json])
}

/** Write a pack name and author into a webp sticker (still or animated). No extra package needed. */
export const addStickerExif = (webp: Buffer, options: StickerExifOptions): Buffer => {
	if (
		!Buffer.isBuffer(webp) ||
		webp.length < 20 ||
		webp.toString('latin1', 0, 4) !== 'RIFF' ||
		webp.toString('latin1', 8, 12) !== 'WEBP'
	) {
		throw new Boom('addStickerExif needs a webp sticker (use makeStickerWebp first)', { statusCode: 400 })
	}

	let chunks = readChunks(webp).filter(chunk => chunk.id !== 'EXIF')
	const first = chunks[0]
	if (!first) throw new Boom('the webp file is damaged', { statusCode: 400 })
	if (first.id === 'VP8X') {
		const header = Buffer.from(first.data)
		header[0] = header[0]! | 0x08
		chunks[0] = { id: 'VP8X', data: header }
	} else {
		const size = simpleWebpSize(first)
		if (!size) throw new Boom('this webp file cannot be tagged', { statusCode: 400 })
		const header = Buffer.alloc(10)
		header[0] = 0x08 | (size.alpha ? 0x10 : 0)
		header.writeUIntLE(size.width - 1, 4, 3)
		header.writeUIntLE(size.height - 1, 7, 3)
		chunks = [{ id: 'VP8X', data: header }, ...chunks]
	}

	const exif: Chunk = { id: 'EXIF', data: buildStickerExif(options) }
	const xmp = chunks.findIndex(chunk => chunk.id === 'XMP ')
	if (xmp >= 0) chunks.splice(xmp, 0, exif)
	else chunks.push(exif)
	return writeChunks(chunks)
}

/** read the pack name and author back from a sticker */
export const readStickerExif = (webp: Buffer): StickerExifOptions | undefined => {
	if (!Buffer.isBuffer(webp) || webp.length < 20 || webp.toString('latin1', 8, 12) !== 'WEBP') return undefined
	const exif = readChunks(webp).find(chunk => chunk.id === 'EXIF')?.data
	if (!exif) return undefined
	const start = exif.indexOf('{', 22)
	if (start < 0) return undefined
	try {
		const json = JSON.parse(exif.subarray(start).toString('utf-8'))
		return {
			packId: json['sticker-pack-id'],
			pack: json['sticker-pack-name'],
			author: json['sticker-pack-publisher'],
			emojis: json.emojis
		}
	} catch {
		return undefined
	}
}
