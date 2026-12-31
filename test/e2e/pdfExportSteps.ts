import type { ChildProcess } from "node:child_process";
import { once } from "node:events";

// The print may outlive a failed measurement. Complete the bounded checks and
// cleanup before rethrowing, without replacing the first failure.
export async function runPdfExportSteps(...steps: Array<() => Promise<void>>): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

export async function finishPdfExport(
  mayCloseNormally: boolean,
  closeNormally: () => Promise<void>,
  stopProcess: () => Promise<void>,
  removeProfile: () => Promise<void>,
): Promise<void> {
  await runPdfExportSteps(
    async () => {
      if (!mayCloseNormally) return;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          closeNormally(),
          new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error("PDF test editor close timed out")), 5_000);
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
    },
    async () => {
      await stopProcess();
      await removeProfile();
    },
  );
}

export async function stopPdfTestProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.kill("SIGKILL");
  await exited;
}
