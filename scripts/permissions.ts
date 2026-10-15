import { NativeWorker } from "../src/native.js";

const worker = new NativeWorker();
try {
  console.log(
    JSON.stringify(
      await worker.request(
        process.argv.includes("--request")
          ? "request_permissions"
          : "permissions",
      ),
      null,
      2,
    ),
  );
} finally {
  worker.close();
}
