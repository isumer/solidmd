export interface StartupTasks<T> {
  openInitialDocument(): void;
  requestOpenRequests(): Promise<T>;
  loadSettings(): Promise<void>;
  showError(error: unknown): void;
}

export interface StartupCompletion<Ready> {
  requestOpenRequests: Promise<Ready | undefined>;
  onReady(ready: Ready): Promise<void>;
  ensureFallbackDocument(): void;
  showError(error: unknown): void;
}

export function beginStartup<T>(tasks: StartupTasks<T>): Promise<T> {
  tasks.openInitialDocument();
  const openRequests = tasks.requestOpenRequests();
  void Promise.resolve().then(tasks.loadSettings).catch(tasks.showError);
  return openRequests;
}

export async function completeStartup<Ready>(
  tasks: StartupCompletion<Ready>,
): Promise<void> {
  try {
    const ready = await tasks.requestOpenRequests;
    if (ready !== undefined) {
      await tasks.onReady(ready);
    }
  } catch (error) {
    tasks.showError(error);
  } finally {
    tasks.ensureFallbackDocument();
  }
}
