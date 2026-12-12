import { dockerCommand, type DockerCommand } from "./container-lifecycle.js";

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
export async function resolveContainerImage(
  image: string,
  expectedId?: string,
  command: DockerCommand = dockerCommand,
  options?: { signal?: AbortSignal },
): Promise<string> {
  if (!image) throw new Error("A container image is required");
  if (expectedId !== undefined && !IMAGE_ID.test(expectedId))
    throw new Error("Invalid expected image identity");
  const result = await command(
    ["image", "inspect", "--format", "{{.Id}}", image],
    options,
  );
  const id = result.stdout.trim();
  if (result.code !== 0 || !IMAGE_ID.test(id))
    throw new Error(`Container image identity unavailable: ${result.stderr}`);
  if (expectedId !== undefined && expectedId !== id)
    throw new Error("Container image identity mismatch");
  return id;
}
