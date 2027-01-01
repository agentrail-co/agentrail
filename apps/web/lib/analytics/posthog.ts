import type { ConfigDefaults, PostHogConfig } from 'posthog-js';

/** First-party proxy path. Same path the marketing site uses. */
export const POSTHOG_PROXY_PATH = '/relay';

export const POSTHOG_UI_HOST = 'https://us.posthog.com';
export const POSTHOG_API_HOST = 'https://us.i.posthog.com';
export const POSTHOG_ASSETS_HOST = 'https://us-assets.i.posthog.com';

/** Config vintage the marketing site pins in its snippet. */
export const POSTHOG_DEFAULTS = '2026-05-30' satisfies ConfigDefaults;

/**
 * Project token only. A personal key (`phx_`) must never reach the browser.
 * Analytics stays off when the token is missing.
 */
export function posthogProjectKey(): string | undefined {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
  if (!key || !key.startsWith('phc_')) return undefined;
  return key;
}

/**
 * Address parameters that let whoever reads them act for someone: a vendor's
 * callback, an app's sign-in request, an emailed link. PostHog starts before
 * a page can take them off its address, so it is told to mask them.
 */
const SECRET_PARAMETERS = [
  'code',
  'state',
  'installation_id',
  'request',
  'token',
  'invitation_token',
];

/**
 * Masks them in one address, for the requests a session replay lists. The API
 * takes `request`, an app's sign-in request, in its path.
 */
function maskSecrets(address: string): string {
  return address
    .replace(
      new RegExp(`([?&](?:${SECRET_PARAMETERS.join('|')})=)[^&#]*`, 'g'),
      '$1<masked>',
    )
    .replace(/(\/connect\/requests\/)[^/?#]+/, '$1<masked>');
}

export function posthogInitOptions(): Partial<PostHogConfig> {
  return {
    api_host: POSTHOG_PROXY_PATH,
    ui_host: POSTHOG_UI_HOST,
    defaults: POSTHOG_DEFAULTS,
    person_profiles: 'identified_only',
    // Covers every event, heatmap and replayed page address. It masks ad
    // click ids (`gclid` and the like) too; `utm_` parameters are kept.
    mask_personal_data_properties: true,
    custom_personal_data_properties: SECRET_PARAMETERS,
    session_recording: {
      // The requests a replay lists are not covered by the setting above.
      maskCapturedNetworkRequestFn: (request) => ({
        ...request,
        ...(request.name ? { name: maskSecrets(request.name) } : {}),
      }),
      // A mask function of ours turns PostHog's own scrubbing of bodies off.
      recordBody: false,
    },
  };
}
