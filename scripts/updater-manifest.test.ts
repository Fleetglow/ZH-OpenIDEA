// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

const workflow = readFileSync(new URL("../.github/workflows/release-build.yml", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n",
);
const job = workflow.split("\n  updater-manifest:")[1]!;
const script = job.split("          script: |\n")[1]!.replace(/^ {12}/gm, "");
const run = new Function("github", "context", "core", `return (async () => {${script}\n})();`);

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["v0.1.42", "0.1.42", false],
  ["v0.1.57-nightly.20261201", "0.1.57-nightly.20261201", false],
  ["v0.1.58.1", "0.1.59", false],
  ["v0.1.58.1", "0.1.59", true],
])(
  "publishes signed updates for %s (app version %s, Windows-only: %s)",
  async (tag, appVersion, windowsOnly) => {
    vi.stubEnv("TAG", tag);
    vi.stubEnv("APP_VERSION", appVersion);
    vi.stubEnv("WINDOWS_ONLY", String(windowsOnly));
    vi.stubEnv("RELEASE_ID", "42");
    const version = tag.slice(1);
    const nightly = tag.includes("-nightly.");
    const windowsX64 = [
      `OpenIDEA_${appVersion}_x64_en-US.msi`,
      `OpenIDEA_${appVersion}_x64-setup.exe`,
      `OpenIDEA_${version}_windows_x64_portable.zip`,
    ];
    const allBundles = [
      "OpenIDEA_aarch64.AppImage",
      "OpenIDEA_arm64.deb",
      "OpenIDEA.aarch64.rpm",
      "OpenIDEA_amd64.AppImage",
      "OpenIDEA_amd64.deb",
      "OpenIDEA.x86_64.rpm",
      "OpenIDEA_aarch64.app.tar.gz",
      "OpenIDEA_x64.app.tar.gz",
      "OpenIDEA_arm64_en-US.msi",
      "OpenIDEA_arm64-setup.exe",
      ...windowsX64,
      `OpenIDEA_${version}_windows_arm64_portable.zip`,
    ].filter((name) => !nightly || !name.endsWith(".rpm"));
    const bundles = windowsOnly ? windowsX64 : allBundles;
    const assets = bundles.flatMap((name, id) => [
      { name, id: id * 2 },
      { name: `${name}.sig`, id: id * 2 + 1 },
    ]);
    const upload = vi.fn();
    const failed = vi.fn();
    await run(
      {
        paginate: async () => assets,
        rest: {
          repos: {
            listReleaseAssets: vi.fn(),
            getRelease: async () => ({ data: { body: "Release notes" } }),
            getReleaseAsset: async ({ asset_id }: { asset_id: number }) => ({
              data: Buffer.from(`signature-${asset_id}\n`),
            }),
            uploadReleaseAsset: upload,
          },
        },
      },
      { repo: { owner: "Fleetglow", repo: "ZH-OpenIDEA" } },
      { notice: vi.fn(), info: vi.fn(), setFailed: failed },
    );
    expect(failed).not.toHaveBeenCalled();
    const manifest = JSON.parse(upload.mock.calls[0]![0].data);
    expect(manifest.version).toBe(appVersion);
    if (windowsOnly) {
      const entry = (index: number) => ({
        signature: `signature-${index * 2 + 1}`,
        url: `https://github.com/Fleetglow/ZH-OpenIDEA/releases/download/${tag}/${windowsX64[index]}`,
      });
      expect(manifest.platforms).toEqual({
        "windows-x86_64": entry(0),
        "windows-x86_64-msi": entry(0),
        "windows-x86_64-nsis": entry(1),
        "windows-x86_64-portable": entry(2),
      });
      return;
    }
    for (const [arch, filename] of [
      ["x86_64", "x64"],
      ["aarch64", "arm64"],
    ]) {
      const name = `OpenIDEA_${version}_windows_${filename}_portable.zip`;
      const sig = assets.find((a) => a.name === `${name}.sig`)!;
      expect(manifest.platforms[`windows-${arch}-portable`]).toEqual({
        signature: `signature-${sig.id}`,
        url: `https://github.com/Fleetglow/ZH-OpenIDEA/releases/download/${tag}/${name}`,
      });
      expect(manifest.platforms[`windows-${arch}`].url).toContain("_en-US.msi");
      expect(manifest.platforms[`windows-${arch}-nsis`].url).toContain("-setup.exe");
    }
    if (nightly) {
      expect(manifest.platforms["linux-x86_64-rpm"]).toBeUndefined();
      expect(manifest.platforms["linux-aarch64-rpm"]).toBeUndefined();
    } else {
      expect(manifest.platforms["linux-x86_64-rpm"]).toBeDefined();
      expect(manifest.platforms["linux-aarch64-rpm"]).toBeDefined();
    }
  },
);
