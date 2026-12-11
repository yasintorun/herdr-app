// A text file clicked in a terminal (Ctrl+click) opens in a tab of its own
// project instead of another program. Remote and unresolved paths go on to the
// usual opener.

import { run } from "herdr";

export async function handleLink({ link, source }) {
  if (link?.kind !== "file" || !link.path || source?.machine) return "pass";
  const name = link.path.split(/[\\/]/).pop() || link.path;
  run("tab.new", { ...(source.space ? { space: source.space } : {}), name, mod: "viewer", props: { file: link.path } });
  return "handled";
}
