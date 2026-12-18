// Child of the gateway-restart host test: creates a box, writes a synced marker and exits without a shutdown, as a
// stopping gateway process does.
import { JsBoxlite } from '@boxlite-ai/boxlite';
import { hardenBoxliteHome } from '../../src/backend/boxliteHardening';
import { toBoxOptions } from '../../src/backend/boxliteMapping';
import { sandboxSpec } from './support';

const [home, rootfsPath, name] = process.argv.slice(2);
if (home === undefined || rootfsPath === undefined || name === undefined) {
  throw new Error('usage: boxliteRestartChild.ts <home> <rootfs_path> <name>');
}
await hardenBoxliteHome({ home });
const runtime = new JsBoxlite({ homeDir: home });
const box = await runtime.create(
  toBoxOptions({ spec: sandboxSpec({ name, image: 'msb-gateway/hosttest-boxlite' }), rootfs_path: rootfsPath }),
  name,
);
await box.start();
const writing = await box.exec('sh', ['-c', 'echo kept > /var/tmp/restart.txt && sync'], [], false, null, null, null);
await (await writing.stdin()).close();
await writing.wait();
process.exit(0);
