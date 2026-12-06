import type { Config } from "./config.js";

let current: Config | null = null;

export function setConfig(config: Config): void {
  current = config;
}

export function config(): Config {
  if (!current) throw new Error("config is not loaded");
  return current;
}
