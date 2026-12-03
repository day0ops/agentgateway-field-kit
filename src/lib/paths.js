import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

/** Absolute path to the agw install root, independent of the caller's cwd. */
export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
