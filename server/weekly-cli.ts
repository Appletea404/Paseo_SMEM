import { readRuntimeConfig, runtimeConfigPath } from "./runtime.ts";
import { processWeekly } from "./weekly.ts";

try {
  const { databasePath, weeklyProjectRoot } = readRuntimeConfig(process.argv[2] ?? runtimeConfigPath());
  if (!databasePath || !weeklyProjectRoot) throw new Error("The database and weekly Obsidian project root must be configured.");
  // No selection policy is active until the user specifies the criteria.
  console.log(JSON.stringify(processWeekly({ databasePath, projectRoot: weeklyProjectRoot })));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}