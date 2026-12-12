export type ActiveExecutionHandle = {
  close: () => Promise<void> | void;
  signal?: AbortSignal;
};

export class ContainerRuntime {
  private readonly activeHandles = new Map<ActiveExecutionHandle, object>();
  private readonly closing = new Map<
    ActiveExecutionHandle,
    { registration: object; promise: Promise<void> }
  >();

  register(handle: ActiveExecutionHandle): () => void {
    const registration = {};
    this.activeHandles.set(handle, registration);
    let unregistered = false;
    return () => {
      if (!unregistered) {
        unregistered = true;
        if (this.activeHandles.get(handle) === registration) {
          this.activeHandles.delete(handle);
        }
      }
    };
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.activeHandles].map(([handle, registration]) => {
        const existing = this.closing.get(handle);
        if (existing?.registration === registration) return existing.promise;

        const promise = Promise.resolve()
          .then(() => handle.close())
          .then(() => {
            if (this.activeHandles.get(handle) === registration) {
              this.activeHandles.delete(handle);
            }
          })
          .finally(() => {
            if (this.closing.get(handle)?.promise === promise) {
              this.closing.delete(handle);
            }
          });
        this.closing.set(handle, { registration, promise });
        return promise;
      }),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length > 0) {
      throw new AggregateError(
        failed.map((r) => r.reason),
        "Container runtime closeAll failed",
      );
    }
  }
}
