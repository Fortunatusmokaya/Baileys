import { Boom } from '@hapi/boom'
import { unlink } from 'fs/promises'
import { MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP } from '../Defaults'
import type { SocketConfig, WAMediaUpload } from '../Types'
import {
	CHAT_THEME_SETTING_TYPE,
	type ChatThemeColorOptions,
	encryptedStream,
	patchChatThemeEncoder
} from '../Utils'
import type { makeCommunitiesSocket } from './communities'

type BaseSock = ReturnType<typeof makeCommunitiesSocket>
type RelayOptions = { messageId?: string; additionalAttributes?: { [key: string]: string } }

const paths: any = MEDIA_PATH_MAP
const labels: any = MEDIA_HKDF_KEY_MAPPING

export const makeThemeHelpers = (sock: BaseSock, logger: SocketConfig['logger']) => {
	patchChatThemeEncoder()
	// upload path and key label for wallpaper images (from toxic-baileys Defaults)
	paths['chat-wallpaper-image'] ??= '/mms/chat-wallpaper-image'
	labels['chat-wallpaper-image'] ??= 'Chat Wallpaper'

	const send = (jid: string, chatThemeSetting: any, options: RelayOptions = {}) => {
		if (!jid) throw new Boom('a chat is needed to set its theme', { statusCode: 400 })
		return sock.relayMessage(
			jid,
			{
				protocolMessage: {
					type: CHAT_THEME_SETTING_TYPE,
					chatThemeSetting: { settingTimestampMs: Date.now(), ...chatThemeSetting }
				}
			} as any,
			{
				...options,
				additionalAttributes: { type: 'media', ...(options.additionalAttributes || {}) }
			} as any
		)
	}

	const toHex = (argb: number) => (argb >>> 0).toString(16).padStart(8, '0').toUpperCase()

	return {
		/** a built-in theme name (see CHAT_THEMES) or a full chatThemeSetting object */
		setChatTheme: (jid: string, theme: string | object, options: RelayOptions & { doodle?: boolean } = {}) => {
            const { doodle, ...relayOptions } = options
            // a preset name is sent the way the real app sends it: the id plus a wallpaper kind
            return send(
                jid,
                typeof theme === 'string'
                    ? { colorSchemeId: theme, defaultWallpaper: { isDoodleEnabled: doodle ?? false } }
                    : theme,
                relayOptions
            )
        },

		/** solid background colour, light and dark mode separately */
		setChatThemeColor: (jid: string, color: ChatThemeColorOptions = {}, options: RelayOptions = {}) =>
			send(
				jid,
				{
					solidColor: {
						colorLight: color.colorLight ?? toHex(color.backgroundLightArgb ?? 0xffff0000),
						colorDark: color.colorDark ?? toHex(color.backgroundDarkArgb ?? 0xffff0000),
						isDoodleEnabled: color.isDoodleEnabled ?? false
					}
				},
				options
			),

		clearChatTheme: (jid: string, options: RelayOptions = {}) => send(jid, { clearTheme: true }, options),

		/** custom wallpaper image: a Buffer, { url } or a URL string */
		setChatWallpaper: async (
			jid: string,
			image: WAMediaUpload | string,
			options: RelayOptions & { dimLevel?: number; mediaUploadTimeoutMs?: number } = {}
		) => {
			const media: any = typeof image === 'string' ? { url: image } : image
			const { mediaKey, encFilePath, fileSha256, fileEncSha256 }: any = await (encryptedStream as any)(
				media,
				'chat-wallpaper-image',
				{ logger }
			)

			let directPath: string | undefined
			try {
				const uploaded: any = await (sock.waUploadToServer as any)(encFilePath, {
					mediaType: 'chat-wallpaper-image',
					fileEncSha256B64: fileEncSha256.toString('base64'),
					timeoutMs: options.mediaUploadTimeoutMs
				})
				directPath = uploaded?.directPath
			} finally {
				await unlink(encFilePath).catch(() => {})
			}

			if (!directPath) throw new Boom('the wallpaper upload returned no download path', { statusCode: 502 })
			return send(
				jid,
				{ customImage: { directPath, mediaKey, fileEncSha256, fileSha256, dimLevel: options.dimLevel ?? 0 } },
				{ messageId: options.messageId }
			)
		}
	}
}
