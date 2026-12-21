import type { ILogger } from '../Utils/logger'

/**
 * VoIP (voice + send-only video) types.
 *
 * The runtime under `src/Voip/` is vendored from innovatorssoft/Baileys
 * (ShellTear) and drives WhatsApp Web's VoIP WASM stack. See
 * `src/Voip/NOTICE.md` for attribution and limitations.
 */

/** Options for placing an outbound VoIP call via `sock.initiateCall`. */
export type VoipCallOptions = {
	/** Audio source: file path decoded by FFmpeg, or `'silence'` for an empty uplink. Defaults to silence. */
	audioSource?: string
	/** Video source: file path (MP4/MKV/MOV/…) or `lavfi:` source streamed as the camera. Required for video calls. */
	videoSource?: string
	/** Whether this is a video call. Inferred from `videoSource` when omitted. */
	isVideo?: boolean
	/** Loop the video source until the call ends or `durationMs` is reached. */
	videoLoop?: boolean
	repeatVideo?: boolean
	loop?: boolean
	/** Streamed video width. Default 640. */
	videoWidth?: number
	width?: number
	/** Streamed video height. Default 480. */
	videoHeight?: number
	height?: number
	/** Streamed video frame rate. Default 15. */
	videoFps?: number
	fps?: number
	/** Stream video in landscape orientation. Default portrait. */
	isHorizontal?: boolean
	horizontal?: boolean
	/** Explicit device orientation (0 = portrait, 2 = landscape). */
	orientation?: number
	videoOrientation?: number
	/** Auto-hangup after this many milliseconds. */
	durationMs?: number
	durationMS?: number
	/** Loop the audio source. */
	repeatAudio?: boolean
	repeat?: boolean
	/** Timeout waiting for the remote device to confirm ringing, in milliseconds. */
	preRingingTimeoutMs?: number
}

/** Options for answering an incoming call via `sock.acceptCall` / `session.accept`. */
export type VoipAcceptOptions = {
	audioSource?: string
	videoSource?: string
	repeatAudio?: boolean
	isMicEnabled?: boolean
	isCameraEnabled?: boolean
	pthreadPoolSize?: number | 'auto'
}

/** VoIP configuration, set via `config.voip` or `sock.setVoipOptions`. */
export type VoipConfigOptions = {
	/** Maximum simultaneous calls. Default 1. */
	maxConcurrentCalls?: number
	/** What to do when the concurrency limit is hit. Default `'reject'`. */
	onLimit?: 'reject' | 'queue'
	/** WASM pthread pool size per call engine. */
	pthreadPoolSize?: number | 'auto'
	/** Enable verbose VoIP diagnostics. */
	diagnostic?: boolean
	debugVoip?: boolean
	logger?: ILogger
}

export type VoipCallStatus =
	| 'idle'
	| 'initiating'
	| 'signaling'
	| 'ringing'
	| 'incoming_ringing'
	| 'waiting'
	| 'accepted'
	| 'media_connecting'
	| 'connected'
	| 'audio_ready'
	| 'streaming'
	| 'ending'
	| 'ended'
	| 'failed'
	| 'unreachable'
	| 'rejected'
	| 'timeout'

export type VoipCallSummary = {
	id: string
	jid: string
	status: VoipCallStatus
	state: number
	startedAt: number
	connectedAt?: number
	endedAt?: number
	durationMs: number
	audioSource: string
	repeatAudio: boolean
	isVideo?: boolean
	isHorizontal?: boolean
	videoOrientation?: number
	videoSource?: string | null
}

export type VoipCallRequest = {
	jid: string
	options?: VoipCallOptions
}

/**
 * Events emitted by a {@link VoipCallSession}. Note there is deliberately no
 * remote-video event: incoming video is not decoded/exposed, video is send-only.
 */
export type VoipCallSessionEvents = {
	ringing: () => void
	accepted: () => void
	connected: () => void
	audioReady: () => void
	streaming: () => void
	videoStarted: () => void
	videoEnded: () => void
	videoError: (err: Error) => void
	stateChange: (status: VoipCallStatus) => void
	/** 16 kHz mono Float32 PCM frame from the remote peer. */
	audio: (pcm: Float32Array) => void
	ended: (reason: string) => void
	error: (err: Error) => void
}

/** A live or recently-ended VoIP call session (vendored runtime object). */
export type VoipCallSession = {
	readonly callId: string
	readonly peerJid: string
	readonly callCreator: string
	readonly phoneNumber: string
	readonly callerPn: string
	readonly direction: 'incoming' | 'outgoing'
	readonly mediaType: 'audio' | 'video'
	readonly isVideo: boolean
	readonly isHorizontal: boolean
	readonly startedAt: number
	readonly connectedAt: number | null
	readonly endedAt: number | null
	readonly state: number
	readonly status: VoipCallStatus
	readonly ended: boolean
	readonly isWaiting: boolean
	readonly isIncoming: boolean
	readonly isOutgoing: boolean
	readonly canAccept: boolean
	getSummary(): VoipCallSummary
	accept(opts?: VoipAcceptOptions): Promise<void>
	reject(reason?: string): Promise<void>
	end(reason?: string): Promise<void>
	mute(muted?: boolean): void
	unmute(): void
	waitForEnd(): Promise<string>
	on<T extends keyof VoipCallSessionEvents>(event: T, listener: VoipCallSessionEvents[T]): VoipCallSession
	once<T extends keyof VoipCallSessionEvents>(event: T, listener: VoipCallSessionEvents[T]): VoipCallSession
	off<T extends keyof VoipCallSessionEvents>(event: T, listener: VoipCallSessionEvents[T]): VoipCallSession
}

/** The lazily-loaded VoIP client returned by `sock.getVoipClient()`. */
export type VoipClient = {
	readonly calls: Map<string, VoipCallSession>
	setOptions(options: VoipConfigOptions): void
	getActiveCalls(): VoipCallSummary[]
	getCall(callId: string): VoipCallSession | undefined
	getActiveCallCount(): number
	getMemoryStats(): Record<string, unknown>
	acceptCall(callId: string, options?: VoipAcceptOptions): Promise<VoipCallSession>
	rejectCall(callId: string, reason?: string): Promise<void>
	processIncomingCall(node: unknown): Promise<void>
	muteCall(callId: string, muted?: boolean): boolean
	unmuteCall(callId: string): boolean
	endCall(callId: string, reason?: string): void
	endAllCalls(): void
	call(jid: string, options?: VoipCallOptions): Promise<VoipCallSession>
	callMany(requests: VoipCallRequest[]): Promise<VoipCallSession[]>
	on(event: 'call_incoming', listener: (session: VoipCallSession) => void): VoipClient
}
