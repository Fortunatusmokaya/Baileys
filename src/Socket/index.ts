import { DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type { UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'
import { makeExtraHelpers } from './extras'
import { makeGroupStatusHelpers } from './group-status'
import { makeThemeHelpers } from './themes'
import { makeUsernameHelpers } from './usernames'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	const sock = makeCommunitiesSocket(newConfig)
	return Object.assign(
		sock,
		makeExtraHelpers(sock, newConfig.logger),
		makeUsernameHelpers(sock),
		makeGroupStatusHelpers(sock, newConfig.logger),
		makeThemeHelpers(sock, newConfig.logger)
	)
}

export default makeWASocket
