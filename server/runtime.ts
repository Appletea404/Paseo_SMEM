import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { autoSettingsSchema, defaultManagementSettings, managementSettingsSchema, styleRulesSchema, type ManagementSettings } from "../shared/contracts.ts";
import { recapSettingsSchema } from "../shared/recaps.ts";

const absolutePath = z.string().refine(isAbsolute, "An absolute path is required.");
const configSchema = z.object({
  databasePath: absolutePath.optional(), weeklyProjectRoot: absolutePath.optional(),
  autoMemory: autoSettingsSchema.optional(), styleRules: styleRulesSchema.optional(),
  recaps: recapSettingsSchema.partial().optional().catch(undefined),
  management: managementSettingsSchema.partial().optional().catch(undefined),
}).strict();
type RuntimeConfig = z.infer<typeof configSchema>;

export function runtimeConfigPath() {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "paseo-smem.json");
}

export function readRuntimeConfig(path: string): RuntimeConfig {
  try { return configSchema.parse(JSON.parse(readFileSync(path, "utf8"))); }
  catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export function readManagementSettings(path: string): ManagementSettings {
  return { ...defaultManagementSettings, ...readRuntimeConfig(path).management };
}

export function writeRuntimeConfig(path: string, config: RuntimeConfig) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(configSchema.parse(config), null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try { renameSync(temporary, path); }
  catch (error) { rmSync(temporary, { force: true }); throw error; }
}
