import { measureVehicleSubstep, runSequence } from './sequence';

const ticks = Number(process.argv[2] ?? 10_000);
const hashes = await runSequence(ticks);
// Die Zeitmessung läuft nach der Hash-Kette und geht nicht in sie ein.
const timing = await measureVehicleSubstep(Math.min(ticks, 3_000));
process.stdout.write(JSON.stringify({ hashes, timing }));
