import { log } from '../util/log.js';

export type ShutdownStep = { name: string; run: () => unknown };

// Runs the steps in order, each one even if a previous one failed, within an overall time limit.
// Resolves with the process exit code: 0 if everything closed cleanly, 1 otherwise.
export async function runShutdown(steps: ShutdownStep[], timeoutMs: number): Promise<number> {
  let code = 0;
  const all = (async () => {
    for (const step of steps) {
      try {
        await step.run();
        log.info(`Apagado: ${step.name} listo`);
      } catch (e) {
        code = 1;
        log.error({ err: (e as Error).message }, `Apagado: fallo al ${step.name}`);
      }
    }
    return code;
  })();
  const timer = new Promise<number>((resolve) =>
    setTimeout(() => {
      log.error(`Apagado: no ha terminado en ${timeoutMs / 1000} s; se fuerza la salida`);
      resolve(1);
    }, timeoutMs).unref(),
  );
  return Promise.race([all, timer]);
}
