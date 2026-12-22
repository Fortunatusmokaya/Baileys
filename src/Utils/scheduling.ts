import type { AnyMessageContent, WAMessage } from '../Types'

/**
 * Message Scheduling System
 * Ported from innovatorssoft/Baileys (originally Baileys-Joss): schedule
 * messages to be sent automatically at specific times.
 *
 * The queue is in-memory only: pending messages are lost when the process
 * restarts. The internal timer auto-starts when a message is scheduled and
 * auto-stops when the queue becomes empty.
 */

/** A single scheduled message entry */
export interface ScheduledMessage {
	/** Unique ID (e.g. `sched_1712400000000_a3f2b1c`) */
	id: string
	/** Recipient JID */
	jid: string
	/** Message content */
	content: AnyMessageContent
	/** When the message will be sent */
	scheduledTime: Date
	/** When the entry was created */
	createdAt: Date
	/** Current status */
	status: 'pending' | 'sent' | 'failed' | 'cancelled'
	/** Error message if status is 'failed' */
	error?: string
	/** WhatsApp message ID after successful send */
	messageId?: string
}

/** Options for the scheduler */
export interface SchedulerOptions {
	/** Maximum number of pending messages allowed in the queue (default: 1000) */
	maxQueue?: number
	/** How often (ms) the queue is checked for due messages (default: 1000) */
	checkInterval?: number
	/** Called when a message is successfully sent */
	onSent?: (scheduled: ScheduledMessage, message: WAMessage | undefined) => void
	/** Called when a message fails to send */
	onFailed?: (scheduled: ScheduledMessage, error: Error) => void
}

/** The function signature expected by the scheduler to send messages */
export type SendMessageFunction = (
	jid: string,
	content: AnyMessageContent
) => Promise<WAMessage | undefined>

export class MessageScheduler {
	private queue = new Map<string, ScheduledMessage>()
	private timer: ReturnType<typeof setInterval> | null = null
	private readonly maxQueue: number
	private readonly checkInterval: number
	private readonly onSent: NonNullable<SchedulerOptions['onSent']>
	private readonly onFailed: NonNullable<SchedulerOptions['onFailed']>

	constructor(
		private sendMessage: SendMessageFunction,
		options: SchedulerOptions = {}
	) {
		this.maxQueue = options.maxQueue ?? 1000
		this.checkInterval = options.checkInterval ?? 1000
		this.onSent = options.onSent ?? (() => {})
		this.onFailed = options.onFailed ?? (() => {})
	}

	private generateId(): string {
		return `sched_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
	}

	/**
	 * Schedule a message to be sent at a specific Date.
	 * @throws if `scheduledTime` is not in the future
	 * @throws if the queue is full
	 */
	schedule(jid: string, content: AnyMessageContent, scheduledTime: Date): ScheduledMessage {
		if (this.queue.size >= this.maxQueue) {
			throw new Error(`Maximum queue size (${this.maxQueue}) reached`)
		}

		if (scheduledTime.getTime() <= Date.now()) {
			throw new Error('Scheduled time must be in the future')
		}

		const scheduled: ScheduledMessage = {
			id: this.generateId(),
			jid,
			content,
			scheduledTime,
			createdAt: new Date(),
			status: 'pending'
		}

		this.queue.set(scheduled.id, scheduled)
		this.ensureTimerRunning()

		return scheduled
	}

	/**
	 * Schedule a message with a delay from now.
	 * @param delayMs - Delay in milliseconds (e.g. `30 * 60 * 1000` = 30 minutes)
	 */
	scheduleDelay(jid: string, content: AnyMessageContent, delayMs: number): ScheduledMessage {
		return this.schedule(jid, content, new Date(Date.now() + delayMs))
	}

	/**
	 * Cancel a pending message by ID.
	 * @returns `true` if the message was found and cancelled
	 */
	cancel(id: string): boolean {
		const scheduled = this.queue.get(id)
		if (scheduled && scheduled.status === 'pending') {
			scheduled.status = 'cancelled'
			this.queue.delete(id)
			return true
		}

		return false
	}

	/**
	 * Cancel all pending messages for a specific JID.
	 * @returns number of messages cancelled
	 */
	cancelForJid(jid: string): number {
		let cancelled = 0
		for (const [id, scheduled] of this.queue) {
			if (scheduled.jid === jid && scheduled.status === 'pending') {
				scheduled.status = 'cancelled'
				this.queue.delete(id)
				cancelled++
			}
		}

		return cancelled
	}

	/** Get all currently pending scheduled messages */
	getPending(): ScheduledMessage[] {
		return Array.from(this.queue.values()).filter(s => s.status === 'pending')
	}

	/** Get a specific scheduled message by ID */
	get(id: string): ScheduledMessage | undefined {
		return this.queue.get(id)
	}

	/**
	 * Clear all pending messages and stop the timer.
	 * @returns number of entries cleared
	 */
	clearAll(): number {
		const count = this.queue.size
		this.queue.clear()
		this.stopTimer()
		return count
	}

	/** Alias for {@link clearAll} */
	clear(): number {
		return this.clearAll()
	}

	/** Stop the internal check timer. Already-queued messages are preserved. */
	stop(): void {
		this.stopTimer()
	}

	/**
	 * (Re)start the timer. Only has effect if the queue is non-empty.
	 * The scheduler auto-starts on `schedule()` / `scheduleDelay()`, so you
	 * only need this after an explicit `stop()`.
	 */
	start(): void {
		if (this.queue.size > 0) {
			this.ensureTimerRunning()
		}
	}

	private async processQueue(): Promise<void> {
		const now = Date.now()

		for (const [id, scheduled] of this.queue) {
			if (scheduled.status !== 'pending' || scheduled.scheduledTime.getTime() > now) {
				continue
			}

			try {
				const message = await this.sendMessage(scheduled.jid, scheduled.content)
				scheduled.status = 'sent'
				scheduled.messageId = message?.key?.id ?? undefined
				this.onSent(scheduled, message)
			} catch (error) {
				scheduled.status = 'failed'
				scheduled.error = error instanceof Error ? error.message : String(error)
				this.onFailed(scheduled, error instanceof Error ? error : new Error(String(error)))
			}

			this.queue.delete(id)
		}

		if (this.queue.size === 0) {
			this.stopTimer()
		}
	}

	private ensureTimerRunning(): void {
		if (!this.timer) {
			this.timer = setInterval(() => {
				void this.processQueue()
			}, this.checkInterval)
			// Don't keep the process alive just for pending scheduled messages
			this.timer.unref?.()
		}
	}

	private stopTimer(): void {
		if (this.timer) {
			clearInterval(this.timer)
			this.timer = null
		}
	}
}

/**
 * Create a ready-to-use MessageScheduler.
 *
 * @example
 * ```ts
 * const scheduler = createMessageScheduler(
 * 	(jid, content) => sock.sendMessage(jid, content),
 * 	{
 * 		onSent: (s, msg) => console.log(`Sent to ${s.jid}`),
 * 		onFailed: (s, err) => console.error(`Failed: ${err.message}`)
 * 	}
 * )
 *
 * // Schedule at a specific time
 * const entry = scheduler.schedule(jid, { text: 'Happy Birthday!' }, new Date('2026-12-25T09:00:00'))
 *
 * // Schedule with delay (30 minutes from now)
 * scheduler.scheduleDelay(jid, { text: 'Reminder!' }, 30 * 60 * 1000)
 *
 * // Cancel one / all for a JID / view pending / wipe everything
 * scheduler.cancel(entry.id)
 * scheduler.cancelForJid(jid)
 * const pending = scheduler.getPending()
 * scheduler.clearAll()
 * ```
 */
export const createMessageScheduler = (
	sendMessage: SendMessageFunction,
	options?: SchedulerOptions
): MessageScheduler => new MessageScheduler(sendMessage, options)
