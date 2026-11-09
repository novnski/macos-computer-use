// Reviewed release differences from the immutable legacy receipt; never read Rust's catalog here.
import assert from "node:assert/strict";
import { publicCatalogBaseline } from "./public-catalog-baseline.js";

export async function publicReleaseCatalog(root: string) {
  const legacy = await publicCatalogBaseline(root);
  assert.equal(legacy.length, 42);
  assert.equal(
    legacy.filter((tool) => tool.name === "macos_agent_desk").length,
    1,
  );
  const released = structuredClone(
    legacy.filter((tool) => tool.name !== "macos_agent_desk"),
  );
  const start = released.find((tool) => tool.name === "macos_start_app");
  assert.ok(start);
  const schema = start.inputSchema as {
    properties: { onAgentDesk: { type: string; description: string } };
  };
  assert.equal(schema.properties.onAgentDesk.type, "boolean");
  schema.properties.onAgentDesk.description =
    "Unavailable in this release. Setting true refuses before launching the app.";
  return released;
}
