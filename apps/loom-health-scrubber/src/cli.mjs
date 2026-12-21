#!/usr/bin/env node
// Line filter: reads log lines, writes scrubbed lines on stdout.
//   <engine process> 2>&1 | node cli.mjs            (stdin mode)
//   node cli.mjs --input /var/log/loom/engine.fifo   (FIFO mode: the sidecar on a stamp)
// There is deliberately NO bypass flag: a switch that turns the scrubber off is a PHI
// leak waiting for the wrong env var. The test suite's "scrubber bypassed" control pipes
// through `cat`, not through this program.
//
// FIFO mode (LHDS W2-5 wiring). The distroless engine image has no shell, so it cannot be piped
// into this program. Its logging config writes to a named pipe on a memory-backed emptyDir and this
// program reads that pipe. The pipe is opened O_RDWR ('r+'): the reader is then also a writer, so
// (a) the open does not block waiting for the engine, (b) the stream never sees EOF when the engine
// JVM restarts, and (c) it is the only reader, so nothing else can drain unscrubbed bytes. No
// content is ever written to a disk-backed file; a pipe holds at most its kernel buffer in memory.
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createScrubTransform } from './scrub.mjs';

const args = process.argv.slice(2);
let source = process.stdin;
const i = args.indexOf('--input');
if (i !== -1) {
  const path = args[i + 1];
  if (!path || path.startsWith('--')) {
    process.stderr.write('scrubber: --input needs a path\n');
    process.exit(2);
  }
  source = createReadStream(path, { flags: 'r+' });
} else if (args.length > 0) {
  // An unknown flag must not be silently ignored: a typo'd option would otherwise leave the sidecar reading an idle stdin.
  process.stderr.write('scrubber: unknown argument; the only option is --input <path>\n');
  process.exit(2);
}

pipeline(source, createScrubTransform(), process.stdout).catch((err) => {
  // Fail closed: say what happened, without echoing any input.
  process.stderr.write(`scrubber: pipeline failed (${err && err.code ? err.code : 'error'})\n`);
  process.exit(1);
});
