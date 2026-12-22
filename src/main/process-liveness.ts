// This process's id, as other Ave processes see it in lease files.
export function currentProcessId(): number {
  return process.pid;
}

// Only ESRCH proves a process is gone; permission and unexpected probe errors count as alive.
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
