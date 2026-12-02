import { runSequence } from './sequence';

const ticks = Number(process.argv[2] ?? 10_000);
process.stdout.write(JSON.stringify(await runSequence(ticks)));
