// GNU timeout's convention, also what the gateway reports for a timed-out exec.
export const TIMEOUT_EXIT_CODE = 124;
// Exec output is buffered in gateway memory; beyond this the command keeps running but its output is dropped.
export const MAX_EXEC_OUTPUT_BYTES = 10 * 1024 * 1024;

export function truncationNote(max_bytes: number): string {
  return `\n[output truncated after ${String(max_bytes)} bytes]`;
}
