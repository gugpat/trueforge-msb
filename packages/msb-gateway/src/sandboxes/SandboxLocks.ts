/** FIFO mutex per sandbox id; entries disappear once the queue drains. */
export class SandboxLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(id) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const tail = new Promise<void>(resolve => {
      release = resolve;
    });
    const chained = previous.then(() => tail);
    this.tails.set(id, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(id) === chained) {
        this.tails.delete(id);
      }
    }
  }
}
