export class AdmissionWriteQueueFullError extends Error {
  constructor() {
    super('Admission write queue is full.');
    this.name = 'AdmissionWriteQueueFullError';
  }
}

interface QueueEntry<T> {
  execute: () => T;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

type Scheduler = (callback: () => void) => void;

export class AdmissionWriteQueue {
  #entries: QueueEntry<unknown>[] = [];
  #active = false;

  constructor(
    private readonly capacity: number,
    private readonly schedule: Scheduler = (callback) => { setImmediate(callback); },
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Admission write queue capacity must be a positive safe integer.');
  }

  submit<T>(execute: () => T): Promise<T> {
    if (this.#entries.length + Number(this.#active) >= this.capacity) throw new AdmissionWriteQueueFullError();
    return new Promise<T>((resolve, reject) => {
      this.#entries.push({ execute, resolve: (value) => resolve(value as T), reject });
      this.#scheduleNext();
    });
  }

  #scheduleNext(): void {
    if (this.#active) return;
    const entry = this.#entries.shift();
    if (!entry) return;
    this.#active = true;
    this.schedule(() => {
      try { entry.resolve(entry.execute()); }
      catch (error) { entry.reject(error); }
      finally {
        this.#active = false;
        this.#scheduleNext();
      }
    });
  }
}
