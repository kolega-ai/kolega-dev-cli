import type { Command } from "commander";
import chalk from "chalk";
import { readFileSync } from "node:fs";

import { ApiError, type ApiClient } from "../api/client.js";
import { getSecretsCheck, requestSecretsCheck } from "../api/pull-requests.js";
import { resolveRepositoryId } from "../api/repositories.js";
import type { SecretsCheck } from "../api/types.js";
import { renderJson } from "../ui/render.js";
import { EXIT_CHECK_INCOMPLETE, EXIT_GENERIC, EXIT_OK, handleError } from "../ui/errors.js";
import { buildContext, type GlobalOptions } from "./context.js";

interface PrCheckOpts {
  pr?: string;
  sha?: string;
  timeout: string;
  interval: string;
}

export interface PullRequestTarget {
  prNumber: number;
  headSha?: string;
  source: "flags" | "github-actions" | "gitlab-ci";
}

/**
 * The pull request to check: --pr/--sha first, then the GitHub Actions event payload,
 * then GitLab merge request pipeline variables.
 */
export function detectPullRequest(
  env: NodeJS.ProcessEnv,
  flags: { pr?: string; sha?: string },
): PullRequestTarget | undefined {
  if (flags.pr) {
    return { prNumber: parsePrNumber(flags.pr), headSha: flags.sha, source: "flags" };
  }
  if (env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as {
      pull_request?: { number?: number; head?: { sha?: string } };
    };
    if (event.pull_request?.number) {
      return {
        prNumber: event.pull_request.number,
        headSha: flags.sha ?? event.pull_request.head?.sha,
        source: "github-actions",
      };
    }
  }
  if (env.GITLAB_CI === "true" && env.CI_MERGE_REQUEST_IID) {
    return {
      prNumber: parsePrNumber(env.CI_MERGE_REQUEST_IID),
      // Merged-results pipelines run on a merge commit; the MR's own head is the source branch SHA.
      headSha: flags.sha ?? (env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA || env.CI_COMMIT_SHA),
      source: "gitlab-ci",
    };
  }
  return undefined;
}

function parsePrNumber(value: string): number {
  const prNumber = Number(value);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`Invalid pull request number: ${value}`);
  }
  return prNumber;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function registerPrCheckCommand(program: Command, pkgVersion: string): void {
  program
    .command("pr-check [repository-id]")
    .description("Fail when a pull request adds secrets (for CI; exits 1 when it does)")
    .option(
      "--pr <number>",
      "pull or merge request number (detected in GitHub Actions and GitLab CI)",
    )
    .option("--sha <sha>", "head commit to check (detected in GitHub Actions and GitLab CI)")
    .option("--timeout <minutes>", "give up after this many minutes", "30")
    .option("--interval <seconds>", "seconds between status checks", "10")
    .action(async (repositoryId: string | undefined, opts: PrCheckOpts, cmd) => {
      try {
        const globals = (cmd.parent?.opts() as GlobalOptions | undefined) ?? {};
        const target = detectPullRequest(process.env, opts);
        if (!target) {
          process.stderr.write(
            chalk.red("No pull request to check.") +
              " Pass --pr, or run in a GitHub Actions pull_request workflow or a GitLab merge request pipeline.\n",
          );
          process.exit(EXIT_GENERIC);
        }
        const ctx = await buildContext(globals, pkgVersion);
        const repoId = await resolveRepositoryId(ctx.client, repositoryId ?? "default");
        process.exit(
          await runPrCheck(ctx.client, repoId, target, {
            timeoutMinutes: Number(opts.timeout),
            intervalSeconds: Number(opts.interval),
            json: Boolean(globals.json),
          }),
        );
      } catch (err) {
        handleError(err);
      }
    });
}

export interface PrCheckOptions {
  timeoutMinutes: number;
  intervalSeconds: number;
  json: boolean;
}

/** Request the check, wait until it isn't pending, print it, and return the exit code. */
export async function runPrCheck(
  client: ApiClient,
  repoId: string,
  target: PullRequestTarget,
  options: PrCheckOptions,
): Promise<number> {
  const deadline = Date.now() + options.timeoutMinutes * 60_000;
  let check: SecretsCheck;
  try {
    check = await requestSecretsCheck(
      client,
      repoId,
      target.prNumber,
      target.headSha ? { head_sha: target.headSha } : {},
    );
  } catch (err) {
    if (err instanceof ApiError && err.errorCode === "HEAD_MOVED") {
      process.stderr.write(chalk.yellow(err.message) + "\n");
      return EXIT_CHECK_INCOMPLETE;
    }
    throw err;
  }

  if (!options.json && check.status === "pending") {
    process.stderr.write(
      `Scanning pull request #${target.prNumber}${shortSha(check.head_sha)} for secrets...\n`,
    );
  }
  let lastNotice = Date.now();
  while (check.status === "pending") {
    if (Date.now() >= deadline) {
      process.stderr.write(
        chalk.red(`Gave up after ${options.timeoutMinutes} minutes; the scan is still running.`) +
          "\n",
      );
      return EXIT_CHECK_INCOMPLETE;
    }
    await sleep(options.intervalSeconds * 1000);
    check = await getSecretsCheck(client, repoId, target.prNumber, check.head_sha ?? undefined);
    if (!options.json && check.status === "pending" && Date.now() - lastNotice >= 60_000) {
      process.stderr.write("Still scanning...\n");
      lastNotice = Date.now();
    }
  }

  if (options.json) {
    renderJson(check);
  } else {
    renderSecretsCheck(check);
  }
  return exitCodeFor(check);
}

export function exitCodeFor(check: SecretsCheck): number {
  if (check.status === "passed" || check.status === "skipped") return EXIT_OK;
  if (check.reason === "blocked") return EXIT_GENERIC;
  return EXIT_CHECK_INCOMPLETE;
}

function shortSha(sha?: string | null): string {
  return sha ? ` (${sha.slice(0, 7)})` : "";
}

function renderSecretsCheck(check: SecretsCheck): void {
  const pr = `Pull request #${check.pr_number}${shortSha(check.head_sha)}`;
  const dismissed = check.dismissed_count
    ? chalk.dim(` (${check.dismissed_count} dismissed as false positive or ignored)`)
    : "";
  if (check.status === "passed") {
    process.stdout.write(chalk.green("✔ ") + `${pr} adds no secrets.${dismissed}\n`);
    return;
  }
  if (check.status === "skipped") {
    process.stdout.write(chalk.dim(check.message) + "\n");
    return;
  }
  if (check.reason !== "blocked") {
    process.stdout.write(chalk.red("✖ ") + `${pr}: ${check.message}\n`);
    if (check.app_url) process.stdout.write(chalk.dim(check.app_url) + "\n");
    return;
  }
  const secrets = check.secrets ?? [];
  process.stdout.write(
    chalk.red("✖ ") +
      `${pr} adds ${secrets.length} possible secret${secrets.length === 1 ? "" : "s"}:${dismissed}\n`,
  );
  for (const secret of secrets) {
    process.stdout.write(
      `  ${chalk.bold(`${secret.file_path}:${secret.line}`)}  ${secret.title}\n`,
    );
    process.stdout.write(`    ${chalk.dim(secret.app_url)}\n`);
  }
  process.stdout.write(
    "\nRotate any that are real and load them from a secret store instead.\n" +
      "False positive? Mark it as a false positive at the link above, then re-run this job,\n" +
      "or add a `pragma: allowlist secret` comment to the line.\n",
  );
}
