'use client';

import { useState } from 'react';
import type { IntegrationProvider } from '@agentrail/contracts';
import { logoDevUrl } from '../../lib/logo-dev';

const fallbackLogos: Record<IntegrationProvider, string> = {
  github: '/integrations/github.svg',
  slack: '/integrations/slack.svg',
  linear: '/integrations/linear.svg',
};

const logoDevDomains: Record<IntegrationProvider, string> = {
  github: 'github.com',
  slack: 'slack.com',
  linear: 'linear.app',
};

/**
 * Integration vendor mark. Loads from logo.dev when NEXT_PUBLIC_LOGO_DEV_TOKEN
 * is configured and falls back to the bundled SVG otherwise or on load failure.
 */
export function IntegrationLogo({
  provider,
  size = 24,
}: {
  provider: IntegrationProvider;
  size?: number | undefined;
}) {
  const remoteSrc = logoDevUrl(logoDevDomains[provider], 64);
  const [failedSrc, setFailedSrc] = useState<string>();
  const useRemote = remoteSrc !== undefined && failedSrc !== remoteSrc;
  const src = useRemote ? remoteSrc : fallbackLogos[provider];

  return (
    /* eslint-disable-next-line @next/next/no-img-element */
    <img
      alt=""
      src={src}
      width={size}
      height={size}
      className={
        useRemote
          ? 'rounded-sm object-contain dark:bg-[var(--color-text-on-accent)] dark:p-px'
          : provider === 'github'
            ? 'dark:invert'
            : undefined
      }
      onError={useRemote ? () => setFailedSrc(remoteSrc) : undefined}
    />
  );
}
