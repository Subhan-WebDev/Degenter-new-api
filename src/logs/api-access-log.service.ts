import { Injectable } from '@nestjs/common';

export interface ApiAccessLogEntry {
  ts: string;            // ISO timestamp
  apiKey: string | null; // which key was used
  ip: string;
  method: string;
  path: string;
  statusCode: number;
  userAgent: string | null;
}

@Injectable()
export class ApiAccessLogService {
  // How many entries to keep in memory (for /admin/api-access)
  private readonly maxEntries = 1000;

  private readonly entries: ApiAccessLogEntry[] = [];

  addEntry(entry: ApiAccessLogEntry): void {
    this.entries.push(entry);
    const extra = this.entries.length - this.maxEntries;
    if (extra > 0) {
      // Drop oldest
      this.entries.splice(0, extra);
    }
  }

  getEntries(limit = 100): ApiAccessLogEntry[] {
    if (limit <= 0) return [];
    const n = Math.min(limit, this.maxEntries, this.entries.length);
    if (n === 0) return [];
    // Newest first
    return this.entries.slice(-n).reverse();
  }
}
