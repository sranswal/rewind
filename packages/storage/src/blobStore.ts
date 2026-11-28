import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface PutBlobResult {
  sha256: string;
  size: number;
  deduplicated: boolean;
}

export interface BlobStoreStats {
  blobCount: number;
  totalBytes: number;
}

/**
 * Local SHA-256 content-addressed blob store.
 * Blobs are sharded into 2-character prefix directories under `<rootDir>/objects/<aa>/<sha256>`.
 */
export class ContentAddressedStore {
  private readonly objectsDir: string;

  constructor(rootDir: string) {
    this.objectsDir = path.join(rootDir, 'objects');
  }

  public getObjectsDir(): string {
    return this.objectsDir;
  }

  public getBlobPath(sha256: string): string {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new Error(`Invalid SHA-256 digest: ${sha256}`);
    }
    const normalized = sha256.toLowerCase();
    return path.join(this.objectsDir, normalized.slice(0, 2), normalized);
  }

  public async hasBlob(sha256: string): Promise<boolean> {
    try {
      await fs.access(this.getBlobPath(sha256));
      return true;
    } catch {
      return false;
    }
  }

  public async putBuffer(data: Buffer): Promise<PutBlobResult> {
    const sha256 = createHash('sha256').update(data).digest('hex');
    const targetPath = this.getBlobPath(sha256);

    if (await this.hasBlob(sha256)) {
      return { sha256, size: data.length, deduplicated: true };
    }

    const shardDir = path.dirname(targetPath);
    await fs.mkdir(shardDir, { recursive: true });

    const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await fs.writeFile(tempPath, data);
      await fs.rename(tempPath, targetPath);
    } catch (error) {
      await fs.rm(tempPath, { force: true }).catch(() => undefined);
      // Another concurrent write may have placed the identical content-addressed blob.
      if (await this.hasBlob(sha256)) {
        return { sha256, size: data.length, deduplicated: true };
      }
      throw error;
    }

    return { sha256, size: data.length, deduplicated: false };
  }

  public async putFile(filePath: string): Promise<PutBlobResult> {
    const data = await fs.readFile(filePath);
    return this.putBuffer(data);
  }

  public async getBlob(sha256: string): Promise<Buffer> {
    return fs.readFile(this.getBlobPath(sha256));
  }

  public async getStats(): Promise<BlobStoreStats> {
    let blobCount = 0;
    let totalBytes = 0;

    let shards: string[];
    try {
      shards = await fs.readdir(this.objectsDir);
    } catch {
      return { blobCount: 0, totalBytes: 0 };
    }

    for (const shard of shards) {
      const shardPath = path.join(this.objectsDir, shard);
      const shardStat = await fs.stat(shardPath).catch(() => null);
      if (!shardStat?.isDirectory()) continue;

      const entries = await fs.readdir(shardPath).catch(() => []);
      for (const entry of entries) {
        if (entry.includes('.tmp-')) continue;
        const entryStat = await fs.stat(path.join(shardPath, entry)).catch(() => null);
        if (entryStat?.isFile()) {
          blobCount += 1;
          totalBytes += entryStat.size;
        }
      }
    }

    return { blobCount, totalBytes };
  }
}
