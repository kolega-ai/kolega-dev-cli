import type { ApiClient } from "./client.js";
import type { SecretsCheck, SecretsCheckRequest } from "./types.js";

const secretsCheckPath = (repoId: string, prNumber: number): string =>
  `/api/v1/repositories/${encodeURIComponent(repoId)}/pull-requests/${prNumber}/secrets-check`;

/** Start, or join, the secrets check for a pull request's head commit. */
export async function requestSecretsCheck(
  client: ApiClient,
  repositoryId: string,
  prNumber: number,
  body: SecretsCheckRequest = {},
): Promise<SecretsCheck> {
  return client.post<SecretsCheck>(secretsCheckPath(repositoryId, prNumber), body);
}

export async function getSecretsCheck(
  client: ApiClient,
  repositoryId: string,
  prNumber: number,
  headSha?: string,
): Promise<SecretsCheck> {
  return client.get<SecretsCheck>(secretsCheckPath(repositoryId, prNumber), {
    query: { head_sha: headSha },
  });
}
