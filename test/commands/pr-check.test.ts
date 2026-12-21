import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, type ApiClient } from "../../src/api/client.js";
import type { SecretsCheck } from "../../src/api/types.js";
import { detectPullRequest, exitCodeFor, runPrCheck } from "../../src/commands/pr-check.js";

const OPTIONS = { timeoutMinutes: 30, intervalSeconds: 0, json: false };

function check(overrides: Partial<SecretsCheck> = {}): SecretsCheck {
  return {
    status: "passed",
    reason: "clean",
    message: "No new secrets",
    pr_number: 7,
    head_sha: "abc1234def",
    scan_id: "scan-1",
    secrets: [],
    dismissed_count: 0,
    app_url: "https://app.example.test/scan-1",
    ...overrides,
  };
}

const BLOCKED = check({
  status: "failed",
  reason: "blocked",
  message: "1 new secret found",
  secrets: [
    {
      finding_id: "f1",
      file_path: "config/settings.py",
      line: 12,
      title: "Hardcoded secret: Secret Keyword",
      app_url: "https://app.example.test/f1",
    },
  ],
});

function fakeClient(post: () => Promise<unknown>, gets: SecretsCheck[] = []) {
  const get = vi.fn();
  for (const response of gets) get.mockResolvedValueOnce(response);
  const client = { post: vi.fn(post), get } as unknown as ApiClient;
  return { client, post: client.post as ReturnType<typeof vi.fn>, get };
}

let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const printed = (): string => stdout.mock.calls.map((call) => String(call[0])).join("");

describe("detectPullRequest", () => {
  it("prefers --pr and --sha", () => {
    expect(
      detectPullRequest({ GITLAB_CI: "true", CI_MERGE_REQUEST_IID: "9" }, { pr: "3", sha: "abc" }),
    ).toEqual({
      prNumber: 3,
      headSha: "abc",
      source: "flags",
    });
  });

  it("reads the pull request from the GitHub Actions event", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-check-"));
    const eventPath = join(dir, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({ pull_request: { number: 42, head: { sha: "deadbeef" } } }),
    );

    expect(detectPullRequest({ GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: eventPath }, {})).toEqual(
      {
        prNumber: 42,
        headSha: "deadbeef",
        source: "github-actions",
      },
    );
  });

  it("finds nothing in a GitHub push workflow", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr-check-"));
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ ref: "refs/heads/main" }));

    expect(
      detectPullRequest({ GITHUB_ACTIONS: "true", GITHUB_EVENT_PATH: eventPath }, {}),
    ).toBeUndefined();
  });

  it("uses the merge request's own head in GitLab merged-results pipelines", () => {
    const env = {
      GITLAB_CI: "true",
      CI_MERGE_REQUEST_IID: "5",
      CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "headsha",
      CI_COMMIT_SHA: "mergecommit",
    };
    expect(detectPullRequest(env, {})).toEqual({
      prNumber: 5,
      headSha: "headsha",
      source: "gitlab-ci",
    });
  });

  it("falls back to the commit SHA in plain GitLab merge request pipelines", () => {
    const env = {
      GITLAB_CI: "true",
      CI_MERGE_REQUEST_IID: "5",
      CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: "",
      CI_COMMIT_SHA: "c1",
    };
    expect(detectPullRequest(env, {})?.headSha).toBe("c1");
  });

  it("finds nothing outside a pull request pipeline", () => {
    expect(detectPullRequest({}, {})).toBeUndefined();
  });

  it("rejects a malformed --pr", () => {
    expect(() => detectPullRequest({}, { pr: "abc" })).toThrow("Invalid pull request number");
  });
});

describe("runPrCheck", () => {
  const target = { prNumber: 7, headSha: "abc1234def", source: "flags" as const };

  it("passes a clean pull request", async () => {
    const { client, post } = fakeClient(() => Promise.resolve(check()));

    expect(await runPrCheck(client, "repo-1", target, OPTIONS)).toBe(0);
    expect(post).toHaveBeenCalledWith("/api/v1/repositories/repo-1/pull-requests/7/secrets-check", {
      head_sha: "abc1234def",
    });
    expect(printed()).toContain("adds no secrets");
  });

  it("waits while pending, then fails on a blocking secret", async () => {
    const pending = check({ status: "pending", reason: "scanning", message: "Scanning" });
    const { client, get } = fakeClient(() => Promise.resolve(pending), [pending, BLOCKED]);

    expect(await runPrCheck(client, "repo-1", target, OPTIONS)).toBe(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledWith("/api/v1/repositories/repo-1/pull-requests/7/secrets-check", {
      query: { head_sha: "abc1234def" },
    });
    expect(printed()).toContain("config/settings.py:12");
    expect(printed()).toContain("https://app.example.test/f1");
  });

  it("prints JSON when asked", async () => {
    const { client } = fakeClient(() => Promise.resolve(BLOCKED));

    expect(await runPrCheck(client, "repo-1", target, { ...OPTIONS, json: true })).toBe(1);
    expect(JSON.parse(printed())).toMatchObject({ reason: "blocked", secrets: [{ line: 12 }] });
  });

  it("can't finish when the pull request moved on", async () => {
    const { client } = fakeClient(() =>
      Promise.reject(
        new ApiError("Pull request #7 has newer commits", { status: 409, errorCode: "HEAD_MOVED" }),
      ),
    );

    expect(await runPrCheck(client, "repo-1", target, OPTIONS)).toBe(6);
  });

  it("gives up at the timeout", async () => {
    const pending = check({ status: "pending", reason: "scanning" });
    const { client } = fakeClient(() => Promise.resolve(pending));

    expect(await runPrCheck(client, "repo-1", target, { ...OPTIONS, timeoutMinutes: 0 })).toBe(6);
  });

  it("checks the latest commit when no SHA is known", async () => {
    const { client, post } = fakeClient(() => Promise.resolve(check()));

    await runPrCheck(client, "repo-1", { prNumber: 7, source: "flags" }, OPTIONS);
    expect(post).toHaveBeenCalledWith(
      "/api/v1/repositories/repo-1/pull-requests/7/secrets-check",
      {},
    );
  });
});

describe("exitCodeFor", () => {
  it.each([
    [check(), 0],
    [check({ status: "skipped", reason: "not_default_branch" }), 0],
    [BLOCKED, 1],
    [check({ status: "failed", reason: "scan_failed" }), 6],
  ])("%#", (result, code) => {
    expect(exitCodeFor(result)).toBe(code);
  });
});
