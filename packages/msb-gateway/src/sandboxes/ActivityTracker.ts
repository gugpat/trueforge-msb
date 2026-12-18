/** Counts in-flight operations per sandbox so the reaper never idle-stops a busy one. */
export class ActivityTracker {
  private readonly counts = new Map<string, number>();

  begin(id: string): void {
    this.counts.set(id, (this.counts.get(id) ?? 0) + 1);
  }

  end(id: string): void {
    const next = (this.counts.get(id) ?? 0) - 1;
    if (next > 0) {
      this.counts.set(id, next);
    } else {
      this.counts.delete(id);
    }
  }

  isBusy(id: string): boolean {
    return (this.counts.get(id) ?? 0) > 0;
  }
}
