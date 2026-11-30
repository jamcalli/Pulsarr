export interface SerialQueue {
  /** Starts work after every earlier run settles, and a rejected run never blocks the next. */
  run<T>(work: () => Promise<T>): Promise<T>
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve()

  return {
    run(work) {
      const run = tail.then(work)
      const settle = () => {}
      tail = run.then(settle, settle)
      return run
    },
  }
}
