import { dockerCommand, type DockerCommand } from "./container-lifecycle.js";
import { resolveContainerImage } from "./container-image.js";
import { probeProfile } from "./container-profile.js";

export type ApprovedSandboxProfile = Readonly<{
  id: string;
  containerOs: "linux";
  containerArch: "arm64" | "amd64";
  quickjsVersion: string;
  baseImageDigest: string;
}>;

export const APPROVED_SANDBOX_PROFILES: readonly ApprovedSandboxProfile[] = [
  {
    id: "docker-linux-arm64-quickjs-0.32.0",
    containerOs: "linux",
    containerArch: "arm64",
    quickjsVersion: "0.32.0",
    baseImageDigest:
      "sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498",
  },
  {
    id: "docker-linux-amd64-quickjs-0.32.0",
    containerOs: "linux",
    containerArch: "amd64",
    quickjsVersion: "0.32.0",
    baseImageDigest:
      "sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498",
  },
];

export type ProfileGateOptions = Readonly<{
  image: string;
  expectedImageId?: string;
  dockerCommand?: DockerCommand;
  signal?: AbortSignal;
}>;

export type ProfileGateResult =
  | Readonly<{
      approved: true;
      profileId: string;
      imageId: string;
      platform: string;
      serverVersion: string;
    }>
  | Readonly<{
      approved: false;
      reason: string;
    }>;

function normalizeArch(arch: string): string {
  const lower = arch.trim().toLowerCase();
  if (lower === "aarch64") return "arm64";
  if (lower === "x86_64") return "amd64";
  return lower;
}

/**
 * Automated isolation profile gate.
 * Verifies daemon reachability, supported OS/architecture, exact image identity,
 * and live execution of hardened container flags. Fails closed on any mismatch
 * or unsupported host profile.
 */
export async function verifyIsolationProfileGate(
  options: ProfileGateOptions,
): Promise<ProfileGateResult> {
  const command = options.dockerCommand ?? dockerCommand;
  try {
    if (!options.image) {
      return {
        approved: false,
        reason: "An explicit sandbox image is required",
      };
    }

    const info = await command(
      ["info", "--format", "{{.ServerVersion}}|{{.OSType}}|{{.Architecture}}"],
      { signal: options.signal },
    );
    if (info.code !== 0) {
      return {
        approved: false,
        reason:
          info.stderr.trim() || `Docker daemon unavailable (exit ${info.code})`,
      };
    }

    const parts = info.stdout.trim().split("|");
    if (parts.length !== 3) {
      return {
        approved: false,
        reason: "Unexpected Docker daemon info format",
      };
    }
    const serverVersion = parts[0].trim();
    const daemonOs = parts[1].trim().toLowerCase();
    const daemonArch = normalizeArch(parts[2]);
    if (!serverVersion || !daemonOs || !daemonArch) {
      return {
        approved: false,
        reason: "Incomplete Docker daemon platform metadata",
      };
    }

    const imageId = await resolveContainerImage(
      options.image,
      options.expectedImageId,
      command,
      { signal: options.signal },
    );

    const imagePlatformRes = await command(
      ["image", "inspect", "--format", "{{.Os}}|{{.Architecture}}", imageId],
      { signal: options.signal },
    );
    if (imagePlatformRes.code !== 0) {
      return {
        approved: false,
        reason:
          imagePlatformRes.stderr.trim() ||
          "Unable to inspect sandbox image platform",
      };
    }
    const imgParts = imagePlatformRes.stdout.trim().split("|");
    if (imgParts.length !== 2) {
      return { approved: false, reason: "Unexpected image platform format" };
    }
    const imageOs = imgParts[0].trim().toLowerCase();
    const imageArch = normalizeArch(imgParts[1]);

    const matchedProfile = APPROVED_SANDBOX_PROFILES.find(
      (p) =>
        p.containerOs === daemonOs &&
        p.containerArch === daemonArch &&
        p.containerOs === imageOs &&
        p.containerArch === imageArch,
    );
    if (!matchedProfile) {
      return {
        approved: false,
        reason: `Unsupported host/image profile: daemon=${daemonOs}/${daemonArch}, image=${imageOs}/${imageArch}`,
      };
    }

    const probe = await probeProfile(imageId, command);
    if (!probe.available) {
      return {
        approved: false,
        reason: probe.reason ?? "Hardened container profile probe failed",
      };
    }

    return {
      approved: true,
      profileId: matchedProfile.id,
      imageId,
      platform: `${daemonOs}/${daemonArch}`,
      serverVersion,
    };
  } catch (err) {
    return {
      approved: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}
