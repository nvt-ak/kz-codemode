import { test } from "node:test";
import assert from "node:assert/strict";
import { createOwnedContainer } from "./container-create.js";

const id = "a".repeat(64);
test("uses exact immutable ID returned by create", async () => {
  const commands: string[][] = [];
  const result = await createOwnedContainer(
    "sha256:" + "b".repeat(64),
    [],
    async (args) => {
      commands.push(args);
      return { code: 0, stdout: id, stderr: "" };
    },
  );
  assert.equal(result.id, id);
  assert.equal(commands[0][0], "create");
});
test("reconciles uncertain create only with matching session token", async () => {
  let token = "";
  let name = "";
  const commands: string[][] = [];
  const result = await createOwnedContainer(
    "sha256:" + "b".repeat(64),
    [],
    async (args) => {
      commands.push(args);
      if (args[0] === "create") {
        token = args[args.indexOf("--label") + 1].split("=")[1];
        name = args[args.indexOf("--name") + 1];
        throw new Error("timeout");
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          Id: id,
          Name: `/${name}`,
          Config: {
            Labels: {
              "kz-codemode.owner": token,
              "kz-codemode.sandbox": "true",
            },
          },
        }),
        stderr: "",
      };
    },
  );
  assert.equal(result.id, id);
  assert.equal(commands[1][0], "inspect");
});
test("rejects a mismatched returned name even when both labels match", async () => {
  let token = "";
  await assert.rejects(
    createOwnedContainer("sha256:" + "b".repeat(64), [], async (args) => {
      if (args[0] === "create") {
        token = args[args.indexOf("--label") + 1].split("=")[1];
        throw new Error("timeout");
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          Id: id,
          Name: "/other",
          Config: {
            Labels: {
              "kz-codemode.owner": token,
              "kz-codemode.sandbox": "true",
            },
          },
        }),
        stderr: "",
      };
    }),
    /ownership/,
  );
});
test("rejects a missing project label even when the attempt token matches", async () => {
  let token = "";
  await assert.rejects(
    createOwnedContainer("sha256:" + "b".repeat(64), [], async (args) => {
      if (args[0] === "create") {
        token = args[args.indexOf("--label") + 1].split("=")[1];
        throw new Error("timeout");
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          Id: id,
          Config: { Labels: { "kz-codemode.owner": token } },
        }),
        stderr: "",
      };
    }),
    /ownership/,
  );
});
test("reports cleanup pending when an ambiguous create cannot be reconciled", async () => {
  await assert.rejects(
    createOwnedContainer("sha256:" + "b".repeat(64), [], async (args) => {
      if (args[0] === "create") throw new Error("timeout");
      return { code: 1, stdout: "", stderr: "No such object" };
    }),
    (error: any) =>
      error.cleanup_pending === true && /^kz-sandbox-/.test(error.nameHint),
  );
});
test("reports cleanup pending if inspection itself fails", async () => {
  await assert.rejects(
    createOwnedContainer("sha256:" + "b".repeat(64), [], async () => {
      throw new Error("daemon unavailable");
    }),
    (error: any) =>
      error.cleanup_pending === true && /^kz-sandbox-/.test(error.nameHint),
  );
});
test("rejects foreign label and never removes collision", async () => {
  const commands: string[][] = [];
  await assert.rejects(
    createOwnedContainer("sha256:" + "b".repeat(64), [], async (args) => {
      commands.push(args);
      if (args[0] === "create") throw new Error("timeout");
      return {
        code: 0,
        stdout: JSON.stringify({
          Id: id,
          Config: { Labels: { "kz-codemode.owner": "foreign" } },
        }),
        stderr: "",
      };
    }),
    /ownership/,
  );
  assert.equal(
    commands.some((x) => x[0] === "rm"),
    false,
  );
});
test("abort signal during create reconciles, cleans up owned container, and rejects", async () => {
  const controller = new AbortController();
  controller.abort();
  let token = "";
  let name = "";
  const commands: string[][] = [];
  await assert.rejects(
    createOwnedContainer(
      "sha256:" + "b".repeat(64),
      [],
      async (args) => {
        commands.push(args);
        if (args[0] === "create") {
          token = args[args.indexOf("--label") + 1].split("=")[1];
          name = args[args.indexOf("--name") + 1];
          throw new Error("aborted");
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            Id: id,
            Name: `/${name}`,
            Config: {
              Labels: {
                "kz-codemode.owner": token,
                "kz-codemode.sandbox": "true",
              },
            },
          }),
          stderr: "",
        };
      },
      { signal: controller.signal },
    ),
  );
  assert(commands.some((x) => x[0] === "rm" && x[1] === "-f"));
});
test("abort with failed removal retains cleanup for retry", async () => {
  const controller = new AbortController();
  controller.abort();
  let token = "", name = "";
  await assert.rejects(createOwnedContainer("sha256:" + "b".repeat(64), [], async (args) => {
    if (args[0] === "create") {
      token = args[args.indexOf("--label") + 1].split("=")[1];
      name = args[args.indexOf("--name") + 1];
      throw new Error("aborted");
    }
    if (args[0] === "rm") throw new Error("failed removal");
    return { code: 0, stdout: JSON.stringify({ Id: id, Name: `/${name}`, Config: { Labels: { "kz-codemode.owner": token, "kz-codemode.sandbox": "true" } } }), stderr: "" };
  }, { signal: controller.signal }), (error: any) => error.cleanup_pending === true);
});

test("abort signal during create with uncertain container state returns ContainerCleanupPending", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    createOwnedContainer(
      "sha256:" + "b".repeat(64),
      [],
      async (args) => {
        if (args[0] === "create") throw new Error("aborted");
        return { code: 1, stdout: "", stderr: "No such object" };
      },
      { signal: controller.signal },
    ),
    (error: any) => error.cleanup_pending === true,
  );
});
