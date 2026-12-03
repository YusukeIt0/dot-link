import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
export const validSwitchBotCredentialField = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7E]{1,1024}$/.test(value);

export interface SwitchBotLogin { token: string; secret: string; generation: string }

export function switchBotGeneration(runtime: string): string | undefined {
  let fd;
  try {
    fd = openSync(join(runtime, 'switchbot-generation'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 36) return;
    const value = readFileSync(fd, 'utf8');
    return uuid.test(value) ? value : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function switchBotCredentials(executable?: string): () => Promise<SwitchBotLogin | undefined> {
  return () => new Promise(resolve => {
    if (!executable) { resolve(undefined); return; }
    execFile(executable, ['--switchbot-credential', 'read'], {
      timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 8192,
    }, (error, stdout) => {
      if (error) { resolve(undefined); return; }
      try {
        const pair = JSON.parse(stdout);
        if (pair.status === 'ok' && validSwitchBotCredentialField(pair.token) && validSwitchBotCredentialField(pair.secret) &&
            typeof pair.generation === 'string' && uuid.test(pair.generation)) {
          resolve({token: pair.token, secret: pair.secret, generation: pair.generation}); return;
        }
      } catch { /* Credential errors must never contain child output. */ }
      resolve(undefined);
    });
  });
}
