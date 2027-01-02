import { evidenceLine } from '@agentrail/agent-readiness';
import type {
  AgentReadinessReadLimits,
  Observation,
} from '@agentrail/readiness-contracts';

/** How much a bounded scan has read, against the most it may. */
export class ReadAllowance {
  private pages = 0;
  private evidenceBytes = 0;
  private sitemapUrls = 0;
  /** Whether a limit was met while something was still waiting to be read. */
  reached = false;

  constructor(private readonly limits: AgentReadinessReadLimits) {}

  /** Counts an observation at the size it is stored at. */
  recorded(observation: Observation): void {
    this.evidenceBytes += Buffer.byteLength(evidenceLine(observation));
  }

  /** Counted as its read begins, so pages read at once cannot pass the limit. */
  pageOpened(): void {
    this.pages++;
  }

  /** robots.txt refused it: it was not opened after all. */
  pageRefused(): void {
    this.pages--;
  }

  /** Whether one more address may be taken from a sitemap; counts it if so. */
  takeSitemapUrl(): boolean {
    if (this.sitemapsSpent) {
      this.reached = true;
      return false;
    }
    this.sitemapUrls++;
    return true;
  }

  get sitemapsSpent(): boolean {
    return this.sitemapUrls >= this.limits.sitemapUrls;
  }

  get evidenceSpent(): boolean {
    return this.evidenceBytes >= this.limits.evidenceBytes;
  }

  /** Whether the crawl may open no further page. */
  get spent(): boolean {
    return this.evidenceSpent || this.pages >= this.limits.pages;
  }
}
