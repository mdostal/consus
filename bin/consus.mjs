#!/usr/bin/env node
try {
  const { run } = await import('../dist-server/cli.js');
  await run();
} catch (error) {
  console.error(`Consus: ${error.message}`);
  process.exitCode = 1;
}
