#!/usr/bin/env node

import { execFileSync } from "child_process";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import { setTimeout } from "timers/promises";

const MAX_RETRIES = 1;
const RETRY_DELAY = 2000; // 2 seconds

const PRISMA_BIN_CANDIDATES = [
  fileURLToPath(new URL("./node_modules/.bin/prisma", import.meta.url)),
  fileURLToPath(new URL("../node_modules/.bin/prisma", import.meta.url)),
];

async function runMigration() {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const prismaBin = PRISMA_BIN_CANDIDATES.find((candidate) =>
        existsSync(candidate)
      );
      if (!prismaBin) {
        throw new Error(
          "Baked prisma CLI not found in node_modules/.bin (refusing runtime npx download)"
        );
      }

      console.log(
        `[Migration] Attempt ${attempt}/${MAX_RETRIES}: Running Prisma migration...`
      );
      execFileSync(prismaBin, ["migrate", "deploy"], {
        stdio: "inherit",
        env: { ...process.env, FORCE_COLOR: "1" },
      });
      console.log("[Migration] ✅ Successfully completed database migration");
      return true;
    } catch (error) {
      console.error(`[Migration] ❌ Attempt ${attempt} failed:`, error.message);

      if (attempt < MAX_RETRIES) {
        console.log(
          `[Migration] ⏳ Retrying in ${RETRY_DELAY / 1000} seconds...`
        );
        await setTimeout(RETRY_DELAY);
      } else {
        console.error(
          "[Migration] 💥 All migration attempts failed. Continuing with startup..."
        );
        console.error(
          "[Migration] ⚠️  The application may not function correctly without proper database schema."
        );
        return false;
      }
    }
  }
}

// Run the migration
runMigration().catch((error) => {
  console.error("[Migration] 💥 Unexpected error during migration:", error);
  console.error("[Migration] ⚠️  Continuing with startup...");
  process.exit(0); // Exit with success to allow startup to continue
});
