import { getQuickJS } from "quickjs-emscripten";
import readline from "readline";

async function main() {
  const QJS = await getQuickJS();
  const runtime = QJS.newRuntime();

  // Read initial configuration from stdin (first line)
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  let config = null;
  let script = "";

  const pendingCalls = new Map();

  rl.on("line", (line) => {
    if (!config) {
      try {
        config = JSON.parse(line);
        script = config.script || "";
      } catch (err) {
        console.log(
          JSON.stringify({
            success: false,
            error: { code: "MALFORMED_IPC", message: err.message },
          }),
        );
        process.exit(1);
      }
    } else {
      // Subsequent lines from stdin are responses from host for MCP calls
      try {
        const msg = JSON.parse(line);
        if (msg.callId && pendingCalls.has(msg.callId)) {
          const { promise, vm: context } = pendingCalls.get(msg.callId);
          pendingCalls.delete(msg.callId);
          if (msg.success) {
            try {
              const jsonStr = JSON.stringify(
                msg.result !== undefined ? msg.result : null,
              );
              const evalRes = context.evalCode(
                `JSON.parse(${JSON.stringify(jsonStr)})`,
              );
              const valHandle = context.unwrapResult(evalRes);
              promise.resolve(valHandle);
              valHandle.dispose();
            } catch (err) {
              const errHandle = context.newString(err.message);
              promise.reject(errHandle);
              errHandle.dispose();
            }
          } else {
            const errHandle = context.newString(
              msg.error?.message || "Tool error",
            );
            promise.reject(errHandle);
            errHandle.dispose();
          }
          promise.settled.then(() => {
            try {
              runtime.executePendingJobs();
            } catch {}
          });
        }
      } catch (err) {
        // ignore malformed response line or log
      }
    }
  });

  // Wait until config is received
  while (!config) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const executionId = config.executionId || "exec-default";
  const memoryLimitBytes = config.memoryLimitBytes || 64 * 1024 * 1024;
  const timeoutMs = config.timeoutMs || 10000;

  runtime.setMemoryLimit(memoryLimitBytes);

  let timedOut = false;
  const startTime = Date.now();
  runtime.setInterruptHandler(() => {
    if (timedOut || Date.now() - startTime > timeoutMs) {
      timedOut = true;
      return true;
    }
    return false;
  });

  // QuickJS promise and job execution loop
  const jobInterval = setInterval(() => {
    try {
      runtime.executePendingJobs();
    } catch {}
  }, 5);

  const vm = runtime.newContext();
  const jsonObj = vm.getProp(vm.global, "JSON");
  const jsonStringify = vm.getProp(jsonObj, "stringify");

  // Expose mcp.call bridge as async function returning a QuickJS promise
  const mcpObj = vm.newObject();
  const callFn = vm.newFunction(
    "call",
    (serverHandle, toolHandle, argsHandle) => {
      const maxPendingCalls =
        Number.isSafeInteger(config.maxPendingCalls) &&
        config.maxPendingCalls > 0
          ? Math.min(config.maxPendingCalls, 64)
          : 64;
      if (pendingCalls.size >= maxPendingCalls) {
        process.stdout.write(
          JSON.stringify({
            success: false,
            error: {
              code: "QUOTA_EXCEEDED",
              message: `Too many concurrent pending calls (max ${maxPendingCalls})`,
            },
          }) + "\n",
        );
        return vm.undefined;
      }

      const pairArr = vm.newArray();
      vm.setProp(pairArr, 0, serverHandle);
      vm.setProp(pairArr, 1, toolHandle);
      const pairJsonHandle = vm.unwrapResult(
        vm.callFunction(jsonStringify, jsonObj, pairArr),
      );
      pairArr.dispose();
      const [server, tool] = JSON.parse(vm.getString(pairJsonHandle));
      pairJsonHandle.dispose();
      if (typeof server !== "string" || typeof tool !== "string") {
        process.stdout.write(
          JSON.stringify({
            success: false,
            error: {
              code: "TOOL_ERROR",
              message: "mcp.call server and tool must be strings",
            },
          }) + "\n",
        );
        return vm.undefined;
      }
      const argsJson = vm.dump(argsHandle);

      const promise = vm.newPromise();
      const callId = "call-" + Math.random().toString(36).substring(2, 9);
      pendingCalls.set(callId, { promise, vm });

      const req = {
        type: "call",
        executionId,
        callId,
        server,
        tool,
        arguments: argsJson,
      };
      process.stdout.write(JSON.stringify(req) + "\n");

      return promise.handle;
    },
  );

  vm.setProp(mcpObj, "call", callFn);
  callFn.dispose();
  vm.setProp(vm.global, "mcp", mcpObj);
  mcpObj.dispose();

  const argsJsonStr = JSON.stringify(
    config.arguments &&
      typeof config.arguments === "object" &&
      !Array.isArray(config.arguments)
      ? config.arguments
      : {},
  );
  const argsHandle = vm.unwrapResult(
    vm.evalCode(`JSON.parse(${JSON.stringify(argsJsonStr)})`),
  );
  vm.setProp(vm.global, "args", argsHandle);
  argsHandle.dispose();

  vm.unwrapResult(
    vm.evalCode(`(() => {
      mcp.text = (res) => {
        if (!res || !Array.isArray(res.content)) return "";
        return res.content
          .filter((c) => c && c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\\n");
      };
      mcp.json = (res) => JSON.parse(mcp.text(res));
    })();`),
  ).dispose();

  try {
    const wrappedScript = `(async () => { ${script} })()`;
    const evalResult = vm.evalCode(wrappedScript);
    const promiseHandle = vm.unwrapResult(evalResult);

    const resolvedResult = await vm.resolvePromise(promiseHandle);

    const resolvedHandle = vm.unwrapResult(resolvedResult);
    const finalResult = vm.dump(resolvedHandle);
    resolvedHandle.dispose();

    console.log(JSON.stringify({ success: true, result: finalResult }));
  } catch (err) {
    console.log(
      JSON.stringify({
        success: false,
        error: { code: "TOOL_ERROR", message: err.message },
      }),
    );
  } finally {
    clearInterval(jobInterval);
    try {
      runtime.executePendingJobs();
    } catch {}
    jsonStringify.dispose();
    jsonObj.dispose();
    vm.dispose();
    runtime.dispose();
    process.exit(0);
  }
}

main().catch((err) => {
  console.log(
    JSON.stringify({
      success: false,
      error: { code: "UNKNOWN", message: err.message },
    }),
  );
  process.exit(1);
});
