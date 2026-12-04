import { createHash, randomBytes } from "node:crypto";

const key = randomBytes(32).toString("base64url");
const keyHash = createHash("sha256").update(key).digest("hex");
console.log(JSON.stringify({ key, keyHash }, null, 2));
