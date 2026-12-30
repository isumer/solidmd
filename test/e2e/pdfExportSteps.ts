import type { ElectronApplication } from "@playwright/test";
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

export interface PdfWindowState {
  created: number;
  active: number;
  closed: number;
}

export async function installPdfWindowObserver(application: ElectronApplication): Promise<void> {
  await application.evaluate(({ app }) => {
    const state: PdfWindowState = { created: 0, active: 0, closed: 0 };
    (globalThis as unknown as { __pdfWindowState?: PdfWindowState }).__pdfWindowState = state;
    app.on("browser-window-created", (_event, win) => {
      const createdAt = performance.now();
      state.created += 1;
      state.active += 1;
      win.once("closed", () => {
        state.active -= 1;
        state.closed += 1;
        console.log("AC-R6-05 PDF window lifetime ms:", performance.now() - createdAt);
      });
    });
  });
}

export async function readPdfWindowState(application: ElectronApplication): Promise<PdfWindowState> {
  return application.evaluate(() => {
    const state = (globalThis as unknown as { __pdfWindowState?: PdfWindowState }).__pdfWindowState;
    return state === undefined
      ? { created: 0, active: 0, closed: 0 }
      : { created: state.created, active: state.active, closed: state.closed };
  });
}
