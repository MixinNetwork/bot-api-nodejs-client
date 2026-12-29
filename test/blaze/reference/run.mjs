import { execFileSync } from 'node:child_process';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Run a test in the Go package without copying files into its checkout.
const root = resolve(import.meta.dirname, '../../..');
const go = resolve(process.argv[2] ?? join(root, '../bot-api-go-client'));
const temp = mkdtempDisposableSync(join(tmpdir(), 'blaze-parity-'));
try {
  const overlay = join(temp.path, 'overlay.json');
  const Replace = Object.fromEntries(['parity', 'edges'].map(name => [join(go, 'blaze_node_' + name + '_test.go'), join(import.meta.dirname, name + '_test.go')]));
  writeFileSync(overlay, JSON.stringify({ Replace }));
  execFileSync('go', ['test', '-overlay', overlay, '-mod=readonly', '-count=1', '-run', '^TestBlazeNodeParity', '-v', '.'], {
    cwd: go,
    stdio: 'inherit',
    env: { ...process.env, NODE_BIN: process.execPath, NODE_SDK: root },
  });
} finally {
  temp.remove();
}
