import { createSerialQueue } from '@utils/serial-queue.js'
import { describe, expect, it } from 'vitest'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('createSerialQueue', () => {
  it('starts each run only after the one before it settles', async () => {
    const queue = createSerialQueue()
    const gate = deferred()
    const order: string[] = []

    const first = queue.run(async () => {
      order.push('first started')
      await gate.promise
      order.push('first finished')
    })
    const second = queue.run(async () => {
      order.push('second started')
    })

    await Promise.resolve()
    expect(order).toEqual(['first started'])

    gate.resolve()
    await Promise.all([first, second])
    expect(order).toEqual(['first started', 'first finished', 'second started'])
  })

  it('returns each run its own result', async () => {
    const queue = createSerialQueue()

    const results = await Promise.all([
      queue.run(async () => 1),
      queue.run(async () => 'two'),
    ])

    expect(results).toEqual([1, 'two'])
  })

  it('rejects only the failed run and keeps going', async () => {
    const queue = createSerialQueue()

    const failed = queue.run(async () => {
      throw new Error('boom')
    })
    const next = queue.run(async () => 'ran')

    await expect(failed).rejects.toThrow('boom')
    await expect(next).resolves.toBe('ran')
  })
})
