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
            // Upstream result content is already quota-checked by the broker.
            // Expose it only to the calling script, never host stack or _meta.
            const source = msg.error || {};
            const envelope = source.code === "TOOL_ERROR" && source.details?.isError === true
              ? source.details
              : undefined;
            const content = Array.isArray(envelope?.content)
              ? envelope.content.filter((item) => item?.type === "text" && typeof item.text === "string")
                  .map((item) => ({ type: "text", text: item.text }))
              : [];
            const text = content.map((item) => item.text).join("\n");
            const diagnostic = {
              code: source.code,
              message: text || source.message || "Tool error",
              callId: source.callId || msg.callId,
              ...(envelope ? { details: {
                isError: true,
                content,
                ...(envelope.structuredContent !== undefined
                  ? { structuredContent: envelope.structuredContent } : {}),
              } } : {}),
            };
            const evalRes = context.evalCode(`(() => {
              const data = JSON.parse(${JSON.stringify(JSON.stringify(diagnostic))});
              return Object.assign(new Error(data.message), data);
            })()`);
            const errHandle = context.unwrapResult(evalRes);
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

  // Strict JSON serialization inside the sandbox: JSON.stringify alone
  // would silently drop function/undefined properties, convert cyclic
  // structures and non-finite numbers, so reject them explicitly.
  const strictStringifyFn = vm.unwrapResult(
    vm.evalCode(
      `(v) => JSON.stringify(v, (k, val) => {
        const t = typeof val;
        if (t === "function" || t === "symbol" || t === "bigint")
          throw new Error("Unsupported non-JSON value: " + t);
        if (t === "number" && !Number.isFinite(val))
          throw new Error("Unsupported non-JSON value: non-finite number");
        if (val === undefined && k !== "")
          throw new Error("Unsupported non-JSON value: undefined");
        return val;
      })`,
    ),
  );
  const strictSerialize = (handle) => {
    const out = vm.unwrapResult(
      vm.callFunction(strictStringifyFn, jsonObj, handle),
    );
    try {
      return vm.dump(out);
    } finally {
      out.dispose();
    }
  };
  const typeofFn = vm.unwrapResult(
    vm.evalCode(`(v) => typeof v`),
  );
  const typeofValue = (handle) => {
    const out = vm.unwrapResult(
      vm.callFunction(typeofFn, jsonObj, handle),
    );
    try {
      return vm.getString(out);
    } finally {
      out.dispose();
    }
  };
  const fatalCall = (code, message) => {
    process.stdout.write(
      JSON.stringify({ success: false, error: { code, message } }) + "\n",
    );
    return vm.undefined;
  };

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

      let server;
      let tool;
      let effectiveArgsHandle = argsHandle;
      try {
        const firstType = typeofValue(serverHandle);
        if (firstType === "string") {
          if (typeofValue(toolHandle) !== "string") {
            return fatalCall(
              "TOOL_ERROR",
              "mcp.call server and tool must be strings (or pass a toolRef object)",
            );
          }
          server = JSON.parse(strictSerialize(serverHandle));
          tool = JSON.parse(strictSerialize(toolHandle));
        } else if (firstType === "object") {
          const first = JSON.parse(strictSerialize(serverHandle));
          if (
            first === null ||
            typeof first !== "object" ||
            Array.isArray(first)
          ) {
            return fatalCall(
              "TOOL_ERROR",
              "mcp.call server and tool must be strings (or pass a toolRef object)",
            );
          }
          const keys = Object.keys(first);
          if (
            keys.length !== 2 ||
            typeof first.server !== "string" ||
            typeof first.tool !== "string"
          ) {
            return fatalCall(
              "TOOL_ERROR",
              "mcp.call toolRef must be exactly { server, tool } with string values",
            );
          }
          if (strictSerialize(argsHandle) !== undefined) {
            return fatalCall(
              "TOOL_ERROR",
              "mcp.call(toolRef, arguments) takes exactly two arguments",
            );
          }
          server = first.server;
          tool = first.tool;
          effectiveArgsHandle = toolHandle;
        } else {
          return fatalCall(
            "TOOL_ERROR",
            "mcp.call server and tool must be strings (or pass a toolRef object)",
          );
        }
      } catch (err) {
        return fatalCall(
          "TOOL_ERROR",
          `mcp.call arguments are not a JSON value: ${err.message}`,
        );
      }
      let argsJson;
      try {
        const argsText = strictSerialize(effectiveArgsHandle);
        argsJson = argsText === undefined ? undefined : JSON.parse(argsText);
      } catch (err) {
        return fatalCall(
          "TOOL_ERROR",
          `mcp.call arguments are not a JSON value: ${err.message}`,
        );
      }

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

    let resolvedResult;
    try {
      resolvedResult = await vm.resolvePromise(promiseHandle);
    } finally {
      promiseHandle.dispose();
    }
    if (resolvedResult.error) {
      const handle = resolvedResult.error;
      try {
        const error = { code: "TOOL_ERROR", message: "Script execution failed" };
        for (const key of ["message", "callId", "details"]) {
          const property = vm.getProp(handle, key);
          try {
            const value = vm.dump(property);
            if (key === "details" && value !== undefined) error.details = value;
            else if (typeof value === "string") error[key] = value;
          } finally { property.dispose(); }
        }
        console.log(JSON.stringify({ success: false, error }));
      } finally { handle.dispose(); }
      return;
    }

    const resolvedHandle = vm.unwrapResult(resolvedResult);
    let finalJson;
    try {
      finalJson = strictSerialize(resolvedHandle);
    } finally {
      resolvedHandle.dispose();
    }

    console.log(
      JSON.stringify(
        finalJson === undefined
          ? { success: true }
          : { success: true, result: JSON.parse(finalJson) },
      ),
    );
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
    typeofFn.dispose();
    strictStringifyFn.dispose();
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
