import { proto } from '../../WAProto/index.js'

export const CHAT_THEMES = [
	'Default-Blue@Minimal',
	'Default-Mono@Minimal',
	'Default-Blue@Tonal@Minimal',
	'Emerald@Minimal',
	'Emerald@Tonal@Minimal',
	'Pink@Minimal',
	'Red@Minimal',
	'Royal-Blue@Minimal',
	'Tyrian-Purple@Minimal',
	'WhatsApp-Green@Minimal'
]

/** ProtocolMessage.Type.CHAT_THEME_SETTING (not in this fork's generated protocol file) */
export const CHAT_THEME_SETTING_TYPE = 34

export type ChatThemeColorOptions = {
	colorLight?: string
	colorDark?: string
	backgroundLightArgb?: number
	backgroundDarkArgb?: number
	isDoodleEnabled?: boolean
}

const writeDefault = (m: any, w: any) => {
	if (m.isDoodleEnabled != null) w.uint32(8).bool(m.isDoodleEnabled)
	return w
}

const writeSolid = (m: any, w: any) => {
	if (m.colorLight != null) w.uint32(10).string(m.colorLight)
	if (m.colorDark != null) w.uint32(18).string(m.colorDark)
	if (m.isDoodleEnabled != null) w.uint32(24).bool(m.isDoodleEnabled)
	return w
}

const writeStock = (m: any, w: any) => {
	if (m.stockImageId != null) w.uint32(10).string(m.stockImageId)
	if (m.dimLevel != null) w.uint32(21).float(m.dimLevel)
	return w
}

const writeCustom = (m: any, w: any) => {
	if (m.directPath != null) w.uint32(10).string(m.directPath)
	if (m.mediaKey != null) w.uint32(18).bytes(m.mediaKey)
	if (m.fileEncSha256 != null) w.uint32(26).bytes(m.fileEncSha256)
	if (m.fileSha256 != null) w.uint32(34).bytes(m.fileSha256)
	if (m.dimLevel != null) w.uint32(45).float(m.dimLevel)
	return w
}

const writeAnimated = (m: any, w: any) => {
	if (m.animatedWallpaperId != null) w.uint32(10).string(m.animatedWallpaperId)
	if (m.dimLevel != null) w.uint32(21).float(m.dimLevel)
	return w
}

export const encodeChatThemeSetting = (m: any, w: any) => {
	if (m.settingTimestampMs != null) w.uint32(8).int64(m.settingTimestampMs)
	if (m.clearTheme != null) w.uint32(16).bool(m.clearTheme)
	if (m.colorSchemeId != null) w.uint32(26).string(m.colorSchemeId)
	if (m.defaultWallpaper != null) writeDefault(m.defaultWallpaper, w.uint32(82).fork()).ldelim()
	if (m.solidColor != null) writeSolid(m.solidColor, w.uint32(90).fork()).ldelim()
	if (m.stockImage != null) writeStock(m.stockImage, w.uint32(98).fork()).ldelim()
	if (m.customImage != null) writeCustom(m.customImage, w.uint32(106).fork()).ldelim()
	if (m.animatedWallpaper != null) writeAnimated(m.animatedWallpaper, w.uint32(114).fork()).ldelim()
	return w
}

/** teach ProtocolMessage to write the chatThemeSetting field (field 30). Applied once. */
export const patchChatThemeEncoder = () => {
	const PM: any = (proto as any).Message.ProtocolMessage
	// the protocol file already knows the field: nothing to add
	if ('chatThemeSetting' in PM.prototype) return
	if (PM.encode.__chatThemePatched) return
	const original = PM.encode
	const patched = (m: any, w: any) => {
		const writer = original(m, w)
		if (m?.chatThemeSetting != null) {
			encodeChatThemeSetting(m.chatThemeSetting, writer.uint32(242).fork()).ldelim()
		}

		return writer
	}

	Object.defineProperty(patched, '__chatThemePatched', { value: true })
	PM.encode = patched
}
