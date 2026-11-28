/**
 * Runtime credential provider abstraction.
 * Secrets are never persisted in workspace JSON metadata, manifests, or logs.
 */
export interface CredentialProvider {
  getSecret(credentialRef: string): Promise<string | undefined>;
  setSecret(credentialRef: string, value: string): Promise<void>;
  deleteSecret(credentialRef: string): Promise<void>;
}

/**
 * In-memory credential provider for automated tests and isolated CLI runs.
 */
export class InMemoryCredentialProvider implements CredentialProvider {
  private readonly store = new Map<string, string>();

  public async getSecret(credentialRef: string): Promise<string | undefined> {
    return this.store.get(credentialRef);
  }

  public async setSecret(credentialRef: string, value: string): Promise<void> {
    this.store.set(credentialRef, value);
  }

  public async deleteSecret(credentialRef: string): Promise<void> {
    this.store.delete(credentialRef);
  }
}

export function buildCredentialRef(workspaceId: string, resourceId: string): string {
  return `rewind.cred.${workspaceId}.${resourceId}`;
}

/**
 * Scrubs known secrets and PostgreSQL URI credentials from error messages and logs.
 */
export function redactSecrets(input: string, secrets: Array<string | undefined> = []): string {
  let output = input;
  // Redact userinfo in postgres:// or postgresql:// URLs
  output = output.replace(
    /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s/]+)(@)/gi,
    '$1[REDACTED]$3',
  );
  // Redact Bearer tokens
  output = output.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output;
}
