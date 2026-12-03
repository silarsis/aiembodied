#!/usr/bin/env node
/**
 * Split test execution into separate runs to avoid heap exhaustion.
 * Each group runs in its own process with fresh memory.
 */
import { spawnSync } from 'node:child_process';
import { platform } from 'node:os';

function runTests(pattern, label) {
  console.log(`\n${'='.repeat(70)}`);
  console.log(`Running ${label} tests...`);
  console.log(`${'='.repeat(70)}\n`);

  const env = { ...process.env, VITEST_PATTERN: pattern };

  let result;

  // Use test-electron.mjs to run tests in Electron's runtime
  // This ensures native modules (keytar, better-sqlite3) work without needing rebuilds
  result = spawnSync('node', ['scripts/test-electron.mjs'], {
    stdio: 'inherit',
    shell: true,
    env,
  });

  if (result.status !== 0) {
    console.error(`\n❌ ${label} tests failed`);
    process.exit(result.status || 1);
  }

  console.log(`✓ ${label} tests passed\n`);
}

// Run test groups sequentially to isolate memory usage
// Each group runs in its own process with fresh memory
runTests('tests/config*.test.ts', 'Config');
runTests('tests/preferences*.test.ts', 'Preferences');
runTests('tests/avatar-*.test.ts', 'Avatar');
runTests('tests/vrm*.test.ts', 'VRMA');
runTests('tests/openai*.test.ts', 'OpenAI');
runTests('tests/memory*.test.ts', 'Memory');
runTests('tests/preload.test.ts', 'Preload');
runTests('tests/main.test.ts', 'Main');
runTests('tests/conversation*.test.ts', 'Conversation');
runTests('tests/wake-word*.test.ts', 'Wake Word');
runTests('tests/local-voice*.test.ts', 'Local Voice');
runTests('tests/logger.test.ts', 'Logger');
runTests('tests/crash-guard.test.ts', 'Crash Guard');
runTests('tests/runtime-paths.test.ts', 'Runtime Paths');
runTests('tests/auto-launch*.test.ts', 'Auto Launch');
runTests('tests/elevation.test.ts', 'Elevation');
runTests('tests/app-diagnostics.test.ts', 'App Diagnostics');
runTests('tests/gpu-memory.test.ts', 'GPU Memory');
runTests('tests/diagnostics*.test.ts', 'Diagnostics');
runTests('tests/switchboard*.test.ts', 'Switchboard');
runTests('tests/floor-*.test.ts', 'Floor');
runTests('tests/metrics/*.test.ts', 'Metrics');
runTests('tests/run-dev-*.test.ts', 'Run Dev');
runTests('tests/local-llm*.test.ts', 'Local LLM');
runTests('tests/local-vision*.test.ts', 'Local Vision');
runTests('tests/push-to-talk.test.ts', 'Push To Talk');
runTests('tests/remote-say.test.ts', 'Remote Say');
runTests('tests/tool-registry.test.ts', 'Tool Registry');
runTests('tests/mcp/*.test.ts', 'MCP');
runTests('tests/pose-*.test.ts', 'Pose Generation');
runTests('tests/server-manager.test.ts', 'Server Manager');
runTests('tests/coding-*.test.ts', 'Coding');
runTests('tests/terminal/*.test.ts', 'Terminal');
runTests('tests/aicontroller*.test.ts', 'Model Controller');
runTests('tests/rooms-*.test.ts', 'Rooms');
runTests('tests/places/*.test.ts', 'Places');
runTests('tests/stations/*.test.ts', 'Stations');
runTests('tests/pursuits/*.test.ts', 'Pursuits');
runTests('tests/presence-place.test.ts', 'Place Presence');
runTests('tests/room-hub/*.test.ts', 'Room Hub');
runTests('tests/satellite/*.test.ts', 'Satellite');
runTests('tests/ipc/*.test.ts', 'IPC Registration');

console.log('\n' + '='.repeat(70));
console.log('✅ All test groups passed!');
console.log('='.repeat(70) + '\n');
