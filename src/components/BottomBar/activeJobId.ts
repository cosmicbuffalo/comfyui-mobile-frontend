/**
 * Stock `Comfy.Interrupt` sends `executionStore.activeJobId`, so core only stops
 * that job; with nothing executing it sends none (a global interrupt).
 */
export function activeJobId(
  executingPromptId: string | null | undefined,
  running: readonly { prompt_id: string }[],
): string | null {
  return executingPromptId || running[0]?.prompt_id || null;
}
