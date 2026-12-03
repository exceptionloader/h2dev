// Einstieg der Bake-Worker. Ein Worker kann TypeScript nicht von selbst laden: Dieser Einstieg
// meldet den Lader von tsx an und holt dann den eigentlichen Worker. So läuft derselbe Code
// unter "pnpm pvs:bake" und in den Tests.
import { register } from 'tsx/esm/api';

register();
await import('./worker.ts');
