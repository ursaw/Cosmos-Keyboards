/** Manage multiple web workers in parallel */
import { browser } from '$app/environment'
import { asyncGeneratorTransferHandler } from '$lib/worker/comlink-async-generator'
import { type Remote, transferHandlers, wrap } from 'comlink'
import { type Writable, writable } from 'svelte/store'

transferHandlers.set('asyncGenerator', asyncGeneratorTransferHandler)

export interface PoolWorker<T> {
  index: number
  worker: Worker
  remote: Remote<T>
  availableStore: Writable<boolean>
  available: boolean
  /** Always resolves (never rejects) with this worker once its current task settles. */
  task: Promise<PoolWorker<T>>
  /** Rejects the in-flight task, if any. Used on reset, worker crash, and timeout. */
  abort?: (e: Error) => void
  /** The worker script failed to load; it is recreated before its next task. */
  dead?: boolean
}

interface History {
  start: number
  end: number
  index: number
  name?: string
  ocTime: number
}

export interface TaskError extends Error {
  task: string
}

/** Thrown when a task is abandoned because the pool was reset. Callers should ignore it. */
export class CancelledError extends Error {
  cancelled = true
  constructor(name?: string) {
    super(`Task ${name ?? ''} was cancelled`)
  }
}

export function isCancelled(e: unknown): boolean {
  return !!e && (e as any).cancelled === true
}

export interface ExecuteOptions {
  /** Kill the worker and reject if the task takes longer than this. */
  timeoutMs?: number
}

export class WorkerPool<T> {
  public workers: PoolWorker<T>[]
  public history: Writable<History[]>
  /** Incremented on every reset; tasks queued before a reset are cancelled instead of run. */
  private generation = 0

  constructor(public numWorkers: number, private create: () => Worker) {
    this.workers = new Array(numWorkers)
    this.history = writable([])

    if (!browser) return // Do not initialize workers if we're not in a browser
    for (let i = 0; i < numWorkers; i++) {
      const w: PoolWorker<T> = {
        index: i,
        worker: null as any,
        remote: null as any,
        available: true,
        availableStore: writable(true),
        task: null as any,
      }
      w.task = Promise.resolve(w)
      this.spawn(w)
      this.workers[i] = w
    }
  }

  /** (Re)create the underlying Web Worker and hook up crash detection. */
  private spawn(w: PoolWorker<T>) {
    const worker = this.create()
    worker.addEventListener('error', (ev) => {
      if (w.worker !== worker) return
      if (ev instanceof ErrorEvent && ev.message) {
        // An uncaught exception inside a running worker (e.g. in a callback). The worker is still
        // alive and comlink calls report their own errors, so just log it. Genuine hangs are
        // caught by the task timeout instead.
        console.warn('Uncaught error in worker', w.index, ev.message, ev.filename + ':' + ev.lineno)
        return
      }
      // A plain error Event (no message) means the worker script failed to load, e.g. because
      // the dev server was restarting. The worker is dead: fail its task and recreate it lazily.
      console.error('Worker', w.index, 'failed to load', ev)
      w.dead = true
      this.replace(w, new Error('Worker failed to load. Is the server reachable? Reload the page if this persists.'), false)
    })
    worker.addEventListener('messageerror', () => {
      if (w.worker !== worker) return
      this.replace(w, new Error('Worker message could not be deserialized'))
    })
    w.dead = false
    w.worker = worker
    w.remote = wrap(worker)
  }

  /** Terminate the worker, reject its in-flight task, and start a fresh one. */
  private replace(w: PoolWorker<T>, reason: Error, respawn = true) {
    const abort = w.abort
    w.abort = undefined
    w.worker.terminate()
    if (respawn) this.spawn(w)
    abort?.(reason)
    this.release(w)
  }

  private release(w: PoolWorker<T>) {
    w.available = true
    w.availableStore.set(true)
  }

  someAvailable(): boolean {
    return this.workers.some(w => w.available)
  }

  async findAvailable(): Promise<PoolWorker<T>> {
    // Promise.resolve seems to prefer pending promises over resolved ones
    // So check to see if there are any immediately available workers
    const availableWorker = this.workers.find(w => w.available)
    if (availableWorker) {
      availableWorker.available = false // Hack to stop another task being immediately scheduled here
      return availableWorker
    }
    // Wait for a worker to finish
    const worker = await Promise.race(this.workers.map(w => w.task))
    // Try to be the first to grab it
    if (!worker.available) {
      // Another task already scheduled on this worker
      return await this.findAvailable()
    }
    // Grab the worker and return it
    worker.available = false
    return worker
  }

  async execute<R>(fn: (w: Remote<T>) => Promise<R>, name?: string, opts: ExecuteOptions = {}) {
    const generation = this.generation
    const worker = await this.findAvailable()
    if (generation !== this.generation) {
      // The pool was reset while we were waiting for a worker: this task is stale.
      this.release(worker)
      throw new CancelledError(name)
    }

    worker.availableStore.set(false)
    worker.available = false
    if (worker.dead) this.spawn(worker)

    let timer: ReturnType<typeof setTimeout> | undefined
    const aborted = new Promise<never>((_, reject) => {
      worker.abort = reject
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          if (worker.abort === reject) {
            this.replace(worker, new Error(`Timed out after ${Math.round(opts.timeoutMs! / 1000)}s`))
          }
        }, opts.timeoutMs)
      }
    })
    const task = Promise.race([fn(worker.remote), aborted])
    worker.task = task.then(() => worker, () => worker)

    const start = performance.now()
    let result: R
    try {
      result = await task
    } catch (e: any) {
      if (typeof e == 'number') e = new Error('OpenCascade Error: ' + e)
      if (e && typeof e == 'object') e.task = name
      throw e
    } finally {
      if (timer) clearTimeout(timer)
      // Only release if this task still owns the worker (replace() already released it otherwise)
      if (worker.abort) {
        worker.abort = undefined
        this.release(worker)
      }
    }
    this.history.update(h => [...h, {
      index: worker.index,
      name,
      start,
      end: performance.now(),
      ocTime: (result as any)?.ocTime || 0,
    }])
    return result
  }

  async executeNow<R>(fn: (w: Remote<T>) => Promise<R>, name?: string, opts?: ExecuteOptions) {
    this.reset(1)
    return this.execute(fn, name, opts)
  }

  /**
   * Kill busy workers (all of them, or the first n); their pending promises reject with a
   * CancelledError. A full reset also cancels tasks still queued waiting for a worker.
   */
  reset(n?: number) {
    if (!browser) return
    const nWorkers = typeof n === 'number' ? Math.min(n, this.numWorkers) : this.numWorkers
    if (nWorkers >= this.numWorkers) this.generation++
    this.history.set([])
    for (let i = 0; i < nWorkers; i++) {
      const worker = this.workers[i]
      if (!worker.available) this.replace(worker, new CancelledError())
    }
  }
}
