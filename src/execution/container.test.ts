import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeContainerRuntime, runInContainer } from './container.js';
import { ExecutionError } from './types.js';
import { EventEmitter } from 'events';

class MockChildProcess extends EventEmitter {
  stdin = Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    write: (data: string, callback?: (error?: Error | null) => void): boolean => {
      this.stdinData.push(data);
      callback?.();
      return true;
    }
  });
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdinData: string[] = [];
  killed = false;
  killSignal?: string;

  kill(signal?: string) {
    this.killed = true;
    this.killSignal = signal;
    this.emit('close', 0);
    return true;
  }
}

const containerId = 'a'.repeat(64);
const imageId = 'sha256:' + 'b'.repeat(64);
function mockDocker(commands: string[][] = []) {
  return async (args: string[]) => {
    commands.push(args);
    if (args[0] === 'image') return { code: 0, stdout: imageId, stderr: '' };
    if (args[0] === 'create') return { code: 0, stdout: containerId, stderr: '' };
    if (args[0] === 'rm') return { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'inspect') return { code: 1, stdout: '', stderr: 'No such container' };
    throw new Error(`Unexpected docker command: ${args.join(' ')}`);
  };
}

test('probeContainerRuntime returns profile object', async () => {
  const profile = await probeContainerRuntime();
  assert.equal(typeof profile.available, 'boolean');
});

test('runInContainer with injected spawnFn verifies security flags, tmpfs, name, and executionId propagation', async () => {
  const commands: string[][] = [];
  let spawnedArgs: string[] = [];

  const mockChild = new MockChildProcess();

  const spawnFn = (cmd: string, args: string[], options: any) => {
    if (cmd === 'docker' && args[0] === 'start') {
      spawnedArgs = args;
      // Simulate successful result after init payload
      setTimeout(() => {
        mockChild.stdout.emit('data', Buffer.from(JSON.stringify({ success: true, result: 42 }) + '\n'));
      }, 10);
    }
    return mockChild as any;
  };

  const output = await runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(commands),
    executionId: 'exec-test-123',
    script: 'return 42;',
    timeoutMs: 2000,
    onCall: async () => ({ callId: 'c1', success: true, outputBytes: 0 }),
    spawnFn: spawnFn as any,
  });

  assert.equal(output.status, 'succeeded');
  assert.equal(output.result, 42);

  assert.deepEqual(spawnedArgs, ['start', '-a', '-i', containerId]);
  spawnedArgs = commands.find(args => args[0] === 'create')!;
  // Verify security flags & configuration
  assert.ok(spawnedArgs.includes('--read-only'));
  assert.ok(spawnedArgs.includes('none'));
  assert.ok(spawnedArgs.includes('--tmpfs'));
  assert.ok(spawnedArgs.includes('/tmp:rw,noexec,nosuid,size=64m'));
  assert.ok(spawnedArgs.includes('--user'));
  assert.ok(spawnedArgs.includes('1000:1000'));
  assert.ok(spawnedArgs.includes('--cap-drop'));
  assert.ok(spawnedArgs.includes('ALL'));
  assert.ok(spawnedArgs.includes('--security-opt'));
  assert.ok(spawnedArgs.includes('no-new-privileges=true'));
  assert.ok(spawnedArgs.includes('--name'));

  // Verify execution ID in init payload sent to stdin
  assert.equal(mockChild.stdinData.length, 1);
  const initPayload = JSON.parse(mockChild.stdinData[0]);
  assert.equal(initPayload.executionId, 'exec-test-123');
  assert.equal(initPayload.script, 'return 42;');

  // Verify container cleanup (docker rm -f)
  assert.ok(commands.some(args => args[0] === 'rm' && args.includes(containerId)));
});

test('runInContainer enforces output caps (>1MB stdout triggers OUTPUT_LIMIT failure)', async () => {
  const mockChild = new MockChildProcess();

  const spawnFn = (cmd: string, args: string[], options: any) => {
    if (cmd === 'docker' && args[0] === 'start') {
      setTimeout(() => {
        // Emit > 1MB of data
        const largeChunk = 'A'.repeat(1024 * 1024 + 100);
        mockChild.stdout.emit('data', Buffer.from(largeChunk));
      }, 10);
    }
    return mockChild as any;
  };

  const output = await runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(),
    executionId: 'exec-output-limit',
    script: 'console.log("huge")',
    timeoutMs: 2000,
    onCall: async () => ({ callId: 'c1', success: true, outputBytes: 0 }),
    spawnFn: spawnFn as any,
  });

  assert.equal(output.status, 'failed');
  assert.equal(output.error?.code, 'OUTPUT_LIMIT');
  assert.equal(mockChild.killed, true);
});

test('runInContainer cleans up abort listeners and cancels on AbortSignal', async () => {
  const mockChild = new MockChildProcess();
  const controller = new AbortController();

  const spawnFn = (cmd: string, args: string[], options: any) => {
    if (cmd === 'docker' && args[0] === 'start') {
      setTimeout(() => {
        controller.abort();
      }, 10);
    }
    return mockChild as any;
  };

  const output = await runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(),
    executionId: 'exec-abort',
    script: 'while(true){}',
    timeoutMs: 2000,
    signal: controller.signal,
    onCall: async () => ({ callId: 'c1', success: true, outputBytes: 0 }),
    spawnFn: spawnFn as any,
  });

  assert.equal(output.status, 'cancelled');
  assert.equal(output.error?.code, 'CANCELLED');
  assert.equal(mockChild.killed, true);
});

test('runInContainer handles timeout and explicit orphan cleanup', async () => {
  const mockChild = new MockChildProcess();
  const commands: string[][] = [];

  const spawnFn = (cmd: string, args: string[], options: any) => {
    if (cmd === 'docker' && args[0] === 'start') {
      // Do not emit close or response to trigger timeout
    }
    return mockChild as any;
  };

  const output = await runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(commands),
    executionId: 'exec-timeout',
    script: 'while(true){}',
    timeoutMs: 50, // short timeout for test
    onCall: async () => ({ callId: 'c1', success: true, outputBytes: 0 }),
    spawnFn: spawnFn as any,
  });

  assert.equal(output.status, 'timed_out');
  assert.equal(output.error?.code, 'TIMEOUT');
  assert.equal(mockChild.killed, true);
  assert.ok(commands.some(args => args[0] === 'rm' && args.includes(containerId)));
});

test('cancellation during a broker call does not write to closed stdin', async () => {
  const child = new MockChildProcess();
  const controller = new AbortController();
  let finishCall!: (result: any) => void;
  const call = new Promise<any>((resolve) => { finishCall = resolve; });
  const result = runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(),
    executionId: 'cancel-call', script: '', signal: controller.signal,
    onCall: () => call, spawnFn: (() => { setImmediate(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'call', callId: 'c', server: 's', tool: 't' }) + '\n'));
      controller.abort();
      finishCall({ callId: 'c', success: true, outputBytes: 0 });
    }); return child; }) as any,
  });
  assert.equal((await result).status, 'cancelled');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(child.stdinData.length, 1);
});

test('stdin write errors become transport failures', async () => {
  const child = new MockChildProcess();
  child.stdin.write = (_data, callback) => {
    setImmediate(() => {
      const error = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
      callback?.(error);
      child.stdin.emit('error', error);
    });
    return false;
  };
  const result = await runInContainer({
    image: 'sandbox-test', dockerCommand: mockDocker(),
    executionId: 'write-error', script: '', onCall: async () => ({ callId: 'c', success: true, outputBytes: 0 }),
    spawnFn: (() => child) as any,
  });
  assert.equal(result.error?.code, 'TRANSPORT_ERROR');
});
