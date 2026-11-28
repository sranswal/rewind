import type * as vscode from 'vscode';
import type { CredentialProvider } from '@rewind/core';

export class VsCodeSecretCredentialProvider implements CredentialProvider {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  public async getSecret(credentialRef: string): Promise<string | undefined> {
    return this.secrets.get(credentialRef);
  }

  public async setSecret(credentialRef: string, value: string): Promise<void> {
    await this.secrets.store(credentialRef, value);
  }

  public async deleteSecret(credentialRef: string): Promise<void> {
    await this.secrets.delete(credentialRef);
  }
}
