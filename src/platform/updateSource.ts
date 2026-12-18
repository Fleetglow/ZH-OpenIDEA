import type { UpdateSource } from "@/platform/ipc";

/** Desktop updates are published on the fork's GitHub releases. */
export function updateSource(): UpdateSource {
  return "github";
}
