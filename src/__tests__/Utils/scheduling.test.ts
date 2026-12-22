import { jest } from '@jest/globals'
import { createMessageScheduler, MessageScheduler } from '../../Utils/scheduling'
import type { WAMessage } from '../../Types'

const jid = '1234567890@s.whatsapp.net'
const otherJid = '0987654321@s.whatsapp.net'

const mockMessage = { key: { id: 'MSGID123' } } as WAMessage

describe('MessageScheduler', () => {
	beforeEach(() => {
		jest.useFakeTimers()
	})

	afterEach(() => {
		jest.useRealTimers()
	})

	it('schedules a message for a future time and sends it when due', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const onSent = jest.fn()
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 100, onSent })

		const entry = scheduler.schedule(jid, { text: 'hello' }, new Date(Date.now() + 1000))
		expect(entry.status).toBe('pending')
		expect(scheduler.getPending()).toHaveLength(1)
		expect(scheduler.get(entry.id)).toBe(entry)

		await jest.advanceTimersByTimeAsync(1100)

		expect(sendMessage).toHaveBeenCalledWith(jid, { text: 'hello' })
		expect(entry.status).toBe('sent')
		expect(entry.messageId).toBe('MSGID123')
		expect(onSent).toHaveBeenCalledWith(entry, mockMessage)
		expect(scheduler.getPending()).toHaveLength(0)
	})

	it('scheduleDelay sends after the delay', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const scheduler = new MessageScheduler(sendMessage, { checkInterval: 50 })

		scheduler.scheduleDelay(jid, { text: 'later' }, 500)
		await jest.advanceTimersByTimeAsync(400)
		expect(sendMessage).not.toHaveBeenCalled()

		await jest.advanceTimersByTimeAsync(200)
		expect(sendMessage).toHaveBeenCalledTimes(1)
	})

	it('throws when scheduling in the past', () => {
		const scheduler = createMessageScheduler(jest.fn())
		expect(() => scheduler.schedule(jid, { text: 'x' }, new Date(Date.now() - 1000))).toThrow(
			'Scheduled time must be in the future'
		)
		expect(() => scheduler.scheduleDelay(jid, { text: 'x' }, -1)).toThrow(
			'Scheduled time must be in the future'
		)
	})

	it('throws when the queue is full', () => {
		const scheduler = createMessageScheduler(jest.fn(), { maxQueue: 2 })
		scheduler.scheduleDelay(jid, { text: 'a' }, 60_000)
		scheduler.scheduleDelay(jid, { text: 'b' }, 60_000)
		expect(() => scheduler.scheduleDelay(jid, { text: 'c' }, 60_000)).toThrow(
			'Maximum queue size (2) reached'
		)
		scheduler.clearAll()
	})

	it('cancel removes a pending message so it is never sent', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 50 })

		const entry = scheduler.scheduleDelay(jid, { text: 'never' }, 500)
		expect(scheduler.cancel(entry.id)).toBe(true)
		expect(scheduler.cancel(entry.id)).toBe(false)
		expect(scheduler.cancel('nonexistent')).toBe(false)
		expect(entry.status).toBe('cancelled')

		await jest.advanceTimersByTimeAsync(1000)
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('cancelForJid cancels only that jid', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 50 })

		scheduler.scheduleDelay(jid, { text: 'a' }, 500)
		scheduler.scheduleDelay(jid, { text: 'b' }, 500)
		scheduler.scheduleDelay(otherJid, { text: 'c' }, 500)

		expect(scheduler.cancelForJid(jid)).toBe(2)
		expect(scheduler.getPending()).toHaveLength(1)

		await jest.advanceTimersByTimeAsync(600)
		expect(sendMessage).toHaveBeenCalledTimes(1)
		expect(sendMessage).toHaveBeenCalledWith(otherJid, { text: 'c' })
	})

	it('calls onFailed when sending throws', async () => {
		const error = new Error('connection closed')
		const sendMessage = jest.fn().mockRejectedValue(error)
		const onFailed = jest.fn()
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 50, onFailed })

		const entry = scheduler.scheduleDelay(jid, { text: 'boom' }, 100)
		await jest.advanceTimersByTimeAsync(200)

		expect(entry.status).toBe('failed')
		expect(entry.error).toBe('connection closed')
		expect(onFailed).toHaveBeenCalledWith(entry, error)
		expect(scheduler.getPending()).toHaveLength(0)
	})

	it('clearAll wipes the queue and stops sending', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 50 })

		scheduler.scheduleDelay(jid, { text: 'a' }, 500)
		scheduler.scheduleDelay(otherJid, { text: 'b' }, 500)
		expect(scheduler.clearAll()).toBe(2)
		expect(scheduler.getPending()).toHaveLength(0)

		await jest.advanceTimersByTimeAsync(1000)
		expect(sendMessage).not.toHaveBeenCalled()
	})

	it('stop preserves the queue and start resumes it', async () => {
		const sendMessage = jest.fn().mockResolvedValue(mockMessage)
		const scheduler = createMessageScheduler(sendMessage, { checkInterval: 50 })

		scheduler.scheduleDelay(jid, { text: 'held' }, 200)
		scheduler.stop()
		await jest.advanceTimersByTimeAsync(500)
		expect(sendMessage).not.toHaveBeenCalled()
		expect(scheduler.getPending()).toHaveLength(1)

		scheduler.start()
		await jest.advanceTimersByTimeAsync(100)
		expect(sendMessage).toHaveBeenCalledTimes(1)
	})
})
