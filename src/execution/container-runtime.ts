export type ActiveExecutionHandle = {
  close: () => Promise<void> | void;
  signal?: AbortSignal;
};

export class ContainerRuntime {
  private readonly activeHandles = new Set<ActiveExecutionHandle>();

  register(handle: ActiveExecutionHandle): () => void {
    this.activeHandles.add(handle);
    let unregistered = false;
    return () => {
      if (!unregistered) {
        unregistered = true;
        this.activeHandles.delete(handle);
      }
    };
  }

  async closeAll(): Promise<void> {
    const handles = [...this.activeHandles];
    this.activeHandles.clear();
    const results = await Promise.allSettled(
      handles.map(async (handle) => {
        await handle.close();
      }),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length > 0) {
      throw new AggregateError(
        failed.map((r) => (r as PromiseRejectedResult).reason),
        "Container runtime closeAll failed",
      );
    }
  }
}
