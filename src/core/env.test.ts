import { describe, expect, it } from "vitest";
import { isSecretEnv, mcpServerEnv, scrubbedEnv } from "./env.js";

describe("child process environments", () => {
  it("recognizes credentials by name segment and by credential URLs", () => {
    for (const k of ["ANTHROPIC_API_KEY", "GH_TOKEN", "DB_PASS", "SMTP_PASS", "GITHUB_PAT", "CI_JOB_JWT", "SENTRY_DSN", "SESSION_COOKIE", "AWS_SECRET_ACCESS_KEY"]) {
      expect(isSecretEnv(k, "x"), k).toBe(true);
    }
    expect(isSecretEnv("DATABASE_URL", "postgres://app:hunter2@db:5432/app")).toBe(true);
    expect(isSecretEnv("REDIS_URL", "redis://:hunter2@cache:6379")).toBe(true);
    expect(isSecretEnv("HTTPS_PROXY", "http://me:pw@proxy:3128")).toBe(true);
    for (const [k, v] of [["PATH", "/bin"], ["PATHEXT", ".EXE"], ["PASSTHROUGH_MODE", "1"], ["HTTPS_PROXY", "http://proxy:3128"], ["DATABASE_URL", "postgres://db/app"]]) {
      expect(isSecretEnv(k as string, v), k).toBe(false);
    }
  });

  it("scrubs credentials for commands and allowlists MCP server environments", () => {
    const env = { PATH: "/bin", HOME: "/h", LC_ALL: "C", npm_config_registry: "https://r", HTTPS_PROXY: "http://p:3128", APP_MODE: "dev", DB_PASS: "x", DEMO_SERVICE_TOKEN: "y" };
    expect(scrubbedEnv(env)).toEqual({ PATH: "/bin", HOME: "/h", LC_ALL: "C", npm_config_registry: "https://r", HTTPS_PROXY: "http://p:3128", APP_MODE: "dev" });
    expect(mcpServerEnv(env)).toEqual({ PATH: "/bin", HOME: "/h", LC_ALL: "C", npm_config_registry: "https://r", HTTPS_PROXY: "http://p:3128" });
    expect(mcpServerEnv({ HTTPS_PROXY: "http://me:pw@p:3128", npm_config__authToken: "t" })).toEqual({});
  });
});

describe("credential URLs (parsed like a browser)", () => {
  it("catches passwords after usernames containing @ and tokens as http usernames", () => {
    expect(isSecretEnv("HTTPS_PROXY", "http://me@corp.example:S3cretPw@proxy:8080")).toBe(true);
    expect(isSecretEnv("REPO", "https://ghp_abc123@github.com/o/r.git")).toBe(true);
    expect(isSecretEnv("REPO", "ssh://git@github.com/o/r.git")).toBe(false);
    expect(isSecretEnv("HTTPS_PROXY", "http://proxy.internal:3128")).toBe(false);
  });
});
