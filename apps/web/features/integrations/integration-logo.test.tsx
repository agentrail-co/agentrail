// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationProvider } from '@agentrail/contracts';
import { IntegrationLogo } from './integration-logo';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounts: { root: Root; container: HTMLDivElement }[] = [];

function renderLogo(provider: IntegrationProvider, size?: number) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounts.push({ root, container });
  act(() => {
    root.render(<IntegrationLogo provider={provider} size={size} />);
  });
  const img = container.querySelector('img');
  if (!img) throw new Error('Expected an img element');
  return img;
}

afterEach(() => {
  for (const { root, container } of mounts.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllEnvs();
});

describe('IntegrationLogo', () => {
  it('loads GitHub, Slack, and Linear from logo.dev when a token is configured', () => {
    vi.stubEnv('NEXT_PUBLIC_LOGO_DEV_TOKEN', 'pk_test_token');

    const github = renderLogo('github', 24);
    expect(github.getAttribute('src')).toContain(
      'https://img.logo.dev/github.com?',
    );
    expect(github.getAttribute('src')).toContain('token=pk_test_token');

    const slack = renderLogo('slack', 24);
    expect(slack.getAttribute('src')).toContain(
      'https://img.logo.dev/slack.com?',
    );
    expect(slack.getAttribute('src')).toContain('token=pk_test_token');

    const linear = renderLogo('linear', 22);
    expect(linear.getAttribute('src')).toContain(
      'https://img.logo.dev/linear.app?',
    );
    expect(linear.getAttribute('src')).toContain('token=pk_test_token');
  });

  it('falls back to the bundled SVG when logo.dev fails to load', () => {
    vi.stubEnv('NEXT_PUBLIC_LOGO_DEV_TOKEN', 'pk_test_token');

    const slack = renderLogo('slack');
    expect(slack.getAttribute('src')).toContain(
      'https://img.logo.dev/slack.com?',
    );

    act(() => {
      slack.dispatchEvent(new Event('error'));
    });

    expect(slack.getAttribute('src')).toBe('/integrations/slack.svg');
  });

  it('uses the bundled SVG when NEXT_PUBLIC_LOGO_DEV_TOKEN is unset', () => {
    vi.stubEnv('NEXT_PUBLIC_LOGO_DEV_TOKEN', '');

    const github = renderLogo('github');
    expect(github.getAttribute('src')).toBe('/integrations/github.svg');
    expect(github.className).toContain('dark:invert');

    expect(renderLogo('slack').getAttribute('src')).toBe(
      '/integrations/slack.svg',
    );
    expect(renderLogo('linear').getAttribute('src')).toBe(
      '/integrations/linear.svg',
    );
  });
});
