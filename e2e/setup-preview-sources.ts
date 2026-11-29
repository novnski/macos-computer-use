// Historical preview and native host typecheck consume the same compiler inputs.
import preview from "../contracts/verification/setup-preview.json" with {
  type: "json",
};

export const previewTarget =
  preview.targets[process.arch === "arm64" ? "arm64" : "x64"];
export const previewSwiftcArgs = [
  "-target",
  previewTarget,
  ...preview.arguments,
];
